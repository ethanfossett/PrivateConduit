// ─── Agent Handlers ──────────────────────────────────────────────────────────

import type {
	Agent,
	OpenCodeClient,
	PermissionRule,
} from "../instance/opencode-client.js";
import { saveRelaySettings } from "../relay/relay-settings.js";
import type { PayloadMap } from "./payloads.js";
import { resolveSessionForLog } from "./resolve-session.js";
import type { HandlerDeps } from "./types.js";

/** Mutating OpenCode tools explicitly gated when Read-Only mode is enabled. */
export const READ_ONLY_MUTATING_TOOLS = [
	"edit",
	"write",
	"bash",
	"patch",
	"multiedit",
	"notebook_edit",
] as const;

const READ_ONLY_MUTATING_TOOL_SET: ReadonlySet<string> = new Set(
	READ_ONLY_MUTATING_TOOLS,
);

/**
 * Per-relay store of pre-Read-Only session permission rules so disabling
 * Read-Only restores the session's original ruleset cleanly.
 */
const savedReadOnlyRulesByOverrides = new WeakMap<
	object,
	Map<string, PermissionRule[]>
>();

function getSavedReadOnlyRulesMap(
	overrides: object,
): Map<string, PermissionRule[]> {
	let map = savedReadOnlyRulesByOverrides.get(overrides);
	if (!map) {
		map = new Map<string, PermissionRule[]>();
		savedReadOnlyRulesByOverrides.set(overrides, map);
	}
	return map;
}

/** Clear any saved pre-Read-Only permission rules for a deleted session. */
export function clearSavedReadOnlyRules(
	overrides: object,
	sessionId: string,
): void {
	savedReadOnlyRulesByOverrides.get(overrides)?.delete(sessionId);
}

/**
 * Push an explicit `deny` ruleset for mutating tools to OpenCode when Read-Only
 * is enabled, saving prior session rules in memory so disabling Read-Only
 * restores them cleanly. Safe no-op with warning if upstream does not support
 * session permission updates.
 */
export async function syncReadOnlySessionPermissions(
	deps: Pick<HandlerDeps, "client" | "overrides" | "log">,
	sessionId: string,
	enabled: boolean,
): Promise<void> {
	const client = deps.client as Partial<OpenCodeClient>;
	if (typeof client.updateSessionPermissions !== "function") return;
	const savedMap = getSavedReadOnlyRulesMap(deps.overrides);

	try {
		if (enabled) {
			let priorRules = savedMap.get(sessionId);
			if (priorRules === undefined) {
				if (typeof client.getSessionPermissions === "function") {
					try {
						priorRules = await client.getSessionPermissions.call(
							deps.client,
							sessionId,
						);
					} catch {
						priorRules = [];
					}
				} else {
					priorRules = [];
				}
				savedMap.set(
					sessionId,
					priorRules.map((r) => ({ ...r })),
				);
			}

			const preserved = priorRules.filter(
				(r) => !READ_ONLY_MUTATING_TOOL_SET.has(r.action.trim().toLowerCase()),
			);
			const readOnlyRules: PermissionRule[] = [
				...preserved,
				...READ_ONLY_MUTATING_TOOLS.map((tool) => ({
					action: tool,
					resource: "*",
					effect: "deny" as const,
				})),
			];
			await client.updateSessionPermissions.call(
				deps.client,
				sessionId,
				readOnlyRules,
			);
		} else {
			const priorRules = savedMap.get(sessionId);
			if (priorRules !== undefined) {
				savedMap.delete(sessionId);
				await client.updateSessionPermissions.call(
					deps.client,
					sessionId,
					priorRules,
				);
			}
		}
	} catch (err) {
		deps.log.warn(
			`session=${sessionId} Failed to sync OpenCode Read-Only permissions (enabled=${enabled}): ${err}`,
		);
	}
}

/**
 * Filter agents for the mode switcher UI.
 *
 * Matches OpenCode's own TUI behavior: show only non-subagent, non-hidden
 * agents (i.e., `mode !== "subagent" && !hidden`). This shows "build", "plan",
 * and any custom agents with mode "primary" or "all".
 *
 * Falls back to a hardcoded blocklist when mode/hidden fields are absent
 * (older OpenCode versions).
 */
const HIDDEN_AGENT_NAMES = new Set([
	"title",
	"compaction",
	"summary",
	"summarize",
	"compact",
]);

export function filterAgents(
	rawAgents: Agent[],
): Array<{ id: string; name: string; description?: string }> {
	return rawAgents
		.map((a) => ({
			id: a.name || a.id || "",
			name: a.name || a.id || "",
			...(a.description != null && { description: a.description }),
			mode: a.mode,
			hidden: a.hidden,
		}))
		.filter((a) => {
			if (!a.id) return false;
			// Use mode/hidden when available (proper filtering)
			if (a.mode !== undefined || a.hidden !== undefined) {
				return a.mode !== "subagent" && !a.hidden;
			}
			// Fallback: blocklist for older OpenCode versions
			return !HIDDEN_AGENT_NAMES.has(a.id.toLowerCase());
		})
		.map(({ id, name, description }) => ({
			id,
			name,
			...(description != null && { description }),
		}));
}

export async function handleGetAgents(
	deps: HandlerDeps,
	clientId: string,
	_payload: PayloadMap["get_agents"],
): Promise<void> {
	const rawAgents = await deps.client.listAgents();
	const agents = filterAgents(rawAgents);
	deps.wsHandler.sendTo(clientId, { type: "agent_list", agents });
}

export async function handleSwitchAgent(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["switch_agent"],
): Promise<void> {
	const { agentId, sessionId: payloadSessionId } = payload;
	if (agentId) {
		const clientSession =
			payloadSessionId ?? deps.wsHandler.getClientSession(clientId);
		if (clientSession) {
			deps.overrides.setAgent(clientSession, agentId);
			// Persist per-session so the selection survives daemon restarts and
			// only applies to this chat.
			saveRelaySettings(
				{ sessionAgents: { [clientSession]: agentId } },
				deps.config.configDir,
			);
			// Ack the requesting client directly (the registry association can
			// lag a just-completed session switch), then fan out to other tabs.
			deps.wsHandler.sendTo(clientId, { type: "agent_info", agent: agentId });
			deps.wsHandler.sendToSession(clientSession, {
				type: "agent_info",
				agent: agentId,
			});
		} else {
			deps.log.warn(
				`client=${clientId} switch_agent with no session — ignoring`,
			);
		}
		deps.log.info(
			`client=${clientId} session=${resolveSessionForLog(deps, clientId)} Switched to: ${agentId}`,
		);
	}
}

export async function handleSetReadOnly(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["set_read_only"],
): Promise<void> {
	const { enabled, sessionId: payloadSessionId } = payload;
	const sessionId =
		payloadSessionId ?? deps.wsHandler.getClientSession(clientId);
	if (!sessionId) {
		deps.log.warn(
			`client=${clientId} set_read_only with no session — ignoring`,
		);
		return;
	}

	deps.overrides.setReadOnly(sessionId, enabled);
	saveRelaySettings(
		{ sessionReadOnly: { [sessionId]: enabled } },
		deps.config.configDir,
	);
	await syncReadOnlySessionPermissions(deps, sessionId, enabled);
	const msg = {
		type: "read_only_info" as const,
		enabled,
		sessionId,
	};
	deps.wsHandler.sendTo(clientId, msg);
	deps.wsHandler.sendToSession(sessionId, msg);
	deps.log.info(
		`client=${clientId} session=${sessionId} Read-Only mode ${enabled ? "enabled" : "disabled"}`,
	);
}
