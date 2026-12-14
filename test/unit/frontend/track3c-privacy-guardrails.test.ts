import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compile as compileSvelte } from "svelte/compiler";
import { render as renderSsr } from "svelte/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type ClientInitDeps,
	handleClientConnected,
} from "../../../src/lib/bridges/client-init.js";
import { ServiceRegistry } from "../../../src/lib/daemon/service-registry.js";
import SecretReviewModal from "../../../src/lib/frontend/components/input/SecretReviewModal.svelte";
import {
	clearDiscoveryState,
	discoveryState,
	findPlanAgent,
	getCurrentProviderLocality,
	handleReadOnlyInfo,
	isCurrentSessionReadOnly,
	refreshSandboxPosture,
	toggleReadOnlyMode,
} from "../../../src/lib/frontend/stores/discovery.svelte.js";
import {
	filterFiles,
	isSensitiveAutocompletePath,
} from "../../../src/lib/frontend/stores/file-tree.svelte.js";
import { clearInstanceState } from "../../../src/lib/frontend/stores/instance.svelte.js";
import { sessionState } from "../../../src/lib/frontend/stores/session.svelte.js";
import type { SecretMatch } from "../../../src/lib/frontend/utils/secret-scanner.js";
import { handleSetReadOnly } from "../../../src/lib/handlers/agent.js";
import { handleGetModels } from "../../../src/lib/handlers/model.js";
import { handlePermissionResponse } from "../../../src/lib/handlers/permissions.js";
import { handleMessage } from "../../../src/lib/handlers/prompt.js";
import type { HandlerDeps } from "../../../src/lib/handlers/types.js";
import { validatePayload } from "../../../src/lib/handlers/validation.js";
import { OpenCodeClient } from "../../../src/lib/instance/opencode-client.js";
import {
	loadRelaySettings,
	saveRelaySettings,
} from "../../../src/lib/relay/relay-settings.js";
import {
	handleSSEEvent,
	isReadOnlySafeTool,
	type SSEWiringDeps,
} from "../../../src/lib/relay/sse-wiring.js";
import { SessionOverrides } from "../../../src/lib/session/session-overrides.js";
import {
	type SessionSwitchDeps,
	switchClientToSession,
} from "../../../src/lib/session/session-switch.js";
import type { PermissionId } from "../../../src/lib/shared-types.js";

describe("Track 3C: Sensitive @file autocomplete filtering", () => {
	it("identifies sensitive paths and allows safe templates and source files", () => {
		expect(isSensitiveAutocompletePath(".env")).toBe(true);
		expect(isSensitiveAutocompletePath("config/.env.local")).toBe(true);
		expect(isSensitiveAutocompletePath("deploy/.env.production")).toBe(true);
		expect(isSensitiveAutocompletePath("certs/server.pem")).toBe(true);
		expect(isSensitiveAutocompletePath("ssl/private.key")).toBe(true);
		expect(isSensitiveAutocompletePath("keys/app.p12")).toBe(true);
		expect(isSensitiveAutocompletePath("keys/store.keystore")).toBe(true);
		expect(isSensitiveAutocompletePath(".ssh/id_rsa")).toBe(true);
		expect(isSensitiveAutocompletePath("keys/id_ed25519.pub")).toBe(true);
		expect(isSensitiveAutocompletePath(".npmrc")).toBe(true);
		expect(isSensitiveAutocompletePath(".pypirc")).toBe(true);
		expect(isSensitiveAutocompletePath(".netrc")).toBe(true);
		expect(isSensitiveAutocompletePath(".htpasswd")).toBe(true);
		expect(isSensitiveAutocompletePath(".git/config")).toBe(true);
		expect(isSensitiveAutocompletePath("config/secrets.json")).toBe(true);
		expect(isSensitiveAutocompletePath("aws-credentials.yaml")).toBe(true);

		// Safe templates and source code files MUST NOT be blocked
		expect(isSensitiveAutocompletePath(".env.example")).toBe(false);
		expect(isSensitiveAutocompletePath(".env.sample")).toBe(false);
		expect(isSensitiveAutocompletePath(".env.template")).toBe(false);
		expect(
			isSensitiveAutocompletePath("src/lib/frontend/utils/secret-scanner.ts"),
		).toBe(false);
		expect(
			isSensitiveAutocompletePath(
				"src/lib/frontend/stores/credentials.svelte.ts",
			),
		).toBe(false);
		expect(isSensitiveAutocompletePath("src/lib/handlers/credential.ts")).toBe(
			false,
		);
	});

	it("excludes sensitive files from filterFiles by default and allows opt-in", () => {
		const entries = [
			".env",
			".env.local",
			".env.example",
			"certs/tls.pem",
			"config/secrets.json",
			"src/lib/frontend/utils/secret-scanner.ts",
			"src/index.ts",
		];

		const defaultAll = filterFiles(entries, "");
		expect(defaultAll).toEqual([
			".env.example",
			"src/lib/frontend/utils/secret-scanner.ts",
			"src/index.ts",
		]);

		const envQuery = filterFiles(entries, ".env");
		expect(envQuery).toEqual([".env.example"]);

		const secretQuery = filterFiles(entries, "secret");
		expect(secretQuery).toEqual(["src/lib/frontend/utils/secret-scanner.ts"]);

		const withSensitive = filterFiles(entries, ".env", {
			includeSensitive: true,
		});
		expect(withSensitive).toEqual([".env", ".env.example", ".env.local"]);
	});
});

describe("Track 3C: SecretReviewModal component rendering & accessibility", () => {
	const sampleMatches: SecretMatch[] = [
		{
			id: "Prompt:provider_api_key:1",
			source: "Prompt",
			category: "provider_api_key",
			label: "OpenAI API Key",
			start: 0,
			end: 40,
			valueStart: 0,
			valueEnd: 40,
			maskedPreview: "sk-pro…7890",
		},
		{
			id: ".env:env_secret:2",
			source: "config.env",
			category: "env_secret",
			label: "Env / Config Secret (DB_PASSWORD)",
			start: 0,
			end: 24,
			valueStart: 12,
			valueEnd: 24,
			maskedPreview: "DB_PASSWORD=sup…ass",
		},
	];

	it("renders nothing when open is false", () => {
		const { body } = renderSsr(SecretReviewModal, {
			props: {
				open: false,
				providerLabel: "Anthropic",
				localityLabel: "Hosted",
				matches: sampleMatches,
				onRedactAndSend: vi.fn(),
				onSendAnyway: vi.fn(),
				onCancel: vi.fn(),
			},
		});
		expect(body).not.toContain('data-testid="secret-review-modal"');
	});

	it("renders accessible dialog, match details, provider warning, and 3 mobile-friendly buttons", () => {
		const { body } = renderSsr(SecretReviewModal, {
			props: {
				open: true,
				providerLabel: "Anthropic (CCS)",
				localityLabel: "Hosted (Proxy)",
				matches: sampleMatches,
				onRedactAndSend: vi.fn(),
				onSendAnyway: vi.fn(),
				onCancel: vi.fn(),
			},
		});

		expect(body).toContain('data-testid="secret-review-modal"');
		expect(body).toContain("<dialog");
		expect(body).toContain('aria-modal="true"');
		expect(body).toContain('aria-labelledby="secret-review-modal-title"');
		expect(body).toContain("Anthropic (CCS)");
		expect(body).toContain("Hosted (Proxy)");
		expect(body).toContain("OpenAI API Key");
		expect(body).toContain("sk-pro…7890");
		expect(body).toContain("config.env");
		expect(body).toContain("DB_PASSWORD=sup…ass");
		expect(body).toContain('data-testid="secret-redact-send"');
		expect(body).toContain("Mask secrets &amp; send (Recommended)");
		expect(body).toContain('data-testid="secret-send-anyway"');
		expect(body).toContain("Send unmasked once");
		expect(body).toContain('data-testid="secret-cancel"');
		expect(body).toContain("Cancel");
		expect(body).toContain("min-h-[44px]");
	});

	it("compiles cleanly for client mode with Redact, Send-anyway, Cancel, Escape, and backdrop handlers", () => {
		const source = readFileSync(
			resolve(
				process.cwd(),
				"src/lib/frontend/components/input/SecretReviewModal.svelte",
			),
			"utf-8",
		);
		const compiled = compileSvelte(source, {
			filename: "SecretReviewModal.svelte",
			generate: "client",
		});
		expect(compiled.warnings).toHaveLength(0);
		expect(compiled.js.code).toContain("onRedactAndSend");
		expect(compiled.js.code).toContain("onSendAnyway");
		expect(compiled.js.code).toContain("onCancel");
		expect(compiled.js.code).toContain("Escape");
	});
});

describe("Track 3C: Frontend discovery store Read-Only mode & Sandbox Posture", () => {
	beforeEach(() => {
		clearDiscoveryState();
		clearInstanceState();
		sessionState.currentId = "ses_ro_1";
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("finds plan agent, toggles Read-Only mode, switches to plan, and restores prior primary agent", () => {
		discoveryState.agents = [
			{ id: "build", name: "Build" },
			{ id: "plan", name: "Plan" },
		];
		discoveryState.activeAgentId = "build";

		expect(findPlanAgent()?.id).toBe("plan");
		expect(isCurrentSessionReadOnly()).toBe(false);

		const sent: Array<Record<string, unknown>> = [];
		const sendFn = (msg: Record<string, unknown>) => sent.push(msg);

		// Enable Read-Only
		const enabled = toggleReadOnlyMode(sendFn, "ses_ro_1");
		expect(enabled).toBe(true);
		expect(discoveryState.readOnly).toBe(true);
		expect(isCurrentSessionReadOnly()).toBe(true);
		expect(discoveryState.activeAgentId).toBe("plan");
		expect(discoveryState.previousPrimaryAgents["ses_ro_1"]).toBe("build");
		expect(sent).toEqual([
			{ type: "set_read_only", enabled: true, sessionId: "ses_ro_1" },
			{ type: "switch_agent", agentId: "plan", sessionId: "ses_ro_1" },
		]);

		// Disable Read-Only -> restores "build"
		sent.length = 0;
		const disabled = toggleReadOnlyMode(sendFn, "ses_ro_1");
		expect(disabled).toBe(false);
		expect(discoveryState.readOnly).toBe(false);
		expect(isCurrentSessionReadOnly()).toBe(false);
		expect(discoveryState.activeAgentId).toBe("build");
		expect(discoveryState.previousPrimaryAgents["ses_ro_1"]).toBeUndefined();
		expect(sent).toEqual([
			{ type: "set_read_only", enabled: false, sessionId: "ses_ro_1" },
			{ type: "switch_agent", agentId: "build", sessionId: "ses_ro_1" },
		]);
	});

	it("treats plan/readonly activeAgentId as read-only and tracks per-session read_only_info", () => {
		discoveryState.activeAgentId = "plan";
		expect(isCurrentSessionReadOnly()).toBe(true);

		discoveryState.activeAgentId = "build";
		handleReadOnlyInfo({
			type: "read_only_info",
			enabled: true,
			sessionId: "ses_ro_1",
		});
		expect(isCurrentSessionReadOnly()).toBe(true);

		sessionState.currentId = "ses_ro_2";
		expect(isCurrentSessionReadOnly()).toBe(false);
	});

	it("classifies current provider locality from discoveryState", () => {
		discoveryState.providers = [
			{
				id: "ollama",
				name: "Ollama",
				configured: true,
				location: "loopback",
				endpointPort: 11434,
				models: [{ id: "qwen2.5-coder:32b", name: "Qwen", provider: "ollama" }],
			},
			{
				id: "ccs",
				name: "CCS",
				configured: true,
				location: "loopback",
				endpointPort: 8317,
				models: [{ id: "claude-sonnet-4", name: "Claude", provider: "ccs" }],
			},
		];

		discoveryState.currentProviderId = "ollama";
		discoveryState.currentModelId = "qwen2.5-coder:32b";
		expect(getCurrentProviderLocality()).toBe("local");

		discoveryState.currentProviderId = "ccs";
		discoveryState.currentModelId = "claude-sonnet-4";
		expect(getCurrentProviderLocality()).toBe("proxy-hosted");
	});

	it("fetches sandbox posture from /api/status and deduplicates concurrent requests", async () => {
		let resolveFetch: ((value: unknown) => void) | undefined;
		const fetchSpy = vi.fn(
			() =>
				new Promise((resolve) => {
					resolveFetch = resolve;
				}),
		);
		vi.stubGlobal("fetch", fetchSpy);

		const p1 = refreshSandboxPosture();
		const p2 = refreshSandboxPosture();
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(fetchSpy).toHaveBeenCalledWith("/api/status", {
			credentials: "same-origin",
		});

		resolveFetch?.({
			ok: true,
			json: async () => ({
				sandbox: {
					sandboxed: true,
					sandboxMode: "bwrap",
					networkIsolated: true,
				},
			}),
		});

		const [r1, r2] = await Promise.all([p1, p2]);
		expect(r1).toEqual({
			sandboxed: true,
			sandboxMode: "bwrap",
			networkIsolated: true,
		});
		expect(r2).toEqual(r1);
		expect(discoveryState.sandboxPosture).toEqual(r1);
	});
});

describe("Track 3C: Backend Read-Only safety mode enforcement", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "conduit-track3c-"));
	});

	afterEach(() => {
		rmSync(tmpDir, { recursive: true, force: true });
	});

	function createMockHandlerDeps(overrides: SessionOverrides): HandlerDeps {
		return {
			wsHandler: {
				broadcast: vi.fn(),
				sendTo: vi.fn(),
				setClientSession: vi.fn(),
				getClientSession: vi.fn().mockReturnValue("ses_backend_1"),
				getClientsForSession: vi.fn().mockReturnValue(["client-1"]),
				sendToSession: vi.fn(),
			},
			client: {
				sendMessageAsync: vi.fn().mockResolvedValue(undefined),
				replyPermission: vi.fn().mockResolvedValue(undefined),
				addSessionPermission: vi.fn().mockResolvedValue(undefined),
				getConfig: vi.fn().mockResolvedValue({}),
			} as unknown as HandlerDeps["client"],
			sessionMgr: {
				recordMessageActivity: vi.fn(),
			} as unknown as HandlerDeps["sessionMgr"],
			messageCache: {
				recordEvent: vi.fn(),
				remove: vi.fn(),
			} as unknown as HandlerDeps["messageCache"],
			pendingUserMessages: {
				record: vi.fn(),
				consume: vi.fn(),
			} as unknown as HandlerDeps["pendingUserMessages"],
			permissionBridge: {
				onPermissionResponse: vi.fn(),
				onPermissionReplied: vi.fn(),
			} as unknown as HandlerDeps["permissionBridge"],
			overrides,
			ptyManager: {} as HandlerDeps["ptyManager"],
			toolContentStore: {} as HandlerDeps["toolContentStore"],
			config: {
				configDir: tmpDir,
				projectDir: tmpDir,
			} as HandlerDeps["config"],
			log: {
				info: vi.fn(),
				warn: vi.fn(),
				debug: vi.fn(),
				verbose: vi.fn(),
				error: vi.fn(),
			} as unknown as HandlerDeps["log"],
			statusPoller: { isProcessing: vi.fn().mockReturnValue(false) },
			registry: {} as HandlerDeps["registry"],
			pollerManager: {
				isPolling: vi.fn().mockReturnValue(false),
				startPolling: vi.fn(),
			},
			connectPtyUpstream: vi.fn(),
			forkMeta: {
				setForkEntry: vi.fn(),
				getForkEntry: vi.fn(),
			},
		};
	}

	it("validates set_read_only payload", () => {
		expect(validatePayload("set_read_only", { enabled: true })).toBeNull();
		expect(
			validatePayload("set_read_only", {
				enabled: false,
				sessionId: "ses_abc123",
			}),
		).toBeNull();
		expect(validatePayload("set_read_only", { enabled: "yes" })).toContain(
			"boolean",
		);
		expect(
			validatePayload("set_read_only", { enabled: true, sessionId: "../bad" }),
		).toContain("sessionId");
	});

	it("handleSetReadOnly updates overrides, persists to settings.jsonc, and broadcasts read_only_info", async () => {
		const overrides = new SessionOverrides(new ServiceRegistry());
		const deps = createMockHandlerDeps(overrides);

		await handleSetReadOnly(deps, "client-1", {
			enabled: true,
			sessionId: "ses_backend_1",
		});

		expect(overrides.isReadOnly("ses_backend_1")).toBe(true);
		expect(loadRelaySettings(tmpDir).sessionReadOnly?.["ses_backend_1"]).toBe(
			true,
		);
		expect(deps.wsHandler.sendTo).toHaveBeenCalledWith("client-1", {
			type: "read_only_info",
			enabled: true,
			sessionId: "ses_backend_1",
		});
		expect(deps.wsHandler.sendToSession).toHaveBeenCalledWith("ses_backend_1", {
			type: "read_only_info",
			enabled: true,
			sessionId: "ses_backend_1",
		});
		overrides.dispose();
	});

	it("sendPrompt appends Read-Only system guardrail with and without custom system prompt", async () => {
		const overrides = new SessionOverrides(new ServiceRegistry());
		overrides.setReadOnly("ses_backend_1", true);
		const deps = createMockHandlerDeps(overrides);

		await handleMessage(deps, "client-1", { text: "Inspect the codebase" });
		expect(deps.client.sendMessageAsync).toHaveBeenCalledWith(
			"ses_backend_1",
			expect.objectContaining({
				text: "Inspect the codebase",
				system: expect.stringContaining("[CONDUIT READ-ONLY / PLAN MODE:"),
			}),
		);

		vi.mocked(deps.client.sendMessageAsync).mockClear();
		overrides.setSystemPrompt("ses_backend_1", "Be terse.");
		await handleMessage(deps, "client-1", { text: "Check tests" });
		const secondCall = vi.mocked(deps.client.sendMessageAsync).mock.calls[0];
		expect(secondCall?.[1].system).toContain(
			"Be terse.\n\n[CONDUIT READ-ONLY / PLAN MODE:",
		);
		overrides.dispose();
	});

	it("classifies read-only safe tools and auto-rejects mutating permissions via SSE wiring", () => {
		for (const safe of [
			"read",
			"Read",
			"glob",
			"grep",
			"list",
			"ls",
			"lsp",
			"webfetch",
			"websearch",
			"todoread",
			"question",
			"ask_user",
		]) {
			expect(isReadOnlySafeTool(safe), `Expected ${safe} to be safe`).toBe(
				true,
			);
		}
		for (const mutating of ["edit", "write", "bash", "patch", "delete"]) {
			expect(
				isReadOnlySafeTool(mutating),
				`Expected ${mutating} to be unsafe`,
			).toBe(false);
		}

		const overrides = new SessionOverrides(new ServiceRegistry());
		overrides.setReadOnly("ses_ro", true);
		const replyPermission = vi.fn().mockResolvedValue(undefined);
		const onPermissionReplied = vi.fn();
		const broadcast = vi.fn();

		const sseDeps: SSEWiringDeps = {
			translator: {
				translate: vi.fn(),
			} as unknown as SSEWiringDeps["translator"],
			sessionMgr: {
				recordMessageActivity: vi.fn(),
			} as unknown as SSEWiringDeps["sessionMgr"],
			messageCache: {
				setOpenCodeUpdatedAt: vi.fn(),
			} as unknown as SSEWiringDeps["messageCache"],
			pendingUserMessages: {} as SSEWiringDeps["pendingUserMessages"],
			permissionBridge: {
				onPermissionRequest: vi.fn().mockReturnValue({
					requestId: "per_123" as PermissionId,
					sessionId: "ses_ro",
					toolName: "bash",
					toolInput: { command: "rm -rf /tmp/foo" },
					always: [],
				}),
				onPermissionReplied,
			} as unknown as SSEWiringDeps["permissionBridge"],
			overrides,
			toolContentStore: {} as SSEWiringDeps["toolContentStore"],
			wsHandler: {
				broadcast,
				sendToSession: vi.fn(),
				getClientsForSession: vi.fn().mockReturnValue([]),
			},
			log: {
				info: vi.fn(),
				warn: vi.fn(),
				debug: vi.fn(),
				verbose: vi.fn(),
			} as unknown as SSEWiringDeps["log"],
			pipelineLog: {
				info: vi.fn(),
				warn: vi.fn(),
				debug: vi.fn(),
				verbose: vi.fn(),
			} as unknown as SSEWiringDeps["pipelineLog"],
			replyPermission,
		};

		handleSSEEvent(sseDeps, {
			type: "permission.asked",
			properties: { id: "per_123", sessionID: "ses_ro", action: "bash" },
		});

		expect(onPermissionReplied).toHaveBeenCalledWith("per_123");
		expect(replyPermission).toHaveBeenCalledWith({
			id: "per_123",
			sessionId: "ses_ro",
			decision: "reject",
		});
		expect(broadcast).toHaveBeenCalledWith({
			type: "permission_resolved",
			requestId: "per_123",
			decision: "reject",
		});
		overrides.dispose();
	});

	it("handlePermissionResponse blocks mutating allow_always and skips persistence while Read-Only is active", async () => {
		const overrides = new SessionOverrides(new ServiceRegistry());
		overrides.setReadOnly("ses_backend_1", true);
		const deps = createMockHandlerDeps(overrides);
		vi.mocked(deps.permissionBridge.onPermissionResponse).mockReturnValue({
			sessionId: "ses_backend_1",
			toolName: "edit",
			mapped: "always",
		});

		await handlePermissionResponse(deps, "client-1", {
			requestId: "per_mut_1" as PermissionId,
			decision: "allow_always",
			persistScope: "tool",
		});

		expect(deps.client.replyPermission).toHaveBeenCalledWith({
			id: "per_mut_1",
			sessionId: "ses_backend_1",
			decision: "reject",
		});
		expect(deps.client.addSessionPermission).not.toHaveBeenCalled();
		overrides.dispose();
	});

	it("switchClientToSession restores persisted Read-Only state and emits read_only_info", async () => {
		saveRelaySettings({ sessionReadOnly: { ses_persisted: true } }, tmpDir);
		const overrides = new SessionOverrides(new ServiceRegistry());
		const sendTo = vi.fn();

		const switchDeps: SessionSwitchDeps = {
			messageCache: { getEvents: vi.fn().mockResolvedValue(null) },
			sessionMgr: {
				loadPreRenderedHistory: vi
					.fn()
					.mockResolvedValue({ messages: [], hasMore: false }),
				seedPaginationCursor: vi.fn(),
			},
			wsHandler: {
				sendTo,
				setClientSession: vi.fn(),
			},
			statusPoller: { isProcessing: vi.fn().mockReturnValue(false) },
			log: { info: vi.fn(), warn: vi.fn() },
			getInputDraft: vi.fn().mockReturnValue(undefined),
			overrides,
			configDir: tmpDir,
		};

		await switchClientToSession(switchDeps, "client-1", "ses_persisted");

		expect(overrides.isReadOnly("ses_persisted")).toBe(true);
		expect(sendTo).toHaveBeenCalledWith("client-1", {
			type: "read_only_info",
			enabled: true,
			sessionId: "ses_persisted",
		});
		overrides.dispose();
	});

	it("extracts endpointPort in OpenCodeClient.listProviders and forwards it in handleGetModels & client-init", async () => {
		const fetchSpy = vi.fn(async (input: string | URL) => {
			const url = String(input);
			if (url.includes("/api/provider")) {
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "ccs",
								name: "CCS",
								activation: "active",
								settings: { baseURL: "http://127.0.0.1:8317/v1" },
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url.includes("/api/model/default")) {
				return new Response(JSON.stringify({ data: null }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return new Response(
				JSON.stringify({
					data: [
						{
							id: "claude-sonnet-4",
							modelID: "claude-sonnet-4",
							providerID: "ccs",
							name: "Claude Sonnet 4",
						},
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		});
		vi.stubGlobal("fetch", fetchSpy);

		const client = new OpenCodeClient({ baseUrl: "http://127.0.0.1:4096" });
		const providerList = await client.listProviders();
		expect(providerList.providers[0]).toMatchObject({
			id: "ccs",
			location: "loopback",
			endpointPort: 8317,
		});

		const overrides = new SessionOverrides(new ServiceRegistry());
		const deps = createMockHandlerDeps(overrides);
		deps.client.listProviders = vi.fn().mockResolvedValue(providerList);
		deps.client.getSession = vi.fn().mockResolvedValue({ id: "ses_backend_1" });

		await handleGetModels(deps, "client-1", {});
		expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
			"client-1",
			expect.objectContaining({
				type: "model_list",
				providers: [
					expect.objectContaining({
						id: "ccs",
						location: "loopback",
						endpointPort: 8317,
					}),
				],
			}),
		);

		saveRelaySettings({ sessionReadOnly: { ses_init_ro: true } }, tmpDir);
		const sendTo = vi.fn();
		const initDeps: ClientInitDeps = {
			wsHandler: {
				broadcast: vi.fn(),
				sendTo,
				setClientSession: vi.fn(),
			},
			client: {
				listPendingPermissions: vi.fn().mockResolvedValue([]),
				listPendingQuestions: vi.fn().mockResolvedValue([]),
				listAgents: vi.fn().mockResolvedValue([]),
				listProviders: vi.fn().mockResolvedValue(providerList),
				getSession: vi.fn().mockResolvedValue({ id: "ses_init_ro" }),
			} as unknown as ClientInitDeps["client"],
			sessionMgr: {
				getDefaultSessionId: vi.fn().mockResolvedValue("ses_init_ro"),
				loadPreRenderedHistory: vi
					.fn()
					.mockResolvedValue({ messages: [], hasMore: false }),
				seedPaginationCursor: vi.fn(),
				sendDualSessionLists: vi.fn().mockResolvedValue(undefined),
				getForkEntry: vi.fn().mockReturnValue(undefined),
			} as unknown as ClientInitDeps["sessionMgr"],
			messageCache: {
				getEvents: vi.fn().mockResolvedValue(null),
			} as unknown as ClientInitDeps["messageCache"],
			overrides,
			ptyManager: {
				sessionCount: 0,
				listSessions: vi.fn().mockReturnValue([]),
			} as unknown as ClientInitDeps["ptyManager"],
			permissionBridge: {
				getPending: vi.fn().mockReturnValue([]),
				recoverPending: vi.fn().mockReturnValue([]),
			},
			configDir: tmpDir,
			log: {
				info: vi.fn(),
				warn: vi.fn(),
				debug: vi.fn(),
				verbose: vi.fn(),
				error: vi.fn(),
			} as unknown as ClientInitDeps["log"],
		};

		await handleClientConnected(initDeps, "client-init-1", "ses_init_ro");

		expect(sendTo).toHaveBeenCalledWith("client-init-1", {
			type: "read_only_info",
			enabled: true,
			sessionId: "ses_init_ro",
		});
		expect(sendTo).toHaveBeenCalledWith(
			"client-init-1",
			expect.objectContaining({
				type: "model_list",
				providers: [
					expect.objectContaining({
						id: "ccs",
						location: "loopback",
						endpointPort: 8317,
					}),
				],
			}),
		);
		overrides.dispose();
		vi.unstubAllGlobals();
	});
});
