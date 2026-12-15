<!-- ─── Settings Panel ────────────────────────────────────────────────────── -->
<!-- Modal settings panel shell with tabbed navigation across domain tabs. -->

<script lang="ts">
	import type { Component } from "svelte";
	import {
		featureFlags,
		toggleFeature,
	} from "../../stores/feature-flags.svelte.js";
	import { requestMcp } from "../../stores/mcp.svelte.js";
	import { requestServerInfo } from "../../stores/server-info.svelte.js";
	import { uiState } from "../../stores/ui.svelte.js";
	import { wsSend } from "../../stores/ws.svelte.js";
	import Icon from "../shared/Icon.svelte";
	import ToggleSetting from "../shared/ToggleSetting.svelte";
	import SettingsAppearanceTab from "./settings/SettingsAppearanceTab.svelte";
	import SettingsMcpTab from "./settings/SettingsMcpTab.svelte";
	import SettingsNotificationsTab from "./settings/SettingsNotificationsTab.svelte";
	import SettingsServerTab from "./settings/SettingsServerTab.svelte";

	type SettingsTabId = "notifications" | "appearance" | "privacy" | "advanced";

	let {
		visible = false,
		initialTab = "notifications",
		onClose,
	}: { visible: boolean; initialTab?: string; onClose?: () => void } = $props();

	function normalizeTab(tab: string | undefined): SettingsTabId {
		if (tab === "appearance") return "appearance";
		if (tab === "privacy" || tab === "mullvad") return "privacy";
		if (tab === "advanced" || tab === "server" || tab === "mcp" || tab === "debug") {
			return "advanced";
		}
		return "notifications";
	}

	let activeTab = $state<SettingsTabId>("notifications");
	let dialogEl: HTMLDialogElement | undefined = $state();
	let previouslyFocused: HTMLElement | null = null;
	let MullvadControlCenterComp = $state.raw<Component<{
		surface?: "chat" | "code" | "settings";
		compact?: boolean;
	}> | null>(null);

	const TABS = [
		{ id: "notifications", label: "Alerts" },
		{ id: "appearance", label: "Theme" },
		{ id: "privacy", label: "Privacy" },
		{ id: "advanced", label: "Advanced" },
	] as const;

	$effect(() => {
		if (visible) {
			activeTab = normalizeTab(initialTab);
		}
	});

	$effect(() => {
		const el = dialogEl;
		if (!el) return;
		if (visible) {
			if (!el.open) {
				previouslyFocused =
					document.activeElement instanceof HTMLElement
						? document.activeElement
						: null;
				if (typeof el.showModal === "function") {
					el.showModal();
				} else {
					el.setAttribute("open", "");
				}
			}
		} else if (el.open) {
			if (typeof el.close === "function") {
				el.close();
			} else {
				el.removeAttribute("open");
			}
			previouslyFocused?.focus();
			previouslyFocused = null;
		}
	});

	// Lazily load server & MCP status on Advanced tab, and MullvadControlCenter on Privacy tab.
	$effect(() => {
		if (!visible) return;
		if (activeTab === "advanced") {
			requestServerInfo(wsSend);
			requestMcp(wsSend);
		} else if (activeTab === "privacy" && !MullvadControlCenterComp) {
			void import("../privacy/MullvadControlCenter.svelte").then((m) => {
				MullvadControlCenterComp = m.default;
			});
		}
	});

	function handleDialogCancel(e: Event) {
		e.preventDefault();
		if (uiState.confirmDialog) return;
		onClose?.();
	}

	function handleBackdropClick(e: MouseEvent) {
		if (e.target === dialogEl && !uiState.confirmDialog) {
			onClose?.();
		}
	}

	function handleKeydown(e: KeyboardEvent) {
		if (e.defaultPrevented || uiState.confirmDialog) return;
		if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			onClose?.();
		}
	}
</script>

{#if visible}
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
	<dialog
		bind:this={dialogEl}
		id="settings-panel"
		aria-modal="true"
		aria-labelledby="settings-panel-title"
		oncancel={handleDialogCancel}
		onkeydown={handleKeydown}
		onclick={handleBackdropClick}
		class="glass-dialog fixed m-auto max-w-lg w-[calc(100%-2rem)] max-h-[82dvh] overflow-hidden rounded-2xl p-0 max-md:inset-0 max-md:m-0 max-md:w-full max-md:max-w-none max-md:h-dvh max-md:max-h-none max-md:rounded-none max-md:border-0"
	>
		<div class="flex flex-col max-h-[82dvh] max-md:h-dvh max-md:max-h-none">
			<!-- Header -->
			<div
				class="flex items-center justify-between px-5 py-3 border-b border-border-subtle shrink-0"
				style="padding-top: calc(env(safe-area-inset-top, 0px) + 0.75rem); padding-left: calc(env(safe-area-inset-left, 0px) + 1.25rem); padding-right: calc(env(safe-area-inset-right, 0px) + 1.25rem);"
			>
				<h2 id="settings-panel-title" class="text-lg font-semibold text-text font-brand">Settings</h2>
				<button
					type="button"
					aria-label="Close settings"
					class="min-w-[44px] min-h-[44px] -mr-2 rounded-lg text-text-muted hover:text-text hover:bg-[rgba(var(--overlay-rgb),0.06)] flex items-center justify-center cursor-pointer border-none bg-transparent transition-colors"
					onclick={() => onClose?.()}
				>
					<Icon name="x" size={18} />
				</button>
			</div>

			<!-- Tabs -->
			<div
				role="tablist"
				aria-label="Settings sections"
				class="flex border-b border-border-subtle px-5 gap-1 font-brand overflow-x-auto [scrollbar-width:none] shrink-0"
				style="padding-left: calc(env(safe-area-inset-left, 0px) + 1.25rem); padding-right: calc(env(safe-area-inset-right, 0px) + 1.25rem);"
			>
				{#each TABS as tab}
					<button
						type="button"
						role="tab"
						aria-selected={activeTab === tab.id}
						class="px-3.5 min-h-[44px] text-sm font-medium -mb-px transition-colors cursor-pointer bg-transparent shrink-0 whitespace-nowrap border-x-0 border-t-0 border-b-2 {activeTab === tab.id ? 'border-accent text-text' : 'border-transparent text-text-muted hover:text-text'}"
						onclick={() => (activeTab = tab.id)}
					>
						{tab.label}
					</button>
				{/each}
			</div>

			<!-- Tab content -->
			<div
				class="flex-1 overflow-y-auto overscroll-contain p-5"
				style="padding-bottom: calc(env(safe-area-inset-bottom, 0px) + 1.25rem); padding-left: calc(env(safe-area-inset-left, 0px) + 1.25rem); padding-right: calc(env(safe-area-inset-right, 0px) + 1.25rem);"
			>
				{#if activeTab === "notifications"}
					<SettingsNotificationsTab />
				{:else if activeTab === "appearance"}
					<SettingsAppearanceTab />
				{:else if activeTab === "privacy"}
					{#if MullvadControlCenterComp}
						<MullvadControlCenterComp surface="settings" />
					{:else}
						<div class="py-6 text-center text-xs text-text-muted font-brand">
							Loading Mullvad privacy controls…
						</div>
					{/if}
				{:else if activeTab === "advanced"}
					<div class="space-y-6">
						<section class="space-y-2">
							<h3 class="text-xs font-semibold uppercase tracking-wide text-text-muted font-brand">Server</h3>
							<SettingsServerTab />
						</section>

						<section class="space-y-2 border-t border-border-subtle pt-4">
							<h3 class="text-xs font-semibold uppercase tracking-wide text-text-muted font-brand">MCP Servers</h3>
							<SettingsMcpTab />
						</section>

						<section class="space-y-2 border-t border-border-subtle pt-4">
							<h3 class="text-xs font-semibold uppercase tracking-wide text-text-muted font-brand">Diagnostics</h3>
							<ToggleSetting
								label="Connection debug panel"
								description="Shows WebSocket state transitions, timing, and lifecycle events."
								checked={featureFlags.debug}
								onchange={() => toggleFeature("debug")}
								class="bg-bg-surface border border-border rounded-xl px-4 py-3.5 gap-4 font-brand"
							/>
							<div class="text-xs text-text-dimmer space-y-1.5 px-1 font-brand">
								<div>URL param: <code class="px-1.5 py-0.5 bg-bg-alt rounded text-text-muted font-mono">?feats=debug</code></div>
								<div>Keyboard: <kbd class="px-1.5 py-0.5 bg-bg-alt rounded text-text-muted border border-border/50 font-mono">Ctrl+Shift+D</kbd></div>
							</div>
						</section>
					</div>
				{/if}
			</div>
		</div>
	</dialog>
{/if}
