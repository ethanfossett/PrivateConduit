// ─── MCP Handlers ────────────────────────────────────────────────────────────
// Read-only listing + connect/disconnect for v2 MCP servers:
//   GET    /api/mcp                                   → list servers + status
//   GET    /api/mcp/resource                          → resource catalog
//   POST   /api/experimental/mcp/{server}/connect     → connect
//   POST   /api/experimental/mcp/{server}/disconnect  → disconnect
// Every state change re-lists and broadcasts mcp_list so all clients stay in sync.

import { formatErrorDetail, RelayError } from "../errors.js";
import type { McpServerInfo } from "../shared-types.js";
import type { PayloadMap } from "./payloads.js";
import type { HandlerDeps } from "./types.js";

// ─── Handlers ────────────────────────────────────────────────────────────────

export async function handleListMcp(
	deps: HandlerDeps,
	clientId: string,
	_payload: PayloadMap["list_mcp"],
): Promise<void> {
	try {
		const servers = await deps.client.listMcpServers();
		deps.wsHandler.sendTo(clientId, { type: "mcp_list", servers });
	} catch (err) {
		deps.log.warn(
			`client=${clientId} Failed to list MCP servers: ${formatErrorDetail(err)}`,
		);
		deps.wsHandler.sendTo(clientId, { type: "mcp_list", servers: [] });
	}
}

export async function handleListMcpResources(
	deps: HandlerDeps,
	clientId: string,
	_payload: PayloadMap["list_mcp_resources"],
): Promise<void> {
	try {
		const { resources, templates } = await deps.client.listMcpResources();
		deps.wsHandler.sendTo(clientId, {
			type: "mcp_resources",
			resources,
			templates,
		});
	} catch (err) {
		deps.log.warn(
			`client=${clientId} Failed to list MCP resources: ${formatErrorDetail(err)}`,
		);
		deps.wsHandler.sendTo(clientId, {
			type: "mcp_resources",
			resources: [],
			templates: [],
		});
	}
}

/** Re-list servers after a mutation and broadcast to every client. */
async function broadcastMcpList(deps: HandlerDeps, clientId: string) {
	try {
		const servers: McpServerInfo[] = await deps.client.listMcpServers();
		deps.wsHandler.broadcast({ type: "mcp_list", servers });
	} catch (err) {
		deps.log.warn(
			`client=${clientId} Failed to refresh MCP list: ${formatErrorDetail(err)}`,
		);
	}
}

export async function handleMcpConnect(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["mcp_connect"],
): Promise<void> {
	const name = payload.server?.trim();
	if (!name) {
		deps.wsHandler.sendTo(
			clientId,
			new RelayError("mcp_connect requires a non-empty 'server' field", {
				code: "INVALID_REQUEST",
			}).toMessage(),
		);
		return;
	}
	try {
		await deps.client.connectMcpServer(name);
		await broadcastMcpList(deps, clientId);
	} catch (err) {
		deps.wsHandler.sendTo(
			clientId,
			RelayError.fromCaught(
				err,
				"MCP_FAILED",
				`Failed to connect MCP server "${name}"`,
			).toMessage(),
		);
	}
}

export async function handleMcpDisconnect(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["mcp_disconnect"],
): Promise<void> {
	const name = payload.server?.trim();
	if (!name) {
		deps.wsHandler.sendTo(
			clientId,
			new RelayError("mcp_disconnect requires a non-empty 'server' field", {
				code: "INVALID_REQUEST",
			}).toMessage(),
		);
		return;
	}
	try {
		await deps.client.disconnectMcpServer(name);
		await broadcastMcpList(deps, clientId);
	} catch (err) {
		deps.wsHandler.sendTo(
			clientId,
			RelayError.fromCaught(
				err,
				"MCP_FAILED",
				`Failed to disconnect MCP server "${name}"`,
			).toMessage(),
		);
	}
}
