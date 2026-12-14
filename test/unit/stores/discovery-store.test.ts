// ─── Discovery Store Tests ───────────────────────────────────────────────────
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clearDiscoveryState,
	discoveryState,
	extractSlashQuery,
	filterCommands,
	formatAgentLabel,
	formatModelName,
	handleAgentList,
	handleCommandList,
	handleDefaultModelInfo,
	handleModelInfo,
	handleModelList,
	handleSkillList,
	refreshMullvadStatus,
	refreshSandboxPosture,
	resolveCodeWebEgressMode,
	setActiveAgent,
	setActiveModel,
} from "../../../src/lib/frontend/stores/discovery.svelte.js";
import { sessionState } from "../../../src/lib/frontend/stores/session.svelte.js";
import type {
	AgentInfo,
	CommandInfo,
	ModelInfo,
	ProviderInfo,
	RelayMessage,
} from "../../../src/lib/frontend/types.js";

// ─── Helper: cast incomplete test data to the expected type ─────────────────
// Tests deliberately pass incomplete objects to verify defensive handling.
function msg<T extends RelayMessage["type"]>(data: {
	type: T;
	[k: string]: unknown;
}): Extract<RelayMessage, { type: T }> {
	return data as Extract<RelayMessage, { type: T }>;
}

// ─── Reset state before each test ───────────────────────────────────────────

beforeEach(() => {
	sessionState.currentId = null;
	clearDiscoveryState();
	discoveryState.agents = [];
	discoveryState.activeAgentId = null;
	discoveryState.providers = [];
	discoveryState.currentModelId = "";
	discoveryState.currentProviderId = "";
	discoveryState.commands = [];
	discoveryState.commandsFetched = false;
	discoveryState.skills = [];
	discoveryState.skillsFetched = false;
	discoveryState.defaultModelId = "";
	discoveryState.defaultProviderId = "";
});

// ─── Skills ─────────────────────────────────────────────────────────────────

describe("handleSkillList", () => {
	it("stores skills and marks them fetched", () => {
		handleSkillList(
			msg({
				type: "skill_list",
				skills: [{ id: "opencode", name: "OpenCode", description: "docs" }],
			}),
		);
		expect(discoveryState.skills).toHaveLength(1);
		expect(discoveryState.skills[0]?.id).toBe("opencode");
		expect(discoveryState.skillsFetched).toBe(true);
	});

	it("ignores non-array payloads", () => {
		handleSkillList(msg({ type: "skill_list", skills: "nope" }));
		expect(discoveryState.skills).toHaveLength(0);
	});
});

// ─── Pure helper: formatAgentLabel ──────────────────────────────────────────

describe("formatAgentLabel", () => {
	it("returns name when available", () => {
		const agent: AgentInfo = { id: "a1", name: "My Agent" };
		expect(formatAgentLabel(agent)).toBe("My Agent");
	});

	it("falls back to id when name is empty", () => {
		const agent: AgentInfo = { id: "a1", name: "" };
		expect(formatAgentLabel(agent)).toBe("a1");
	});
});

// ─── Pure helper: formatModelName ───────────────────────────────────────────

describe("formatModelName", () => {
	it("returns name when available", () => {
		const model: ModelInfo = {
			id: "m1",
			name: "GPT-4",
			provider: "openai",
		};
		expect(formatModelName(model)).toBe("GPT-4");
	});

	it("falls back to id when name is empty", () => {
		const model: ModelInfo = { id: "m1", name: "", provider: "openai" };
		expect(formatModelName(model)).toBe("m1");
	});
});

// ─── Pure helper: filterCommands ────────────────────────────────────────────

describe("filterCommands", () => {
	const commands: CommandInfo[] = [
		{ name: "help" },
		{ name: "history" },
		{ name: "clear" },
		{ name: "compact" },
	];

	it("returns all commands for empty query", () => {
		expect(filterCommands(commands, "")).toEqual(commands);
	});

	it("filters by case-insensitive prefix", () => {
		expect(filterCommands(commands, "h")).toHaveLength(2);
		expect(filterCommands(commands, "H")).toHaveLength(2);
	});

	it("returns empty array for no match", () => {
		expect(filterCommands(commands, "z")).toHaveLength(0);
	});

	it("matches exact name", () => {
		const result = filterCommands(commands, "clear");
		expect(result).toHaveLength(1);
		// biome-ignore lint/style/noNonNullAssertion: safe — guarded by prior assertion
		expect(result[0]!.name).toBe("clear");
	});
});

// ─── Pure helper: extractSlashQuery ─────────────────────────────────────────

describe("extractSlashQuery", () => {
	it("extracts query after slash at start of text", () => {
		expect(extractSlashQuery("/hel", 4)).toEqual({
			query: "hel",
			start: 0,
			end: 4,
		});
	});

	it("extracts query after slash preceded by space", () => {
		expect(extractSlashQuery("text /cmd", 9)).toEqual({
			query: "cmd",
			start: 5,
			end: 9,
		});
	});

	it("returns empty query for slash with nothing after", () => {
		expect(extractSlashQuery("/", 1)).toEqual({ query: "", start: 0, end: 1 });
	});

	it("returns null when no slash found", () => {
		expect(extractSlashQuery("no slash here", 13)).toBeNull();
	});

	it("returns null for slash in the middle of a word", () => {
		expect(extractSlashQuery("http://example", 14)).toBeNull();
	});
});

// ─── handleAgentList ────────────────────────────────────────────────────────

describe("handleAgentList", () => {
	it("sets agents from message", () => {
		const agents: AgentInfo[] = [
			{ id: "a1", name: "Agent 1" },
			{ id: "a2", name: "Agent 2" },
		];
		handleAgentList({ type: "agent_list", agents, activeAgentId: "a1" });
		expect(discoveryState.agents).toHaveLength(2);
		expect(discoveryState.activeAgentId).toBe("a1");
	});

	it("ignores non-array agents", () => {
		handleAgentList(msg({ type: "agent_list", agents: "bad" }));
		expect(discoveryState.agents).toHaveLength(0);
	});
});

// ─── handleModelList ────────────────────────────────────────────────────────

describe("handleModelList", () => {
	it("sets providers from message", () => {
		const providers: ProviderInfo[] = [
			{
				id: "p1",
				name: "Anthropic",
				configured: true,
				models: [{ id: "m1", name: "Claude", provider: "anthropic" }],
			},
		];
		handleModelList({ type: "model_list", providers });
		expect(discoveryState.providers).toHaveLength(1);
		// biome-ignore lint/style/noNonNullAssertion: safe — guarded by prior assertion
		expect(discoveryState.providers[0]!.models).toHaveLength(1);
	});

	it("ignores non-array providers", () => {
		handleModelList(msg({ type: "model_list", providers: null }));
		expect(discoveryState.providers).toHaveLength(0);
	});
});

// ─── handleModelInfo ────────────────────────────────────────────────────────

describe("handleModelInfo", () => {
	it("keeps each chat's model when other session or default updates arrive", () => {
		sessionState.currentId = "ses-a";
		handleModelInfo({
			type: "model_info",
			model: "cyber",
			provider: "nodecode",
			sessionId: "ses-a",
		});
		handleModelInfo({
			type: "model_info",
			model: "flash",
			provider: "opencode",
			sessionId: "ses-b",
		});
		handleModelInfo({
			type: "model_info",
			model: "default",
			provider: "opencode",
		});
		expect(discoveryState.currentModelId).toBe("cyber");
		sessionState.currentId = "ses-b";
		expect(discoveryState.currentModelId).toBe("flash");
		sessionState.currentId = "ses-a";
		expect(discoveryState.currentProviderId).toBe("nodecode");
	});

	it("sets current model and provider IDs (server sends 'model' and 'provider')", () => {
		handleModelInfo({
			type: "model_info",
			model: "claude-4",
			provider: "anthropic",
		});
		expect(discoveryState.currentModelId).toBe("claude-4");
		expect(discoveryState.currentProviderId).toBe("anthropic");
	});

	it("does not overwrite if fields are empty", () => {
		discoveryState.currentModelId = "existing";
		handleModelInfo({ type: "model_info", model: "", provider: "" });
		expect(discoveryState.currentModelId).toBe("existing");
	});
});

// ─── handleCommandList ──────────────────────────────────────────────────────

describe("handleCommandList", () => {
	it("sets commands and marks as fetched", () => {
		const commands: CommandInfo[] = [
			{ name: "help", description: "Show help" },
		];
		handleCommandList({ type: "command_list", commands });
		expect(discoveryState.commands).toHaveLength(1);
		expect(discoveryState.commandsFetched).toBe(true);
	});

	it("ignores non-array commands", () => {
		handleCommandList(msg({ type: "command_list", commands: 42 }));
		expect(discoveryState.commands).toHaveLength(0);
		expect(discoveryState.commandsFetched).toBe(false);
	});
});

// ─── setActiveAgent ─────────────────────────────────────────────────────────

describe("setActiveAgent", () => {
	it("sets the active agent ID", () => {
		setActiveAgent("agent-x");
		expect(discoveryState.activeAgentId).toBe("agent-x");
	});
});

// ─── setActiveModel ─────────────────────────────────────────────────────────

describe("setActiveModel", () => {
	it("sets model and provider IDs", () => {
		setActiveModel("model-y", "provider-z");
		expect(discoveryState.currentModelId).toBe("model-y");
		expect(discoveryState.currentProviderId).toBe("provider-z");
	});
});

// ─── handleDefaultModelInfo ─────────────────────────────────────────────────

describe("handleDefaultModelInfo", () => {
	it("sets default model and provider IDs", () => {
		handleDefaultModelInfo({
			type: "default_model_info",
			model: "claude-4",
			provider: "anthropic",
		});
		expect(discoveryState.defaultModelId).toBe("claude-4");
		expect(discoveryState.defaultProviderId).toBe("anthropic");
	});

	it("clears to empty string when fields are missing", () => {
		discoveryState.defaultModelId = "existing";
		discoveryState.defaultProviderId = "existing-provider";
		handleDefaultModelInfo(
			msg({
				type: "default_model_info",
				model: undefined,
				provider: undefined,
			}),
		);
		expect(discoveryState.defaultModelId).toBe("");
		expect(discoveryState.defaultProviderId).toBe("");
	});

	it("updates when called with new values", () => {
		handleDefaultModelInfo({
			type: "default_model_info",
			model: "model-a",
			provider: "provider-a",
		});
		handleDefaultModelInfo({
			type: "default_model_info",
			model: "model-b",
			provider: "provider-b",
		});
		expect(discoveryState.defaultModelId).toBe("model-b");
		expect(discoveryState.defaultProviderId).toBe("provider-b");
	});
});

// ─── Mullvad & Web Egress Posture ───────────────────────────────────────────

describe("Mullvad posture & refreshMullvadStatus", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("hydrates mullvadPosture and webEgressMode from GET /api/status", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue({
				ok: true,
				json: async () => ({
					sandbox: {
						sandboxed: true,
						sandboxMode: "bwrap",
						networkIsolated: true,
						webBridge: "mullvad-mcp",
						egressMode: "mullvad_verified",
					},
					mullvad: {
						configured: true,
						status: "verified",
						checkedAt: 123456,
						ttlMs: 15_000,
					},
				}),
			}),
		);

		await refreshSandboxPosture();
		expect(discoveryState.mullvadPosture).toEqual({
			configured: true,
			status: "verified",
			checkedAt: 123456,
			ttlMs: 15_000,
		});
		expect(discoveryState.webEgressMode).toBe("mullvad_verified");
	});

	it("calls GET /api/privacy/research/status(?fresh=1) and updates webEgressMode live", async () => {
		discoveryState.sandboxPosture = {
			sandboxed: true,
			sandboxMode: "bwrap",
			networkIsolated: true,
			webBridge: "mullvad-mcp",
			egressMode: "mullvad_verified",
		};
		const fetchSpy = vi
			.fn()
			.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					mullvad: false,
					configured: true,
					status: "blocked",
					checkedAt: 2000,
					ttlMs: 15_000,
					errorCode: "exit_unverified",
				}),
			})
			.mockResolvedValueOnce({
				ok: true,
				json: async () => ({
					mullvad: true,
					configured: true,
					status: "verified",
					checkedAt: 3000,
					ttlMs: 15_000,
				}),
			});
		vi.stubGlobal("fetch", fetchSpy);

		const first = await refreshMullvadStatus();
		expect(fetchSpy).toHaveBeenNthCalledWith(
			1,
			"/api/privacy/research/status",
			{ credentials: "same-origin" },
		);
		expect(first?.status).toBe("blocked");
		expect(discoveryState.webEgressMode).toBe("mullvad_blocked");

		const second = await refreshMullvadStatus(true);
		expect(fetchSpy).toHaveBeenNthCalledWith(
			2,
			"/api/privacy/research/status?fresh=1",
			{ credentials: "same-origin" },
		);
		expect(second?.status).toBe("verified");
		expect(discoveryState.webEgressMode).toBe("mullvad_verified");
	});

	it("fails closed when resolving Code WebEgressMode", () => {
		expect(
			resolveCodeWebEgressMode(
				{
					sandboxed: true,
					sandboxMode: "bwrap",
					networkIsolated: false,
					webBridge: "mullvad-mcp",
				},
				{ configured: true, status: "verified" },
			),
		).toBe("direct_host");
		expect(
			resolveCodeWebEgressMode(
				{
					sandboxed: true,
					sandboxMode: "bwrap",
					networkIsolated: true,
					webBridge: "none",
				},
				{ configured: true, status: "verified" },
			),
		).toBe("offline");
	});
});
