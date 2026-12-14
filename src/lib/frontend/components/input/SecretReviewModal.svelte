<!-- ─── Secret Review Modal ────────────────────────────────────────────────── -->
<!-- Pre-send warning modal (native <dialog>.showModal() top-layer) shown when -->
<!-- outbound prompts, files, terminal snippets, or handoffs contain suspected -->
<!-- secrets targeting a Cloud or Local Proxy → Cloud provider.                -->

<script lang="ts">
	import type { SecretMatch } from "../../utils/secret-scanner.js";
	import Icon from "../shared/Icon.svelte";

	let {
		open = false,
		providerLabel,
		localityLabel = "Cloud",
		matches = [],
		localModelHint,
		onSwitchToLocal,
		onRedactAndSend,
		onSendAnyway,
		onCancel,
	}: {
		open: boolean;
		providerLabel: string;
		localityLabel?: string;
		matches: SecretMatch[];
		localModelHint?: string | undefined;
		onSwitchToLocal?: (() => void) | undefined;
		onRedactAndSend: () => void;
		onSendAnyway: () => void;
		onCancel: () => void;
	} = $props();

	let dialogEl: HTMLDialogElement | undefined = $state();
	let previouslyFocused: HTMLElement | null = null;

	$effect(() => {
		const el = dialogEl;
		if (!el) return;
		if (open) {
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
		} else if (el.open) {
			if (typeof el.close === "function") {
				el.close();
			} else {
				el.removeAttribute("open");
			}
			previouslyFocused?.focus();
			previouslyFocused = null;
		}
	});

	function handleCancel(e: Event): void {
		e.preventDefault();
		onCancel();
	}

	function handleDialogClick(e: MouseEvent): void {
		if (e.target === dialogEl) {
			onCancel();
		}
	}

	function handleKeydown(e: KeyboardEvent): void {
		if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			onCancel();
		}
	}
</script>

{#if open}
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
	<dialog
		bind:this={dialogEl}
		data-testid="secret-review-modal"
		aria-modal="true"
		aria-labelledby="secret-review-modal-title"
		aria-describedby="secret-review-modal-desc"
		oncancel={handleCancel}
		onkeydown={handleKeydown}
		onclick={handleDialogClick}
		class="fixed m-auto max-h-[90dvh] w-[calc(100%-1.5rem)] max-w-lg overflow-hidden rounded-xl border border-border bg-bg-alt p-0 text-text shadow-[0_8px_32px_rgba(var(--shadow-rgb),0.45)] backdrop:bg-[rgba(var(--overlay-rgb),0.55)] backdrop:backdrop-blur-[2px]"
	>
		<div class="modal-dialog flex max-h-[90dvh] flex-col p-5">
			<div class="flex items-start gap-2.5 mb-2">
				<Icon
					name="triangle-alert"
					size={18}
					class="text-warning shrink-0 mt-0.5"
				/>
				<div class="min-w-0 flex-1">
					<div class="flex items-center flex-wrap gap-2">
						<h2
							id="secret-review-modal-title"
							class="text-sm font-semibold text-text"
						>
							Sending paused — possible secrets found
						</h2>
						{#if localityLabel}
							<span
								class="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-warning-bg border border-warning/35 text-warning"
							>
								{localityLabel}
							</span>
						{/if}
					</div>
					<p
						id="secret-review-modal-desc"
						class="text-xs text-text-muted leading-normal mt-1"
					>
						<span class="font-medium text-text">{providerLabel}</span> runs in the
						cloud. Conduit paused this send after spotting {matches.length === 1
							? "1 item that looks like a secret"
							: `${matches.length} items that look like secrets`}. Mask them before
						sending, or cancel to edit.
					</p>
				</div>
			</div>

			<ul
				class="my-3 space-y-2 overflow-y-auto max-h-[38dvh] pr-1 list-none p-0"
			>
				{#each matches as match (match.id)}
					<li
						class="bg-bg border border-border rounded-lg px-3 py-2 flex flex-col gap-1"
					>
						<div class="flex items-center justify-between gap-2 flex-wrap">
							<span class="text-xs font-medium text-text">{match.label}</span>
							<span
								class="inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-medium bg-[rgba(var(--overlay-rgb),0.08)] text-text-muted"
							>
								{match.source}
							</span>
						</div>
						<code
							class="font-mono text-xs text-text-muted break-all select-all"
						>
							{match.maskedPreview}
						</code>
					</li>
				{/each}
			</ul>

			{#if localModelHint}
				<div class="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-success/30 bg-success/10 px-3 py-2 text-xs text-success">
					<span>
						Tip: Switch to <strong class="font-medium">{localModelHint}</strong> to keep this entirely on-device.
					</span>
					{#if onSwitchToLocal}
						<button
							type="button"
							data-testid="secret-switch-local"
							class="min-h-[36px] rounded-md border border-success/40 bg-bg px-2.5 py-1 text-xs font-medium text-success cursor-pointer hover:bg-success/15"
							onclick={onSwitchToLocal}
						>
							Switch to On-Device
						</button>
					{/if}
				</div>
			{/if}

			<div class="flex flex-col sm:flex-row-reverse gap-2 pt-2 border-t border-border">
				<button
					type="button"
					data-testid="secret-redact-send"
					class="min-h-[44px] bg-accent border-none text-bg rounded-lg py-2 px-4 text-sm font-medium cursor-pointer hover:bg-accent-hover"
					onclick={onRedactAndSend}
				>
					Mask secrets &amp; send (Recommended)
				</button>
				<button
					type="button"
					data-testid="secret-send-anyway"
					class="min-h-[44px] bg-transparent border border-border text-text rounded-lg py-2 px-4 text-sm font-medium cursor-pointer hover:bg-[rgba(var(--overlay-rgb),0.06)]"
					onclick={onSendAnyway}
				>
					Send unmasked once
				</button>
				<button
					type="button"
					data-testid="secret-cancel"
					class="min-h-[44px] bg-transparent border border-border text-text-muted rounded-lg py-2 px-4 text-sm cursor-pointer hover:bg-[rgba(var(--overlay-rgb),0.05)] sm:mr-auto"
					onclick={onCancel}
				>
					Cancel
				</button>
			</div>
		</div>
	</dialog>
{/if}
