<!-- ─── Mullvad Privacy Control Center ────────────────────────────────────── -->
<!-- Lazy-loaded fail-closed Mullvad VPN control panel mounted in both         -->
<!-- SettingsPanel ("Privacy" tab) and PrivacySheet (Section 2 drawer/expand). -->
<!-- Zero backdrop-filter inside scroll containers; >=44px touch targets;      -->
<!-- >=16px domain input floor for iPhone Safari portrait & landscape.         -->

<script lang="ts">
	import {
		addSessionMullvadDomain,
		clearSessionMullvadDomains,
		describeMullvadDiagnostic,
		fetchMullvadControlState,
		fetchSessionMullvadDomains,
		formatProviderLabel,
		mullvadControls,
		removeSessionMullvadDomain,
		resolveDiagnosticCode,
		updateMullvadSettings,
		validatePublicFqdnInput,
		verifyMullvadTunnelNow,
	} from "../../stores/mullvad-controls.svelte.js";
	import { slugState } from "../../stores/router.svelte.js";
	import { sessionState } from "../../stores/session.svelte.js";
	import { copyToClipboard } from "../../utils/clipboard.js";
	import Icon from "../shared/Icon.svelte";
	import {
		describeWebEgressMode,
		formatMullvadCheckedAge,
	} from "./privacy-model.js";

	let {
		surface = "settings",
		slug,
		sessionId,
		compact = false,
	}: {
		surface?: "chat" | "code" | "settings" | undefined;
		slug?: string | null | undefined;
		sessionId?: string | null | undefined;
		compact?: boolean | undefined;
	} = $props();

	const EXCERPT_BUDGETS = [2400, 4000, 6000] as const;
	const RESULT_LIMITS = [1, 2, 3, 4, 5] as const;

	const HOST_SETUP_SNIPPET = `# 1. Start OpenCode inside Bubblewrap (--unshare-net) with dedicated 0700 socket dir
export CONDUIT_SANDBOX_NO_NET=1
export CONDUIT_MULLVAD_MCP_SOCK="/run/user/$(id -u)/conduit-mullvad-mcp/mullvad-mcp.sock"
export CONDUIT_MULLVAD_MCP_PORT=8755
deploy/code/run-opencode.sh /path/to/workspace

# 2. Point Private Conduit daemon at the same socket & loopback search worker (0600 env file)
# CONDUIT_MULLVAD_SEARCH_URL=http://127.0.0.1:8754/
# CONDUIT_MULLVAD_SEARCH_TOKEN=<64-hex-token>
# CONDUIT_MULLVAD_MCP_SOCK=/run/user/<uid>/conduit-mullvad-mcp/mullvad-mcp.sock`;

	let domainInput = $state("");
	let copiedSetup = $state(false);
	let nowMs = $state(Date.now());

	const activeSlug = $derived(slug !== undefined ? slug : slugState.current);
	const activeSessionId = $derived(
		sessionId !== undefined ? sessionId : sessionState.currentId,
	);
	const showSessionDomains = $derived(
		surface !== "chat" && Boolean(activeSlug && activeSessionId),
	);

	const diagnosticCode = $derived(
		resolveDiagnosticCode(mullvadControls.posture),
	);
	const effectiveProvider = $derived(
		mullvadControls.posture?.provider ?? mullvadControls.capabilities.provider,
	);
	const diagnostic = $derived(
		describeMullvadDiagnostic(diagnosticCode, effectiveProvider),
	);
	const checkedAge = $derived(
		formatMullvadCheckedAge(mullvadControls.posture, nowMs),
	);
	const egressDesc = $derived(
		describeWebEgressMode(mullvadControls.capabilities.egressMode),
	);

	const cooldownRemainingSec = $derived(
		mullvadControls.cooldownUntil > nowMs
			? Math.ceil((mullvadControls.cooldownUntil - nowMs) / 1000)
			: 0,
	);

	const mcpToggleDisabled = $derived(
		mullvadControls.saving || !mullvadControls.capabilities.mcpSocketConfigured,
	);

	// Fetch live status when mounted
	$effect(() => {
		void fetchMullvadControlState();
	});

	// Fetch per-session allowed domains when in an active Code session
	$effect(() => {
		if (showSessionDomains && activeSlug && activeSessionId) {
			void fetchSessionMullvadDomains(activeSlug, activeSessionId);
		}
	});

	// Keep checked-age & verify cooldown countdown ticking cleanly
	$effect(() => {
		nowMs = Date.now();
		const id = setInterval(() => {
			nowMs = Date.now();
		}, 1_000);
		return () => clearInterval(id);
	});

	function handleVerifyNow() {
		void verifyMullvadTunnelNow();
	}

	function handleToggle(
		key: "interactiveChatEnabled" | "interactiveCodeEnabled" | "agentMcpEnabled",
	) {
		const next = !mullvadControls.settings[key];
		void updateMullvadSettings({ [key]: next });
	}

	function handleSelectBudget(chars: number) {
		if (mullvadControls.settings.codeMaxChars === chars) return;
		void updateMullvadSettings({ codeMaxChars: chars });
	}

	function handleSelectMaxResults(count: number) {
		if (mullvadControls.settings.maxResults === count) return;
		void updateMullvadSettings({ maxResults: count });
	}

	async function handleAddDomain(e: SubmitEvent) {
		e.preventDefault();
		if (!activeSlug || !activeSessionId) return;
		const validated = validatePublicFqdnInput(domainInput);
		if (!validated.ok) {
			mullvadControls.domainsError = validated.error;
			return;
		}
		const ok = await addSessionMullvadDomain(
			activeSlug,
			activeSessionId,
			validated.host,
		);
		if (ok) {
			domainInput = "";
		}
	}

	function handleRemoveDomain(host: string) {
		if (!activeSlug || !activeSessionId) return;
		void removeSessionMullvadDomain(activeSlug, activeSessionId, host);
	}

	function handleClearDomains() {
		if (!activeSlug || !activeSessionId) return;
		void clearSessionMullvadDomains(activeSlug, activeSessionId);
	}

	function handleCopySetupGuide() {
		copyToClipboard(HOST_SETUP_SNIPPET);
		copiedSetup = true;
		setTimeout(() => {
			copiedSetup = false;
		}, 1500);
	}

	function badgeToneClass(tone: "safe" | "caution" | "error" | "muted"): string {
		switch (tone) {
			case "safe":
				return "border-success/35 bg-success/12 text-success";
			case "caution":
				return "border-warning/40 bg-warning-bg text-warning";
			case "error":
				return "border-error/40 bg-error/15 text-error";
			default:
				return "border-border-subtle bg-bg-alt text-text-muted";
		}
	}
</script>

<div
	data-testid="mullvad-control-center"
	class="space-y-4 font-brand {compact ? 'text-xs' : 'text-sm'}"
>
	<!-- 1. Diagnostic Banner + 1-Tap Verify Tunnel Now -->
	<div
		data-testid="mullvad-diagnostic-banner"
		data-diagnostic-code={diagnosticCode}
		class="rounded-xl border p-3.5 space-y-2.5 {diagnostic.tone === 'error'
			? 'border-error/40 bg-error/10'
			: diagnostic.tone === 'safe'
				? 'border-success/35 bg-success/8'
				: 'border-border-subtle bg-bg-surface'}"
	>
		<div class="flex items-center justify-between gap-2 flex-wrap">
			<div class="flex items-center gap-2 min-w-0">
				<Icon
					name={diagnostic.tone === "safe"
						? "shield-check"
						: diagnostic.tone === "error"
							? "shield-alert"
							: "shield"}
					size={16}
					class={diagnostic.tone === "safe"
						? "text-success shrink-0"
						: diagnostic.tone === "error"
							? "text-error shrink-0"
							: "text-text-muted shrink-0"}
				/>
				<span class="font-semibold text-text">Mullvad VPN Privacy Control</span>
			</div>
			<span
				data-testid="mullvad-diagnostic-badge"
				class="inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium {badgeToneClass(diagnostic.tone)}"
			>
				{diagnostic.badge}
			</span>
		</div>

		<p class="text-xs text-text-secondary leading-relaxed">
			{diagnostic.summary}
		</p>
		<p class="text-xs text-text-muted leading-relaxed">
			{diagnostic.actionHint}
		</p>

		<div class="flex items-center justify-between gap-2 flex-wrap pt-1">
			<span data-testid="mullvad-checked-age" class="text-xs text-text-muted">
				{checkedAge}
			</span>
			<button
				type="button"
				data-testid="mullvad-verify-now-btn"
				disabled={mullvadControls.verifying || cooldownRemainingSec > 0}
				class="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-border bg-bg-surface px-3.5 py-2 text-xs font-medium text-text hover:bg-bg-alt cursor-pointer disabled:opacity-55 disabled:cursor-not-allowed transition-colors"
				onclick={handleVerifyNow}
			>
				<Icon
					name="refresh-cw"
					size={14}
					class={mullvadControls.verifying ? "icon-spin-inline text-accent" : "text-text-muted"}
				/>
				<span>
					{#if mullvadControls.verifying}
						Verifying tunnel…
					{:else if cooldownRemainingSec > 0}
						Verify Tunnel Now ({cooldownRemainingSec}s)
					{:else}
						Verify Tunnel Now
					{/if}
				</span>
			</button>
		</div>

		{#if mullvadControls.verifyFeedback}
			<p
				role="status"
				data-testid="mullvad-verify-feedback"
				class="rounded-lg border border-border-subtle bg-bg/60 px-2.5 py-1.5 text-xs text-text-secondary"
			>
				{mullvadControls.verifyFeedback}
			</p>
		{/if}
		{#if mullvadControls.error}
			<p
				role="alert"
				data-testid="mullvad-control-error"
				class="rounded-lg border border-error/35 bg-error/10 px-2.5 py-1.5 text-xs text-error"
			>
				{mullvadControls.error}
			</p>
		{/if}
	</div>

	<!-- 2. Live 5-Row Status Breakdown -->
	<div
		data-testid="mullvad-status-rows"
		class="rounded-xl border border-border-subtle bg-bg-surface divide-y divide-border-subtle text-xs"
	>
		<!-- Row 1: Tunnel Exit -->
		<div class="flex items-center justify-between gap-3 px-3.5 py-2.5">
			<span class="text-text-muted">Tunnel Exit</span>
			<span class="font-medium text-text text-right">
				{diagnostic.badge}
				{#if mullvadControls.posture?.configured}
					<span class="text-text-muted font-normal"> · {checkedAge}</span>
				{/if}
			</span>
		</div>

		<!-- Row 2: Search Backend -->
		<div class="flex items-center justify-between gap-3 px-3.5 py-2.5">
			<span class="text-text-muted">Search Backend</span>
			<span class="font-medium text-text text-right">
				{#if !mullvadControls.capabilities.workerConfigured}
					Not configured
				{:else}
					{formatProviderLabel(effectiveProvider)}
					<span
						class="font-normal {diagnosticCode === 'search_backend_failed'
							? 'text-error'
							: diagnosticCode === 'verified'
								? 'text-success'
								: 'text-text-muted'}"
					>
						· {diagnosticCode === "search_backend_failed"
							? "Failed"
							: diagnosticCode === "verified"
								? "Ready"
								: "Pending"}
					</span>
				{/if}
			</span>
		</div>

		<!-- Row 3: Interactive Research (Chat / Code) -->
		<div class="flex items-center justify-between gap-3 px-3.5 py-2.5">
			<span class="text-text-muted">Interactive Research</span>
			<span class="font-medium text-text text-right">
				Chat: {mullvadControls.settings.interactiveChatEnabled ? "On" : "Off"} · Code: {mullvadControls.settings.interactiveCodeEnabled ? "On" : "Off"}
			</span>
		</div>

		<!-- Row 4: Sandboxed Agent MCP -->
		<div class="flex items-center justify-between gap-3 px-3.5 py-2.5">
			<span class="text-text-muted">Sandboxed Agent MCP</span>
			<span class="font-medium text-text text-right">
				{#if !mullvadControls.capabilities.mcpSocketConfigured}
					Not configured on host
				{:else if !mullvadControls.settings.agentMcpEnabled}
					Disabled in app
				{:else if mullvadControls.capabilities.mcpRegisteredCount > 0}
					Active ({mullvadControls.capabilities.mcpRegisteredCount} connected)
				{:else if mullvadControls.capabilities.mcpServerRunning}
					Standby (awaiting OpenCode)
				{:else}
					Offline
				{/if}
			</span>
		</div>

		<!-- Row 5: Sandbox Net Mode -->
		<div class="flex items-center justify-between gap-3 px-3.5 py-2.5">
			<span class="text-text-muted">Sandbox Net Mode</span>
			<span
				class="font-medium text-right {egressDesc.tone === 'safe'
					? 'text-success'
					: 'text-warning'}"
			>
				{egressDesc.label}
			</span>
		</div>
	</div>

	<!-- 3. Runtime Surface Toggles -->
	<div class="space-y-2">
		<h4 class="text-xs font-semibold uppercase tracking-wide text-text-muted px-0.5">
			Runtime Research Controls
		</h4>

		<!-- Chat Private Research Switch -->
		<button
			type="button"
			role="switch"
			aria-checked={mullvadControls.settings.interactiveChatEnabled}
			data-testid="mullvad-toggle-chat"
			disabled={mullvadControls.saving}
			class="flex min-h-[44px] w-full items-center justify-between gap-3 rounded-xl border border-border-subtle bg-bg-surface px-3.5 py-2.5 text-left transition-colors cursor-pointer hover:bg-bg-alt disabled:opacity-60"
			onclick={() => handleToggle("interactiveChatEnabled")}
		>
			<div class="min-w-0">
				<div class="text-sm font-medium text-text">Chat Private Research</div>
				<div class="text-xs text-text-muted leading-snug mt-0.5">
					Allow manual Mullvad search &amp; page reads in Chat
				</div>
			</div>
			<span
				class="inline-flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 transition-colors {mullvadControls.settings.interactiveChatEnabled
					? 'bg-brand-b justify-end'
					: 'bg-border justify-start'}"
				aria-hidden="true"
			>
				<span class="h-5 w-5 rounded-full bg-bg shadow"></span>
			</span>
		</button>

		<!-- Code Private Research Switch -->
		<button
			type="button"
			role="switch"
			aria-checked={mullvadControls.settings.interactiveCodeEnabled}
			data-testid="mullvad-toggle-code"
			disabled={mullvadControls.saving}
			class="flex min-h-[44px] w-full items-center justify-between gap-3 rounded-xl border border-border-subtle bg-bg-surface px-3.5 py-2.5 text-left transition-colors cursor-pointer hover:bg-bg-alt disabled:opacity-60"
			onclick={() => handleToggle("interactiveCodeEnabled")}
		>
			<div class="min-w-0">
				<div class="text-sm font-medium text-text">Code Private Research</div>
				<div class="text-xs text-text-muted leading-snug mt-0.5">
					Allow user-reviewed Mullvad search &amp; excerpts in Code
				</div>
			</div>
			<span
				class="inline-flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 transition-colors {mullvadControls.settings.interactiveCodeEnabled
					? 'bg-brand-b justify-end'
					: 'bg-border justify-start'}"
				aria-hidden="true"
			>
				<span class="h-5 w-5 rounded-full bg-bg shadow"></span>
			</span>
		</button>

		<!-- Sandboxed Agent Mullvad MCP Switch -->
		<button
			type="button"
			role="switch"
			aria-checked={mullvadControls.capabilities.mcpSocketConfigured && mullvadControls.settings.agentMcpEnabled}
			data-testid="mullvad-toggle-agent-mcp"
			disabled={mcpToggleDisabled}
			class="flex min-h-[44px] w-full items-center justify-between gap-3 rounded-xl border border-border-subtle bg-bg-surface px-3.5 py-2.5 text-left transition-colors cursor-pointer hover:bg-bg-alt disabled:opacity-60 disabled:cursor-not-allowed"
			onclick={() => handleToggle("agentMcpEnabled")}
		>
			<div class="min-w-0">
				<div class="text-sm font-medium text-text">Agent Mullvad MCP</div>
				<div class="text-xs text-text-muted leading-snug mt-0.5">
					{#if mullvadControls.capabilities.mcpSocketConfigured}
						Live connect/disconnect of sandboxed <code class="font-mono text-[11px]">private_mullvad</code> tools (no OpenCode restart)
					{:else}
						Host MCP socket not configured — see Host Setup Guide below to enable <code class="font-mono text-[11px]">CONDUIT_MULLVAD_MCP_SOCK</code>
					{/if}
				</div>
			</div>
			<span
				class="inline-flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 transition-colors {mullvadControls.capabilities.mcpSocketConfigured && mullvadControls.settings.agentMcpEnabled
					? 'bg-brand-b justify-end'
					: 'bg-border justify-start'}"
				aria-hidden="true"
			>
				<span class="h-5 w-5 rounded-full bg-bg shadow"></span>
			</span>
		</button>
	</div>

	<!-- 4. Code Excerpt Budget & Max Search Results -->
	<div class="rounded-xl border border-border-subtle bg-bg-surface p-3.5 space-y-3">
		<div class="space-y-1.5">
			<div class="flex items-center justify-between gap-2">
				<span class="text-xs font-medium text-text">Code Excerpt Budget</span>
				<span class="text-xs text-text-muted">{mullvadControls.settings.codeMaxChars} chars</span>
			</div>
			<div class="grid grid-cols-3 gap-2" role="group" aria-label="Code excerpt budget">
				{#each EXCERPT_BUDGETS as chars}
					<button
						type="button"
						data-testid={`mullvad-budget-${chars}`}
						aria-pressed={mullvadControls.settings.codeMaxChars === chars}
						disabled={mullvadControls.saving}
						class="min-h-[44px] rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer disabled:opacity-60 {mullvadControls.settings.codeMaxChars === chars
							? 'border-accent bg-accent/15 text-text'
							: 'border-border-subtle bg-bg text-text-muted hover:text-text hover:bg-bg-alt'}"
						onclick={() => handleSelectBudget(chars)}
					>
						{chars.toLocaleString()}
					</button>
				{/each}
			</div>
		</div>

		<div class="space-y-1.5 border-t border-border-subtle pt-3">
			<div class="flex items-center justify-between gap-2">
				<span class="text-xs font-medium text-text">Max Search Results</span>
				<span class="text-xs text-text-muted">{mullvadControls.settings.maxResults} per query</span>
			</div>
			<div class="grid grid-cols-5 gap-1.5" role="group" aria-label="Max search results">
				{#each RESULT_LIMITS as count}
					<button
						type="button"
						data-testid={`mullvad-max-results-${count}`}
						aria-pressed={mullvadControls.settings.maxResults === count}
						disabled={mullvadControls.saving}
						class="min-h-[44px] rounded-lg border px-2 py-1.5 text-xs font-medium transition-colors cursor-pointer disabled:opacity-60 {mullvadControls.settings.maxResults === count
							? 'border-accent bg-accent/15 text-text'
							: 'border-border-subtle bg-bg text-text-muted hover:text-text hover:bg-bg-alt'}"
						onclick={() => handleSelectMaxResults(count)}
					>
						{count}
					</button>
				{/each}
			</div>
		</div>
	</div>

	<!-- 5. Active-Session Allowed Fetch Domains (Code surface with active session) -->
	{#if showSessionDomains}
		<div
			data-testid="mullvad-session-domains"
			class="rounded-xl border border-border-subtle bg-bg-surface p-3.5 space-y-3"
		>
			<div class="flex items-center justify-between gap-2 flex-wrap">
				<div class="min-w-0">
					<h4 class="text-xs font-semibold uppercase tracking-wide text-text-muted">
						Session Allowed Fetch Domains
					</h4>
					<p class="text-xs text-text-muted mt-0.5 leading-snug">
						Auto-approves <code class="font-mono text-[11px]">private_web_fetch</code> for listed public FQDNs in this session. Unlisted domains still ask once.
					</p>
				</div>
				{#if mullvadControls.domains.length > 0}
					<button
						type="button"
						data-testid="mullvad-domain-clear-btn"
						disabled={mullvadControls.domainsSaving}
						class="min-h-[44px] shrink-0 rounded-lg border border-error/35 bg-error/10 px-3 py-1.5 text-xs font-medium text-error hover:bg-error/15 cursor-pointer disabled:opacity-55"
						onclick={handleClearDomains}
					>
						Clear All
					</button>
				{/if}
			</div>

			<form class="flex items-center gap-2" onsubmit={handleAddDomain}>
				<input
					type="text"
					data-testid="mullvad-domain-input"
					aria-label="Add allowed public domain"
					placeholder="docs.svelte.dev"
					autocomplete="off"
					autocapitalize="off"
					spellcheck="false"
					bind:value={domainInput}
					oninput={() => {
						if (mullvadControls.domainsError) {
							mullvadControls.domainsError = null;
						}
					}}
					class="min-h-[44px] flex-1 min-w-0 rounded-xl border border-border bg-bg px-3 py-2 text-base text-text placeholder:text-text-dimmer focus:outline-none focus:border-accent"
				/>
				<button
					type="submit"
					data-testid="mullvad-domain-add-btn"
					disabled={mullvadControls.domainsSaving}
					class="min-h-[44px] min-w-[44px] shrink-0 rounded-xl border border-accent/40 bg-accent/15 px-4 py-2 text-xs font-semibold text-text hover:bg-accent/25 cursor-pointer disabled:opacity-55"
				>
					Add
				</button>
			</form>

			{#if mullvadControls.domainsError}
				<p
					role="alert"
					data-testid="mullvad-domain-error"
					class="rounded-lg border border-error/35 bg-error/10 px-2.5 py-1.5 text-xs text-error"
				>
					{mullvadControls.domainsError}
				</p>
			{/if}

			{#if mullvadControls.domainsLoading}
				<p class="text-xs text-text-muted">Loading allowed domains…</p>
			{:else if mullvadControls.domains.length === 0}
				<p data-testid="mullvad-domain-empty" class="text-xs text-text-muted">
					No session fetch domains pre-approved. Every agent page fetch will prompt for approval.
				</p>
			{:else}
				<ul
					data-testid="mullvad-domain-list"
					class="flex flex-wrap gap-2 list-none p-0 m-0"
				>
					{#each mullvadControls.domains as host (host)}
						<li
							class="inline-flex items-center gap-1 rounded-full border border-border bg-bg pl-3 pr-1 text-xs text-text"
						>
							<span class="font-mono">{host}</span>
							<button
								type="button"
								data-testid="mullvad-domain-remove"
								aria-label={`Remove ${host}`}
								disabled={mullvadControls.domainsSaving}
								class="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-text-muted hover:text-error hover:bg-error/10 cursor-pointer border-none bg-transparent disabled:opacity-50"
								onclick={() => handleRemoveDomain(host)}
							>
								<Icon name="x" size={14} />
							</button>
						</li>
					{/each}
				</ul>
			{/if}
		</div>
	{/if}

	<!-- 6. Collapsible Read-Only Host Setup Guide (Secret-Free) -->
	<details
		data-testid="mullvad-host-setup-guide"
		class="rounded-xl border border-border-subtle bg-bg-surface p-3.5"
	>
		<summary class="flex min-h-[44px] items-center justify-between gap-2 cursor-pointer select-none text-xs font-semibold text-text list-none">
			<span class="flex items-center gap-2">
				<Icon name="terminal" size={14} class="text-text-muted shrink-0" />
				<span>Host Setup Guide (Read-Only)</span>
			</span>
			<Icon name="chevron-down" size={14} class="text-text-muted shrink-0" />
		</summary>
		<div class="mt-3 space-y-2.5 border-t border-border-subtle pt-3 text-xs text-text-secondary">
			<p class="leading-relaxed">
				WireGuard keys, worker tokens, Bubblewrap network flags, and MCP socket paths stay host-only and are never exposed or edited from the browser.
			</p>
			<ul class="list-disc pl-4 space-y-1 text-text-muted">
				<li>
					Run OpenCode with <code class="font-mono text-text">CONDUIT_SANDBOX_NO_NET=1</code> via <code class="font-mono text-text">deploy/code/run-opencode.sh</code>.
				</li>
				<li>
					Place <code class="font-mono text-text">CONDUIT_MULLVAD_MCP_SOCK</code> inside a dedicated <code class="font-mono text-text">0700</code> directory (e.g. <code class="font-mono text-text">/run/user/$UID/conduit-mullvad-mcp/mullvad-mcp.sock</code>) so OpenCode and Daemon can start in any order.
				</li>
				<li>
					Keep Testing and Production env files (<code class="font-mono text-text">0600</code>) aligned with matching search worker URL/token and optional MCP socket path.
				</li>
			</ul>
			<pre class="overflow-x-auto rounded-lg border border-border-subtle bg-bg p-2.5 font-mono text-[11px] leading-relaxed text-text select-all">{HOST_SETUP_SNIPPET}</pre>
			<button
				type="button"
				data-testid="mullvad-copy-setup-btn"
				class="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-border bg-bg px-3 py-1.5 text-xs font-medium text-text hover:bg-bg-alt cursor-pointer"
				onclick={handleCopySetupGuide}
			>
				<Icon name={copiedSetup ? "check" : "copy"} size={13} />
				<span>{copiedSetup ? "Copied setup commands" : "Copy setup commands"}</span>
			</button>
		</div>
	</details>
</div>
