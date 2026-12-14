// ─── Chat Replay, Paging, Session Cache & Deferred Markdown ──────────────────
// Manages replay batches, lazy-paged replay buffers, atomic replay/history
// commits, LRU session message cache, and idle-time deferred markdown rendering.

import type { AssistantMessage, ChatMessage, ToolMessage } from "../types.js";
import { renderMarkdown } from "../utils/markdown.js";
import {
	chatState,
	doneMessageIds,
	historyState,
	invokeClearMessagesHook,
	phaseReset,
	replayBatchState,
	seenMessageIds,
	toolRegistry,
} from "./chat-phase.svelte.js";
import { resetStreamInternals } from "./chat-stream.svelte.js";
import { uiState, updateContextPercent } from "./ui.svelte.js";

// ─── Replay Batch ───────────────────────────────────────────────────────────

export function beginReplayBatch(): void {
	replayBatchState.batch = [];
}

export function discardReplayBatch(): void {
	replayBatchState.batch = null;
}

// ─── Replay Paging ──────────────────────────────────────────────────────────
// When a replay produces more than INITIAL_PAGE_SIZE messages, only the last
// page is committed to chatState.messages. Older messages are stored in a
// per-session buffer for HistoryLoader to page through on demand.

const INITIAL_PAGE_SIZE = 50;
const replayBuffers = new Map<string, ChatMessage[]>();

/** Sessions whose event cache was incomplete (eventsHasMore from server).
 *  When the local replay buffer is exhausted for these sessions, the
 *  HistoryLoader should fall through to server-based pagination. */
const eventsHasMoreSessions = new Set<string>();

/** Check if a session's event cache was marked as incomplete by the server. */
export function isEventsHasMore(sessionId: string): boolean {
	return eventsHasMoreSessions.has(sessionId);
}

export function getReplayBuffer(sessionId: string): ChatMessage[] | undefined {
	return replayBuffers.get(sessionId);
}

export function consumeReplayBuffer(
	sessionId: string,
	count: number,
): ChatMessage[] {
	const buffer = replayBuffers.get(sessionId);
	if (!buffer || buffer.length === 0) return [];
	const page = buffer.splice(buffer.length - count, count);
	if (buffer.length === 0) replayBuffers.delete(sessionId);
	// Render deferred markdown on buffered messages before they enter
	// chatState.messages. During replay, assistant messages keep `html: ""`
	// with `needsRender: true` to avoid blocking.
	return page.map((m) => {
		if (m.type === "assistant" && m.needsRender) {
			const { needsRender: _, ...rest } = m;
			return { ...rest, html: renderMarkdown(m.rawText) };
		}
		return m;
	});
}

/**
 * @param eventsHasMore - When true, the server's event cache does not cover
 *   the full session. After the local replay buffer is exhausted, the frontend
 *   should fall through to server-based pagination for older messages.
 *   When false (default), buffer exhaustion means "beginning of session".
 */
export function commitReplayFinal(
	sessionId: string,
	eventsHasMore = false,
): void {
	if (replayBatchState.batch === null) return;
	const all = replayBatchState.batch;
	replayBatchState.batch = null;

	if (all.length <= INITIAL_PAGE_SIZE) {
		chatState.messages = all;
		// Small replay: all messages fit. hasMore only if server says cache
		// is incomplete (older messages exist beyond what the cache had).
		historyState.hasMore = eventsHasMore;
	} else {
		const cutoff = all.length - INITIAL_PAGE_SIZE;
		replayBuffers.set(sessionId, all.slice(0, cutoff));
		chatState.messages = all.slice(cutoff);
		// hasMore = true: either the buffer has more, or after buffer
		// exhaustion the server has more (eventsHasMore flag).
		historyState.hasMore = true;
	}
	historyState.messageCount = 0;
	// Store the flag for HistoryLoader to use when the buffer is exhausted.
	if (eventsHasMore) {
		eventsHasMoreSessions.add(sessionId);
	} else {
		eventsHasMoreSessions.delete(sessionId);
	}
	chatState.loadLifecycle = "committed";
}

/**
 * Seed the ToolRegistry from chat messages loaded via REST history.
 * Without this, SSE events arriving for history-loaded tools would be
 * rejected as "unknown tool" since the registry only knows about tools
 * registered via handleToolStart (the live event path).
 */
export function seedRegistryFromMessages(
	messages: readonly ChatMessage[],
): void {
	const tools = messages.filter((m): m is ToolMessage => m.type === "tool");
	if (tools.length > 0) {
		toolRegistry.seedFromHistory(tools);
	}
}

/**
 * Atomically commit REST history messages into chatState.messages.
 * Replaces any optimistically displayed messages, seeds ToolRegistry,
 * updates pagination state, and transitions loadLifecycle to "committed".
 */
export function commitHistoryFinal(
	messages: ChatMessage[],
	hasMore: boolean,
	messageCount: number,
): void {
	toolRegistry.clear();
	seedRegistryFromMessages(messages);
	chatState.messages = messages;
	historyState.hasMore = hasMore;
	historyState.messageCount = messageCount;
	chatState.loadLifecycle = "committed";
}

/**
 * Prepare for an atomic replay/history commit while keeping the currently
 * displayed messages visible (no blank-screen flicker when switching to a
 * cached session or reconnecting to the same session).
 * Aborts any in-flight replay/deferred render and resets transient pipeline
 * state so the incoming replay starts from a clean slate.
 */
export function prepareAtomicReplay(): void {
	replayBatchState.batch = null;
	replayBuffers.clear();
	chatState.phase = "idle";
	chatState.loadLifecycle = "loading";
	invokeClearMessagesHook(); // abort in-flight async replays & clear live event buffer
	cancelDeferredMarkdown(); // abort in-flight deferred renders
	chatState.currentAssistantText = "";
	resetStreamInternals();
	chatState.turnEpoch = 0;
	chatState.currentMessageId = null;
	toolRegistry.clear();
	doneMessageIds.clear();
	seenMessageIds.clear();
	historyState.hasMore = false;
	historyState.loading = false;
	historyState.messageCount = 0;
}

/** Clear all messages (e.g. on session switch).
 *
 *  IMPORTANT: Do NOT read reactive $state (e.g. sessionState.currentId)
 *  inside this function — it is called from $effect contexts and reading
 *  reactive state here creates infinite effect loops. */
export function clearMessages(): void {
	replayBatchState.batch = null;
	replayBuffers.clear();
	phaseReset(); // must be cleared before abort hook — stops replay generation check
	invokeClearMessagesHook(); // abort in-flight async replays
	cancelDeferredMarkdown(); // abort in-flight deferred renders
	chatState.messages = [];
	chatState.currentAssistantText = "";
	resetStreamInternals();
	chatState.turnEpoch = 0;
	chatState.currentMessageId = null;
	toolRegistry.clear();
	doneMessageIds.clear();
	seenMessageIds.clear();
	historyState.hasMore = false;
	historyState.loading = false;
	historyState.messageCount = 0;
}

/** Reset all chat state (for stories/tests). Alias for clearMessages. */
export const resetChatState = clearMessages;

// ─── Session Message Cache ──────────────────────────────────────────────────
// Stashes messages when switching away from a session so that revisiting the
// session shows content instantly (before the server round-trip completes).
// Uses a bounded Map (insertion-ordered) as a simple LRU cache.

const SESSION_CACHE_MAX = 10;

interface CachedSession {
	messages: ChatMessage[];
	/** Preserved so that `sentDuringEpoch` comparisons remain correct
	 *  after restore — without this, turnEpoch resets to 0 and messages
	 *  with sentDuringEpoch would incorrectly show the "Queued" shimmer. */
	turnEpoch: number;
	currentMessageId: string | null;
	contextPercent: number;
	historyHasMore: boolean;
	historyMessageCount: number;
}

const sessionMessageCache = new Map<string, CachedSession>();

/** Save current messages for the given session. No-op if empty.
 *
 *  Uses `$state.snapshot()` to strip Svelte 5 reactive proxies so the
 *  cache holds plain objects.  Re-assigning them later lets Svelte
 *  re-proxify cleanly without double-wrapping or stale signal refs. */
export function stashSessionMessages(sessionId: string): void {
	if (!sessionId || chatState.messages.length === 0) return;
	// Evict oldest entry if at capacity (Map preserves insertion order).
	if (sessionMessageCache.size >= SESSION_CACHE_MAX) {
		const oldest = sessionMessageCache.keys().next().value;
		if (oldest) sessionMessageCache.delete(oldest);
	}
	// Re-insert at end (most-recently-used).
	sessionMessageCache.delete(sessionId);
	sessionMessageCache.set(sessionId, {
		messages: $state.snapshot(chatState.messages),
		turnEpoch: chatState.turnEpoch,
		currentMessageId: chatState.currentMessageId,
		contextPercent: uiState.contextPercent,
		historyHasMore: historyState.hasMore,
		historyMessageCount: historyState.messageCount,
	});
}

/** Restore cached messages for the given session.
 *  Returns true on cache hit (messages, tool registry, and context bar restored). */
export function restoreCachedMessages(sessionId: string): boolean {
	const entry = sessionMessageCache.get(sessionId);
	if (!entry) return false;
	// Cleanly cancel any prior session's in-flight replay, timers, and dedup sets
	// before restoring the cached snapshot.
	replayBatchState.batch = null;
	chatState.phase = "idle";
	invokeClearMessagesHook();
	cancelDeferredMarkdown();
	chatState.currentAssistantText = "";
	resetStreamInternals();
	doneMessageIds.clear();
	seenMessageIds.clear();
	toolRegistry.clear();
	seedRegistryFromMessages(entry.messages);
	chatState.messages = entry.messages;
	chatState.turnEpoch = entry.turnEpoch;
	chatState.currentMessageId = entry.currentMessageId;
	updateContextPercent(entry.contextPercent);
	historyState.hasMore = entry.historyHasMore;
	historyState.messageCount = entry.historyMessageCount;
	// Move to end (most-recently-used).
	sessionMessageCache.delete(sessionId);
	sessionMessageCache.set(sessionId, entry);
	return true;
}

/** Remove a session from the message cache (e.g. after deletion). */
export function evictCachedMessages(sessionId: string): void {
	sessionMessageCache.delete(sessionId);
	eventsHasMoreSessions.delete(sessionId);
}

/** Clear all per-project session caches (message cache, replay buffers, eventsHasMore). */
export function clearSessionCaches(): void {
	sessionMessageCache.clear();
	eventsHasMoreSessions.clear();
	replayBuffers.clear();
}

// ─── Deferred Markdown Rendering ────────────────────────────────────────────
// After replay completes, messages marked with `needsRender` keep `html: ""`
// (never raw unescaped text) until renderDeferredMarkdown processes them in
// batches via requestIdleCallback/setTimeout to avoid blocking the main thread.

let deferredGeneration = 0;

export function cancelDeferredMarkdown(): void {
	deferredGeneration++;
}

export function renderDeferredMarkdown(): void {
	const generation = ++deferredGeneration;
	const BATCH_SIZE = 5;

	function processBatch(): void {
		if (generation !== deferredGeneration) return; // aborted

		const updated = [...chatState.messages];
		let rendered = 0;
		for (let i = 0; i < updated.length && rendered < BATCH_SIZE; i++) {
			// biome-ignore lint/style/noNonNullAssertion: safe — loop bounded by array length
			const m = updated[i]!;
			if (m.type === "assistant" && m.needsRender) {
				// Use spread-omit to remove needsRender (exactOptionalPropertyTypes)
				const { needsRender: _, ...rest } = m;
				updated[i] = { ...rest, html: renderMarkdown(m.rawText) };
				rendered++;
			}
		}
		if (rendered > 0) {
			chatState.messages = updated;
		}

		// Continue if more unrendered messages remain
		const hasMore = updated.some(
			(m) => m.type === "assistant" && (m as AssistantMessage).needsRender,
		);
		if (hasMore) {
			setTimeout(processBatch, 0);
		} else if (chatState.loadLifecycle === "committed") {
			chatState.loadLifecycle = "ready";
		}
	}

	if (typeof requestIdleCallback === "function") {
		requestIdleCallback(() => processBatch());
	} else {
		setTimeout(processBatch, 0);
	}
}
