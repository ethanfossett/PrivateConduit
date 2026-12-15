<!-- ─── Model Variant Picker ─────────────────────────────────────────────── -->
<!-- Thinking level badge + Liquid Glass picker for cycling model variants.    -->
<!-- Desktop: .glass-modal popover. Touch / short landscape: native <dialog>.  -->

<script lang="ts">
	import { onMount } from "svelte";
	import Icon from "../shared/Icon.svelte";
	import { clickOutside } from "../shared/use-click-outside.svelte.js";
	import {
		discoveryState,
		getActiveModelVariants,
	} from "../../stores/discovery.svelte.js";
	import { sessionState } from "../../stores/session.svelte.js";
	import { wsSend } from "../../stores/ws.svelte.js";
	import {
		observeSheetViewport,
		syncModalDialog,
	} from "../../utils/sheet-mode.svelte.js";

	// ─── Props ──────────────────────────────────────────────────────────────────

	let { onOpen }: { onOpen?: () => void } = $props();

	// ─── State ──────────────────────────────────────────────────────────────────

	let variantDropdownOpen = $state(false);
	let isSheetMode = $state(false);
	let triggerEl: HTMLButtonElement | undefined = $state();
	let dialogEl: HTMLDialogElement | undefined = $state();
	let dropdownPos = $state({ left: 12, bottom: 12 });

	// ─── Derived ────────────────────────────────────────────────────────────────

	/** Available variants for the active model. */
	const variants = $derived(getActiveModelVariants());

	/** Current variant label. */
	const currentVariant = $derived(discoveryState.currentVariant);

	/** Display label for the variant badge. */
	const variantLabel = $derived(currentVariant || "default");

	// ─── Handlers ───────────────────────────────────────────────────────────────

	function updateDropdownPosition() {
		if (!triggerEl) return;
		const rect = triggerEl.getBoundingClientRect();
		const panelWidth = Math.min(184, Math.max(148, window.innerWidth - 24));
		const left = Math.max(
			12,
			Math.min(rect.right - panelWidth, window.innerWidth - panelWidth - 12),
		);
		const bottom = Math.max(8, window.innerHeight - rect.top + 6);
		dropdownPos = { left, bottom };
	}

	function toggleVariantDropdown(e: MouseEvent) {
		e.stopPropagation();
		onOpen?.();
		if (!variantDropdownOpen) {
			updateDropdownPosition();
		}
		variantDropdownOpen = !variantDropdownOpen;
	}

	function selectVariant(variant: string, e: MouseEvent) {
		e.stopPropagation();
		wsSend({ type: "switch_variant", variant, sessionId: sessionState.currentId ?? undefined });
		discoveryState.currentVariant = variant;
		variantDropdownOpen = false;
	}

	function cycleVariant() {
		// Cycle: default → low → medium → high → max → default
		const cycle = ["", ...variants];
		const currentIdx = cycle.indexOf(currentVariant);
		const nextIdx = (currentIdx + 1) % cycle.length;
		// biome-ignore lint/style/noNonNullAssertion: index is always valid (modulo cycle.length)
		const next = cycle[nextIdx]!;
		wsSend({ type: "switch_variant", variant: next, sessionId: sessionState.currentId ?? undefined });
		discoveryState.currentVariant = next;
	}

	function handleKeydown(e: KeyboardEvent) {
		if (e.key === "Escape" && variantDropdownOpen) {
			variantDropdownOpen = false;
			return;
		}
		if (e.key === "t" && e.ctrlKey && variants.length > 0) {
			e.preventDefault();
			cycleVariant();
		}
	}

	function handleDialogCancel(e: Event) {
		e.preventDefault();
		variantDropdownOpen = false;
	}

	function handleDialogClick(e: MouseEvent) {
		if (e.target === dialogEl) {
			variantDropdownOpen = false;
		}
	}

	// ─── Lifecycle ──────────────────────────────────────────────────────────────

	onMount(() => {
		return observeSheetViewport((next) => {
			isSheetMode = next;
		});
	});

	$effect(() => {
		if (isSheetMode) {
			syncModalDialog(dialogEl, variantDropdownOpen);
		}
	});

	$effect(() => {
		document.addEventListener("keydown", handleKeydown);
		return () => {
			document.removeEventListener("keydown", handleKeydown);
		};
	});

	$effect(() => {
		if (!variantDropdownOpen || isSheetMode) return;
		updateDropdownPosition();
		window.addEventListener("resize", updateDropdownPosition);
		window.addEventListener("scroll", updateDropdownPosition, true);
		return () => {
			window.removeEventListener("resize", updateDropdownPosition);
			window.removeEventListener("scroll", updateDropdownPosition, true);
		};
	});

	// ─── Public API ─────────────────────────────────────────────────────────────

	/** Close the dropdown (called by parent for mutual exclusion). */
	export function close() {
		variantDropdownOpen = false;
	}
</script>

{#snippet variantItems()}
	<!-- Default option (clears variant) -->
	<button
		type="button"
		data-testid="variant-option-default"
		class="flex items-center gap-2 w-full min-h-[44px] md:min-h-[36px] py-1.5 px-3 border-none bg-transparent text-text text-sm text-left cursor-pointer rounded-xl transition-colors duration-100 hover:bg-[rgba(var(--overlay-rgb),0.06)] {currentVariant === '' ? 'text-accent font-medium' : ''}"
		onclick={(e) => selectVariant("", e)}
	>
		{#if currentVariant === ""}
			<span class="text-accent font-bold text-xs">&#10003;</span>
		{:else}
			<span class="w-[10px]"></span>
		{/if}
		default
	</button>

	<!-- Variant options -->
	{#each variants as v (v)}
		<button
			type="button"
			data-testid="variant-option-{v}"
			class="flex items-center gap-2 w-full min-h-[44px] md:min-h-[36px] py-1.5 px-3 border-none bg-transparent text-text text-sm text-left cursor-pointer rounded-xl transition-colors duration-100 hover:bg-[rgba(var(--overlay-rgb),0.06)] {currentVariant === v ? 'text-accent font-medium' : ''}"
			onclick={(e) => selectVariant(v, e)}
		>
			{#if currentVariant === v}
				<span class="text-accent font-bold text-xs">&#10003;</span>
			{:else}
				<span class="w-[10px]"></span>
			{/if}
			{v}
		</button>
	{/each}
{/snippet}

{#if variants.length > 0}
	<div class="relative shrink-0" use:clickOutside={() => { if (!isSheetMode) variantDropdownOpen = false; }}>
		<button
			bind:this={triggerEl}
			type="button"
			data-testid="variant-badge"
			aria-expanded={variantDropdownOpen}
			class="composer-ghost-btn text-xs"
			class:is-active={Boolean(currentVariant)}
			title="Thinking level ({variantLabel}) — Ctrl+T to cycle"
			onclick={toggleVariantDropdown}
		>
			<span>{variantLabel}</span>
			<Icon name="chevron-down" size={10} class="shrink-0 opacity-60" />
		</button>

		<!-- Variant picker -->
		{#if variantDropdownOpen}
			{#if isSheetMode}
				<!-- svelte-ignore a11y_click_events_have_key_events -->
				<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
				<dialog
					bind:this={dialogEl}
					data-testid="variant-dropdown"
					aria-modal="true"
					aria-label="Thinking level"
					class="glass-dialog composer-sheet-dialog text-text font-brand"
					oncancel={handleDialogCancel}
					onclick={handleDialogClick}
				>
					<div class="flex max-h-[82dvh] flex-col">
						<header class="flex items-center justify-between gap-2 border-b border-border-subtle px-4 py-2.5 shrink-0">
							<span class="text-sm font-semibold text-text">Thinking Effort</span>
							<button
								type="button"
								aria-label="Close thinking level picker"
								class="composer-ghost-btn is-icon"
								onclick={() => { variantDropdownOpen = false; }}
							>
								<Icon name="x" size={16} />
							</button>
						</header>
						<div class="flex-1 overflow-y-auto p-2 space-y-0.5">
							{@render variantItems()}
						</div>
					</div>
				</dialog>
			{:else}
				<div
					data-testid="variant-dropdown"
					class="glass-modal fixed w-44 max-w-[calc(100vw-1.5rem)] rounded-2xl z-[210] p-1.5 font-brand"
					style="left: {dropdownPos.left}px; bottom: {dropdownPos.bottom}px;"
				>
					{@render variantItems()}

					<!-- Footer: keyboard shortcut hint -->
					<div class="hidden md:flex items-center justify-between border-t border-border-subtle mt-1 pt-1.5 px-3 pb-0.5 text-xs text-text-dimmer">
						<span>Cycle level</span>
						<span>Ctrl+T</span>
					</div>
				</div>
			{/if}
		{/if}
	</div>
{/if}
