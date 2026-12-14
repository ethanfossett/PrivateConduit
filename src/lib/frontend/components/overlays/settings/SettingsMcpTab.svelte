<!-- ─── Settings: MCP Servers Tab ─────────────────────────────────────────── -->
<!-- Read-only MCP server status list with connect/disconnect actions. -->

<script lang="ts">
	import {
		connectMcp,
		disconnectMcp,
		mcpCanConnect,
		mcpCanDisconnect,
		mcpState,
		mcpStatusColor,
		mcpStatusLabel,
		requestMcp,
	} from "../../../stores/mcp.svelte.js";
	import { wsSend } from "../../../stores/ws.svelte.js";
	import Icon from "../../shared/Icon.svelte";

	const mcpServers = $derived(mcpState.servers);

	function handleMcpConnect(server: string) {
		connectMcp(wsSend, server);
	}
	function handleMcpDisconnect(server: string) {
		disconnectMcp(wsSend, server);
	}
</script>

<div class="flex items-center justify-between mb-3">
	<span class="text-xs text-text-muted font-medium uppercase tracking-wide font-brand">
		{mcpServers.length} server{mcpServers.length !== 1 ? "s" : ""}
	</span>
	<button
		type="button"
		class="flex items-center gap-1.5 px-2.5 min-h-[44px] md:min-h-[36px] text-xs rounded-lg border border-border text-text-muted hover:text-text hover:border-text-muted transition-colors cursor-pointer bg-transparent font-brand"
		data-testid="mcp-refresh-btn"
		onclick={() => requestMcp(wsSend)}
	>
		<Icon name="refresh-cw" size={12} />
		Refresh
	</button>
</div>

{#if mcpServers.length > 0}
	<div id="mcp-server-list" class="space-y-2 font-brand">
		{#each mcpServers as server (server.name)}
			<div class="bg-bg-surface border border-border rounded-xl px-3.5 py-2.5" data-testid="mcp-server-row">
				<div class="flex items-center gap-2 min-w-0">
					<span class={"w-2 h-2 rounded-full shrink-0 " + mcpStatusColor(server)}></span>
					<span class="font-medium text-text truncate">{server.name}</span>
					<span class="text-xs text-text-muted ml-auto shrink-0">{mcpStatusLabel(server)}</span>
				</div>
				{#if server.integrationID}
					<div class="mt-1 text-xs text-text-muted truncate">integration: {server.integrationID}</div>
				{/if}
				{#if server.status?.status === "failed" || server.status?.status === "needs_auth"}
					<div class="mt-1 text-xs text-error break-words">{server.status.error}</div>
				{/if}
				{#if mcpCanConnect(server) || mcpCanDisconnect(server)}
					<div class="flex flex-wrap gap-2 mt-2">
						{#if mcpCanConnect(server)}
							<button
								type="button"
								class="px-3 min-h-[44px] md:min-h-[36px] text-xs rounded-lg border border-border text-text hover:bg-[rgba(var(--overlay-rgb),0.06)] transition-colors cursor-pointer bg-transparent"
								data-testid="mcp-connect-btn"
								onclick={() => handleMcpConnect(server.name)}
							>Connect</button>
						{/if}
						{#if mcpCanDisconnect(server)}
							<button
								type="button"
								class="px-3 min-h-[44px] md:min-h-[36px] text-xs rounded-lg border border-border text-text hover:bg-[rgba(var(--overlay-rgb),0.06)] transition-colors cursor-pointer bg-transparent"
								data-testid="mcp-disconnect-btn"
								onclick={() => handleMcpDisconnect(server.name)}
							>Disconnect</button>
						{/if}
					</div>
				{/if}
			</div>
		{/each}
	</div>
{:else}
	<div class="text-sm text-text-muted font-brand">
		No MCP servers configured. Configure servers in your OpenCode config.
	</div>
{/if}
