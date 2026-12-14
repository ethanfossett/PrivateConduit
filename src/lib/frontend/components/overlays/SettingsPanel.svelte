<!-- ─── Settings Panel ────────────────────────────────────────────────────── -->
<!-- Modal settings panel shell with tabbed navigation across domain tabs. -->

<script lang="ts">
	import { requestCredentials } from "../../stores/credentials.svelte.js";
	import { startProxyDetection } from "../../stores/instance.svelte.js";
	import { requestIntegrations } from "../../stores/integration.svelte.js";
	import { requestMcp } from "../../stores/mcp.svelte.js";
	import { requestPlugins } from "../../stores/plugin.svelte.js";
	import { requestServerInfo } from "../../stores/server-info.svelte.js";
	import { uiState } from "../../stores/ui.svelte.js";
	import { wsSend } from "../../stores/ws.svelte.js";
	import Icon from "../shared/Icon.svelte";
	import IntegrationsPanel from "./IntegrationsPanel.svelte";
	import PluginsPanel from "./PluginsPanel.svelte";
	import SettingsAppearanceTab from "./settings/SettingsAppearanceTab.svelte";
	import SettingsDebugTab from "./settings/SettingsDebugTab.svelte";
	import SettingsInstancesTab from "./settings/SettingsInstancesTab.svelte";
	import SettingsMcpTab from "./settings/SettingsMcpTab.svelte";
	import SettingsNotificationsTab from "./settings/SettingsNotificationsTab.svelte";
	import SettingsProvidersTab from "./settings/SettingsProvidersTab.svelte";
	import SettingsServerTab from "./settings/SettingsServerTab.svelte";

	let {
		visible = false,
		initialTab = "notifications",
		onClose,
	}: { visible: boolean; initialTab?: string; onClose?: () => void } = $props();

	let activeTab = $state("notifications");

	const TABS = [
		{ id: "notifications", label: "Alerts" },
		{ id: "appearance", label: "Theme" },
		{ id: "instances", label: "Instances" },
		{ id: "mcp", label: "MCP" },
		{ id: "integrations", label: "Integrations" },
		{ id: "plugins", label: "Plugins" },
		{ id: "providers", label: "Providers" },
		{ id: "server", label: "Server" },
		{ id: "debug", label: "Debug" },
	] as const;

	$effect(() => {
		if (visible) {
			activeTab = initialTab;
			startProxyDetection(wsSend);
			requestMcp(wsSend);
			requestCredentials(wsSend);
			requestServerInfo(wsSend);
		}
	});

	// Refresh the active admin tab's data when it becomes visible.
	$effect(() => {
		if (!visible) return;
		const tab = activeTab;
		if (tab === "mcp") requestMcp(wsSend);
		else if (tab === "integrations") requestIntegrations(wsSend);
		else if (tab === "plugins") requestPlugins(wsSend);
		else if (tab === "providers") requestCredentials(wsSend);
		else if (tab === "server") requestServerInfo(wsSend);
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
				{:else if activeTab === "instances"}
					<SettingsInstancesTab />
				{:else if activeTab === "mcp"}
					<SettingsMcpTab />
				{:else if activeTab === "integrations"}
					<IntegrationsPanel {onClose} />
				{:else if activeTab === "plugins"}
					<PluginsPanel />
				{:else if activeTab === "providers"}
					<SettingsProvidersTab />
				{:else if activeTab === "server"}
					<SettingsServerTab />
				{:else if activeTab === "debug"}
					<SettingsDebugTab />
				{/if}
			</div>
		</div>
	</div>
{/if}
