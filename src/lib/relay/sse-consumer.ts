// ─── SSE Event Consumer (Ticket 1.2) ─────────────────────────────────────────
// Connects to OpenCode's SSE endpoint and emits typed events.
// Uses sse-backoff.ts for reconnection logic and event-translator.ts for parsing.
// IO layer: actual HTTP fetch + SSE parsing.

import type { ServiceRegistry } from "../daemon/service-registry.js";
import { TrackedService } from "../daemon/tracked-service.js";
import { SSEConnectionError } from "../errors.js";
import { createSilentLogger, type Logger } from "../logger.js";
import {
	createSSEParser,
	type SSEFrame,
	SSEFrameTooLargeError,
} from "../sse-parser.js";
import type { ConnectionHealth, OpenCodeEvent } from "../types.js";
import {
	type BackoffConfig,
	calculateBackoffDelay,
	createHealthTracker,
	type HealthTracker,
	parseSSEDataAuto,
} from "./sse-backoff.js";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface SSEConsumerOptions {
	baseUrl: string;
	authHeaders?: Record<string, string>;
	backoff?: Partial<BackoffConfig>;
	staleThreshold?: number;
	log?: Logger;
}

export type SSEConsumerEvents = {
	event: [OpenCodeEvent];
	connected: [];
	disconnected: [Error | undefined];
	reconnecting: [{ attempt: number; delay: number }];
	error: [Error];
	heartbeat: [];
};

// ─── SSE Consumer ────────────────────────────────────────────────────────────

/**
 * Append the v2 `/api` prefix to an origin URL, guarding against a
 * base URL that already includes it.
 */
export function withApiSuffix(baseUrl: string): string {
	const trimmed = baseUrl.replace(/\/+$/, "");
	if (trimmed.endsWith("/api")) return trimmed;
	return `${trimmed}/api`;
}

export class SSEConsumer extends TrackedService<SSEConsumerEvents> {
	private readonly apiBase: string;
	private readonly authHeaders: Record<string, string>;
	private readonly backoffConfig: BackoffConfig;
	private readonly healthTracker: HealthTracker;
	private readonly staleThreshold: number;
	private readonly log: Logger;

	private abortController: AbortController | null = null;
	private activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
	private reconnectAttempt = 0;
	private running = false;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private staleCheckTimer: ReturnType<typeof setInterval> | null = null;
	private lastEventId: string | undefined = undefined;

	constructor(registry: ServiceRegistry, options: SSEConsumerOptions) {
		super(registry);
		this.apiBase = withApiSuffix(options.baseUrl);
		this.authHeaders = options.authHeaders ?? {};
		this.log = options.log ?? createSilentLogger();
		this.staleThreshold = options.staleThreshold ?? 60_000;

		this.backoffConfig = {
			baseDelay: options.backoff?.baseDelay ?? 1000,
			maxDelay: options.backoff?.maxDelay ?? 30000,
			multiplier: options.backoff?.multiplier ?? 2,
		};

		this.healthTracker = createHealthTracker({
			staleThreshold: this.staleThreshold,
		});
	}

	/** Start consuming SSE events. Does not throw — errors are emitted. */
	async connect(): Promise<void> {
		if (this.running) return;
		this.running = true;
		this.reconnectAttempt = 0;
		// Fire-and-forget: startStream handles its own errors via emit + reconnect.
		// Catch edge cases where startStream throws before its internal try/catch.
		this.tracked(
			this.startStream().catch((err) => {
				if (!this.running) return;
				const error = err instanceof Error ? err : new Error(String(err));
				this.emit("error", error);
				this.scheduleReconnect();
			}),
		);
	}

	/** Stop consuming and clean up */
	async disconnect(): Promise<void> {
		this.running = false;
		this.lastEventId = undefined;
		this.stopStaleWatchdog();
		if (this.reconnectTimer) {
			this.clearTrackedTimer(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		if (this.abortController) {
			this.abortController.abort();
			this.abortController = null;
		}
		const reader = this.activeReader;
		this.activeReader = null;
		if (reader) {
			await reader.cancel().catch(() => undefined);
		}
		this.healthTracker.onDisconnected();
	}

	/** Get connection health snapshot */
	getHealth(): ConnectionHealth & { stale: boolean } {
		return this.healthTracker.getHealth();
	}

	/** Check if actively connected and consuming */
	isConnected(): boolean {
		return this.running && this.healthTracker.getHealth().connected;
	}

	/** Return the most recently received SSE `id:` value, if any. */
	getLastEventId(): string | undefined {
		return this.lastEventId;
	}

	// ─── Internal ──────────────────────────────────────────────────────────

	private stopStaleWatchdog(): void {
		if (this.staleCheckTimer) {
			this.clearTrackedTimer(this.staleCheckTimer);
			this.staleCheckTimer = null;
		}
	}

	private async startStream(): Promise<void> {
		if (!this.running) return;

		const url = `${this.apiBase}/event`;
		const controller = new AbortController();
		this.abortController = controller;
		let staleAbort = false;

		try {
			const headers: Record<string, string> = {
				...this.authHeaders,
				Accept: "text/event-stream",
				"Cache-Control": "no-cache",
			};
			if (this.lastEventId) {
				headers["Last-Event-ID"] = this.lastEventId;
			}
			const response = await fetch(url, {
				headers,
				signal: controller.signal,
			});

			if (!response.ok) {
				throw new SSEConnectionError(
					`SSE connection failed: HTTP ${response.status}`,
					{ context: { url, status: response.status } },
				);
			}

			if (!response.body) {
				throw new SSEConnectionError("SSE response has no body", {
					context: { url },
				});
			}

			// Connected successfully
			this.reconnectAttempt = 0;
			this.healthTracker.onConnected();
			// Seed lastEventAt so a half-open stream that never emits a frame
			// still trips the staleness watchdog after staleThreshold.
			this.healthTracker.onEvent();
			this.emit("connected");

			// Periodic staleness watchdog while stream is active
			const checkIntervalMs = Math.max(
				50,
				Math.min(10_000, Math.floor(this.staleThreshold / 2)),
			);
			this.stopStaleWatchdog();
			this.staleCheckTimer = this.repeating(() => {
				if (!this.running) return;
				if (this.healthTracker.isStale()) {
					this.log.warn(
						`SSE stream stale (no events for >${this.staleThreshold}ms), reconnecting`,
					);
					staleAbort = true;
					this.stopStaleWatchdog();
					void this.activeReader?.cancel().catch(() => undefined);
					controller.abort();
				}
			}, checkIntervalMs);

			// Parse SSE stream
			await this.consumeStream(response.body, () => staleAbort);
		} catch (err) {
			if (!this.running) return; // Intentional disconnect

			const error = err instanceof Error ? err : new Error(String(err));
			if (error.name === "AbortError" && !staleAbort) return; // Intentional abort

			const disconnectError = staleAbort
				? new SSEConnectionError(
						`SSE stream stale (no events for >${this.staleThreshold}ms)`,
						{ context: { url } },
					)
				: error;

			this.healthTracker.onDisconnected();
			this.emit("disconnected", disconnectError);
			if (!staleAbort) {
				this.emit("error", error);
			}

			// Schedule reconnection
			this.scheduleReconnect();
		} finally {
			this.stopStaleWatchdog();
			if (this.abortController === controller) {
				this.abortController = null;
			}
		}
	}

	private async consumeStream(
		body: ReadableStream<Uint8Array>,
		isStaleAbort: () => boolean = () => false,
	): Promise<void> {
		const reader = body.getReader();
		this.activeReader = reader;
		const decoder = new TextDecoder();
		const parser = createSSEParser({
			maxFrameBytes: 2 * 1024 * 1024, // 2 MiB to accommodate large tool outputs
			onComment: () => {
				this.healthTracker.onEvent();
				this.emit("heartbeat");
			},
			onFrame: (frame) => {
				this.handleSSEFrame(frame);
			},
		});

		try {
			while (this.running) {
				const { done, value } = await reader.read();
				if (done) break;

				const chunk = decoder.decode(value, { stream: true });
				try {
					parser.feed(chunk);
				} catch (err) {
					if (err instanceof SSEFrameTooLargeError) {
						this.log.warn(`SSE frame exceeded size limit: ${err.message}`);
						parser.reset();
					} else {
						throw err;
					}
				}
			}

			const tail = decoder.decode();
			try {
				if (tail) parser.feed(tail);
				parser.end();
			} catch (err) {
				if (err instanceof SSEFrameTooLargeError) {
					this.log.warn(`SSE frame exceeded size limit: ${err.message}`);
					parser.reset();
				} else {
					throw err;
				}
			}
		} finally {
			if (this.activeReader === reader) {
				this.activeReader = null;
			}
			reader.releaseLock();
		}

		if (isStaleAbort()) {
			throw new SSEConnectionError(
				`SSE stream stale (no events for >${this.staleThreshold}ms)`,
			);
		}

		// Stream ended — reconnect if still running
		if (this.running) {
			this.healthTracker.onDisconnected();
			this.emit("disconnected", undefined);
			this.scheduleReconnect();
		}
	}

	private handleSSEFrame(frame: SSEFrame): void {
		if (frame.id !== undefined) {
			this.lastEventId = frame.id;
		}
		const dataStr = frame.data;
		if (!dataStr) return;

		const parsed = parseSSEDataAuto(dataStr);

		if (!parsed.ok || !parsed.event) {
			// Malformed event — log warning but continue (AC5)
			this.log.warn(`Malformed event: ${dataStr.slice(0, 120)}`);
			return;
		}

		const event = parsed.event;

		// Handle heartbeat/connection events. In v2 `server.connected` is a
		// normal data frame; idle keepalives are SSE comment frames handled above.
		if (event.type === "server.connected") {
			this.healthTracker.onEvent();
			this.emit("heartbeat");
			return;
		}

		// Track event for health
		this.healthTracker.onEvent();

		// Emit the event
		this.emit("event", event);
	}

	/** Kill SSE stream and drain tracked work. */
	override async drain(): Promise<void> {
		await this.disconnect();
		await super.drain();
	}

	private scheduleReconnect(): void {
		if (!this.running) return;

		const delay = calculateBackoffDelay(
			this.reconnectAttempt,
			this.backoffConfig,
		);
		this.reconnectAttempt++;

		this.emit("reconnecting", {
			attempt: this.reconnectAttempt,
			delay,
		});

		this.healthTracker.onReconnect();

		this.reconnectTimer = this.delayed(() => {
			this.reconnectTimer = null;
			this.tracked(
				this.startStream().catch((err) => {
					if (!this.running) return;
					const error = err instanceof Error ? err : new Error(String(err));
					this.emit("error", error);
					this.scheduleReconnect();
				}),
			);
		}, delay);
	}
}
