// ─── Slice 2: SSE Integrity, MessageCache Merge/LRU/TTL, Permission & Question Bridges ───

import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PermissionBridge } from "../../../src/lib/bridges/permission-bridge.js";
import { QuestionBridge } from "../../../src/lib/bridges/question-bridge.js";
import { ServiceRegistry } from "../../../src/lib/daemon/service-registry.js";
import {
	handleAskUserResponse,
	handlePermissionResponse,
	handleQuestionReject,
} from "../../../src/lib/handlers/permissions.js";
import type { HandlerDeps } from "../../../src/lib/handlers/types.js";
import { createSilentLogger } from "../../../src/lib/logger.js";
import { createTranslator } from "../../../src/lib/relay/event-translator.js";
import { MessageCache } from "../../../src/lib/relay/message-cache.js";
import { PendingUserMessages } from "../../../src/lib/relay/pending-user-messages.js";
import { SSEConsumer } from "../../../src/lib/relay/sse-consumer.js";
import {
	rehydratePendingPermissions,
	rehydratePendingQuestions,
} from "../../../src/lib/relay/sse-rehydration.js";
import {
	handleSSEEvent,
	type SSEWiringDeps,
	wireSSEConsumer,
} from "../../../src/lib/relay/sse-wiring.js";
import { wireTimers } from "../../../src/lib/relay/timer-wiring.js";
import { ToolContentStore } from "../../../src/lib/relay/tool-content-store.js";
import { RateLimiter } from "../../../src/lib/server/rate-limiter.js";
import { SessionOverrides } from "../../../src/lib/session/session-overrides.js";
import type {
	PermissionId,
	RelayMessage,
} from "../../../src/lib/shared-types.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "conduit-slice2-cache-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	while (tempDirs.length > 0) {
		const d = tempDirs.pop();
		if (d) rmSync(d, { recursive: true, force: true });
	}
});

describe("SSEConsumer Last-Event-ID tracking (M17)", () => {
	it("tracks incoming SSE id: fields and sends Last-Event-ID header on reconnect", async () => {
		const seenHeaders: Array<Record<string, string>> = [];
		let callCount = 0;

		vi.stubGlobal(
			"fetch",
			vi.fn(async (_url: string, init?: RequestInit) => {
				callCount++;
				seenHeaders.push({
					...((init?.headers ?? {}) as Record<string, string>),
				});
				const encoder = new TextEncoder();
				const stream = new ReadableStream<Uint8Array>({
					start(controller) {
						if (callCount === 1) {
							controller.enqueue(
								encoder.encode(
									'id: evt-42\ndata: {"type":"session.text.delta","properties":{"sessionID":"s1","assistantMessageID":"m1","ordinal":0,"delta":"hi"}}\n\n',
								),
							);
							controller.close(); // triggers reconnect
						} else {
							controller.enqueue(
								encoder.encode(
									'id: evt-43\ndata: {"type":"server.connected","properties":{}}\n\n',
								),
							);
						}
					},
				});
				return new Response(stream, {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				});
			}),
		);

		const registry = new ServiceRegistry();
		const consumer = new SSEConsumer(registry, {
			baseUrl: "http://127.0.0.1:4096",
			backoff: { baseDelay: 5, maxDelay: 10 },
			log: createSilentLogger(),
		});

		const reconnected = new Promise<void>((resolve) => {
			let connects = 0;
			consumer.on("connected", () => {
				connects++;
				if (connects === 2) resolve();
			});
		});

		await consumer.connect();
		await reconnected;

		expect(seenHeaders[0]?.["Last-Event-ID"]).toBeUndefined();
		expect(seenHeaders[1]?.["Last-Event-ID"]).toBe("evt-42");
		await consumer.disconnect();
	});
});

describe("SSE reconnect session reconciliation (H6)", () => {
	it("invalidates MessageCache, rebuilds translator state, and pushes fresh REST history to viewers on reconnect", async () => {
		const fakeConsumer = new EventEmitter();
		const sentToClients: Array<{ clientId: string; msg: RelayMessage }> = [];
		const messageCache = {
			remove: vi.fn(),
			recordEvent: vi.fn(),
			setOpenCodeUpdatedAt: vi.fn(),
		};
		const getMessages = vi.fn().mockResolvedValue([
			{
				id: "m1",
				parts: [{ id: "tool_1", type: "tool", tool: "read" }],
			},
		]);
		const loadPreRenderedHistory = vi.fn().mockResolvedValue({
			messages: [{ id: "m1", role: "assistant", parts: [] }],
			hasMore: false,
		});

		const deps = {
			translator: createTranslator(),
			sessionMgr: {
				recordMessageActivity: vi.fn(),
				loadPreRenderedHistory,
				getSessionParentMap: () => new Map(),
				setPendingQuestionCounts: vi.fn(),
			},
			messageCache,
			pendingUserMessages: new PendingUserMessages(),
			permissionBridge: new PermissionBridge(),
			overrides: new SessionOverrides(new ServiceRegistry()),
			toolContentStore: new ToolContentStore(),
			wsHandler: {
				broadcast: vi.fn(),
				sendToSession: vi.fn(),
				getClientsForSession: vi.fn((sid: string) =>
					sid === "ses_busy" ? ["c1"] : [],
				),
				sendTo: vi.fn((clientId: string, msg: RelayMessage) =>
					sentToClients.push({ clientId, msg }),
				),
			},
			log: createSilentLogger(),
			pipelineLog: createSilentLogger(),
			getSessionStatuses: () => ({ ses_busy: { type: "busy" as const } }),
			getViewedSessionIds: () => ["ses_busy"],
			getMessages,
		} as unknown as SSEWiringDeps;

		wireSSEConsumer(deps, fakeConsumer as unknown as SSEConsumer);

		// First connect: no reconnect reconciliation yet
		fakeConsumer.emit("connected");
		await Promise.resolve();
		expect(messageCache.remove).not.toHaveBeenCalled();

		// Disconnect + reconnect: reconciles busy/viewed session
		fakeConsumer.emit("disconnected", new Error("drop"));
		fakeConsumer.emit("connected");
		await new Promise((r) => setTimeout(r, 15));

		expect(messageCache.remove).toHaveBeenCalledWith("ses_busy");
		expect(getMessages).toHaveBeenCalledWith("ses_busy");
		expect(loadPreRenderedHistory).toHaveBeenCalledWith("ses_busy");
		expect(sentToClients).toContainEqual({
			clientId: "c1",
			msg: {
				type: "session_switched",
				id: "ses_busy",
				history: {
					messages: [{ id: "m1", role: "assistant", parts: [] }],
					hasMore: false,
				},
			},
		});
	});
});

describe("MessageCache async load merge, LRU disk-prefix hydration & TTL/orphan pruning (H7, M7)", () => {
	it("deduplicates concurrent getEvents() loads and merges live recordEvent() appends during disk I/O", async () => {
		const dir = makeTempDir();
		writeFileSync(
			join(dir, "ses_race.jsonl"),
			'{"type":"delta","text":"from-disk-1"}\n{"type":"delta","text":"from-disk-2"}\n',
		);

		const cache = new MessageCache(dir);
		const loadSpy = vi.spyOn(
			cache as unknown as { loadFromFile: (id: string) => Promise<unknown> },
			"loadFromFile",
		);
		// Start two concurrent getEvents() calls before disk I/O finishes
		const p1 = cache.getEvents("ses_race");
		const p2 = cache.getEvents("ses_race");

		// Live SSE event arrives synchronously while readFile() is in flight
		cache.recordEvent("ses_race", { type: "delta", text: "live-during-load" });

		const [res1, res2] = await Promise.all([p1, p2]);
		expect(loadSpy).toHaveBeenCalledTimes(1);
		expect(res1).toEqual([
			{ type: "delta", text: "from-disk-1" },
			{ type: "delta", text: "from-disk-2" },
			{ type: "delta", text: "live-during-load" },
		]);
		expect(res2).toEqual(res1);
		cache.dispose();
	});

	it("hydrates disk prefix when recordEvent() hits an LRU-evicted session (no split-brain)", async () => {
		const dir = makeTempDir();
		const cache = new MessageCache(dir, { maxMemorySessions: 2 });

		// Populate 3 sessions so ses_old is LRU-evicted from RAM to disk
		cache.recordEvent("ses_old", { type: "user_message", text: "first" });
		cache.recordEvent("ses_old", { type: "delta", text: "reply-1" });
		await cache.flush();

		cache.recordEvent("ses_two", { type: "delta", text: "two" });
		cache.recordEvent("ses_three", { type: "delta", text: "three" });

		// ses_old was evicted from RAM
		expect(cache.has("ses_old")).toBe(false);

		// New SSE event arrives for ses_old while it's evicted from RAM
		cache.recordEvent("ses_old", { type: "delta", text: "reply-2" });

		// getEvents() MUST hydrate and prepend the disk prefix rather than returning only [reply-2]
		const events = await cache.getEvents("ses_old");
		expect(events).toEqual([
			{ type: "user_message", text: "first" },
			{ type: "delta", text: "reply-1" },
			{ type: "delta", text: "reply-2" },
		]);
		cache.dispose();
	});

	it("prunes expired .jsonl files via TTL and prunes orphaned sessions via pruneOrphans()", async () => {
		const dir = makeTempDir();
		const oldFile = join(dir, "ses_expired.jsonl");
		const freshFile = join(dir, "ses_fresh.jsonl");
		const orphanFile = join(dir, "ses_orphan.jsonl");

		writeFileSync(oldFile, '{"type":"delta","text":"old"}\n');
		writeFileSync(freshFile, '{"type":"delta","text":"fresh"}\n');
		writeFileSync(orphanFile, '{"type":"delta","text":"orphan"}\n');

		// Backdate ses_expired.jsonl by 30 days
		const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
		utimesSync(oldFile, thirtyDaysAgo, thirtyDaysAgo);

		const cache = new MessageCache(dir, {
			ttlMs: 14 * 24 * 60 * 60 * 1000,
		});
		const expired = await cache.pruneExpired();
		expect(expired).toEqual(["ses_expired"]);
		expect(await cache.getEvents("ses_expired")).toBeNull();

		const orphans = await cache.pruneOrphans(["ses_fresh"]);
		expect(orphans).toEqual(["ses_orphan"]);
		expect(await cache.getEvents("ses_orphan")).toBeNull();
		expect(await cache.getEvents("ses_fresh")).toEqual([
			{ type: "delta", text: "fresh" },
		]);
		cache.dispose();
	});
});

describe("Permission ghost pruning, timestamp preservation & timeout/reply claim lock (H9, L4)", () => {
	it("prunes ghost entries when upstream returns [] and preserves original timestamps on still-pending entries", async () => {
		let now = 1_000;
		const bridge = new PermissionBridge({ now: () => now });
		bridge.onPermissionRequest({
			type: "permission.asked",
			properties: { id: "p_keep", sessionID: "s1", action: "read" },
		});
		bridge.onPermissionRequest({
			type: "permission.asked",
			properties: { id: "p_ghost", sessionID: "s1", action: "bash" },
		});

		now = 60_000;
		const broadcast: RelayMessage[] = [];
		const sseDeps = {
			permissionBridge: bridge,
			overrides: new SessionOverrides(new ServiceRegistry()),
			sessionMgr: { getSessionParentMap: () => new Map() },
			wsHandler: {
				broadcast: vi.fn((m: RelayMessage) => broadcast.push(m)),
				sendToSession: vi.fn(),
				getClientsForSession: vi.fn().mockReturnValue([]),
			},
			log: createSilentLogger(),
			listPendingPermissions: vi
				.fn()
				.mockResolvedValueOnce([
					{ id: "p_keep", permission: "read", sessionID: "s1" },
				])
				.mockResolvedValueOnce([]),
		} as unknown as SSEWiringDeps;

		// Reconnect 1: p_ghost is pruned, p_keep retains timestamp=1_000
		rehydratePendingPermissions(sseDeps, () => true);
		await Promise.resolve();
		await Promise.resolve();

		expect(broadcast).toContainEqual({
			type: "permission_resolved",
			requestId: "p_ghost",
			decision: "resolved",
		});
		expect(bridge.getPending()).toHaveLength(1);
		expect(bridge.getPending()[0]?.timestamp).toBe(1_000);

		// Reconnect 2: upstream returns [] -> p_keep is also pruned
		rehydratePendingPermissions(sseDeps, () => true);
		await Promise.resolve();
		await Promise.resolve();

		expect(broadcast).toContainEqual({
			type: "permission_resolved",
			requestId: "p_keep",
			decision: "resolved",
		});
		expect(bridge.size).toBe(0);
	});

	it("shares per-relay atomic claim lock between user permission reply and 5-minute timeout expiry", async () => {
		vi.useFakeTimers();
		let now = 0;
		const bridge = new PermissionBridge({ timeoutMs: 300_000, now: () => now });
		const sharedLocks = new Set<string>();

		bridge.onPermissionRequest({
			type: "permission.asked",
			properties: { id: "p_race", sessionID: "s1", action: "read" },
		});

		let resolveReply!: () => void;
		const replyPermission = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					resolveReply = resolve;
				}),
		);
		const broadcast = vi.fn();

		const { timeoutTimer, rateLimitCleanupTimer } = wireTimers({
			permissionBridge: bridge,
			rateLimiter: new RateLimiter(),
			wsHandler: { broadcast } as unknown as Parameters<
				typeof wireTimers
			>[0]["wsHandler"],
			client: { replyPermission },
			inFlightPermissionReplies: sharedLocks,
		});

		const handlerDeps = {
			wsHandler: {
				broadcast,
				sendTo: vi.fn(),
				getClientSession: vi.fn().mockReturnValue("s1"),
				getClientsForSession: vi.fn().mockReturnValue(["c1"]),
				sendToSession: vi.fn(),
				setClientSession: vi.fn(),
			},
			client: { replyPermission },
			sessionMgr: { getSessionParentMap: () => new Map() },
			permissionBridge: bridge,
			inFlightPermissionReplies: sharedLocks,
			overrides: new SessionOverrides(new ServiceRegistry()),
			log: createSilentLogger(),
			config: { projectDir: "/tmp", slug: "p" },
		} as unknown as HandlerDeps;

		// User starts approving right at the 5-minute boundary
		const replyPromise = handlePermissionResponse(handlerDeps, "c1", {
			requestId: "p_race" as PermissionId,
			decision: "allow",
		});

		// Timer fires while user approval is still in-flight!
		now = 300_001;
		await vi.advanceTimersByTimeAsync(30_000);

		// Timeout must NOT send a competing reject or timeout broadcast
		expect(replyPermission).toHaveBeenCalledTimes(1);
		expect(replyPermission).toHaveBeenCalledWith({
			id: "p_race",
			sessionId: "s1",
			decision: "once",
		});
		expect(broadcast).not.toHaveBeenCalledWith(
			expect.objectContaining({ decision: "timeout" }),
		);

		resolveReply();
		await replyPromise;

		expect(broadcast).toHaveBeenCalledWith({
			type: "permission_resolved",
			requestId: "p_race",
			decision: "once",
		});

		clearInterval(timeoutTimer);
		clearInterval(rateLimitCleanupTimer);
	});
});

describe("QuestionBridge owning-session routing (H10)", () => {
	it("tracks toolId -> sessionId on form.created / rehydration and routes replies & rejects to owning session", async () => {
		const questionBridge = new QuestionBridge();
		const sessionSent: Array<{ sessionId: string; msg: RelayMessage }> = [];
		const sseDeps = {
			translator: createTranslator(),
			sessionMgr: {
				recordMessageActivity: vi.fn(),
				incrementPendingQuestionCount: vi.fn(),
				decrementPendingQuestionCount: vi.fn(),
				setPendingQuestionCounts: vi.fn(),
				getSessionParentMap: () => new Map(),
			},
			messageCache: {
				recordEvent: vi.fn(),
				setOpenCodeUpdatedAt: vi.fn(),
			},
			pendingUserMessages: new PendingUserMessages(),
			permissionBridge: new PermissionBridge(),
			questionBridge,
			overrides: new SessionOverrides(new ServiceRegistry()),
			toolContentStore: new ToolContentStore(),
			wsHandler: {
				broadcast: vi.fn(),
				sendToSession: vi.fn((sessionId: string, msg: RelayMessage) =>
					sessionSent.push({ sessionId, msg }),
				),
				getClientsForSession: vi.fn().mockReturnValue(["c1"]),
			},
			log: createSilentLogger(),
			pipelineLog: createSilentLogger(),
			listPendingQuestions: vi.fn().mockResolvedValue([
				{
					id: "frm_rehyd",
					sessionID: "ses_owner_2",
					questions: [{ question: "Proceed?" }],
				},
			]),
		} as unknown as SSEWiringDeps;

		// 1. form.created event for ses_owner_1
		handleSSEEvent(sseDeps, {
			type: "form.created",
			properties: {
				sessionID: "ses_owner_1",
				form: {
					id: "frm_live",
					fields: [{ key: "ans", title: "Pick one", type: "text" }],
				},
			},
		});
		expect(questionBridge.getSessionId("frm_live")).toBe("ses_owner_1");
		expect(sessionSent[0]?.msg).toMatchObject({
			type: "ask_user",
			toolId: "frm_live",
			sessionId: "ses_owner_1",
		});

		// 2. Rehydration records frm_rehyd -> ses_owner_2 and includes sessionId
		rehydratePendingQuestions(sseDeps, () => true);
		await Promise.resolve();
		await Promise.resolve();
		expect(questionBridge.getSessionId("frm_rehyd")).toBe("ses_owner_2");
		expect(sessionSent.at(-1)?.msg).toMatchObject({
			type: "ask_user",
			toolId: "frm_rehyd",
			sessionId: "ses_owner_2",
		});

		// Also re-record frm_live since reconcile pruned it
		questionBridge.recordQuestion("frm_live", "ses_owner_1");

		// 3. Client is currently viewing a DIFFERENT session ("ses_other_tab")
		const replyQuestion = vi.fn().mockResolvedValue(undefined);
		const rejectQuestion = vi.fn().mockResolvedValue(undefined);
		const decrement = vi.fn();
		const handlerDeps = {
			wsHandler: {
				broadcast: vi.fn(),
				sendTo: vi.fn(),
				getClientSession: vi.fn().mockReturnValue("ses_other_tab"),
				getClientsForSession: vi.fn().mockReturnValue(["c1"]),
				sendToSession: vi.fn(),
				setClientSession: vi.fn(),
			},
			client: { replyQuestion, rejectQuestion },
			sessionMgr: { decrementPendingQuestionCount: decrement },
			permissionBridge: new PermissionBridge(),
			questionBridge,
			overrides: new SessionOverrides(new ServiceRegistry()),
			log: createSilentLogger(),
		} as unknown as HandlerDeps;

		await handleAskUserResponse(handlerDeps, "c1", {
			toolId: "frm_live",
			answers: { ans: "yes" },
		});
		expect(replyQuestion).toHaveBeenCalledWith({
			id: "frm_live",
			sessionId: "ses_owner_1",
			answers: [["yes"]],
		});
		expect(decrement).toHaveBeenCalledWith("ses_owner_1", "frm_live");
		expect(questionBridge.getSessionId("frm_live")).toBeUndefined();

		await handleQuestionReject(handlerDeps, "c1", { toolId: "frm_rehyd" });
		expect(rejectQuestion).toHaveBeenCalledWith("frm_rehyd", "ses_owner_2");
		expect(decrement).toHaveBeenCalledWith("ses_owner_2", "frm_rehyd");
		expect(questionBridge.getSessionId("frm_rehyd")).toBeUndefined();
	});
});
