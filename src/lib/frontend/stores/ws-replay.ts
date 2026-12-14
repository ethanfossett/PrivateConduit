// ─── WebSocket Async Event Replay & History Conversion ───────────────────────
// Handles chunked async event replay, live-event buffering during replay,
// REST history conversion/paging, and abort-generation coordination.

import { LLM_CONTENT_START_TYPES } from "../../event-classify.js";
import type { ChatMessage, HistoryMessage, RelayMessage } from "../types.js";
import { historyToChatMessages } from "../utils/history-logic.js";
import { createFrontendLogger } from "../utils/logger.js";
import { renderMarkdown } from "../utils/markdown.js";
import {
	beginReplayBatch,
	chatState,
	commitHistoryFinal,
	commitReplayFinal,
	discardReplayBatch,
	flushPendingRender,
	historyState,
	isProcessing,
	phaseEndReplay,
	phaseStartReplay,
	prependMessages,
	registerClearMessagesHook,
	renderDeferredMarkdown,
	seedRegistryFromMessages,
} from "./chat.svelte.js";
import { sessionState } from "./session.svelte.js";
import {
	CHAT_EVENT_TYPES,
	type DispatchContext,
	dispatchChatEvent,
} from "./ws-chat-dispatch.js";

const log = createFrontendLogger("ws");

function isLlmContentStart(type: string): boolean {
	return LLM_CONTENT_START_TYPES.has(type as RelayMessage["type"]);
}

// ─── Async replay infrastructure ────────────────────────────────────────────

let replayGeneration = 0;
const REPLAY_CHUNK_SIZE = 80; // ~16ms per chunk with batched mutations

function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

// ─── Live event buffer during replay ────────────────────────────────────────
// When an async replay is in progress, live WebSocket chat events are buffered
// instead of being dispatched immediately to prevent interleaving with cached
// events being replayed.
let liveEventBuffer: RelayMessage[] | null = null;

/** Buffer a live chat event if an async replay is currently in progress. */
export function bufferLiveEventIfReplaying(msg: RelayMessage): boolean {
	if (liveEventBuffer !== null && CHAT_EVENT_TYPES.has(msg.type)) {
		liveEventBuffer.push(msg);
		return true;
	}
	return false;
}

/** Start buffering live chat events (called at the start of replay). */
export function startBufferingLiveEvents(): void {
	liveEventBuffer = [];
}

/** Drain buffered live events through normal dispatch (called after replay commits). */
export function drainLiveEventBuffer(): void {
	const buffer = liveEventBuffer;
	liveEventBuffer = null;
	if (!buffer || buffer.length === 0) return;
	for (const event of buffer) {
		const ctx: DispatchContext = { isReplay: false, isQueued: isProcessing() };
		dispatchChatEvent(event, ctx);
	}
}

// Register abort hook: clearMessages bumps generation to cancel in-flight replays
// and discards the live event buffer (session is changing, buffered events are stale).
registerClearMessagesHook(() => {
	replayGeneration++;
	liveEventBuffer = null;
});

// ─── Async history conversion ───────────────────────────────────────────────

/**
 * Convert history messages in yielding chunks.
 * Uses replayGeneration for abort detection.
 */
export async function convertHistoryAsync(
	messages: HistoryMessage[],
	render: (text: string) => string,
): Promise<ChatMessage[] | null> {
	const CHUNK = 50;
	const gen = replayGeneration; // snapshot
	const result: ChatMessage[] = [];

	for (let i = 0; i < messages.length; i += CHUNK) {
		const slice = messages.slice(i, i + CHUNK);
		const converted = historyToChatMessages(slice, render);
		result.push(...converted);

		if (i + CHUNK < messages.length) {
			await yieldToEventLoop();
			if (gen !== replayGeneration) return null; // aborted
		}
	}

	return result;
}

/** Handle an incoming history_page pagination message asynchronously. */
export function handleHistoryPage(
	msg: Extract<RelayMessage, { type: "history_page" }>,
): void {
	const msgSessionId = (msg as { sessionId?: string }).sessionId;
	const activeBefore = sessionState.currentId;
	// Reject stale history pages targeting another session before conversion.
	if (msgSessionId && activeBefore && msgSessionId !== activeBefore) {
		historyState.loading = false;
		return;
	}
	const rawMessages = msg.messages ?? [];
	const hasMore = msg.hasMore ?? false;
	const gen = replayGeneration; // snapshot before async
	convertHistoryAsync(rawMessages, renderMarkdown)
		.then((chatMsgs) => {
			const currentAfter = sessionState.currentId;
			const sameSession =
				currentAfter === activeBefore &&
				(!msgSessionId || !currentAfter || currentAfter === msgSessionId);
			if (chatMsgs && gen === replayGeneration && sameSession) {
				prependMessages(chatMsgs);
				seedRegistryFromMessages(chatMsgs);
				historyState.hasMore = hasMore;
				historyState.messageCount += rawMessages.length;
			}
			historyState.loading = false; // ALWAYS reset, even on abort
		})
		.catch((err) => {
			log.warn("History page conversion error:", err);
			historyState.loading = false;
		});
}

// ─── Event Replay (session switch with cached events) ────────────────────────

export async function replayEvents(
	events: RelayMessage[],
	sessionId: string,
	eventsHasMore = false,
): Promise<void> {
	phaseStartReplay();
	const generation = ++replayGeneration;

	beginReplayBatch();
	startBufferingLiveEvents();

	try {
		// Local tracker: true when the LLM is producing content for the current
		// turn. Inferred from event structure, NOT from status events (which
		// aren't cached). Used to set the `queued` flag on user_message events.
		let llmActive = false;

		for (let i = 0; i < events.length; i++) {
			// Abort: a newer replay or clearMessages happened
			if (generation !== replayGeneration) {
				discardReplayBatch();
				return;
			}

			// biome-ignore lint/style/noNonNullAssertion: safe — loop bounded by array length
			const event = events[i]!;

			// ── LLM activity tracking (before handler, so user_message reads it) ──
			if (isLlmContentStart(event.type)) llmActive = true;
			else if (event.type === "done") llmActive = false;
			else if (event.type === "error" && event.code !== "RETRY")
				llmActive = false;

			const ctx: DispatchContext = { isReplay: true, isQueued: llmActive };
			dispatchChatEvent(event, ctx);

			// Yield between chunks to keep the main thread responsive.
			// NOTE: Do NOT call discardReplayBatch() on abort after yield.
			if ((i + 1) % REPLAY_CHUNK_SIZE === 0) {
				await yieldToEventLoop();
				if (generation !== replayGeneration) return;
			}
		}

		// Flush any pending debounced render (for mid-stream sessions)
		flushPendingRender();

		// Single commit: page large replays so only the last 50 messages
		// render immediately, with older messages buffered for lazy loading.
		commitReplayFinal(sessionId, eventsHasMore);

		// Reconcile processing state after replay completes.
		phaseEndReplay(llmActive);

		// Drain live events that arrived while the replay was in progress.
		drainLiveEventBuffer();

		renderDeferredMarkdown();
	} finally {
		// Safety: ensure buffer is cleared on any exit path not handled above,
		// without clobbering a newer replay's buffer if this replay was aborted.
		if (generation === replayGeneration) {
			liveEventBuffer = null;
			if (chatState.loadLifecycle === "loading") {
				chatState.loadLifecycle = "ready";
			}
		}
	}
}

/**
 * Unified async REST history pipeline mirroring replayEvents():
 * buffers live chat events during chunked conversion, atomically replaces
 * chatState.messages and seeds ToolRegistry on commit, drains buffered live
 * events in order, and transitions loadLifecycle committed → ready.
 */
export async function replayHistory(
	historyMsgs: HistoryMessage[],
	hasMore: boolean,
): Promise<void> {
	phaseStartReplay();
	const generation = ++replayGeneration;
	startBufferingLiveEvents();

	try {
		const chatMsgs = await convertHistoryAsync(historyMsgs, renderMarkdown);
		if (!chatMsgs || generation !== replayGeneration) return;

		commitHistoryFinal(chatMsgs, hasMore, historyMsgs.length);
		drainLiveEventBuffer();
		renderDeferredMarkdown();
	} finally {
		if (generation === replayGeneration) {
			liveEventBuffer = null;
			if (chatState.loadLifecycle === "loading") {
				chatState.loadLifecycle = "ready";
			}
		}
	}
}
