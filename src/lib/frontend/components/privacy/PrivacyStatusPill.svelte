<!-- ─── Privacy Status Pill ───────────────────────────────────────────────── -->
<!-- Unified 1-tap plain-English privacy & safety status pill for Chat & Code. -->
<!-- Liquid Glass .glass-pill styling with emerald (safe), amber/coral         -->
<!-- (caution), and arctic-sky (read-only/info) washes.                        -->

<script lang="ts">
	import {
		discoveryState,
		type MullvadHealthPosture,
		type WebBridgeKind,
		type WebEgressMode,
	} from "../../stores/discovery.svelte.js";
	import type { ProviderLocality } from "../../utils/provider-locality.js";
	import Icon from "../shared/Icon.svelte";
	import {
		buildPrivacyViewModel,
		type PrivacyTone,
	} from "./privacy-model.js";

	let {
		surface,
		locality,
		providerName,
		modelLabel,
		readOnly = false,
		sandboxed = null,
		networkIsolated,
		webBridge,
		egressMode,
		mullvad,
		temporary = false,
		compact = false,
		iconOnlyMobile = false,
		testId = "privacy-status-pill",
		onclick,
	}: {
		surface: "chat" | "code";
		locality: ProviderLocality;
		providerName?: string | undefined;
		modelLabel?: string | undefined;
		readOnly?: boolean | undefined;
		sandboxed?: boolean | null | undefined;
		networkIsolated?: boolean | undefined;
		webBridge?: WebBridgeKind | undefined;
		egressMode?: WebEgressMode | null | undefined;
		mullvad?: MullvadHealthPosture | null | undefined;
		temporary?: boolean | undefined;
		compact?: boolean | undefined;
		iconOnlyMobile?: boolean | undefined;
		testId?: string | undefined;
		onclick: () => void;
	} = $props();

	const effectiveEgressMode = $derived(
		egressMode !== undefined
			? egressMode
			: surface === "code"
				? discoveryState.webEgressMode
				: undefined,
	);

	const effectiveMullvad = $derived(
		mullvad !== undefined ? mullvad : discoveryState.mullvadPosture,
	);

	const vm = $derived(
		buildPrivacyViewModel({
			surface,
			locality,
			providerName,
			modelLabel,
			readOnly,
			sandboxed,
			networkIsolated,
			webBridge,
			egressMode: effectiveEgressMode,
			mullvad: effectiveMullvad,
			temporary,
		}),
	);

	function pillAccent(tone: PrivacyTone, blocked = false): string {
		if (blocked) {
			return "!border-error/45 !bg-error/12 text-error hover:!bg-error/18";
		}
		switch (tone) {
			case "safe":
				return "!border-success/35 !bg-success/12 text-success hover:!bg-success/18";
			case "caution":
				return "!border-warning/40 !bg-warning-bg text-warning hover:opacity-90";
			case "info":
				return "!border-brand-b/35 !bg-brand-b/12 text-brand-b hover:!bg-brand-b/18";
		}
	}

	const isMullvadBlocked = $derived(vm.egressMode === "mullvad_blocked");

	const pillClass = $derived(
		isMullvadBlocked
			? pillAccent("caution", true)
			: readOnly && surface === "code"
				? pillAccent("info")
				: pillAccent(vm.overallTone),
	);

	const iconName = $derived(
		isMullvadBlocked
			? "shield-alert"
			: readOnly && surface === "code"
				? "shield-check"
				: vm.destinationTone === "safe"
					? "shield-check"
					: "cloud",
	);
</script>

<button
	type="button"
	data-testid={testId}
	data-egress-mode={vm.egressMode ?? undefined}
	aria-label={vm.ariaLabel}
	title={vm.ariaLabel}
	class="privacy-status-pill glass-pill inline-flex items-center justify-center gap-1.5 font-medium transition-colors cursor-pointer shrink-0 max-w-full {compact
		? 'min-h-[32px] px-2.5 py-0.5 text-[11px]'
		: iconOnlyMobile
			? 'min-h-[44px] min-w-[44px] md:min-h-[32px] md:min-w-0 px-0 md:px-2.5 py-1 text-xs'
			: 'min-h-[44px] sm:min-h-[32px] px-2.5 py-1 text-xs'} {pillClass}"
	{onclick}
>
	<Icon name={iconName} size={compact ? 12 : 15} class="shrink-0" />
	<span class="{iconOnlyMobile ? 'hidden md:inline' : ''} truncate max-w-[120px] sm:max-w-[190px]">
		{#if compact}
			{vm.destinationLabel}
		{:else}
			<span class="sm:hidden">{vm.destinationCompact}</span>
			<span class="hidden sm:inline">{vm.destinationLabel}</span>
		{/if}
	</span>
	{#if vm.accessLabel}
		<span class="hidden md:inline opacity-50" aria-hidden="true">·</span>
		<span class="hidden md:inline truncate">{vm.accessLabel}</span>
	{/if}
	{#if vm.egressLabel}
		{#if isMullvadBlocked}
			<span class="{iconOnlyMobile ? 'hidden md:inline' : ''} opacity-50" aria-hidden="true">·</span>
			<span data-testid="privacy-pill-egress" class="{iconOnlyMobile ? 'hidden md:inline' : ''} truncate">
				<span class="sm:hidden">{vm.egressCompact}</span>
				<span class="hidden sm:inline">{vm.egressLabel}</span>
			</span>
		{:else if surface === "chat"}
			<span class="hidden md:inline opacity-50" aria-hidden="true">·</span>
			<span data-testid="privacy-pill-egress" class="hidden md:inline truncate">
				{vm.egressLabel}
			</span>
		{:else}
			<span class="hidden lg:inline opacity-50" aria-hidden="true">·</span>
			<span data-testid="privacy-pill-egress" class="hidden lg:inline truncate">
				{vm.egressLabel}
			</span>
		{/if}
	{:else if vm.retentionLabel && !compact}
		<span class="hidden lg:inline opacity-50" aria-hidden="true">·</span>
		<span class="hidden lg:inline truncate">{vm.retentionLabel}</span>
	{/if}
</button>
