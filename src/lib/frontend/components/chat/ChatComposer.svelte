<script lang="ts">
	import { onMount } from "svelte";
	import type {
		ChatAttachment,
		ChatConversation,
		ChatDocumentCitation,
		ChatDocumentReview,
		ChatModel,
		ChatReasoning,
	} from "../../../chat/types.js";
	import type { DraftPdf } from "../../utils/chat-file-drafts.js";
	import {
		observeSheetViewport,
		syncModalDialog,
	} from "../../utils/sheet-mode.svelte.js";
	import ComposerDock from "../input/ComposerDock.svelte";
	import Icon from "../shared/Icon.svelte";
	import ChatDictation from "./ChatDictation.svelte";
	import ChatLiveVoice from "./ChatLiveVoice.svelte";

	let {
		chat,
		text = $bindable(""),
		attachments,
		pdfDraft,
		pdfReview,
		deleteFilesOnEnd = false,
		models,
		selectedModel = $bindable(""),
		modelChoice,
		supportsReasoning,
		reasoning = $bindable<ChatReasoning | "">(""),
		filesEnabled,
		searchEnabled,
		showSearch,
		liveEnabled,
		liveActive = $bindable(false),
		liveRequest,
		liveVoice = $bindable<{
			interrupt: () => Promise<void>;
			start: () => Promise<void>;
		} | undefined>(undefined),
		dictationActive = $bindable(false),
		keyboardOpen = false,
		editFrom,
		busy,
		sending,
		showHandoff,
		filesBusy,
		onInputChange,
		onSend,
		onStop,
		onEndEdit,
		onAttach,
		onRemoveAttachment,
		onOpenFiles,
		onUpdatePdfDraft,
		onReviewPdfs,
		onClosePdfReview,
		onToggleDeleteFilesOnEnd,
		onRedactSelection,
		onRemoveReviewedPage,
		onToggleSearch,
		onSpeechStop,
		onDictationTranscript,
		onSpokenTranscript,
		onSpokenInterrupt,
	}: {
		chat: ChatConversation;
		text: string;
		attachments: ChatAttachment[];
		pdfDraft: DraftPdf[];
		pdfReview: ChatDocumentReview | null;
		deleteFilesOnEnd?: boolean;
		models: ChatModel[];
		selectedModel: string;
		modelChoice: ChatModel | undefined;
		supportsReasoning: boolean;
		reasoning: ChatReasoning | "";
		filesEnabled: boolean;
		searchEnabled: boolean;
		showSearch: boolean;
		liveEnabled: boolean;
		liveActive: boolean;
		liveRequest: string | null;
		liveVoice:
			| { interrupt: () => Promise<void>; start: () => Promise<void> }
			| undefined;
		dictationActive: boolean;
		keyboardOpen?: boolean;
		editFrom: number | null;
		busy: boolean;
		sending: boolean;
		showHandoff: boolean;
		filesBusy: boolean;
		onInputChange: (value: string) => void;
		onSend: (event: SubmitEvent) => void;
		onStop: () => void;
		onEndEdit: () => void;
		onAttach: (event: Event) => void;
		onRemoveAttachment: (index: number) => void;
		onOpenFiles: (page?: ChatDocumentCitation) => void;
		onUpdatePdfDraft: (next: DraftPdf[]) => void;
		onReviewPdfs: () => void;
		onClosePdfReview: () => void;
		onToggleDeleteFilesOnEnd?: ((next: boolean) => void) | undefined;
		onRedactSelection: (id: string, page: number) => void;
		onRemoveReviewedPage: (id: string, page: number) => void;
		onToggleSearch: () => void;
		onSpeechStop: () => void;
		onDictationTranscript: (chatId: string, transcript: string) => boolean;
		onSpokenTranscript: (prompt: string) => Promise<void>;
		onSpokenInterrupt: (requestId: string, played: number) => Promise<void>;
	} = $props();

	let formEl: HTMLFormElement | undefined = $state();
	let textareaEl: HTMLTextAreaElement | undefined = $state();
	let toolsWrap: HTMLDivElement | undefined = $state();
	let modelPickerWrap: HTMLDivElement | undefined = $state();
	let toolsDialogEl: HTMLDialogElement | undefined = $state();
	let modelDialogEl: HTMLDialogElement | undefined = $state();
	let toolsOpen = $state(false);
	let modelPickerOpen = $state(false);
	let isCoarsePointer = $state(false);
	let isSheetMode = $state(false);
	let liveStatus = $state<"idle" | "connecting" | "listening">("idle");
	let dictationStatus = $state("");

	const REASONING_OPTIONS: Array<{
		value: ChatReasoning | "";
		label: string;
		short: string;
	}> = [
		{ value: "", label: "Default", short: "" },
		{ value: "low", label: "Fast", short: "Fast" },
		{ value: "high", label: "Think deeper", short: "Deep" },
	];

	const sendLabel = $derived(
		pdfDraft.length
			? "Send with excerpts"
			: editFrom === null
				? "Send"
				: "Send edit",
	);

	const canSend = $derived(
		!busy &&
			(!sending || liveActive) &&
			!showHandoff &&
			!dictationActive &&
			!filesBusy &&
			text.trim().length > 0,
	);

	const hasActiveTools = $derived(
		showSearch || attachments.length > 0 || pdfDraft.length > 0,
	);

	const showModelPicker = $derived(
		models.length > 0 || supportsReasoning || (Boolean(selectedModel) && !modelChoice),
	);

	const modelTriggerLabel = $derived(
		modelChoice?.label ??
			(selectedModel ? "Model unavailable" : "Select model"),
	);

	const reasoningLabel = $derived(
		REASONING_OPTIONS.find((opt) => opt.value === reasoning)?.label ?? "Default",
	);

	const reasoningShort = $derived(
		REASONING_OPTIONS.find((opt) => opt.value === reasoning)?.short ?? "",
	);

	onMount(() => {
		const unsubSheet = observeSheetViewport((next) => {
			isSheetMode = next;
		});
		if (typeof window.matchMedia !== "function") return unsubSheet;
		const mq = window.matchMedia("(pointer: coarse)");
		isCoarsePointer = mq.matches;
		const onChange = (event: MediaQueryListEvent) => {
			isCoarsePointer = event.matches;
		};
		mq.addEventListener("change", onChange);
		return () => {
			mq.removeEventListener("change", onChange);
			unsubSheet();
		};
	});

	$effect(() => {
		if (isSheetMode) {
			syncModalDialog(toolsDialogEl, toolsOpen);
		}
	});

	$effect(() => {
		if (isSheetMode) {
			syncModalDialog(modelDialogEl, modelPickerOpen);
		}
	});

	$effect(() => {
		if ((!toolsOpen && !modelPickerOpen) || isSheetMode) return;
		const onPointerDown = (event: MouseEvent) => {
			const target = event.target as Node;
			if (toolsOpen && toolsWrap && !toolsWrap.contains(target)) {
				toolsOpen = false;
			}
			if (
				modelPickerOpen &&
				modelPickerWrap &&
				!modelPickerWrap.contains(target)
			) {
				modelPickerOpen = false;
			}
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				toolsOpen = false;
				modelPickerOpen = false;
			}
		};
		document.addEventListener("mousedown", onPointerDown);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("mousedown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown);
		};
	});

	function autoResize() {
		if (!textareaEl) return;
		const maxH =
			typeof window !== "undefined" && window.innerHeight <= 450
				? 68
				: typeof window !== "undefined" && window.innerWidth < 768
					? 120
					: 160;
		textareaEl.style.height = "auto";
		textareaEl.style.height = `${Math.min(textareaEl.scrollHeight, maxH)}px`;
	}

	$effect(() => {
		void text;
		autoResize();
	});

	function handleKeydown(event: KeyboardEvent) {
		if (event.key !== "Enter" || event.isComposing) return;
		if (event.metaKey || event.ctrlKey) {
			event.preventDefault();
			if (canSend) formEl?.requestSubmit();
			return;
		}
		if (!event.shiftKey && !isCoarsePointer) {
			event.preventDefault();
			if (canSend) formEl?.requestSubmit();
		}
	}

	function selectModel(modelId: string) {
		if (selectedModel !== modelId) {
			selectedModel = modelId;
			reasoning = "";
		}
		if (!supportsReasoning) {
			modelPickerOpen = false;
		} else if (!isSheetMode) {
			modelPickerOpen = false;
		}
	}

	function selectReasoning(next: ChatReasoning | "") {
		reasoning = next;
		modelPickerOpen = false;
	}
</script>

{#snippet toolsItems()}
	{#if filesEnabled}
		<button
			type="button"
			class="flex min-h-[40px] max-md:min-h-[44px] w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-sm text-text hover:bg-[rgba(var(--overlay-rgb),0.06)] disabled:opacity-50 cursor-pointer"
			disabled={busy || sending}
			onclick={() => {
				toolsOpen = false;
				onOpenFiles();
			}}
		>
			<Icon name="file-text" size={16} class="text-text-muted shrink-0" />
			<span>+ PDF</span>
		</button>
	{/if}
	<label
		class="flex min-h-[40px] max-md:min-h-[44px] w-full cursor-pointer items-center gap-2.5 rounded-xl px-3 py-2 text-sm text-text hover:bg-[rgba(var(--overlay-rgb),0.06)]"
	>
		<Icon name="paperclip" size={16} class="text-text-muted shrink-0" />
		<span>Attach text files</span>
		<input
			type="file"
			accept="text/*,.md,.json,.csv,.log"
			multiple
			disabled={busy}
			onchange={(event) => {
				toolsOpen = false;
				onAttach(event);
			}}
			class="sr-only"
		/>
	</label>
	{#if searchEnabled}
		<button
			type="button"
			class="flex min-h-[40px] max-md:min-h-[44px] w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-sm text-text hover:bg-[rgba(var(--overlay-rgb),0.06)] disabled:opacity-50 cursor-pointer"
			disabled={busy}
			aria-expanded={showSearch}
			onclick={() => {
				toolsOpen = false;
				onToggleSearch();
			}}
		>
			<Icon name="search" size={16} class="text-text-muted shrink-0" />
			<span>{showSearch ? "Close private research" : "Private research"}</span>
		</button>
	{/if}
{/snippet}

{#snippet modelPickerContent()}
	{#if models.length > 0 || (selectedModel && !modelChoice)}
		<div class="space-y-0.5">
			<div class="px-2.5 pt-1 pb-1 text-[11px] font-semibold uppercase tracking-[0.5px] text-text-dimmer">
				Model
			</div>
			{#if selectedModel && !modelChoice}
				<div class="px-3 py-2 text-xs text-text-muted">Model unavailable</div>
			{/if}
			{#each models as model (model.id)}
				{@const active = (selectedModel || modelChoice?.id) === model.id}
				<button
					type="button"
					data-testid={`chat-model-option-${model.id}`}
					class="flex min-h-[40px] max-md:min-h-[44px] w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-sm cursor-pointer transition-colors hover:bg-[rgba(var(--overlay-rgb),0.06)] {active ? 'text-accent font-medium' : 'text-text'}"
					onclick={() => selectModel(model.id)}
				>
					<span class="flex items-center gap-2 min-w-0 truncate">
						{#if active}
							<span class="text-accent font-bold text-xs shrink-0">&#10003;</span>
						{:else}
							<span class="w-[10px] shrink-0"></span>
						{/if}
						<span class="truncate">{model.label}</span>
					</span>
					<span
						class="shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium {model.local ? 'border-success/35 bg-success/10 text-success' : 'border-border bg-bg/60 text-text-muted'}"
					>
						{model.local ? "Local" : "Cloud"}
					</span>
				</button>
			{/each}
		</div>
	{/if}

	{#if supportsReasoning}
		<div
			class="{models.length > 0 ? 'mt-2 border-t border-border-subtle pt-2' : ''} space-y-1"
		>
			<div class="px-2.5 pb-1 text-[11px] font-semibold uppercase tracking-[0.5px] text-text-dimmer">
				Reasoning effort
			</div>
			<div class="flex flex-wrap gap-1.5 px-1.5 pb-1">
				{#each REASONING_OPTIONS as opt (opt.value || "default")}
					{@const active = reasoning === opt.value}
					<button
						type="button"
						data-testid={`chat-reasoning-option-${opt.value || "default"}`}
						disabled={busy || sending}
						class="composer-ghost-btn border border-border-subtle px-3 text-xs {active ? 'is-active' : ''}"
						onclick={() => selectReasoning(opt.value)}
					>
						{opt.label}
					</button>
				{/each}
			</div>
		</div>
	{/if}
{/snippet}

<ComposerDock
	asForm={true}
	bind:formEl
	capsuleId="chat-composer-capsule"
	{keyboardOpen}
	onsubmit={onSend}
>
	{#snippet above()}
		<div class="space-y-2 mb-1.5 empty:hidden">
			{#if editFrom !== null}
				<p class="flex items-center justify-between px-2 text-xs text-text-muted">
					<span>
						Editing the latest prompt{#if chat.messages[editFrom]?.documents?.length} · Add and review a PDF to include it again{/if}
					</span>
					<button
						type="button"
						class="composer-chip-btn px-2 underline hover:text-text"
						disabled={dictationActive}
						onclick={onEndEdit}
					>
						Cancel edit
					</button>
				</p>
			{/if}

			{#if liveEnabled}
				{#key chat.id}
					<ChatLiveVoice
						bind:this={liveVoice}
						{chat}
						requestId={liveRequest}
						disabled={busy || sending || dictationActive}
						renderIdleTrigger={false}
						onActivity={(active) => {
							liveActive = active;
							if (active) onSpeechStop();
						}}
						onStatus={(next) => (liveStatus = next)}
						onTranscript={onSpokenTranscript}
						onInterrupt={onSpokenInterrupt}
					/>
				{/key}
			{/if}

			{#if pdfReview}
				<section
					class="max-h-[32dvh] space-y-3 overflow-auto rounded-2xl border border-border bg-bg-surface p-3 text-sm"
					aria-label={`PDF excerpts for ${modelChoice?.label ?? "Private Conduit"}`}
				>
					<div class="flex justify-between gap-3">
						<h2 class="font-medium">PDF excerpts for {modelChoice?.label ?? "Private Conduit"}</h2>
						<button
							type="button"
							class="text-xs underline"
							disabled={busy || sending}
							onclick={onClosePdfReview}
						>
							Close review
						</button>
					</div>
					<p class="text-xs text-text-muted">
						Sending includes the text shown below and its page numbers. Trim an excerpt or select text and tap Redact selection.
						Redactions apply to the model excerpt; original PDFs stay on your workstation until deleted.
					</p>
					{#if onToggleDeleteFilesOnEnd}
						<label class="flex min-h-[40px] sm:min-h-[28px] items-center gap-2 text-xs text-text cursor-pointer select-none">
							<input
								type="checkbox"
								checked={deleteFilesOnEnd}
								disabled={busy || sending}
								onchange={(event) => onToggleDeleteFilesOnEnd(event.currentTarget.checked)}
								class="h-4 w-4 accent-accent cursor-pointer"
							/>
							<span>Auto-delete PDF when chat ends</span>
						</label>
					{/if}
					{#each pdfReview.documents as file (file.id)}
						{#each file.pages as excerpt (excerpt.page)}
							<div class="space-y-1 border-t border-border pt-2">
								<label
									for={`pdf-excerpt-${file.id}-${excerpt.page}`}
									class="block font-medium"
								>
									{file.name} · Page {excerpt.page}
								</label>
								<textarea
									id={`pdf-excerpt-${file.id}-${excerpt.page}`}
									rows="4"
									maxlength="2400"
									spellcheck={false}
									autocomplete="off"
									autocapitalize="off"
									disabled={busy || sending}
									bind:value={excerpt.excerpt}
									class="w-full rounded-lg border border-border bg-bg p-2 text-[16px] md:text-[14px] leading-[1.45]"
								></textarea>
								<div class="flex flex-wrap gap-3 text-xs">
									<button
										type="button"
										class="underline"
										disabled={busy || sending}
										onclick={() => onRedactSelection(file.id, excerpt.page)}
									>
										Redact selection
									</button>
									<button
										type="button"
										class="underline"
										disabled={busy || sending}
										onclick={() => onRemoveReviewedPage(file.id, excerpt.page)}
									>
										Remove page
									</button>
								</div>
							</div>
						{/each}
					{:else}
						<p>All pages were removed. Review again or detach the PDFs.</p>
					{/each}
				</section>
			{/if}
		</div>
	{/snippet}

	{#snippet top()}
		{#if dictationStatus}
			<div
				class="flex items-center justify-between gap-2 px-2.5 pt-1 pb-0.5 text-xs text-text-muted"
				role="status"
			>
				<span class="truncate">{dictationStatus}</span>
			</div>
		{/if}
	{/snippet}

	<label class="sr-only" for="chat-message">Message</label>
	<textarea
		bind:this={textareaEl}
		id="chat-message"
		placeholder={`Message ${modelChoice?.label ?? "Private Conduit"}`}
		maxlength="24000"
		rows="1"
		enterkeyhint={isCoarsePointer ? "enter" : "send"}
		disabled={busy || (sending && !liveActive)}
		bind:value={text}
		oninput={(event) => {
			autoResize();
			onInputChange(event.currentTarget.value);
		}}
		onkeydown={handleKeydown}
		class="composer-textarea text-[16px] md:text-[14px]"
	></textarea>

	{#snippet chips()}
		{#if attachments.length}
			<ul class="flex flex-wrap gap-1.5 px-2 pb-1.5 text-xs" aria-label="Attachments">
				{#each attachments as file, index}
					<li class="inline-flex items-center gap-1.5 rounded-full border border-border bg-bg-alt pl-2.5 pr-1 py-0.5">
						<span class="max-w-[180px] truncate">{file.name}</span>
						<button
							type="button"
							class="composer-chip-btn px-2 underline text-text-muted hover:text-text"
							disabled={busy}
							onclick={() => onRemoveAttachment(index)}
						>
							Remove
						</button>
					</li>
				{/each}
			</ul>
		{/if}

		{#if pdfDraft.length}
			<div class="max-h-36 space-y-1.5 overflow-auto px-2 pb-2 text-xs" aria-label="PDF attachments">
				{#each pdfDraft as item (item.file.id)}
					<div class="flex flex-wrap items-center gap-2 rounded-xl border border-border-subtle bg-bg-alt p-2">
						<button
							type="button"
							class="min-w-0 flex-1 break-words text-left underline"
							onclick={() =>
								onOpenFiles({
									id: item.file.id,
									name: item.file.name,
									page: 1,
									excerpt: "",
								})}
						>
							{item.file.name}
						</button>
						<input
							aria-label={`Pages for ${item.file.name}`}
							placeholder="Auto pages"
							maxlength="64"
							disabled={busy || sending}
							class="w-28 rounded-lg border border-border bg-bg px-2 py-1 text-[16px] md:text-xs"
							value={item.pageInput}
							oninput={(event) => {
								onUpdatePdfDraft(
									pdfDraft.map((entry) =>
										entry.file.id === item.file.id
											? { ...entry, pageInput: event.currentTarget.value }
											: entry,
									),
								);
							}}
						/>
						<button
							type="button"
							class="composer-chip-btn px-2 underline text-text-muted hover:text-text"
							disabled={busy || sending}
							onclick={() =>
								onUpdatePdfDraft(
									pdfDraft.filter((entry) => entry.file.id !== item.file.id),
								)}
						>
							Detach
						</button>
					</div>
				{/each}
				<button
					type="button"
					class="composer-chip-btn px-1 font-medium text-accent underline disabled:opacity-50"
					disabled={busy || sending || !text.trim()}
					onclick={onReviewPdfs}
				>
					Review PDF excerpts
				</button>
			</div>
		{/if}
	{/snippet}

	{#snippet toolbar()}
		<div class="composer-toolbar" data-testid="chat-composer-toolbar">
			<div class="flex min-w-0 flex-1 flex-nowrap items-center gap-1">
				<!-- Consolidated + tools & attachments button -->
				<div bind:this={toolsWrap} class="relative shrink-0">
					<button
						type="button"
						class="composer-ghost-btn is-icon shrink-0"
						class:is-active={hasActiveTools}
						aria-label="Tools and attachments"
						aria-expanded={toolsOpen}
						disabled={busy}
						onclick={() => {
							modelPickerOpen = false;
							toolsOpen = !toolsOpen;
						}}
					>
						<Icon name="plus" size={18} />
					</button>

					{#if toolsOpen}
						{#if isSheetMode}
							<!-- svelte-ignore a11y_click_events_have_key_events -->
							<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
							<dialog
								bind:this={toolsDialogEl}
								data-testid="chat-tools-sheet"
								aria-modal="true"
								aria-label="Tools and attachments"
								class="glass-dialog composer-sheet-dialog text-text font-brand"
								oncancel={(e) => {
									e.preventDefault();
									toolsOpen = false;
								}}
								onclick={(e) => {
									if (e.target === toolsDialogEl) toolsOpen = false;
								}}
							>
								<div class="flex max-h-[82dvh] flex-col">
									<header class="flex items-center justify-between gap-2 border-b border-border-subtle px-4 py-2.5 shrink-0">
										<span class="text-sm font-semibold text-text">Tools &amp; Attachments</span>
										<button
											type="button"
											aria-label="Close tools menu"
											class="composer-ghost-btn is-icon"
											onclick={() => (toolsOpen = false)}
										>
											<Icon name="x" size={16} />
										</button>
									</header>
									<div class="flex-1 overflow-y-auto p-2 space-y-0.5">
										{@render toolsItems()}
									</div>
								</div>
							</dialog>
						{:else}
							<div
								class="glass-modal absolute bottom-[calc(100%+10px)] left-0 z-30 flex min-w-[228px] flex-col gap-0.5 rounded-2xl p-1.5 text-sm"
							>
								{@render toolsItems()}
							</div>
						{/if}
					{/if}
				</div>

				<!-- Unified Liquid Glass Model & Effort Picker -->
				{#if showModelPicker}
					<div bind:this={modelPickerWrap} class="relative inline-flex items-center gap-1 min-w-0 max-md:flex-1">
						<button
							id="chat-model-picker-btn"
							data-testid="chat-model-picker-btn"
							type="button"
							aria-label="Chat model"
							aria-expanded={modelPickerOpen}
							disabled={busy}
							class="composer-ghost-btn min-w-0 max-w-full md:max-w-[220px] max-md:justify-start"
							onclick={() => {
								toolsOpen = false;
								modelPickerOpen = !modelPickerOpen;
							}}
						>
							<span
								class="w-1.5 h-1.5 rounded-full shrink-0 {modelChoice?.local ? 'bg-success' : 'bg-accent'}"
								aria-hidden="true"
							></span>
							<span class="truncate min-w-0">
								{modelTriggerLabel}{#if supportsReasoning && reasoningShort}<span class="md:hidden text-text-muted font-normal"> · {reasoningShort}</span>{/if}
							</span>
							<Icon name="chevron-down" size={11} class="shrink-0 opacity-60" />
						</button>

						{#if supportsReasoning}
							<button
								data-testid="chat-reasoning-picker-btn"
								type="button"
								aria-label="Reasoning effort"
								aria-expanded={modelPickerOpen}
								disabled={busy || sending}
								class="composer-ghost-btn hidden md:inline-flex shrink-0"
								class:is-active={Boolean(reasoning)}
								onclick={() => {
									toolsOpen = false;
									modelPickerOpen = !modelPickerOpen;
								}}
							>
								<span>{reasoningLabel}</span>
								<Icon name="chevron-down" size={11} class="shrink-0 opacity-60" />
							</button>
						{/if}

						{#if modelPickerOpen}
							{#if isSheetMode}
								<!-- svelte-ignore a11y_click_events_have_key_events -->
								<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
								<dialog
									bind:this={modelDialogEl}
									data-testid="chat-model-sheet"
									aria-modal="true"
									aria-label="Chat model and reasoning effort"
									class="glass-dialog composer-sheet-dialog text-text font-brand"
									oncancel={(e) => {
										e.preventDefault();
										modelPickerOpen = false;
									}}
									onclick={(e) => {
										if (e.target === modelDialogEl) modelPickerOpen = false;
									}}
								>
									<div class="flex max-h-[82dvh] flex-col">
										<header class="flex items-center justify-between gap-2 border-b border-border-subtle px-4 py-2.5 shrink-0">
											<span class="text-sm font-semibold text-text">Model &amp; Effort</span>
											<button
												type="button"
												aria-label="Close model picker"
												class="composer-ghost-btn is-icon"
												onclick={() => (modelPickerOpen = false)}
											>
												<Icon name="x" size={16} />
											</button>
										</header>
										<div class="flex-1 overflow-y-auto p-2.5">
											{@render modelPickerContent()}
										</div>
									</div>
								</dialog>
							{:else}
								<div
									data-testid="chat-model-popover"
									class="glass-modal absolute bottom-[calc(100%+10px)] left-0 z-30 w-[min(280px,calc(100vw-1.5rem))] max-h-[min(65dvh,380px)] overflow-y-auto rounded-2xl p-2 font-brand"
								>
									{@render modelPickerContent()}
								</div>
							{/if}
						{/if}
					</div>
				{/if}
			</div>

			<div class="flex shrink-0 flex-nowrap items-center gap-1">
				{#each [chat.id] as dictationChatId (dictationChatId)}
					<ChatDictation
						disabled={busy || sending || showHandoff || liveActive}
						onCapture={onSpeechStop}
						onActivity={(active) => (dictationActive = active)}
						onStatusChange={(next) => (dictationStatus = next)}
						onTranscript={(transcript) =>
							onDictationTranscript(dictationChatId, transcript)}
					/>
				{/each}

				{#if liveEnabled && liveStatus === "idle"}
					<button
						type="button"
						aria-label="Talk to Chat"
						title="Talk to Chat"
						class="composer-ghost-btn shrink-0 max-md:px-0"
						disabled={busy || sending || dictationActive}
						onclick={() => void liveVoice?.start()}
					>
						<Icon name="volume-2" size={16} class="shrink-0" />
						<span class="hidden md:inline">Voice</span>
					</button>
				{/if}

				{#if sending && !liveActive}
					<button
						type="button"
						aria-label="Stop"
						title="Stop"
						disabled={busy}
						onclick={onStop}
						class="composer-stop-btn"
					>
						<Icon name="square" size={15} />
					</button>
				{:else}
					<button
						type="submit"
						aria-label={sendLabel}
						title={sendLabel}
						disabled={!canSend}
						class="composer-send-btn"
					>
						<Icon name="arrow-up" size={18} />
					</button>
				{/if}
			</div>
		</div>
	{/snippet}
</ComposerDock>
