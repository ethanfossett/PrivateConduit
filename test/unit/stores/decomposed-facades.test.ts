// ─── Decomposed Facades Unit Tests ───────────────────────────────────────────
// Verifies 100% export preservation for chat.svelte.ts and ws-dispatch.ts,
// shared $state singleton identity across sub-modules, streaming throttle,
// replay batching + XSS invariant, deferred markdown, and session cache round-trips.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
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
});

vi.mock("dompurify", () => ({
	default: {
		sanitize: (html: string) => html.replace(/<script[\s\S]*?<\/script>/gi, ""),
	},
}));

import type {
	ChatPhase,
	LoadLifecycle,
} from "../../../src/lib/frontend/stores/chat.svelte.js";
import * as chatFacade from "../../../src/lib/frontend/stores/chat.svelte.js";
import * as chatPhase from "../../../src/lib/frontend/stores/chat-phase.svelte.js";
import * as chatReplay from "../../../src/lib/frontend/stores/chat-replay.svelte.js";
import * as chatStream from "../../../src/lib/frontend/stores/chat-stream.svelte.js";
import { sessionState } from "../../../src/lib/frontend/stores/session.svelte.js";
import { uiState } from "../../../src/lib/frontend/stores/ui.svelte.js";
import * as wsChatDispatch from "../../../src/lib/frontend/stores/ws-chat-dispatch.js";
import type { DispatchContext } from "../../../src/lib/frontend/stores/ws-dispatch.js";
import * as wsDispatch from "../../../src/lib/frontend/stores/ws-dispatch.js";
import * as wsReplay from "../../../src/lib/frontend/stores/ws-replay.js";
import type {
	AssistantMessage,
	RelayMessage,
	ToolMessage,
} from "../../../src/lib/frontend/types.js";

const EXPECTED_CHAT_EXPORTS = [
	"findMessage",
	"chatState",
	"isProcessing",
	"isStreaming",
	"isReplaying",
	"isLoading",
	"phaseToIdle",
	"phaseToProcessing",
	"phaseToStreaming",
	"phaseStartReplay",
	"phaseEndReplay",
	"historyState",
	"inputSyncState",
	"handleInputSyncReceived",
	"getMessageCount",
	"STREAM_THROTTLE_MS",
	"updateLastMessage",
	"registerClearMessagesHook",
	"beginReplayBatch",
	"discardReplayBatch",
	"isEventsHasMore",
	"getReplayBuffer",
	"consumeReplayBuffer",
	"commitReplayFinal",
	"commitHistoryFinal",
	"getMessages",
	"advanceTurnIfNewMessage",
	"handleDelta",
	"handleThinkingStart",
	"handleThinkingDelta",
	"handleThinkingStop",
	"handleToolStart",
	"handleToolExecuting",
	"handleToolResult",
	"handleResult",
	"handleDone",
	"handleStatus",
	"requestScrollOnNextContent",
	"consumeScrollRequest",
	"handleError",
	"addUserMessage",
	"prependMessages",
	"addSystemMessage",
	"resetChatState",
	"flushPendingRender",
	"seedRegistryFromMessages",
	"prepareAtomicReplay",
	"clearMessages",
	"stashSessionMessages",
	"restoreCachedMessages",
	"evictCachedMessages",
	"clearSessionCaches",
	"cancelDeferredMarkdown",
	"renderDeferredMarkdown",
] as const;

describe("decomposed store facades", () => {
	beforeEach(() => {
		sessionState.currentId = "ses-facade";
		chatFacade.clearSessionCaches();
		chatFacade.clearMessages();
		uiState.contextPercent = 0;
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("re-exports 100% of chat.svelte.ts symbols and types", () => {
		const facadeRecord = chatFacade as Record<string, unknown>;
		for (const name of EXPECTED_CHAT_EXPORTS) {
			expect(Object.hasOwn(facadeRecord, name)).toBe(true);
			expect(facadeRecord[name]).toBeDefined();
		}
		// Compile-time type checks for exported union types
		const phase: ChatPhase = "idle";
		const lifecycle: LoadLifecycle = "empty";
		expect(phase).toBe("idle");
		expect(lifecycle).toBe("empty");
	});

	it("re-exports 100% of ws-dispatch.ts symbols and types", () => {
		expect(typeof wsDispatch.handleMessage).toBe("function");
		expect(typeof wsDispatch.replayEvents).toBe("function");
		expect(wsDispatch.replayEvents).toBe(wsReplay.replayEvents);
		const ctx: DispatchContext = { isReplay: false, isQueued: false };
		expect(ctx.isReplay).toBe(false);
		expect(wsChatDispatch.CHAT_EVENT_TYPES.has("delta")).toBe(true);
	});

	it("shares exact $state singleton references across chat sub-modules", () => {
		expect(chatFacade.chatState).toBe(chatPhase.chatState);
		expect(chatFacade.historyState).toBe(chatPhase.historyState);
		expect(chatFacade.inputSyncState).toBe(chatPhase.inputSyncState);
		expect(chatFacade.resetChatState).toBe(chatReplay.clearMessages);
		expect(chatFacade.handleDelta).toBe(chatStream.handleDelta);

		chatStream.addUserMessage("shared state check");
		expect(chatPhase.chatState.messages).toHaveLength(1);
		expect(chatFacade.getMessageCount()).toBe(1);
	});

	it("preserves 50ms leading+trailing streaming throttle and in-place mutation", () => {
		vi.useFakeTimers();
		vi.setSystemTime(1000);

		expect(chatFacade.STREAM_THROTTLE_MS).toBe(50);

		chatFacade.handleDelta({ type: "delta", text: "Hello" });
		const messagesRef = chatFacade.chatState.messages;
		const versionAfterLeading = chatFacade.chatState.streamVersion;
		expect(versionAfterLeading).toBeGreaterThan(0);
		expect((messagesRef[0] as AssistantMessage).rawText).toBe("Hello");

		// Rapid burst within 50ms window coalesces without dropping trailing flush
		vi.advanceTimersByTime(10);
		chatFacade.handleDelta({ type: "delta", text: " world" });
		vi.advanceTimersByTime(10);
		chatFacade.handleDelta({ type: "delta", text: "!" });
		// Leading text still visible before trailing flush fires
		expect((chatFacade.chatState.messages[0] as AssistantMessage).rawText).toBe(
			"Hello",
		);

		vi.advanceTimersByTime(35);
		expect(chatFacade.chatState.messages).toBe(messagesRef);
		expect(chatFacade.chatState.streamVersion).toBeGreaterThan(
			versionAfterLeading,
		);
		expect((chatFacade.chatState.messages[0] as AssistantMessage).rawText).toBe(
			"Hello world!",
		);
	});

	it("enforces replay XSS invariant (html === '' while needsRender) and deferred markdown", () => {
		vi.useFakeTimers();

		chatFacade.phaseStartReplay();
		chatFacade.beginReplayBatch();
		chatFacade.handleDelta({
			type: "delta",
			text: "<script>alert(1)</script>\n\n**safe**",
		});
		chatFacade.flushPendingRender();
		chatFacade.commitReplayFinal("ses-xss", false);

		expect(chatFacade.chatState.loadLifecycle).toBe("committed");
		const msg = chatFacade.chatState.messages[0] as AssistantMessage;
		expect(msg.needsRender).toBe(true);
		expect(msg.html).toBe("");

		chatFacade.renderDeferredMarkdown();
		vi.runAllTimers();

		const rendered = chatFacade.chatState.messages[0] as AssistantMessage;
		expect(rendered.needsRender).toBeUndefined();
		expect(rendered.html).toContain("<strong>safe</strong>");
		expect(rendered.html).not.toContain("<script>");
		expect(chatFacade.chatState.loadLifecycle).toBe("ready");
	});

	it("pages large replay batches, tracks eventsHasMore, and clears caches cleanly", () => {
		chatFacade.phaseStartReplay();
		chatFacade.beginReplayBatch();
		for (let i = 0; i < 55; i++) {
			chatFacade.addUserMessage(`msg-${i}`);
		}
		chatFacade.commitReplayFinal("ses-big", true);

		expect(chatFacade.chatState.messages).toHaveLength(50);
		expect(chatFacade.getReplayBuffer("ses-big")).toHaveLength(5);
		expect(chatFacade.isEventsHasMore("ses-big")).toBe(true);
		expect(chatFacade.historyState.hasMore).toBe(true);

		const consumed = chatFacade.consumeReplayBuffer("ses-big", 5);
		expect(consumed).toHaveLength(5);
		expect(chatFacade.getReplayBuffer("ses-big")).toBeUndefined();

		chatFacade.clearSessionCaches();
		expect(chatFacade.isEventsHasMore("ses-big")).toBe(false);
	});

	it("round-trips session message cache and seeds ToolRegistry on restore", () => {
		chatFacade.handleToolStart({
			type: "tool_start",
			id: "tool-1",
			name: "Read",
		});
		chatFacade.chatState.turnEpoch = 3;
		uiState.contextPercent = 42;

		chatFacade.stashSessionMessages("ses-cached");
		chatFacade.clearMessages();
		uiState.contextPercent = 0;

		expect(chatFacade.restoreCachedMessages("ses-cached")).toBe(true);
		expect(chatFacade.chatState.turnEpoch).toBe(3);
		expect(uiState.contextPercent).toBe(42);
		expect(chatFacade.chatState.messages).toHaveLength(1);

		// ToolRegistry was seeded on restore, so a subsequent tool_result updates it
		chatFacade.handleToolResult({
			type: "tool_result",
			id: "tool-1",
			content: "file contents",
			is_error: false,
		});
		const tool = chatFacade.chatState.messages[0] as ToolMessage;
		expect(tool.status).toBe("completed");
		expect(tool.result).toBe("file contents");

		// prepareAtomicReplay keeps visible messages on screen while entering loading
		chatFacade.prepareAtomicReplay();
		expect(chatFacade.chatState.loadLifecycle).toBe("loading");
		expect(chatFacade.chatState.messages).toHaveLength(1);

		chatFacade.evictCachedMessages("ses-cached");
		expect(chatFacade.restoreCachedMessages("ses-cached")).toBe(false);
	});

	it("dispatches tool_content and replays events via decomposed ws modules", async () => {
		const events: RelayMessage[] = [
			{ type: "user_message", text: "hi" },
			{ type: "tool_start", id: "t-99", name: "Bash" },
			{
				type: "tool_result",
				id: "t-99",
				content: "short...",
				is_error: false,
				isTruncated: true,
				fullContentLength: 1000,
			},
			{ type: "done", code: 0 },
		];

		await wsDispatch.replayEvents(events, "ses-facade", false);
		expect(chatFacade.chatState.messages).toHaveLength(2);

		wsDispatch.handleMessage({
			type: "tool_content",
			toolId: "t-99",
			content: "full untruncated output",
		});
		const tool = chatFacade.chatState.messages[1] as ToolMessage;
		expect(tool.result).toBe("full untruncated output");
		expect(tool.isTruncated).toBe(false);
		expect(tool.fullContentLength).toBeUndefined();
	});
});
