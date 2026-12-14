// ─── SSE Reconnect Rehydration ───────────────────────────────────────────────
// Rehydrates pending permissions and pending questions/forms from the OpenCode
// REST API whenever the SSE consumer connects or reconnects, guarded by a
// monotonic generation counter to prevent duplicate broadcasts on rapid reconnect.

import { mapQuestionFields } from "../bridges/question-bridge.js";
import type { SSEWiringDeps } from "./sse-wiring.js";

/**
 * Rehydrate pending permissions from OpenCode API on SSE (re)connect.
 * Broadcasts each recovered permission to all connected clients.
 */
export function rehydratePendingPermissions(
	deps: SSEWiringDeps,
	isCurrentGen: () => boolean,
): void {
	if (!deps.listPendingPermissions) return;
	const { log } = deps;

	deps
		.listPendingPermissions()
		.then((pendingPermissions) => {
			if (!isCurrentGen()) return; // superseded
			log.debug(
				`listPendingPermissions returned ${pendingPermissions.length} permission(s)`,
			);
			if (pendingPermissions.length === 0) return;
			log.info(
				`Rehydrating ${pendingPermissions.length} pending permission(s) from API`,
			);
			const recovered = deps.permissionBridge.recoverPending(
				pendingPermissions.map((p) => {
					const sessionId =
						typeof p["sessionID"] === "string" ? p["sessionID"] : "";
					const patterns = Array.isArray(p["patterns"])
						? (p["patterns"] as string[])
						: undefined;
					const metadata =
						typeof p["metadata"] === "object" && p["metadata"] !== null
							? (p["metadata"] as Record<string, unknown>)
							: undefined;
					const always = Array.isArray(p["always"])
						? (p["always"] as string[])
						: undefined;
					return {
						id: p.id,
						permission: p.permission,
						sessionId,
						...(patterns ? { patterns } : {}),
						...(metadata ? { metadata } : {}),
						...(always ? { always } : {}),
					};
				}),
			);
			for (const perm of recovered) {
				deps.wsHandler.broadcast({
					type: "permission_request",
					sessionId: perm.sessionId,
					requestId: perm.requestId,
					toolName: perm.toolName,
					toolInput: perm.toolInput,
					always: perm.always ?? [],
				});
			}
		})
		.catch((err: unknown) =>
			log.warn(`Failed to rehydrate pending permissions: ${err}`),
		);
}

/**
 * Rehydrate pending questions/forms from OpenCode API on SSE (re)connect.
 * Routes each question only to clients viewing its session.
 */
export function rehydratePendingQuestions(
	deps: SSEWiringDeps,
	isCurrentGen: () => boolean,
): void {
	if (!deps.listPendingQuestions) return;
	const { log } = deps;

	deps
		.listPendingQuestions()
		.then((pendingQuestions) => {
			if (!isCurrentGen()) return; // superseded
			log.debug(
				`listPendingQuestions returned ${pendingQuestions.length} question(s)`,
			);

			// Build per-session pending question counts and update SessionManager.
			// This runs even when length === 0 to clear stale counts from a
			// previous connection.
			const questionCounts = new Map<string, number>();
			for (const pq of pendingQuestions) {
				const sid = pq["sessionID"] as string | undefined;
				if (sid) {
					questionCounts.set(sid, (questionCounts.get(sid) ?? 0) + 1);
				}
			}
			deps.sessionMgr.setPendingQuestionCounts(questionCounts);

			if (pendingQuestions.length === 0) return;
			log.info(
				`Rehydrating ${pendingQuestions.length} pending question(s) from API`,
			);
			for (const pq of pendingQuestions) {
				const rawQuestions = pq["questions"] as
					| Array<{
							question?: string;
							header?: string;
							options?: Array<{
								label?: string;
								description?: string;
							}>;
							multiple?: boolean;
							custom?: boolean;
					  }>
					| undefined;
				if (!Array.isArray(rawQuestions)) continue;

				const questions = mapQuestionFields(rawQuestions);
				const tool = pq["tool"] as { callID?: string } | undefined;
				const toolCallId = tool?.callID;

				const askMsg = {
					type: "ask_user" as const,
					toolId: pq.id,
					questions,
					...(toolCallId ? { toolUseId: toolCallId } : {}),
				};

				// Route to clients viewing this question's session
				const qSessionId = pq["sessionID"] as string | undefined;
				if (qSessionId) {
					deps.wsHandler.sendToSession(qSessionId, askMsg);
				} else {
					// No sessionID — broadcast as fallback (defensive)
					deps.wsHandler.broadcast(askMsg);
				}
			}
		})
		.catch((err: unknown) =>
			log.warn(`Failed to rehydrate pending questions: ${err}`),
		);
}

/**
 * Rehydrate both pending permissions and pending questions on SSE (re)connect.
 */
export function rehydratePendingState(
	deps: SSEWiringDeps,
	isCurrentGen: () => boolean,
): void {
	rehydratePendingPermissions(deps, isCurrentGen);
	rehydratePendingQuestions(deps, isCurrentGen);
}
