<!-- ─── Model Selector ──────────────────────────────────────────────────────── -->
<!-- Clickable model ghost pill with Liquid Glass picker grouped by provider.  -->
<!-- Desktop: .glass-modal popover + inline ModelVariant sibling.              -->
<!-- Touch / short landscape: native <dialog>.showModal() .glass-dialog bottom -->
<!-- sheet that also tucks Effort/Variant & Agent on narrow mobile viewports.  -->

<script lang="ts">
	import { onMount } from "svelte";
	import Icon from "../shared/Icon.svelte";
	// biome-ignore lint/style/useImportType: ModelVariant is used as a value for bind:this
	import ModelVariant from "./ModelVariant.svelte";
	import { clickOutside } from "../shared/use-click-outside.svelte.js";
	import {
		discoveryState,
		formatAgentLabel,
		getActiveAgent,
		getActiveModel,
		getActiveModelVariants,
		getCurrentProviderLocality,
		getProviderGroups,
		formatModelName,
		isProviderConfigured,
	} from "../../stores/discovery.svelte.js";
	import { sessionState } from "../../stores/session.svelte.js";
	import { wsSend } from "../../stores/ws.svelte.js";
	import {
		classifyProviderLocality,
		formatLocalityLabel,
		type ProviderLocality,
	} from "../../utils/provider-locality.js";
	import {
		observeSheetViewport,
		syncModalDialog,
	} from "../../utils/sheet-mode.svelte.js";
	import type {
		AgentInfo,
		ModelCost,
		ModelInfo,
		ProviderGroup,
	} from "../../types.js";

	// ─── State ──────────────────────────────────────────────────────────────────

	let dropdownOpen = $state(false);
	let isSheetMode = $state(false);
	let variantRef: ModelVariant | undefined = $state();
	let triggerEl: HTMLButtonElement | undefined = $state();
	let dialogEl: HTMLDialogElement | undefined = $state();
	let dropdownPos = $state({ left: 12, bottom: 12 });

	// ─── Derived ────────────────────────────────────────────────────────────────

	const activeModel = $derived(getActiveModel());
	const variants = $derived(getActiveModelVariants());
	const currentVariant = $derived(discoveryState.currentVariant);
	const visibleAgents = $derived(discoveryState.agents);
	const effectiveAgent = $derived(getActiveAgent() ?? visibleAgents[0]);

	/** All provider groups (including unconfigured ones that have models). */
	const allGroups = $derived(getProviderGroups());
	let modelQuery = $state("");
	const visibleGroups = $derived.by(() => {
		const q = modelQuery.trim().toLowerCase();
		if (!q) return allGroups;
		return allGroups
			.map((group) => ({
				...group,
				models: group.models.filter((model) =>
					`${model.name ?? ""} ${model.id} ${model.provider ?? ""}`
						.toLowerCase()
						.includes(q),
				),
			}))
			.filter((group) => group.models.length > 0);
	});

	/** Display name for the current model button, with date suffix stripped. */
	const displayName = $derived.by(() => {
		if (activeModel) return stripDateSuffix(formatModelName(activeModel));
		if (discoveryState.currentModelId) {
			return stripDateSuffix(discoveryState.currentModelId);
		}
		return "Select model";
	});

	const currentLocality = $derived(getCurrentProviderLocality());

	const providerLocation = $derived.by(() => {
		if (!discoveryState.currentProviderId && !discoveryState.currentModelId) {
			return "";
		}
		return formatLocalityLabel(currentLocality);
	});

	function getGroupLocality(group: ProviderGroup): ProviderLocality {
		const sampleModelId = group.models[0]?.id;
		return classifyProviderLocality({
			providerId: group.provider.id,
			...(group.provider.name ? { providerName: group.provider.name } : {}),
			...(group.provider.location ? { location: group.provider.location } : {}),
			...(group.provider.endpointPort !== undefined
				? { endpointPort: group.provider.endpointPort }
				: {}),
			...(sampleModelId ? { modelId: sampleModelId } : {}),
		});
	}

	const hasModel = $derived(!!discoveryState.currentModelId);

	// ─── Pure helpers ───────────────────────────────────────────────────────────

	/** Strip date suffixes like -20250514 from model names. */
	function stripDateSuffix(name: string): string {
		return name.replace(/-\d{8}$/, "");
	}

	function displayAgentLabel(agent: AgentInfo): string {
		const label = formatAgentLabel(agent);
		if (label === label.toLowerCase()) {
			return label.charAt(0).toUpperCase() + label.slice(1);
		}
		return label;
	}

	/** Format cost for display as per 1K tokens. */
	function formatCost(cost?: ModelCost): string {
		if (!cost) return "";
		const parts: string[] = [];
		if (cost.input != null) {
			parts.push(`$${formatCostValue(cost.input * 1000)}/1K in`);
		}
		if (cost.output != null) {
			parts.push(`$${formatCostValue(cost.output * 1000)}/1K out`);
		}
		return parts.join(", ");
	}

	function formatCostValue(value: number): string {
		if (value === 0) return "0";
		return Number.parseFloat(value.toFixed(6)).toString();
	}

	function isActiveModel(model: ModelInfo): boolean {
		return model.id === discoveryState.currentModelId;
	}

	function isDefaultModel(model: ModelInfo): boolean {
		return (
			model.id === discoveryState.defaultModelId &&
			model.provider === discoveryState.defaultProviderId
		);
	}

	function providerSectionClass(group: ProviderGroup): string {
		const base = "model-provider";
		if (!isProviderConfigured(group.provider)) {
			return `${base} model-provider-disabled opacity-45`;
		}
		return base;
	}

	function modelItemClass(model: ModelInfo): string {
		const base =
			"model-item flex items-baseline justify-between gap-2 w-full min-h-[40px] max-md:min-h-[44px] py-2 px-3 m-0 border-none bg-transparent text-text text-sm text-left cursor-pointer rounded-xl transition-colors duration-100 leading-[1.4] hover:bg-[rgba(var(--overlay-rgb),0.06)]";
		if (isActiveModel(model)) {
			return `${base} model-item-active text-accent font-medium`;
		}
		return base;
	}

	// ─── Handlers ───────────────────────────────────────────────────────────────

	function updateDropdownPosition() {
		if (!triggerEl) return;
		const rect = triggerEl.getBoundingClientRect();
		const panelWidth = Math.min(320, Math.max(180, window.innerWidth - 24));
		const left = Math.max(
			12,
			Math.min(rect.left, window.innerWidth - panelWidth - 12),
		);
		const bottom = Math.max(8, window.innerHeight - rect.top + 6);
		dropdownPos = { left, bottom };
	}

	function closeDropdown() {
		dropdownOpen = false;
		modelQuery = "";
	}

	function toggleDropdown(e: MouseEvent) {
		e.stopPropagation();
		variantRef?.close();
		if (!dropdownOpen) {
			updateDropdownPosition();
		}
		dropdownOpen = !dropdownOpen;
		if (!dropdownOpen) modelQuery = "";
	}

	function handleModelClick(model: ModelInfo, e: MouseEvent) {
		e.stopPropagation();
		const sessionId = sessionState.currentId;
		if (!sessionId) return;
		wsSend({
			type: "switch_model",
			modelId: model.id,
			providerId: model.provider,
			sessionId,
		});
		closeDropdown();
	}

	function handleSetDefault(model: ModelInfo, e: MouseEvent) {
		e.stopPropagation();
		wsSend({
			type: "set_default_model",
			provider: model.provider,
			model: model.id,
		});
		discoveryState.defaultModelId = model.id;
		discoveryState.defaultProviderId = model.provider;
	}

	function handleSheetVariantSelect(variant: string, e: MouseEvent) {
		e.stopPropagation();
		wsSend({
			type: "switch_variant",
			variant,
			sessionId: sessionState.currentId ?? undefined,
		});
		discoveryState.currentVariant = variant;
	}

	function handleSheetAgentSelect(agent: AgentInfo, e: MouseEvent) {
		e.stopPropagation();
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
	}

	function handleKeydown(e: KeyboardEvent) {
		if (e.key === "Escape" && dropdownOpen) {
			closeDropdown();
		}
	}

	function handleDialogCancel(e: Event) {
		e.preventDefault();
		closeDropdown();
	}

	function handleDialogClick(e: MouseEvent) {
		if (e.target === dialogEl) {
			closeDropdown();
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
		document.addEventListener("keydown", handleKeydown);
		return () => {
			document.removeEventListener("keydown", handleKeydown);
		};
	});

	$effect(() => {
		if (!dropdownOpen || isSheetMode) return;
		updateDropdownPosition();
		window.addEventListener("resize", updateDropdownPosition);
		window.addEventListener("scroll", updateDropdownPosition, true);
		return () => {
			window.removeEventListener("resize", updateDropdownPosition);
			window.removeEventListener("scroll", updateDropdownPosition, true);
		};
	});
</script>

{#snippet modelList()}
	{#if visibleGroups.length === 0}
		<div class="model-empty py-4 px-3.5 text-center text-sm text-text-dimmer">
			No models available
		</div>
	{:else}
		{#each visibleGroups as group (group.provider.id)}
			{@const groupLocality = getGroupLocality(group)}
			<div class={providerSectionClass(group)}>
				<div
					class="model-provider-header flex items-center justify-between gap-2 py-1.5 px-3 pt-2.5 text-xs font-semibold uppercase tracking-[0.5px] text-text-dimmer"
				>
					<span class="truncate">{group.provider.name || group.provider.id}</span>
					<span
						class="shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium normal-case tracking-normal {groupLocality === 'local' ? 'border-success/35 bg-success/10 text-success' : 'border-border bg-bg/60 text-text-muted'}"
					>
						{formatLocalityLabel(groupLocality)}
					</span>
				</div>
				{#each group.models as model (model.id)}
					{@const cost = formatCost(model.cost)}
					<div class="flex items-center">
						<button
							type="button"
							class={modelItemClass(model)}
							data-model-id={model.id}
							data-provider-id={model.provider}
							onclick={(e) => handleModelClick(model, e)}
						>
							<span class="model-item-name flex-1 truncate">
								{#if isActiveModel(model)}
									<span class="model-check text-accent font-bold mr-1">&#10003;</span>
								{/if}
								{stripDateSuffix(formatModelName(model))}
								{#if isDefaultModel(model)}
									<span
										class="ml-1 text-xs text-text-dimmer font-normal"
										title="Default model">(default)</span
									>
								{/if}
							</span>
							{#if cost}
								<span
									class="model-item-cost shrink-0 text-xs text-text-dimmer whitespace-nowrap"
								>
									{cost}
								</span>
							{/if}
						</button>
						{#if !isDefaultModel(model)}
							<button
								type="button"
								class="shrink-0 inline-flex items-center justify-center min-w-[32px] min-h-[32px] max-md:min-w-[44px] max-md:min-h-[44px] mr-0.5 text-xs text-text-dimmer bg-transparent border-none cursor-pointer rounded-full hover:bg-[rgba(var(--overlay-rgb),0.06)] hover:text-text-secondary transition-colors duration-100"
								title="Set as default model"
								aria-label={`Set ${formatModelName(model)} as default model`}
								onclick={(e) => handleSetDefault(model, e)}
							>
								<Icon name="star" size={13} />
							</button>
						{:else}
							<span
								class="shrink-0 inline-flex items-center justify-center min-w-[32px] min-h-[32px] mr-0.5 text-text [&>svg]:fill-current"
								title="Default model"
							>
								<Icon name="star" size={13} />
							</span>
						{/if}
					</div>
				{/each}
			</div>
		{/each}
	{/if}
{/snippet}

<div
	id="model-display"
	class="relative inline-flex items-center gap-0.5 min-w-0 max-lg:flex-1"
	use:clickOutside={() => { if (!isSheetMode) closeDropdown(); }}
>
	<!-- Model button -->
	<button
		bind:this={triggerEl}
		type="button"
		aria-expanded={dropdownOpen}
		class="model-btn composer-ghost-btn min-w-0 max-lg:flex-1 max-w-full md:max-w-[220px] max-md:justify-start {hasModel ? '' : 'opacity-60'}"
		title="Switch model"
		onclick={toggleDropdown}
	>
		{#if hasModel}
			<span
				class="w-1.5 h-1.5 rounded-full shrink-0 {currentLocality === 'local' ? 'bg-success' : 'bg-accent'}"
				aria-hidden="true"
			></span>
		{/if}
		<span class="model-label truncate min-w-0">
			{displayName}{#if providerLocation}<span class="ms-1 text-[10px] font-normal max-md:sr-only {currentLocality === 'local' ? 'text-success' : 'text-text-muted'}" data-testid="model-locality-label">· {providerLocation}</span>{/if}
		</span>
		<Icon name="chevron-down" size={11} class="shrink-0 opacity-60" />
	</button>

	<!-- Variant badge (visible inline on desktop & 844px landscape; tucked into Model sheet on < 768px portrait) -->
	<div class="hidden md:inline-flex shrink-0">
		<ModelVariant bind:this={variantRef} onOpen={() => { closeDropdown(); }} />
	</div>

	<!-- Model picker -->
	{#if dropdownOpen}
		{#if isSheetMode}
			<!-- svelte-ignore a11y_click_events_have_key_events -->
			<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
			<dialog
				bind:this={dialogEl}
				aria-modal="true"
				aria-label="Model, effort, and agent"
				class="model-dropdown glass-dialog composer-sheet-dialog text-text font-brand"
				oncancel={handleDialogCancel}
				onclick={handleDialogClick}
			>
				<div class="flex max-h-[82dvh] flex-col">
					<header class="flex items-center justify-between gap-2 border-b border-border-subtle px-4 py-2.5 shrink-0">
						<span class="text-sm font-semibold text-text">Model &amp; Controls</span>
						<button
							type="button"
							aria-label="Close model picker"
							class="composer-ghost-btn is-icon"
							onclick={closeDropdown}
						>
							<Icon name="x" size={16} />
						</button>
					</header>

					<div class="px-3 pt-2.5 pb-2 border-b border-border-subtle shrink-0">
						<input
							type="text"
							placeholder="Search models…"
							class="w-full bg-bg/70 border border-border rounded-xl px-3 py-2 text-[16px] md:text-sm text-text outline-none placeholder:text-text-dimmer focus:border-accent/60"
							bind:value={modelQuery}
							onclick={(e) => e.stopPropagation()}
						/>
					</div>

					<div class="flex-1 overflow-y-auto px-2 pb-3 pt-2 space-y-2.5">
						{#if variants.length > 0}
							<div
								data-testid="sheet-variant-section"
								class="px-2 pb-2 border-b border-border-subtle space-y-1.5"
							>
								<div class="flex items-center justify-between text-xs font-semibold uppercase tracking-[0.5px] text-text-dimmer">
									<span>Thinking Effort</span>
									<span data-testid="sheet-variant-value" class="normal-case font-medium text-text-secondary">
										{currentVariant || "default"}
									</span>
								</div>
								<div data-testid="variant-dropdown" class="flex flex-wrap gap-1.5">
									<button
										type="button"
										data-testid="variant-option-default"
										class="composer-ghost-btn border border-border-subtle px-3 text-xs {currentVariant === '' ? 'is-active' : ''}"
										onclick={(e) => handleSheetVariantSelect("", e)}
									>
										default
									</button>
									{#each variants as v (v)}
										<button
											type="button"
											data-testid="variant-option-{v}"
											class="composer-ghost-btn border border-border-subtle px-3 text-xs {currentVariant === v ? 'is-active' : ''}"
											onclick={(e) => handleSheetVariantSelect(v, e)}
										>
											{v}
										</button>
									{/each}
								</div>
							</div>
						{/if}

						{#if visibleAgents.length > 1}
							<div
								data-testid="sheet-agent-section"
								class="px-2 pb-2 border-b border-border-subtle space-y-1.5"
							>
								<div class="text-xs font-semibold uppercase tracking-[0.5px] text-text-dimmer">
									Agent
								</div>
								<div class="flex flex-wrap gap-1.5">
									{#each visibleAgents as agent (agent.id)}
										{@const active = agent.id === effectiveAgent?.id}
										<button
											type="button"
											data-agent-id={agent.id}
											class="composer-ghost-btn border border-border-subtle px-3 text-xs {active ? 'is-active' : ''}"
											onclick={(e) => handleSheetAgentSelect(agent, e)}
										>
											{displayAgentLabel(agent)}
										</button>
									{/each}
								</div>
							</div>
						{/if}

						<div>
							{@render modelList()}
						</div>
					</div>
				</div>
			</dialog>
		{:else}
			<div
				class="model-dropdown glass-modal fixed w-[min(20rem,calc(100vw-1.5rem))] max-w-[calc(100vw-1.5rem)] max-h-[400px] overflow-y-auto rounded-2xl z-[200] pb-1.5 font-brand"
				style="left: {dropdownPos.left}px; bottom: {dropdownPos.bottom}px;"
			>
				<div class="sticky top-0 z-[1] bg-bg-surface/95 px-2.5 py-2 border-b border-border-subtle">
					<input
						type="text"
						placeholder="Search models…"
						class="w-full bg-bg/80 border border-border rounded-xl px-2.5 py-1.5 text-[16px] md:text-sm text-text outline-none placeholder:text-text-dimmer focus:border-accent/60"
						bind:value={modelQuery}
						onclick={(e) => e.stopPropagation()}
					/>
				</div>
				<div class="px-1 pt-1">
					{@render modelList()}
				</div>
			</div>
		{/if}
	{/if}
</div>
