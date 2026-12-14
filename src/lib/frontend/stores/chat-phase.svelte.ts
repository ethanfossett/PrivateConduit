// ─── Chat Phase & Shared Store State ─────────────────────────────────────────
// Base reactive state, phase transitions, scroll requests, pure message helpers,
// and shared internal containers imported one-way by chat-stream and chat-replay.

import type { ChatMessage } from "../types.js";
import { createFrontendLogger } from "../utils/logger.js";
import { createToolRegistry } from "./tool-registry.js";

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Type-safe search: narrows ChatMessage by discriminant, avoiding unsafe index casts. */
export function findMessage<T extends ChatMessage["type"]>(
	messages: ChatMessage[],
	type: T,
	predicate: (m: Extract<ChatMessage, { type: T }>) => boolean,
): { index: number; message: Extract<ChatMessage, { type: T }> } | undefined {
	for (let i = 0; i < messages.length; i++) {
		// biome-ignore lint/style/noNonNullAssertion: safe — loop bounded by array length
		const m = messages[i]!;
		if (m.type === type && predicate(m as Extract<ChatMessage, { type: T }>)) {
			return { index: i, message: m as Extract<ChatMessage, { type: T }> };
		}
	}
	return undefined;
}

/**
 * Walk messages backward, find the last one matching `type` and `predicate`,
 * apply `updater`. Returns the new array and whether a match was found.
 * Pure — does not touch reactive state.
 */
export function updateLastMessage<T extends ChatMessage["type"]>(
	messages: readonly ChatMessage[],
	type: T,
	predicate: (m: Extract<ChatMessage, { type: T }>) => boolean,
	updater: (m: Extract<ChatMessage, { type: T }>) => ChatMessage,
): { messages: ChatMessage[]; found: boolean } {
	const out = [...messages];
	for (let i = out.length - 1; i >= 0; i--) {
		// biome-ignore lint/style/noNonNullAssertion: safe — loop bounded by array length
		const m = out[i]!;
		if (m.type === type && predicate(m as Extract<ChatMessage, { type: T }>)) {
			out[i] = updater(m as Extract<ChatMessage, { type: T }>);
			return { messages: out, found: true };
		}
	}
	return { messages: out, found: false };
}

// ─── State ──────────────────────────────────────────────────────────────────

/** Valid chat pipeline phases. Single source of truth — the derived
 *  flags (isProcessing, isStreaming, isReplaying) derive from this value.
 *  Impossible boolean combinations are unrepresentable. */
export type ChatPhase = "idle" | "processing" | "streaming";

export type LoadLifecycle = "empty" | "loading" | "committed" | "ready";

export const chatState = $state({
	messages: [] as ChatMessage[],
	/** Raw text of the currently streaming assistant message. */
	currentAssistantText: "",
	/** Single source of truth for the chat pipeline phase. */
	phase: "idle" as ChatPhase,
	/** Tracks the lifecycle of loading session data into the chat store. */
	loadLifecycle: "empty" as LoadLifecycle,
	/** Monotonically increasing counter, bumped on each turn boundary.
	 *  Provides an explicit, reliable turn-boundary signal for logic that
	 *  needs to distinguish "same turn" from "new turn" (e.g. queued-flag
	 *  clearing, future turn-aware features). Reset to 0 on clearMessages. */
	turnEpoch: 0,
	/** The messageId of the current OpenCode response.  When a new event
	 *  arrives with a different messageId, that's a turn boundary.  Reset
	 *  to null on clearMessages and done. */
	currentMessageId: null as string | null,
	/** Monotonic O(1) signal bumped on in-place live streaming flushes so
	 *  auto-scroll effects track height growth without cloning messages[]. */
	streamVersion: 0,
});

// ─── Derived phase flags ────────────────────────────────────────────────────
// Svelte 5 forbids exporting $derived directly from .svelte.ts modules.
// We expose the derived values as exported functions that return the current
// reactive value.  Call sites read them as `isProcessing()`.

const _isProcessing = $derived(
	chatState.loadLifecycle !== "loading" &&
		(chatState.phase === "processing" || chatState.phase === "streaming"),
);
const _isStreaming = $derived(
	chatState.loadLifecycle !== "loading" && chatState.phase === "streaming",
);
const _isReplaying = $derived(chatState.loadLifecycle === "loading");
const _isLoading = $derived(chatState.loadLifecycle === "loading");

/** LLM is active (processing or streaming). */
export function isProcessing(): boolean {
	return _isProcessing;
}
/** Receiving deltas (assistant message being built). */
export function isStreaming(): boolean {
	return _isStreaming;
}
/** Event replay in progress. */
export function isReplaying(): boolean {
	return _isReplaying;
}
/** Session data is being loaded into the chat store. */
export function isLoading(): boolean {
	return _isLoading;
}

// ─── Phase Transitions ─────────────────────────────────────────────────────
// Enforce valid combinations of processing/streaming/replaying.
// All production code MUST use these instead of setting booleans directly.
// Tests may still set booleans directly for arbitrary state setup.

/** Session is idle — no LLM activity, no streaming. */
export function phaseToIdle(): void {
	chatState.phase = "idle";
}

/** LLM is active, awaiting first delta. */
export function phaseToProcessing(): void {
	chatState.phase = "processing";
}

/** Receiving deltas — assistant message being built. */
export function phaseToStreaming(): void {
	chatState.phase = "streaming";
}

/** Start event replay. */
export function phaseStartReplay(): void {
	chatState.loadLifecycle = "loading";
}

/** End event replay, reconcile phase based on current phase
 *  and external processing signals.
 *  loadLifecycle stays at "committed" — renderDeferredMarkdown will
 *  transition to "ready" once all deferred markdown is rendered.
 *  If there are no deferred messages, renderDeferredMarkdown sets
 *  "ready" on its first (and only) batch.
 *  @param llmActive — whether the replayed event stream ended mid-turn */
export function phaseEndReplay(llmActive: boolean): void {
	// Don't set loadLifecycle here — leave at "committed" so the
	// scroll controller's settle phase can run while deferred markdown
	// rendering completes. renderDeferredMarkdown sets "ready" when done.
	if (llmActive && chatState.phase === "idle") {
		chatState.phase = "processing";
	}
}

/** Full reset — used by clearMessages on session switch. */
export function phaseReset(): void {
	chatState.phase = "idle";
	chatState.loadLifecycle = "empty";
}

/** Pagination state for history loading (shared between HistoryLoader and dispatch). */
export const historyState = $state({
	/** Whether there are more history pages to fetch from the server.
	 *  Defaults to false (disarmed). Set to true only when the server
	 *  explicitly says there are more pages (REST fallback with hasMore). */
	hasMore: false,
	/** Whether a history page request is in-flight. */
	loading: false,
	/** Count of REST-level messages loaded via history (for pagination offset). */
	messageCount: 0,
});

// ─── Input Sync State ───────────────────────────────────────────────────────
// Tracks the last input text received from another tab viewing the same session.

export const inputSyncState = $state({
	/** The synced input text. */
	text: "",
	/** Client ID that originated the sync (empty string if unknown). */
	lastFrom: "",
	/** Timestamp of the last sync update (monotonic, for change detection). */
	lastUpdated: 0,
});

/** Handle an incoming input_sync message from another tab. */
export function handleInputSyncReceived(msg: {
	text?: string;
	from?: string;
}): void {
	inputSyncState.text = msg.text ?? "";
	inputSyncState.lastFrom = msg.from ?? "";
	inputSyncState.lastUpdated = Date.now();
}

// ─── Derived getters ────────────────────────────────────────────────────────

/** Get the number of messages in current conversation. */
export function getMessageCount(): number {
	return chatState.messages.length;
}

// ─── Scroll request flag ────────────────────────────────────────────────────
// One-shot flag consumed by the MessageList content-change $effect.
// Used when content is added that MUST trigger auto-scroll even though the
// session phase has already transitioned to idle (e.g. error messages call
// phaseToIdle synchronously, so by the time the batched effect fires,
// isProcessing() is false and the normal guard would skip the scroll).
let _scrollRequestPending = false;

/** Request that the next content-change effect triggers auto-scroll.
 *  Call before adding content that should scroll but won't be covered
 *  by the isProcessing/isSettling guard. */
export function requestScrollOnNextContent(): void {
	_scrollRequestPending = true;
}

/** Consume and clear the scroll request. Returns true if a request was pending. */
export function consumeScrollRequest(): boolean {
	if (_scrollRequestPending) {
		_scrollRequestPending = false;
		return true;
	}
	return false;
}

// ─── Shared Internal Containers ─────────────────────────────────────────────
// Shared between chat-stream.svelte.ts and chat-replay.svelte.ts without cycles.

export const chatLog = createFrontendLogger("chat");

/** Centralized tool lifecycle state machine. Enforces forward-only transitions. */
const registryLog = createFrontendLogger("ToolRegistry", {
	onError(...args: unknown[]) {
		if (import.meta.env.DEV)
			throw new Error(["[ToolRegistry]", ...args].map(String).join(" "));
	},
});
export const toolRegistry = createToolRegistry({ log: registryLog });

/**
 * Track messageIds that have been finalized by handleDone() (not by tool_start).
 * Used to suppress duplicate deltas from the message poller, which can
 * re-synthesize content that SSE already delivered when its snapshot is stale.
 */
export const doneMessageIds = new Set<string>();

/** All messageIds seen in the current session. Prevents the message
 *  poller's re-synthesized events (which alternate between messageIds)
 *  from spuriously bumping turnEpoch on every poll cycle. */
export const seenMessageIds = new Set<string>();

/** Shared replay batch container (non-null while replaying into a batch). */
export const replayBatchState = {
	batch: null as ChatMessage[] | null,
};

export function getMessages(): ChatMessage[] {
	return replayBatchState.batch ?? chatState.messages;
}

export function setMessages(msgs: ChatMessage[]): void {
	if (replayBatchState.batch !== null) {
		replayBatchState.batch = msgs;
	} else {
		chatState.messages = msgs;
	}
}

// ─── Abort hook ─────────────────────────────────────────────────────────────
// Used by ws-replay.ts to abort in-flight async replays when clearMessages
// is called. Avoids circular imports (ws-replay → chat.svelte, not vice versa).

let onClearMessages: (() => void) | null = null;

export function registerClearMessagesHook(fn: () => void): void {
	onClearMessages = fn;
}

export function invokeClearMessagesHook(): void {
	onClearMessages?.();
}
