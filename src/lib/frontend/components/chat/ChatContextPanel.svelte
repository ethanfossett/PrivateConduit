<script lang="ts">
	import type {
		ChatContextChange,
		ChatContextEntry,
		ChatConversation,
	} from "../../../chat/types.js";

	let {
		chat,
		draftText,
		contextPreview,
		busy,
		sending,
		onPreview,
		onJumpToMessage,
		onChangeContext,
	}: {
		chat: ChatConversation;
		draftText: string;
		contextPreview: { draft: string; entries: ChatContextEntry[] } | null;
		busy: boolean;
		sending: boolean;
		onPreview: () => void;
		onJumpToMessage: (index: number) => void;
		onChangeContext: (index: number, change: ChatContextChange) => void;
	} = $props();
</script>

<section
	aria-label="Conversation context"
	class="max-h-[30dvh] space-y-3 overflow-auto border-b border-border bg-bg-surface px-4 py-3 text-xs"
>
	<p class="text-text-muted">
		Private Conduit recalls relevant messages in this chat. Pin a message to carry it forward, or exclude it from future replies. Excluding a prompt also omits its immediate reply.
	</p>
	<button
		type="button"
		class="underline disabled:opacity-50"
		disabled={busy || sending || !draftText.trim()}
		onclick={onPreview}
	>
		Preview context for draft
	</button>
	{#if contextPreview?.draft === draftText.trim()}
		<p class="text-text-muted">
			This previews conversation history. Approved attachments may change how much history fits.
		</p>
		{#if contextPreview.entries.length}
			<ul class="space-y-1">
				{#each contextPreview.entries as entry (entry.index)}
					<li>
						<button
							type="button"
							class="text-left underline"
							onclick={() => onJumpToMessage(entry.index)}
						>
							{entry.kind} · {entry.text.slice(0, 180)}
						</button>
					</li>
				{/each}
			</ul>
		{:else}
			<p>No earlier messages selected.</p>
		{/if}
	{/if}
	{#if chat.pinnedContext?.length}
		<h2 class="font-medium">Pinned for future replies</h2>
		<ul class="space-y-1">
			{#each chat.pinnedContext as index (index)}
				<li>
					<button
						type="button"
						class="underline"
						onclick={() => onJumpToMessage(index)}
					>
						{chat.messages[index]?.text.slice(0, 100)}
					</button>
				</li>
			{/each}
		</ul>
	{/if}
	{#if chat.lastContext?.entries.length}
		<h2 class="font-medium">Used for the last reply</h2>
		<ul class="space-y-1">
			{#each chat.lastContext.entries as { index, kind } (index)}
				<li>
					<button
						type="button"
						class="text-left underline"
						onclick={() => onJumpToMessage(index)}
					>
						{kind} · {chat.messages[index]?.text.slice(0, 100)}
					</button>
				</li>
			{/each}
		</ul>
	{:else}
		<p class="text-text-muted">
			No earlier messages were used for the last reply.
		</p>
	{/if}
	{#if chat.excludedContext?.length}
		<h2 class="font-medium">Excluded from future replies</h2>
		<ul class="space-y-1">
			{#each chat.excludedContext as index (index)}
				<li class="flex flex-wrap gap-2">
					<button
						type="button"
						class="underline"
						onclick={() => onJumpToMessage(index)}
					>
						{chat.messages[index]?.text.slice(0, 100)}
					</button>
					<button
						type="button"
						class="underline"
						disabled={busy || sending}
						onclick={() => onChangeContext(index, "restore")}
					>
						Restore to context
					</button>
				</li>
			{/each}
		</ul>
	{/if}
</section>
