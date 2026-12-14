// ─── Message Poller (REST Polling Fallback) ──────────────────────────────────
// Polls GET /session/{id}/message to synthesize streaming events for sessions
// where SSE events aren't available (CLI/TUI-initiated sessions).
//
// When the active session is busy but no SSE events are arriving, this poller
// fetches messages via REST, diffs against previous state, and emits synthetic
// RelayMessages (delta, tool_start, tool_executing, tool_result, thinking_*,
// result, done, etc.) that feed into the same cache + broadcast pipeline.

import type { ServiceRegistry } from "../daemon/service-registry.js";
import { TrackedService } from "../daemon/tracked-service.js";
import type { Message, OpenCodeClient } from "../instance/opencode-client.js";
import { createSilentLogger, type Logger } from "../logger.js";
import type { RelayMessage } from "../types.js";
import {
	buildSeedSnapshot,
	diffAndSynthesize,
	type MessageSnapshot,
} from "./message-diff.js";
import { calculateBackoffDelay } from "./sse-backoff.js";

export type { MessageSnapshot, PartSnapshot } from "./message-diff.js";
export {
	buildSeedSnapshot,
	diffAndSynthesize,
	synthesizePartEvents,
	synthesizeTextPart,
	synthesizeToolPart,
} from "./message-diff.js";

// ─── Constants ───────────────────────────────────────────────────────────────

/** Polling interval when actively polling messages. */
const POLL_INTERVAL_MS = 750;

/** How long to wait after the last SSE event before starting REST polling. */
const SSE_SILENCE_THRESHOLD_MS = 2000;

/**
 * How long to poll with no new content before auto-stopping.
 * Prevents indefinite 750ms polling for truly idle sessions.
 * The poller can be restarted by calling startPolling() again.
 */
const IDLE_TIMEOUT_MS = 5000;

/**
 * Exponential backoff for *failed* polls. Steady-state cadence is unchanged;
 * after a failure the poller skips cycles until the delay elapses, resetting on
 * the next success. Mirrors the SSE reconnect backoff.
 */
const POLL_BACKOFF = {
	baseDelay: 1000,
	maxDelay: 30_000,
	multiplier: 2,
};

// ─── Types ───────────────────────────────────────────────────────────────────

export interface MessagePollerOptions {
	client: Pick<OpenCodeClient, "getMessages">;
	/** Polling interval in milliseconds (default: 750) */
	interval?: number;
	log?: Logger;
	/**
	 * Optional callback checked before applying the idle timeout.
	 * When this returns true, the poller stays alive even without new
	 * content — used to keep polling while browser clients are viewing
	 * a session (e.g. TUI sessions where SSE events don't cross processes).
	 */
	hasViewers?: () => boolean;
}

export type MessagePollerEvents = {
	/** Emitted with synthesized streaming events from REST diff */
	events: [messages: RelayMessage[]];
	/** Emitted whenever an active poller stops (manual stop or IDLE_TIMEOUT_MS self-stop). */
	stopped: [sessionId: string];
};

// ─── Poller ──────────────────────────────────────────────────────────────────

export class MessagePoller extends TrackedService<MessagePollerEvents> {
	private readonly client: Pick<OpenCodeClient, "getMessages">;
	private readonly interval: number;
	private readonly log: Logger;
	private readonly hasViewers: (() => boolean) | undefined;

	private timer: ReturnType<typeof setInterval> | null = null;
	private polling = false;
	private activeSessionId: string | null = null;
	private previousSnapshot: Map<string, MessageSnapshot> = new Map();

	/** Consecutive failed polls (reset on success). Drives backoff. */
	private consecutiveFailures = 0;
	/** Earliest time (ms epoch) the next poll may run after a failure. */
	private nextAttemptAt = 0;

	/** Timestamp of the last SSE event for the active session */
	private lastSSEEventAt = 0;

	/** Timestamp of the last poll that found new content */
	private lastContentAt = 0;

	/**
	 * True when SSE events have been received since the last reseed.
	 * When the poller detects SSE silence after this flag is set, it
	 * reseeds the snapshot from the REST API to avoid re-synthesizing
	 * content that SSE already delivered.
	 */
	private needsReseed = false;

	/**
	 * True when startPolling() was called without seed messages.
	 * The first poll will seed the snapshot from REST instead of synthesizing,
	 * preventing duplicate events when the client already has cached history.
	 */
	private needsSeedOnFirstPoll = false;

	constructor(registry: ServiceRegistry, options: MessagePollerOptions) {
		super(registry);
		this.client = options.client;
		this.interval = options.interval ?? POLL_INTERVAL_MS;
		this.log = options.log ?? createSilentLogger();
		this.hasViewers = options.hasViewers;
	}

	// ─── Public API ────────────────────────────────────────────────────────

	/**
	 * Start polling messages for a session.
	 * Replaces any existing polling target.
	 *
	 * @param seedMessages  Optional array of existing messages to seed the
	 *   snapshot baseline. When provided, the poller builds its initial
	 *   `previousSnapshot` from these messages so it only emits events for
	 *   genuinely NEW content that appears after polling starts. This prevents
	 *   duplicate events when both SSE and the poller observe the same content.
	 */
	startPolling(sessionId: string, seedMessages?: Message[]): void {
		if (this.activeSessionId === sessionId && this.timer) return;

		this.stopPolling();
		this.activeSessionId = sessionId;
		this.previousSnapshot = new Map();
		this.lastSSEEventAt = 0;
		this.lastContentAt = Date.now(); // Grace period: treat start as "content" to avoid immediate timeout
		this.needsReseed = false;
		this.needsSeedOnFirstPoll = false;
		this.consecutiveFailures = 0;
		this.nextAttemptAt = 0;

		// Seed the snapshot from existing messages so the first poll doesn't
		// re-emit events for content that SSE already delivered.
		if (seedMessages && seedMessages.length > 0) {
			this.previousSnapshot = buildSeedSnapshot(seedMessages);
			this.log.info(
				`START session=${sessionId.slice(0, 12)} interval=${this.interval}ms seeded=${seedMessages.length} messages`,
			);
		} else {
			// No seed provided — first poll will build a baseline snapshot from
			// REST instead of synthesizing events. This prevents re-emitting
			// the entire history as duplicate events when the client already
			// has cached events from session_switched.
			this.needsSeedOnFirstPoll = true;
			this.log.info(
				`START session=${sessionId.slice(0, 12)} interval=${this.interval}ms`,
			);
		}

		this.timer = this.repeating(() => {
			this.tracked(this.poll());
		}, this.interval);

		// Immediate first poll
		this.tracked(this.poll());
	}

	/** Stop polling and clear state. */
	stopPolling(): void {
		const prevSessionId = this.activeSessionId;
		const wasActive = this.timer !== null || prevSessionId !== null;
		if (this.timer) {
			this.clearTrackedTimer(this.timer);
			this.timer = null;
		}
		if (prevSessionId) {
			this.log.info(`STOP session=${prevSessionId.slice(0, 12)}`);
		}
		this.activeSessionId = null;
		this.previousSnapshot = new Map();
		if (wasActive && prevSessionId) {
			this.emit("stopped", prevSessionId);
		}
	}

	/** Whether we're actively polling a session. */
	isPolling(): boolean {
		return this.timer !== null;
	}

	/** Which session we're polling (if any). */
	getPollingSessionId(): string | null {
		return this.activeSessionId;
	}

	/**
	 * Notify the poller that an SSE event was received for a session.
	 * If SSE events are flowing, REST polling is unnecessary and will be suppressed.
	 */
	notifySSEEvent(sessionId: string): void {
		if (sessionId === this.activeSessionId) {
			this.lastSSEEventAt = Date.now();
			this.needsReseed = true;
		}
	}

	/**
	 * Check if SSE events are currently flowing for the active session.
	 * Returns true if we received an SSE event within the silence threshold.
	 */
	isSSEActive(): boolean {
		if (this.lastSSEEventAt === 0) return false;
		return Date.now() - this.lastSSEEventAt < SSE_SILENCE_THRESHOLD_MS;
	}

	/**
	 * Emit a done event for the session when it transitions to idle.
	 * Called externally by the status poller integration.
	 */
	emitDone(sessionId: string): void {
		if (sessionId !== this.activeSessionId) return;
		this.emit("events", [{ type: "done", code: 0 }]);
	}

	// ─── Internal ──────────────────────────────────────────────────────────

	private async poll(): Promise<void> {
		if (this.polling) {
			this.log.verbose(`poll skipped — previous poll still running`);
			return;
		}
		if (!this.activeSessionId) return;

		// Honour backoff after repeated failures (steady-state: nextAttemptAt=0)
		if (this.nextAttemptAt > 0 && Date.now() < this.nextAttemptAt) return;

		// If SSE events are flowing, skip REST polling
		if (this.isSSEActive()) {
			this.log.verbose(
				`poll skipped — SSE active for session=${this.activeSessionId?.slice(0, 12)}`,
			);
			return;
		}

		// Auto-stop if no content detected for IDLE_TIMEOUT_MS,
		// but only when no browser clients are viewing this session.
		// When viewers are present, keep polling so we can detect
		// activity from external processes (e.g. the OpenCode TUI).
		if (
			this.lastContentAt > 0 &&
			Date.now() - this.lastContentAt > IDLE_TIMEOUT_MS &&
			!this.hasViewers?.()
		) {
			this.log.info(
				`IDLE TIMEOUT session=${this.activeSessionId.slice(0, 12)} — auto-stopping`,
			);
			this.stopPolling();
			return;
		}

		this.polling = true;
		const sessionId = this.activeSessionId;

		try {
			const messages = await this.client.getMessages(sessionId);

			// Success — clear any failure backoff.
			this.consecutiveFailures = 0;
			this.nextAttemptAt = 0;

			// ── Seed on first poll (no seed provided at startPolling) ──
			// Build a baseline snapshot from REST instead of synthesizing
			// events. Without this, the first poll with an empty snapshot
			// would re-emit the entire history as duplicate events.
			if (this.needsSeedOnFirstPoll) {
				this.needsSeedOnFirstPoll = false;
				this.previousSnapshot = buildSeedSnapshot(messages);
				this.log.info(
					`SEEDED session=${sessionId.slice(0, 12)} — first poll baseline (${messages.length} messages)`,
				);
				return; // Skip this cycle — snapshot is now current
			}

			// ── Reseed after SSE silence ─────────────────────────────────
			// When SSE was active (needsReseed=true) but has now gone silent,
			// reseed the snapshot from the REST API before diffing. This
			// prevents the poller from re-synthesizing content that SSE
			// already delivered to clients.
			if (this.needsReseed) {
				this.needsReseed = false;
				this.previousSnapshot = buildSeedSnapshot(messages);
				this.log.info(
					`RESEEDED session=${sessionId.slice(0, 12)} — SSE silence transition`,
				);
				return; // Skip this cycle — snapshot is now current
			}

			const events = this.doDiffAndSynthesize(sessionId, messages);

			if (events.length > 0) {
				this.lastContentAt = Date.now();
				this.log.info(
					`SYNTHESIZED session=${sessionId.slice(0, 12)} events=${events.length} types=[${events.map((e) => e.type).join(",")}]`,
				);
				this.emit("events", events);
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			const delay = calculateBackoffDelay(
				this.consecutiveFailures,
				POLL_BACKOFF,
			);
			this.consecutiveFailures++;
			this.nextAttemptAt = Date.now() + delay;
			this.log.warn(
				`poll failed (attempt ${this.consecutiveFailures}, next in ${delay}ms): ${msg}`,
			);
		} finally {
			this.polling = false;
		}
	}

	// ─── Diff + Synthesis ──────────────────────────────────────────────────

	private doDiffAndSynthesize(
		_sessionId: string,
		messages: Message[],
	): RelayMessage[] {
		const { events, newSnapshot } = diffAndSynthesize(
			this.previousSnapshot,
			messages,
		);
		this.previousSnapshot = newSnapshot;
		return events;
	}
}
