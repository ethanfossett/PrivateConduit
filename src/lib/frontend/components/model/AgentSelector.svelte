<!-- ─── Agent Selector ──────────────────────────────────────────────────────── -->
<!-- Dropdown picker for switching between OpenCode agents. -->
<!-- Renders declaratively with fixed viewport-clamped positioning. -->

<script lang="ts">
	import Icon from "../shared/Icon.svelte";
	import {
		discoveryState,
		getActiveAgent,
		formatAgentLabel,
	} from "../../stores/discovery.svelte.js";
	import { sessionState } from "../../stores/session.svelte.js";
	import { wsSend } from "../../stores/ws.svelte.js";
	import type { AgentInfo } from "../../types.js";

	// ─── State ──────────────────────────────────────────────────────────────────

	let dropdownOpen = $state(false);
	let triggerEl: HTMLButtonElement | undefined = $state();
	let dropdownEl: HTMLDivElement | undefined = $state();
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
		if (!dropdownOpen) return;
		const target = e.target as HTMLElement;
		if (triggerEl?.contains(target)) return;
		if (dropdownEl?.contains(target)) return;
		close();
	}

	// ─── Lifecycle ──────────────────────────────────────────────────────────────

	$effect(() => {
		document.addEventListener("click", handleOutsideClick);
		document.addEventListener("keydown", handleKeydown);
		return () => {
			document.removeEventListener("click", handleOutsideClick);
			document.removeEventListener("keydown", handleKeydown);
		};
	});

	$effect(() => {
		if (!dropdownOpen) return;
		updatePosition();
		window.addEventListener("resize", updatePosition);
		window.addEventListener("scroll", updatePosition, true);
		return () => {
			window.removeEventListener("resize", updatePosition);
			window.removeEventListener("scroll", updatePosition, true);
		};
	});
</script>

<div id="agent-selector" class:hidden={shouldHide}>
	<button
		bind:this={triggerEl}
		type="button"
		aria-expanded={dropdownOpen}
		class="inline-flex items-center gap-[2px] h-9 max-md:min-h-[44px] px-2 border-none bg-transparent text-text-muted text-xs font-medium cursor-pointer whitespace-nowrap transition-[background,color] duration-150 rounded-[10px] max-w-[160px] hover:bg-bg-alt hover:text-text-secondary font-brand"
		title="Switch agent"
		onclick={toggleDropdown}
	>
		<span class="overflow-hidden text-ellipsis whitespace-nowrap">
			{displayName}
		</span>
		<Icon name="chevron-down" size={10} class="shrink-0 opacity-50" />
	</button>

	{#if dropdownOpen}
		<div
			bind:this={dropdownEl}
			class="agent-dropdown-panel fixed z-[9999] w-56 max-w-[calc(100vw-1rem)] bg-bg-alt border border-border rounded-xl shadow-[0_-4px_24px_rgba(var(--shadow-rgb),0.4)] py-1.5 font-brand"
			style="left: {dropdownPos.left}px; bottom: {dropdownPos.bottom}px;"
		>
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
						class="flex items-baseline gap-2 w-full py-1.5 px-3.5 max-md:min-h-[44px] m-0 border-none bg-transparent text-xs text-left cursor-pointer leading-[1.4] transition-colors duration-100 hover:bg-bg font-brand {active ? 'text-accent' : 'text-text'}"
						onclick={(e) => {
							e.stopPropagation();
							handleAgentClick(agent);
						}}
					>
						<span class="flex-1 min-w-0">
							<span class="flex items-center gap-1">
								{#if active}
									<span class="text-accent font-bold">&#10003;</span>
								{/if}
								{displayLabel(agent)}
							</span>
							{#if agent.description}
								<span class="block text-[10px] text-text-dimmer leading-[1.3] mt-0.5">
									{agent.description}
								</span>
							{/if}
						</span>
					</button>
				{/each}
			{/if}
		</div>
	{/if}
</div>
