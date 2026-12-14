// ─── SSE Event Wiring ────────────────────────────────────────────────────────
// Extracted from relay-stack.ts: the pipeline that takes SSE events from
// OpenCode, translates them, filters by session, records to cache, broadcasts
// to browser clients, and sends push notifications.

import type { PermissionBridge } from "../bridges/permission-bridge.js";
import type { Logger } from "../logger.js";
import type { PushNotificationManager } from "../server/push.js";
import type { SessionManager } from "../session/session-manager.js";
import type { SessionOverrides } from "../session/session-overrides.js";
import type { ReferenceInfo } from "../shared-types.js";
import type { OpenCodeEvent, RelayMessage } from "../types.js";
import { applyPipelineResult, processEvent } from "./event-pipeline.js";
import type { Translator } from "./event-translator.js";
import type { MessageCache } from "./message-cache.js";
import { resolveNotifications } from "./notification-policy.js";
import { extractSessionId as extractSessionIdFromEvent } from "./opencode-events.js";
import type { PendingUserMessages } from "./pending-user-messages.js";
import { buildPushContext, sendPushForEvent } from "./push-notifications.js";
import { handleBridgeAndLifecycleEvents } from "./sse-bridge-handlers.js";
import type { SSEConsumer } from "./sse-consumer.js";
import { rehydratePendingState } from "./sse-rehydration.js";
import type { ToolContentStore } from "./tool-content-store.js";

export type { PushEventContext } from "./push-notifications.js";
export { sendPushForEvent } from "./push-notifications.js";
export {
	isReadOnlySafeTool,
	refreshReferences,
} from "./sse-bridge-handlers.js";

// ─── Session ID extraction ────────────────────────────────────────────────────
// In v2 nearly every session.* event's `data` carries `sessionID` at the top
// level; the normalised event keeps it at `properties.sessionID`.

export function extractSessionId(event: OpenCodeEvent): string | undefined {
	return extractSessionIdFromEvent(event);
}

// ─── SSE Wiring Dependencies ─────────────────────────────────────────────────

export interface SSEWiringDeps {
	translator: Translator;
	sessionMgr: SessionManager;
	messageCache: MessageCache;
	pendingUserMessages: PendingUserMessages;
	permissionBridge: PermissionBridge;
	overrides: SessionOverrides;
	toolContentStore: ToolContentStore;
	wsHandler: {
		broadcast: (msg: RelayMessage) => void;
		sendToSession: (sessionId: string, msg: RelayMessage) => void;
		getClientsForSession: (sessionId: string) => string[];
	};
	pushManager?: PushNotificationManager;
	log: Logger;
	pipelineLog: Logger;
	/** Optional: current session statuses for processing flags */
	getSessionStatuses?: () => Record<
		string,
		import("../instance/opencode-client.js").SessionStatus
	>;
	/** Optional: REST client for rehydrating pending questions on reconnect */
	listPendingQuestions?: () => Promise<
		Array<{ id: string; [key: string]: unknown }>
	>;
	/** Optional: REST client for rehydrating pending permissions on reconnect */
	listPendingPermissions?: () => Promise<
		Array<{ id: string; permission: string; [key: string]: unknown }>
	>;
	/** Optional: REST client callback to auto-reply to permissions (e.g. Read-Only auto-reject) */
	replyPermission?: (options: {
		id: string;
		sessionId?: string;
		decision: "once" | "always" | "reject";
	}) => Promise<void>;
	/** Optional: REST client for the project's @-mention reference catalog */
	listReferences?: () => Promise<ReferenceInfo[]>;
	/** Optional: notify status poller of SSE idle events for fast transition detection */
	statusPoller?: { notifySSEIdle(sessionId: string): void };
	/** Optional: session parent map for subagent detection in notification routing */
	getSessionParentMap?: () => Map<string, string>;
	/** Project slug for push notification routing */
	slug?: string;
	/** Optional: record that a "done" was delivered via SSE (for dedup with status-poller) */
	onDoneProcessed?: (sessionId: string) => void;
}

// ─── Handle a single SSE event ───────────────────────────────────────────────

export function handleSSEEvent(
	deps: SSEWiringDeps,
	event: OpenCodeEvent,
): void {
	const {
		translator,
		sessionMgr,
		messageCache,
		overrides,
		toolContentStore,
		wsHandler,
		pushManager,
		pipelineLog,
		log,
	} = deps;

	const eventSessionId = extractSessionId(event);
	log.verbose(`event=${event.type} session=${eventSessionId ?? "?"}`);

	// ── Track message activity for session ordering ──────────────────────
	// Record the timestamp of any session streaming event so sessions are
	// ordered by actual conversation activity, not metadata updates.
	if (eventSessionId && event.type.startsWith("session.")) {
		const now = Date.now();
		sessionMgr.recordMessageActivity(eventSessionId, now);
		// Keep openCodeUpdatedAt in sync with lastMessageAt. Both use
		// Date.now() during live operation. On next restart, the stored
		// openCodeUpdatedAt is compared against the fresh session.time.updated
		// from OpenCode — if they differ, the cache is stale.
		messageCache.setOpenCodeUpdatedAt(eventSessionId, now);
	}

	// ── Bridge, Read-Only gate, session-list & reference refreshes ───────
	if (handleBridgeAndLifecycleEvents(deps, event, eventSessionId)) {
		return;
	}

	// ── Translate → filter → cache → route per-session ──────────────────

	const translateResult = translator.translate(event, {
		sessionId: eventSessionId,
	});
	if (!translateResult.ok) {
		// Log skipped events for debugging (skip noisy unhandled types in production)
		if (!translateResult.reason.startsWith("unhandled event type")) {
			log.verbose(`translate skip: ${translateResult.reason} (${event.type})`);
		}
		return;
	}

	const targetSessionId = eventSessionId;

	const toSend = translateResult.messages;
	for (let msg of toSend) {
		// ── Suppress relay-originated user messages ──────────────────────
		// When we send a message via the relay, the frontend already adds it
		// locally. OpenCode fires a `message.created` SSE event for the same
		// message, which the translator converts to `user_message`. Without
		// this check the message appears twice (once from local add, once
		// from SSE echo). The pending tracker was populated by prompt.ts.
		if (
			msg.type === "user_message" &&
			targetSessionId &&
			deps.pendingUserMessages.consume(targetSessionId, msg.text)
		) {
			log.debug(`Suppressed user_message echo: session=${targetSessionId}`);
			continue;
		}

		// Permission events: broadcast to all clients (not session-scoped)
		if (
			msg.type === "permission_request" ||
			msg.type === "permission_resolved"
		) {
			wsHandler.broadcast(msg);
			continue;
		}

		// Question events: route to clients viewing the question's session
		if (msg.type === "ask_user" || msg.type === "ask_user_resolved") {
			if (msg.type === "ask_user") {
				const askMsg = msg as Extract<RelayMessage, { type: "ask_user" }>;
				log.debug(
					`Routing ask_user to session=${targetSessionId ?? "?"}: toolId=${askMsg.toolId} questionCount=${askMsg.questions?.length ?? 0}`,
				);
			}
			if (targetSessionId) {
				wsHandler.sendToSession(targetSessionId, msg);
				// Broadcast a lightweight notification so clients on OTHER
				// sessions know a question exists (AttentionBanner).
				wsHandler.broadcast({
					type: "notification_event",
					eventType: msg.type,
					...(targetSessionId != null ? { sessionId: targetSessionId } : {}),
				});
			} else {
				// No session ID available — broadcast as fallback (defensive)
				wsHandler.broadcast(msg);
			}
			continue;
		}

		// Shared pipeline: pure decisions, explicit side effects
		const viewers = targetSessionId
			? wsHandler.getClientsForSession(targetSessionId)
			: [];
		const pipeResult = processEvent(msg, targetSessionId, viewers);
		msg = pipeResult.msg;

		applyPipelineResult(pipeResult, targetSessionId, {
			toolContentStore,
			overrides,
			messageCache,
			wsHandler,
			log: pipelineLog,
		});

		// Record done delivery for dedup with status-poller synthetic done
		if (msg.type === "done" && targetSessionId) {
			deps.onDoneProcessed?.(targetSessionId);
		}

		// Notification routing: push + cross-session broadcast
		const isSubagent =
			targetSessionId != null &&
			(deps.getSessionParentMap?.().has(targetSessionId) ?? false);
		const notification = resolveNotifications(
			msg,
			pipeResult.route,
			isSubagent,
			targetSessionId,
		);
		if (notification.sendPush && pushManager) {
			sendPushForEvent(
				pushManager,
				msg,
				log,
				buildPushContext(
					deps.slug,
					targetSessionId,
					sessionMgr.getCachedSessionTitle?.(targetSessionId),
				),
			);
		}
		if (
			notification.broadcastCrossSession &&
			notification.crossSessionPayload
		) {
			wsHandler.broadcast(
				notification.crossSessionPayload as import("../shared-types.js").RelayMessage,
			);
		}
	}
}

// ─── Wire all SSE consumer event listeners ───────────────────────────────────

export function wireSSEConsumer(
	deps: SSEWiringDeps,
	consumer: SSEConsumer,
): void {
	const { log } = deps;

	// Generation counter: incremented on each SSE connect. Async rehydration
	// callbacks compare their captured generation against the current value
	// and bail if a newer connect has superseded them (prevents duplicate
	// broadcasts on rapid reconnect).
	let rehydrationGen = 0;

	consumer.on("connected", () => {
		const gen = ++rehydrationGen;
		log.info("Connected to OpenCode event stream");
		deps.wsHandler.broadcast({
			type: "connection_status",
			status: "connected",
		});

		rehydratePendingState(deps, () => gen === rehydrationGen);
	});

	consumer.on("disconnected", (err) => {
		log.warn(`Disconnected${err ? `: ${err.message}` : ""}`);
		deps.wsHandler.broadcast({
			type: "connection_status",
			status: "disconnected",
		});
	});
	consumer.on("reconnecting", ({ attempt, delay }) => {
		log.info(`Reconnecting (attempt ${attempt}, ${delay}ms delay)…`);
		deps.wsHandler.broadcast({
			type: "connection_status",
			status: "reconnecting",
		});
	});
	consumer.on("error", (err) => log.warn(`Error: ${err.message}`));

	consumer.on("event", (event: OpenCodeEvent) => {
		handleSSEEvent(deps, event);
	});
}
