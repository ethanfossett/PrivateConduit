// ─── OpenCode v2 MCP, Credentials, Integrations & Plugins ────────────────────
// MCP server management & resources, stored integration credentials,
// integration auth flows (key / OAuth / command), and plugins.

import type {
	CredentialCreateInput,
	CredentialEntry,
	IntegrationAttempt,
	IntegrationAttemptStatus,
	IntegrationInfo,
	McpResourceCatalog,
	McpServerConfig,
	McpServerInfo,
	PluginInfo,
} from "../shared-types.js";
import type { OpenCodeTransportContext } from "./opencode-transport.js";
import { unwrapData, unwrapList } from "./opencode-v2-mappers.js";

// ─── MCP Servers ─────────────────────────────────────────────────────────────

export async function listMcpServers(
	ctx: OpenCodeTransportContext,
): Promise<McpServerInfo[]> {
	const res = await ctx.get("/mcp");
	return unwrapList<McpServerInfo>(res);
}

export async function listMcpResources(
	ctx: OpenCodeTransportContext,
): Promise<McpResourceCatalog> {
	const res = await ctx.get("/mcp/resource");
	const data = unwrapData<McpResourceCatalog>(res);
	return {
		resources: data?.resources ?? [],
		templates: data?.templates ?? [],
	};
}

export async function addMcpServer(
	ctx: OpenCodeTransportContext,
	name: string,
	config: McpServerConfig,
): Promise<void> {
	await ctx.put(`/experimental/mcp/${encodeURIComponent(name)}`, { config });
}

export async function removeMcpServer(
	ctx: OpenCodeTransportContext,
	name: string,
): Promise<void> {
	await ctx.delete(`/experimental/mcp/${encodeURIComponent(name)}`);
}

export async function connectMcpServer(
	ctx: OpenCodeTransportContext,
	name: string,
): Promise<void> {
	await ctx.post(`/experimental/mcp/${encodeURIComponent(name)}/connect`, {});
}

export async function disconnectMcpServer(
	ctx: OpenCodeTransportContext,
	name: string,
): Promise<void> {
	await ctx.post(
		`/experimental/mcp/${encodeURIComponent(name)}/disconnect`,
		{},
	);
}

// ─── Integration Credentials ─────────────────────────────────────────────────

export async function listCredentials(
	ctx: OpenCodeTransportContext,
): Promise<CredentialEntry[]> {
	const res = await ctx.get("/credential");
	return unwrapList<CredentialEntry>(res);
}

export async function createCredential(
	ctx: OpenCodeTransportContext,
	input: CredentialCreateInput,
): Promise<CredentialEntry> {
	const res = await ctx.post("/credential", input);
	return unwrapData<CredentialEntry>(res);
}

export async function updateCredential(
	ctx: OpenCodeTransportContext,
	id: string,
	label: string,
): Promise<void> {
	await ctx.patch(`/credential/${encodeURIComponent(id)}`, { label });
}

export async function deleteCredential(
	ctx: OpenCodeTransportContext,
	id: string,
): Promise<void> {
	await ctx.delete(`/credential/${encodeURIComponent(id)}`);
}

export async function activateCredential(
	ctx: OpenCodeTransportContext,
	id: string,
): Promise<void> {
	await ctx.post(`/credential/${encodeURIComponent(id)}/activate`, {});
}

// ─── Integrations ────────────────────────────────────────────────────────────

export async function listIntegrations(
	ctx: OpenCodeTransportContext,
): Promise<IntegrationInfo[]> {
	const res = await ctx.get(ctx.atLocation("/integration"));
	return unwrapList<IntegrationInfo>(res);
}

export async function getIntegration(
	ctx: OpenCodeTransportContext,
	id: string,
): Promise<IntegrationInfo | undefined> {
	const res = await ctx.get(`/integration/${encodeURIComponent(id)}`);
	const data = unwrapData<IntegrationInfo | undefined>(res);
	return data ?? undefined;
}

export async function integrationConnectKey(
	ctx: OpenCodeTransportContext,
	id: string,
	input: {
		key: string;
		label?: string;
		answer?: Record<string, unknown>;
	},
): Promise<void> {
	await ctx.request(
		"POST",
		ctx.atLocation(`/integration/${encodeURIComponent(id)}/connect/key`),
		{
			key: input.key,
			...(input.label !== undefined && { label: input.label }),
			...(input.answer !== undefined && { answer: input.answer }),
		},
		undefined,
		0,
	);
}

export async function integrationConnectOAuth(
	ctx: OpenCodeTransportContext,
	id: string,
	input: {
		methodID: string;
		label?: string;
		answer?: Record<string, unknown>;
	},
): Promise<IntegrationAttempt> {
	const res = await ctx.post(
		`/integration/${encodeURIComponent(id)}/connect/oauth`,
		{
			methodID: input.methodID,
			...(input.label !== undefined && { label: input.label }),
			...(input.answer !== undefined && { answer: input.answer }),
		},
	);
	return unwrapData<IntegrationAttempt>(res);
}

export async function integrationOAuthStatus(
	ctx: OpenCodeTransportContext,
	id: string,
	attemptID: string,
): Promise<IntegrationAttemptStatus> {
	const res = await ctx.get(
		`/integration/${encodeURIComponent(id)}/connect/oauth/${encodeURIComponent(attemptID)}`,
	);
	return unwrapData<IntegrationAttemptStatus>(res);
}

export async function integrationOAuthComplete(
	ctx: OpenCodeTransportContext,
	id: string,
	attemptID: string,
	code?: string,
): Promise<void> {
	await ctx.post(
		`/integration/${encodeURIComponent(id)}/connect/oauth/${encodeURIComponent(attemptID)}/complete`,
		code !== undefined ? { code } : {},
	);
}

export async function integrationCancelOAuth(
	ctx: OpenCodeTransportContext,
	id: string,
	attemptID: string,
): Promise<void> {
	await ctx.delete(
		`/integration/${encodeURIComponent(id)}/connect/oauth/${encodeURIComponent(attemptID)}`,
	);
}

export async function integrationConnectCommand(
	ctx: OpenCodeTransportContext,
	id: string,
	input: { methodID: string; label?: string },
): Promise<IntegrationAttempt> {
	const res = await ctx.post(
		`/integration/${encodeURIComponent(id)}/connect/command`,
		{
			methodID: input.methodID,
			...(input.label !== undefined && { label: input.label }),
		},
	);
	return unwrapData<IntegrationAttempt>(res);
}

export async function integrationCommandStatus(
	ctx: OpenCodeTransportContext,
	id: string,
	attemptID: string,
): Promise<IntegrationAttemptStatus> {
	const res = await ctx.get(
		`/integration/${encodeURIComponent(id)}/connect/command/${encodeURIComponent(attemptID)}`,
	);
	return unwrapData<IntegrationAttemptStatus>(res);
}

export async function integrationCancelCommand(
	ctx: OpenCodeTransportContext,
	id: string,
	attemptID: string,
): Promise<void> {
	await ctx.delete(
		`/integration/${encodeURIComponent(id)}/connect/command/${encodeURIComponent(attemptID)}`,
	);
}

// ─── Plugins ─────────────────────────────────────────────────────────────────

export async function listPlugins(
	ctx: OpenCodeTransportContext,
): Promise<PluginInfo[]> {
	const res = await ctx.get("/plugin");
	return unwrapList<PluginInfo>(res);
}

export async function checkPlugins(
	ctx: OpenCodeTransportContext,
	target?: string,
): Promise<PluginInfo[]> {
	const res = await ctx.post(
		"/plugin/check",
		target !== undefined ? { target } : {},
	);
	return unwrapList<PluginInfo>(res);
}

export async function updatePlugins(
	ctx: OpenCodeTransportContext,
	targets: string[],
): Promise<void> {
	await ctx.post("/plugin/update", { targets });
}
