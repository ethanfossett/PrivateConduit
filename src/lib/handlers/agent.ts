// ─── Agent Handlers ──────────────────────────────────────────────────────────

import type { Agent } from "../instance/opencode-client.js";
import { saveRelaySettings } from "../relay/relay-settings.js";
import type { PayloadMap } from "./payloads.js";
import { resolveSessionForLog } from "./resolve-session.js";
import type { HandlerDeps } from "./types.js";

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
