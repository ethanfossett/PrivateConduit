// ─── Session Handlers ────────────────────────────────────────────────────────

import { mapQuestionFields } from "../bridges/question-bridge.js";
import { RelayError } from "../errors.js";
import {
	loadRelaySettings,
	pruneSessionSettings,
	saveRelaySettings,
} from "../relay/relay-settings.js";
import { isReadOnlySafeTool, isSessionReadOnly } from "../relay/sse-wiring.js";
import {
	isValidSessionId,
	validateWorkspaceDirectory,
} from "../server/path-containment.js";
import { SearchCancelledError } from "../session/session-manager.js";
import { resolveSessionModel } from "../session/session-model.js";
import {
	type SessionSwitchDeps,
	switchClientToSession,
} from "../session/session-switch.js";
import type { PermissionId, RelayMessage } from "../shared-types.js";
import {
	clearSavedReadOnlyRules,
	syncReadOnlySessionPermissions,
} from "./agent.js";
import type { PayloadMap } from "./payloads.js";
import { clearSessionInputDraft, getSessionInputDraft } from "./prompt.js";
import { resolveSession } from "./resolve-session.js";
import type { HandlerDeps } from "./types.js";

/**
 * Send metadata (model info, permissions, questions, session list) to a client.
 * Independent of session_switched delivery — these are supplementary data.
 *
 * Returns a Promise that resolves when ALL metadata has been sent.
 * - handleViewSession calls this fire-and-forget (no await).
 * - handleDeleteSession awaits it to ensure full delivery before continuing.
 *
 * All errors are caught and logged internally — callers don't need .catch().
 */
type ProviderListPromise = ReturnType<HandlerDeps["client"]["listProviders"]>;
const inFlightProviderFetches = new WeakMap<
	HandlerDeps["client"],
	ProviderListPromise
>();

function listProvidersDeduped(
	client: HandlerDeps["client"],
): ProviderListPromise {
	const existing = inFlightProviderFetches.get(client);
	if (existing) return existing;
	const req = client.listProviders().finally(() => {
		if (inFlightProviderFetches.get(client) === req) {
			inFlightProviderFetches.delete(client);
		}
	});
	inFlightProviderFetches.set(client, req);
	return req;
}

async function sendSessionMetadata(
	deps: HandlerDeps,
	clientId: string,
	id: string,
): Promise<void> {
	const settings = loadRelaySettings(deps.config.configDir);

	await Promise.allSettled([
		// Agent selection for this chat (per-session, restored from settings)
		(async () => {
			const stored = settings.sessionAgents?.[id] ?? "";
			const inMemory = deps.overrides.getAgent(id);
			const agent = inMemory ?? stored;
			if (!inMemory && stored) deps.overrides.setAgent(id, stored);
			deps.wsHandler.sendTo(clientId, {
				type: "agent_info",
				agent,
				sessionId: id,
			});
		})().catch((err) =>
			deps.log.warn(
				`Failed to get agent info for ${id}: ${err instanceof Error ? err.message : err}`,
			),
		),

		// Custom system prompt for this chat (per-session, restored from settings)
		(async () => {
			const stored = settings.sessionSystemPrompts?.[id] ?? "";
			const inMemory = deps.overrides.getSystemPrompt(id);
			const text = inMemory ?? stored;
			if (inMemory === undefined && stored)
				deps.overrides.setSystemPrompt(id, stored);
			deps.wsHandler.sendTo(clientId, {
				type: "system_prompt_info",
				text,
				sessionId: id,
			});
		})().catch((err) =>
			deps.log.warn(
				`Failed to get system prompt for ${id}: ${err instanceof Error ? err.message : err}`,
			),
		),

		// Model and thinking level must describe the same session selection.
		(async () => {
			const sessionModel = await resolveSessionModel(
				deps,
				id,
				deps.config.configDir,
				settings,
			);
			deps.wsHandler.sendTo(clientId, {
				type: "model_info",
				model: sessionModel?.modelID ?? "",
				provider: sessionModel?.providerID ?? "",
				sessionId: id,
			});
			const modelKey = sessionModel
				? `${sessionModel.providerID}/${sessionModel.modelID}`
				: "";
			let variants: string[] = [];
			if (sessionModel) {
				try {
					const providerResult = await listProvidersDeduped(deps.client);
					for (const p of providerResult.providers) {
						if (p.id !== sessionModel.providerID) continue;
						const m = (p.models ?? []).find(
							(mod) => mod.id === sessionModel.modelID,
						);
						if (m?.variants) {
							variants = Object.keys(m.variants);
							break;
						}
					}
				} catch {
					// best effort
				}
			}
			const lockedPrime = settings.lockedPrimeVariants?.[id] || undefined;
			const inMemory = deps.overrides.getSessionVariant(id);
			const stored = settings.sessionVariants?.[id];
			if (inMemory === undefined && stored !== undefined)
				deps.overrides.setVariant(id, stored);
			const variant =
				lockedPrime ??
				inMemory ??
				stored ??
				settings.defaultVariants?.[modelKey] ??
				"";
			deps.wsHandler.sendTo(clientId, {
				type: "variant_info",
				variant,
				variants,
				...(lockedPrime ? { locked: true } : {}),
				sessionId: id,
			});
			// Per-chat prime lock + project-wide subagent lock, so the indicators
			// always match the chat being opened.
			deps.wsHandler.sendTo(clientId, {
				type: "variant_lock_info",
				provider: sessionModel?.providerID ?? "",
				model: sessionModel?.modelID ?? "",
				sessionId: id,
				prime: settings.lockedPrimeVariants?.[id] || null,
				subagent: modelKey
					? settings.lockedSubagentVariants?.[modelKey] || null
					: null,
				modelDefault: modelKey
					? settings.defaultVariants?.[modelKey] || null
					: null,
			});
		})().catch((err) =>
			deps.log.warn(
				`Failed to get variant info for ${id}: ${err instanceof Error ? err.message : err}`,
			),
		),

		// Pending permissions (bridge + API)
		(async () => {
			const bridgePending = deps.permissionBridge.getPending();
			const sentPermissionIds = new Set<string>();
			const getParentMap = () => deps.sessionMgr?.getSessionParentMap?.();
			for (const perm of bridgePending) {
				if (perm.sessionId && perm.sessionId !== id) continue;
				const permSessionId = perm.sessionId || id;
				if (
					isSessionReadOnly(permSessionId, deps.overrides, getParentMap) &&
					!isReadOnlySafeTool(perm.toolName)
				) {
					deps.permissionBridge.onPermissionReplied(perm.requestId);
					deps.client
						.replyPermission({
							id: perm.requestId,
							sessionId: permSessionId,
							decision: "reject",
						})
						.catch((err) =>
							deps.log.warn(
								`Failed to auto-reject read-only permission ${perm.requestId}: ${err}`,
							),
						);
					deps.wsHandler.broadcast({
						type: "permission_resolved",
						requestId: perm.requestId,
						decision: "reject",
					});
					sentPermissionIds.add(perm.requestId);
					continue;
				}
				deps.wsHandler.sendTo(clientId, {
					type: "permission_request",
					sessionId: perm.sessionId,
					requestId: perm.requestId,
					toolName: perm.toolName,
					toolInput: perm.toolInput,
					always: perm.always ?? [],
				});
				sentPermissionIds.add(perm.requestId);
			}
			const apiPermissions = await deps.client.listPendingPermissions();
			for (const p of apiPermissions) {
				const pSessionId = (p as { sessionID?: string }).sessionID ?? "";
				if (pSessionId && pSessionId !== id) continue;
				if (sentPermissionIds.has(p.id)) continue;
				const targetSessionId = pSessionId || id;
				if (
					isSessionReadOnly(targetSessionId, deps.overrides, getParentMap) &&
					!isReadOnlySafeTool(p.permission)
				) {
					deps.permissionBridge.onPermissionReplied(p.id);
					deps.client
						.replyPermission({
							id: p.id,
							sessionId: targetSessionId,
							decision: "reject",
						})
						.catch((err) =>
							deps.log.warn(
								`Failed to auto-reject read-only permission ${p.id}: ${err}`,
							),
						);
					deps.wsHandler.broadcast({
						type: "permission_resolved",
						requestId: p.id as PermissionId,
						decision: "reject",
					});
					continue;
				}
				deps.wsHandler.sendTo(clientId, {
					type: "permission_request",
					sessionId: pSessionId,
					requestId: p.id as PermissionId,
					toolName: p.permission,
					toolInput: {
						patterns: (p as { patterns?: string[] }).patterns ?? [],
						metadata:
							(p as { metadata?: Record<string, unknown> }).metadata ?? {},
					},
					always: (p as { always?: string[] }).always ?? [],
				});
			}
		})().catch((err) =>
			deps.log.warn(
				`Failed to replay pending permissions for ${id}: ${err instanceof Error ? err.message : err}`,
			),
		),

		// Pending questions
		(async () => {
			const pendingQuestions = await deps.client.listPendingQuestions();
			for (const pq of pendingQuestions) {
				const qSessionId = pq["sessionID"] as string | undefined;
				if (qSessionId) {
					deps.questionBridge?.recordQuestion(pq.id, qSessionId);
				}
				if (qSessionId && qSessionId !== id) continue;

				const rawQuestions = pq["questions"] as
					| Array<{
							question?: string;
							header?: string;
							options?: Array<{ label?: string; description?: string }>;
							multiple?: boolean;
							custom?: boolean;
					  }>
					| undefined;
				if (!Array.isArray(rawQuestions)) continue;
				const questions = mapQuestionFields(rawQuestions);
				const tool = pq["tool"] as { callID?: string } | undefined;
				const toolCallId = tool?.callID;
				deps.wsHandler.sendTo(clientId, {
					type: "ask_user",
					toolId: pq.id,
					questions,
					...(toolCallId ? { toolUseId: toolCallId } : {}),
					...(qSessionId ? { sessionId: qSessionId } : {}),
				});
			}
		})().catch((err) =>
			deps.log.warn(
				`Failed to replay pending questions for ${id}: ${err instanceof Error ? err.message : err}`,
			),
		),

		// Session list (for SubagentBackBar parentID resolution)
		deps.sessionMgr
			.sendDualSessionLists((msg) => deps.wsHandler.sendTo(clientId, msg))
			.catch((err) =>
				deps.log.warn(
					`Failed to send session list to ${clientId}: ${err instanceof Error ? err.message : err}`,
				),
			),
	]);
}

/**
 * Map HandlerDeps to the narrowed SessionSwitchDeps.
 * Centralizes the mapping so each handler doesn't duplicate it.
 *
 * NOTE: statusPoller and pollerManager are required on HandlerDeps
 * (made non-optional by the pipeline-resilience Plan D2 refactor).
 */
function toSessionSwitchDeps(deps: HandlerDeps): SessionSwitchDeps {
	return {
		messageCache: deps.messageCache,
		sessionMgr: deps.sessionMgr,
		wsHandler: deps.wsHandler,
		statusPoller: deps.statusPoller,
		pollerManager: deps.pollerManager,
		log: deps.log,
		getInputDraft: (sid: string) => getSessionInputDraft(sid, deps.inputDrafts),
		forkMeta: {
			getForkEntry: (sid: string) => deps.forkMeta.getForkEntry(sid),
		},
		overrides: deps.overrides,
		...(deps.config.configDir !== undefined && {
			configDir: deps.config.configDir,
		}),
	};
}

/**
 * View a session in the requesting tab (per-tab session selection).
 * Just associates the client with the session and sends history to that client.
 */
export async function handleViewSession(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["view_session"],
	/** @internal Skip fire-and-forget metadata — caller will await sendSessionMetadata directly. */
	skipMetadata?: boolean,
): Promise<void> {
	const { sessionId: id } = payload;
	if (!id) return;

	await switchClientToSession(toSessionSwitchDeps(deps), clientId, id);

	// Broadcast to all clients so they can clear done-unviewed indicators.
	// The viewing client already dispatches session_viewed locally from the
	// session_switched handler — the duplicate dispatch is a harmless no-op.
	deps.wsHandler.broadcast({
		type: "notification_event",
		eventType: "session_viewed",
		sessionId: id,
	} as RelayMessage);

	// @perf-guard S2 — awaiting this call adds 20-100ms to session switch latency
	// Fire-and-forget: metadata is not on the critical path for session switching.
	// sendTo is safe after disconnect (silently drops messages).
	// All errors are caught and logged inside sendSessionMetadata.
	// NOTE: This is intentionally NOT awaited — the handler returns immediately
	// after sending session_switched, unblocking the ClientMessageQueue.
	// When skipMetadata is true, the caller (e.g. handleDeleteSession) will
	// await sendSessionMetadata directly to avoid duplicate metadata sends.
	if (!skipMetadata) {
		sendSessionMetadata(deps, clientId, id).catch(() => {});
	}

	deps.log.info(`client=${clientId} Viewing: ${id}`);
}

export async function handleNewSession(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["new_session"],
): Promise<void> {
	const { title, requestId, model } = payload;
	let session: Awaited<ReturnType<typeof deps.sessionMgr.createSession>>;
	try {
		session = await deps.sessionMgr.createSession(title, {
			silent: true,
			...(model && { model }),
		});
	} catch (err) {
		if (!requestId) throw err;
		deps.wsHandler.sendTo(clientId, {
			type: "error",
			code: "SESSION_CREATE_FAILED",
			requestId,
			message: model
				? "Could not create a chat with this model. Check whether it is still available."
				: "Could not create a chat. Try again.",
		});
		return;
	}

	await switchClientToSession(toSessionSwitchDeps(deps), clientId, session.id, {
		...(requestId != null && { requestId }),
		skipHistory: true,
		skipPollerSeed: true,
	});

	if (session.modelID && session.providerID) {
		deps.wsHandler.sendTo(clientId, {
			type: "model_info",
			model: session.modelID,
			provider: session.providerID,
			sessionId: session.id,
		});
	}

	// Session list broadcast — non-blocking so session_switched reaches the
	// client immediately without waiting for the listSessions() API call.
	deps.sessionMgr
		.sendDualSessionLists((msg) => deps.wsHandler.broadcast(msg))
		.catch((err) => {
			deps.log.warn(
				`Failed to broadcast session list after new_session: ${err}`,
			);
		});

	deps.log.info(`client=${clientId} Created: ${session.id}`);
}

/**
 * Switch to a different session — alias for handleViewSession.
 *
 * In the per-tab session model, switch_session behaves the same as
 * view_session: it associates the requesting client with the session
 * and sends history to that client only.
 */
export async function handleSwitchSession(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["switch_session"],
): Promise<void> {
	return handleViewSession(deps, clientId, payload);
}

export async function handleDeleteSession(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["delete_session"],
): Promise<void> {
	const { sessionId: id } = payload;
	if (!id) return;
	if (!isValidSessionId(id)) {
		deps.wsHandler.sendTo(
			clientId,
			new RelayError("Invalid sessionId", {
				code: "INVALID_REQUEST",
			}).toMessage(),
		);
		return;
	}

	// Find ALL clients viewing this session before deletion
	const viewers = deps.wsHandler.getClientsForSession(id);

	// Reap any upstream persistent PTYs owned by this session (M9)
	if (typeof deps.client.listSessionTerminals === "function") {
		try {
			const terminals = await deps.client.listSessionTerminals(id);
			for (const term of terminals) {
				if (!term?.id) continue;
				deps.ptyManager.closeSession(term.id);
				deps.wsHandler.clearPtySubscribers?.(term.id);
				if (typeof deps.client.deletePersistentPty === "function") {
					await deps.client.deletePersistentPty(term.id).catch((err) => {
						deps.log.warn(
							`Failed to reap persistent PTY ${term.id} for deleted session ${id}: ${err}`,
						);
					});
				}
				deps.wsHandler.broadcast({ type: "pty_deleted", ptyId: term.id });
			}
		} catch (err) {
			deps.log.warn(
				`Failed to list persistent PTYs for deleted session ${id}: ${err}`,
			);
		}
	}

	clearSessionInputDraft(id, deps.inputDrafts);
	clearSavedReadOnlyRules(deps.overrides, id);
	deps.messageCache.remove(id);
	pruneSessionSettings(deps.config.configDir, id);
	await deps.sessionMgr.deleteSession(id, { silent: true });

	const sessions = await deps.sessionMgr.listSessions();

	// Switch ALL viewers to the next session (not just the requester)
	if (sessions.length > 0) {
		for (const viewerClientId of viewers) {
			await handleViewSession(
				deps,
				viewerClientId,
				{
					// biome-ignore lint/style/noNonNullAssertion: safe — guarded by sessions.length > 0
					sessionId: sessions[0]!.id,
				},
				/* skipMetadata */ true,
			);
			// Metadata is skipped in handleViewSession above to avoid duplicate
			// sends. Await it here so delivery completes before the session list
			// broadcast that follows.
			// biome-ignore lint/style/noNonNullAssertion: safe — guarded by sessions.length > 0
			await sendSessionMetadata(deps, viewerClientId, sessions[0]!.id);
		}
	}

	await deps.sessionMgr.sendDualSessionLists((msg) =>
		deps.wsHandler.broadcast(msg),
	);
	deps.log.info(`client=${clientId} Deleted: ${id}`);
}

export async function handleRenameSession(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["rename_session"],
): Promise<void> {
	const { sessionId: id, title } = payload;
	if (id && title) {
		await deps.sessionMgr.renameSession(id, title);
		deps.log.info(`client=${clientId} Renamed: ${id} → ${title}`);
	}
}

export async function handleListSessions(
	deps: HandlerDeps,
	clientId: string,
	_payload: PayloadMap["list_sessions"],
): Promise<void> {
	await deps.sessionMgr.sendDualSessionLists((msg) =>
		deps.wsHandler.sendTo(clientId, msg),
	);
}

export async function handleSearchSessions(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["search_sessions"],
): Promise<void> {
	const { query, roots, cursor, limit } = payload;
	try {
		const page = await deps.sessionMgr.searchSessionsPage(query, {
			...(roots !== undefined && { roots }),
			...(cursor !== undefined && { cursor }),
			...(limit !== undefined && { limit }),
			clientId,
		});
		deps.wsHandler.sendTo(clientId, {
			type: "session_list",
			sessions: page.sessions,
			roots: roots ?? false,
			search: true,
			...(page.cursor.next != null && { cursor: page.cursor.next }),
			...(cursor !== undefined && { append: true }),
		});
	} catch (err) {
		// A superseded search is expected — the newer request will deliver.
		if (err instanceof SearchCancelledError) return;
		throw err;
	}
}

export async function handleLoadMoreHistory(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["load_more_history"],
): Promise<void> {
	const sid = payload.sessionId ?? resolveSession(deps, clientId) ?? "";
	const { offset } = payload;
	if (sid) {
		const page = await deps.sessionMgr.loadPreRenderedHistory(
			sid,
			offset,
			clientId,
		);
		deps.wsHandler.sendTo(clientId, {
			type: "history_page",
			sessionId: sid,
			messages: page.messages,
			hasMore: page.hasMore,
			...(page.total != null && { total: page.total }),
		});
	}
}

/**
 * Compact / summarize the session's history (v2 POST /session/{id}/compact).
 * The model replaces older context with a summary, freeing context window.
 */
export async function handleSummarizeSession(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["summarize_session"],
): Promise<void> {
	const id = payload.sessionId || resolveSession(deps, clientId) || "";
	if (!id) return;
	try {
		await deps.client.summarizeSession(id);
		deps.wsHandler.broadcast({
			type: "session_compacted",
			sessionId: id,
		});
		deps.log.info(`client=${clientId} Compacted: ${id}`);
	} catch (err) {
		deps.log.warn(`Compact failed for ${id}: ${err}`);
		deps.wsHandler.sendTo(
			clientId,
			RelayError.fromCaught(err, "COMPACT_FAILED").toMessage(),
		);
	}
}

/**
 * Move a session to another directory (v2 POST /session/{id}/move).
 * Subsequent turns run against the new location.
 */
export async function handleMoveSession(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["move_session"],
): Promise<void> {
	const { sessionId: id, directory } = payload;
	if (!id) return;
	if (!isValidSessionId(id)) {
		deps.wsHandler.sendTo(
			clientId,
			new RelayError("Invalid sessionId", {
				code: "INVALID_REQUEST",
			}).toMessage(),
		);
		return;
	}
	if (!directory || typeof directory !== "string") {
		deps.wsHandler.sendTo(
			clientId,
			new RelayError("move_session requires a non-empty 'directory' field", {
				code: "INVALID_REQUEST",
			}).toMessage(),
		);
		return;
	}
	const registeredDirs = [
		deps.config.projectDir,
		...(deps.config.getProjects?.().map((p) => p.directory) ?? []),
	].filter(Boolean);
	const validation = validateWorkspaceDirectory(directory, {
		registeredDirs,
		mustExist: false,
	});
	if (!validation.ok) {
		deps.wsHandler.sendTo(
			clientId,
			new RelayError(validation.reason, {
				code: "FORBIDDEN_PATH",
			}).toMessage(),
		);
		return;
	}
	const targetDirectory = validation.resolvedPath;
	try {
		await deps.client.moveSession(id, targetDirectory);
		deps.overrides.clearSession(id);
		deps.sessionMgr.clearPaginationCursor(id);
		deps.wsHandler.broadcast({
			type: "session_moved",
			sessionId: id,
			directory: targetDirectory,
		});
		// Refresh the session list so the moved session's location is current.
		await deps.sessionMgr.sendDualSessionLists((msg) =>
			deps.wsHandler.broadcast(msg),
		);
		deps.log.info(`client=${clientId} Moved: ${id} → ${targetDirectory}`);
	} catch (err) {
		deps.log.warn(`Move failed for ${id}: ${err}`);
		deps.wsHandler.sendTo(
			clientId,
			RelayError.fromCaught(err, "MOVE_FAILED").toMessage(),
		);
	}
}

/** Fork a session at a specific message point (ticket 5.3). */
export async function handleForkSession(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["fork_session"],
): Promise<void> {
	const sessionId = payload.sessionId || resolveSession(deps, clientId) || "";
	if (!sessionId) return;

	const { messageId } = payload;

	const parentWasReadOnly = isSessionReadOnly(sessionId, deps.overrides, () =>
		deps.sessionMgr?.getSessionParentMap?.(),
	);

	const forked = await deps.client.forkSession(sessionId, {
		...(messageId != null && { messageID: messageId }),
	});

	deps.overrides.clearSession(sessionId);
	if (parentWasReadOnly) {
		deps.overrides.setReadOnly?.(sessionId, true);
		deps.overrides.setReadOnly?.(forked.id, true);
		saveRelaySettings(
			{ sessionReadOnly: { [forked.id]: true } },
			deps.config.configDir,
		);
		await syncReadOnlySessionPermissions(deps, forked.id, true);
	}
	// Clear stale pagination cursor — fork creates a new session with
	// potentially different message IDs.
	deps.sessionMgr.clearPaginationCursor(sessionId);

	// Determine fork-point metadata.
	// forkPointTimestamp is the primary split anchor (reliable across ID changes).
	// forkMessageId is kept for backward compat / debugging.
	let forkMessageId: string | undefined = messageId;
	let forkPointTimestamp: number | undefined;

	if (messageId) {
		// Specific-message fork: look up the fork-point message's timestamp from the parent.
		// getMessage fetches exactly one message by ID (no pagination needed).
		try {
			const forkMsg = await deps.client.getMessage(sessionId, messageId);
			if (forkMsg?.time?.created) {
				forkPointTimestamp = forkMsg.time.created;
			}
		} catch {
			deps.log.warn(
				`Could not look up fork-point message ${messageId} in ${sessionId}`,
			);
		}
	} else {
		// Whole-session fork: use the forked session's creation time as the boundary.
		// All inherited messages have time.created < this value.
		forkPointTimestamp = forked.time?.created ?? forked.time?.updated;

		// Also capture the last message ID for backward compat.
		try {
			const msgs = await deps.client.getMessagesPage(forked.id, { limit: 1 });
			if (msgs.length > 0) {
				// biome-ignore lint/style/noNonNullAssertion: safe — guarded by length check
				forkMessageId = msgs[msgs.length - 1]!.id;
			}
		} catch {
			deps.log.warn(`Could not determine fork-point for ${forked.id}`);
		}
	}

	// Persist fork-point metadata
	if (forkMessageId || forkPointTimestamp) {
		deps.forkMeta.setForkEntry(forked.id, {
			forkMessageId: forkMessageId ?? "",
			parentID: sessionId,
			...(forkPointTimestamp != null && { forkPointTimestamp }),
		});
	}

	// Find the parent title for the notification
	const sessions = await deps.sessionMgr.listSessions();
	const parent = sessions.find((s) => s.id === sessionId);

	// Broadcast the fork notification
	deps.wsHandler.broadcast({
		type: "session_forked",
		session: {
			id: forked.id,
			title: forked.title ?? "Forked Session",
			updatedAt: forked.time?.updated ?? forked.time?.created ?? 0,
			parentID: sessionId,
			...(forkMessageId && { forkMessageId }),
			...(forkPointTimestamp != null && { forkPointTimestamp }),
		},
		parentId: sessionId,
		parentTitle: parent?.title ?? "Unknown",
	});

	// Switch the requesting client to the forked session with full history.
	// handleViewSession loads messages from the cache or OpenCode API and
	// sends session_switched WITH events/history so the client can render
	// inherited messages and the fork divider immediately.
	await handleViewSession(deps, clientId, { sessionId: forked.id });

	// Broadcast updated session list (now includes the fork)
	await deps.sessionMgr.sendDualSessionLists((msg) =>
		deps.wsHandler.broadcast(msg),
	);

	deps.log.info(
		`client=${clientId} Forked: ${sessionId} → ${forked.id}${messageId ? ` at ${messageId}` : ""}`,
	);
}
