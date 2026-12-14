<!-- ─── System Prompt Modal ────────────────────────────────────────────────── -->
<!-- Per-chat custom system prompt editor on native <dialog>.showModal().      -->
<!-- Scans outbound system prompt text for secrets when targeting Cloud models -->
<!-- before dispatching `set_system_prompt`.                                   -->

<script lang="ts">
	import { onDestroy } from "svelte";
	import Icon from "../shared/Icon.svelte";
	import {
		discoveryState,
		getActiveModel,
		getCurrentProviderLocality,
	} from "../../stores/discovery.svelte.js";
	import { sessionState } from "../../stores/session.svelte.js";
	import { wsSend } from "../../stores/ws.svelte.js";
	import {
		formatLocalityLabel,
		isHostedLocality,
	} from "../../utils/provider-locality.js";
	import {
		type SecretMatch,
		scanOutboundPayload,
	} from "../../utils/secret-scanner.js";
	import {
		formatActiveProviderLabel,
		type SecretReviewDecision,
	} from "../input/composer-commands.js";
	import SecretReviewModal from "../input/SecretReviewModal.svelte";

	// ─── Props ──────────────────────────────────────────────────────────────────

	let {
		visible = false,
		onClose,
	}: { visible: boolean; onClose?: () => void } = $props();

	// ─── State ──────────────────────────────────────────────────────────────────

	let draft = $state("");
	let dialogEl: HTMLDialogElement | undefined = $state();
	let previouslyFocused: HTMLElement | null = null;
	/** Plain (non-reactive) marker of the chat the draft was seeded from. */
	let seededKey = "";

	let secretReview = $state<{
		matches: SecretMatch[];
		providerLabel: string;
		localityLabel: string;
		resolve: (decision: SecretReviewDecision) => void;
	} | null>(null);

	function requestSecretReview(
		matches: SecretMatch[],
		providerLabel: string,
		localityLabel: string,
	): Promise<SecretReviewDecision> {
		if (secretReview) {
			secretReview.resolve("cancel");
			secretReview = null;
		}
		return new Promise((resolve) => {
			secretReview = { matches, providerLabel, localityLabel, resolve };
		});
	}

	function resolveSecretReview(decision: SecretReviewDecision): void {
		if (!secretReview) return;
		const current = secretReview;
		secretReview = null;
		current.resolve(decision);
	}

	onDestroy(() => {
		if (secretReview) {
			secretReview.resolve("cancel");
			secretReview = null;
		}
	});

	// Seed the editor from the active chat's prompt when the modal opens, or
	// when the active chat changes while it is open. Re-seeding stops once the
	// user starts editing (key no longer changes).
	$effect(() => {
		if (!visible) {
			seededKey = "";
			return;
		}
		const id = sessionState.currentId ?? "";
		if (id !== seededKey) {
			seededKey = id;
			draft = discoveryState.systemPrompt;
		}
	});

	$effect(() => {
		const el = dialogEl;
		if (!el) return;
		if (visible) {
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

	const hasSession = $derived(!!sessionState.currentId);
	const dirty = $derived(draft.trim() !== discoveryState.systemPrompt.trim());

	// ─── Handlers ───────────────────────────────────────────────────────────────

	function close() {
		onClose?.();
	}

	async function save() {
		if (!hasSession) return;
		let outboundText = draft;
		let allowSecretsOnce = false;
		const locality = getCurrentProviderLocality();
		if (outboundText.trim().length > 0 && isHostedLocality(locality)) {
			const scan = scanOutboundPayload({ promptText: outboundText });
			if (scan.hasSecrets) {
				const providerLabel = formatActiveProviderLabel(
					discoveryState.providers,
					discoveryState.currentProviderId,
					discoveryState.currentModelId,
					getActiveModel(),
				);
				const decision = await requestSecretReview(
					scan.matches,
					providerLabel,
					formatLocalityLabel(locality),
				);
				if (decision === "cancel") return;
				if (decision === "send_anyway") {
					allowSecretsOnce = true;
				} else if (decision === "redact") {
					outboundText = scan.redactAll().promptText;
					draft = outboundText;
				}
			}
		}
		wsSend({
			type: "set_system_prompt",
			text: outboundText,
			sessionId: sessionState.currentId ?? undefined,
			...(allowSecretsOnce && { allowSecretsOnce: true }),
		});
		close();
	}

	function clear() {
		draft = "";
		if (hasSession) {
			wsSend({
				type: "set_system_prompt",
				text: "",
				sessionId: sessionState.currentId ?? undefined,
			});
		}
		close();
	}

	function handleCancel(e: Event) {
		e.preventDefault();
		if (secretReview) return;
		close();
	}

	function handleDialogClick(e: MouseEvent) {
		if (e.target === dialogEl && !secretReview) close();
	}

	function handleKeydown(e: KeyboardEvent) {
		if (secretReview) return;
		if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			close();
		}
		if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void save();
	}
</script>

{#if visible}
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
	<dialog
		bind:this={dialogEl}
		id="system-prompt-modal"
		aria-modal="true"
		aria-labelledby="system-prompt-title"
		oncancel={handleCancel}
		onkeydown={handleKeydown}
		onclick={handleDialogClick}
		class="fixed m-auto max-h-[90dvh] w-[calc(100%-2rem)] max-w-lg overflow-hidden rounded-xl border border-border bg-bg-alt p-0 text-text shadow-[0_8px_32px_rgba(var(--shadow-rgb),0.4)] backdrop:bg-[rgba(var(--overlay-rgb),0.5)] backdrop:backdrop-blur-[2px]"
	>
		<div class="modal-dialog flex max-h-[90dvh] flex-col overflow-y-auto p-5">
			<div class="flex items-center gap-2 mb-1">
				<Icon name="file-text" size={15} class="text-text-muted shrink-0" />
				<h2 id="system-prompt-title" class="text-sm font-semibold text-text">System prompt</h2>
			</div>
			<p class="text-xs text-text-dimmer leading-normal mb-3">
				Appended to this chat's system prompt on every message.
			</p>

			<textarea
				id="system-prompt-input"
				rows="8"
				spellcheck="false"
				placeholder="You are a helpful assistant&hellip;"
				class="w-full box-border bg-bg border border-border rounded-lg text-text text-[16px] md:text-sm font-mono leading-normal p-2.5 resize-y outline-none min-h-[120px] max-h-[50dvh] placeholder:text-text-muted focus:border-accent"
				bind:value={draft}
				disabled={!hasSession}
			></textarea>

			{#if !hasSession}
				<p class="text-xs text-text-dimmer mt-2">
					Open or create a chat to set its system prompt.
				</p>
			{/if}

			<div class="flex items-center justify-between gap-2 mt-4">
				<button
					type="button"
					class="bg-transparent border border-border text-text-muted rounded-lg py-1.5 px-3 max-md:min-h-[44px] text-sm cursor-pointer hover:bg-[rgba(var(--overlay-rgb),0.05)] disabled:opacity-40 disabled:cursor-default"
					onclick={clear}
					disabled={!hasSession || draft.length === 0}
				>
					Clear
				</button>
				<div class="flex gap-2">
					<button
						type="button"
						class="bg-transparent border border-border text-text-muted rounded-lg py-1.5 px-4 max-md:min-h-[44px] text-sm cursor-pointer hover:bg-[rgba(var(--overlay-rgb),0.05)]"
						onclick={close}
					>
						Cancel
					</button>
					<button
						type="button"
						class="bg-accent border-none text-bg rounded-lg py-1.5 px-4 max-md:min-h-[44px] text-sm font-medium cursor-pointer hover:bg-accent-hover disabled:opacity-40 disabled:cursor-default"
						onclick={() => void save()}
						disabled={!hasSession || !dirty}
					>
						Save
					</button>
				</div>
			</div>
		</div>
	</dialog>
{/if}

<SecretReviewModal
	open={secretReview !== null}
	providerLabel={secretReview?.providerLabel ?? ""}
	localityLabel={secretReview?.localityLabel ?? "Cloud"}
	matches={secretReview?.matches ?? []}
	onRedactAndSend={() => resolveSecretReview("redact")}
	onSendAnyway={() => resolveSecretReview("send_anyway")}
	onCancel={() => resolveSecretReview("cancel")}
/>
