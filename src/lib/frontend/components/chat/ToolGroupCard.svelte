<!-- ─── Tool Group Card ──────────────────────────────────────────────────────── -->
<!-- Collapsible card wrapping a group of tool calls. Shows a summary header -->
<!-- that expands to reveal ToolGroupItems. Collapsed by default. -->

<script lang="ts">
	import type { ToolGroup } from "../../utils/group-tools.js";
	import ToolGroupItem from "./ToolGroupItem.svelte";
	import Icon from "../shared/Icon.svelte";

	let { group }: { group: ToolGroup } = $props();
	let expanded = $state(false);

	// Status icon (same as ToolItem)
	const statusIconName = $derived.by(() => {
		switch (group.status) {
			case "running":
			case "pending":
				return "loader";
			case "completed":
				return "check";
			case "error":
				return "circle-alert";
			default:
				return "loader";
		}
	});

	const statusIconClass = $derived.by(() => {
		if (group.status === "running" || group.status === "pending")
			return "text-accent";
		if (group.status === "error") return "text-error";
		if (group.status === "completed") return "text-success";
		return "text-text-dimmer";
	});

	const leftHairlineClass = $derived.by(() => {
		if (group.status === "error") return "border-l-2 border-l-error";
		if (group.status === "running" || group.status === "pending")
			return "border-l-2 border-l-warning";
		if (group.status === "completed") return "border-l-2 border-l-success/75";
		return "";
	});

	function handleToggle() {
		expanded = !expanded;
	}
</script>

<div class="max-w-[760px] mx-auto px-5 my-1.5">
	<div class="bg-bg-surface border border-border-subtle {leftHairlineClass} rounded-xl relative overflow-hidden">
		{#if group.status === 'running'}
			<div class="absolute inset-0 pointer-events-none rounded-xl" style="background: linear-gradient(90deg, transparent 0%, color-mix(in srgb, var(--color-warning) 5%, transparent) 50%, transparent 100%); animation: tool-shimmer-slide 2s ease-in-out infinite;"></div>
		{/if}
		<!-- Header button -->
		<button
			type="button"
			class="flex items-center gap-2.5 w-full py-2 px-3 cursor-pointer select-none text-xs text-text-dimmer hover:bg-bg-alt/50 transition-colors duration-150 bg-transparent border-none text-left"
			onclick={handleToggle}
		>
			<span
				class="text-text-dimmer transition-transform duration-200 [&_.lucide]:w-3.5 [&_.lucide]:h-3.5"
				class:rotate-90={expanded}
			>
				<Icon name="chevron-right" size={14} />
			</span>

		{#if group.status === 'running'}
			<span class="shrink-0 text-accent [&_.lucide]:w-3.5 [&_.lucide]:h-3.5">
				<Icon name="loader-circle" size={14} class="icon-spin-inline" />
			</span>
		{:else}
			<span class="shrink-0 [&_.lucide]:w-3.5 [&_.lucide]:h-3.5 {statusIconClass}">
				<Icon name={statusIconName} size={14} />
			</span>
		{/if}

			<span class="font-medium text-text-dimmer">
				{group.label}
			</span>

			<span class="text-text-dimmer text-xs">
				· {group.summary}
			</span>

			<span class="flex-1"></span>
		</button>

		<!-- Expanded tool list -->
		{#if expanded}
			<div class="pb-1">
				{#each group.tools as tool, i (tool.id)}
					<ToolGroupItem
						message={tool}
						isLast={i === group.tools.length - 1}
					/>
				{/each}
			</div>
		{/if}
	</div>
</div>
