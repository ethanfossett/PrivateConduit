<!-- ─── Settings Panel ────────────────────────────────────────────────────── -->
<!-- Modal settings panel shell with tabbed navigation across domain tabs. -->

<script lang="ts">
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

	type SettingsTabId = "notifications" | "appearance" | "advanced";

	let {
		visible = false,
		initialTab = "notifications",
		onClose,
	}: { visible: boolean; initialTab?: string; onClose?: () => void } = $props();

	function normalizeTab(tab: string | undefined): SettingsTabId {
		if (tab === "appearance") return "appearance";
		if (tab === "advanced" || tab === "server" || tab === "mcp" || tab === "debug") {
			return "advanced";
		}
		return "notifications";
	}

	let activeTab = $state<SettingsTabId>("notifications");

	const TABS = [
		{ id: "notifications", label: "Alerts" },
		{ id: "appearance", label: "Theme" },
		{ id: "advanced", label: "Advanced" },
	] as const;

	$effect(() => {
		if (visible) {
			activeTab = normalizeTab(initialTab);
		}
	});

	// Lazily load server & MCP status only when the Advanced tab is viewed.
	$effect(() => {
		if (!visible) return;
		if (activeTab === "advanced") {
			requestServerInfo(wsSend);
			requestMcp(wsSend);
		}
	});

	function handleBackdropClick(e: MouseEvent) {
		if (e.target === e.currentTarget) onClose?.();
	}

	$effect(() => {
		if (!visible) return;
		function handleKeydown(e: KeyboardEvent) {
			if (
				e.defaultPrevented ||
				uiState.confirmDialog ||
				document.querySelector("dialog[open]")
			) {
				return;
			}
			if (e.key === "Escape") {
				e.preventDefault();
				onClose?.();
			}
		}
		document.addEventListener("keydown", handleKeydown);
		return () => document.removeEventListener("keydown", handleKeydown);
	});
</script>

{#if visible}
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div class="fixed inset-0 z-[200] flex items-center justify-center bg-[rgba(var(--overlay-rgb),0.15)] backdrop-blur-sm" onclick={handleBackdropClick}>
		<div
			id="settings-panel"
			role="dialog"
			aria-modal="true"
			aria-labelledby="settings-panel-title"
			class="bg-bg border border-border rounded-xl shadow-2xl max-w-lg w-full mx-4 flex flex-col max-h-[80dvh] max-md:max-w-none max-md:mx-0 max-md:h-dvh max-md:max-h-none max-md:rounded-none"
		>
			<!-- Header -->
			<div
				class="flex items-center justify-between px-5 py-3 border-b border-border"
				style="padding-top: calc(env(safe-area-inset-top, 0px) + 0.75rem); padding-left: calc(env(safe-area-inset-left, 0px) + 1.25rem); padding-right: calc(env(safe-area-inset-right, 0px) + 1.25rem);"
			>
				<h2 id="settings-panel-title" class="text-lg font-semibold text-text font-brand">Settings</h2>
				<button type="button" aria-label="Close settings" class="text-text-muted hover:text-text p-1 max-md:min-w-[44px] max-md:min-h-[44px] flex items-center justify-center cursor-pointer border-none bg-transparent" onclick={() => onClose?.()}>
					<Icon name="x" size={16} />
				</button>
			</div>

			<!-- Tabs -->
			<div
				class="flex border-b border-border px-5 gap-1 font-brand overflow-x-auto [scrollbar-width:none]"
				style="padding-left: calc(env(safe-area-inset-left, 0px) + 1.25rem); padding-right: calc(env(safe-area-inset-right, 0px) + 1.25rem);"
			>
				{#each TABS as tab}
					<button
						class="px-3 min-h-[44px] text-sm font-medium border-b-2 -mb-px transition-colors cursor-pointer border-none bg-transparent shrink-0 whitespace-nowrap {activeTab === tab.id ? 'border-brand-a text-text' : 'border-transparent text-text-muted hover:text-text'}"
						style="border-bottom: 2px solid {activeTab === tab.id ? 'var(--color-brand-a)' : 'transparent'};"
						onclick={() => (activeTab = tab.id)}
					>
						{tab.label}
					</button>
				{/each}
			</div>

			<!-- Tab content -->
			<div
				class="flex-1 overflow-y-auto p-5"
				style="padding-bottom: calc(env(safe-area-inset-bottom, 0px) + 1.25rem); padding-left: calc(env(safe-area-inset-left, 0px) + 1.25rem); padding-right: calc(env(safe-area-inset-right, 0px) + 1.25rem);"
			>
				{#if activeTab === "notifications"}
					<SettingsNotificationsTab />
				{:else if activeTab === "appearance"}
					<SettingsAppearanceTab />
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
								class="bg-bg-surface border border-border rounded-[10px] px-5 py-4 gap-4 font-brand"
							/>
							<div class="text-xs text-text-dimmer space-y-1.5 px-1 font-brand">
								<div>URL param: <code class="px-1 py-0.5 bg-white/[0.08] rounded text-text-muted">?feats=debug</code></div>
								<div>Keyboard: <kbd class="px-1.5 py-0.5 bg-white/[0.08] rounded text-text-muted border border-border/50">Ctrl+Shift+D</kbd></div>
							</div>
						</section>
					</div>
				{/if}
			</div>
		</div>
	</div>
{/if}
