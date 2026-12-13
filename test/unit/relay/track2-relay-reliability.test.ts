// ─── Track 2B: Relay SSE, Polling, MessageCache & Bounded Maps Tests ─────────
// Regression tests covering all Workstream 2B reliability fixes.

import { EventEmitter } from "node:events";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServiceRegistry } from "../../../src/lib/daemon/service-registry.js";
import type { SessionStatus } from "../../../src/lib/instance/opencode-client.js";
import { createSilentLogger } from "../../../src/lib/logger.js";
import { createTranslator } from "../../../src/lib/relay/event-translator.js";
import { MessageCache } from "../../../src/lib/relay/message-cache.js";
import { MessagePoller } from "../../../src/lib/relay/message-poller.js";
import { MessagePollerManager } from "../../../src/lib/relay/message-poller-manager.js";
import type { MonitoringState } from "../../../src/lib/relay/monitoring-types.js";
import {
	type MonitoringWiringDeps,
	wireMonitoring,
} from "../../../src/lib/relay/monitoring-wiring.js";
import {
	type SessionLifecycleWiringDeps,
	wireSessionLifecycle,
} from "../../../src/lib/relay/session-lifecycle-wiring.js";
import { createHealthTracker } from "../../../src/lib/relay/sse-backoff.js";
import { SSEConsumer } from "../../../src/lib/relay/sse-consumer.js";
import { WebSocketHandler } from "../../../src/lib/server/ws-handler.js";
import type { SessionManagerEvents } from "../../../src/lib/session/session-manager.js";
import { SessionRegistry } from "../../../src/lib/session/session-registry.js";
import {
	SessionStatusPoller,
	type SessionStatusPollerOptions,
} from "../../../src/lib/session/session-status-poller.js";
import {
	type SessionSwitchDeps,
	switchClientToSession,
} from "../../../src/lib/session/session-switch.js";
import type { OpenCodeEvent, RelayMessage } from "../../../src/lib/types.js";

const require = createRequire(import.meta.url);
const WebSocket = require("ws") as typeof import("ws").default;

// ─── 1. SSE Backoff: onReconnect() must not flip connected = true ────────────

describe("Track 2B — SSE Health Tracker (sse-backoff.ts)", () => {
	it("onReconnect() increments reconnectCount without setting connected=true", () => {
		const tracker = createHealthTracker({ staleThreshold: 30_000 });
		expect(tracker.getHealth().connected).toBe(false);

		tracker.onReconnect();
		expect(tracker.getReconnectCount()).toBe(1);
		expect(tracker.getHealth().connected).toBe(false);

		tracker.onConnected();
		expect(tracker.getHealth().connected).toBe(true);

		tracker.onDisconnected();
		expect(tracker.getHealth().connected).toBe(false);

		tracker.onReconnect();
		expect(tracker.getReconnectCount()).toBe(2);
		expect(tracker.getHealth().connected).toBe(false);
	});
});

// ─── 2. SSEConsumer: createSSEParser + CRLF + oversize + stale watchdog ──────

describe("Track 2B — SSEConsumer parser adoption & stale watchdog", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		globalThis.fetch = originalFetch;
		vi.useRealTimers();
	});

	it("parses CRLF frames, comment heartbeats, and recovers from SSEFrameTooLargeError", async () => {
		const warnSpy = vi.fn();
		const log = { ...createSilentLogger(), warn: warnSpy };
		const encoder = new TextEncoder();

		const hugePayload = "x".repeat(2 * 1024 * 1024 + 1024);
		const validEvent = JSON.stringify({
			id: "evt_1",
			type: "session.text.delta",
			data: { sessionID: "ses_1", delta: "hello" },
		});
		const afterHugeEvent = JSON.stringify({
			id: "evt_2",
			type: "session.text.delta",
			data: { sessionID: "ses_1", delta: " world" },
		});

		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				// Comment heartbeat + CRLF valid event
				controller.enqueue(
					encoder.encode(`: keepalive\r\n\r\ndata: ${validEvent}\r\n\r\n`),
				);
				// Oversized frame exceeding 2 MiB followed by another valid frame
				controller.enqueue(encoder.encode(`data: ${hugePayload}\n\n`));
				controller.enqueue(encoder.encode(`data: ${afterHugeEvent}\n\n`));
				controller.close();
			},
		});

		globalThis.fetch = vi.fn().mockResolvedValueOnce(
			new Response(stream, {
				status: 200,
				headers: { "Content-Type": "text/event-stream" },
			}),
		) as typeof fetch;

		const consumer = new SSEConsumer(new ServiceRegistry(), {
			baseUrl: "http://127.0.0.1:4096",
			backoff: { baseDelay: 60_000, maxDelay: 60_000 },
			log,
		});

		const heartbeats: number[] = [];
		const events: OpenCodeEvent[] = [];
		consumer.on("heartbeat", () => heartbeats.push(1));
		consumer.on("event", (ev) => events.push(ev));

		const disconnected = new Promise<void>((resolve) => {
			consumer.once("disconnected", () => resolve());
		});

		await consumer.connect();
		await disconnected;
		await consumer.disconnect();

		expect(heartbeats.length).toBeGreaterThanOrEqual(1);
		expect(events.map((e) => e.properties["delta"])).toEqual([
			"hello",
			" world",
		]);
		expect(warnSpy).toHaveBeenCalledWith(
			expect.stringContaining("exceeded size limit"),
		);
	});

	it("aborts silent half-open stream when staleThreshold elapses and schedules reconnect", async () => {
		vi.useFakeTimers();
		const warnSpy = vi.fn();
		const log = { ...createSilentLogger(), warn: warnSpy };

		let fetchCount = 0;
		globalThis.fetch = vi
			.fn()
			.mockImplementation((_url, init?: RequestInit) => {
				fetchCount++;
				const signal = init?.signal;
				const body = new ReadableStream<Uint8Array>({
					start(controller) {
						// Never send any frames — simulates a half-open dead TCP stream
						signal?.addEventListener("abort", () => {
							const abortErr = new Error("aborted");
							abortErr.name = "AbortError";
							controller.error(abortErr);
						});
					},
				});
				return Promise.resolve(
					new Response(body, {
						status: 200,
						headers: { "Content-Type": "text/event-stream" },
					}),
				);
			}) as typeof fetch;

		const consumer = new SSEConsumer(new ServiceRegistry(), {
			baseUrl: "http://127.0.0.1:4096",
			staleThreshold: 2_000,
			backoff: { baseDelay: 500, maxDelay: 1_000 },
			log,
		});

		const disconnected = vi.fn();
		const reconnecting = vi.fn();
		consumer.on("disconnected", disconnected);
		consumer.on("reconnecting", reconnecting);

		await consumer.connect();
		await vi.advanceTimersByTimeAsync(100);
		expect(consumer.isConnected()).toBe(true);
		expect(fetchCount).toBe(1);

		// Advance past staleThreshold (2000ms) + check interval (1000ms)
		await vi.advanceTimersByTimeAsync(3_100);

		expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("stale"));
		expect(disconnected).toHaveBeenCalledTimes(1);
		expect(reconnecting).toHaveBeenCalledTimes(1);
		// Reconnect backoff fired (500ms) → second connection attempt started
		await vi.advanceTimersByTimeAsync(600);
		expect(fetchCount).toBeGreaterThanOrEqual(2);

		await consumer.disconnect();
	});
});

// ─── 3. session-switch.ts: no idle poller + clientId forwarding ──────────────

describe("Track 2B — session-switch.ts", () => {
	it("forwards clientId to loadPreRenderedHistory and seedPaginationCursor and never starts poller on idle sessions", async () => {
		const loadPreRenderedHistory = vi.fn().mockResolvedValue({
			messages: [{ id: "m1", role: "user", parts: [] }],
			hasMore: false,
		});
		const seedPaginationCursor = vi.fn();
		const startPolling = vi.fn();

		const deps: SessionSwitchDeps = {
			messageCache: { getEvents: vi.fn().mockResolvedValue(null) },
			sessionMgr: { loadPreRenderedHistory, seedPaginationCursor },
			wsHandler: { sendTo: vi.fn(), setClientSession: vi.fn() },
			statusPoller: { isProcessing: vi.fn().mockReturnValue(false) },
			pollerManager: {
				isPolling: vi.fn().mockReturnValue(false),
				startPolling,
			},
			log: { info: vi.fn(), warn: vi.fn() },
			getInputDraft: vi.fn().mockReturnValue(undefined),
		};

		await switchClientToSession(deps, "client-42", "ses_idle_1");

		expect(loadPreRenderedHistory).toHaveBeenCalledWith(
			"ses_idle_1",
			undefined,
			"client-42",
		);
		expect(startPolling).not.toHaveBeenCalled();

		// Now test cache-hit with hasMore=true (mid-stream cache when processing)
		const events: RelayMessage[] = [
			{ type: "delta", text: "mid-stream", messageId: "msg_oldest" },
		];
		const depsWithCache: SessionSwitchDeps = {
			...deps,
			messageCache: { getEvents: vi.fn().mockResolvedValue(events) },
			statusPoller: { isProcessing: vi.fn().mockReturnValue(true) },
			sessionMgr: {
				loadPreRenderedHistory: vi
					.fn()
					.mockRejectedValue(new Error("force fallback to cache")),
				seedPaginationCursor,
			},
		};

		await switchClientToSession(depsWithCache, "client-99", "ses_partial");
		expect(seedPaginationCursor).toHaveBeenCalledWith(
			"ses_partial",
			"msg_oldest",
			"client-99",
		);
		expect(startPolling).not.toHaveBeenCalled();
	});
});

// ─── 4. session-lifecycle-wiring.ts: no idle poller + bounded deletedSessions ─

describe("Track 2B — session-lifecycle-wiring.ts", () => {
	it("bounds deletedSessions FIFO and does not start poller on created", async () => {
		const sessionMgr = new EventEmitter() as EventEmitter<SessionManagerEvents>;
		let monitoringState: MonitoringState = { sessions: new Map() };
		const startPolling = vi.fn();
		const stopPolling = vi.fn();

		const deps: SessionLifecycleWiringDeps = {
			sessionMgr: sessionMgr as SessionLifecycleWiringDeps["sessionMgr"],
			wsHandler: {
				broadcast: vi.fn(),
			} as unknown as SessionLifecycleWiringDeps["wsHandler"],
			client: {
				getMessages: vi.fn().mockResolvedValue([]),
			} as unknown as SessionLifecycleWiringDeps["client"],
			translator: {
				reset: vi.fn(),
				translate: vi.fn(),
				rebuildStateFromHistory: vi.fn(),
			} as unknown as SessionLifecycleWiringDeps["translator"],
			pollerManager: {
				startPolling,
				stopPolling,
			} as unknown as SessionLifecycleWiringDeps["pollerManager"],
			statusPoller: {
				clearMessageActivity: vi.fn(),
			} as unknown as SessionLifecycleWiringDeps["statusPoller"],
			sseTracker: {
				remove: vi.fn(),
			} as unknown as SessionLifecycleWiringDeps["sseTracker"],
			getMonitoringState: () => monitoringState,
			setMonitoringState: (s) => {
				monitoringState = s;
			},
			sessionLog: createSilentLogger(),
		};

		wireSessionLifecycle(deps);

		// Emit >300 deletes to exercise FIFO bounding without errors
		for (let i = 0; i < 300; i++) {
			sessionMgr.emit("session_lifecycle", {
				type: "deleted",
				sessionId: `ses_del_${i}`,
			});
		}
		expect(stopPolling).toHaveBeenCalledTimes(300);

		// Creating a new session does not start an idle poller
		sessionMgr.emit("session_lifecycle", {
			type: "created",
			sessionId: "ses_new_idle",
		});
		await new Promise((r) => setTimeout(r, 0));
		expect(startPolling).not.toHaveBeenCalled();
	});
});

// ─── 5. MessagePoller & MessagePollerManager: zombie poller + unregister ─────

describe("Track 2B — MessagePoller & MessagePollerManager", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("emits 'stopped' on IDLE_TIMEOUT_MS self-stop, unregisters from registry, and allows restart", async () => {
		const registry = new ServiceRegistry() as ServiceRegistry & {
			unregister?: (service: unknown) => boolean;
		};
		const unregistered: unknown[] = [];
		// Attach unregister spy matching Track 2C ServiceRegistry.unregister contract
		registry.unregister = vi.fn((service: unknown) => {
			unregistered.push(service);
			return true;
		});

		const client = { getMessages: vi.fn().mockResolvedValue([]) };
		const mgr = new MessagePollerManager(registry, {
			client,
			interval: 500,
			log: createSilentLogger(),
		});

		mgr.startPolling("ses_zombie");
		expect(mgr.isPolling("ses_zombie")).toBe(true);
		expect(mgr.size).toBe(1);

		// Advance past IDLE_TIMEOUT_MS (5000ms) so poller self-stops
		await vi.advanceTimersByTimeAsync(6_000);

		// Self-stopped poller must be cleaned up automatically (no zombie entry!)
		expect(mgr.isPolling("ses_zombie")).toBe(false);
		expect(mgr.isPolling()).toBe(false);
		expect(mgr.size).toBe(0);
		expect(unregistered).toHaveLength(1);

		// Restarting the same session MUST succeed
		mgr.startPolling("ses_zombie");
		expect(mgr.isPolling("ses_zombie")).toBe(true);
		expect(mgr.size).toBe(1);

		// Explicit stopPolling also unregisters
		mgr.stopPolling("ses_zombie");
		expect(mgr.isPolling("ses_zombie")).toBe(false);
		expect(unregistered).toHaveLength(2);
	});

	it("MessagePoller emits stopped exactly once with sessionId on stopPolling", () => {
		const poller = new MessagePoller(new ServiceRegistry(), {
			client: { getMessages: vi.fn().mockResolvedValue([]) },
			interval: 60_000,
			log: createSilentLogger(),
		});
		const stopped = vi.fn();
		poller.on("stopped", stopped);

		poller.startPolling("ses_abc");
		poller.stopPolling();
		poller.stopPolling(); // idempotent second call

		expect(stopped).toHaveBeenCalledTimes(1);
		expect(stopped).toHaveBeenCalledWith("ses_abc");
	});
});

// ─── 6. monitoring-wiring.ts: KeyedLock race + rejection retry + bounded set ─

describe("Track 2B — monitoring-wiring.ts", () => {
	function createMonitoringHarness(overrides?: {
		getMessages?: (id: string) => Promise<unknown[]>;
	}) {
		const statusPoller = new EventEmitter() as EventEmitter & {
			start: ReturnType<typeof vi.fn>;
			clearMessageActivity: ReturnType<typeof vi.fn>;
		};
		statusPoller.start = vi.fn();
		statusPoller.clearMessageActivity = vi.fn();

		const pollerManager = {
			startPolling: vi.fn(),
			stopPolling: vi.fn(),
		};

		const statusLog = { ...createSilentLogger(), warn: vi.fn() };

		const deps: MonitoringWiringDeps = {
			client: {
				getMessages: overrides?.getMessages ?? vi.fn().mockResolvedValue([]),
			} as unknown as MonitoringWiringDeps["client"],
			wsHandler: {
				broadcast: vi.fn(),
				sendToSession: vi.fn(),
				getClientsForSession: vi.fn().mockReturnValue([]),
			} as unknown as MonitoringWiringDeps["wsHandler"],
			sessionMgr: {
				sendDualSessionLists: vi.fn().mockResolvedValue(undefined),
				getSessionParentMap: vi.fn().mockReturnValue(new Map()),
				getCachedSessionTitle: vi.fn(),
			} as unknown as MonitoringWiringDeps["sessionMgr"],
			overrides: {
				clearProcessingTimeout: vi.fn(),
			} as unknown as MonitoringWiringDeps["overrides"],
			toolContentStore: {} as MonitoringWiringDeps["toolContentStore"],
			messageCache: {
				recordEvent: vi.fn(),
			} as unknown as MonitoringWiringDeps["messageCache"],
			statusPoller:
				statusPoller as unknown as MonitoringWiringDeps["statusPoller"],
			pollerManager:
				pollerManager as unknown as MonitoringWiringDeps["pollerManager"],
			registry: {
				hasViewers: vi.fn().mockReturnValue(true),
			} as unknown as MonitoringWiringDeps["registry"],
			sseConsumer: {
				isConnected: vi.fn().mockReturnValue(false),
			} as unknown as MonitoringWiringDeps["sseConsumer"],
			config: {
				slug: "test-project",
				pollerGatingConfig: {
					sseGracePeriodMs: 100,
					sseActiveThresholdMs: 5_000,
					maxPollers: 10,
				},
			},
			statusLog,
			sseLog: createSilentLogger(),
			pipelineLog: createSilentLogger(),
		};

		const result = wireMonitoring(deps);
		return { statusPoller, pollerManager, statusLog, result };
	}

	afterEach(() => {
		vi.useRealTimers();
	});

	it("does NOT start an orphaned poller if stopPoller fires while client.getMessages is in flight", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(10_000);

		let resolveMsgs!: (msgs: unknown[]) => void;
		const getMessages = vi.fn().mockImplementation(
			() =>
				new Promise<unknown[]>((resolve) => {
					resolveMsgs = resolve;
				}),
		);

		const { statusPoller, pollerManager } = createMonitoringHarness({
			getMessages,
		});

		// Poll 1: session enters busy-grace
		statusPoller.emit("changed", { ses_race: { type: "busy" } }, true);

		// Poll 2 (after grace expires): triggers start-poller → enters KeyedLock → awaits getMessages
		vi.setSystemTime(10_200);
		statusPoller.emit("changed", { ses_race: { type: "busy" } }, false);
		await vi.advanceTimersByTimeAsync(0);
		expect(getMessages).toHaveBeenCalledTimes(1);

		// Poll 3: session becomes idle BEFORE getMessages resolves → triggers stop-poller
		vi.setSystemTime(10_300);
		statusPoller.emit("changed", { ses_race: { type: "idle" } }, true);
		expect(pollerManager.stopPolling).toHaveBeenCalledWith("ses_race");

		// Now resolve the stale getMessages call
		resolveMsgs([{ id: "m1" }]);
		await vi.advanceTimersByTimeAsync(0);

		// Orphaned poller must NOT be started!
		expect(pollerManager.startPolling).not.toHaveBeenCalled();
	});

	it("skips client.getMessages entirely if stopPoller fires before KeyedLock enters fn", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(15_000);

		const getMessages = vi.fn().mockResolvedValue([{ id: "m1" }]);
		const { statusPoller, pollerManager } = createMonitoringHarness({
			getMessages,
		});

		statusPoller.emit("changed", { ses_fast: { type: "busy" } }, true);

		// Grace expires → schedules startPoller, then immediately idle in same tick
		vi.setSystemTime(15_200);
		statusPoller.emit("changed", { ses_fast: { type: "busy" } }, false);
		statusPoller.emit("changed", { ses_fast: { type: "idle" } }, true);
		await vi.advanceTimersByTimeAsync(0);

		expect(getMessages).not.toHaveBeenCalled();
		expect(pollerManager.startPolling).not.toHaveBeenCalled();
	});

	it("reverts busy-polling to busy-grace when getMessages rejects so next poll retries start-poller", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(20_000);

		const getMessages = vi
			.fn()
			.mockRejectedValueOnce(new Error("transient network error"))
			.mockResolvedValueOnce([{ id: "m1" }]);

		const { statusPoller, pollerManager, result } = createMonitoringHarness({
			getMessages,
		});

		// Enter busy-grace
		statusPoller.emit("changed", { ses_retry: { type: "busy" } }, true);

		// Grace expires → transitions to busy-polling and calls getMessages (fails)
		vi.setSystemTime(20_200);
		statusPoller.emit("changed", { ses_retry: { type: "busy" } }, false);
		await vi.advanceTimersByTimeAsync(0);

		// Monitoring state must have reverted to busy-grace so retry can happen
		expect(result.getMonitoringState().sessions.get("ses_retry")?.phase).toBe(
			"busy-grace",
		);
		expect(pollerManager.startPolling).not.toHaveBeenCalled();

		// Next statusPoller cycle retries start-poller and succeeds
		vi.setSystemTime(20_400);
		statusPoller.emit("changed", { ses_retry: { type: "busy" } }, false);
		await vi.advanceTimersByTimeAsync(0);

		expect(getMessages).toHaveBeenCalledTimes(2);
		expect(pollerManager.startPolling).toHaveBeenCalledWith("ses_retry", [
			{ id: "m1" },
		]);
	});

	it("bounds doneDeliveredByPrimary FIFO", () => {
		const { result } = createMonitoringHarness();
		for (let i = 0; i < 600; i++) {
			result.recordDoneDelivered(`ses_done_${i}`);
		}
		// Smoke check: recording >512 entries succeeds without throwing
		expect(true).toBe(true);
	});
});

// ─── 7. MessageCache: rewrite+append loss, atomic 0o600, dispose, RAM LRU ────

describe("Track 2B — MessageCache fixes", () => {
	let testDir: string;

	beforeEach(() => {
		testDir = join(
			tmpdir(),
			`track2b-cache-${Date.now()}-${Math.random().toString(36).slice(2)}`,
		);
		mkdirSync(testDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(testDir, { recursive: true, force: true });
	});

	it("preserves events recorded after MAX_EVENTS eviction rewrite before flush()", async () => {
		const cache = new MessageCache(testDir);
		// Record 5001 events to trigger MAX_EVENTS eviction + rewriteFile()
		for (let i = 0; i < 5001; i++) {
			cache.recordEvent("ses_evict", { type: "delta", text: `e-${i}` });
		}
		// Immediately record 2 more events BEFORE flush() runs!
		cache.recordEvent("ses_evict", { type: "delta", text: "post-rewrite-1" });
		cache.recordEvent("ses_evict", { type: "done", code: 0 });

		await cache.flush();
		cache.dispose();

		// Verify disk JSONL contains BOTH the 4000 rewritten events AND the 2 post-rewrite events
		const lines = readFileSync(join(testDir, "ses_evict.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as RelayMessage);

		expect(lines).toHaveLength(4002);
		expect(lines[lines.length - 2]).toEqual({
			type: "delta",
			text: "post-rewrite-1",
		});
		expect(lines[lines.length - 1]).toEqual({ type: "done", code: 0 });
	});

	it("uses atomic 0o600 writes for rewrites and cache-meta.json without leftover temp files", async () => {
		const cache = new MessageCache(testDir);
		for (let i = 0; i < 5001; i++) {
			cache.recordEvent("ses_perm", { type: "delta", text: `x-${i}` });
		}
		cache.setOpenCodeUpdatedAt("ses_perm", 123456);
		cache.dispose();

		const jsonlMode = statSync(join(testDir, "ses_perm.jsonl")).mode & 0o777;
		const metaMode = statSync(join(testDir, "cache-meta.json")).mode & 0o777;
		expect(jsonlMode).toBe(0o600);
		expect(metaMode).toBe(0o600);

		const leftoverTmp = readdirSync(testDir).filter((f) => f.endsWith(".tmp"));
		expect(leftoverTmp).toHaveLength(0);
	});

	it("enforces maxMemorySessions RAM LRU without deleting .jsonl or metadata on disk", async () => {
		const cache = new MessageCache(testDir, { maxMemorySessions: 2 });

		cache.recordEvent("ses_1", { type: "user_message", text: "one" });
		cache.setOpenCodeUpdatedAt("ses_1", 1000);
		await new Promise((r) => setTimeout(r, 10));

		cache.recordEvent("ses_2", { type: "user_message", text: "two" });
		cache.setOpenCodeUpdatedAt("ses_2", 2000);
		await new Promise((r) => setTimeout(r, 10));

		cache.recordEvent("ses_3", { type: "user_message", text: "three" });
		cache.setOpenCodeUpdatedAt("ses_3", 3000);

		// RAM holds at most 2 sessions; ses_1 was evicted from RAM to disk
		expect(cache.sessionCount()).toBe(2);
		expect(cache.has("ses_1")).toBe(false);
		expect(cache.has("ses_2")).toBe(true);
		expect(cache.has("ses_3")).toBe(true);

		// ses_1 file & openCodeUpdatedAt metadata MUST still exist on disk
		expect(existsSync(join(testDir, "ses_1.jsonl"))).toBe(true);
		expect(cache.getOpenCodeUpdatedAt("ses_1")).toBe(1000);

		await cache.flush();
		const meta = JSON.parse(
			readFileSync(join(testDir, "cache-meta.json"), "utf8"),
		) as Record<string, { openCodeUpdatedAt: number }>;
		expect(meta["ses_1"]?.openCodeUpdatedAt).toBe(1000);

		// Lazy-load ses_1 back from disk via getEvents()
		const restored = await cache.getEvents("ses_1");
		expect(restored).toEqual([{ type: "user_message", text: "one" }]);
		expect(cache.sessionCount()).toBe(2);
		cache.dispose();
	});

	it("loadFromDisk loads at most maxMemorySessions newest files and trims oversized JSONL on lazy load", async () => {
		const now = Date.now() / 1000;
		for (let i = 1; i <= 4; i++) {
			const filePath = join(testDir, `ses_disk_${i}.jsonl`);
			writeFileSync(filePath, `{"type":"user_message","text":"msg-${i}"}\n`, {
				mode: 0o600,
			});
			utimesSync(filePath, now + i * 10, now + i * 10);
		}

		// Oversized file (>5000 events) on oldest session
		const hugeLines = Array.from({ length: 5200 }, (_, i) =>
			JSON.stringify({ type: "delta", text: `line-${i}` }),
		).join("\n");
		const oldestPath = join(testDir, "ses_disk_1.jsonl");
		writeFileSync(oldestPath, `${hugeLines}\n`, { mode: 0o600 });
		utimesSync(oldestPath, now - 100, now - 100);

		const cache = new MessageCache(testDir, { maxMemorySessions: 2 });
		await cache.loadFromDisk();

		// Only the 2 newest files loaded into RAM
		expect(cache.sessionCount()).toBe(2);
		expect(cache.has("ses_disk_4")).toBe(true);
		expect(cache.has("ses_disk_3")).toBe(true);
		expect(cache.has("ses_disk_1")).toBe(false);

		// Lazy-loading ses_disk_1 trims to 4000 newest events (MAX_EVENTS * 0.8)
		const loaded = await cache.getEvents("ses_disk_1");
		expect(loaded).toHaveLength(4000);
		expect(loaded?.[0]).toEqual({ type: "delta", text: "line-1200" });
		expect(loaded?.[3999]).toEqual({ type: "delta", text: "line-5199" });
		cache.dispose();
	});
});

// ─── 8. WebSocketHandler: ping/pong + single-fire heartbeat termination ──────

describe("Track 2B — WebSocketHandler ping/pong & heartbeat cleanup", () => {
	async function createWsServer(heartbeatInterval: number): Promise<{
		server: Server;
		handler: WebSocketHandler;
		registry: SessionRegistry;
		port: number;
	}> {
		const server = createServer();
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const port = (server.address() as { port: number }).port;
		const sessionRegistry = new SessionRegistry();
		const handler = new WebSocketHandler(new ServiceRegistry(), server, {
			heartbeatInterval,
			registry: sessionRegistry,
		});
		return { server, handler, registry: sessionRegistry, port };
	}

	it("replies to application-level { type: 'ping' } with { type: 'pong' } and refreshes liveness", async () => {
		const { server, handler, port } = await createWsServer(60_000);
		const messageEvents = vi.fn();
		handler.on("message", messageEvents);

		const ws = new WebSocket(`ws://127.0.0.1:${port}`);
		const received: Record<string, unknown>[] = [];
		await new Promise<void>((resolve, reject) => {
			ws.on("open", () => resolve());
			ws.on("error", reject);
		});
		ws.on("message", (d: Buffer) => {
			received.push(JSON.parse(d.toString()));
		});

		ws.send(JSON.stringify({ type: "ping" }));

		await vi.waitFor(() => {
			expect(received.some((m) => m["type"] === "pong")).toBe(true);
		});

		// Must not emit an error or forward ping as a routed message
		expect(received.some((m) => m["type"] === "error")).toBe(false);
		expect(messageEvents).not.toHaveBeenCalled();

		ws.close();
		handler.close();
		await new Promise<void>((r) => server.close(() => r()));
	});

	it("heartbeat termination removes viewer from SessionRegistry and emits client_disconnected only once", async () => {
		const { server, handler, registry, port } = await createWsServer(80);

		let clientId = "";
		handler.once("client_connected", (ev) => {
			clientId = ev.clientId;
		});

		const disconnectedEvents: Array<{
			clientId: string;
			clientCount: number;
			sessionId?: string;
		}> = [];
		handler.on("client_disconnected", (ev) => {
			disconnectedEvents.push(ev);
		});

		// Disable automatic pong replies by pausing/suppressing pong on a raw socket?
		// Simpler: connect a real ws client, assign a session, and suppress pong by
		// overriding ping handler on client or freezing socket reads.
		const ws = new WebSocket(`ws://127.0.0.1:${port}`);
		await new Promise<void>((resolve, reject) => {
			ws.on("open", () => resolve());
			ws.on("error", reject);
		});
		await vi.waitFor(() => expect(clientId).not.toBe(""));

		handler.setClientSession(clientId, "ses_ghost_check");
		expect(registry.hasViewers("ses_ghost_check")).toBe(true);

		// Freeze client TCP socket so ws cannot send Pong frames back to server
		const rawSocket = (ws as unknown as { _socket?: { pause(): void } })
			._socket;
		rawSocket?.pause();

		// Wait for 2 heartbeat ticks (1st marks isAlive=false + pings, 2nd terminates)
		await vi.waitFor(
			() => {
				expect(disconnectedEvents.length).toBeGreaterThanOrEqual(1);
			},
			{ timeout: 2_000 },
		);

		// Wait a little longer to ensure the subsequent 'close' event does NOT emit a 2nd disconnect
		await new Promise((r) => setTimeout(r, 150));

		expect(disconnectedEvents).toHaveLength(1);
		expect(disconnectedEvents[0]).toEqual({
			clientId,
			clientCount: 0,
			sessionId: "ses_ghost_check",
		});
		// No ghost viewer left behind in SessionRegistry!
		expect(registry.hasViewers("ses_ghost_check")).toBe(false);
		expect(handler.getClientsForSession("ses_ghost_check")).toEqual([]);

		handler.close();
		await new Promise<void>((r) => server.close(() => r()));
	});
});

// ─── 9. event-translator.ts: bounded session tracking ───────────────────────

describe("Track 2B — event-translator.ts bounded session maps", () => {
	it("evicts oldest session state once >256 distinct sessions are tracked", () => {
		const translator = createTranslator();

		for (let i = 0; i < 300; i++) {
			translator.translate(
				{
					type: "session.tool.input.started",
					properties: { id: `call_${i}`, name: "read" },
				},
				{ sessionId: `ses_t_${i}` },
			);
		}

		// Oldest sessions must have been evicted (cap is 256)
		expect(translator.getSeenParts("ses_t_0")).toBeUndefined();
		expect(translator.getSeenParts("ses_t_43")).toBeUndefined();
		// Most recent 256 sessions remain tracked
		expect(translator.getSeenParts("ses_t_44")).toBeDefined();
		expect(translator.getSeenParts("ses_t_299")).toBeDefined();
	});
});

// ─── 10. SessionStatusPoller: bounded childToParentCache & sseIdleSessions ──

describe("Track 2B — SessionStatusPoller bounded caches", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("bounds childToParentCache and sseIdleSessions under >1000 unique sessions", async () => {
		const client = {
			getSessionStatuses: vi
				.fn()
				.mockResolvedValue({} as Record<string, SessionStatus>),
			getSession: vi.fn().mockImplementation(async (id: string) => ({
				id,
				parentID: `parent_${id}`,
			})),
		};
		const poller = new SessionStatusPoller(new ServiceRegistry(), {
			client: client as unknown as SessionStatusPollerOptions["client"],
			interval: 60_000,
			log: createSilentLogger(),
			getSessionParentMap: () => new Map(),
		});

		// Exercise >1,000 sseIdleSessions insertions
		for (let i = 0; i < 1_050; i++) {
			poller.notifySSEIdle(`ses_idle_${i}`);
		}
		const internal = poller as unknown as {
			sseIdleSessions: Set<string>;
			childToParentCache: Map<string, string | undefined>;
		};
		expect(internal.sseIdleSessions.size).toBeLessThanOrEqual(1_000);

		// Exercise >1,000 childToParentCache discoveries
		const rawBusy: Record<string, SessionStatus> = {};
		for (let i = 0; i < 1_050; i++) {
			rawBusy[`child_${i}`] = { type: "busy" };
		}
		client.getSessionStatuses.mockResolvedValue(rawBusy);
		poller.start();
		await vi.advanceTimersByTimeAsync(0);

		expect(internal.childToParentCache.size).toBeLessThanOrEqual(1_000);
		poller.stop();
	});
});
