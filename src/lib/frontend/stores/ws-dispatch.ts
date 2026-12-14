// ─── WebSocket Message Dispatch ──────────────────────────────────────────────
// Thin router: routes incoming RelayMessage frames to chat dispatch, async
// replay, and domain store handlers.

import { notificationContent } from "../../notification-content.js";
import type { RelayMessage } from "../types.js";
import { createFrontendLogger } from "../utils/logger.js";
import {
	chatState,
	clearMessages,
	handleInputSyncReceived,
	isProcessing,
	prepareAtomicReplay,
} from "./chat.svelte.js";
import { completeChatHandoff } from "./chat-handoff.svelte.js";
import { handleCredentialList } from "./credentials.svelte.js";
import * as discovery from "./discovery.svelte.js";
import { handleFileTree } from "./file-tree.svelte.js";
import * as inbox from "./inbox.svelte.js";
import * as instance from "./instance.svelte.js";
import * as integration from "./integration.svelte.js";
import * as mcp from "./mcp.svelte.js";
import { dispatch } from "./notification-reducer.svelte.js";
import * as permissions from "./permissions.svelte.js";
import * as plugin from "./plugin.svelte.js";
import { handleProjectList } from "./project.svelte.js";
import { handleReferenceList } from "./reference.svelte.js";
import { getCurrentSlug, replaceRoute } from "./router.svelte.js";
import { handleServerInfo } from "./server-info.svelte.js";
import * as session from "./session.svelte.js";
import { handleSubmissionResult } from "./submissions.svelte.js";
import * as terminal from "./terminal.svelte.js";
import { clearTodoState, handleTodoState } from "./todo.svelte.js";
import * as ui from "./ui.svelte.js";
import { setLatestVersion } from "./version.svelte.js";
import {
	CHAT_EVENT_TYPES,
	type DispatchContext,
	dispatchChatEvent,
	handleToolContentResponse,
} from "./ws-chat-dispatch.js";
import {
	directoryListeners,
	fileBrowserListeners,
	fileHistoryListeners,
	projectListeners,
	setLastFileContent,
} from "./ws-listeners.js";
import { triggerNotifications } from "./ws-notifications.js";
import {
	bufferLiveEventIfReplaying,
	handleHistoryPage,
	replayEvents,
	replayHistory,
} from "./ws-replay.js";
import { wsSend } from "./ws-send.svelte.js";

export type { DispatchContext };
export { replayEvents };

const log = createFrontendLogger("ws");
const CONNECTION_BANNER_ID = "opencode-connection-status";

type DirectHandlerMap = {
	[K in RelayMessage["type"]]?: (
		msg: Extract<RelayMessage, { type: K }>,
	) => void;
};

/** Direct 1-to-1 store forwarding handlers. */
const DIRECT_HANDLERS: DirectHandlerMap = {
	tool_content: handleToolContentResponse,
	session_compacted: () => ui.showToast("Session compacted"),
	session_moved: (msg) => ui.showToast(`Moved to ${msg.directory}`),
	pty_list: terminal.handlePtyList,
	pty_created: terminal.handlePtyCreated,
	pty_output: terminal.handlePtyOutput,
	pty_exited: terminal.handlePtyExited,
	pty_deleted: terminal.handlePtyDeleted,
	agent_list: discovery.handleAgentList,
	agent_info: discovery.handleAgentInfo,
	read_only_info: discovery.handleReadOnlyInfo,
	system_prompt_info: discovery.handleSystemPromptInfo,
	variant_lock_info: discovery.handleVariantLockInfo,
	model_list: discovery.handleModelList,
	model_info: discovery.handleModelInfo,
	default_model_info: discovery.handleDefaultModelInfo,
	variant_info: discovery.handleVariantInfo,
	command_list: discovery.handleCommandList,
	skill_list: discovery.handleSkillList,
	inbox_list: inbox.handleInboxList,
	mcp_list: mcp.handleMcpList,
	mcp_resources: mcp.handleMcpResources,
	reference_list: handleReferenceList,
	nodecode_status: (msg) => {
		integration.integrationState.nodecode = msg;
	},
	integration_list: integration.handleIntegrationList,
	integration_attempt: integration.handleIntegrationAttempt,
	plugin_list: plugin.handlePluginList,
	credential_list: handleCredentialList,
	server_info: handleServerInfo,
	permission_resolved: permissions.handlePermissionResolved,
	ask_user_resolved: permissions.handleAskUserResolved,
	ask_user_error: permissions.handleAskUserError,
	client_count: (msg) => ui.setClientCount(msg.count ?? 0),
	connection_status: handleConnectionStatus,
	update_available: handleBannerMessage,
	history_page: handleHistoryPage,
	file_tree: (msg) =>
		handleFileTree(msg as { type: "file_tree"; entries: unknown }),
	todo_state: handleTodoState,
	instance_list: instance.handleInstanceList,
	instance_status: instance.handleInstanceStatus,
	proxy_detected: instance.handleProxyDetected,
	scan_result: instance.handleScanResult,
};

/** Route an incoming WebSocket message to the appropriate store handler. */
export function handleMessage(msg: RelayMessage): void {
	if (msg.type === "submission_result") {
		handleSubmissionResult(msg);
		return;
	}
	// Guard against in-flight frames from the previous session during optimistic switch.
	if (
		CHAT_EVENT_TYPES.has(msg.type) &&
		"sessionId" in msg &&
		msg.sessionId &&
		msg.sessionId !== session.sessionState.currentId
	) {
		return;
	}
	if (bufferLiveEventIfReplaying(msg)) return;
	if (dispatchChatEvent(msg, { isReplay: false, isQueued: isProcessing() })) {
		return;
	}

	const direct = DIRECT_HANDLERS[msg.type] as
		| ((m: RelayMessage) => void)
		| undefined;
	if (direct) {
		direct(msg);
		return;
	}

	switch (msg.type) {
		case "session_list": {
			session.handleSessionList(msg);
			if (Array.isArray(msg.sessions)) {
				const counts = new Map<
					string,
					{ questions: number; permissions: number }
				>();
				for (const s of msg.sessions) {
					if (s.pendingQuestionCount && s.pendingQuestionCount > 0) {
						counts.set(s.id, {
							questions: s.pendingQuestionCount,
							permissions: 0,
						});
					}
				}
				dispatch({ type: "reconcile", counts });
			}
			break;
		}
		case "session_forked":
			session.handleSessionForked(msg);
			ui.showToast(`Forked from "${msg.parentTitle ?? "session"}"`);
			break;
		case "session_switched":
			handleSessionSwitchedFlow(msg);
			break;
		case "plugin_updated":
			plugin.handlePluginUpdated(msg);
			if (!msg.ok) {
				ui.showToast(msg.message ?? "Plugin update failed", {
					variant: "warn",
				});
			}
			break;
		case "config_reloaded":
			ui.showToast(
				msg.ok ? "Configuration reloaded" : "Configuration reload failed",
				{ variant: msg.ok ? "default" : "warn" },
			);
			break;
		case "permission_request":
			permissions.handlePermissionRequest(msg, wsSend);
			triggerNotifications(msg);
			break;
		case "ask_user":
			permissions.handleAskUser(msg, session.sessionState.currentId ?? "");
			triggerNotifications(msg);
			break;
		case "input_sync":
			if (
				!msg.sessionId ||
				!session.sessionState.currentId ||
				msg.sessionId === session.sessionState.currentId
			) {
				handleInputSyncReceived(msg);
			}
			break;
		case "file_content":
			setLastFileContent(msg);
			for (const fn of fileBrowserListeners) fn(msg);
			break;
		case "file_list":
		case "file_saved":
		case "vcs_info":
		case "vcs_diff":
		case "vcs_action_result":
			for (const fn of fileBrowserListeners) fn(msg);
			break;
		case "file_changed":
			for (const fn of fileBrowserListeners) fn(msg);
			for (const fn of fileHistoryListeners) fn(msg);
			break;
		case "project_list":
			handleProjectList(msg);
			for (const fn of projectListeners) fn(msg);
			break;
		case "directory_list":
			for (const fn of directoryListeners) fn(msg);
			break;
		case "notification_event":
			handleNotificationEvent(msg);
			break;
		default:
			log.debug("Unhandled message type:", msg.type, msg);
			break;
	}
}

function handleSessionSwitchedFlow(
	msg: Extract<RelayMessage, { type: "session_switched" }>,
): void {
	const previousSessionId =
		session.consumeSwitchingFromId() ?? session.sessionState.currentId;
	const isSameSession = Boolean(
		msg.id && session.sessionState.currentId === msg.id,
	);
	const preserveVisible =
		isSameSession &&
		Boolean(msg.events || msg.history) &&
		chatState.messages.length > 0;
	const slug = getCurrentSlug();
	if (msg.id) completeChatHandoff(slug, msg.requestId, msg.id);
	session.handleSessionSwitched(msg);

	if (slug && msg.id) replaceRoute(`/p/${slug}/s/${msg.id}`);

	if (preserveVisible) {
		prepareAtomicReplay();
	} else {
		clearMessages();
		ui.updateContextPercent(0);
	}
	clearTodoState();
	permissions.clearSessionLocal(previousSessionId);
	inbox.clearInboxState();
	inbox.requestInbox(wsSend);
	dispatch({ type: "session_viewed", sessionId: msg.id });

	if (msg.requestId && msg.id) {
		try {
			const lastAgent = localStorage.getItem("conduit.lastAgent");
			if (lastAgent) {
				wsSend({ type: "switch_agent", agentId: lastAgent, sessionId: msg.id });
			}
		} catch {
			// localStorage unavailable — default agent applies
		}
	}

	if (msg.events) {
		replayEvents(msg.events, msg.id, msg.eventsHasMore ?? false).catch(
			(err) => {
				log.warn("Replay error:", err);
			},
		);
	} else if (msg.history) {
		replayHistory(msg.history.messages, msg.history.hasMore).catch((err) => {
			log.warn("History conversion error:", err);
		});
	} else {
		chatState.loadLifecycle = "ready";
	}

	if (msg.inputText != null) {
		handleInputSyncReceived({ text: msg.inputText });
	}
}

function handleNotificationEvent(
	msg: Extract<RelayMessage, { type: "notification_event" }>,
): void {
	const syntheticMsg = {
		type: msg.eventType,
		...(msg.message != null ? { message: msg.message } : {}),
		...(msg.sessionId != null ? { sessionId: msg.sessionId } : {}),
	} as RelayMessage;

	if (msg.sessionId) {
		if (msg.eventType === "ask_user") {
			dispatch({ type: "question_appeared", sessionId: msg.sessionId });
		} else if (msg.eventType === "ask_user_resolved") {
			dispatch({ type: "question_resolved", sessionId: msg.sessionId });
		} else if (msg.eventType === "done") {
			dispatch({ type: "session_done", sessionId: msg.sessionId });
		} else if (msg.eventType === "session_viewed") {
			dispatch({ type: "session_viewed", sessionId: msg.sessionId });
		}
	}

	if (msg.eventType === "session_viewed") return;

	const isSubagentDone =
		msg.eventType === "done" &&
		msg.sessionId &&
		session.findSession(msg.sessionId)?.parentID;
	if (!isSubagentDone) {
		triggerNotifications(syntheticMsg);
	}
	if (!isSubagentDone && msg.eventType === "error") {
		const content = notificationContent(syntheticMsg);
		if (content) {
			ui.showToast(content.title + (content.body ? ` — ${content.body}` : ""), {
				variant: "warn",
			});
		}
	}
}

function handleConnectionStatus(
	msg: Extract<RelayMessage, { type: "connection_status" }>,
): void {
	if (msg.status === "connected") {
		ui.removeBanner(CONNECTION_BANNER_ID);
	} else {
		const text =
			msg.status === "reconnecting"
				? "Reconnecting to OpenCode\u2026"
				: "OpenCode server disconnected";
		ui.removeBanner(CONNECTION_BANNER_ID);
		ui.showBanner({
			id: CONNECTION_BANNER_ID,
			variant: "warning",
			icon: "alert-triangle",
			text,
			dismissible: false,
		});
	}
}

function handleBannerMessage(
	msg: Extract<RelayMessage, { type: "update_available" }>,
): void {
	const ver = msg.version ?? "new version";
	ui.showBanner({
		id: "update-available",
		variant: "update",
		icon: "arrow-up-circle",
		text: `Update available: ${ver}`,
		dismissible: true,
		...(msg.version != null && { version: msg.version }),
	});
	if (msg.version) setLatestVersion(msg.version);
}
