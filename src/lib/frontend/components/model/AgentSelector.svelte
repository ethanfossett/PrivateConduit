<!-- ─── Agent Selector ──────────────────────────────────────────────────────── -->
<!-- Picker for switching between OpenCode agents.                             -->
<!-- Desktop: .glass-modal viewport-clamped popover.                           -->
<!-- Touch / short landscape: native <dialog>.showModal() .glass-dialog sheet. -->

<script lang="ts">
	import { onMount } from "svelte";
	import Icon from "../shared/Icon.svelte";
	import {
		discoveryState,
		getActiveAgent,
		formatAgentLabel,
	} from "../../stores/discovery.svelte.js";
	import { sessionState } from "../../stores/session.svelte.js";
	import { wsSend } from "../../stores/ws.svelte.js";
	import type { AgentInfo } from "../../types.js";
	import {
		observeSheetViewport,
		syncModalDialog,
	} from "../../utils/sheet-mode.svelte.js";

	// ─── State ──────────────────────────────────────────────────────────────────

	let dropdownOpen = $state(false);
	let isSheetMode = $state(false);
	let triggerEl: HTMLButtonElement | undefined = $state();
	let dropdownEl: HTMLDivElement | undefined = $state();
	let dialogEl: HTMLDialogElement | undefined = $state();
	let dropdownPos = $state({ left: 8, bottom: 8 });

	// ─── Derived ────────────────────────────────────────────────────────────────

	/** Visible agents — server already filters out hidden/subagent agents. */
	const visibleAgents = $derived(discoveryState.agents);

	/** Effective active agent — falls back to first visible when activeAgentId is null. */
	const effectiveAgent = $derived(getActiveAgent() ?? visibleAgents[0]);
	const shouldHide = $derived(visibleAgents.length <= 1);

	/** Display name for the trigger button. */
	const displayName = $derived.by(() => {
		if (effectiveAgent) return displayLabel(effectiveAgent);
		return "Agent";
	});

	// ─── Helpers ────────────────────────────────────────────────────────────────

	/** Capitalize agent name if all lowercase. */
	function displayLabel(agent: AgentInfo): string {
		const label = formatAgentLabel(agent);
		if (label === label.toLowerCase()) {
			return label.charAt(0).toUpperCase() + label.slice(1);
		}
		return label;
	}

	function isActive(agent: AgentInfo): boolean {
		return agent.id === (discoveryState.activeAgentId ?? visibleAgents[0]?.id);
	}

	/** Compute fixed coordinates clamped within the viewport so the menu never clips. */
	function updatePosition() {
		if (!triggerEl) return;
		const rect = triggerEl.getBoundingClientRect();
		const panelWidth = Math.min(224, window.innerWidth - 16);
		const left = Math.max(
			8,
			Math.min(rect.left, window.innerWidth - panelWidth - 8),
		);
		const bottom = Math.max(8, window.innerHeight - rect.top + 4);
		dropdownPos = { left, bottom };
	}

	// ─── Handlers ───────────────────────────────────────────────────────────────

	function open() {
		updatePosition();
		dropdownOpen = true;
	}

	function close() {
		dropdownOpen = false;
	}

	function toggleDropdown(e: MouseEvent) {
		e.stopPropagation();
		if (dropdownOpen) {
			close();
		} else {
			open();
		}
	}

	function handleAgentClick(agent: AgentInfo) {
		if (agent.id !== discoveryState.activeAgentId) {
			wsSend({
				type: "switch_agent",
				agentId: agent.id,
				sessionId: sessionState.currentId ?? undefined,
			});
			try {
				localStorage.setItem("conduit.lastAgent", agent.id);
			} catch {
				// localStorage may be unavailable; non-fatal
			}
			discoveryState.activeAgentId = agent.id;
		}
		close();
	}

	function handleKeydown(e: KeyboardEvent) {
		if (e.key === "Escape" && dropdownOpen) {
			close();
		}
	}

	function handleOutsideClick(e: MouseEvent) {
		if (!dropdownOpen || isSheetMode) return;
		const target = e.target as HTMLElement;
		if (triggerEl?.contains(target)) return;
		if (dropdownEl?.contains(target)) return;
		close();
	}

	function handleDialogCancel(e: Event) {
		e.preventDefault();
		close();
	}

	function handleDialogClick(e: MouseEvent) {
		if (e.target === dialogEl) {
			close();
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
			syncModalDialog(dialogEl, dropdownOpen);
		}
	});

	$effect(() => {
		document.addEventListener("click", handleOutsideClick);
		document.addEventListener("keydown", handleKeydown);
		return () => {
			document.removeEventListener("click", handleOutsideClick);
			document.removeEventListener("keydown", handleKeydown);
		};
	});

	$effect(() => {
		if (!dropdownOpen || isSheetMode) return;
		updatePosition();
		window.addEventListener("resize", updatePosition);
		window.addEventListener("scroll", updatePosition, true);
		return () => {
			window.removeEventListener("resize", updatePosition);
			window.removeEventListener("scroll", updatePosition, true);
		};
	});
</script>

{#snippet agentItems()}
	{#if visibleAgents.length === 0}
		<div class="py-4 px-3.5 text-center text-base text-text-dimmer">
			No agents available
		</div>
	{:else}
		{#each visibleAgents as agent (agent.id)}
			{@const active = isActive(agent)}
			<button
				type="button"
				data-agent-id={agent.id}
				class="flex items-baseline gap-2 w-full py-2 px-3 max-md:min-h-[44px] m-0 border-none bg-transparent text-xs text-left cursor-pointer leading-[1.4] rounded-xl transition-colors duration-100 hover:bg-[rgba(var(--overlay-rgb),0.06)] font-brand {active ? 'text-accent font-medium' : 'text-text'}"
				onclick={(e) => {
					e.stopPropagation();
					handleAgentClick(agent);
				}}
			>
				<span class="flex-1 min-w-0">
					<span class="flex items-center gap-1.5">
						{#if active}
							<span class="text-accent font-bold">&#10003;</span>
						{/if}
						{displayLabel(agent)}
					</span>
					{#if agent.description}
						<span class="block text-[11px] text-text-dimmer leading-[1.35] mt-0.5">
							{agent.description}
						</span>
					{/if}
				</span>
			</button>
		{/each}
	{/if}
{/snippet}

<div id="agent-selector" class:hidden={shouldHide}>
	<button
		bind:this={triggerEl}
		type="button"
		aria-expanded={dropdownOpen}
		class="composer-ghost-btn max-w-[140px]"
		title="Switch agent"
		onclick={toggleDropdown}
	>
		<span class="overflow-hidden text-ellipsis whitespace-nowrap">
			{displayName}
		</span>
		<Icon name="chevron-down" size={11} class="shrink-0 opacity-60" />
	</button>

	{#if dropdownOpen}
		{#if isSheetMode}
			<!-- svelte-ignore a11y_click_events_have_key_events -->
			<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
			<dialog
				bind:this={dialogEl}
				aria-modal="true"
				aria-label="Switch agent"
				class="agent-dropdown-panel glass-dialog composer-sheet-dialog text-text font-brand"
				oncancel={handleDialogCancel}
				onclick={handleDialogClick}
			>
				<div class="flex max-h-[82dvh] flex-col">
					<header class="flex items-center justify-between gap-2 border-b border-border-subtle px-4 py-2.5 shrink-0">
						<span class="text-sm font-semibold text-text">Agent</span>
						<button
							type="button"
							aria-label="Close agent picker"
							class="composer-ghost-btn is-icon"
							onclick={close}
						>
							<Icon name="x" size={16} />
						</button>
					</header>
					<div class="flex-1 overflow-y-auto p-2 space-y-0.5">
						{@render agentItems()}
					</div>
				</div>
			</dialog>
		{:else}
			<div
				bind:this={dropdownEl}
				class="agent-dropdown-panel glass-modal fixed z-[9999] w-56 max-w-[calc(100vw-1rem)] max-h-[min(60dvh,320px)] overflow-y-auto rounded-2xl p-1.5 font-brand"
				style="left: {dropdownPos.left}px; bottom: {dropdownPos.bottom}px;"
			>
				{@render agentItems()}
			</div>
		{/if}
	{/if}
</div>
