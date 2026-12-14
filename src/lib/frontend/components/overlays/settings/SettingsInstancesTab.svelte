<!-- ─── Settings: Instances Tab ───────────────────────────────────────────── -->
<!-- OpenCode instance scanner, lifecycle controls, inline rename, and setup guide. -->

<script lang="ts">
	import { onDestroy } from "svelte";
	import {
		getCachedInstances,
		getProxyDetection,
		getScanResult,
		instanceStatusColor,
		isScanInFlight,
		triggerScan,
	} from "../../../stores/instance.svelte.js";
	import { confirm, showToast } from "../../../stores/ui.svelte.js";
	import { wsSend } from "../../../stores/ws.svelte.js";
	import { copyToClipboard } from "../../../utils/clipboard.js";
	import Icon from "../../shared/Icon.svelte";

	let expandedInstanceId = $state<string | null>(null);
	let renamingInstanceId = $state<string | null>(null);
	let renameValue = $state("");
	let expandedScenario = $state<string | null>(null);
	let copiedKey = $state<string | null>(null);
	let copyTimer: ReturnType<typeof setTimeout> | null = null;

	const instances = $derived(getCachedInstances());
	const scanInFlight = $derived(isScanInFlight());
	const scanResult = $derived(getScanResult());
	const proxyResult = $derived(getProxyDetection());
	const ccsDetected = $derived(proxyResult?.found ?? false);

	onDestroy(() => {
		if (copyTimer) clearTimeout(copyTimer);
	});

	function handleToggleInstance(instanceId: string) {
		expandedInstanceId = expandedInstanceId === instanceId ? null : instanceId;
		if (expandedInstanceId !== instanceId) renamingInstanceId = null;
	}
	function handleStart(instanceId: string) {
		wsSend({ type: "instance_start", instanceId });
	}
	function handleStop(instanceId: string) {
		wsSend({ type: "instance_stop", instanceId });
	}
	async function handleRemove(instanceId: string, instanceName: string) {
		const confirmed = await confirm(
			`Remove instance "${instanceName}"? This cannot be undone.`,
		);
		if (confirmed) wsSend({ type: "instance_remove", instanceId });
	}
	function handleScanNow() {
		triggerScan(wsSend);
	}
	function startRename(instanceId: string, currentName: string) {
		renamingInstanceId = instanceId;
		renameValue = currentName;
	}
	function submitRename() {
		if (!renamingInstanceId) return;
		const trimmed = renameValue.trim();
		if (!trimmed) {
			showToast("Instance name cannot be empty", { variant: "warn" });
			return;
		}
		wsSend({
			type: "instance_rename",
			instanceId: renamingInstanceId,
			name: trimmed,
		});
		renamingInstanceId = null;
	}
	function cancelRename() {
		renamingInstanceId = null;
	}
	function handleRenameKeydown(e: KeyboardEvent) {
		if (e.key === "Enter") {
			e.preventDefault();
			submitRename();
		} else if (e.key === "Escape") {
			e.preventDefault();
			cancelRename();
		}
	}
	async function handleCopy(text: string, key: string) {
		const ok = await copyToClipboard(text);
		if (ok) {
			copiedKey = key;
			if (copyTimer) clearTimeout(copyTimer);
			copyTimer = setTimeout(() => {
				copiedKey = null;
				copyTimer = null;
			}, 2000);
		} else {
			showToast("Failed to copy — clipboard unavailable", { variant: "warn" });
		}
	}
	function toggleScenario(id: string) {
		expandedScenario = expandedScenario === id ? null : id;
	}
</script>

<!-- ─── Copyable command block snippet ────────────────────────────────────── -->
{#snippet cmdBlock(cmd: string, key: string)}
	<div class="group/cmd flex items-start gap-1.5 bg-black/[0.04] dark:bg-white/[0.06] rounded px-2.5 py-1.5 font-mono text-xs text-text leading-relaxed">
		<span class="flex-1 whitespace-pre-wrap break-all select-all">{cmd}</span>
		<button type="button" class="shrink-0 p-0.5 max-md:min-w-[44px] max-md:min-h-[44px] flex items-center justify-center text-text-muted hover:text-text opacity-100 md:opacity-0 md:group-hover/cmd:opacity-100 touch:opacity-100 transition-opacity cursor-pointer" title="Copy" aria-label="Copy command" onclick={() => handleCopy(cmd, key)}>
			{#if copiedKey === key}<Icon name="check" size={13} class="text-green-500" />{:else}<Icon name="copy" size={13} />{/if}
		</button>
	</div>
{/snippet}

<div class="flex items-center justify-between mb-3">
	<span class="text-xs text-text-muted font-medium uppercase tracking-wide font-brand">
		{instances.length} instance{instances.length !== 1 ? "s" : ""}
	</span>
	<button
		type="button"
		class="flex items-center gap-1.5 px-2.5 py-1 max-md:min-h-[44px] text-xs rounded border border-border text-text-muted hover:text-text hover:border-text-muted transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed font-brand"
		data-testid="scan-now-btn"
		disabled={scanInFlight}
		onclick={handleScanNow}
	>
		<Icon name="refresh-cw" size={12} class={scanInFlight ? "animate-spin" : ""} />
		{scanInFlight ? "Scanning..." : "Scan Now"}
	</button>
</div>

{#if scanResult && !scanInFlight}
	<div class="mb-3 text-xs text-text-muted bg-white/[0.04] rounded px-2.5 py-1.5 font-brand">
		{#if scanResult.discovered.length > 0}
			Found {scanResult.discovered.length} new instance{scanResult.discovered.length !== 1 ? "s" : ""} on port{scanResult.discovered.length !== 1 ? "s" : ""} {scanResult.discovered.join(", ")}.
		{:else if scanResult.lost.length > 0}
			{scanResult.lost.length} instance{scanResult.lost.length !== 1 ? "s" : ""} lost (port{scanResult.lost.length !== 1 ? "s" : ""} {scanResult.lost.join(", ")}).
		{:else if scanResult.active.length > 0}
			{scanResult.active.length} active instance{scanResult.active.length !== 1 ? "s" : ""} on port{scanResult.active.length !== 1 ? "s" : ""} {scanResult.active.join(", ")} (no changes).
		{:else}
			No active instances found.
		{/if}
	</div>
{/if}

{#if instances.length > 0}
	<div id="instance-settings-list" class="space-y-1 font-brand">
		{#each instances as inst}
			<div class="border border-border rounded-lg">
				<button class="flex items-center justify-between w-full px-3 py-2 max-md:min-h-[44px] text-left text-sm hover:bg-white/[0.03] cursor-pointer bg-transparent border-none" onclick={() => handleToggleInstance(inst.id)}>
					<div class="flex items-center gap-2 min-w-0">
						<span class={"w-2 h-2 rounded-full shrink-0 " + instanceStatusColor(inst.status)}></span>
						{#if renamingInstanceId === inst.id}
							<!-- svelte-ignore a11y_autofocus -->
							<input type="text" class="px-1.5 py-0.5 text-[16px] md:text-sm border border-accent rounded bg-bg text-text w-36" bind:value={renameValue} onkeydown={handleRenameKeydown} onclick={(e) => e.stopPropagation()} onfocusout={submitRename} autofocus />
						{:else}
							<span class="font-medium text-text truncate">{inst.name}</span>
						{/if}
						{#if !inst.managed}
							<span class="text-xs text-text-muted bg-white/[0.08] px-1.5 py-0.5 rounded-full">discovered</span>
						{/if}
					</div>
					<span class="text-text-muted text-xs shrink-0 ml-2">:{inst.port}</span>
				</button>
				{#if expandedInstanceId === inst.id}
					<div class="flex flex-wrap gap-2 px-3 py-2 border-t border-border">
						{#if inst.managed}
							<button class="px-3 py-1 max-md:min-h-[44px] text-xs rounded border border-border text-text hover:bg-white/[0.05] cursor-pointer bg-transparent" onclick={() => handleStart(inst.id)}>Start</button>
							<button class="px-3 py-1 max-md:min-h-[44px] text-xs rounded border border-border text-text hover:bg-white/[0.05] cursor-pointer bg-transparent" onclick={() => handleStop(inst.id)}>Stop</button>
						{/if}
						<button class="px-3 py-1 max-md:min-h-[44px] text-xs rounded border border-border text-accent hover:bg-accent/10 cursor-pointer bg-transparent" data-testid="rename-instance-btn" onclick={() => startRename(inst.id, inst.name)}>Rename</button>
						<button class="px-3 py-1 max-md:min-h-[44px] text-xs rounded border border-red-700 text-red-500 hover:bg-red-500/10 cursor-pointer bg-transparent" onclick={() => handleRemove(inst.id, inst.name)}>Remove</button>
					</div>
				{/if}
			</div>
		{/each}
	</div>
{/if}

{#if instances.length === 0}
	<div class="mt-2 space-y-2 font-brand">
		<p class="text-sm text-text-muted mb-3">No OpenCode instances detected. Start one from your terminal and it will appear here automatically.</p>
		<div class="border border-border rounded-lg overflow-hidden">
			<button type="button" class="flex items-center gap-2 w-full px-3 py-2.5 max-md:min-h-[44px] text-left text-sm font-medium text-text hover:bg-white/[0.03] cursor-pointer bg-transparent border-none" onclick={() => toggleScenario("direct")}>
				<Icon name={expandedScenario === "direct" ? "chevron-down" : "chevron-right"} size={14} class="text-text-muted shrink-0" />
				<span>Quick Start — Direct API Key</span>
			</button>
			{#if expandedScenario === "direct"}
				<div class="px-3 pb-3 space-y-2 border-t border-border pt-2.5">
					<p class="text-xs text-text-muted">1. Start an OpenCode server:</p>
					{@render cmdBlock("opencode serve --port 4098", "direct-1")}
					<p class="text-xs text-text-muted">2. Configure your provider:</p>
					{@render cmdBlock("opencode config set provider anthropic\nopencode config set anthropic.apiKey sk-ant-...", "direct-2")}
					<p class="text-xs text-text-muted italic">It will appear here automatically.</p>
				</div>
			{/if}
		</div>
		<div class="border border-border rounded-lg overflow-hidden">
			<button type="button" class="flex items-center gap-2 w-full px-3 py-2.5 max-md:min-h-[44px] text-left text-sm font-medium text-text hover:bg-white/[0.03] cursor-pointer bg-transparent border-none" onclick={() => toggleScenario("ccs")}>
				<Icon name={expandedScenario === "ccs" ? "chevron-down" : "chevron-right"} size={14} class="text-text-muted shrink-0" />
				<span>Multi-Provider — Via CCS</span>
				{#if ccsDetected}<Icon name="circle-check" size={14} class="text-green-500 ml-auto shrink-0" />{:else if proxyResult === null}<span class="text-xs text-text-muted animate-pulse ml-auto">detecting...</span>{/if}
			</button>
			{#if expandedScenario === "ccs"}
				<div class="px-3 pb-3 space-y-2 border-t border-border pt-2.5">
					<p class="text-xs text-text-muted">CCS manages OAuth tokens and API keys for 20+ providers.</p>
					{#if ccsDetected}
						<div class="flex items-center gap-1.5 text-xs text-green-400 bg-green-500/10 rounded px-2 py-1"><Icon name="circle-check" size={12} />CCS detected on port {proxyResult?.port ?? 8317}</div>
					{/if}
					<p class="text-xs text-text-muted">1. Install CCS:</p>
					{@render cmdBlock("npm install -g @anthropic-ai/ccs", "ccs-1")}
					<p class="text-xs text-text-muted">2. Authenticate:</p>
					{@render cmdBlock("ccs claude --auth", "ccs-2")}
					<p class="text-xs text-text-muted">3. Start proxy:</p>
					{@render cmdBlock("ccs cliproxy start", "ccs-3")}
					<p class="text-xs text-text-muted">4. Start OpenCode:</p>
					{@render cmdBlock('ANTHROPIC_API_KEY="ccs-internal-managed" \\\n  ANTHROPIC_BASE_URL="http://127.0.0.1:8317/api/provider/claude/v1" \\\n  opencode serve --port 4098', "ccs-4")}
				</div>
			{/if}
		</div>
		<div class="border border-border rounded-lg overflow-hidden">
			<button type="button" class="flex items-center gap-2 w-full px-3 py-2.5 max-md:min-h-[44px] text-left text-sm font-medium text-text hover:bg-white/[0.03] cursor-pointer bg-transparent border-none" onclick={() => toggleScenario("custom")}>
				<Icon name={expandedScenario === "custom" ? "chevron-down" : "chevron-right"} size={14} class="text-text-muted shrink-0" />
				<span>Custom Setup</span>
			</button>
			{#if expandedScenario === "custom"}
				<div class="px-3 pb-3 space-y-2 border-t border-border pt-2.5">
					<p class="text-xs text-text-muted">Configure with environment variables:</p>
					{@render cmdBlock("ANTHROPIC_API_KEY=sk-ant-... opencode serve --port 4098", "custom-1")}
				</div>
			{/if}
		</div>
		<div class="flex items-center justify-center gap-2 pt-2 text-xs text-text-muted">
			<span>Already started?</span>
			<button type="button" class="text-accent hover:text-accent font-medium cursor-pointer border-none bg-transparent" data-testid="scan-now-link" onclick={handleScanNow}>{scanInFlight ? "Scanning..." : "Scan Now"}</button>
		</div>
	</div>
{/if}
