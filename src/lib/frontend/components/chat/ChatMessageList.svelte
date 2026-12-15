<script lang="ts">
	import type {
		ChatContextChange,
		ChatConversation,
		ChatDocumentCitation,
		ChatMessage,
		ChatModel,
	} from "../../../chat/types.js";
	import { renderMarkdown } from "../../utils/markdown.js";

	const CHAT_MARKDOWN_CONFIG = {
		ALLOWED_TAGS: [
			"p",
			"h1",
			"h2",
			"h3",
			"h4",
			"blockquote",
			"br",
			"pre",
			"code",
			"strong",
			"em",
			"del",
			"ol",
			"ul",
			"li",
			"table",
			"thead",
			"tbody",
			"tr",
			"td",
			"th",
			"div",
			"hr",
		],
		ALLOWED_ATTR: ["start"],
		ALLOW_DATA_ATTR: false,
		ALLOW_ARIA_ATTR: false,
	};

	const markdownCache = new Map<string, string>();
	const MAX_MARKDOWN_CACHE = 400;

	function renderMemoizedMarkdown(text: string): string {
		const cached = markdownCache.get(text);
		if (cached !== undefined) return cached;
		const html = renderMarkdown(text, CHAT_MARKDOWN_CONFIG);
		if (markdownCache.size >= MAX_MARKDOWN_CACHE) {
			const oldest = markdownCache.keys().next().value;
			if (oldest !== undefined) markdownCache.delete(oldest);
		}
		markdownCache.set(text, html);
		return html;
	}

	function safeHostname(url: string): string {
		try {
			return new URL(url).hostname || url;
		} catch {
			return url;
		}
	}

	let {
		chat,
		visibleMessages,
		models,
		filesEnabled,
		contextEnabled,
		showContext,
		lastPrompt,
		editFrom,
		busy,
		sending,
		offline,
		dictationActive,
		liveActive,
		speechState,
		scrollEl = $bindable<HTMLElement | undefined>(undefined),
		onCopy,
		onChangeContext,
		onPrepareHandoff,
		onBeginEdit,
		onOpenFiles,
		onSpeechPlay,
		onSpeechTogglePause,
		onSpeechStop,
		onRegenerate,
		onContinue,
		onBranch,
		onStop,
		onRetry,
	}: {
		chat: ChatConversation;
		visibleMessages: ChatMessage[];
		models: ChatModel[];
		filesEnabled: boolean;
		contextEnabled: boolean;
		showContext: boolean;
		lastPrompt: number;
		editFrom: number | null;
		busy: boolean;
		sending: boolean;
		offline: boolean;
		dictationActive: boolean;
		liveActive: boolean;
		speechState: { available: boolean; index: number | null; paused: boolean };
		scrollEl?: HTMLElement | undefined;
		onCopy: (text: string) => void;
		onChangeContext: (index: number, change: ChatContextChange) => void;
		onPrepareHandoff: (excerpt: string) => void;
		onBeginEdit: (index: number) => void;
		onOpenFiles: (page: ChatDocumentCitation) => void;
		onSpeechPlay: (index: number, html: string) => void;
		onSpeechTogglePause: () => void;
		onSpeechStop: () => void;
		onRegenerate: () => void;
		onContinue?: () => void;
		onBranch: (through: number) => void;
		onStop: () => void;
		onRetry: () => void;
	} = $props();
</script>

<div
	bind:this={scrollEl}
	class="min-h-0 flex-1 overflow-auto px-4 py-5"
	role="log"
	aria-label="Messages"
>
	<div class="mx-auto max-w-2xl space-y-5">
		{#each visibleMessages as message, index (`${chat.id}:${index}:${message.role}`)}
			<div
				id={`chat-source-${index}`}
				tabindex="-1"
				class="break-words rounded-2xl px-4 py-3 text-sm"
				class:bg-bg-alt={message.role === "user"}
			>
				<span class="mb-1 block text-xs font-medium text-text-muted">
					{message.role === "user"
						? "You"
						: (models.find(({ id }) => id === message.model)?.label ??
							message.model ??
							"Cyber v1")}
				</span>
				{#if message.role === "assistant"}
					<div class="md-content overflow-x-auto text-sm leading-relaxed">
						{@html renderMemoizedMarkdown(message.text)}
					</div>
				{:else}
					<p class="whitespace-pre-wrap">{message.text}</p>
				{/if}
				{#if (message as { truncated?: boolean }).truncated}
					<div class="mt-1.5 flex flex-wrap items-center gap-2">
						<span
							data-testid="chat-truncated-badge"
							class="inline-flex items-center gap-1 rounded-full border border-warning/40 bg-warning-bg px-2 py-0.5 text-[11px] font-medium text-warning"
						>
							Reply truncated at output limit
						</span>
						{#if onContinue && message.role === "assistant" && index === visibleMessages.length - 1}
							<button
								type="button"
								data-testid="chat-continue-btn"
								class="inline-flex min-h-[44px] items-center rounded-full border border-border bg-bg-surface px-3 py-1 text-xs font-medium text-text hover:bg-bg-alt disabled:opacity-50"
								disabled={busy || sending || editFrom !== null || dictationActive}
								onclick={onContinue}
							>
								Continue
							</button>
						{/if}
					</div>
				{/if}
				{#if message.interrupted}
					<span class="mt-1 block text-xs text-text-muted">
						Interrupted during playback
					</span>
				{/if}
				{#each message.attachments ?? [] as file}
					<span class="mt-1 block text-xs text-text-muted">
						Attachment · {file.name}
					</span>
				{/each}
				{#if filesEnabled}
					{#each message.documents ?? [] as file}
						<button
							type="button"
							class="mt-2 me-2 rounded-lg border border-border px-2 py-1 text-xs underline"
							onclick={() =>
								onOpenFiles({
									id: file.id,
									name: file.name,
									page: file.pages[0]?.page ?? 1,
									excerpt: "",
								})}
						>
							{file.name}
						</button>
					{/each}
					{#each message.fileCitations ?? [] as citation}
						<button
							type="button"
							class="mt-2 me-2 rounded-lg border border-border px-2 py-1 text-xs underline"
							onclick={() => onOpenFiles(citation)}
						>
							{citation.name} · p. {citation.page}
						</button>
					{/each}
				{/if}
				{#if message.sourceContext}
					<ol
						class="mt-2 space-y-1 text-xs text-text-muted"
						aria-label="Web sources"
					>
						{#each message.sourceContext.sources as source, sourceIndex}
							<li>
								[{sourceIndex + 1}]
								<a
									class="underline"
									href={source.url}
									target="_blank"
									rel="noreferrer noopener"
									title="Opens in your regular browser"
								>
									{source.title || safeHostname(source.url)}
								</a>
							</li>
						{/each}
					</ol>
				{/if}
				<div class="mt-2 flex flex-wrap gap-3 text-xs text-text-muted">
					<button
						type="button"
						class="underline hover:text-text"
						onclick={() => onCopy(message.text)}
					>
						Copy
					</button>
					{#if contextEnabled && showContext && index >= (chat.contextStart ?? 0)}
						{#if chat.excludedContext?.includes(index)}
							<button
								type="button"
								class="underline hover:text-text"
								disabled={busy || sending}
								onclick={() => onChangeContext(index, "restore")}
							>
								Restore to context
							</button>
						{:else}
							<button
								type="button"
								class="underline hover:text-text"
								disabled={busy || sending}
								onclick={() =>
									onChangeContext(
										index,
										chat.pinnedContext?.includes(index) ? "unpin" : "pin",
									)}
							>
								{chat.pinnedContext?.includes(index)
									? "Unpin from context"
									: "Pin to context"}
							</button>
							<button
								type="button"
								class="underline hover:text-text"
								disabled={busy || sending}
								onclick={() => onChangeContext(index, "exclude")}
							>
								Exclude from context
							</button>
						{/if}
					{/if}
					<button
						type="button"
						class="underline hover:text-text"
						disabled={busy || sending}
						onclick={() => onPrepareHandoff(message.text)}
					>
						Continue in Code
					</button>
					{#if index === lastPrompt && message.role === "user"}
						<button
							type="button"
							class="underline hover:text-text"
							disabled={busy || sending || editFrom !== null || dictationActive}
							onclick={() => onBeginEdit(index)}
						>
							Edit prompt
						</button>
					{/if}
					{#if message.role === "assistant" && speechState.available}
						{#if speechState.index === index}
							<button
								type="button"
								class="underline hover:text-text"
								onclick={onSpeechTogglePause}
							>
								{speechState.paused ? "Resume playback" : "Pause playback"}
							</button>
							<button
								type="button"
								class="underline hover:text-text"
								onclick={onSpeechStop}
							>
								Stop playback
							</button>
						{:else}
							<button
								type="button"
								class="underline hover:text-text"
								disabled={dictationActive || liveActive}
								onclick={() =>
									onSpeechPlay(
										index,
										renderMemoizedMarkdown(message.text),
									)}
							>
								Read aloud
							</button>
						{/if}
					{/if}
					{#if message.role === "assistant"}
						{#if index === visibleMessages.length - 1 && lastPrompt >= (chat.contextStart ?? 0)}
							<button
								type="button"
								class="underline hover:text-text"
								disabled={busy ||
									sending ||
									editFrom !== null ||
									dictationActive}
								onclick={onRegenerate}
							>
								Regenerate
							</button>
						{/if}
						{#if !chat.temporary}
							<button
								type="button"
								class="underline hover:text-text"
								disabled={busy || sending}
								onclick={() => onBranch(index + 1)}
							>
								Branch from reply
							</button>
						{/if}
					{/if}
				</div>
			</div>
		{/each}

		{#if chat.turn}
			<div class="rounded-2xl bg-bg-alt px-4 py-3 text-sm">
				<span class="mb-1 block text-xs font-medium text-text-muted">
					{chat.turn.replaceFrom === undefined ? "You" : "Revised turn"}
				</span>
				<p class="whitespace-pre-wrap break-words">
					{chat.turn.prompt.text}
				</p>
			</div>
			<div class="space-y-2 px-4 py-3 text-sm">
				{#if chat.turn.reply}
					<div class="md-content overflow-x-auto leading-relaxed">
						{@html renderMarkdown(chat.turn.reply, CHAT_MARKDOWN_CONFIG)}
					</div>
				{/if}
				{#if sending}
					<span class="text-text-muted">
						{offline
							? "Reconnecting…"
							: !chat.turn.reply
								? chat.turn.prompt.reasoning === "high"
									? "Thinking…"
									: "Waiting for the model…"
								: "Receiving reply…"}
					</span>
					{#if liveActive}
						<button
							type="button"
							class="ms-2 underline"
							disabled={busy}
							onclick={onStop}
						>
							Stop
						</button>
					{/if}
				{:else}
					<span>{chat.turn.error ?? "Reply stopped."}</span>
					<button
						type="button"
						class="ms-2 underline"
						disabled={busy || editFrom !== null}
						onclick={onRetry}
					>
						Retry reply
					</button>
				{/if}
			</div>
		{:else if busy}
			<p class="text-sm text-text-muted">Working…</p>
		{/if}
	</div>
</div>
