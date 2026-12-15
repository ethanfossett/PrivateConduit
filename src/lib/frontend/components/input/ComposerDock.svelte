<!-- ─── Shared Floating Liquid Glass Composer Dock ────────────────────────── -->
<!-- Unified floating capsule shell shared by Code (InputArea) and Chat        -->
<!-- (ChatComposer). Handles safe-area padding, keyboard-open collapse,        -->
<!-- drag-over visual state, top status/context slots, and bottom toolbar.     -->

<script lang="ts">
	import type { Snippet } from "svelte";

	let {
		id,
		wrapperId,
		capsuleId,
		asForm = false,
		formEl = $bindable<HTMLFormElement | undefined>(undefined),
		keyboardOpen = false,
		dragOver = false,
		onsubmit,
		ondragenter,
		ondragover,
		ondragleave,
		ondrop,
		above,
		top,
		children,
		chips,
		toolbar,
	}: {
		id?: string | undefined;
		wrapperId?: string | undefined;
		capsuleId?: string | undefined;
		asForm?: boolean;
		formEl?: HTMLFormElement | undefined;
		keyboardOpen?: boolean;
		dragOver?: boolean;
		onsubmit?: ((event: SubmitEvent) => void) | undefined;
		ondragenter?: ((event: DragEvent) => void) | undefined;
		ondragover?: ((event: DragEvent) => void) | undefined;
		ondragleave?: ((event: DragEvent) => void) | undefined;
		ondrop?: ((event: DragEvent) => void) | undefined;
		above?: Snippet | undefined;
		top?: Snippet | undefined;
		children: Snippet;
		chips?: Snippet | undefined;
		toolbar: Snippet;
	} = $props();

	const capsuleClass = $derived(
		`glass-bar composer-capsule ${dragOver ? "border-accent bg-accent-bg/20" : ""}`,
	);
</script>

<div {id} class="composer-dock" class:keyboard-open={keyboardOpen}>
	<div id={wrapperId} class="mx-auto w-full max-w-[760px] relative">
		{#if above}
			{@render above()}
		{/if}

		{#if asForm}
			<form
				bind:this={formEl}
				id={capsuleId}
				class={capsuleClass}
				{onsubmit}
				{ondragenter}
				{ondragover}
				{ondragleave}
				{ondrop}
			>
				{#if top}
					{@render top()}
				{/if}

				<div class="flex items-start">
					{@render children()}
				</div>

				{#if chips}
					{@render chips()}
				{/if}

				{@render toolbar()}
			</form>
		{:else}
			<!-- svelte-ignore a11y_no_static_element_interactions -->
			<div
				id={capsuleId}
				class={capsuleClass}
				{ondragenter}
				{ondragover}
				{ondragleave}
				{ondrop}
			>
				{#if top}
					{@render top()}
				{/if}

				<div class="flex items-start">
					{@render children()}
				</div>

				{#if chips}
					{@render chips()}
				{/if}

				{@render toolbar()}
			</div>
		{/if}
	</div>
</div>
