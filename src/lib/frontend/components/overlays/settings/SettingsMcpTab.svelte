<!-- ─── Settings: MCP Servers Tab ─────────────────────────────────────────── -->
<!-- MCP server status list, connect/disconnect/edit/remove actions, and add form. -->

<script lang="ts">
	import {
		connectMcp,
		disconnectMcp,
		mcpCanConnect,
		mcpCanDisconnect,
		mcpState,
		mcpStatusColor,
		mcpStatusLabel,
		removeMcp,
		requestMcp,
	} from "../../../stores/mcp.svelte.js";
	import { confirm } from "../../../stores/ui.svelte.js";
	import { wsSend } from "../../../stores/ws.svelte.js";
	import Icon from "../../shared/Icon.svelte";
	import McpAddForm from "../McpAddForm.svelte";

	/** MCP server being replaced via the add form (null = adding a new one). */
	let editMcpName = $state<string | null>(null);
	const mcpServers = $derived(mcpState.servers);

	function handleMcpConnect(server: string) {
		connectMcp(wsSend, server);
	}
	function handleMcpDisconnect(server: string) {
		disconnectMcp(wsSend, server);
	}
	function handleMcpEdit(server: string) {
		editMcpName = server;
		document
			.getElementById("mcp-add-form")
			?.scrollIntoView({ block: "nearest", behavior: "smooth" });
	}
	async function handleMcpRemove(server: string) {
		const confirmed = await confirm(
			`Remove MCP server "${server}"? This cannot be undone.`,
		);
		if (confirmed) removeMcp(wsSend, server);
		if (editMcpName === server) editMcpName = null;
	}
</script>

<div class="flex items-center justify-between mb-3">
	<span class="text-xs text-text-muted font-medium uppercase tracking-wide font-brand">
		{mcpServers.length} server{mcpServers.length !== 1 ? "s" : ""}
	</span>
	<button
		type="button"
		class="flex items-center gap-1.5 px-2.5 min-h-[44px] md:min-h-[36px] text-xs rounded border border-border text-text-muted hover:text-text hover:border-text-muted transition-colors cursor-pointer font-brand"
		data-testid="mcp-refresh-btn"
		onclick={() => requestMcp(wsSend)}
	>
		<Icon name="refresh-cw" size={12} />
		Refresh
	</button>
</div>

{#if mcpServers.length > 0}
	<div id="mcp-server-list" class="space-y-1 font-brand">
		{#each mcpServers as server (server.name)}
			<div class="border border-border rounded-lg px-3 py-2.5" data-testid="mcp-server-row">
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
				<div class="flex flex-wrap gap-2 mt-2">
					{#if mcpCanConnect(server)}
						<button
							class="px-3 min-h-[44px] md:min-h-[36px] text-xs rounded border border-border text-text hover:bg-white/[0.05] cursor-pointer bg-transparent"
							data-testid="mcp-connect-btn"
							onclick={() => handleMcpConnect(server.name)}
						>Connect</button>
					{/if}
					{#if mcpCanDisconnect(server)}
						<button
							class="px-3 min-h-[44px] md:min-h-[36px] text-xs rounded border border-border text-text hover:bg-white/[0.05] cursor-pointer bg-transparent"
							data-testid="mcp-disconnect-btn"
							onclick={() => handleMcpDisconnect(server.name)}
						>Disconnect</button>
					{/if}
					<button
						class="px-3 min-h-[44px] md:min-h-[36px] text-xs rounded border border-border text-accent hover:bg-accent/10 cursor-pointer bg-transparent"
						data-testid="mcp-edit-btn"
						onclick={() => handleMcpEdit(server.name)}
					>Edit</button>
					<button
						class="px-3 min-h-[44px] md:min-h-[36px] text-xs rounded border border-red-700 text-red-500 hover:bg-red-500/10 cursor-pointer bg-transparent"
						data-testid="mcp-remove-btn"
						onclick={() => handleMcpRemove(server.name)}
					>Remove</button>
				</div>
			</div>
		{/each}
	</div>
{:else}
	<div class="text-sm text-text-muted font-brand mb-4">
		No MCP servers configured. Add one below, or configure servers in your OpenCode config.
	</div>
{/if}

<div class="mt-3">
	<McpAddForm editName={editMcpName} onDone={() => (editMcpName = null)} />
</div>
