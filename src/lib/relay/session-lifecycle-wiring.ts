// ─── Session Lifecycle Wiring (G4) ───────────────────────────────────────────
// Wires sessionMgr "broadcast" and "session_lifecycle" event handlers.
//
// Extracted from createProjectRelay() — all closure captures are explicit params.

import type { OpenCodeClient } from "../instance/opencode-client.js";
import type { Logger } from "../logger.js";
import type { WebSocketHandler } from "../server/ws-handler.js";
import type { SessionManager } from "../session/session-manager.js";
import type { SessionStatusPoller } from "../session/session-status-poller.js";
import {
	type createTranslator,
	rebuildTranslatorFromHistory,
} from "./event-translator.js";
import type { MessagePollerManager } from "./message-poller-manager.js";
import type { MonitoringState } from "./monitoring-types.js";
import type { createSessionSSETracker } from "./session-sse-tracker.js";

// ─── Deps interface ──────────────────────────────────────────────────────────

export interface SessionLifecycleWiringDeps {
	sessionMgr: SessionManager;
	wsHandler: WebSocketHandler;
	client: OpenCodeClient;
	translator: ReturnType<typeof createTranslator>;
	pollerManager: MessagePollerManager;
	statusPoller: SessionStatusPoller;
	sseTracker: ReturnType<typeof createSessionSSETracker>;
	getMonitoringState: () => MonitoringState;
	setMonitoringState: (state: MonitoringState) => void;
	sessionLog: Logger;
}

// ─── Wiring function ─────────────────────────────────────────────────────────

export function wireSessionLifecycle(deps: SessionLifecycleWiringDeps): void {
	const {
		sessionMgr,
		wsHandler,
		client,
		translator,
		pollerManager,
		statusPoller,
		sseTracker,
		getMonitoringState,
		setMonitoringState,
		sessionLog,
	} = deps;

	// ── Wire session manager → WebSocket ────────────────────────────────────

	sessionMgr.on("broadcast", (msg) => {
		wsHandler.broadcast(msg);
	});

	// Track sessions deleted while a "created" handler is awaiting rebuild.
	// Bounded FIFO so deleted session IDs never accumulate unboundedly.
	const MAX_DELETED_SESSIONS = 256;
	const deletedSessions = new Set<string>();
	function recordDeletedSession(sid: string): void {
		deletedSessions.delete(sid);
		deletedSessions.add(sid);
		while (deletedSessions.size > MAX_DELETED_SESSIONS) {
			const oldest = deletedSessions.values().next().value;
			if (oldest === undefined) break;
			deletedSessions.delete(oldest);
		}
	}

	sessionMgr.on("session_lifecycle", async (ev) => {
		const sid = ev.sessionId;
		translator.reset(sid);

		if (ev.type === "created") {
			deletedSessions.delete(sid); // clear stale flag from recycled IDs
			await rebuildTranslatorFromHistory(
				translator,
				(id) => client.getMessages(id),
				sid,
				sessionLog,
			);

			if (deletedSessions.has(sid)) {
				sessionLog.debug(
					`Cleaning up rebuilt translator for ${sid.slice(0, 12)} — deleted during init`,
				);
				translator.reset(sid);
				deletedSessions.delete(sid); // clean up — only needed for the await window
				return;
			}
			// Do not start a MessagePoller on idle newly-created sessions;
			// monitoring-reducer.ts owns poller startup if/when the session becomes
			// busy without SSE coverage.
		} else {
			// deleted — mark for guard, then clean up poller, activity, SSE tracker, and monitoring state
			recordDeletedSession(sid);
			pollerManager.stopPolling(sid);
			statusPoller.clearMessageActivity(sid);
			sseTracker.remove(sid);

			// Remove from monitoring state to prevent the reducer from
			// generating spurious notify-idle effects for already-deleted sessions
			const sessions = new Map(getMonitoringState().sessions);
			sessions.delete(sid);
			setMonitoringState({ sessions });
		}
	});
}
