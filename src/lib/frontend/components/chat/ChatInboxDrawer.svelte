<script lang="ts">
	import type { ChatSummary } from "../../../chat/types.js";
	import Icon from "../shared/Icon.svelte";

	let {
		open,
		busy,
		activeId,
		conversations,
		inboxQuery = $bindable(""),
		appliedInboxQuery,
		showArchived,
		onClose,
		onCreate,
		onSelect,
		onSearch,
		onClearSearch,
		onToggleArchived,
	}: {
		open: boolean;
		busy: boolean;
		activeId: string | undefined;
		conversations: ChatSummary[];
		inboxQuery: string;
		appliedInboxQuery: string;
		showArchived: boolean;
		onClose: () => void;
		onCreate: (temporary: boolean) => void;
		onSelect: (id: string) => void;
		onSearch: (event: SubmitEvent) => void;
		onClearSearch: () => void;
		onToggleArchived: () => void;
	} = $props();

	$effect(() => {
		if (!open) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") onClose();
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	});
</script>

{#if open}
	<div
		class="fixed inset-0 z-40 bg-[var(--glass-scrim)] md:hidden"
		onclick={onClose}
		role="presentation"
	></div>
{/if}

<aside
	aria-label="Conversations sidebar"
	class="flex flex-col gap-3 overflow-y-auto border-r border-border-subtle bg-sidebar-bg p-3 md:static md:flex md:w-64 md:shrink-0 lg:w-72 max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-50 max-md:w-[min(85vw,320px)] max-md:pt-[calc(env(safe-area-inset-top,0px)+12px)] max-md:pb-[calc(env(safe-area-inset-bottom,0px)+12px)] max-md:pl-[calc(env(safe-area-inset-left,0px)+12px)]"
	class:max-md:hidden={!open}
	class:glass-bar={open}
>
	<div class="flex items-center justify-between md:hidden">
		<span class="text-sm font-semibold text-text">Conversations</span>
		<button
			type="button"
			class="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-text-muted hover:bg-bg-alt hover:text-text"
			aria-label="Close conversations"
			onclick={onClose}
		>
			<Icon name="x" size={18} />
		</button>
	</div>

	<div class="flex flex-wrap gap-2 text-sm">
		<button
			type="button"
			class="min-h-[44px] md:min-h-[40px] flex-1 rounded-xl bg-accent px-3 py-2 font-medium text-accent-fg transition-colors hover:bg-accent-hover disabled:opacity-50"
			disabled={busy}
			onclick={() => {
				onClose();
				onCreate(false);
			}}
		>
			New chat
		</button>
		<button
			type="button"
			class="min-h-[44px] md:min-h-[40px] rounded-xl border border-border bg-bg-surface/80 px-3 py-2 text-text-secondary transition-colors hover:bg-bg-alt hover:text-text disabled:opacity-50"
			disabled={busy}
			onclick={() => {
				onClose();
				onCreate(true);
			}}
		>
			Temporary chat
		</button>
	</div>

	<form class="flex gap-1.5" aria-label="Search saved chats" onsubmit={onSearch}>
		<input
			type="search"
			aria-label="Search chat history"
			placeholder="Search chats"
			maxlength="240"
			bind:value={inboxQuery}
			class="min-w-0 flex-1 rounded-lg border border-border bg-bg px-2.5 py-1.5 text-[16px] md:text-[14px] text-text placeholder:text-text-muted"
		/>
		<button
			type="submit"
			class="min-h-[40px] sm:min-h-[34px] rounded-lg border border-border bg-bg px-2.5 text-xs font-medium text-text-secondary hover:bg-bg-alt hover:text-text disabled:opacity-50"
			disabled={busy}
		>
			Search
		</button>
	</form>

	{#if appliedInboxQuery}
		<button
			type="button"
			class="self-start text-xs text-text-muted underline hover:text-text"
			disabled={busy}
			onclick={onClearSearch}
		>
			Clear search
		</button>
	{:else}
		<button
			type="button"
			class="self-start text-xs text-text-muted underline hover:text-text"
			onclick={onToggleArchived}
		>
			{showArchived ? "Show inbox" : "Show archive"}
		</button>
	{/if}

	<ul class="flex-1 space-y-1 overflow-y-auto" aria-label="Conversations">
		{#if appliedInboxQuery && conversations.length === 0}
			<li class="px-2 py-1.5 text-xs text-text-muted">
				No matching conversations.
			</li>
		{/if}
		{#each conversations as summary (summary.id)}
			<li>
				<button
					type="button"
					class="flex min-h-[40px] md:min-h-[34px] w-full items-center truncate rounded-lg border px-2.5 py-1.5 text-left text-sm transition-colors {activeId === summary.id
						? 'bg-accent/12 border-accent/25 text-text font-medium'
						: 'border-transparent text-text-secondary hover:bg-sidebar-hover hover:text-text'}"
					disabled={busy}
					onclick={() => {
						onClose();
						onSelect(summary.id);
					}}
				>
					<span class="truncate">{summary.pinned ? "📌 " : ""}{summary.title}</span>
				</button>
			</li>
		{/each}
	</ul>
</aside>
