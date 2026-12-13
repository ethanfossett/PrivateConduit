// @vitest-environment jsdom
// ─── Track 2D Frontend Reliability Regression Tests ──────────────────────────
// Targeted regression suite for Workstream 2D:
// 1. Healthy WS preservation & fast dead-socket wake probe + offline queue clear
// 2. Leading+trailing 50ms stream throttle, thinking batching, O(1) in-place updates,
//    Track 1 XSS invariant, clearSessionCaches, and restoreCachedMessages registry seed
// 3. Unified atomic session_switched (events & history) replay pipeline
// 4. ScrollController.onPrepend programmatic scroll guard
// 5. Terminal timer/adapter cleanup & UI storage/confirm safety

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const localStorageMock = vi.hoisted(() => {
	let store: Record<string, string> = {};
	const mock = {
		getItem: vi.fn((key: string) => store[key] ?? null),
		setItem: vi.fn((key: string, value: string) => {
			store[key] = value;
		}),
		removeItem: vi.fn((key: string) => {
			delete store[key];
		}),
		clear: vi.fn(() => {
			store = {};
		}),
		get length() {
			return Object.keys(store).length;
		},
		key: vi.fn((_: number) => null),
	};
	Object.defineProperty(globalThis, "localStorage", {
		value: mock,
		writable: true,
		configurable: true,
	});
	return mock;
});

vi.mock("dompurify", () => ({
	default: {
		sanitize: (html: string) => html,
	},
}));

import {
	addUserMessage,
	beginReplayBatch,
	chatState,
	clearMessages,
	commitReplayFinal,
	flushPendingRender,
	handleDelta,
	handleDone,
	handleThinkingDelta,
	handleThinkingStart,
	handleThinkingStop,
	handleToolExecuting,
	handleToolResult,
	handleToolStart,
	historyState,
	isEventsHasMore,
	phaseStartReplay,
	restoreCachedMessages,
	STREAM_THROTTLE_MS,
	stashSessionMessages,
} from "../../../src/lib/frontend/stores/chat.svelte.js";
import { createScrollController } from "../../../src/lib/frontend/stores/scroll-controller.svelte.js";
import {
	clearSessionState,
	sessionState,
	switchToSession,
} from "../../../src/lib/frontend/stores/session.svelte.js";
import {
	destroyAll,
	handlePtyCreated,
	handlePtyDeleted,
	handlePtyError,
	handlePtyList,
	pasteToTerminal,
	registerTerminalAdapter,
	terminalState,
} from "../../../src/lib/frontend/stores/terminal.svelte.js";
import {
	collapseSidebar,
	confirm,
	expandSidebar,
	resetProjectUI,
	uiState,
} from "../../../src/lib/frontend/stores/ui.svelte.js";
import {
	connect,
	disconnect,
	handleMessage,
	LIVENESS_TIMEOUT_MS,
	wsSend,
	wsState,
} from "../../../src/lib/frontend/stores/ws.svelte.js";
import type {
	AssistantMessage,
	ThinkingMessage,
	ToolMessage,
} from "../../../src/lib/frontend/types.js";
import {
	type ConnectionRecoveryReason,
	installConnectionRecovery,
} from "../../../src/lib/frontend/utils/connection-recovery.js";
import type {
	HistoryMessage,
	RelayMessage,
} from "../../../src/lib/shared-types.js";

// ─── Fake WebSocket for WS lifecycle tests ──────────────────────────────────

class MockWebSocket extends EventTarget {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;

	static instances: MockWebSocket[] = [];

	readonly url: string;
	readyState = MockWebSocket.CONNECTING;
	sent: string[] = [];
	closeCount = 0;
	throwOnSend = false;

	constructor(url: string) {
		super();
		this.url = url;
		MockWebSocket.instances.push(this);
	}

	send(data: string): void {
		if (this.throwOnSend) throw new Error("Socket broken");
		this.sent.push(data);
	}

	close(): void {
		this.closeCount++;
		this.readyState = MockWebSocket.CLOSED;
		this.dispatchEvent(new Event("close"));
	}

	simulateOpen(): void {
		this.readyState = MockWebSocket.OPEN;
		this.dispatchEvent(new Event("open"));
	}

	simulateMessage(payload: Record<string, unknown>): void {
		this.dispatchEvent(
			new MessageEvent("message", { data: JSON.stringify(payload) }),
		);
	}
}

function makeHistoryMessage(
	id: string,
	role: "user" | "assistant",
	text: string,
): HistoryMessage {
	return {
		id,
		role,
		parts: [{ id: `${id}-p1`, type: "text", text }],
	} as HistoryMessage;
}

// ─── 1. WS Preservation, Wake Liveness Probe & Offline Queue ────────────────

describe("1. WS healthy preservation, wake liveness probe & offline queue", () => {
	let origWebSocket: typeof globalThis.WebSocket;
	let origFetch: typeof globalThis.fetch;

	beforeEach(() => {
		vi.useFakeTimers();
		MockWebSocket.instances = [];
		origWebSocket = globalThis.WebSocket;
		origFetch = globalThis.fetch;
		vi.stubGlobal("WebSocket", MockWebSocket);
		vi.stubGlobal(
			"fetch",
			vi.fn(() => Promise.resolve({ ok: false })),
		);
		Object.defineProperty(document, "visibilityState", {
			value: "visible",
			configurable: true,
			writable: true,
		});
		clearMessages();
		clearSessionState();
	});

	afterEach(() => {
		disconnect();
		vi.stubGlobal("WebSocket", origWebSocket);
		vi.stubGlobal("fetch", origFetch);
		vi.useRealTimers();
	});

	it("connection-recovery passes reason while staying 0-arg compatible", () => {
		const reasons: Array<ConnectionRecoveryReason | undefined> = [];
		const cleanup = installConnectionRecovery((reason) => reasons.push(reason));

		Object.defineProperty(document, "visibilityState", {
			value: "hidden",
			configurable: true,
			writable: true,
		});
		document.dispatchEvent(new Event("visibilitychange"));
		Object.defineProperty(document, "visibilityState", {
			value: "visible",
			configurable: true,
			writable: true,
		});
		document.dispatchEvent(new Event("visibilitychange"));
		window.dispatchEvent(new Event("online"));
		window.dispatchEvent(
			Object.assign(new Event("pageshow"), { persisted: true }),
		);

		expect(reasons).toEqual(["visibility", "online", "pageshow"]);
		cleanup();
	});

	it("preserves healthy OPEN socket on visibility wake, probes ping, and cancels timeout on pong", () => {
		connect("proj-a");
		expect(MockWebSocket.instances).toHaveLength(1);
		// biome-ignore lint/style/noNonNullAssertion: test just verified length
		const ws1 = MockWebSocket.instances[0]!;
		ws1.simulateOpen();
		expect(wsState.status).toBe("connected");

		// Hide then foreground the tab
		Object.defineProperty(document, "visibilityState", {
			value: "hidden",
			configurable: true,
			writable: true,
		});
		document.dispatchEvent(new Event("visibilitychange"));
		Object.defineProperty(document, "visibilityState", {
			value: "visible",
			configurable: true,
			writable: true,
		});
		document.dispatchEvent(new Event("visibilitychange"));

		// Socket MUST stay open — no teardown, one ping sent
		expect(MockWebSocket.instances).toHaveLength(1);
		expect(ws1.closeCount).toBe(0);
		expect(ws1.sent).toEqual([JSON.stringify({ type: "ping" })]);

		// Server responds with pong before deadline
		vi.advanceTimersByTime(500);
		ws1.simulateMessage({ type: "pong" });

		// Even well past LIVENESS_TIMEOUT_MS, socket remains intact
		vi.advanceTimersByTime(LIVENESS_TIMEOUT_MS * 2);
		expect(MockWebSocket.instances).toHaveLength(1);
		expect(ws1.closeCount).toBe(0);
	});

	it("reconnects promptly after LIVENESS_TIMEOUT_MS if OPEN socket is half-open (no reply)", () => {
		connect("proj-a");
		// biome-ignore lint/style/noNonNullAssertion: test setup creates socket
		const ws1 = MockWebSocket.instances[0]!;
		ws1.simulateOpen();

		// Trigger wake probe via online event
		window.dispatchEvent(new Event("online"));
		expect(MockWebSocket.instances).toHaveLength(1);
		expect(ws1.sent).toEqual([JSON.stringify({ type: "ping" })]);

		// No reply arrives before timeout
		vi.advanceTimersByTime(LIVENESS_TIMEOUT_MS);

		// Should have closed stale ws1 and opened ws2
		expect(ws1.closeCount).toBe(1);
		expect(MockWebSocket.instances).toHaveLength(2);
	});

	it("immediately reconnects if wake ping send() throws", () => {
		connect("proj-a");
		// biome-ignore lint/style/noNonNullAssertion: test setup creates socket
		const ws1 = MockWebSocket.instances[0]!;
		ws1.simulateOpen();
		ws1.throwOnSend = true;

		window.dispatchEvent(new Event("online"));

		expect(MockWebSocket.instances).toHaveLength(2);
		expect(ws1.closeCount).toBe(1);
	});

	it("immediately reconnects CLOSED socket on online event without waiting for backoff", () => {
		connect("proj-a");
		// biome-ignore lint/style/noNonNullAssertion: test setup creates socket
		const ws1 = MockWebSocket.instances[0]!;
		ws1.simulateOpen();
		ws1.close(); // schedules backoff timer

		expect(MockWebSocket.instances).toHaveLength(1);
		window.dispatchEvent(new Event("online"));
		expect(MockWebSocket.instances).toHaveLength(2);
	});

	it("coalesces wake events while CONNECTING", () => {
		connect("proj-a");
		expect(MockWebSocket.instances).toHaveLength(1);
		window.dispatchEvent(new Event("online"));
		expect(MockWebSocket.instances).toHaveLength(1);
	});

	it("clears offline queue on project switch and disconnect so Project A commands never replay onto Project B", () => {
		connect("proj-a");
		// Socket is still CONNECTING (not OPEN) -> instance command queues offline
		expect(wsSend({ type: "instance_start", id: "inst-a" })).toBe(true);

		// Switch to Project B before Project A opens
		connect("proj-b");
		// biome-ignore lint/style/noNonNullAssertion: second socket created
		const wsB = MockWebSocket.instances[1]!;
		wsB.simulateOpen();

		// Project B MUST NOT receive Project A's queued command
		expect(wsB.sent).toEqual([]);

		// Same-project reconnect SHOULD preserve offline queue
		wsB.close();
		expect(wsSend({ type: "instance_start", id: "inst-b" })).toBe(true);
		window.dispatchEvent(new Event("online"));
		// biome-ignore lint/style/noNonNullAssertion: third socket created
		const wsB2 = MockWebSocket.instances[2]!;
		wsB2.simulateOpen();
		expect(wsB2.sent).toEqual([
			JSON.stringify({ type: "instance_start", id: "inst-b" }),
		]);

		// Disconnect clears offline queue
		wsB2.close();
		expect(wsSend({ type: "instance_stop", id: "inst-b" })).toBe(true);
		disconnect();
		connect("proj-b");
		// biome-ignore lint/style/noNonNullAssertion: fourth socket created
		const wsB3 = MockWebSocket.instances[3]!;
		wsB3.simulateOpen();
		expect(wsB3.sent).toEqual([]);
	});
});

// ─── 2. Streaming Throttle, Thinking Batching, O(1) Mutation & Caches ───────

describe("2. Chat streaming throttle, in-place mutation & cache integrity", () => {
	beforeEach(() => {
		clearMessages();
		clearSessionState();
		sessionState.currentId = "s-stream";
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("flushes fast streams (>12.5 tok/s) periodically instead of starving until done", () => {
		vi.setSystemTime(new Date(10_000));

		// Leading edge: first token renders immediately
		handleDelta({ type: "delta", text: "t0 " });
		const msg = chatState.messages[0] as AssistantMessage;
		expect(msg.rawText).toBe("t0 ");
		expect(msg.html).toContain("t0");

		// Stream 20 tokens at 10ms intervals (100 tok/s = 200ms total)
		const seenLengths = new Set<number>([msg.rawText.length]);
		for (let i = 1; i <= 20; i++) {
			vi.advanceTimersByTime(10);
			handleDelta({ type: "delta", text: `t${i} ` });
			seenLengths.add(
				(chatState.messages[0] as AssistantMessage).rawText.length,
			);
		}

		// Must have rendered multiple intermediate frames during the 200ms burst!
		expect(seenLengths.size).toBeGreaterThanOrEqual(4);

		// Trailing edge flushes final tokens within STREAM_THROTTLE_MS
		vi.advanceTimersByTime(STREAM_THROTTLE_MS);
		expect((chatState.messages[0] as AssistantMessage).rawText).toContain(
			"t20 ",
		);
	});

	it("mutates live assistant & thinking messages in-place without cloning chatState.messages", () => {
		vi.setSystemTime(new Date(20_000));

		handleThinkingStart({ type: "thinking_start" });
		const arrAfterThinkingStart = chatState.messages;
		handleThinkingDelta({ type: "thinking_delta", text: "step 1 " });
		vi.advanceTimersByTime(STREAM_THROTTLE_MS);
		handleThinkingDelta({ type: "thinking_delta", text: "step 2" });
		vi.advanceTimersByTime(STREAM_THROTTLE_MS);
		// Array identity unchanged during thinking deltas
		expect(chatState.messages).toBe(arrAfterThinkingStart);
		expect((chatState.messages[0] as ThinkingMessage).text).toBe(
			"step 1 step 2",
		);
		handleThinkingStop({ type: "thinking_stop" });

		handleDelta({ type: "delta", text: "hello " });
		const arrAfterDeltaStart = chatState.messages;
		for (let i = 0; i < 10; i++) {
			vi.advanceTimersByTime(STREAM_THROTTLE_MS);
			handleDelta({ type: "delta", text: `w${i} ` });
		}
		vi.advanceTimersByTime(STREAM_THROTTLE_MS);
		// Array identity unchanged across all streaming flushes
		expect(chatState.messages).toBe(arrAfterDeltaStart);
		expect((chatState.messages[1] as AssistantMessage).rawText).toContain(
			"w9 ",
		);
	});

	it("flushes buffered thinking deltas synchronously on thinking_stop, delta, tool_start, and done", () => {
		vi.setSystemTime(new Date(30_000));

		handleThinkingStart({ type: "thinking_start" });
		handleThinkingDelta({ type: "thinking_delta", text: "part1-" });
		handleThinkingDelta({ type: "thinking_delta", text: "part2" });
		// Even before timer fires, handleThinkingStop flushes buffered text
		handleThinkingStop({ type: "thinking_stop" });
		const t = chatState.messages[0] as ThinkingMessage;
		expect(t.text).toBe("part1-part2");
		expect(t.done).toBe(true);

		// Also verify handleDone flushes buffered thinking text when no thinking_stop preceded it
		handleThinkingStart({ type: "thinking_start" });
		handleThinkingDelta({ type: "thinking_delta", text: "alpha-" });
		handleThinkingDelta({ type: "thinking_delta", text: "beta" });
		handleDone({ type: "done", code: 0 });
		const t2 = chatState.messages[1] as ThinkingMessage;
		expect(t2.text).toBe("alpha-beta");
	});

	it("preserves Track 1 DOM XSS invariant: replay assistant html remains '' when needsRender is true", () => {
		phaseStartReplay();
		beginReplayBatch();
		handleDelta({ type: "delta", text: "<img src=x onerror=alert(1)>" });
		flushPendingRender();
		commitReplayFinal("s-xss");

		const assistant = chatState.messages.find(
			(m): m is AssistantMessage => m.type === "assistant",
		);
		expect(assistant).toBeDefined();
		expect(assistant?.needsRender).toBe(true);
		expect(assistant?.html).toBe("");
	});

	it("clearSessionState clears eventsHasMoreSessions and sessionMessageCache", () => {
		beginReplayBatch();
		addUserMessage("in project A");
		commitReplayFinal("s-proj-a", true);
		stashSessionMessages("s-proj-a");

		expect(isEventsHasMore("s-proj-a")).toBe(true);
		clearSessionState();

		expect(isEventsHasMore("s-proj-a")).toBe(false);
		expect(restoreCachedMessages("s-proj-a")).toBe(false);
	});

	it("restoreCachedMessages seeds ToolRegistry so live tool updates aren't dropped", () => {
		handleToolStart({ type: "tool_start", id: "tool-1", name: "Bash" });
		stashSessionMessages("s-tools");

		// Switch away clears registry
		clearMessages();
		expect(chatState.messages).toHaveLength(0);

		// Restore cached session with pending tool
		expect(restoreCachedMessages("s-tools")).toBe(true);

		// Live executing & result events MUST update the restored tool message
		handleToolExecuting({
			type: "tool_executing",
			id: "tool-1",
			name: "Bash",
			input: { command: "ls" },
		});
		handleToolResult({
			type: "tool_result",
			id: "tool-1",
			content: "README.md",
			is_error: false,
		});

		const tool = chatState.messages.find(
			(m): m is ToolMessage => m.type === "tool" && m.id === "tool-1",
		);
		expect(tool?.status).toBe("completed");
		expect(tool?.result).toBe("README.md");
	});
});

// ─── 3. Unified Atomic session_switched (events & history) Pipeline ─────────

describe("3. Unified atomic session_switched replay pipeline", () => {
	beforeEach(() => {
		clearMessages();
		clearSessionState();
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("preserves optimistic cached messages during async events replay (no blank flash) and replaces atomically", async () => {
		// Populate & stash session-b
		sessionState.currentId = "session-b";
		addUserMessage("cached B prompt");
		stashSessionMessages("session-b");

		// Switch to session-a, then back to session-b (cache hit)
		sessionState.currentId = "session-a";
		clearMessages();
		addUserMessage("A prompt");
		switchToSession("session-b", vi.fn());
		expect(chatState.messages).toHaveLength(1);
		expect((chatState.messages[0] as { text: string }).text).toBe(
			"cached B prompt",
		);

		// Large event stream (> REPLAY_CHUNK_SIZE=80) forces async yield
		const events: RelayMessage[] = Array.from({ length: 100 }, (_, i) => ({
			type: "user_message" as const,
			text: `server-ev-${i}`,
		}));

		handleMessage({
			type: "session_switched",
			id: "session-b",
			events,
		});

		// Mid-replay (before timers drain): cached message MUST STILL BE VISIBLE (no [] flash!)
		expect(chatState.messages).toHaveLength(1);
		expect((chatState.messages[0] as { text: string }).text).toBe(
			"cached B prompt",
		);
		expect(chatState.loadLifecycle).toBe("loading");

		await vi.runAllTimersAsync();

		// After commit: atomically replaced with server messages (no duplicate cached msg!)
		expect(chatState.loadLifecycle).toBe("ready");
		expect(chatState.messages).toHaveLength(50); // paged to last 50
		expect((chatState.messages[0] as { text: string }).text).toBe(
			"server-ev-50",
		);
		expect((chatState.messages[49] as { text: string }).text).toBe(
			"server-ev-99",
		);
	});

	it("buffers live events during async history conversion and drains in order after atomic commit", async () => {
		// Seed & cache session-h so we also verify no blank flash + atomic replace
		sessionState.currentId = "session-h";
		addUserMessage("optimistic cached H");
		stashSessionMessages("session-h");
		sessionState.currentId = "other";
		clearMessages();
		switchToSession("session-h", vi.fn());

		// > CHUNK(50) history messages forces yieldToEventLoop()
		const historyMessages: HistoryMessage[] = Array.from(
			{ length: 60 },
			(_, i) => makeHistoryMessage(`h-${i}`, "user", `hist-${i}`),
		);

		handleMessage({
			type: "session_switched",
			id: "session-h",
			history: { messages: historyMessages, hasMore: true },
		});

		// Optimistic message stays visible while history converts asynchronously
		expect(chatState.messages).toHaveLength(1);
		expect(chatState.loadLifecycle).toBe("loading");

		// Live events arrive MID-CONVERSION while convertHistoryAsync is yielded!
		handleMessage({
			type: "status",
			status: "processing",
			sessionId: "session-h",
		});
		handleMessage({
			type: "delta",
			text: "Live streaming after history",
		});

		// Still buffered — not interleaved into optimistic messages
		expect(chatState.messages).toHaveLength(1);

		await vi.runAllTimersAsync();

		// Atomic commit + drained live events AFTER history (60 history + 1 live assistant)
		expect(chatState.loadLifecycle).toBe("ready");
		expect(historyState.hasMore).toBe(true);
		expect(historyState.messageCount).toBe(60);
		expect(chatState.messages).toHaveLength(61);
		expect((chatState.messages[0] as { text: string }).text).toBe("hist-0");
		expect((chatState.messages[59] as { text: string }).text).toBe("hist-59");
		expect(chatState.messages[60]?.type).toBe("assistant");
		expect((chatState.messages[60] as AssistantMessage).rawText).toBe(
			"Live streaming after history",
		);
		expect(chatState.phase).toBe("streaming");
	});

	it("aborted replay finally block does not clobber the newer replay's liveEventBuffer", async () => {
		const largeHistoryA: HistoryMessage[] = Array.from({ length: 60 }, (_, i) =>
			makeHistoryMessage(`a-${i}`, "user", `A-${i}`),
		);
		const largeHistoryB: HistoryMessage[] = Array.from({ length: 60 }, (_, i) =>
			makeHistoryMessage(`b-${i}`, "user", `B-${i}`),
		);

		// Start conversion A (yields after first 50)
		handleMessage({
			type: "session_switched",
			id: "s-a",
			history: { messages: largeHistoryA, hasMore: false },
		});

		// Immediately supersede with conversion B (also yields)
		handleMessage({
			type: "session_switched",
			id: "s-b",
			history: { messages: largeHistoryB, hasMore: false },
		});

		// Advance one tick so A's yield resolves and A aborts, while B is still running or finishing
		// Send a live event for B right after A's abort tick
		handleMessage({
			type: "user_message",
			text: "live-for-B",
			sessionId: "s-b",
		});

		await vi.runAllTimersAsync();

		expect(sessionState.currentId).toBe("s-b");
		expect(chatState.messages).toHaveLength(61);
		expect((chatState.messages[0] as { text: string }).text).toBe("B-0");
		expect((chatState.messages[60] as { text: string }).text).toBe(
			"live-for-B",
		);
	});
});

// ─── 4. ScrollController.onPrepend Programmatic Guard ───────────────────────

describe("4. ScrollController.onPrepend programmatic scroll guard", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("guards onPrepend scrollTop adjustment so browser scroll event does not falsely detach", () => {
		const rafCallbacks: FrameRequestCallback[] = [];
		const origRaf = globalThis.requestAnimationFrame;
		vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
			rafCallbacks.push(cb);
			return rafCallbacks.length;
		});

		try {
			const ctrl = createScrollController(() => "ready");
			const div = document.createElement("div");
			let scrollHeightVal = 2000;
			let scrollTopVal = 1500;
			Object.defineProperty(div, "scrollHeight", {
				get: () => scrollHeightVal,
				configurable: true,
			});
			Object.defineProperty(div, "clientHeight", {
				value: 500,
				configurable: true,
			});
			Object.defineProperty(div, "scrollTop", {
				get: () => scrollTopVal,
				set: (v: number) => {
					scrollTopVal = v;
				},
				configurable: true,
			});

			ctrl.attach(div);
			expect(ctrl.isDetached).toBe(false);

			// Older history prepends 800px above current viewport
			scrollHeightVal = 2800;
			ctrl.onPrepend(2000, 100);
			// Execute rAF callback
			for (const cb of rafCallbacks) cb(16);
			expect(scrollTopVal).toBe(900);

			// Browser fires scroll event for our programmatic scrollTop assignment.
			// distFromBottom = 2800 - 900 - 500 = 1400 (> 50px) — MUST NOT detach!
			div.dispatchEvent(new Event("scroll"));
			expect(ctrl.isDetached).toBe(false);

			// After safety reset timer fires, genuine user scroll-up STILL detaches
			vi.runAllTimers();
			scrollTopVal = 200;
			div.dispatchEvent(new Event("scroll"));
			expect(ctrl.isDetached).toBe(true);

			ctrl.detach();
		} finally {
			vi.stubGlobal("requestAnimationFrame", origRaf);
		}
	});
});

// ─── 5. Terminal Timer/Adapter Cleanup & UI Storage/Confirm Safety ──────────

describe("5. Terminal cleanup & UI storage/confirm safety", () => {
	beforeEach(() => {
		destroyAll();
		resetProjectUI();
		uiState.sidebarCollapsed = false;
		localStorageMock.clear();
		localStorageMock.setItem.mockReset();
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("terminal: newer error cancels older statusMessage timer so newer message isn't wiped early", () => {
		handlePtyError({ type: "error", code: "E1", message: "First error" });
		expect(terminalState.statusMessage).toBe("First error");

		// 2s later a second error arrives
		vi.advanceTimersByTime(2000);
		handlePtyError({ type: "error", code: "E2", message: "Second error" });
		expect(terminalState.statusMessage).toBe("Second error");

		// 1.5s later (past first error's 3s deadline) — second error MUST still be visible!
		vi.advanceTimersByTime(1500);
		expect(terminalState.statusMessage).toBe("Second error");

		// After full 3s from second error, it clears
		vi.advanceTimersByTime(1500);
		expect(terminalState.statusMessage).toBeNull();
	});

	it("terminal: evicts terminalAdapters on handlePtyDeleted, handlePtyList removal, and destroyAll", () => {
		const paste = vi.fn();
		handlePtyCreated({
			type: "pty_created",
			pty: {
				id: "pty-1",
				title: "sh",
				command: "sh",
				cwd: "/",
				status: "running",
				pid: 1,
			},
		});
		handlePtyCreated({
			type: "pty_created",
			pty: {
				id: "pty-2",
				title: "sh",
				command: "sh",
				cwd: "/",
				status: "running",
				pid: 2,
			},
		});
		handlePtyCreated({
			type: "pty_created",
			pty: {
				id: "pty-3",
				title: "sh",
				command: "sh",
				cwd: "/",
				status: "running",
				pid: 3,
			},
		});
		registerTerminalAdapter("pty-1", { paste });
		registerTerminalAdapter("pty-2", { paste });
		registerTerminalAdapter("pty-3", { paste });

		// 1. handlePtyDeleted removes pty-1 adapter
		handlePtyDeleted({ type: "pty_deleted", ptyId: "pty-1" });
		expect(pasteToTerminal("pty-1", "hi")).toBe(false);
		expect(pasteToTerminal("pty-2", "hi")).toBe(true);

		// 2. handlePtyList omitting pty-2 removes pty-2 adapter
		handlePtyList({
			type: "pty_list",
			ptys: [
				{
					id: "pty-3",
					title: "sh",
					command: "sh",
					cwd: "/",
					status: "running",
					pid: 3,
				},
			],
		});
		expect(pasteToTerminal("pty-2", "hi")).toBe(false);
		expect(pasteToTerminal("pty-3", "hi")).toBe(true);

		// 3. destroyAll clears remaining adapters
		destroyAll();
		expect(pasteToTerminal("pty-3", "hi")).toBe(false);
	});

	it("ui: collapseSidebar and expandSidebar survive localStorage.setItem throwing", () => {
		localStorageMock.setItem.mockImplementation(() => {
			throw new DOMException("QuotaExceededError");
		});

		expect(() => collapseSidebar()).not.toThrow();
		expect(uiState.sidebarCollapsed).toBe(true);

		expect(() => expandSidebar()).not.toThrow();
		expect(uiState.sidebarCollapsed).toBe(false);
	});

	it("ui: superseded confirm() and resetProjectUI() resolve prior pending promise with false", async () => {
		const first = confirm("First dialog?");
		const second = confirm("Second dialog?");

		// First promise must resolve to false immediately (not hang forever)
		await expect(first).resolves.toBe(false);
		expect(uiState.confirmDialog?.text).toBe("Second dialog?");

		// Project switch resolves active confirm dialog with false and clears it
		resetProjectUI();
		await expect(second).resolves.toBe(false);
		expect(uiState.confirmDialog).toBeNull();
	});
});
