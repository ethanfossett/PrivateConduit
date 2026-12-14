// ─── SSE Reconnect Rehydration ───────────────────────────────────────────────
// Rehydrates pending permissions and pending questions/forms from the OpenCode
// REST API whenever the SSE consumer connects or reconnects, guarded by a
// monotonic generation counter to prevent duplicate broadcasts on rapid reconnect.

import { mapQuestionFields } from "../bridges/question-bridge.js";
import {
	isReadOnlySafeTool,
	isSessionReadOnly,
} from "./sse-bridge-handlers.js";
import type { SSEWiringDeps } from "./sse-wiring.js";

/**
 * Rehydrate pending permissions from OpenCode API on SSE (re)connect.
 * Reconciles the local bridge against the exact upstream pending ID set
 * (pruning stale entries even when upstream returns `[]`), enforces Read-Only
 * ancestor checks on recovered mutating permissions, and broadcasts active
 * recovered permissions to connected clients.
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

			const mapped = pendingPermissions.map((p) => {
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
			});

			const { recovered, pruned } =
				typeof deps.permissionBridge.reconcilePending === "function"
					? deps.permissionBridge.reconcilePending(mapped)
					: {
							recovered:
								mapped.length > 0
									? deps.permissionBridge.recoverPending(mapped)
									: [],
							pruned: [],
						};

			for (const stale of pruned) {
				log.info(
					`Pruning stale permission ${stale.requestId} (session=${stale.sessionId}) absent from upstream`,
				);
				deps.wsHandler.broadcast({
					type: "permission_resolved",
					requestId: stale.requestId,
					decision: "resolved",
				});
			}

			if (recovered.length === 0) return;
			log.info(
				`Rehydrating ${recovered.length} pending permission(s) from API`,
			);
			const getParentMap = () =>
				deps.getSessionParentMap?.() ?? deps.sessionMgr.getSessionParentMap?.();
			for (const perm of recovered) {
				if (
					perm.sessionId &&
					isSessionReadOnly(perm.sessionId, deps.overrides, getParentMap) &&
					!isReadOnlySafeTool(perm.toolName)
				) {
					log.info(
						`session=${perm.sessionId} Read-Only mode auto-rejecting rehydrated permission: ${perm.toolName} (${perm.requestId})`,
					);
					deps.permissionBridge.onPermissionReplied(perm.requestId);
					if (deps.replyPermission) {
						deps
							.replyPermission({
								id: perm.requestId,
								sessionId: perm.sessionId,
								decision: "reject",
							})
							.catch((err: unknown) =>
								log.warn(
									`Failed to auto-reject rehydrated read-only permission ${perm.requestId}: ${err}`,
								),
							);
					}
					deps.wsHandler.broadcast({
						type: "permission_resolved",
						requestId: perm.requestId,
						decision: "reject",
					});
					continue;
				}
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
 * Routes each question only to clients viewing its session and reconciles
 * toolId -> sessionId ownership in QuestionBridge.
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

			// Reconcile question ownership even when empty so stale IDs are pruned.
			deps.questionBridge?.reconcile(
				pendingQuestions.map((pq) => ({
					id: pq.id,
					sessionId:
						typeof pq["sessionID"] === "string" ? pq["sessionID"] : undefined,
				})),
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
				const qSessionId = pq["sessionID"] as string | undefined;

				const askMsg = {
					type: "ask_user" as const,
					toolId: pq.id,
					questions,
					...(toolCallId ? { toolUseId: toolCallId } : {}),
					...(qSessionId ? { sessionId: qSessionId } : {}),
				};

				// Route to clients viewing this question's session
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
