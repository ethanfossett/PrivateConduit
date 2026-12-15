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
import { sessionState } from "./session.svelte.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export type WebEgressMode =
	| "mullvad_verified"
	| "offline"
	| "mullvad_blocked"
	| "direct_host";

export type WebBridgeKind = "mullvad-mcp" | "none";

export type MullvadHealthStatus = "verified" | "blocked" | "unconfigured";

export type MullvadProvider = "searxng" | "brave" | "unknown";

export type MullvadDiagnosticCode =
	| "verified"
	| "unconfigured"
	| "relay_unreachable"
	| "auth_mismatch"
	| "exit_unverified"
	| "search_backend_failed";

export interface MullvadHealthPosture {
	configured?: boolean;
	status: MullvadHealthStatus;
	checkedAt?: number;
	ttlMs?: number;
	errorCode?: string;
	error?: string;
	provider?: MullvadProvider;
	diagnosticCode?: MullvadDiagnosticCode;
	exitCountry?: string;
	exitCity?: string;
}

export interface SandboxPosture {
	sandboxed: boolean;
	sandboxMode: "bwrap" | "host";
	networkIsolated: boolean;
	source?: "process" | "env" | "unknown";
	webBridge?: WebBridgeKind;
	egressMode?: WebEgressMode;
	mullvad?: MullvadHealthPosture;
}

// ─── State ──────────────────────────────────────────────────────────────────

const sessionModels = $state<
	Record<string, { modelId: string; providerId: string }>
>({});
const unscopedModel = $state({ modelId: "", providerId: "" });
let unscopedReadOnly = $state(false);
let sandboxPostureInFlight: Promise<SandboxPosture | null> | null = null;
let mullvadStatusInFlight: Promise<MullvadHealthPosture | null> | null = null;

/**
 * Derive fail-closed Code `WebEgressMode` from server-reported `SandboxPosture`
 * and the freshest `MullvadHealthPosture`.
 */
export function resolveCodeWebEgressMode(
	sandbox: SandboxPosture | null | undefined,
	mullvad: MullvadHealthPosture | null | undefined,
): WebEgressMode | null {
	if (!sandbox) return null;
	if (!sandbox.sandboxed || !sandbox.networkIsolated) {
		return "direct_host";
	}
	if (sandbox.webBridge === "mullvad-mcp") {
		return mullvad?.status === "verified"
			? "mullvad_verified"
			: "mullvad_blocked";
	}
	if (sandbox.webBridge === "none") {
		return "offline";
	}
	if (sandbox.egressMode) {
		if (
			sandbox.egressMode === "mullvad_verified" &&
			mullvad &&
			mullvad.status !== "verified"
		) {
			return "mullvad_blocked";
		}
		if (
			sandbox.egressMode === "mullvad_blocked" &&
			mullvad?.status === "verified"
		) {
			return "mullvad_verified";
		}
		return sandbox.egressMode;
	}
	return "offline";
}

function normalizeMullvadPosture(raw: unknown): MullvadHealthPosture | null {
	if (!raw || typeof raw !== "object") return null;
	const obj = raw as Record<string, unknown>;
	const rawStatus = obj["status"];
	const configured =
		typeof obj["configured"] === "boolean"
			? obj["configured"]
			: rawStatus === "verified" || rawStatus === "blocked";
	let status: MullvadHealthStatus;
	if (
		rawStatus === "verified" ||
		rawStatus === "blocked" ||
		rawStatus === "unconfigured"
	) {
		status = rawStatus;
	} else if (obj["mullvad"] === true) {
		status = "verified";
	} else if (configured) {
		status = "blocked";
	} else {
		status = "unconfigured";
	}
	const posture: MullvadHealthPosture = {
		configured,
		status,
	};
	if (
		typeof obj["checkedAt"] === "number" &&
		Number.isFinite(obj["checkedAt"])
	) {
		posture.checkedAt = obj["checkedAt"];
	}
	if (typeof obj["ttlMs"] === "number" && Number.isFinite(obj["ttlMs"])) {
		posture.ttlMs = obj["ttlMs"];
	}
	if (typeof obj["errorCode"] === "string") {
		posture.errorCode = obj["errorCode"];
	}
	if (typeof obj["error"] === "string") {
		posture.error = obj["error"];
	}
	if (
		obj["provider"] === "searxng" ||
		obj["provider"] === "brave" ||
		obj["provider"] === "unknown"
	) {
		posture.provider = obj["provider"];
	}
	if (
		obj["diagnosticCode"] === "verified" ||
		obj["diagnosticCode"] === "unconfigured" ||
		obj["diagnosticCode"] === "relay_unreachable" ||
		obj["diagnosticCode"] === "auth_mismatch" ||
		obj["diagnosticCode"] === "exit_unverified" ||
		obj["diagnosticCode"] === "search_backend_failed"
	) {
		posture.diagnosticCode = obj["diagnosticCode"];
	}
	if (typeof obj["exitCountry"] === "string") {
		posture.exitCountry = obj["exitCountry"];
	}
	if (typeof obj["exitCity"] === "string") {
		posture.exitCity = obj["exitCity"];
	}
	return posture;
}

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
	currentVariant: "" as string,
	availableVariants: [] as string[],
	/** Per-session Read-Only / Plan safety mode map. */
	sessionReadOnly: {} as Record<string, boolean>,
	/** Primary agent remembered before entering Read-Only / Plan mode (per session). */
	previousPrimaryAgents: {} as Record<string, string>,
	/** Runtime sandbox posture reported by GET /api/status. */
	sandboxPosture: null as SandboxPosture | null,
	/** Live Mullvad VPN health posture reported by /api/status or /api/privacy/research/status. */
	mullvadPosture: null as MullvadHealthPosture | null,
	/** Server-derived Code web egress mode hydrated from /api/status and Mullvad refreshes. */
	webEgressMode: null as WebEgressMode | null,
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
			].filter(Boolean),
		),
	);
	discoveryState.availableVariants = merged;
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
	return classifyProviderLocality({
		...(providerId ? { providerId } : {}),
		...(provider?.name ? { providerName: provider.name } : {}),
		...(provider?.location ? { location: provider.location } : {}),
		...(provider?.endpointPort !== undefined
			? { endpointPort: provider.endpointPort }
			: {}),
		...(modelId ? { modelId } : {}),
	});
}

/**
 * Fetch runtime sandbox posture and Mullvad health from `GET /api/status` and
 * update `discoveryState.{sandboxPosture, mullvadPosture, webEgressMode}`.
 * Guarded against duplicate concurrent calls.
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
				mullvad?: unknown;
			};
			discoveryState.sandboxPosture = data.sandbox ?? null;
			const parsedMullvad = normalizeMullvadPosture(
				data.mullvad ?? data.sandbox?.mullvad ?? null,
			);
			if (parsedMullvad !== null || "mullvad" in data) {
				discoveryState.mullvadPosture = parsedMullvad;
			}
			discoveryState.webEgressMode = resolveCodeWebEgressMode(
				discoveryState.sandboxPosture,
				discoveryState.mullvadPosture,
			);
			return discoveryState.sandboxPosture;
		} catch {
			return discoveryState.sandboxPosture;
		} finally {
			sandboxPostureInFlight = null;
		}
	})();
	return sandboxPostureInFlight;
}

/**
 * Probe live Mullvad VPN tunnel posture from `GET /api/privacy/research/status`
 * (passing `?fresh=1` when `force` is true to bypass the 15s TTL cache) and
 * update `discoveryState.mullvadPosture` and `discoveryState.webEgressMode`.
 */
export async function refreshMullvadStatus(
	force = false,
): Promise<MullvadHealthPosture | null> {
	if (!force && mullvadStatusInFlight) return mullvadStatusInFlight;
	const url = `/api/privacy/research/status${force ? "?fresh=1" : ""}`;
	let request: Promise<MullvadHealthPosture | null> | null = null;
	request = (async () => {
		try {
			const res = await fetch(url, {
				credentials: "same-origin",
			});
			if (!res.ok) return discoveryState.mullvadPosture;
			const data: unknown = await res.json();
			const posture = normalizeMullvadPosture(data);
			if (posture) {
				discoveryState.mullvadPosture = posture;
				const nextEgress = resolveCodeWebEgressMode(
					discoveryState.sandboxPosture,
					posture,
				);
				discoveryState.webEgressMode = nextEgress;
				if (discoveryState.sandboxPosture) {
					discoveryState.sandboxPosture = {
						...discoveryState.sandboxPosture,
						...(nextEgress !== null && { egressMode: nextEgress }),
						mullvad: posture,
					};
				}
			}
			return discoveryState.mullvadPosture;
		} catch {
			return discoveryState.mullvadPosture;
		} finally {
			if (mullvadStatusInFlight === request) {
				mullvadStatusInFlight = null;
			}
		}
	})();
	mullvadStatusInFlight = request;
	return request;
}

/** Per-chat custom system prompt, sent on session view/switch and on change. */
export function handleSystemPromptInfo(
	msg: Extract<RelayMessage, { type: "system_prompt_info" }>,
): void {
	if (!forCurrentSession(msg)) return;
	discoveryState.systemPrompt = msg.text ?? "";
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
	discoveryState.currentVariant = "";
	discoveryState.availableVariants = [];
	for (const sessionId of Object.keys(discoveryState.sessionReadOnly))
		delete discoveryState.sessionReadOnly[sessionId];
	for (const sessionId of Object.keys(discoveryState.previousPrimaryAgents))
		delete discoveryState.previousPrimaryAgents[sessionId];
	unscopedReadOnly = false;
	discoveryState.sandboxPosture = null;
	discoveryState.mullvadPosture = null;
	discoveryState.webEgressMode = null;
}
