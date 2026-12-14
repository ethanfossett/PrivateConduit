// ─── Chat Store ──────────────────────────────────────────────────────────────
// Manages chat messages, streaming state, and processing.

import type {
	AssistantMessage,
	ChatMessage,
	PendingAttachment,
	RelayMessage,
	ResultMessage,
	SystemMessage,
	SystemMessageVariant,
	ThinkingMessage,
	ToolMessage,
	UserMessage,
} from "../types.js";
import { generateUuid } from "../utils/format.js";
import { createFrontendLogger } from "../utils/logger.js";
import { renderMarkdown } from "../utils/markdown.js";
import { discoveryState } from "./discovery.svelte.js";
import { createToolRegistry } from "./tool-registry.js";
import { uiState, updateContextPercent } from "./ui.svelte.js";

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
function phaseReset(): void {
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

// ─── Internal state (not reactive — used for throttling) ────────────────────

/** Throttle interval (ms) for live assistant and thinking stream updates.
 *  Leading + trailing throttle delivers immediate first-token feedback and
 *  keeps output flowing at ~20 FPS even on fast models (>100 tok/s). */
export const STREAM_THROTTLE_MS = 50;

let renderTimer: ReturnType<typeof setTimeout> | null = null;
let lastStreamFlushAt = -Infinity;
let pendingThinkingText = "";
let thinkingStartTime = 0;

const log = createFrontendLogger("chat");

/** Centralized tool lifecycle state machine. Enforces forward-only transitions. */
const registryLog = createFrontendLogger("ToolRegistry", {
	onError(...args: unknown[]) {
		if (import.meta.env.DEV)
			throw new Error(["[ToolRegistry]", ...args].map(String).join(" "));
	},
});
const registry = createToolRegistry({ log: registryLog });

/** Append a new tool message to chatState.messages. */
function applyToolCreate(tool: ToolMessage): void {
	setMessages([...getMessages(), tool]);
}

/** Replace a tool message in chatState.messages by UUID. */
function applyToolUpdate(uuid: string, tool: ToolMessage): void {
	const messages = [...getMessages()];
	const found = findMessage(messages, "tool", (m) => m.uuid === uuid);
	if (found) {
		messages[found.index] = tool;
		setMessages(messages);
	}
}

/**
 * Track messageIds that have been finalized by handleDone() (not by tool_start).
 * Used to suppress duplicate deltas from the message poller, which can
 * re-synthesize content that SSE already delivered when its snapshot is stale.
 */
const doneMessageIds = new Set<string>();

// ─── Pure helpers ───────────────────────────────────────────────────────────

/**
 * Walk messages backward, find the last one matching `type` and `predicate`,
 * apply `updater`. Returns the new array and whether a match was found.
 * Pure — does not touch reactive state. */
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

/** Flush the debounced render timer, render pending markdown, finalize the
 *  last unfinalized assistant message, and reset streaming state.
 *  Returns the finalized message's `messageId` (if any) for dedup tracking.
 *
 *  Consolidates the pattern previously duplicated in handleDone,
 *  handleToolStart, and addUserMessage. */
function flushAndFinalizeAssistant(): string | undefined {
	// Check the phase flag
	if (chatState.phase !== "streaming") return undefined;

	if (renderTimer !== null) {
		clearTimeout(renderTimer);
		renderTimer = null;
	}
	if (pendingThinkingText) {
		flushThinkingRender();
	}
	if (chatState.currentAssistantText) {
		flushAssistantRender();
	}

	let finalizedMessageId: string | undefined;
	const { messages, found } = updateLastMessage(
		getMessages(),
		"assistant",
		(m) => !m.finalized,
		(m) => {
			finalizedMessageId = m.messageId;
			return { ...m, finalized: true };
		},
	);
	if (found) setMessages(messages);

	// Clear assistant text. Phase transition is the caller's responsibility
	// (handleDone → phaseToIdle, handleToolStart → phaseToProcessing, etc.)
	chatState.currentAssistantText = "";
	return finalizedMessageId;
}

// ─── Abort hook ─────────────────────────────────────────────────────────────
// Used by ws-dispatch.ts to abort in-flight async replays when clearMessages
// is called. Avoids circular imports (ws-dispatch → chat.svelte, not vice versa).

let onClearMessages: (() => void) | null = null;

export function registerClearMessagesHook(fn: () => void): void {
	onClearMessages = fn;
}

// ─── Replay Batch ───────────────────────────────────────────────────────────
let replayBatch: ChatMessage[] | null = null;

export function beginReplayBatch(): void {
	replayBatch = [];
}

export function discardReplayBatch(): void {
	replayBatch = null;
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
	// chatState.messages.  During replay, assistant messages store raw
	// text in `html` with `needsRender: true` to avoid blocking.  The
	// initial renderDeferredMarkdown() only processes chatState.messages
	// (the last INITIAL_PAGE_SIZE), so buffered messages must be rendered
	// here when they're consumed for display.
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
	if (replayBatch === null) return;
	const all = replayBatch;
	replayBatch = null;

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
 * Atomically commit REST history messages into chatState.messages.
 * Replaces any optimistically displayed messages, seeds ToolRegistry,
 * updates pagination state, and transitions loadLifecycle to "committed".
 */
export function commitHistoryFinal(
	messages: ChatMessage[],
	hasMore: boolean,
	messageCount: number,
): void {
	registry.clear();
	seedRegistryFromMessages(messages);
	chatState.messages = messages;
	historyState.hasMore = hasMore;
	historyState.messageCount = messageCount;
	chatState.loadLifecycle = "committed";
}

export function getMessages(): ChatMessage[] {
	return replayBatch ?? chatState.messages;
}

function setMessages(msgs: ChatMessage[]): void {
	if (replayBatch !== null) {
		replayBatch = msgs;
	} else {
		chatState.messages = msgs;
	}
}

// ─── Turn boundary detection ────────────────────────────────────────────────

/** Detect a turn boundary when a new messageId is seen.
 *
 *  Called from `dispatchChatEvent` for every event that carries a
 *  messageId.  When the id changes, the previous turn is finalized
 *  (if streaming), turnEpoch is bumped (clearing "Queued" shimmers),
 *  and the new messageId is recorded.
 *
 *  No-op when the messageId is the same as the current one. */
/** All messageIds seen in the current session. Prevents the message
 *  poller's re-synthesized events (which alternate between messageIds)
 *  from spuriously bumping turnEpoch on every poll cycle. */
const seenMessageIds = new Set<string>();

export function advanceTurnIfNewMessage(messageId: string | undefined): void {
	if (messageId == null) return;

	// Already seen this messageId — just update currentMessageId (it may
	// have changed back from a different message) but don't bump epoch.
	if (seenMessageIds.has(messageId)) {
		chatState.currentMessageId = messageId;
		return;
	}

	// ── First event of a genuinely new message ─────────────────────────
	seenMessageIds.add(messageId);

	// Finalize any in-progress assistant streaming from the previous turn.
	if (chatState.phase === "streaming") {
		const finalizedId = flushAndFinalizeAssistant();
		if (finalizedId) {
			doneMessageIds.add(finalizedId);
		}
		phaseToProcessing();
	}

	// Bump turnEpoch — clears "Queued" shimmer on user messages sent
	// during the previous turn (sentDuringEpoch < turnEpoch).
	// Only bump if this isn't the very first message in the session.
	const prevId = chatState.currentMessageId;
	if (prevId != null) {
		chatState.turnEpoch++;
		log.debug(
			"advanceTurn NEW messageId=%s prev=%s turnEpoch=%d phase=%s",
			messageId,
			prevId,
			chatState.turnEpoch,
			chatState.phase,
		);
	} else {
		log.debug(
			"advanceTurn FIRST messageId=%s (no bump, turnEpoch=%d)",
			messageId,
			chatState.turnEpoch,
		);
	}

	chatState.currentMessageId = messageId;
}

// ─── Message handlers ───────────────────────────────────────────────────────

export function handleDelta(
	msg: Extract<RelayMessage, { type: "delta" }>,
): void {
	const { text, messageId } = msg;

	// ── Deduplicate: skip deltas for a messageId that was already finalized ──
	// This prevents the message poller from creating a second AssistantMessage
	// for content that SSE already delivered. The poller can re-synthesize the
	// entire response when its snapshot is stale (SSE silence gap > 2s).
	if (messageId && doneMessageIds.has(messageId)) {
		return;
	}

	if (pendingThinkingText) {
		flushThinkingRender();
	}

	// advanceTurnIfNewMessage (called at the dispatch level) already
	// finalized streaming and transitioned to "processing" if this delta
	// belongs to a new turn.  We just need to check the phase.
	const needsNewMessage = chatState.phase !== "streaming";

	// If no current assistant message, create one.
	if (needsNewMessage) {
		const uuid = generateUuid();
		const activeModel = discoveryState.currentModelId;
		const assistantMsg: AssistantMessage = {
			type: "assistant",
			uuid,
			rawText: "",
			html: "",
			finalized: false,
			...(messageId != null && { messageId }),
			...(activeModel ? { model: activeModel } : {}),
		};
		setMessages([...getMessages(), assistantMsg]);
		phaseToStreaming();
		chatState.currentAssistantText = "";
	}

	chatState.currentAssistantText += text;

	// Leading + trailing 50ms throttle (preserves replay batching during loading)
	scheduleStreamFlush();
}

export function handleThinkingStart(
	msg: Extract<RelayMessage, { type: "thinking_start" }>,
): void {
	if (pendingThinkingText) {
		flushThinkingRender();
	}
	thinkingStartTime = Date.now();
	const uuid = generateUuid();
	const thinkingMsg: ThinkingMessage = {
		type: "thinking",
		uuid,
		text: "",
		done: false,
		...(msg.messageId != null && { messageId: msg.messageId }),
	};
	setMessages([...getMessages(), thinkingMsg]);
}

export function handleThinkingDelta(
	msg: Extract<RelayMessage, { type: "thinking_delta" }>,
): void {
	pendingThinkingText += msg.text;
	scheduleStreamFlush();
}

export function handleThinkingStop(
	_msg: Extract<RelayMessage, { type: "thinking_stop" }>,
): void {
	if (pendingThinkingText) {
		flushThinkingRender();
	}
	const duration = thinkingStartTime > 0 ? Date.now() - thinkingStartTime : 0;
	thinkingStartTime = 0;

	const { messages, found } = updateLastMessage(
		getMessages(),
		"thinking",
		(m) => !m.done,
		(m) => ({ ...m, done: true, duration }),
	);
	if (found) setMessages(messages);
}

export function handleToolStart(
	msg: Extract<RelayMessage, { type: "tool_start" }>,
): void {
	const { id, name, messageId } = msg;

	const result = registry.start(id, name || "unknown", messageId);

	if (result.action === "duplicate") {
		return;
	}

	if (result.action !== "create") {
		return;
	}

	if (pendingThinkingText) {
		flushThinkingRender();
	}

	// Finalize current assistant text before inserting tool.
	// Transition to processing — LLM is still active, just not streaming text.
	// (advanceTurnIfNewMessage already handles cross-turn finalization, but
	// same-turn tool calls still need to finalize the text block.)
	if (chatState.phase === "streaming") {
		flushAndFinalizeAssistant();
		phaseToProcessing();
	}

	applyToolCreate(result.tool);
}

export function handleToolExecuting(
	msg: Extract<RelayMessage, { type: "tool_executing" }>,
): void {
	const result = registry.executing(msg.id, msg.input, msg.metadata);
	if (result.action === "update") {
		applyToolUpdate(result.uuid, result.tool);
	}
}

export function handleToolResult(
	msg: Extract<RelayMessage, { type: "tool_result" }>,
): void {
	const result = registry.complete(msg.id, msg.content, msg.is_error, {
		...(msg.isTruncated != null && { isTruncated: msg.isTruncated }),
		...(msg.fullContentLength != null && {
			fullContentLength: msg.fullContentLength,
		}),
	});
	if (result.action === "update") {
		applyToolUpdate(result.uuid, result.tool);
	}
}

export function handleResult(
	msg: Extract<RelayMessage, { type: "result" }>,
): void {
	const { usage, cost, duration } = msg;
	const messageId = "messageId" in msg ? msg.messageId : undefined;

	// ── Deduplicate result bars ─────────────────────────────────────────
	// OpenCode sends multiple message.updated events for the same assistant
	// message (first with cost/tokens, then again with duration). Instead
	// of appending a new ResultMessage each time, update the existing one
	// in-place. Only merge when the last message is a result for the SAME
	// OpenCode message (or when neither carries a messageId, for backward
	// compatibility).
	const currentMessages = getMessages();
	const lastMsg = currentMessages[currentMessages.length - 1];
	if (lastMsg?.type === "result") {
		const sameMessage =
			messageId == null ||
			lastMsg.messageId == null ||
			messageId === lastMsg.messageId;
		if (sameMessage) {
			const messages = [...currentMessages];
			const dur = duration ?? lastMsg.duration;
			messages[messages.length - 1] = {
				...lastMsg,
				cost: cost ?? lastMsg.cost,
				...(dur != null && { duration: dur }),
				inputTokens: usage?.input ?? lastMsg.inputTokens,
				outputTokens: usage?.output ?? lastMsg.outputTokens,
				cacheRead: usage?.cache_read ?? lastMsg.cacheRead,
				cacheWrite: usage?.cache_creation ?? lastMsg.cacheWrite,
				...(messageId != null && { messageId }),
			};
			setMessages(messages);
			// Update context usage bar
			updateContextFromTokens(usage);
			return;
		}
	}

	const uuid = generateUuid();
	const resultMsg: ResultMessage = {
		type: "result",
		uuid,
		cost,
		duration,
		inputTokens: usage?.input,
		outputTokens: usage?.output,
		cacheRead: usage?.cache_read,
		cacheWrite: usage?.cache_creation,
		...(messageId != null && { messageId }),
	};
	setMessages([...getMessages(), resultMsg]);
	// Update context usage bar
	updateContextFromTokens(usage);
}

/** Compute context window usage from token counts and current model's limit. */
function updateContextFromTokens(
	usage:
		| {
				input?: number;
				output?: number;
				cache_read?: number;
				cache_creation?: number;
		  }
		| undefined,
): void {
	if (!usage) return;
	const total =
		(usage.input ?? 0) +
		(usage.output ?? 0) +
		(usage.cache_read ?? 0) +
		(usage.cache_creation ?? 0);
	if (total <= 0) return;

	// Find the current model's context limit
	const modelId = discoveryState.currentModelId;
	if (!modelId) return;
	for (const p of discoveryState.providers) {
		const model = p.models.find((m) => m.id === modelId);
		if (model?.limit?.context) {
			const pct = Math.round((total / model.limit.context) * 100);
			updateContextPercent(pct);
			return;
		}
	}
}

export function handleDone(
	_msg: Extract<RelayMessage, { type: "done" }>,
): void {
	if (pendingThinkingText) {
		flushThinkingRender();
	}
	// Finalize the assistant message and record messageId for dedup
	const finalizedId = flushAndFinalizeAssistant();
	if (finalizedId) {
		doneMessageIds.add(finalizedId);
	}

	// Finalize any tools still in non-terminal states (pending/running).
	const finResult = registry.finalizeAll(getMessages());
	if (finResult.action === "finalized") {
		const messages = [...getMessages()];
		for (const idx of finResult.indices) {
			// biome-ignore lint/style/noNonNullAssertion: safe — index from finalizeAll
			const m = messages[idx]!;
			if (m.type === "tool") {
				messages[idx] = { ...m, status: "completed" };
			}
		}
		setMessages(messages);
	}

	chatState.turnEpoch++;
	log.debug(
		"handleDone turnEpoch=%d currentMessageId=%s phase=%s",
		chatState.turnEpoch,
		chatState.currentMessageId,
		chatState.phase,
	);
	// NOTE: currentMessageId is intentionally NOT reset here. It must
	// persist so that advanceTurnIfNewMessage can compare the next turn's
	// messageId against it. Resetting to null makes every post-done turn
	// look like the first message in a fresh session, skipping turnEpoch++.
	// Only clearMessages (session switch) should reset it.

	// Request scroll before phaseToIdle so the content-change effect scrolls
	// for the finalized assistant message. Without this, phaseToIdle sets
	// phase to "idle" synchronously, so when the batched effect fires,
	// isProcessing() is false and the guard skips the scroll.
	requestScrollOnNextContent();
	phaseToIdle();
}

export function handleStatus(
	msg: Extract<RelayMessage, { type: "status" }>,
): void {
	if (msg.status === "processing") {
		// Don't downgrade from "streaming" — it's a more specific phase.
		// status:processing from a queued message send (prompt.ts) arrives
		// while deltas are still flowing; overriding to "processing" would
		// cause handleDelta to create a new assistant message, splitting
		// the response around the queued user message.
		if (chatState.phase !== "streaming") {
			phaseToProcessing();
		}
	} else if (msg.status === "idle") {
		// Defense-in-depth: the server's status is authoritative. If the
		// server says idle, clear "processing" phase. This catches edge
		// cases where replay sets phase to "processing" from a stale cache
		// but the session actually completed (e.g. post-restart).
		//
		// Don't clear "streaming" — that phase is data-driven (delta events
		// are actively arriving) and should only be cleared by a done/error.
		if (chatState.phase === "processing") {
			phaseToIdle();
		}
	}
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

export function handleError(
	msg: Extract<RelayMessage, { type: "error" }>,
): void {
	if (pendingThinkingText) {
		flushThinkingRender();
	}
	const { code, message, statusCode, details } = msg;
	const errorMeta = {
		code,
		...(statusCode !== undefined ? { statusCode } : {}),
		...(details !== undefined ? { details } : {}),
	};

	if (code === "RETRY") {
		// Subtle retry message — request scroll before adding so the
		// content-change effect scrolls even though phase stays unchanged.
		requestScrollOnNextContent();
		addSystemMessage(message, "info");
	} else {
		// Prominent error — request scroll before phaseToIdle kills the
		// isProcessing guard that the content-change effect relies on.
		requestScrollOnNextContent();
		addSystemMessage(message, "error", errorMeta);
		phaseToIdle();
	}
}

// ─── Actions ────────────────────────────────────────────────────────────────

/** Add a user message to the chat.
 *  When `sentWhileProcessing` is true the message records the current
 *  `turnEpoch` in `sentDuringEpoch` — a write-once, immutable fact.
 *  The UI derives the "Queued" shimmer reactively from this value
 *  and the live `turnEpoch`; no clearing/mutation is ever needed.
 *
 *  During replay, defensively finalizes any in-progress assistant message
 *  so that subsequent delta events create a new AssistantMessage block.
 *  During live streaming (sentWhileProcessing=true), the assistant message
 *  is left unfinalized so deltas keep updating it in-place and the queued
 *  user message stays at the bottom instead of splitting the response. */
export function addUserMessage(
	text: string,
	images?: string[],
	sentWhileProcessing?: boolean,
	attachments?: PendingAttachment[],
	submissionId?: string,
): void {
	// Retrying an unconfirmed request uses the same receipt ID and bubble.
	if (
		submissionId &&
		getMessages().some(
			(message) =>
				message.type === "user" && message.submissionId === submissionId,
		)
	)
		return;
	// Finalize the in-progress assistant message only during replay,
	// where user_message events can appear between delta events without
	// an intervening done event.  During live streaming the assistant
	// message stays unfinalized so subsequent deltas continue updating
	// it and the queued user message stays at the end.
	if (!sentWhileProcessing && pendingThinkingText) {
		flushThinkingRender();
	}
	if (!sentWhileProcessing && chatState.currentAssistantText) {
		flushAndFinalizeAssistant();
		phaseToIdle();
	}

	const uuid = generateUuid();
	const msg: UserMessage = {
		type: "user",
		uuid,
		text,
		...(images != null && { images }),
		...(attachments != null && { attachments }),
		...(submissionId != null && { submissionId }),
		...(sentWhileProcessing ? { sentDuringEpoch: chatState.turnEpoch } : {}),
	};
	if (sentWhileProcessing) {
		log.debug(
			"addUserMessage queued msg sentDuringEpoch=%d turnEpoch=%d currentMessageId=%s phase=%s",
			chatState.turnEpoch,
			chatState.turnEpoch,
			chatState.currentMessageId,
			chatState.phase,
		);
	}

	// A user message should always scroll to bottom — it's a direct user
	// action, never a background event. When the session is idle (e.g.
	// between turns), isProcessing() is false and the content-change
	// effect guard would skip the scroll without this request.
	// Skip during replay — the settle loop handles replay scrolling.
	if (chatState.loadLifecycle !== "loading") {
		requestScrollOnNextContent();
	}

	setMessages([...getMessages(), msg]);
}

/** Prepend older messages (from history) before existing messages.
 *  Used when paginating older messages or loading REST history. */
export function prependMessages(msgs: ChatMessage[]): void {
	if (msgs.length === 0) return;
	setMessages([...msgs, ...getMessages()]);
}

/** Add a system message to the chat. */
export function addSystemMessage(
	text: string,
	variant: SystemMessageVariant = "info",
	errorMeta?: {
		code?: string;
		statusCode?: number;
		details?: Record<string, unknown>;
	},
): void {
	const uuid = generateUuid();
	const msg: SystemMessage = {
		type: "system",
		uuid,
		text,
		variant,
		...(errorMeta?.code ? { errorCode: errorMeta.code } : {}),
		...(errorMeta?.statusCode ? { statusCode: errorMeta.statusCode } : {}),
		...(errorMeta?.details ? { details: errorMeta.details } : {}),
	};
	setMessages([...getMessages(), msg]);
}

/** Reset all chat state (for stories/tests). Alias for clearMessages. */
export const resetChatState = clearMessages;

/**
 * Flush any pending throttled thinking and assistant renders immediately.
 * Called after replaying events so mid-stream content is visible.
 */
export function flushPendingRender(): void {
	if (renderTimer !== null) {
		clearTimeout(renderTimer);
		renderTimer = null;
	}
	flushThinkingRender();
	flushAssistantRender();
}

/** Clear all messages (e.g. on session switch).
 *
 *  IMPORTANT: Do NOT read reactive $state (e.g. sessionState.currentId)
 *  inside this function — it is called from $effect contexts and reading
 *  reactive state here creates infinite effect loops. */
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
		registry.seedFromHistory(tools);
	}
}

/**
 * Prepare for an atomic replay/history commit while keeping the currently
 * displayed messages visible (no blank-screen flicker when switching to a
 * cached session or reconnecting to the same session).
 * Aborts any in-flight replay/deferred render and resets transient pipeline
 * state so the incoming replay starts from a clean slate.
 */
export function prepareAtomicReplay(): void {
	replayBatch = null;
	replayBuffers.clear();
	chatState.phase = "idle";
	chatState.loadLifecycle = "loading";
	onClearMessages?.(); // abort in-flight async replays & clear live event buffer
	cancelDeferredMarkdown(); // abort in-flight deferred renders
	chatState.currentAssistantText = "";
	pendingThinkingText = "";
	lastStreamFlushAt = -Infinity;
	thinkingStartTime = 0;
	chatState.turnEpoch = 0;
	chatState.currentMessageId = null;
	registry.clear();
	doneMessageIds.clear();
	seenMessageIds.clear();
	if (renderTimer !== null) {
		clearTimeout(renderTimer);
		renderTimer = null;
	}
	historyState.hasMore = false;
	historyState.loading = false;
	historyState.messageCount = 0;
}

export function clearMessages(): void {
	replayBatch = null;
	replayBuffers.clear();
	phaseReset(); // must be cleared before abort hook — stops replay generation check
	onClearMessages?.(); // abort in-flight async replays
	cancelDeferredMarkdown(); // abort in-flight deferred renders
	chatState.messages = [];
	chatState.currentAssistantText = "";
	pendingThinkingText = "";
	lastStreamFlushAt = -Infinity;
	thinkingStartTime = 0;
	chatState.turnEpoch = 0;
	chatState.currentMessageId = null;
	registry.clear();
	doneMessageIds.clear();
	seenMessageIds.clear();
	if (renderTimer !== null) {
		clearTimeout(renderTimer);
		renderTimer = null;
	}
	historyState.hasMore = false;
	historyState.loading = false;
	historyState.messageCount = 0;
}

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
	replayBatch = null;
	chatState.phase = "idle";
	onClearMessages?.();
	cancelDeferredMarkdown();
	chatState.currentAssistantText = "";
	pendingThinkingText = "";
	lastStreamFlushAt = -Infinity;
	thinkingStartTime = 0;
	doneMessageIds.clear();
	seenMessageIds.clear();
	if (renderTimer !== null) {
		clearTimeout(renderTimer);
		renderTimer = null;
	}
	registry.clear();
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

// ─── Internal helpers ───────────────────────────────────────────────────────

/** Flush both thinking and assistant stream buffers. */
function flushStreamBuffers(): void {
	flushThinkingRender();
	flushAssistantRender();
}

/**
 * Leading + trailing throttle for live streaming updates.
 * - During replay/batching: schedules once without pushing forward, letting
 *   boundary flushes (done/stop/tool_start/flushPendingRender) do the work.
 * - During live streaming: flushes immediately on the leading edge and
 *   coalesces bursts on a fixed STREAM_THROTTLE_MS trailing window (never
 *   clearing and pushing the timer forward on every token).
 */
function scheduleStreamFlush(): void {
	if (chatState.loadLifecycle === "loading" || replayBatch !== null) {
		if (renderTimer === null) {
			renderTimer = setTimeout(() => {
				renderTimer = null;
				flushStreamBuffers();
			}, STREAM_THROTTLE_MS);
		}
		return;
	}

	const now = Date.now();
	const elapsed = now - lastStreamFlushAt;
	if (elapsed >= STREAM_THROTTLE_MS && renderTimer === null) {
		lastStreamFlushAt = now;
		flushStreamBuffers();
	} else if (renderTimer === null) {
		const remaining = Math.max(0, STREAM_THROTTLE_MS - elapsed);
		renderTimer = setTimeout(() => {
			renderTimer = null;
			lastStreamFlushAt = Date.now();
			flushStreamBuffers();
		}, remaining);
	}
}

/** Flush buffered thinking delta text into the active thinking message. */
function flushThinkingRender(): void {
	if (!pendingThinkingText) return;
	const text = pendingThinkingText;
	pendingThinkingText = "";

	if (replayBatch !== null) {
		for (let i = replayBatch.length - 1; i >= 0; i--) {
			// biome-ignore lint/style/noNonNullAssertion: safe — loop bounded by array length
			const m = replayBatch[i]!;
			if (m.type === "thinking" && !m.done) {
				replayBatch[i] = { ...m, text: m.text + text };
				return;
			}
		}
		return;
	}

	// Live streaming: mutate the reactive Svelte 5 $state item in-place to avoid
	// O(N) array clones on every throttle tick.
	const messages = chatState.messages;
	for (let i = messages.length - 1; i >= 0; i--) {
		// biome-ignore lint/style/noNonNullAssertion: safe — loop bounded by array length
		const m = messages[i]!;
		if (m.type === "thinking" && !m.done) {
			m.text += text;
			chatState.streamVersion++;
			return;
		}
	}
}

/** Flush the current assistant text to the last assistant message's HTML. */
function flushAssistantRender(): void {
	if (!chatState.currentAssistantText) return;

	const rawText = chatState.currentAssistantText;
	const isReplay = chatState.loadLifecycle === "loading";
	// Track 1 XSS invariant: during replay when needsRender is true, html MUST
	// remain "" (never raw unescaped rawText).
	const html = isReplay ? "" : renderMarkdown(rawText);

	if (replayBatch !== null) {
		for (let i = replayBatch.length - 1; i >= 0; i--) {
			// biome-ignore lint/style/noNonNullAssertion: safe — loop bounded by array length
			const m = replayBatch[i]!;
			if (m.type === "assistant" && !m.finalized) {
				replayBatch[i] = {
					...m,
					rawText,
					html,
					...(isReplay ? { needsRender: true as const } : {}),
				};
				return;
			}
		}
		return;
	}

	// Live streaming: mutate the reactive Svelte 5 $state item in-place to avoid
	// O(N) array clones on every throttle tick.
	const messages = chatState.messages;
	for (let i = messages.length - 1; i >= 0; i--) {
		// biome-ignore lint/style/noNonNullAssertion: safe — loop bounded by array length
		const m = messages[i]!;
		if (m.type === "assistant" && !m.finalized) {
			m.rawText = rawText;
			m.html = html;
			if (isReplay) {
				m.needsRender = true;
			} else if ("needsRender" in m) {
				delete m.needsRender;
			}
			chatState.streamVersion++;
			return;
		}
	}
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
