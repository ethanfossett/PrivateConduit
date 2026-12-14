<!-- ─── Fuzzy File Finder ───────────────────────────────────────────────────── -->
<!-- Quick-open modal (Cmd/Ctrl+P) for fuzzy-searching project files. -->
<!-- Mounted by ChatLayout; opens selected files directly in FileViewer. -->

<script lang="ts">
	import { tick } from "svelte";
	import {
		fileTreeState,
		isSensitiveAutocompletePath,
		requestFileTree,
	} from "../../stores/file-tree.svelte.js";
	import {
		closeMobileSidebar,
		confirm,
		openFileViewer,
		uiState,
	} from "../../stores/ui.svelte.js";
	import { wsSend } from "../../stores/ws.svelte.js";
	import {
		buildHighlightSegments,
		type FuzzyFileMatch,
		fuzzyMatchFiles,
	} from "../../utils/fuzzy-file-search.js";
	import BlockGrid from "../shared/BlockGrid.svelte";
	import Icon from "../shared/Icon.svelte";

	let {
		visible = false,
		onClose,
	}: {
		visible?: boolean;
		onClose?: () => void;
	} = $props();

	// ─── State ──────────────────────────────────────────────────────────────────

	let query = $state("");
	let activeIndex = $state(0);
	let showSensitive = $state(false);
	let dialogEl: HTMLDialogElement | undefined = $state();
	let previouslyFocused: HTMLElement | null = null;
	let inputEl: HTMLInputElement | undefined = $state();
	let listEl: HTMLDivElement | undefined = $state();

	// ─── Derived results ────────────────────────────────────────────────────────

	const results = $derived(
		visible
			? fuzzyMatchFiles(fileTreeState?.entries ?? [], query, {
					includeSensitive: showSensitive,
					includeDirectories: false,
					limit: 50,
				})
			: [],
	);

	const sensitiveHiddenCount = $derived.by(() => {
		if (!visible || showSensitive) return 0;
		let count = 0;
		for (const entry of fileTreeState?.entries ?? []) {
			if (!entry.endsWith("/") && isSensitiveAutocompletePath(entry)) {
				count++;
			}
		}
		return count;
	});

	// ─── Lifecycle effects ──────────────────────────────────────────────────────

	// Preload file tree when modal opens, open native top-layer dialog, reset query, and focus input.
	$effect(() => {
		const el = dialogEl;
		if (!visible) {
			query = "";
			activeIndex = 0;
			if (el?.open) {
				if (typeof el.close === "function") el.close();
				else el.removeAttribute("open");
				previouslyFocused?.focus();
				previouslyFocused = null;
			}
			return;
		}
		if (el && !el.open) {
			previouslyFocused =
				document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
			if (typeof el.showModal === "function") el.showModal();
			else el.setAttribute("open", "");
		}
		if (!fileTreeState.loaded && !fileTreeState.loading) {
			requestFileTree();
			wsSend({ type: "get_file_tree" });
		}
		void tick().then(() => {
			inputEl?.focus();
		});
	});

	// Reset active selection when query or filter changes.
	$effect(() => {
		// Track reactive dependencies
		void query;
		void showSensitive;
		activeIndex = 0;
	});

	// Keep activeIndex in bounds when results shrink.
	$effect(() => {
		if (results.length === 0) {
			activeIndex = 0;
		} else if (activeIndex >= results.length) {
			activeIndex = results.length - 1;
		}
	});

	// Scroll active result into view.
	$effect(() => {
		if (!visible || !listEl || results.length === 0) return;
		const idx = activeIndex;
		const item = listEl.querySelector<HTMLElement>(`[data-finder-idx="${idx}"]`);
		item?.scrollIntoView({ block: "nearest" });
	});

	// ─── Handlers ───────────────────────────────────────────────────────────────

	function close() {
		onClose?.();
	}

	async function selectMatch(match: FuzzyFileMatch) {
		if (match.sensitive) {
			const ok = await confirm(
				`"${match.path}" is marked as a sensitive file. The server blocks reading sensitive files unless CONDUIT_ALLOW_SENSITIVE_FILES=1 is enabled. Open anyway?`,
				"Open",
			);
			if (!ok) {
				inputEl?.focus();
				return;
			}
		}
		openFileViewer(match.path);
		wsSend({ type: "get_file_content", path: match.path });
		if (uiState.mobileSidebarOpen) {
			closeMobileSidebar();
		}
		close();
	}

	function handleKeydown(e: KeyboardEvent) {
		if (!visible || uiState.confirmDialog) return;

		if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			close();
			return;
		}

		if (e.key === "ArrowDown") {
			e.preventDefault();
			if (results.length > 0) {
				activeIndex = (activeIndex + 1) % results.length;
			}
			return;
		}

		if (e.key === "ArrowUp") {
			e.preventDefault();
			if (results.length > 0) {
				activeIndex = (activeIndex - 1 + results.length) % results.length;
			}
			return;
		}

		if (e.key === "Enter") {
			const chosen = results[activeIndex];
			if (chosen) {
				e.preventDefault();
				void selectMatch(chosen);
			}
		}
	}

	function handleDialogCancel(e: Event) {
		e.preventDefault();
		if (uiState.confirmDialog) return;
		close();
	}

	function handleBackdropClick(e: MouseEvent) {
		if (e.target === dialogEl && !uiState.confirmDialog) {
			close();
		}
	}
</script>

{#if visible}
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
	<dialog
		bind:this={dialogEl}
		id="fuzzy-file-finder"
		data-testid="fuzzy-file-finder"
		aria-modal="true"
		aria-label="Quick open file"
		oncancel={handleDialogCancel}
		onkeydown={handleKeydown}
		onclick={handleBackdropClick}
		class="fixed mx-auto mt-[8dvh] md:mt-[12dvh] mb-auto w-[calc(100%-1.5rem)] max-w-xl max-h-[80dvh] overflow-hidden rounded-xl border border-border bg-bg-alt p-0 text-text shadow-[0_12px_40px_rgba(var(--shadow-rgb),0.45)] backdrop:bg-[rgba(var(--overlay-rgb),0.55)] backdrop:backdrop-blur-[2px]"
	>
		<div
			class="w-full max-h-[80dvh] flex flex-col overflow-hidden"
		>
			<!-- Search header -->
			<div class="flex items-center gap-2 px-3 py-2.5 border-b border-border-subtle shrink-0">
				<Icon name="search" size={16} class="text-text-muted shrink-0" />
				<input
					bind:this={inputEl}
					type="text"
					data-testid="fuzzy-finder-input"
					bind:value={query}
					placeholder="Quick open file… (e.g. fvf or file viewer)"
					spellcheck="false"
					autocomplete="off"
					autocapitalize="off"
					autocorrect="off"
					class="flex-1 min-w-0 bg-transparent border-none outline-none text-text text-[16px] md:text-sm font-mono placeholder:text-text-dimmer"
				/>
				{#if query}
					<button
						type="button"
						class="flex items-center justify-center w-7 h-7 max-md:min-w-[44px] max-md:min-h-[44px] rounded-md border-none bg-transparent text-text-muted hover:text-text hover:bg-[rgba(var(--overlay-rgb),0.05)] cursor-pointer shrink-0"
						title="Clear search"
						onclick={() => {
							query = "";
							inputEl?.focus();
						}}
					>
						<Icon name="x" size={14} />
					</button>
				{/if}
				<button
					type="button"
					class="flex items-center justify-center w-7 h-7 max-md:min-w-[44px] max-md:min-h-[44px] rounded-md border-none bg-transparent text-text-muted hover:text-text hover:bg-[rgba(var(--overlay-rgb),0.05)] cursor-pointer shrink-0"
					title="Close (Esc)"
					onclick={close}
				>
					<Icon name="x" size={16} />
				</button>
			</div>

			<!-- Results list -->
			<div
				bind:this={listEl}
				role="listbox"
				aria-label="Matching files"
				class="flex-1 overflow-y-auto py-1"
			>
				{#if fileTreeState.loading && !fileTreeState.loaded}
					<div class="flex items-center justify-center py-8 text-text-dimmer text-sm">
						<BlockGrid cols={5} mode="fast" blockSize={1.5} gap={0.5} class="shrink-0" />
						<span class="ml-2">Loading file index…</span>
					</div>
				{:else if results.length === 0}
					<div class="text-center py-8 px-4 text-text-dimmer text-sm">
						{#if query.trim()}
							No matching files for "{query.trim()}"
						{:else}
							No files indexed yet
						{/if}
					</div>
				{:else}
					{#each results as match, idx (match.path)}
						{@const isActive = idx === activeIndex}
						{@const baseSegments = buildHighlightSegments(match.basename, match.matchIndices, match.directory.length)}
						{@const dirSegments = match.directory ? buildHighlightSegments(match.directory, match.matchIndices, 0) : []}
						<button
							type="button"
							role="option"
							aria-selected={isActive}
							data-testid="fuzzy-finder-item"
							data-finder-idx={idx}
							data-path={match.path}
							class="w-full min-h-[44px] px-3 py-1.5 flex items-center gap-2.5 text-left border-none cursor-pointer transition-colors duration-75 {isActive
								? 'bg-accent/15 text-text'
								: 'bg-transparent text-text-secondary hover:bg-[rgba(var(--overlay-rgb),0.04)]'}"
							onmouseenter={() => {
								activeIndex = idx;
							}}
							onclick={() => {
								void selectMatch(match);
							}}
						>
							<Icon
								name={match.sensitive ? "lock" : "file-code"}
								size={15}
								class="shrink-0 {match.sensitive ? 'text-warning' : isActive ? 'text-accent' : 'text-text-dimmer'}"
							/>
							<div class="flex-1 min-w-0 flex flex-col">
								<span class="font-mono text-sm truncate leading-snug">
									{#each baseSegments as seg}
										{#if seg.matched}<mark class="bg-transparent text-accent font-semibold">{seg.text}</mark>{:else}{seg.text}{/if}
									{/each}
								</span>
								{#if match.directory}
									<span class="font-mono text-xs text-text-dimmer truncate leading-tight">
										{#each dirSegments as seg}
											{#if seg.matched}<mark class="bg-transparent text-accent font-semibold">{seg.text}</mark>{:else}{seg.text}{/if}
										{/each}
									</span>
								{/if}
							</div>
							{#if match.sensitive}
								<span
									class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium bg-warning/15 text-warning border border-warning/30 shrink-0"
									title="Blocked by server unless CONDUIT_ALLOW_SENSITIVE_FILES=1"
								>
									<Icon name="lock" size={11} />
									Sensitive
								</span>
							{/if}
						</button>
					{/each}
				{/if}
			</div>

			<!-- Footer: sensitive toggle + keyboard hints -->
			<div class="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-t border-border-subtle bg-bg/50 text-xs text-text-dimmer shrink-0">
				<label class="inline-flex items-center gap-2 cursor-pointer select-none max-md:min-h-[44px]">
					<input
						type="checkbox"
						bind:checked={showSensitive}
						class="accent-accent cursor-pointer"
					/>
					<span>
						Show sensitive files
						{#if sensitiveHiddenCount > 0}
							<span class="text-text-muted">({sensitiveHiddenCount} hidden)</span>
						{/if}
					</span>
				</label>
				<div class="hidden sm:flex items-center gap-2 text-[11px] text-text-dimmer">
					<span><kbd class="px-1 py-0.5 rounded bg-bg-alt border border-border-subtle font-mono">↑↓</kbd> navigate</span>
					<span><kbd class="px-1 py-0.5 rounded bg-bg-alt border border-border-subtle font-mono">Enter</kbd> open</span>
					<span><kbd class="px-1 py-0.5 rounded bg-bg-alt border border-border-subtle font-mono">Esc</kbd> close</span>
				</div>
			</div>
			{#if showSensitive}
				<div class="flex items-center gap-1.5 px-3 py-1.5 border-t border-warning/25 bg-warning/10 text-[11px] text-warning shrink-0">
					<Icon name="triangle-alert" size={12} class="shrink-0" />
					<span>Sensitive files are blocked by the server unless <code class="font-mono">CONDUIT_ALLOW_SENSITIVE_FILES=1</code>.</span>
				</div>
			{/if}
		</div>
	</dialog>
{/if}
