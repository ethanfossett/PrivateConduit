<script lang="ts">
	import BrandMark from "./BrandMark.svelte";

	interface Props {
		/** Size preset */
		size?: "standard" | "loading" | "sidebar" | "inline";
		/** Enable subtle pulse animation while connecting/loading. Default false. */
		animated?: boolean;
		/** Show "Private Conduit" wordmark alongside the emblem. Default true. */
		showText?: boolean;
		/** Additional CSS classes */
		class?: string;
	}

	let {
		size = "standard",
		animated = false,
		showText = true,
		class: className = "",
	}: Props = $props();

	const CONFIGS = {
		standard: {
			iconSize: 32,
			textSize: "text-xl",
			layout: "flex-row items-center gap-2.5",
		},
		loading: {
			iconSize: 52,
			textSize: "text-2xl",
			layout: "flex-col items-center gap-3",
		},
		sidebar: {
			iconSize: 22,
			textSize: "text-[15px]",
			layout: "flex-row items-center gap-2",
		},
		inline: {
			iconSize: 18,
			textSize: "text-base",
			layout: "flex-row items-center gap-1.5",
		},
	} as const;

	const config = $derived(CONFIGS[size]);
</script>

<div class="inline-flex {config.layout} {className}">
	<BrandMark size={config.iconSize} {animated} />
	{#if showText}
		<span
			class="font-semibold tracking-[-0.015em] text-text font-brand {config.textSize}"
		>
			Private Conduit
		</span>
	{/if}
</div>
