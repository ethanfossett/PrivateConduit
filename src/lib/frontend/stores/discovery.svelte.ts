// ─── Discovery Store ─────────────────────────────────────────────────────────
// Agents, models, providers, and commands.

import type {
	AgentInfo,
	CommandInfo,
	ModelInfo,
	ProviderGroup,
	ProviderInfo,
	RelayMessage,
	SkillInfo,
} from "../types.js";
import {
	classifyProviderLocality,
	type ProviderLocality,
} from "../utils/provider-locality.js";
import { getProxyDetection } from "./instance.svelte.js";
import { sessionState } from "./session.svelte.js";
import { showToast } from "./ui.svelte.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export interface SandboxPosture {
	sandboxed: boolean;
	sandboxMode: "bwrap" | "host";
	networkIsolated: boolean;
}

// ─── State ──────────────────────────────────────────────────────────────────

const sessionModels = $state<
	Record<string, { modelId: string; providerId: string }>
>({});
const unscopedModel = $state({ modelId: "", providerId: "" });
let unscopedReadOnly = $state(false);
let sandboxPostureInFlight: Promise<SandboxPosture | null> | null = null;

function currentModelSelection() {
	return (
		(sessionState.currentId
			? sessionModels[sessionState.currentId]
			: undefined) ?? unscopedModel
	);
}

export const discoveryState = $state({
	agents: [] as AgentInfo[],
	activeAgentId: null as string | null,
	/** Custom system prompt for the current chat (empty string = none). */
	systemPrompt: "" as string,
	providers: [] as ProviderInfo[],
	get currentModelId() {
		return currentModelSelection().modelId;
	},
	set currentModelId(modelId: string) {
		setActiveModel(modelId, this.currentProviderId);
	},
	get currentProviderId() {
		return currentModelSelection().providerId;
	},
	set currentProviderId(providerId: string) {
		setActiveModel(this.currentModelId, providerId);
	},
	commands: [] as CommandInfo[],
	commandsFetched: false,
	skills: [] as SkillInfo[],
	skillsFetched: false,
	defaultModelId: "" as string,
	defaultProviderId: "" as string,
	subagentModelId: "" as string,
	subagentProviderId: "" as string,
	subagentVariant: "" as string,
	lockedPrimeVariant: null as string | null,
	lockedSubagentVariant: null as string | null,
	modelDefaultVariant: null as string | null,
	currentVariant: "" as string,
	availableVariants: [] as string[],
	/** Per-session Read-Only / Plan safety mode map. */
	sessionReadOnly: {} as Record<string, boolean>,
	/** Primary agent remembered before entering Read-Only / Plan mode (per session). */
	previousPrimaryAgents: {} as Record<string, string>,
	/** Runtime sandbox posture reported by GET /api/status. */
	sandboxPosture: null as SandboxPosture | null,
	get readOnly(): boolean {
		const sid = sessionState.currentId;
		return sid ? Boolean(this.sessionReadOnly[sid]) : unscopedReadOnly;
	},
	set readOnly(enabled: boolean) {
		const sid = sessionState.currentId;
		if (sid) {
			this.sessionReadOnly[sid] = enabled;
		} else {
			unscopedReadOnly = enabled;
		}
	},
});

// ─── Derived getters ────────────────────────────────────────────────────────
// Components should wrap in $derived() for reactive caching.

/** Get the currently active agent. */
export function getActiveAgent(): AgentInfo | undefined {
	return discoveryState.agents.find(
		(a) => a.id === discoveryState.activeAgentId,
	);
}

/** Get all models from all providers, flattened. */
export function getAllModels(): ModelInfo[] {
	return discoveryState.providers.flatMap((p) => p.models);
}

/** Get the currently active model. */
export function getActiveModel(): ModelInfo | undefined {
	const { modelId, providerId } = currentModelSelection();
	return getAllModels().find(
		(m) => m.id === modelId && (!providerId || m.provider === providerId),
	);
}

/** Get models grouped by provider for dropdown rendering. */
export function getProviderGroups(): ProviderGroup[] {
	return discoveryState.providers
		.filter((p) => p.models.length > 0)
		.map((p) => ({ provider: p, models: p.models }));
}

// ─── Pure helpers ───────────────────────────────────────────────────────────

/** Format agent label for display. */
export function formatAgentLabel(agent: AgentInfo): string {
	return agent.name || agent.id;
}

/** Build tooltip text for an agent. */
export function buildAgentTooltip(agent: AgentInfo): string {
	return agent.description || agent.name || agent.id;
}

/** Format model name for display. */
export function formatModelName(model: ModelInfo): string {
	return model.name || model.id;
}

/** Check if a provider is configured. */
export function isProviderConfigured(provider: ProviderInfo): boolean {
	return provider.configured;
}

/** Filter commands by query (case-insensitive prefix match on name). */
export function filterCommands(
	commands: CommandInfo[],
	query: string,
): CommandInfo[] {
	if (!query) return commands;
	const lower = query.toLowerCase();
	return commands.filter((c) => c.name.toLowerCase().startsWith(lower));
}

export interface SlashQuery {
	query: string;
	start: number;
	end: number;
}

/** Extract slash command query from input text at cursor position. */
export function extractSlashQuery(
	text: string,
	cursorPos: number,
): SlashQuery | null {
	// Look backwards from cursor for a '/' at the start of the line or after whitespace
	const before = text.slice(0, cursorPos);
	const match = before.match(/(?:^|[\s\n])\/(\S*)$/);
	if (!match) return null;

	const query = match[1] ?? "";
	const matchStart = before.length - match[0].length;
	const slashStart = match[0].startsWith("/") ? matchStart : matchStart + 1;

	return { query, start: slashStart, end: cursorPos };
}

// ─── Message handlers ───────────────────────────────────────────────────────

export function handleAgentList(
	msg: Extract<RelayMessage, { type: "agent_list" }>,
): void {
	const { agents, activeAgentId } = msg;
	if (Array.isArray(agents)) {
		discoveryState.agents = agents;
	}
	if (activeAgentId) {
		discoveryState.activeAgentId = activeAgentId;
	}
}

export function handleModelList(
	msg: Extract<RelayMessage, { type: "model_list" }>,
): void {
	const { providers } = msg;
	if (Array.isArray(providers)) {
		discoveryState.providers = providers;
	}
}

/** Session-scoped messages may only update the currently viewed chat. */
function forCurrentSession(msg: { sessionId?: string }): boolean {
	return (
		!msg.sessionId ||
		!sessionState.currentId ||
		msg.sessionId === sessionState.currentId
	);
}

export function handleModelInfo(
	msg: Extract<RelayMessage, { type: "model_info" }>,
): void {
	const { model, provider, sessionId } = msg;
	if (sessionId) {
		sessionModels[sessionId] = { modelId: model, providerId: provider };
	} else if (model && provider) {
		unscopedModel.modelId = model;
		unscopedModel.providerId = provider;
	}
}

export function handleCommandList(
	msg: Extract<RelayMessage, { type: "command_list" }>,
): void {
	const { commands } = msg;
	if (Array.isArray(commands)) {
		discoveryState.commands = commands;
		discoveryState.commandsFetched = true;
	}
}

export function handleSkillList(
	msg: Extract<RelayMessage, { type: "skill_list" }>,
): void {
	const { skills } = msg;
	if (Array.isArray(skills)) {
		discoveryState.skills = skills;
		discoveryState.skillsFetched = true;
	}
}

export function handleDefaultModelInfo(
	msg: Extract<RelayMessage, { type: "default_model_info" }>,
): void {
	discoveryState.defaultModelId = msg.model ?? "";
	discoveryState.defaultProviderId = msg.provider ?? "";
	if (msg.subagentModel) {
		discoveryState.subagentModelId = msg.subagentModel;
		discoveryState.subagentProviderId = msg.subagentProvider ?? "";
		discoveryState.subagentVariant = msg.subagentVariant ?? "";
	}
}

// ─── Actions ────────────────────────────────────────────────────────────────

export function setActiveAgent(agentId: string): void {
	discoveryState.activeAgentId = agentId;
}

export function setActiveModel(modelId: string, providerId: string): void {
	const sessionId = sessionState.currentId;
	if (sessionId) {
		sessionModels[sessionId] = { modelId, providerId };
	} else {
		unscopedModel.modelId = modelId;
		unscopedModel.providerId = providerId;
	}
}

/** Get the available variants for the currently active model. */
export function getActiveModelVariants(): string[] {
	return discoveryState.availableVariants;
}

// ─── Variant handler ────────────────────────────────────────────────────────

export function handleVariantInfo(
	msg: Extract<RelayMessage, { type: "variant_info" }>,
): void {
	if (!forCurrentSession(msg)) return;
	const previous = discoveryState.currentVariant;
	discoveryState.currentVariant = msg.variant ?? "";
	// Merge the server list with the active model's catalog variants so a stale or
	// partial message can never hide an option (e.g. DeepSeek's "max").
	const catalog = getActiveModel()?.variants ?? [];
	const merged = Array.from(
		new Set(
			[
				...(msg.variants ?? []),
				...catalog,
				...(msg.variant ? [msg.variant] : []),
				...(discoveryState.lockedPrimeVariant
					? [discoveryState.lockedPrimeVariant]
					: []),
				...(discoveryState.lockedSubagentVariant
					? [discoveryState.lockedSubagentVariant]
					: []),
			].filter(Boolean),
		),
	);
	discoveryState.availableVariants = merged;
	if (msg.locked && msg.variant !== undefined && msg.variant !== previous) {
		showToast("Strength is locked in settings", { variant: "warn" });
	}
}

/** Per-chat agent selection sent on session view/switch and agent changes. */
export function handleAgentInfo(
	msg: Extract<RelayMessage, { type: "agent_info" }>,
): void {
	if (!forCurrentSession(msg)) return;
	discoveryState.activeAgentId = msg.agent || null;
}

/** Per-chat Read-Only / Plan safety mode state from server. */
export function handleReadOnlyInfo(
	msg: Extract<RelayMessage, { type: "read_only_info" }>,
): void {
	if (msg.sessionId) {
		discoveryState.sessionReadOnly[msg.sessionId] = Boolean(msg.enabled);
	} else {
		unscopedReadOnly = Boolean(msg.enabled);
	}
}

/** Locate the read-only / plan agent in the discovered agent list. */
export function findPlanAgent(
	agents: AgentInfo[] = discoveryState.agents,
): AgentInfo | undefined {
	return (
		agents.find((a) => a.id.toLowerCase() === "plan") ??
		agents.find((a) => {
			const id = a.id.toLowerCase();
			const name = (a.name ?? "").toLowerCase();
			return (
				id === "readonly" ||
				id === "read-only" ||
				name === "plan" ||
				name === "read-only"
			);
		})
	);
}

/**
 * True when Read-Only safety mode is enabled for the active session OR the
 * active agent is a read-only/plan agent.
 */
export function isCurrentSessionReadOnly(): boolean {
	if (discoveryState.readOnly) return true;
	const active = (discoveryState.activeAgentId ?? "").trim().toLowerCase();
	return active === "plan" || active === "readonly" || active === "read-only";
}

/**
 * Toggle Read-Only safety mode for the current (or specified) session.
 * Sends `set_read_only` to the relay and, when a "plan" agent is available,
 * switches to it on enable (remembering the prior primary agent) and restores
 * the prior primary agent on disable.
 */
export function toggleReadOnlyMode(
	sendFn: (msg: Record<string, unknown>) => void,
	sessionId?: string,
): boolean {
	const sid = sessionId ?? sessionState.currentId ?? undefined;
	const currentlyReadOnly =
		sid && sid !== sessionState.currentId
			? Boolean(discoveryState.sessionReadOnly[sid])
			: isCurrentSessionReadOnly();
	const next = !currentlyReadOnly;

	if (sid) {
		discoveryState.sessionReadOnly[sid] = next;
	} else {
		unscopedReadOnly = next;
	}

	sendFn({
		type: "set_read_only",
		enabled: next,
		...(sid ? { sessionId: sid } : {}),
	});

	const planAgent = findPlanAgent(discoveryState.agents);
	if (planAgent) {
		const key = sid ?? "_default";
		const planLower = planAgent.id.toLowerCase();
		if (next) {
			const currentAgent = discoveryState.activeAgentId;
			const currentLower = (currentAgent ?? "").toLowerCase();
			if (
				currentAgent &&
				currentLower !== planLower &&
				currentLower !== "readonly" &&
				currentLower !== "read-only"
			) {
				discoveryState.previousPrimaryAgents[key] = currentAgent;
			}
			if (currentAgent !== planAgent.id) {
				discoveryState.activeAgentId = planAgent.id;
				sendFn({
					type: "switch_agent",
					agentId: planAgent.id,
					...(sid ? { sessionId: sid } : {}),
				});
			}
		} else {
			const prevAgent = discoveryState.previousPrimaryAgents[key];
			if (prevAgent) {
				delete discoveryState.previousPrimaryAgents[key];
				discoveryState.activeAgentId = prevAgent;
				sendFn({
					type: "switch_agent",
					agentId: prevAgent,
					...(sid ? { sessionId: sid } : {}),
				});
			} else {
				const activeLower = (discoveryState.activeAgentId ?? "").toLowerCase();
				if (
					activeLower === planLower ||
					activeLower === "readonly" ||
					activeLower === "read-only"
				) {
					const fallback =
						discoveryState.agents.find((a) => a.id.toLowerCase() === "build") ??
						discoveryState.agents.find((a) => {
							const id = a.id.toLowerCase();
							return (
								id !== planLower && id !== "readonly" && id !== "read-only"
							);
						});
					if (fallback) {
						discoveryState.activeAgentId = fallback.id;
						sendFn({
							type: "switch_agent",
							agentId: fallback.id,
							...(sid ? { sessionId: sid } : {}),
						});
					}
				}
			}
		}
	}

	return next;
}

/** Classify locality of the currently active provider and model. */
export function getCurrentProviderLocality(): ProviderLocality {
	const { modelId, providerId } = currentModelSelection();
	const provider = discoveryState.providers.find((p) => p.id === providerId);
	const proxy = getProxyDetection();
	return classifyProviderLocality({
		...(providerId ? { providerId } : {}),
		...(provider?.name ? { providerName: provider.name } : {}),
		...(provider?.location ? { location: provider.location } : {}),
		...(provider?.endpointPort !== undefined
			? { endpointPort: provider.endpointPort }
			: {}),
		...(modelId ? { modelId } : {}),
		detectedProxyPort: proxy?.found ? proxy.port : null,
	});
}

/**
 * Fetch runtime sandbox posture from `GET /api/status` and update
 * `discoveryState.sandboxPosture`. Guarded against duplicate concurrent calls.
 */
export async function refreshSandboxPosture(): Promise<SandboxPosture | null> {
	if (sandboxPostureInFlight) return sandboxPostureInFlight;
	sandboxPostureInFlight = (async () => {
		try {
			const res = await fetch("/api/status", {
				credentials: "same-origin",
			});
			if (!res.ok) return discoveryState.sandboxPosture;
			const data = (await res.json()) as {
				sandbox?: SandboxPosture | null;
			};
			discoveryState.sandboxPosture = data.sandbox ?? null;
			return discoveryState.sandboxPosture;
		} catch {
			return discoveryState.sandboxPosture;
		} finally {
			sandboxPostureInFlight = null;
		}
	})();
	return sandboxPostureInFlight;
}

/** Per-chat custom system prompt, sent on session view/switch and on change. */
export function handleSystemPromptInfo(
	msg: Extract<RelayMessage, { type: "system_prompt_info" }>,
): void {
	if (!forCurrentSession(msg)) return;
	discoveryState.systemPrompt = msg.text ?? "";
}

/** Variant lock state for a model (prime and subagent scopes). */
export function handleVariantLockInfo(
	msg: Extract<RelayMessage, { type: "variant_lock_info" }>,
): void {
	// Prime locks are per chat; subagent locks are project-wide (all chats).
	if (
		!msg.sessionId ||
		!sessionState.currentId ||
		msg.sessionId === sessionState.currentId
	) {
		discoveryState.lockedPrimeVariant = msg.prime || null;
	}
	discoveryState.lockedSubagentVariant = msg.subagent || null;
	discoveryState.modelDefaultVariant = msg.modelDefault || null;
}

/** Clear all discovery state (for project switch). */
export function clearDiscoveryState(): void {
	discoveryState.agents = [];
	discoveryState.activeAgentId = null;
	discoveryState.systemPrompt = "";
	discoveryState.providers = [];
	for (const sessionId of Object.keys(sessionModels))
		delete sessionModels[sessionId];
	unscopedModel.modelId = "";
	unscopedModel.providerId = "";
	discoveryState.commands = [];
	discoveryState.commandsFetched = false;
	discoveryState.skills = [];
	discoveryState.skillsFetched = false;
	discoveryState.defaultModelId = "";
	discoveryState.defaultProviderId = "";
	discoveryState.subagentModelId = "";
	discoveryState.subagentProviderId = "";
	discoveryState.subagentVariant = "";
	discoveryState.lockedPrimeVariant = null;
	discoveryState.lockedSubagentVariant = null;
	discoveryState.modelDefaultVariant = null;
	discoveryState.currentVariant = "";
	discoveryState.availableVariants = [];
	for (const sessionId of Object.keys(discoveryState.sessionReadOnly))
		delete discoveryState.sessionReadOnly[sessionId];
	for (const sessionId of Object.keys(discoveryState.previousPrimaryAgents))
		delete discoveryState.previousPrimaryAgents[sessionId];
	unscopedReadOnly = false;
	discoveryState.sandboxPosture = null;
}
