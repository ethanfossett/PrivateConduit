<!-- ─── Secret Review Modal ────────────────────────────────────────────────── -->
<!-- Pre-send warning modal shown when outbound prompt or text attachments     -->
<!-- contain suspected secrets targeting a hosted or proxy-hosted provider.    -->

<script lang="ts">
	import type { SecretMatch } from "../../utils/secret-scanner.js";
	import Icon from "../shared/Icon.svelte";

	let {
		open = false,
		providerLabel,
		localityLabel = "Hosted",
		matches = [],
		onRedactAndSend,
		onSendAnyway,
		onCancel,
	}: {
		open: boolean;
		providerLabel: string;
		localityLabel?: string;
		matches: SecretMatch[];
		onRedactAndSend: () => void;
		onSendAnyway: () => void;
		onCancel: () => void;
	} = $props();

	function handleBackdropClick(e: MouseEvent): void {
		if (e.target === e.currentTarget) {
			onCancel();
		}
	}

	function handleKeydown(e: KeyboardEvent): void {
		if (e.key === "Escape") {
			e.preventDefault();
			onCancel();
		}
	}
</script>

<svelte:window onkeydown={open ? handleKeydown : undefined} />

{#if open}
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		data-testid="secret-review-modal"
		class="modal-backdrop fixed inset-0 bg-[rgba(var(--overlay-rgb),0.55)] backdrop-blur-[2px] flex items-center justify-center z-[320] p-4 transition-opacity duration-200 ease-linear"
		onclick={handleBackdropClick}
	>
		<div
			role="dialog"
			aria-modal="true"
			aria-labelledby="secret-review-modal-title"
			class="modal-dialog bg-bg-alt border border-border rounded-xl p-5 w-full max-w-lg max-h-[85vh] flex flex-col shadow-[0_8px_32px_rgba(var(--shadow-rgb),0.45)]"
		>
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
							Possible secrets detected
						</h2>
						{#if localityLabel}
							<span
								class="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-[rgba(var(--overlay-rgb),0.08)] border border-border text-text-muted"
							>
								{localityLabel}
							</span>
						{/if}
					</div>
					<p class="text-xs text-text-muted leading-normal mt-1">
						<span class="font-medium text-text">{providerLabel}</span> is a hosted
						provider. Review the {matches.length === 1
							? "1 match"
							: `${matches.length} matches`} found before sending.
					</p>
				</div>
			</div>

			<ul
				class="my-3 space-y-2 overflow-y-auto max-h-[40vh] pr-1 list-none p-0"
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

			<div class="flex flex-col sm:flex-row-reverse gap-2 pt-2 border-t border-border">
				<button
					type="button"
					data-testid="secret-redact-send"
					class="min-h-[44px] bg-accent border-none text-bg rounded-lg py-2 px-4 text-sm font-medium cursor-pointer hover:bg-accent-hover"
					onclick={onRedactAndSend}
				>
					Redact matches &amp; Send
				</button>
				<button
					type="button"
					data-testid="secret-send-anyway"
					class="min-h-[44px] bg-transparent border border-border text-text rounded-lg py-2 px-4 text-sm font-medium cursor-pointer hover:bg-[rgba(var(--overlay-rgb),0.06)]"
					onclick={onSendAnyway}
				>
					Send anyway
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
	</div>
{/if}
