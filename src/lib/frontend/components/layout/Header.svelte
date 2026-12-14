<!-- ─── Header ──────────────────────────────────────────────────────────────── -->
<!-- Fixed header bar with project name, status indicators, and action buttons. -->
<!-- Settings, notification, and terminal buttons live in the sidebar footer. -->

<script lang="ts">
	import { onMount } from "svelte";
	import AlertsButton from "../shared/AlertsButton.svelte";
	import Icon from "../shared/Icon.svelte";
	import {
		discoveryState,
		getCurrentProviderLocality,
		isCurrentSessionReadOnly,
		refreshSandboxPosture,
		toggleReadOnlyMode,
	} from "../../stores/discovery.svelte.js";
	import { sessionState } from "../../stores/session.svelte.js";
	import {
		uiState,
		expandSidebar,
		openMobileSidebar,
	} from "../../stores/ui.svelte.js";
	import { wsState, wsSend } from "../../stores/ws.svelte.js";
	import { terminalState, togglePanel as toggleTerminalPanel } from "../../stores/terminal.svelte.js";
	import { getCurrentSlug, navigate } from "../../stores/router.svelte.js";
	import { projectState } from "../../stores/project.svelte.js";
	import {
		instanceState,
		getInstanceById,
		instanceStatusColor,
	} from "../../stores/instance.svelte.js";
	import { featureFlags } from "../../stores/feature-flags.svelte.js";
	import { formatLocalityLabel } from "../../utils/provider-locality.js";

	onMount(() => {
		void refreshSandboxPosture();
	});

	// ─── Derived state ─────────────────────────────────────────────────────────

	const sandboxPosture = $derived(discoveryState.sandboxPosture);
	const isReadOnly = $derived(isCurrentSessionReadOnly());
	const activeLocalityLabel = $derived.by(() => {
		if (!discoveryState.currentProviderId && !discoveryState.currentModelId) {
			return "";
		}
		return formatLocalityLabel(getCurrentProviderLocality());
	});

	const statusTitle = $derived(wsState.statusText || "Connecting");
	const statusClass = $derived.by(() => {
		switch (wsState.status) {
			case "connected":
				return "bg-success";
			case "processing":
				return "bg-success animate-[pulse-dot_1.2s_ease-in-out_infinite]";
			case "error":
				return "bg-error";
			case "disconnected":
			case "":
				return "bg-text-muted";
		}
	});
	const showClientBadge = $derived(uiState.clientCount > 1);

	const currentInstance = $derived.by(() => {
		if (instanceState.instances.length <= 1) return undefined;
		const slug = getCurrentSlug();
		const project = slug
			? projectState.projects.find((p) => p.slug === slug)
			: undefined;
		if (project?.instanceId) {
			return getInstanceById(project.instanceId);
		}
		return undefined;
	});

	// ─── Local state ──────────────────────────────────────────────────────────

	let instanceSelectorOpen = $state(false);
	let moreMenuOpen = $state(false);
	let moreMenuWrap: HTMLDivElement | undefined = $state();

	$effect(() => {
		if (!moreMenuOpen) return;
		const onPointerDown = (event: MouseEvent) => {
			if (moreMenuWrap && !moreMenuWrap.contains(event.target as Node)) {
				moreMenuOpen = false;
			}
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				moreMenuOpen = false;
			}
		};
		document.addEventListener("mousedown", onPointerDown);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("mousedown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown);
		};
	});

	// ─── Handlers ──────────────────────────────────────────────────────────────

	function handleHamburger() {
		openMobileSidebar();
	}

	function handleExpandSidebar() {
		expandSidebar();
	}

	function handleChatNav(e: MouseEvent) {
		if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0) {
			e.preventDefault();
			navigate("/chat");
		}
	}

	function handleQrShare() {
		moreMenuOpen = false;
		window.dispatchEvent(new CustomEvent("qr:show"));
	}

	function handleVcsToggle() {
		moreMenuOpen = false;
		window.dispatchEvent(new CustomEvent("vcs:toggle"));
	}

	function handleDebugToggle() {
		moreMenuOpen = false;
		window.dispatchEvent(new CustomEvent("debug:toggle"));
	}

	function handleToggleInstanceSelector() {
		instanceSelectorOpen = !instanceSelectorOpen;
	}

	function handleSelectInstance(instanceId: string) {
		instanceSelectorOpen = false;
		moreMenuOpen = false;
		// Rebind the current project to the selected instance
		const slug = getCurrentSlug();
		if (slug) {
			wsSend({ type: "set_project_instance", slug, instanceId });
		}
	}

	function handleManageInstances() {
		instanceSelectorOpen = false;
		moreMenuOpen = false;
		window.dispatchEvent(new CustomEvent("settings:open", { detail: { tab: "instances" } }));
	}

	function handleTerminalToggle() {
		const wasOpen = terminalState.panelOpen;
		toggleTerminalPanel(wsSend);
		// On mobile: maximize terminal so it doesn't clash with chat content
		if (!wasOpen && window.innerWidth <= 768) {
			window.dispatchEvent(new CustomEvent("terminal:mobile-maximize"));
		}
	}
</script>

<div
	id="header"
	class="flex items-center justify-between min-h-[48px] shrink-0 gap-1.5 md:gap-2 pt-[calc(env(safe-area-inset-top,0px)+0.5rem)] md:pt-[calc(env(safe-area-inset-top,0px)+0.75rem)] pl-[calc(env(safe-area-inset-left,0px)+0.5rem)] md:pl-[calc(env(safe-area-inset-left,0px)+1.25rem)] pr-[calc(env(safe-area-inset-right,0px)+0.5rem)] md:pr-[calc(env(safe-area-inset-right,0px)+1.25rem)] pb-2 md:pb-3"
>
	<!-- Left section: hamburger/expand + project name + status dot -->
	<div id="header-left" class="flex items-center gap-1.5 md:gap-2 min-w-0 flex-1">
		<button
			id="sidebar-expand-btn"
			class="header-icon-btn"
			class:hidden={!uiState.sidebarCollapsed}
			title="Open sidebar"
			onclick={handleExpandSidebar}
		>
			<Icon name="panel-left-open" size={15} />
		</button>
		<button
			id="hamburger-btn"
			class="header-icon-btn hidden max-md:min-h-[44px] max-md:min-w-[44px]"
			title="Menu"
			onclick={handleHamburger}
		>
			<Icon name="menu" size={15} />
		</button>
		<div id="header-project-scroll" class="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap max-md:flex max-md:items-center">
			<h1 id="project-name" class="text-lg max-md:text-sm max-md:pr-0 font-semibold tracking-[0.08em] font-brand truncate">
				<span class="header-project-inner inline-block md:pr-[3em] max-md:pr-0">{getCurrentSlug() ?? "conduit"}</span>
			</h1>
		</div>
		<!-- Status dot -->
		<span
			id="status"
			class="status-dot w-[7px] h-[7px] rounded-full shrink-0 {statusClass}"
			title={statusTitle}
		></span>
		{#if currentInstance}
			<div class="relative hidden md:block shrink-0">
				<button
					class="inline-flex items-center gap-1 ml-1 px-1.5 py-0.5 rounded text-xs font-medium text-text-muted bg-black/[0.06] hover:bg-black/[0.1] cursor-pointer"
					title="{currentInstance.name} ({currentInstance.status})"
					data-testid="instance-badge"
					onclick={handleToggleInstanceSelector}
				>
					<span
						class={"w-1.5 h-1.5 rounded-full shrink-0 " +
							instanceStatusColor(currentInstance.status)}
						data-testid="instance-status-dot"
					></span>
					{currentInstance.name}
				</button>
				{#if instanceSelectorOpen}
					<div
						id="instance-selector-dropdown"
						class="absolute top-full left-0 mt-1 min-w-[180px] rounded-md border border-border bg-bg shadow-lg z-50 py-1 text-xs"
					>
						{#each instanceState.instances as inst}
							<button
								class="flex items-center gap-2 w-full px-3 py-1.5 text-left hover:bg-black/[0.06] text-text"
								onclick={() => handleSelectInstance(inst.id)}
							>
								<span
									class={"w-1.5 h-1.5 rounded-full shrink-0 " +
										instanceStatusColor(inst.status)}
									data-testid="instance-status-dot"
								></span>
								{inst.name}
							</button>
						{/each}
						<div class="border-t border-border mt-1 pt-1">
							<button
								class="w-full px-3 py-1.5 text-left text-text-muted hover:bg-black/[0.06]"
								onclick={handleManageInstances}
							>
								Manage Instances
							</button>
						</div>
					</div>
				{/if}
			</div>
		{/if}
		{#if sandboxPosture}
			<span
				data-testid="header-sandbox-badge"
				class="hidden md:inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-medium shrink-0 {sandboxPosture.sandboxed ? 'border-success/40 bg-success/10 text-success' : 'border-border bg-bg-surface text-text-muted'}"
				title={sandboxPosture.sandboxed
					? `Bubblewrap sandbox active${sandboxPosture.networkIsolated ? ' (network isolated)' : ''}`
					: "Running on host user environment (opt-in bwrap available via deploy/code/run-opencode.sh)"}
			>
				{sandboxPosture.sandboxed ? "bwrap" : "Host"}
			</span>
		{/if}
		{#if isReadOnly}
			<button
				type="button"
				data-testid="header-readonly-badge"
				class="hidden md:inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-warning/40 bg-warning-bg text-[10px] font-medium text-warning cursor-pointer shrink-0 hover:opacity-85"
				title="Read-Only / Plan safety mode active — click to exit Read-Only mode"
				onclick={() => toggleReadOnlyMode(wsSend, sessionState.currentId ?? undefined)}
			>
				Read-Only
			</button>
		{/if}
	</div>

	<!-- Right section: mode switcher, primary controls, desktop extras, mobile overflow -->
	<div
		id="header-right"
		class="flex items-center gap-1 md:gap-1.5 shrink-0 text-xs text-text-muted"
	>
		<!-- Unified segmented Chat | Code SPA switcher -->
		<nav
			aria-label="Conduit modes"
			class="flex shrink-0 items-center gap-0.5 rounded-lg border border-border-subtle bg-bg-surface p-0.5 text-xs md:text-sm"
		>
			<a
				href="/chat"
				onclick={handleChatNav}
				class="rounded-md px-2 md:px-2.5 py-1 text-text-muted no-underline transition-colors hover:text-text"
			>
				Chat
			</a>
			<span
				aria-current="page"
				class="rounded-md bg-bg-alt px-2 md:px-2.5 py-1 font-semibold text-text"
			>
				Code
			</span>
		</nav>

		<!-- Debug panel toggle (desktop only; available in mobile overflow menu) -->
		{#if featureFlags.debug}
			<div id="debug-menu-wrap" class="hidden md:block">
				<button
					id="debug-btn"
					class="header-icon-btn"
					title="Toggle debug panel"
					onclick={handleDebugToggle}
				>
					<Icon name="bug" size={15} />
				</button>
			</div>
		{/if}

		<!-- Terminal (always top-level for E2E & quick access) -->
		<button
			id="header-terminal-btn"
			class="header-icon-btn max-md:min-h-[44px] max-md:min-w-[44px]"
			title="Toggle terminal"
			onclick={handleTerminalToggle}
		>
			<Icon name="square-terminal" size={15} />
		</button>

		<!-- Changes (VCS) — desktop top-level, mobile overflow -->
		<button
			id="header-vcs-btn"
			class="header-icon-btn hidden md:inline-flex"
			title="Review run"
			aria-label="Review run"
			onclick={handleVcsToggle}
		>
			<Icon name="git-fork" size={15} />
		</button>

		<!-- Alerts (always top-level for 1-tap workspace privacy cover, matching ChatHeaderBar) -->
		<AlertsButton />

		<!-- Settings — desktop top-level, mobile overflow -->
		<button
			id="header-settings-btn"
			class="header-icon-btn hidden md:inline-flex"
			title="Settings"
			onclick={() => window.dispatchEvent(new CustomEvent("settings:open"))}
		>
			<Icon name="settings" size={15} />
		</button>

		<!-- QR share button — desktop top-level, mobile overflow -->
		<button
			id="qr-btn"
			class="header-icon-btn hidden md:inline-flex"
			title="Share"
			onclick={handleQrShare}
		>
			<Icon name="share" size={15} />
		</button>

		<!-- Client count badge — desktop top-level, mobile overflow -->
		<span
			id="client-count-badge"
			class="client-count-badge items-center justify-center min-w-[18px] h-[18px] px-[5px] rounded-[9px] bg-accent text-bg text-xs font-semibold leading-none shrink-0 {showClientBadge ? 'hidden md:inline-flex' : 'hidden'}"
		>
			{uiState.clientCount}
		</span>

		<!-- Mobile overflow menu (⋯) -->
		<div bind:this={moreMenuWrap} class="relative md:hidden">
			<button
				id="header-more-btn"
				type="button"
				class="header-icon-btn max-md:min-h-[44px] max-md:min-w-[44px]"
				aria-label="More workspace actions"
				aria-expanded={moreMenuOpen}
				title="More workspace actions"
				onclick={() => {
					moreMenuOpen = !moreMenuOpen;
				}}
			>
				<Icon name="ellipsis" size={16} />
			</button>

			{#if moreMenuOpen}
				<div
					class="absolute right-0 top-full z-40 mt-1.5 w-60 max-w-[calc(100vw-1rem)] space-y-1 rounded-xl border border-border bg-bg-surface p-2 text-sm shadow-xl"
					role="menu"
					aria-label="Workspace actions"
				>
					<button
						type="button"
						role="menuitem"
						class="flex min-h-[44px] w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm text-text hover:bg-bg-alt"
						onclick={handleVcsToggle}
					>
						<Icon name="git-fork" size={16} class="text-text-muted shrink-0" />
						<span>Review changes (VCS)</span>
					</button>
					<button
						type="button"
						role="menuitem"
						class="flex min-h-[44px] w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm text-text hover:bg-bg-alt"
						onclick={() => {
							moreMenuOpen = false;
							window.dispatchEvent(new CustomEvent("settings:open"));
						}}
					>
						<Icon name="settings" size={16} class="text-text-muted shrink-0" />
						<span>Settings</span>
					</button>
					<button
						type="button"
						role="menuitem"
						class="flex min-h-[44px] w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm text-text hover:bg-bg-alt"
						onclick={handleQrShare}
					>
						<Icon name="share" size={16} class="text-text-muted shrink-0" />
						<span>Share / QR code</span>
					</button>
					{#if featureFlags.debug}
						<button
							type="button"
							role="menuitem"
							class="flex min-h-[44px] w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm text-text hover:bg-bg-alt"
							onclick={handleDebugToggle}
						>
							<Icon name="bug" size={16} class="text-text-muted shrink-0" />
							<span>Toggle debug panel</span>
						</button>
					{/if}
					{#if instanceState.instances.length > 1}
						<div class="border-t border-border-subtle pt-1.5 mt-1">
							<div class="px-3 py-1 text-xs font-medium text-text-muted">
								Switch instance
							</div>
							{#each instanceState.instances as inst (inst.id)}
								<button
									type="button"
									role="menuitem"
									class="flex min-h-[44px] w-full items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-sm text-text hover:bg-bg-alt"
									onclick={() => handleSelectInstance(inst.id)}
								>
									<span class="flex items-center gap-2 min-w-0">
										<span
											class={"w-2 h-2 rounded-full shrink-0 " +
												instanceStatusColor(inst.status)}
										></span>
										<span class="truncate">{inst.name}</span>
									</span>
									{#if currentInstance?.id === inst.id}
										<Icon name="check" size={14} class="text-accent shrink-0" />
									{/if}
								</button>
							{/each}
							<button
								type="button"
								role="menuitem"
								class="flex min-h-[44px] w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-text-muted hover:bg-bg-alt hover:text-text"
								onclick={handleManageInstances}
							>
								Manage Instances
							</button>
						</div>
					{/if}
					<button
						type="button"
						role="menuitem"
						class="flex min-h-[44px] w-full items-center justify-between gap-2.5 rounded-lg px-3 py-2 text-left text-sm text-text hover:bg-bg-alt"
						onclick={() => {
							toggleReadOnlyMode(wsSend, sessionState.currentId ?? undefined);
							moreMenuOpen = false;
						}}
					>
						<span class="flex items-center gap-2.5">
							<Icon name="shield" size={16} class={isReadOnly ? "text-warning shrink-0" : "text-text-muted shrink-0"} />
							<span>Read-Only / Plan</span>
						</span>
						{#if isReadOnly}
							<span class="rounded bg-warning-bg px-1.5 py-0.5 text-xs font-medium text-warning">On</span>
						{/if}
					</button>
					{#if sandboxPosture || activeLocalityLabel}
						<div class="border-t border-border-subtle pt-1.5 mt-1 px-3 py-1.5 text-xs text-text-muted flex flex-wrap items-center gap-1.5">
							{#if sandboxPosture}
								<span class="rounded border px-1.5 py-0.5 {sandboxPosture.sandboxed ? 'border-success/40 text-success' : 'border-border text-text-muted'}">
									Runtime: {sandboxPosture.sandboxed ? "bwrap" : "Host"}
								</span>
							{/if}
							{#if activeLocalityLabel}
								<span class="rounded border border-border px-1.5 py-0.5 text-text-muted">
									Model: {activeLocalityLabel}
								</span>
							{/if}
						</div>
					{/if}
					{#if showClientBadge}
						<div class="border-t border-border-subtle pt-1.5 mt-1 px-3 py-1.5 text-xs text-text-muted">
							{uiState.clientCount} active clients
						</div>
					{/if}
				</div>
			{/if}
		</div>
	</div>
</div>
