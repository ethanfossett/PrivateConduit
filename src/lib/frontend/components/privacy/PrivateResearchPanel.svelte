<!-- ─── Shared Private Research Panel (Chat & Code) ────────────────────────── -->
<!-- Reusable Liquid Glass Mullvad-backed web research panel.                  -->
<!-- Desktop: frosted slide-up panel (max-h-[40dvh]) above composer.           -->
<!-- Mobile (< 768px or coarse pointer): native <dialog>.showModal() bottom    -->
<!-- sheet (.glass-dialog, max-h-[85dvh], safe-area-inset-bottom, dark scrim). -->

<script lang="ts">
	import { onMount } from "svelte";
	import type { ResearchSearchResult } from "../../../privacy/mullvad-search.js";
	import {
		redactSecretsInText,
		type SecretMatch,
		scanTextForSecrets,
	} from "../../utils/secret-scanner.js";
	import SecretReviewModal from "../input/SecretReviewModal.svelte";
	import Icon from "../shared/Icon.svelte";

	let {
		mode,
		targetLabel,
		query = $bindable(""),
		searchResult = null,
		busy = false,
		readingIndex = null,
		error = "",
		mullvadChecking = false,
		mullvadAvailable = false,
		mullvadBlocked = false,
		selectedIndices = [],
		includeInTurn = $bindable(false),
		onQueryInput,
		onSearch,
		onReadSource,
		onToggleSource,
		onAttach,
		onSecretDetected,
		onClose,
	}: {
		mode: "chat" | "code";
		targetLabel: string;
		query?: string;
		searchResult: ResearchSearchResult | null;
		busy: boolean;
		readingIndex?: number | null;
		error?: string;
		mullvadChecking?: boolean;
		mullvadAvailable: boolean;
		mullvadBlocked: boolean;
		selectedIndices?: number[];
		includeInTurn?: boolean;
		onQueryInput?: () => void;
		onSearch: (query: string, options?: { allowSecretsOnce?: boolean }) => void;
		onReadSource: (index: number) => void;
		onToggleSource?: (index: number) => void;
		onAttach?: (indices: number[]) => void;
		onSecretDetected?: (matches: SecretMatch[], query: string) => void;
		onClose: () => void;
	} = $props();

	let isMobileSheet = $state(false);
	let dialogEl: HTMLDialogElement | undefined = $state();
	let previouslyFocused: HTMLElement | null = null;
	let localSecretReview = $state<{
		matches: SecretMatch[];
		query: string;
	} | null>(null);

	const searchBlocked = $derived(
		mullvadBlocked || (!mullvadAvailable && !mullvadChecking),
	);
	const canSubmit = $derived(
		!busy &&
			!mullvadChecking &&
			!searchBlocked &&
			mullvadAvailable &&
			query.trim().length > 0,
	);
	const selectedSet = $derived(new Set(selectedIndices));

	onMount(() => {
		if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
			return;
		}
		const mq = window.matchMedia("(max-width: 767px), (pointer: coarse)");
		isMobileSheet = mq.matches;
		const onChange = (event: MediaQueryListEvent) => {
			isMobileSheet = event.matches;
		};
		mq.addEventListener("change", onChange);
		return () => mq.removeEventListener("change", onChange);
	});

	$effect(() => {
		const el = dialogEl;
		if (!isMobileSheet || !el) return;
		if (!el.open) {
			previouslyFocused =
				document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
			if (typeof el.showModal === "function") {
				el.showModal();
			} else {
				el.setAttribute("open", "");
			}
		}
		return () => {
			if (el.open) {
				if (typeof el.close === "function") {
					el.close();
				} else {
					el.removeAttribute("open");
				}
			}
			previouslyFocused?.focus();
			previouslyFocused = null;
		};
	});

	function safeHostname(url: string): string {
		try {
			return new URL(url).hostname || url;
		} catch {
			return url;
		}
	}

	function handleSubmit(event: SubmitEvent): void {
		event.preventDefault();
		const trimmed = query.trim();
		if (!trimmed || !canSubmit) return;

		const matches = scanTextForSecrets(trimmed, "Research Query");
		if (matches.length > 0) {
			if (onSecretDetected) {
				onSecretDetected(matches, trimmed);
			} else {
				localSecretReview = { matches, query: trimmed };
			}
			return;
		}

		onSearch(trimmed);
	}

	function handleRedactAndSearch(): void {
		const current = localSecretReview;
		if (!current) return;
		localSecretReview = null;
		const redacted = redactSecretsInText(current.query, current.matches);
		query = redacted;
		onSearch(redacted);
	}

	function handleSendAnywaySearch(): void {
		const current = localSecretReview;
		if (!current) return;
		localSecretReview = null;
		onSearch(current.query, { allowSecretsOnce: true });
	}

	function handleCancelSecretReview(): void {
		localSecretReview = null;
	}

	function handleDialogCancel(event: Event): void {
		event.preventDefault();
		onClose();
	}

	function handleDialogBackdropClick(event: MouseEvent): void {
		if (event.target === dialogEl) {
			onClose();
		}
	}

	function handleAttachClick(): void {
		if (!onAttach || selectedIndices.length === 0 || busy) return;
		onAttach([...selectedIndices].sort((a, b) => a - b));
	}
</script>

{#snippet panelBody()}
	<!-- Header bar -->
	<div class="flex items-center justify-between gap-2 border-b border-[var(--glass-border-subtle)] px-4 py-2.5 shrink-0">
		<div class="flex items-center gap-2 min-w-0">
			{#if searchBlocked}
				<Icon name="shield-alert" size={16} class="text-warning shrink-0" />
			{:else if mullvadAvailable}
				<Icon name="shield-check" size={16} class="text-success shrink-0" />
			{:else}
				<Icon name="shield" size={16} class="text-text-muted shrink-0" />
			{/if}
			<div class="min-w-0">
				<h2 class="text-sm font-semibold text-text truncate">
					Private Research
				</h2>
				<p role="status" class="text-[11px] text-text-muted truncate">
					{#if mullvadChecking}
						Verifying Mullvad VPN tunnel…
					{:else if mullvadAvailable && !mullvadBlocked}
						Mullvad exit verified
					{:else}
						Mullvad tunnel unverified — fail-closed
					{/if}
				</p>
			</div>
		</div>
		<button
			type="button"
			disabled={busy}
			aria-label="Close private research"
			class="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-transparent text-text-muted transition-colors hover:bg-bg-alt hover:text-text disabled:opacity-50 cursor-pointer touch-manipulation"
			onclick={onClose}
		>
			<Icon name="x" size={18} />
		</button>
	</div>

	<!-- Scrollable content area (opaque cards inside, ZERO backdrop-filter in scroll items) -->
	<div
		class="flex-1 min-h-0 overflow-y-auto px-4 py-3 space-y-3 {isMobileSheet
			? 'pb-[calc(env(safe-area-inset-bottom,0px)+16px)]'
			: ''}"
	>
		{#if searchBlocked}
			<div
				data-testid="research-blocked-banner"
				role="alert"
				class="flex items-start gap-2 rounded-xl border border-warning/40 bg-warning-bg px-3 py-2.5 text-xs text-warning"
			>
				<Icon name="shield-alert" size={15} class="shrink-0 mt-0.5" />
				<span>
					Mullvad tunnel unverified — web search blocked (fail-closed)
				</span>
			</div>
		{/if}

		{#if error}
			<p
				role="alert"
				class="rounded-xl border border-error/35 bg-error/10 px-3 py-2 text-xs text-error"
			>
				{error}
			</p>
		{/if}

		<form class="space-y-2" onsubmit={handleSubmit}>
			<label class="block text-xs font-medium text-text-secondary" for="private-research-query">
				Review your web query
			</label>
			<p class="text-[11px] text-text-muted leading-snug">
				Queries leave only through Mullvad VPN and are scanned for secrets before sending.
			</p>
			<div class="flex flex-wrap items-stretch gap-2">
				<input
					id="private-research-query"
					data-testid="research-query-input"
					type="search"
					class="min-h-[44px] min-w-0 flex-1 rounded-xl border border-border bg-bg px-3 py-2 text-[16px] text-text placeholder:text-text-muted focus:border-accent/60 focus:outline-none disabled:opacity-50"
					placeholder="Search documentation or web…"
					bind:value={query}
					maxlength="400"
					disabled={busy || searchBlocked}
					oninput={() => onQueryInput?.()}
				/>
				<button
					type="submit"
					data-testid="research-run-btn"
					class="inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1.5 rounded-xl bg-accent px-4 py-2 text-sm font-medium text-[var(--color-accent-fg)] transition-opacity hover:opacity-90 disabled:opacity-40 cursor-pointer disabled:cursor-default touch-manipulation"
					disabled={!canSubmit}
				>
					<Icon name="search" size={15} />
					<span>{busy && readingIndex === null ? "Searching…" : "Run search"}</span>
				</button>
			</div>
		</form>

		{#if searchResult}
			{#if searchResult.sources.length === 0}
				<p class="rounded-xl border border-border bg-bg-surface px-3 py-2.5 text-xs text-text-muted">
					No sources found for this query.
				</p>
			{:else}
				<ol class="space-y-2.5 list-none p-0">
					{#each searchResult.sources as source, sourceIndex (source.url + ":" + sourceIndex)}
						{@const isSelected = selectedSet.has(sourceIndex)}
						{@const isReadingThis = readingIndex === sourceIndex}
						<li
							class="rounded-xl border p-3 space-y-1.5 bg-bg-surface transition-colors {mode === 'code' && isSelected
								? 'border-accent/50'
								: 'border-border'}"
						>
							<div class="flex items-start gap-2.5">
								{#if mode === "code" && onToggleSource}
									<label class="inline-flex min-h-[44px] min-w-[44px] -ml-2 -mt-2 items-center justify-center cursor-pointer shrink-0 touch-manipulation">
										<input
											type="checkbox"
											checked={isSelected}
											disabled={busy}
											aria-label={`Select source ${sourceIndex + 1}: ${source.title || safeHostname(source.url)}`}
											class="h-4 w-4 accent-[var(--color-accent)] cursor-pointer"
											onchange={() => onToggleSource(sourceIndex)}
										/>
									</label>
								{/if}
								<div class="min-w-0 flex-1 space-y-1">
									<p class="font-medium text-text leading-snug break-words">
										<span class="text-text-muted font-mono text-xs mr-1">
											[{sourceIndex + 1}]
										</span>
										{source.title || safeHostname(source.url)}
									</p>
									<p class="text-[11px] text-text-muted font-mono truncate">
										{safeHostname(source.url)}
									</p>
									<p class="text-xs text-text-secondary break-words leading-relaxed">
										{source.snippet}
									</p>
								</div>
							</div>

							<div class="pt-1">
								{#if source.excerpt}
									<details class="rounded-lg border border-border-subtle bg-bg px-2.5 py-2" open>
										<summary class="cursor-pointer text-xs font-medium text-accent select-none">
											Reviewed page excerpt
										</summary>
										<p class="mt-2 whitespace-pre-wrap break-words text-xs text-text-secondary leading-relaxed">
											{source.excerpt}
										</p>
									</details>
								{:else}
									<button
										type="button"
										data-testid="research-read-btn"
										class="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-border bg-bg-alt px-3 py-1.5 text-xs font-medium text-text-secondary transition-colors hover:border-accent/40 hover:text-text disabled:opacity-45 cursor-pointer disabled:cursor-default touch-manipulation"
										disabled={busy || readingIndex !== null || searchBlocked}
										onclick={() => onReadSource(sourceIndex)}
									>
										<Icon name="file-text" size={13} />
										<span>
											{isReadingThis
												? "Reading through Mullvad…"
												: "Read excerpt through Mullvad"}
										</span>
									</button>
								{/if}
							</div>
						</li>
					{/each}
				</ol>

				{#if mode === "code"}
					<div class="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--glass-border-subtle)] pt-3">
						<span class="text-xs text-text-muted">
							{selectedIndices.length === 0
								? "Select one or more sources to attach"
								: `${selectedIndices.length} ${selectedIndices.length === 1 ? "source" : "sources"} selected`}
						</span>
						<button
							type="button"
							data-testid="research-attach-btn"
							disabled={busy || selectedIndices.length === 0}
							class="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl bg-accent px-4 py-2 text-xs font-medium text-[var(--color-accent-fg)] transition-opacity hover:opacity-90 disabled:opacity-40 cursor-pointer disabled:cursor-default touch-manipulation"
							onclick={handleAttachClick}
						>
							<Icon name="check" size={14} />
							<span>{targetLabel}</span>
						</button>
					</div>
				{:else}
					<label class="flex min-h-[44px] items-center gap-2.5 rounded-xl border border-border bg-bg-surface px-3 py-2 cursor-pointer touch-manipulation">
						<input
							type="checkbox"
							data-testid="research-attach-btn"
							bind:checked={includeInTurn}
							disabled={busy}
							class="h-4 w-4 shrink-0 accent-[var(--color-accent)] cursor-pointer"
						/>
						<span class="text-xs text-text-secondary leading-snug">
							{targetLabel}
						</span>
					</label>
				{/if}
			{/if}
		{/if}
	</div>
{/snippet}

{#if isMobileSheet}
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
	<dialog
		bind:this={dialogEl}
		data-testid="private-research-panel"
		aria-modal="true"
		aria-label="Private web research"
		oncancel={handleDialogCancel}
		onclick={handleDialogBackdropClick}
		class="glass-dialog fixed inset-x-0 bottom-0 top-auto m-0 mt-auto flex max-h-[85dvh] w-full max-w-none flex-col overflow-hidden rounded-t-[24px] rounded-b-none border-x-0 border-b-0 p-0 text-sm text-text"
	>
		<div class="mx-auto mt-2 h-1 w-10 rounded-full bg-border shrink-0" aria-hidden="true"></div>
		{@render panelBody()}
	</dialog>
{:else}
	<section
		data-testid="private-research-panel"
		aria-label="Private web research"
		class="glass-bar mx-auto flex max-h-[40dvh] w-full max-w-[760px] flex-col overflow-hidden rounded-t-2xl border border-b-0 text-sm text-text"
	>
		{@render panelBody()}
	</section>
{/if}

<SecretReviewModal
	open={localSecretReview !== null}
	providerLabel="Mullvad Web Search"
	localityLabel="Web Search"
	matches={localSecretReview?.matches ?? []}
	onRedactAndSend={handleRedactAndSearch}
	onSendAnyway={handleSendAnywaySearch}
	onCancel={handleCancelSecretReview}
/>
