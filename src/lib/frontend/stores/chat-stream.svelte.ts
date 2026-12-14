// ─── Chat Streaming & Live Event Handlers ────────────────────────────────────
// Handles live/replayed chat events, 50ms leading+trailing streaming throttle,
// in-place Svelte 5 $state mutations, turn boundaries, and tool lifecycle.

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
import { renderMarkdown } from "../utils/markdown.js";
import {
	chatLog,
	chatState,
	doneMessageIds,
	findMessage,
	getMessages,
	phaseToIdle,
	phaseToProcessing,
	phaseToStreaming,
	replayBatchState,
	requestScrollOnNextContent,
	seenMessageIds,
	setMessages,
	toolRegistry,
	updateLastMessage,
} from "./chat-phase.svelte.js";
import { discoveryState } from "./discovery.svelte.js";
import { updateContextPercent } from "./ui.svelte.js";

// ─── Internal state (not reactive — used for throttling) ────────────────────

/** Throttle interval (ms) for live assistant and thinking stream updates.
 *  Leading + trailing throttle delivers immediate first-token feedback and
 *  keeps output flowing at ~20 FPS even on fast models (>100 tok/s). */
export const STREAM_THROTTLE_MS = 50;

let renderTimer: ReturnType<typeof setTimeout> | null = null;
let lastStreamFlushAt = -Infinity;
let pendingThinkingText = "";
let thinkingStartTime = 0;

/** Reset transient streaming timers & buffers (used by chat-replay resets). */
export function resetStreamInternals(): void {
	pendingThinkingText = "";
	lastStreamFlushAt = -Infinity;
	thinkingStartTime = 0;
	if (renderTimer !== null) {
		clearTimeout(renderTimer);
		renderTimer = null;
	}
}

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

/** Flush the debounced render timer, render pending markdown, finalize the
 *  last unfinalized assistant message, and reset streaming state.
 *  Returns the finalized message's `messageId` (if any) for dedup tracking. */
function flushAndFinalizeAssistant(): string | undefined {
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

// ─── Turn boundary detection ────────────────────────────────────────────────

/** Detect a turn boundary when a new messageId is seen.
 *
 *  Called from `dispatchChatEvent` for every event that carries a
 *  messageId.  When the id changes, the previous turn is finalized
 *  (if streaming), turnEpoch is bumped (clearing "Queued" shimmers),
 *  and the new messageId is recorded.
 *
 *  No-op when the messageId is the same as the current one. */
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
		chatLog.debug(
			"advanceTurn NEW messageId=%s prev=%s turnEpoch=%d phase=%s",
			messageId,
			prevId,
			chatState.turnEpoch,
			chatState.phase,
		);
	} else {
		chatLog.debug(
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
	if (messageId && doneMessageIds.has(messageId)) {
		return;
	}

	if (pendingThinkingText) {
		flushThinkingRender();
	}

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

	const result = toolRegistry.start(id, name || "unknown", messageId);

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
	if (chatState.phase === "streaming") {
		flushAndFinalizeAssistant();
		phaseToProcessing();
	}

	applyToolCreate(result.tool);
}

export function handleToolExecuting(
	msg: Extract<RelayMessage, { type: "tool_executing" }>,
): void {
	const result = toolRegistry.executing(msg.id, msg.input, msg.metadata);
	if (result.action === "update") {
		applyToolUpdate(result.uuid, result.tool);
	}
}

export function handleToolResult(
	msg: Extract<RelayMessage, { type: "tool_result" }>,
): void {
	const result = toolRegistry.complete(msg.id, msg.content, msg.is_error, {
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
	const finResult = toolRegistry.finalizeAll(getMessages());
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
	chatLog.debug(
		"handleDone turnEpoch=%d currentMessageId=%s phase=%s",
		chatState.turnEpoch,
		chatState.currentMessageId,
		chatState.phase,
	);
	// NOTE: currentMessageId is intentionally NOT reset here. It must
	// persist so that advanceTurnIfNewMessage can compare the next turn's
	// messageId against it.

	// Request scroll before phaseToIdle so the content-change effect scrolls
	// for the finalized assistant message.
	requestScrollOnNextContent();
	phaseToIdle();
}

export function handleStatus(
	msg: Extract<RelayMessage, { type: "status" }>,
): void {
	if (msg.status === "processing") {
		// Don't downgrade from "streaming" — it's a more specific phase.
		if (chatState.phase !== "streaming") {
			phaseToProcessing();
		}
	} else if (msg.status === "idle") {
		// Defense-in-depth: clear "processing" phase, but not "streaming".
		if (chatState.phase === "processing") {
			phaseToIdle();
		}
	}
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
		requestScrollOnNextContent();
		addSystemMessage(message, "info");
	} else {
		requestScrollOnNextContent();
		addSystemMessage(message, "error", errorMeta);
		phaseToIdle();
	}
}

// ─── Actions ────────────────────────────────────────────────────────────────

/** Add a user message to the chat. */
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
		chatLog.debug(
			"addUserMessage queued msg sentDuringEpoch=%d turnEpoch=%d currentMessageId=%s phase=%s",
			chatState.turnEpoch,
			chatState.turnEpoch,
			chatState.currentMessageId,
			chatState.phase,
		);
	}

	// Skip scroll request during replay — the settle loop handles replay scrolling.
	if (chatState.loadLifecycle !== "loading") {
		requestScrollOnNextContent();
	}

	setMessages([...getMessages(), msg]);
}

/** Prepend older messages (from history) before existing messages. */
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

// ─── Internal render & throttle helpers ─────────────────────────────────────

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
	if (
		chatState.loadLifecycle === "loading" ||
		replayBatchState.batch !== null
	) {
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

	const batch = replayBatchState.batch;
	if (batch !== null) {
		for (let i = batch.length - 1; i >= 0; i--) {
			// biome-ignore lint/style/noNonNullAssertion: safe — loop bounded by array length
			const m = batch[i]!;
			if (m.type === "thinking" && !m.done) {
				batch[i] = { ...m, text: m.text + text };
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

	const batch = replayBatchState.batch;
	if (batch !== null) {
		for (let i = batch.length - 1; i >= 0; i--) {
			// biome-ignore lint/style/noNonNullAssertion: safe — loop bounded by array length
			const m = batch[i]!;
			if (m.type === "assistant" && !m.finalized) {
				batch[i] = {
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
