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

export const PRIVATE_MULLVAD_MCP_NAME = "private_mullvad" as const;
export const DEFAULT_MULLVAD_MCP_PORT = 8755;
const MULLVAD_TOKEN_HEX_RE = /^[a-f0-9]{64}$/i;

export interface RegisterPrivateMullvadMcpOptions {
	/** Loopback port exposed inside the sandbox netns (default 8755). */
	port?: number;
	/** Ephemeral 64-character hex Bearer token owned by the host MCP server. */
	token: string;
}

export type MullvadMcpRegistrar =
	| Pick<OpenCodeTransportContext, "put">
	| { addMcpServer(name: string, config: McpServerConfig): Promise<void> };

/**
 * Register the host-side Private Conduit Mullvad MCP server with an OpenCode v2
 * runtime via `PUT /api/experimental/mcp/private_mullvad`.
 *
 * OpenCode holds remote MCP `headers` strictly in memory and never exports them
 * to `bash` subprocesses, keeping the ephemeral Bearer token isolated from
 * sandboxed repo commands.
 */
export async function registerPrivateMullvadMcp(
	client: MullvadMcpRegistrar,
	options: RegisterPrivateMullvadMcpOptions,
): Promise<void> {
	const port = options.port ?? DEFAULT_MULLVAD_MCP_PORT;
	if (!Number.isInteger(port) || port < 1024 || port > 65535) {
		throw new RangeError(
			"registerPrivateMullvadMcp port must be an integer between 1024 and 65535.",
		);
	}
	if (
		typeof options.token !== "string" ||
		!MULLVAD_TOKEN_HEX_RE.test(options.token)
	) {
		throw new Error(
			"registerPrivateMullvadMcp requires a 64-character hexadecimal Bearer token.",
		);
	}

	const config: McpServerConfig = {
		type: "remote",
		url: `http://127.0.0.1:${port}/mcp`,
		headers: {
			Authorization: `Bearer ${options.token}`,
		},
		oauth: false,
	};

	if ("addMcpServer" in client && typeof client.addMcpServer === "function") {
		await client.addMcpServer(PRIVATE_MULLVAD_MCP_NAME, config);
		return;
	}
	if ("put" in client && typeof client.put === "function") {
		await client.put(`/experimental/mcp/${PRIVATE_MULLVAD_MCP_NAME}`, {
			config,
		});
		return;
	}
	throw new TypeError(
		"registerPrivateMullvadMcp requires a client with addMcpServer() or put().",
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
