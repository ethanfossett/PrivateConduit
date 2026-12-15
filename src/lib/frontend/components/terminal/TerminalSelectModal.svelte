<!--
  TerminalSelectModal — Native <dialog> modal displaying ANSI-stripped, wrap-safe
  terminal output inside a native selectable <pre> so iPhone Safari users can
  drag native text selection handles or copy scoped ranges cleanly.
  Emitted inside the lazy TerminalPanel chunk (zero entry JS/CSS impact).
-->
<script lang="ts">
	import { tick } from "svelte";
	import {
		getTerminalBufferText,
		getTerminalLastCommandOutput,
	} from "../../stores/terminal.svelte.js";
	import { copyToClipboard } from "../../utils/clipboard.js";
	import Icon from "../shared/Icon.svelte";

	type ModalScope = "last-cmd" | 25 | 50 | 100 | "all";

	let {
		open,
		ptyId,
		tabTitle,
		onClose,
		onCopied,
	}: {
		open: boolean;
		ptyId: string;
		tabTitle: string;
		onClose: () => void;
		onCopied?: (message: string) => void;
	} = $props();

	let dialogEl: HTMLDialogElement | null = $state(null);
	let preEl: HTMLPreElement | null = $state(null);
	let scope: ModalScope = $state(50);
	let wrapLines: boolean = $state(true);
	let snapshotText: string = $state("");
	let savedSelection: string = $state("");
	let feedback: string = $state("");
	let feedbackTimer: ReturnType<typeof setTimeout> | null = null;

	const scopeOptions: readonly { id: ModalScope; label: string; testId: string }[] = [
		{ id: "last-cmd", label: "Last Cmd", testId: "term-select-scope-last-cmd" },
		{ id: 25, label: "25", testId: "term-select-scope-25" },
		{ id: 50, label: "50", testId: "term-select-scope-50" },
		{ id: 100, label: "100", testId: "term-select-scope-100" },
		{ id: "all", label: "All", testId: "term-select-scope-all" },
	];

	function clearFeedbackTimer() {
		if (feedbackTimer !== null) {
			clearTimeout(feedbackTimer);
			feedbackTimer = null;
		}
	}

	function setFeedback(message: string) {
		clearFeedbackTimer();
		feedback = message;
		feedbackTimer = setTimeout(() => {
			feedbackTimer = null;
			feedback = "";
		}, 2500);
	}

	function extractForScope(targetScope: ModalScope): string {
		if (!ptyId) return "";
		if (targetScope === "last-cmd") {
			return getTerminalLastCommandOutput(ptyId);
		}
		if (targetScope === "all") {
			return getTerminalBufferText(ptyId, Number.POSITIVE_INFINITY);
		}
		return getTerminalBufferText(ptyId, targetScope);
	}

	function scrollToBottom() {
		if (preEl) {
			preEl.scrollTop = preEl.scrollHeight;
		}
	}

	function refreshSnapshot(targetScope: ModalScope = scope) {
		savedSelection = "";
		snapshotText = extractForScope(targetScope);
		void tick().then(scrollToBottom);
	}

	function selectScope(nextScope: ModalScope) {
		scope = nextScope;
		refreshSnapshot(nextScope);
	}

	function readLiveSelection(): string {
		if (typeof window === "undefined" || !preEl) return "";
		const sel = window.getSelection();
		if (!sel || sel.isCollapsed || sel.rangeCount === 0) return "";
		const anchorInside = sel.anchorNode ? preEl.contains(sel.anchorNode) : false;
		const focusInside = sel.focusNode ? preEl.contains(sel.focusNode) : false;
		if (!anchorInside && !focusInside) return "";
		return sel.toString();
	}

	function handleSelectionChange() {
		if (!open || !preEl || typeof window === "undefined") return;
		const sel = window.getSelection();
		if (!sel) return;
		const anchorInside = sel.anchorNode ? preEl.contains(sel.anchorNode) : false;
		const focusInside = sel.focusNode ? preEl.contains(sel.focusNode) : false;
		if (!sel.isCollapsed && (anchorInside || focusInside)) {
			const text = sel.toString();
			if (text.length > 0) {
				savedSelection = text;
			}
		} else if (sel.isCollapsed && anchorInside) {
			// User tapped inside <pre> to clear selection; do NOT clear when tapping
			// outside (e.g. tapping the footer "Copy Selection" button on iOS Safari).
			savedSelection = "";
		}
	}

	function handleCopySelection() {
		// Synchronously resolve text inside the user-gesture click handler before
		// invoking clipboard APIs so iOS Safari preserves gesture activation.
		const text = readLiveSelection() || savedSelection;
		if (!text) {
			setFeedback("Select text above first");
			return;
		}
		void copyToClipboard(text).then((ok) => {
			if (ok) {
				setFeedback("Copied selection");
				onCopied?.("Copied selection");
			} else {
				setFeedback("Unable to copy");
			}
		});
	}

	function handleCopyAll() {
		const text = snapshotText;
		if (!text) {
			setFeedback("No terminal output to copy");
			return;
		}
		void copyToClipboard(text).then((ok) => {
			if (ok) {
				const label =
					scope === "last-cmd"
						? "Copied last command"
						: scope === "all"
							? "Copied all output"
							: `Copied last ${scope} lines`;
				setFeedback(label);
				onCopied?.(label);
			} else {
				setFeedback("Unable to copy");
			}
		});
	}

	function handleDialogCancel(e: Event) {
		e.preventDefault();
		onClose();
	}

	function handleBackdropClick(e: MouseEvent) {
		if (e.target === dialogEl) {
			onClose();
		}
	}

	function preventSelectionLoss(e: MouseEvent | PointerEvent) {
		e.preventDefault();
	}

	$effect(() => {
		if (!dialogEl) return;
		if (open) {
			feedback = "";
			refreshSnapshot(scope);
			if (!dialogEl.open) {
				dialogEl.showModal();
			}
			void tick().then(scrollToBottom);
		} else if (dialogEl.open) {
			dialogEl.close();
		}
	});

	$effect(() => {
		if (!open || typeof document === "undefined") return;
		document.addEventListener("selectionchange", handleSelectionChange);
		return () => {
			document.removeEventListener("selectionchange", handleSelectionChange);
			clearFeedbackTimer();
		};
	});
</script>

<dialog
	bind:this={dialogEl}
	data-testid="term-select-modal"
	aria-labelledby="term-select-modal-title"
	class="glass-dialog term-select-dialog fixed m-auto max-h-[90dvh] w-[calc(100%-1.5rem)] max-w-3xl overflow-hidden rounded-2xl p-0 text-text"
	oncancel={handleDialogCancel}
	onclick={handleBackdropClick}
>
	<div
		class="term-select-shell flex flex-col max-h-[90dvh] min-h-0"
		style="padding-left: env(safe-area-inset-left, 0px); padding-right: env(safe-area-inset-right, 0px); padding-bottom: env(safe-area-inset-bottom, 0px);"
	>
		<!-- Header -->
		<div class="flex items-center justify-between gap-2 px-3.5 py-2.5 border-b border-border shrink-0">
			<div class="min-w-0 flex items-center gap-2">
				<Icon name="copy" size={15} class="text-accent shrink-0" />
				<h2
					id="term-select-modal-title"
					class="text-sm font-semibold text-text truncate m-0"
				>
					Select Terminal Output
				</h2>
				{#if tabTitle}
					<span class="text-xs text-text-dimmer truncate hidden sm:inline">
						{tabTitle}
					</span>
				{/if}
			</div>
			<button
				type="button"
				class="term-select-ctrl inline-flex items-center justify-center rounded-lg border-none bg-transparent text-text-muted cursor-pointer px-2 py-1 hover:text-text hover:bg-bg-alt"
				title="Close"
				aria-label="Close select terminal output"
				onclick={onClose}
			>
				<Icon name="x" size={16} />
			</button>
		</div>

		<!-- Scope & view controls -->
		<div class="flex flex-wrap items-center justify-between gap-1.5 px-3 py-2 border-b border-border bg-bg-alt/60 shrink-0">
			<div class="flex items-center gap-1 flex-wrap" role="group" aria-label="Output scope">
				{#each scopeOptions as opt (opt.id)}
					<button
						type="button"
						data-testid={opt.testId}
						aria-pressed={scope === opt.id}
						class="term-select-ctrl px-2.5 py-1 rounded-lg border text-xs font-medium cursor-pointer transition-[color,background,border-color] duration-100 {scope === opt.id
							? 'bg-accent-bg text-accent border-accent'
							: 'bg-bg text-text-muted border-border hover:text-text'}"
						onclick={() => selectScope(opt.id)}
					>
						{opt.label}
					</button>
				{/each}
			</div>
			<div class="flex items-center gap-1">
				<button
					type="button"
					data-testid="term-select-refresh-btn"
					class="term-select-ctrl inline-flex items-center justify-center gap-1 px-2.5 py-1 rounded-lg border border-border bg-bg text-text-muted text-xs font-medium cursor-pointer hover:text-text hover:bg-bg-surface"
					title="Refresh terminal output"
					aria-label="Refresh terminal output"
					onclick={() => refreshSnapshot(scope)}
				>
					<Icon name="refresh-cw" size={13} />
					<span>Refresh</span>
				</button>
				<button
					type="button"
					data-testid="term-select-wrap-btn"
					aria-pressed={wrapLines}
					class="term-select-ctrl inline-flex items-center justify-center px-2.5 py-1 rounded-lg border text-xs font-medium cursor-pointer transition-[color,background,border-color] duration-100 {wrapLines
						? 'bg-accent-bg text-accent border-accent'
						: 'bg-bg text-text-muted border-border hover:text-text'}"
					title="Toggle line wrapping"
					onclick={() => {
						wrapLines = !wrapLines;
					}}
				>
					Wrap
				</button>
			</div>
		</div>

		<!-- Native selectable output buffer (zero backdrop-filter inside scroll area) -->
		<div class="term-select-scroll-wrap flex-1 min-h-[140px] overflow-hidden bg-code-bg flex flex-col">
			{#if snapshotText}
				<pre
					bind:this={preEl}
					data-testid="term-select-pre"
					class="term-select-pre flex-1 m-0 p-3 text-xs leading-relaxed text-text overflow-y-auto {wrapLines
						? 'term-select-wrap'
						: 'term-select-nowrap'}"
				>{snapshotText}</pre>
			{:else}
				<pre
					bind:this={preEl}
					data-testid="term-select-pre"
					class="term-select-pre flex-1 m-0 p-3 text-xs leading-relaxed text-text-dimmer italic overflow-y-auto"
				>No terminal output yet.</pre>
			{/if}
		</div>

		<!-- Footer actions -->
		<div class="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 border-t border-border shrink-0">
			<span
				data-testid="term-select-feedback"
				role="status"
				aria-live="polite"
				class="text-xs text-accent min-h-[1rem] truncate"
			>
				{#if feedback}
					{feedback}
				{:else if savedSelection}
					Selection ready ({savedSelection.length} chars)
				{/if}
			</span>
			<div class="flex items-center gap-1.5 ml-auto">
				<button
					type="button"
					data-testid="term-select-copy-selection"
					class="term-select-ctrl inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded-lg border text-xs font-medium cursor-pointer transition-[color,background,border-color] duration-100 {savedSelection
						? 'bg-accent text-bg border-accent hover:opacity-90'
						: 'bg-bg text-text border-border hover:bg-bg-alt'}"
					onmousedown={preventSelectionLoss}
					onclick={handleCopySelection}
				>
					<Icon name="copy" size={13} />
					<span>Copy Selection</span>
				</button>
				<button
					type="button"
					data-testid="term-select-copy-all"
					disabled={!snapshotText}
					class="term-select-ctrl inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded-lg border border-border bg-bg text-text text-xs font-medium cursor-pointer hover:bg-bg-alt disabled:opacity-40 disabled:cursor-default"
					onclick={handleCopyAll}
				>
					<span>Copy All</span>
				</button>
				<button
					type="button"
					data-testid="term-select-close"
					class="term-select-ctrl inline-flex items-center justify-center px-3 py-1.5 rounded-lg border border-border bg-transparent text-text-muted text-xs font-medium cursor-pointer hover:text-text hover:bg-bg-alt"
					onclick={onClose}
				>
					Close
				</button>
			</div>
		</div>
	</div>
</dialog>

<style>
	.term-select-scroll-wrap,
	.term-select-pre {
		backdrop-filter: none;
		-webkit-backdrop-filter: none;
	}

	.term-select-pre {
		user-select: text;
		-webkit-user-select: text;
		-webkit-touch-callout: default;
		touch-action: pan-y pan-x;
		font-family: var(--font-mono);
		overscroll-behavior: contain;
	}

	.term-select-wrap {
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		word-break: break-word;
		overflow-x: hidden;
	}

	.term-select-nowrap {
		white-space: pre;
		overflow-x: auto;
	}

	@media (max-width: 768px), (pointer: coarse) {
		.term-select-ctrl {
			min-height: 44px;
			min-width: 44px;
		}
	}
</style>
