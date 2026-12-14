import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleClientConnected } from "../../../src/lib/bridges/client-init.js";
import { loadRelaySettings } from "../../../src/lib/relay/relay-settings.js";
import type { PermissionId } from "../../../src/lib/shared-types.js";
import type { OpenCodeInstance, RelayMessage } from "../../../src/lib/types.js";
import { createMockClientInitDeps } from "../../helpers/mock-factories.js";

vi.mock("../../../src/lib/relay/relay-settings.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../src/lib/relay/relay-settings.js")
	>()),
	loadRelaySettings: vi.fn().mockReturnValue({}),
	saveRelaySettings: vi.fn(),
}));

const pid = (s: string) => s as PermissionId;

function sentMessages(
	sendTo: ReturnType<typeof vi.fn>,
	clientId = "c1",
): RelayMessage[] {
	return sendTo.mock.calls
		.filter(([id]) => id === clientId)
		.map(([, msg]) => msg as RelayMessage);
}

describe("bridges/client-init v2", () => {
	beforeEach(() => {
		vi.mocked(loadRelaySettings).mockReset().mockReturnValue({});
	});

	it("uses requestedSessionId directly instead of calling getDefaultSessionId", async () => {
		const deps = createMockClientInitDeps();

		await handleClientConnected(deps, "c1", "ses-requested");

		expect(deps.sessionMgr.getDefaultSessionId).not.toHaveBeenCalled();
		expect(deps.wsHandler.setClientSession).toHaveBeenCalledWith(
			"c1",
			"ses-requested",
		);
	});

	it("restores per-session sessionAgents and sessionReadOnly from relay settings", async () => {
		vi.mocked(loadRelaySettings).mockReturnValue({
			sessionAgents: { "ses-1": "architect" },
			sessionReadOnly: { "ses-1": true },
		});
		const deps = createMockClientInitDeps({ configDir: "/tmp/relay-cfg" });
		deps.overrides.isReadOnly = vi.fn().mockReturnValue(false);
		deps.overrides.setReadOnly = vi.fn();
		vi.mocked(deps.client.listAgents).mockResolvedValue([
			{ id: "architect", name: "architect", description: "Planner" },
		]);

		await handleClientConnected(deps, "c1", "ses-1");

		expect(deps.overrides.setAgent).toHaveBeenCalledWith("ses-1", "architect");
		expect(deps.overrides.setReadOnly).toHaveBeenCalledWith("ses-1", true);

		const msgs = sentMessages(vi.mocked(deps.wsHandler.sendTo));
		expect(msgs).toContainEqual({
			type: "agent_info",
			agent: "architect",
		});
		expect(msgs).toContainEqual({
			type: "read_only_info",
			enabled: true,
			sessionId: "ses-1",
		});
		expect(msgs).toContainEqual(
			expect.objectContaining({
				type: "agent_list",
				activeAgentId: "architect",
			}),
		);
	});

	it("delivers model_info, variant_info, and variant_lock_info with prime/subagent locks", async () => {
		vi.mocked(loadRelaySettings).mockReturnValue({
			lockedPrimeVariants: { "ses-1": "high" },
			lockedSubagentVariants: { "anthropic/claude-sonnet": "low" },
			defaultVariants: { "anthropic/claude-sonnet": "medium" },
		});
		const deps = createMockClientInitDeps({ configDir: "/tmp/relay-cfg" });
		vi.mocked(deps.client.getSession).mockResolvedValue({
			id: "ses-1",
			providerID: "anthropic",
			modelID: "claude-sonnet",
		} as never);
		vi.mocked(deps.overrides.getModel).mockReturnValue({
			providerID: "anthropic",
			modelID: "claude-sonnet",
		});
		vi.mocked(deps.client.listProviders).mockResolvedValue({
			providers: [
				{
					id: "anthropic",
					name: "Anthropic",
					models: [
						{
							id: "claude-sonnet",
							name: "Claude Sonnet",
							variants: { low: {}, medium: {}, high: {} },
						},
					],
				},
			],
			defaults: { anthropic: "claude-sonnet" },
			connected: ["anthropic"],
		});

		await handleClientConnected(deps, "c1", "ses-1");

		const msgs = sentMessages(vi.mocked(deps.wsHandler.sendTo));
		expect(msgs).toContainEqual({
			type: "model_info",
			model: "claude-sonnet",
			provider: "anthropic",
			sessionId: "ses-1",
		});
		expect(msgs).toContainEqual({
			type: "variant_info",
			variant: "high",
			variants: ["low", "medium", "high"],
			sessionId: "ses-1",
			locked: true,
		});
		expect(msgs).toContainEqual({
			type: "variant_lock_info",
			provider: "anthropic",
			model: "claude-sonnet",
			sessionId: "ses-1",
			prime: "high",
			subagent: "low",
			modelDefault: "medium",
		});
	});

	it("replays in-memory and API-recovered v2 permissions preserving always patterns without duplicates", async () => {
		const deps = createMockClientInitDeps();
		vi.mocked(deps.permissionBridge.getPending).mockReturnValue([
			{
				requestId: pid("perm-mem-1"),
				sessionId: "ses-1",
				toolName: "bash",
				toolInput: { command: "git status" },
				always: ["git status *"],
				timestamp: 1000,
			},
		]);
		vi.mocked(deps.client.listPendingPermissions).mockResolvedValue([
			// Duplicate of in-memory perm — must not be recovered again
			{
				id: "perm-mem-1",
				permission: "bash",
				sessionID: "ses-1",
				always: ["git status *"],
			},
			// Missed by bridge — should be recovered with always patterns intact
			{
				id: "perm-api-2",
				permission: "edit",
				sessionID: "ses-1",
				patterns: ["src/*.ts"],
				always: ["src/*.ts"],
			},
		] as never);
		vi.mocked(deps.permissionBridge.recoverPending).mockReturnValue([
			{
				requestId: pid("perm-api-2"),
				sessionId: "ses-1",
				toolName: "edit",
				toolInput: { patterns: ["src/*.ts"] },
				always: ["src/*.ts"],
				timestamp: 2000,
			},
		]);

		await handleClientConnected(deps, "c1", "ses-1");

		expect(deps.permissionBridge.recoverPending).toHaveBeenCalledWith([
			{
				id: "perm-api-2",
				permission: "edit",
				sessionId: "ses-1",
				patterns: ["src/*.ts"],
				always: ["src/*.ts"],
			},
		]);

		const permMsgs = sentMessages(vi.mocked(deps.wsHandler.sendTo)).filter(
			(m) => m.type === "permission_request",
		);
		expect(permMsgs).toEqual([
			{
				type: "permission_request",
				sessionId: "ses-1",
				requestId: "perm-mem-1",
				toolName: "bash",
				toolInput: { command: "git status" },
				always: ["git status *"],
			},
			{
				type: "permission_request",
				sessionId: "ses-1",
				requestId: "perm-api-2",
				toolName: "edit",
				toolInput: { patterns: ["src/*.ts"] },
				always: ["src/*.ts"],
			},
		]);
	});

	it("sanitizes instance_list so env secrets are never leaked to clients", async () => {
		const instances: OpenCodeInstance[] = [
			{
				id: "inst-1",
				name: "Primary",
				port: 4096,
				managed: true,
				status: "healthy",
				restartCount: 0,
				createdAt: 1000,
				env: {
					ANTHROPIC_API_KEY: "sk-ant-super-secret",
					OPENAI_API_KEY: "sk-openai-secret",
				},
			},
		];
		const deps = createMockClientInitDeps({
			getInstances: () => instances,
		});

		await handleClientConnected(deps, "c1", "ses-1");

		const instanceMsg = sentMessages(vi.mocked(deps.wsHandler.sendTo)).find(
			(m) => m.type === "instance_list",
		);
		expect(instanceMsg).toBeDefined();
		const serialized = JSON.stringify(instanceMsg);
		expect(serialized).not.toContain("sk-ant-super-secret");
		expect(serialized).not.toContain("sk-openai-secret");
		expect(
			(
				instanceMsg as unknown as {
					instances: ReadonlyArray<Record<string, unknown>>;
				}
			).instances[0]?.["env"],
		).toBeUndefined();
	});

	it("survives Promise.allSettled rejections from optional discovery calls and still delivers remaining state", async () => {
		const deps = createMockClientInitDeps({
			getInstances: () => [
				{
					id: "inst-1",
					name: "Local",
					port: 4096,
					managed: true,
					status: "healthy",
					restartCount: 0,
					createdAt: 1000,
				},
			],
		});
		vi.mocked(deps.client.listPendingPermissions).mockRejectedValue(
			new Error("perms 503"),
		);
		vi.mocked(deps.client.listPendingQuestions).mockRejectedValue(
			new Error("questions 503"),
		);
		vi.mocked(deps.client.listAgents).mockRejectedValue(
			new Error("agents 503"),
		);
		vi.mocked(deps.client.listProviders).mockRejectedValue(
			new Error("providers 503"),
		);
		vi.mocked(deps.sessionMgr.sendDualSessionLists).mockRejectedValue(
			new Error("sessions 503"),
		);

		await expect(
			handleClientConnected(deps, "c1", "ses-1"),
		).resolves.toBeUndefined();

		const msgs = sentMessages(vi.mocked(deps.wsHandler.sendTo));
		const initErrors = msgs.filter(
			(m) => m.type === "error" && m.code === "INIT_FAILED",
		);
		expect(initErrors.length).toBeGreaterThanOrEqual(3);
		expect(msgs).toContainEqual(
			expect.objectContaining({ type: "instance_list" }),
		);
	});
});
