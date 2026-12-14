<script lang="ts">
	import type { ChatConversation, ChatModel } from "../../../chat/types.js";
	import { getLastCodeRoute, navigate } from "../../stores/router.svelte.js";
	import PrivacyStatusPill from "../privacy/PrivacyStatusPill.svelte";
	import AlertsButton from "../shared/AlertsButton.svelte";
	import Icon from "../shared/Icon.svelte";

	let {
		enabled,
		chat,
		modelChoice,
		busy,
		sending,
		drawerOpen,
		contextEnabled,
		showContext,
		filesEnabled,
		onOpenPrivacy,
		onToggleDrawer,
		onToggleContext,
		onOpenFiles,
		onUpdateMetadata,
		onExport,
		onDelete,
	}: {
		enabled: boolean;
		chat: ChatConversation | null;
		modelChoice?: ChatModel | undefined;
		busy: boolean;
		sending: boolean;
		drawerOpen: boolean;
		contextEnabled: boolean;
		showContext: boolean;
		filesEnabled: boolean;
		onOpenPrivacy?: (() => void) | undefined;
		onToggleDrawer: () => void;
		onToggleContext: () => void;
		onOpenFiles: () => void;
		onUpdateMetadata: (changes: {
			title?: string;
			pinned?: boolean;
			archived?: boolean;
		}) => void;
		onExport: () => void;
		onDelete: () => void;
	} = $props();

	let menuOpen = $state(false);
	let confirmDelete = $state(false);
	let titleDraft = $state("");
	let menuWrap: HTMLDivElement | undefined = $state();

	const lastCodeRoute = $derived.by(() => {
		void chat?.id;
		return getLastCodeRoute();
	});

	function handleCodeNav(e: MouseEvent) {
		if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0) {
			e.preventDefault();
			navigate(getLastCodeRoute());
		}
	}

	$effect(() => {
		const id = chat?.id;
		titleDraft = chat?.title ?? "";
		if (!id) {
			menuOpen = false;
			confirmDelete = false;
		}
	});

	$effect(() => {
		if (!menuOpen) return;
		const onPointerDown = (event: MouseEvent) => {
			if (menuWrap && !menuWrap.contains(event.target as Node)) {
				menuOpen = false;
				confirmDelete = false;
			}
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				menuOpen = false;
				confirmDelete = false;
			}
		};
		document.addEventListener("mousedown", onPointerDown);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("mousedown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown);
		};
	});

	function toggleMenu() {
		if (!menuOpen) {
			titleDraft = chat?.title ?? "";
			confirmDelete = false;
		}
		menuOpen = !menuOpen;
	}
</script>

<header class="flex min-h-[48px] shrink-0 items-center justify-between gap-2 border-b border-border bg-bg pt-[env(safe-area-inset-top,0px)] pl-[max(1rem,env(safe-area-inset-left,0px))] pr-[max(1rem,env(safe-area-inset-right,0px))] max-md:pl-[max(0.5rem,env(safe-area-inset-left,0px))] max-md:pr-[max(0.5rem,env(safe-area-inset-right,0px))]">
	<div class="flex min-w-0 items-center gap-2">
		{#if enabled}
			<button
				type="button"
				class="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-bg-alt hover:text-text md:hidden"
				aria-label="Open conversations"
				aria-expanded={drawerOpen}
				onclick={onToggleDrawer}
			>
				<Icon name="menu" size={20} />
			</button>
		{/if}
		<nav
			aria-label="Conduit modes"
			class="flex shrink-0 items-center gap-0.5 rounded-lg border border-border-subtle bg-bg-surface p-0.5 text-sm"
		>
			<span
				aria-current="page"
				class="rounded-md bg-bg-alt px-2.5 py-1 font-semibold text-text"
			>
				Chat
			</span>
			<a
				href={lastCodeRoute}
				onclick={handleCodeNav}
				class="rounded-md px-2.5 py-1 text-text-muted no-underline transition-colors hover:text-text"
			>
				Code
			</a>
		</nav>
		{#if chat}
			<span
				class="ml-1 hidden truncate text-sm text-text-secondary md:inline max-w-[260px] lg:max-w-[380px]"
				title={chat.temporary ? "Temporary chat" : chat.title}
			>
				{chat.temporary
					? "Temporary · erased on restart or 1h idle"
					: chat.title}
			</span>
		{/if}
	</div>

	<div class="flex shrink-0 items-center gap-1.5">
		{#if enabled && onOpenPrivacy}
			<PrivacyStatusPill
				surface="chat"
				locality={modelChoice?.local ? "local" : "hosted"}
				providerName={modelChoice?.label ?? "Cloud"}
				modelLabel={modelChoice?.label}
				temporary={chat?.temporary ?? false}
				onclick={onOpenPrivacy}
			/>
		{/if}
		<AlertsButton />
		{#if filesEnabled && !chat}
			<button
				type="button"
				class="inline-flex min-h-[44px] sm:min-h-[34px] items-center gap-1.5 rounded-lg border border-border bg-bg-surface px-2.5 text-xs font-medium text-text-muted transition-colors hover:bg-bg-alt hover:text-text disabled:opacity-50"
				disabled={busy || sending}
				onclick={onOpenFiles}
			>
				<Icon name="file-text" size={14} />
				<span>Files</span>
			</button>
		{/if}
		{#if chat && contextEnabled}
			<button
				type="button"
				class="hidden sm:inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors hover:bg-bg-alt"
				class:border-accent={showContext}
				class:text-accent={showContext}
				class:border-border={!showContext}
				class:bg-bg-surface={!showContext}
				class:text-text-muted={!showContext}
				aria-expanded={showContext}
				onclick={onToggleContext}
			>
				Context
			</button>
		{/if}
		{#if chat}
			<div bind:this={menuWrap} class="relative">
				<button
					type="button"
					class="inline-flex min-h-[44px] min-w-[44px] sm:min-h-[34px] sm:min-w-[34px] items-center justify-center rounded-lg border border-border bg-bg-surface text-text-muted transition-colors hover:bg-bg-alt hover:text-text"
					aria-label="Manage chat"
					aria-expanded={menuOpen}
					onclick={toggleMenu}
				>
					<Icon name="ellipsis" size={18} />
				</button>
				{#if menuOpen}
					<div
						class="absolute right-0 top-full z-30 mt-1.5 w-72 max-w-[calc(100vw-1rem)] space-y-2.5 rounded-xl border border-border bg-bg-surface p-3 text-sm shadow-xl"
					>
						<div class="border-b border-border-subtle pb-2">
							<p class="truncate text-xs font-medium text-text">
								{chat.temporary ? "Temporary chat" : chat.title}
							</p>
							{#if chat.temporary}
								<p class="mt-0.5 text-xs text-text-muted">
									Erased on relay restart or after 1 hour idle.
								</p>
							{/if}
						</div>

						{#if !chat.temporary}
							<form
								class="flex gap-1.5"
								onsubmit={(event) => {
									event.preventDefault();
									onUpdateMetadata({ title: titleDraft });
									menuOpen = false;
								}}
							>
								<input
									aria-label="Conversation title"
									class="min-w-0 flex-1 rounded-lg border border-border bg-bg px-2.5 py-1.5 text-[16px] md:text-[14px] text-text"
									maxlength="120"
									bind:value={titleDraft}
									disabled={busy || sending}
								/>
								<button
									type="submit"
									class="min-h-[40px] sm:min-h-[34px] rounded-lg border border-border px-2.5 text-xs font-medium text-text hover:bg-bg-alt disabled:opacity-50"
									disabled={busy || sending || !titleDraft.trim()}
								>
									Rename
								</button>
							</form>
						{/if}

						<div class="flex flex-col gap-1">
							{#if contextEnabled}
								<button
									type="button"
									class="flex min-h-[40px] items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-sm text-text hover:bg-bg-alt sm:hidden"
									aria-expanded={showContext}
									onclick={() => {
										menuOpen = false;
										onToggleContext();
									}}
								>
									<span>Context</span>
									{#if showContext}<span class="text-xs text-accent">Open</span>{/if}
								</button>
							{/if}
							{#if filesEnabled && !chat.temporary}
								<button
									type="button"
									class="flex min-h-[40px] sm:min-h-[34px] items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm text-text hover:bg-bg-alt disabled:opacity-50"
									disabled={busy || sending}
									onclick={() => {
										menuOpen = false;
										onOpenFiles();
									}}
								>
									<Icon name="file-text" size={15} class="text-text-muted" />
									<span>Files</span>
								</button>
							{/if}
							{#if !chat.temporary}
								<button
									type="button"
									class="flex min-h-[40px] sm:min-h-[34px] items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm text-text hover:bg-bg-alt disabled:opacity-50"
									disabled={busy || sending}
									onclick={() => {
										onUpdateMetadata({ pinned: !chat.pinned });
										menuOpen = false;
									}}
								>
									<Icon name="star" size={15} class="text-text-muted" />
									<span>{chat.pinned ? "Unpin" : "Pin"}</span>
								</button>
								<button
									type="button"
									class="flex min-h-[40px] sm:min-h-[34px] items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm text-text hover:bg-bg-alt disabled:opacity-50"
									disabled={busy || sending}
									onclick={() => {
										onUpdateMetadata({ archived: !chat.archived });
										menuOpen = false;
									}}
								>
									<Icon name="package" size={15} class="text-text-muted" />
									<span>{chat.archived ? "Restore" : "Archive"}</span>
								</button>
								<button
									type="button"
									class="flex min-h-[40px] sm:min-h-[34px] items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm text-text hover:bg-bg-alt"
									onclick={() => {
										onExport();
										menuOpen = false;
									}}
								>
									<Icon name="download" size={15} class="text-text-muted" />
									<span>Export JSON</span>
								</button>
							{/if}
						</div>

						<div class="border-t border-border-subtle pt-2">
							{#if confirmDelete}
								<div class="flex items-center justify-between gap-2">
									<button
										type="button"
										class="min-h-[40px] sm:min-h-[34px] flex-1 rounded-lg bg-error/15 px-2.5 text-xs font-medium text-error hover:bg-error/25 disabled:opacity-50"
										disabled={busy}
										onclick={() => {
											menuOpen = false;
											confirmDelete = false;
											onDelete();
										}}
									>
										Confirm delete
									</button>
									<button
										type="button"
										class="min-h-[40px] sm:min-h-[34px] rounded-lg border border-border px-2.5 text-xs text-text-muted hover:bg-bg-alt hover:text-text"
										onclick={() => (confirmDelete = false)}
									>
										Cancel
									</button>
								</div>
							{:else}
								<button
									type="button"
									class="flex min-h-[40px] sm:min-h-[34px] w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm text-error hover:bg-bg-alt disabled:opacity-50"
									disabled={busy || sending}
									onclick={() => (confirmDelete = true)}
								>
									<Icon name="trash-2" size={15} />
									<span>Delete chat</span>
								</button>
							{/if}
						</div>
					</div>
				{/if}
			</div>
		{/if}
	</div>
</header>
