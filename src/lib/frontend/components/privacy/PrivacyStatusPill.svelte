<!-- ─── Privacy Status Pill ───────────────────────────────────────────────── -->
<!-- Unified 1-tap plain-English privacy & safety status pill for Chat & Code. -->
<!-- Replaces cryptic raw badges ("bwrap", "host", "proxy-hosted") with clear  -->
<!-- human labels and semantic color accents (green = local/protected,         -->
<!-- amber = cloud/host, info = read-only).                                    -->

<script lang="ts">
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
		networkIsolated = false,
		temporary = false,
		compact = false,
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
		temporary?: boolean | undefined;
		compact?: boolean | undefined;
		testId?: string | undefined;
		onclick: () => void;
	} = $props();

	const vm = $derived(
		buildPrivacyViewModel({
			surface,
			locality,
			providerName,
			modelLabel,
			readOnly,
			sandboxed,
			networkIsolated,
			temporary,
		}),
	);

	function pillAccent(tone: PrivacyTone): string {
		switch (tone) {
			case "safe":
				return "border-success/35 bg-success/10 text-success hover:bg-success/15";
			case "caution":
				return "border-warning/40 bg-warning-bg text-warning hover:opacity-90";
			case "info":
				return "border-brand-b/35 bg-brand-b/10 text-brand-b hover:bg-brand-b/15";
		}
	}

	const pillClass = $derived(
		readOnly && surface === "code"
			? pillAccent("info")
			: pillAccent(vm.overallTone),
	);

	const iconName = $derived(
		readOnly && surface === "code"
			? "shield-check"
			: vm.destinationTone === "safe"
				? "shield-check"
				: "cloud",
	);
</script>

<button
	type="button"
	data-testid={testId}
	aria-label={vm.ariaLabel}
	title={vm.ariaLabel}
	class="privacy-status-pill inline-flex items-center gap-1.5 rounded-full border font-medium transition-colors cursor-pointer shrink-0 max-w-full {compact
		? 'min-h-[32px] px-2.5 py-0.5 text-[11px]'
		: 'min-h-[44px] sm:min-h-[32px] px-2.5 py-1 text-xs'} {pillClass}"
	{onclick}
>
	<Icon name={iconName} size={compact ? 12 : 14} class="shrink-0" />
	<span class="truncate max-w-[130px] sm:max-w-[200px]">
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
	{:else if vm.retentionLabel && !compact}
		<span class="hidden lg:inline opacity-50" aria-hidden="true">·</span>
		<span class="hidden lg:inline truncate">{vm.retentionLabel}</span>
	{/if}
</button>
