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
	let toolsOpen = $state(false);
	let isCoarsePointer = $state(false);
	let liveStatus = $state<"idle" | "connecting" | "listening">("idle");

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

	onMount(() => {
		if (typeof window.matchMedia !== "function") return;
		const mq = window.matchMedia("(pointer: coarse)");
		isCoarsePointer = mq.matches;
		const onChange = (event: MediaQueryListEvent) => {
			isCoarsePointer = event.matches;
		};
		mq.addEventListener("change", onChange);
		return () => mq.removeEventListener("change", onChange);
	});

	$effect(() => {
		if (!toolsOpen) return;
		const onPointerDown = (event: MouseEvent) => {
			if (toolsWrap && !toolsWrap.contains(event.target as Node)) {
				toolsOpen = false;
			}
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") toolsOpen = false;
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
		textareaEl.style.height = "auto";
		textareaEl.style.height = `${Math.min(textareaEl.scrollHeight, 160)}px`;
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
</script>

<div
	class="shrink-0 pt-2 pb-[calc(env(safe-area-inset-bottom,0px)+12px)] pl-[max(1rem,env(safe-area-inset-left,0px))] pr-[max(1rem,env(safe-area-inset-right,0px))] max-md:pb-[calc(env(safe-area-inset-bottom,0px)+8px)] max-md:pl-[max(0.75rem,env(safe-area-inset-left,0px))] max-md:pr-[max(0.75rem,env(safe-area-inset-right,0px))]"
>
	<div class="mx-auto w-full max-w-[760px] space-y-2">
		{#if editFrom !== null}
			<p class="flex items-center justify-between px-2 text-xs text-text-muted">
				<span>
					Editing the latest prompt{#if chat.messages[editFrom]?.documents?.length} · Add and review a PDF to include it again{/if}
				</span>
				<button
					type="button"
					class="underline hover:text-text"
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

		<form
			bind:this={formEl}
			class="glass-bar flex flex-col rounded-[24px] max-md:rounded-[22px] border px-2 py-1.5 transition-[border-color,box-shadow] duration-200 focus-within:border-accent/60 focus-within:ring-2 focus-within:ring-accent/20"
			onsubmit={onSend}
		>
			<div class="flex items-start">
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
					class="min-h-[44px] max-h-[160px] w-full min-w-0 resize-none overflow-y-auto border-none bg-transparent px-2.5 pt-2 pb-1.5 text-[16px] md:text-[14px] leading-[1.45] text-text outline-none placeholder:text-text-muted"
				></textarea>
			</div>

			{#if attachments.length}
				<ul class="flex flex-wrap gap-1.5 px-2 pb-1.5 text-xs" aria-label="Attachments">
					{#each attachments as file, index}
						<li class="inline-flex items-center gap-1.5 rounded-full border border-border bg-bg-alt px-2.5 py-1">
							<span class="max-w-[180px] truncate">{file.name}</span>
							<button
								type="button"
								class="underline text-text-muted hover:text-text"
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
								class="underline text-text-muted hover:text-text"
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
						class="font-medium text-accent underline disabled:opacity-50"
						disabled={busy || sending || !text.trim()}
						onclick={onReviewPdfs}
					>
						Review PDF excerpts
					</button>
				</div>
			{/if}

			<div class="flex flex-wrap items-center justify-between gap-1.5 pt-1">
				<div class="flex min-w-0 flex-wrap items-center gap-1.5">
					<div bind:this={toolsWrap} class="relative">
						<button
							type="button"
							class="inline-flex min-h-[44px] min-w-[44px] sm:min-h-[34px] sm:min-w-[34px] items-center justify-center rounded-xl border bg-bg-surface transition-colors hover:bg-bg-alt hover:text-text disabled:opacity-50"
							class:border-accent={hasActiveTools}
							class:text-accent={hasActiveTools}
							class:border-border={!hasActiveTools}
							class:text-text-muted={!hasActiveTools}
							aria-label="Tools and attachments"
							aria-expanded={toolsOpen}
							disabled={busy}
							onclick={() => (toolsOpen = !toolsOpen)}
						>
							<Icon name="plus" size={18} />
						</button>
						{#if toolsOpen}
							<div
								class="absolute bottom-full left-0 z-30 mb-2 flex min-w-[220px] flex-col gap-0.5 rounded-xl border border-border bg-bg-surface p-1.5 text-sm shadow-xl"
							>
								{#if filesEnabled}
									<button
										type="button"
										class="flex min-h-[40px] sm:min-h-[34px] items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-text hover:bg-bg-alt disabled:opacity-50"
										disabled={busy || sending}
										onclick={() => {
											toolsOpen = false;
											onOpenFiles();
										}}
									>
										<Icon name="file-text" size={15} class="text-text-muted" />
										<span>+ PDF</span>
									</button>
								{/if}
								<label
									class="flex min-h-[40px] sm:min-h-[34px] cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-text hover:bg-bg-alt"
								>
									<Icon name="paperclip" size={15} class="text-text-muted" />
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
										class="flex min-h-[40px] sm:min-h-[34px] items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-text hover:bg-bg-alt disabled:opacity-50"
										disabled={busy}
										aria-expanded={showSearch}
										onclick={() => {
											toolsOpen = false;
											onToggleSearch();
										}}
									>
										<Icon name="search" size={15} class="text-text-muted" />
										<span>{showSearch ? "Close private research" : "Private research"}</span>
									</button>
								{/if}
							</div>
						{/if}
					</div>

					{#if models.length > 1 || (selectedModel && !modelChoice)}
						<label class="sr-only" for="chat-model">Chat model</label>
						<select
							id="chat-model"
							value={selectedModel || modelChoice?.id}
							onchange={(event) => {
								selectedModel = event.currentTarget.value;
								reasoning = "";
							}}
							class="min-h-[44px] sm:min-h-[34px] max-w-44 rounded-xl border border-border bg-bg-surface px-2.5 py-1 text-[16px] md:text-xs text-text"
						>
							{#if selectedModel && !modelChoice}
								<option value={selectedModel} disabled>Model unavailable</option>
							{/if}
							{#each models as model (model.id)}
								<option value={model.id}>{model.label}</option>
							{/each}
						</select>
					{/if}

					{#if supportsReasoning}
						<label class="sr-only" for="chat-reasoning">Reasoning effort</label>
						<select
							id="chat-reasoning"
							bind:value={reasoning}
							disabled={busy || sending}
							class="min-h-[44px] sm:min-h-[34px] rounded-xl border border-border bg-bg-surface px-2.5 py-1 text-[16px] md:text-xs text-text disabled:opacity-50"
						>
							<option value="">Default</option>
							<option value="low">Fast</option>
							<option value="high">Think deeper</option>
						</select>
					{/if}
				</div>

				<div class="flex shrink-0 flex-wrap items-center gap-1.5">
					{#each [chat.id] as dictationChatId (dictationChatId)}
						<ChatDictation
							disabled={busy || sending || showHandoff || liveActive}
							onCapture={onSpeechStop}
							onActivity={(active) => (dictationActive = active)}
							onTranscript={(transcript) =>
								onDictationTranscript(dictationChatId, transcript)}
						/>
					{/each}

					{#if liveEnabled && liveStatus === "idle"}
						<button
							type="button"
							class="inline-flex min-h-[44px] sm:min-h-[34px] items-center gap-1.5 rounded-xl border border-border bg-bg-surface px-2.5 text-xs text-text-muted transition-colors hover:bg-bg-alt hover:text-text disabled:opacity-50"
							disabled={busy || sending || dictationActive}
							onclick={() => void liveVoice?.start()}
						>
							<Icon name="volume-2" size={16} />
							<span>Talk to Chat</span>
						</button>
					{/if}

					{#if sending && !liveActive}
						<button
							type="button"
							aria-label="Stop"
							title="Stop"
							disabled={busy}
							onclick={onStop}
							class="inline-flex min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] items-center justify-center rounded-xl border border-border bg-bg-surface text-text transition-colors hover:bg-bg-alt disabled:opacity-50"
						>
							<Icon name="square" size={16} />
						</button>
					{:else}
						<button
							type="submit"
							aria-label={sendLabel}
							title={sendLabel}
							disabled={!canSend}
							class="inline-flex min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] items-center justify-center rounded-xl bg-accent text-accent-fg transition-colors hover:not-disabled:bg-accent-hover disabled:opacity-30"
						>
							<Icon name="arrow-up" size={18} />
						</button>
					{/if}
				</div>
			</div>
		</form>

		<div class="space-y-0.5 px-2 text-xs text-text-muted">
			{#if liveEnabled && !modelChoice?.local}
				<p>
					Talk to Chat sends finalized speech text to {modelChoice?.label ?? "the selected provider"}. Audio stays on your devices.
				</p>
			{/if}
			<p>
				{pdfDraft.length
					? "PDFs are stored on Private Conduit. Sending includes text excerpts from the selected pages."
					: modelChoice?.local
						? "This model runs on your desktop."
						: "The selected provider receives the message, selected context, and any text you attach."}
			</p>
		</div>
	</div>
</div>
