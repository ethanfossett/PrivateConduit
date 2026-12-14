// ─── Client Init (Ticket 3.6) ────────────────────────────────────────────────
// Handles the initial handshake when a browser client connects via WebSocket.
// Sends session info (with cached events or REST API history), model info,
// agent list, provider/model list, and PTY replay to the new client.
//
// Extracted from relay-stack.ts's `client_connected` handler so the logic is
// independently testable and relay-stack stays slim.

import {
	mapQuestionFields,
	type QuestionBridge,
} from "../bridges/question-bridge.js";
import { formatErrorDetail, RelayError } from "../errors.js";
import { filterAgents, getSessionInputDraft } from "../handlers/index.js";
import { sanitizeInstanceForClient } from "../instance/instance-manager.js";
import type { OpenCodeClient } from "../instance/opencode-client.js";
import type { Logger } from "../logger.js";
import type { MessageCache } from "../relay/message-cache.js";
import type { PtyManager } from "../relay/pty-manager.js";
import { loadRelaySettings } from "../relay/relay-settings.js";
import {
	isReadOnlySafeTool,
	isSessionReadOnly,
} from "../relay/sse-bridge-handlers.js";
import type { SessionManager } from "../session/session-manager.js";
import { resolveSessionModel } from "../session/session-model.js";
import type {
	ModelOverride,
	SessionOverrides,
} from "../session/session-overrides.js";
import type { SessionStatusPoller } from "../session/session-status-poller.js";
import {
	type SessionSwitchDeps,
	switchClientToSession,
} from "../session/session-switch.js";
import type { PtyInfo } from "../shared-types.js";
import type { OpenCodeInstance, RelayMessage } from "../types.js";
import type { PermissionBridge } from "./permission-bridge.js";

// ─── Dependencies ────────────────────────────────────────────────────────────

export interface ClientInitDeps {
	wsHandler: {
		broadcast: (msg: RelayMessage) => void;
		sendTo: (clientId: string, msg: RelayMessage) => void;
		setClientSession: (clientId: string, sessionId: string) => void;
	};
	client: OpenCodeClient;
	sessionMgr: SessionManager;
	messageCache: MessageCache;
	overrides: SessionOverrides;
	ptyManager: PtyManager;
	permissionBridge: Pick<PermissionBridge, "getPending" | "recoverPending"> &
		Partial<Pick<PermissionBridge, "onPermissionReplied">>;
	/** Optional per-relay question ownership bridge */
	questionBridge?: QuestionBridge;
	/** Optional per-relay session input drafts */
	inputDrafts?: Map<string, string>;
	/** Optional poller for session processing state */
	statusPoller?: Pick<
		SessionStatusPoller,
		"isProcessing" | "getCurrentStatuses"
	>;
	/** Optional supplier of the current OpenCode instance list */
	getInstances?: () => ReadonlyArray<Readonly<OpenCodeInstance>>;
	/** Relay config dir used to restore per-chat agent selections */
	readonly configDir?: string;
	log: Logger;
}

// ─── Handler ─────────────────────────────────────────────────────────────────

/**
 * Handle a newly connected browser client. Sends all initial state:
 * - Active session with cached events or REST API history
 * - Session list
 * - Model info (from session or overrides)
 * - Agent list (filtered)
 * - Provider/model list (connected only)
 * - PTY list + scrollback replay
 *
 * When `requestedSessionId` is provided (via ?session= WS query param),
 * it overrides the global active session for this client's init — preventing
 * a flash of wrong content when opening a session link in a new tab.
 *
 * Errors are sent as INIT_FAILED messages without crashing the handler.
 */
export async function handleClientConnected(
	deps: ClientInitDeps,
	clientId: string,
	requestedSessionId?: string,
): Promise<void> {
	const {
		wsHandler,
		client,
		sessionMgr,
		messageCache,
		overrides,
		ptyManager,
		permissionBridge,
	} = deps;

	const sendInitError = (err: unknown, prefix: string) => {
		deps.log.warn(`${prefix}: ${formatErrorDetail(err)}`);
		wsHandler.sendTo(
			clientId,
			RelayError.fromCaught(err, "INIT_FAILED", prefix).toMessage(),
		);
	};

	// Load persisted relay settings once per connection rather than reading
	// settings.jsonc synchronously multiple times during init.
	let relaySettings: ReturnType<typeof loadRelaySettings> = {};
	let relaySettingsError: unknown;
	if (deps.configDir) {
		try {
			relaySettings = loadRelaySettings(deps.configDir);
		} catch (err) {
			relaySettingsError = err;
		}
	}

	// ── Active session + parallel independent OpenCode REST fetches ──────
	// Use the requested session (from ?session= query param) if provided,
	// otherwise compute the default (most recent or newly created).
	const activeId =
		requestedSessionId || (await sessionMgr.getDefaultSessionId());

	const statuses = deps.statusPoller?.getCurrentStatuses();

	// Launch session switch + all independent OpenCode REST fetches in parallel
	// so cold connects pay 1 RTT instead of 6+ sequential round-trips.
	const [
		switchResult,
		modelResult,
		sessionListResult,
		apiPermissionsResult,
		pendingQuestionsResult,
		agentsResult,
		providersResult,
	] = await Promise.allSettled([
		activeId
			? // pollerManager intentionally omitted — not available in ClientInitDeps.
				// skipPollerSeed: true ensures switchClientToSession never accesses it.
				// The `satisfies` check guarantees a compile error if SessionSwitchDeps
				// adds new required fields that this object doesn't provide.
				switchClientToSession(
					{
						messageCache,
						sessionMgr,
						wsHandler,
						...(deps.statusPoller != null && {
							statusPoller: deps.statusPoller,
						}),
						log: deps.log,
						getInputDraft: (sid: string) =>
							getSessionInputDraft(sid, deps.inputDrafts),
						forkMeta: {
							getForkEntry: (sid: string) => sessionMgr.getForkEntry(sid),
						},
					} satisfies SessionSwitchDeps,
					clientId,
					activeId,
					{ skipPollerSeed: true },
				)
			: Promise.resolve(),
		activeId
			? resolveSessionModel(
					{ client, overrides },
					activeId,
					deps.configDir,
					relaySettings,
				)
			: Promise.resolve(undefined),
		sessionMgr.sendDualSessionLists((msg) => wsHandler.sendTo(clientId, msg), {
			statuses,
		}),
		client.listPendingPermissions(),
		client.listPendingQuestions(),
		client.listAgents(),
		client.listProviders(),
	]);

	if (switchResult.status === "rejected") {
		sendInitError(switchResult.reason, "Failed to switch session");
	}

	let resolvedAgentId: string | undefined;
	let resolvedModel: ModelOverride | undefined;
	if (activeId) {
		if (modelResult.status === "fulfilled") {
			resolvedModel = modelResult.value;
		} else {
			sendInitError(modelResult.reason, "Failed to load session info");
			resolvedModel = overrides.getModel(activeId);
		}
		if (resolvedModel) {
			wsHandler.sendTo(clientId, {
				type: "model_info",
				model: resolvedModel.modelID,
				provider: resolvedModel.providerID,
				sessionId: activeId,
			});
		}

		// Per-chat agent: restore from memory or persisted settings so a page
		// reload or daemon restart keeps this chat's agent selection.
		if (relaySettingsError !== undefined) {
			sendInitError(relaySettingsError, "Failed to restore agent selection");
		} else {
			try {
				const stored = relaySettings.sessionAgents?.[activeId] ?? "";
				const inMemory = overrides.getAgent(activeId);
				resolvedAgentId = inMemory ?? stored ?? "";
				if (!inMemory && stored) overrides.setAgent(activeId, stored);
				wsHandler.sendTo(clientId, {
					type: "agent_info",
					agent: resolvedAgentId,
				});
				const storedReadOnly = relaySettings.sessionReadOnly?.[activeId];
				const inMemoryReadOnly = overrides.isReadOnly?.(activeId) ?? false;
				const readOnlyEnabled = inMemoryReadOnly || Boolean(storedReadOnly);
				if (!inMemoryReadOnly && storedReadOnly) {
					overrides.setReadOnly?.(activeId, true);
				}
				wsHandler.sendTo(clientId, {
					type: "read_only_info",
					enabled: readOnlyEnabled,
					sessionId: activeId,
				});
			} catch (err) {
				sendInitError(err, "Failed to restore agent selection");
			}
		}
	}

	// ── Session list error handling ──────────────────────────────────────
	if (sessionListResult.status === "rejected") {
		sendInitError(sessionListResult.reason, "Failed to list sessions");
	}

	// ── Pending permissions + questions (reconnect replay) ───────────────
	// First replay any permissions already tracked in-memory by the bridge.
	const getParentMap = () => sessionMgr.getSessionParentMap?.();
	const autoRejectIfReadOnly = (perm: {
		requestId: import("../shared-types.js").PermissionId;
		sessionId: string;
		toolName: string;
	}): boolean => {
		if (
			perm.sessionId &&
			isSessionReadOnly(perm.sessionId, overrides, getParentMap) &&
			!isReadOnlySafeTool(perm.toolName)
		) {
			deps.log.info(
				`client=${clientId} session=${perm.sessionId} Read-Only mode auto-rejecting replayed permission: ${perm.toolName} (${perm.requestId})`,
			);
			permissionBridge.onPermissionReplied?.(perm.requestId);
			if (typeof client.replyPermission === "function") {
				client
					.replyPermission({
						id: perm.requestId,
						sessionId: perm.sessionId,
						decision: "reject",
					})
					.catch((err) =>
						deps.log.warn(
							`Failed to auto-reject read-only permission ${perm.requestId}: ${formatErrorDetail(err)}`,
						),
					);
			}
			wsHandler.broadcast({
				type: "permission_resolved",
				requestId: perm.requestId,
				decision: "reject",
			});
			return true;
		}
		return false;
	};

	const bridgePending = permissionBridge.getPending();
	const sentPermissionIds = new Set<string>();
	for (const perm of bridgePending) {
		sentPermissionIds.add(perm.requestId);
		if (autoRejectIfReadOnly(perm)) continue;
		wsHandler.sendTo(clientId, {
			type: "permission_request",
			sessionId: perm.sessionId,
			requestId: perm.requestId,
			toolName: perm.toolName,
			toolInput: perm.toolInput,
			always: perm.always ?? [],
		});
	}
	// Then process API-fetched permissions to recover any the bridge missed
	// (e.g. relay restart, SSE event lost). Dedup against already-sent IDs.
	if (apiPermissionsResult.status === "fulfilled") {
		const apiPermissions = apiPermissionsResult.value;
		const newPerms = apiPermissions.filter((p) => !sentPermissionIds.has(p.id));
		if (newPerms.length > 0) {
			const recovered = permissionBridge.recoverPending(
				newPerms.map((p) => {
					const raw = p as {
						id: string;
						permission: string;
						sessionID?: string;
						patterns?: string[];
						metadata?: Record<string, unknown>;
						always?: string[];
					};
					return {
						id: raw.id,
						permission: raw.permission,
						...(raw.sessionID != null && { sessionId: raw.sessionID }),
						...(raw.patterns != null && { patterns: raw.patterns }),
						...(raw.metadata != null && { metadata: raw.metadata }),
						...(raw.always != null && { always: raw.always }),
					};
				}),
			);
			for (const perm of recovered) {
				if (autoRejectIfReadOnly(perm)) continue;
				wsHandler.sendTo(clientId, {
					type: "permission_request",
					sessionId: perm.sessionId,
					requestId: perm.requestId,
					toolName: perm.toolName,
					toolInput: perm.toolInput,
					always: perm.always ?? [],
				});
			}
		}
	} else {
		deps.log.warn(
			`Failed to fetch pending permissions from API: ${formatErrorDetail(apiPermissionsResult.reason)}`,
		);
	}

	// Replay pending questions for the client's active session only
	if (pendingQuestionsResult.status === "fulfilled") {
		const pendingQuestions = pendingQuestionsResult.value;
		deps.log.debug(
			`client=${clientId} listPendingQuestions returned ${pendingQuestions.length} question(s)${pendingQuestions.length > 0 ? `: ${JSON.stringify(pendingQuestions.map((q) => ({ id: q.id, hasQuestions: !!q["questions"], hasTool: !!q["tool"] })))}` : ""}`,
		);
		for (const pq of pendingQuestions) {
			const qSessionId = pq["sessionID"] as string | undefined;
			if (qSessionId) {
				deps.questionBridge?.recordQuestion(pq.id, qSessionId);
			}
			// Filter: only send questions belonging to the client's active session
			if (qSessionId && activeId && qSessionId !== activeId) continue;

			const rawQuestions = pq["questions"] as
				| Array<{
						question?: string;
						header?: string;
						options?: Array<{ label?: string; description?: string }>;
						multiple?: boolean;
						custom?: boolean;
				  }>
				| undefined;
			if (!Array.isArray(rawQuestions)) {
				deps.log.debug(
					`client=${clientId} skipping question ${pq.id}: questions field is not an array (${typeof pq["questions"]})`,
				);
				continue;
			}
			const questions = mapQuestionFields(rawQuestions);
			const tool = pq["tool"] as { callID?: string } | undefined;
			const toolCallId = tool?.callID;
			deps.log.debug(
				`client=${clientId} sending ask_user: toolId=${pq.id} toolUseId=${toolCallId ?? "none"} questionCount=${questions.length}`,
			);
			wsHandler.sendTo(clientId, {
				type: "ask_user",
				toolId: pq.id,
				questions,
				...(toolCallId ? { toolUseId: toolCallId } : {}),
				...(qSessionId ? { sessionId: qSessionId } : {}),
			});
		}
	} else {
		deps.log.warn(
			`Failed to replay pending questions: ${formatErrorDetail(pendingQuestionsResult.reason)}`,
		);
	}

	// ── Agent list (filter out internal agents) ──────────────────────────
	if (agentsResult.status === "fulfilled") {
		const agents = filterAgents(agentsResult.value);
		wsHandler.sendTo(clientId, {
			type: "agent_list",
			agents,
			...(resolvedAgentId ? { activeAgentId: resolvedAgentId } : {}),
		});
	} else {
		sendInitError(agentsResult.reason, "Failed to list agents");
	}

	// ── Provider/model list + auto-select default ────────────────────────
	if (providersResult.status === "fulfilled") {
		const providerResult = providersResult.value;
		const connectedSet = new Set(providerResult.connected);
		const providers = providerResult.providers
			.map((p) => ({
				id: p.id || p.name || "",
				name: p.name || p.id || "",
				configured: connectedSet.has(p.id) || connectedSet.has(p.name),
				...(p.location && { location: p.location }),
				...(p.endpointPort && { endpointPort: p.endpointPort }),
				models: (p.models ?? []).map((m) => ({
					id: m.id,
					name: m.name || m.id,
					provider: p.id || p.name || "",
					...(m.limit && { limit: m.limit }),
					...(m.variants &&
						Object.keys(m.variants).length > 0 && {
							variants: Object.keys(m.variants),
						}),
				})),
			}))
			.filter((p) => p.configured);
		wsHandler.sendTo(clientId, { type: "model_list", providers });

		// Send variant info — current thinking level and available variants
		// for the active model (per-session when available, global fallback)
		const initSettings = relaySettings;
		const initModel = resolvedModel ?? overrides.defaultModel;
		const initModelKey = initModel
			? `${initModel.providerID}/${initModel.modelID}`
			: "";
		const initLocked = activeId
			? initSettings.lockedPrimeVariants?.[activeId]
			: undefined;
		const storedVariant = activeId
			? initSettings.sessionVariants?.[activeId]
			: undefined;
		const inMemoryVariant = activeId
			? overrides.getSessionVariant(activeId)
			: undefined;
		if (
			activeId &&
			inMemoryVariant === undefined &&
			storedVariant !== undefined
		) {
			overrides.setVariant(activeId, storedVariant);
		}
		const currentVariant =
			initLocked ??
			inMemoryVariant ??
			storedVariant ??
			(activeId
				? initModelKey
					? initSettings.defaultVariants?.[initModelKey]
					: undefined
				: overrides.defaultVariant) ??
			"";
		const availableVariants =
			providers
				.find((p) => p.id === initModel?.providerID)
				?.models.find((model) => model.id === initModel?.modelID)?.variants ??
			[];
		wsHandler.sendTo(clientId, {
			type: "variant_info",
			variant: currentVariant,
			variants: availableVariants,
			...(activeId ? { sessionId: activeId } : {}),
			...(initLocked ? { locked: true } : {}),
		});

		if (activeId) {
			wsHandler.sendTo(clientId, {
				type: "variant_lock_info",
				provider: initModel?.providerID ?? "",
				model: initModel?.modelID ?? "",
				sessionId: activeId,
				prime: initSettings.lockedPrimeVariants?.[activeId] || null,
				subagent: initModelKey
					? initSettings.lockedSubagentVariants?.[initModelKey] || null
					: null,
				modelDefault: initModelKey
					? initSettings.defaultVariants?.[initModelKey] || null
					: null,
			});
		}

		// Send default model info to new client
		if (overrides.defaultModel) {
			wsHandler.sendTo(clientId, {
				type: "default_model_info",
				model: overrides.defaultModel.modelID,
				provider: overrides.defaultModel.providerID,
			});
		}

		// Auto-select default model if none set.
		// Priority: defaultModel (seeded from config or user-set) > provider-level default.
		if (!overrides.defaultModel) {
			// Fallback: first connected provider's default model
			for (const providerId of providerResult.connected) {
				const defaultModelId = providerResult.defaults[providerId];
				if (defaultModelId) {
					overrides.setDefaultModel({
						providerID: providerId,
						modelID: defaultModelId,
					});
					wsHandler.broadcast({
						type: "model_info",
						model: defaultModelId,
						provider: providerId,
					});
					deps.log.info(
						`Auto-selected default: ${defaultModelId} (${providerId})`,
					);
					break;
				}
			}
		} else if (
			!resolvedModel &&
			connectedSet.has(overrides.defaultModel.providerID)
		) {
			// Broadcast existing default to new client
			wsHandler.sendTo(clientId, {
				type: "model_info",
				model: overrides.defaultModel.modelID,
				provider: overrides.defaultModel.providerID,
			});
			deps.log.info(
				`Default: ${overrides.defaultModel.modelID} (${overrides.defaultModel.providerID})`,
			);
		}
	} else {
		sendInitError(providersResult.reason, "Failed to list providers");
	}

	// ── PTY list + scrollback replay ─────────────────────────────────────
	if (ptyManager.sessionCount > 0) {
		const ptys = ptyManager.listSessions();
		wsHandler.sendTo(clientId, {
			type: "pty_list",
			// PtyManager.listSessions() returns minimal {id, status} objects;
			// the frontend only uses those fields from the pty_list message.
			ptys: ptys as unknown as PtyInfo[],
		});
		// Replay scrollback for each PTY to this specific client
		for (const { id: ptyId } of ptys) {
			const scrollback = ptyManager.getScrollback(ptyId);
			if (scrollback) {
				wsHandler.sendTo(clientId, {
					type: "pty_output",
					ptyId,
					data: scrollback,
				});
			}
			const session = ptyManager.getSession(ptyId);
			if (session?.exited) {
				wsHandler.sendTo(clientId, {
					type: "pty_exited",
					ptyId,
					exitCode: session.exitCode ?? 0,
				});
			}
		}
	}

	// ── Instance list ─────────────────────────────────────────────────────
	if (deps.getInstances) {
		const instances = deps.getInstances().map(sanitizeInstanceForClient);
		wsHandler.sendTo(clientId, { type: "instance_list", instances });
	}
}
