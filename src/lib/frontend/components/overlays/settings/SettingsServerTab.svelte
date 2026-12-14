<!-- ─── Settings: Server Tab ──────────────────────────────────────────────── -->
<!-- OpenCode & Conduit version identity and live configuration reload button. -->

<script lang="ts">
	import {
		reloadConfig,
		requestServerInfo,
		serverInfoState,
	} from "../../../stores/server-info.svelte.js";
	import { versionState } from "../../../stores/version.svelte.js";
	import { wsSend } from "../../../stores/ws.svelte.js";
	import Icon from "../../shared/Icon.svelte";

	const serverInfo = $derived(serverInfoState.info);

	function handleReloadConfig() {
		reloadConfig(wsSend);
		// Refresh the shown identity shortly after the rebuild settles.
		setTimeout(() => requestServerInfo(wsSend), 1500);
	}
</script>

<div class="space-y-3 font-brand">
	<div class="bg-bg-surface border border-border rounded-[10px] px-5 py-4 space-y-1.5">
		<div class="flex items-center justify-between gap-2">
			<span class="text-sm text-text-secondary">OpenCode server</span>
			<span class="text-sm text-text font-mono" data-testid="server-version">
				{serverInfo ? `v${serverInfo.version}` : serverInfoState.loaded ? "unknown" : "…"}
			</span>
		</div>
		{#if serverInfo}
			<div class="flex items-center justify-between gap-2">
				<span class="text-xs text-text-muted">PID</span>
				<span class="text-xs text-text-muted font-mono">{serverInfo.pid}</span>
			</div>
			{#each serverInfo.urls as url}
				<div class="text-xs text-text-muted truncate font-mono">{url}</div>
			{/each}
		{/if}
		<div class="flex items-center justify-between gap-2 pt-1 border-t border-border-subtle">
			<span class="text-sm text-text-secondary">Conduit</span>
			<span class="text-sm text-text font-mono" data-testid="conduit-version">
				{versionState.current ? `v${versionState.current}` : "unknown"}
			</span>
		</div>
	</div>

	<button
		type="button"
		class="flex items-center gap-2 w-full min-h-[44px] px-3 text-sm rounded-lg border border-border text-text hover:bg-white/[0.05] cursor-pointer bg-transparent"
		data-testid="reload-config-btn"
		onclick={handleReloadConfig}
	>
		<Icon name="refresh-cw" size={14} />
		Reload configuration
	</button>
	<p class="text-xs text-text-muted">
		Rebuilds every loaded OpenCode location. Running sessions continue at the next step boundary.
	</p>
</div>
