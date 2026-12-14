// ─── WebSocket Chat-Event Dispatch ───────────────────────────────────────────
// Shared dispatch for all chat event types (live & replay), tool content
// hydration, and live chat/admin/PTY error routing.

import type { RelayMessage, ToolMessage } from "../types.js";
import { createFrontendLogger } from "../utils/logger.js";
import {
	addUserMessage,
	advanceTurnIfNewMessage,
	chatState,
	findMessage,
	getMessages,
	handleDelta,
	handleDone,
	handleError,
	handleResult,
	handleStatus,
	handleThinkingDelta,
	handleThinkingStart,
	handleThinkingStop,
	handleToolExecuting,
	handleToolResult,
	handleToolStart,
} from "./chat.svelte.js";
import { requestInbox } from "./inbox.svelte.js";
import { clearScanInFlight } from "./instance.svelte.js";
import { failNewSession, findSession, sessionState } from "./session.svelte.js";
import { handlePtyError } from "./terminal.svelte.js";
import { updateTodosFromToolResult } from "./todo.svelte.js";
import { showToast } from "./ui.svelte.js";
import { fileBrowserListeners } from "./ws-listeners.js";
import { triggerNotifications } from "./ws-notifications.js";
import { wsSend } from "./ws-send.svelte.js";

const log = createFrontendLogger("ws");

/** Event types handled by dispatchChatEvent — used to decide what to buffer. */
export const CHAT_EVENT_TYPES: ReadonlySet<string> = new Set([
	"user_message",
	"delta",
	"thinking_start",
	"thinking_delta",
	"thinking_stop",
	"tool_start",
	"tool_executing",
	"tool_result",
	"result",
	"done",
	"status",
	"error",
]);

const LLM_MESSAGE_ID_TYPES: ReadonlySet<string> = new Set([
	"delta",
	"thinking_start",
	"thinking_delta",
	"thinking_stop",
	"tool_start",
	"tool_executing",
	"tool_result",
	"result",
]);

const ADMIN_ERROR_CODES: ReadonlySet<string> = new Set([
	"MCP_FAILED",
	"CREDENTIAL_FAILED",
	"INTEGRATION_FAILED",
	"PLUGIN_FAILED",
	"SERVER_INFO_FAILED",
	"RELOAD_FAILED",
	"VCS_FAILED",
	"VCS_DIFF_FAILED",
	"VCS_INVALID_REF",
	"VCS_NOT_A_REPO",
	"VCS_DIRTY_WORKTREE",
	"VCS_ACTION_FAILED",
]);

const FILE_BROWSER_ERROR_CODES: ReadonlySet<string> = new Set([
	"FORBIDDEN_PATH",
	"SENSITIVE_FILE_BLOCKED",
	"FILE_WRITE_FAILED",
	"FILE_NOT_FOUND",
	"VCS_FAILED",
	"VCS_DIFF_FAILED",
	"VCS_INVALID_REF",
	"VCS_NOT_A_REPO",
	"VCS_DIRTY_WORKTREE",
	"VCS_ACTION_FAILED",
]);

/** Context passed to dispatchChatEvent to abstract live/replay differences. */
export interface DispatchContext {
	/** True when replaying cached events (suppresses notifications). */
	isReplay: boolean;
	/** Whether the LLM is currently active (sentDuringEpoch source).
	 *  Live: `isProcessing()`. Replay: local `llmActive` tracker. */
	isQueued: boolean;
}

/**
 * Dispatch a single chat event to the appropriate store handler.
 * Returns `true` if the event was a chat event (handled), `false` otherwise.
 */
export function dispatchChatEvent(
	event: RelayMessage,
	ctx: DispatchContext,
): boolean {
	// ── Turn boundary detection ─────────────────────────────────────────
	const hasMessageId = "messageId" in event;
	const msgId = hasMessageId
		? (event as Record<string, unknown>)["messageId"]
		: undefined;
	if (hasMessageId && msgId != null) {
		advanceTurnIfNewMessage(msgId as string);
	} else if (LLM_MESSAGE_ID_TYPES.has(event.type)) {
		log.debug(
			"LLM event %s has NO messageId (hasKey=%s val=%s) replay=%s",
			event.type,
			hasMessageId,
			msgId,
			ctx.isReplay,
		);
	}

	switch (event.type) {
		case "user_message":
			addUserMessage(
				event.text,
				undefined,
				ctx.isQueued && event.delivery !== "steer",
			);
			// A user_message may have enqueued server-side work — refresh the
			// authoritative inbox so queued pills stay in sync.
			if (!ctx.isReplay) requestInbox(wsSend);
			return true;
		case "delta":
			handleDelta(event);
			return true;
		case "thinking_start":
			handleThinkingStart(event);
			return true;
		case "thinking_delta":
			handleThinkingDelta(event);
			return true;
		case "thinking_stop":
			handleThinkingStop(event);
			return true;
		case "tool_start":
			handleToolStart(event);
			return true;
		case "tool_executing":
			handleToolExecuting(event);
			return true;
		case "tool_result": {
			handleToolResult(event);
			// If this was a TodoWrite result, also update the todo store.
			// getMessages() returns the replay batch during replay, chatState.messages live.
			const msgs = getMessages();
			const toolMsg = msgs.find(
				(m): m is ToolMessage => m.type === "tool" && m.id === event.id,
			);
			if (toolMsg?.name === "TodoWrite" && !event.is_error && event.content) {
				updateTodosFromToolResult(event.content);
			}
			return true;
		}
		case "result":
			handleResult(event);
			return true;
		case "done": {
			handleDone(event);
			if (!ctx.isReplay) {
				requestInbox(wsSend);
				// Only notify for root agent sessions — subagent completions are
				// intermediate steps; the parent emits its own done when finished.
				const doneSession = findSession(sessionState.currentId ?? "");
				if (!doneSession?.parentID) {
					triggerNotifications(event);
				}
			}
			return true;
		}
		case "status":
			handleStatus(event);
			if (!ctx.isReplay) requestInbox(wsSend);
			return true;
		case "error":
			if (ctx.isReplay) {
				handleError(event);
			} else {
				handleChatError(event);
				triggerNotifications(event);
			}
			return true;
		default:
			return false;
	}
}

/** Tool content: replace truncated result with full content. */
export function handleToolContentResponse(
	msg: Extract<RelayMessage, { type: "tool_content" }>,
): void {
	const { toolId, content } = msg;
	const messages = [...chatState.messages];
	const found = findMessage(messages, "tool", (m) => m.id === toolId);
	if (found) {
		chatState.messages = messages.map((m, i) => {
			if (i !== found.index) return m;
			const updated: ToolMessage = {
				...found.message,
				result: content,
				isTruncated: false,
			};
			delete updated.fullContentLength;
			return updated;
		});
	}
}

/** Error routing: PTY errors, handler/admin/instance toasts, vs chat errors. */
export function handleChatError(
	msg: Extract<RelayMessage, { type: "error" }>,
): void {
	const code = msg.code;

	if (code === "SESSION_CREATE_FAILED" && msg.requestId) {
		failNewSession(msg.requestId, msg.message);
		showToast(msg.message, { variant: "warn" });
		return;
	}

	if (
		code === "PTY_CONNECT_FAILED" ||
		code === "PTY_CREATE_FAILED" ||
		code === "TERMINAL_CLOSE_FAILED"
	) {
		handlePtyError(msg);
		return;
	}

	if (code === "HANDLER_ERROR") {
		const text = msg.message ?? "An operation failed on the server";
		showToast(text, { variant: "warn" });
		return;
	}

	if (code === "INSTANCE_ERROR") {
		clearScanInFlight();
		showToast(msg.message ?? "Instance operation failed", {
			variant: "warn",
		});
		return;
	}

	if (FILE_BROWSER_ERROR_CODES.has(code)) {
		for (const fn of fileBrowserListeners) fn(msg);
	}

	if (ADMIN_ERROR_CODES.has(code)) {
		showToast(msg.message ?? "Server operation failed", { variant: "warn" });
		return;
	}

	handleError(msg);
}
