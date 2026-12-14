<!-- ─── SessionItem ─────────────────────────────────────────────────────────── -->
<!-- Single session entry in the sidebar list. Shows title, time, message count, -->
<!-- processing indicator, three-dot menu, and supports inline rename. -->

<script lang="ts">
	import type { SessionInfo } from "../../types.js";
	import { isProcessing as chatIsProcessing } from "../../stores/chat.svelte.js";
	import { getSessionIndicator } from "../../stores/notification-reducer.svelte.js";
	import { sessionState } from "../../stores/session.svelte.js";
	import { formatTimeAgo } from "../../utils/format.js";
	import Icon from "../shared/Icon.svelte";

	// ─── Props ──────────────────────────────────────────────────────────────────

	let {
		session,
		href = "",
		active = false,
		renaming: renamingProp = false,
		cleanupMode = false,
		selected = false,
		onswitchsession,
		ontoggleselection,
		oncontextmenu: oncontextmenuProp,
		onrename,
		onrenameend,
	}: {
		session: SessionInfo;
		href?: string;
		active?: boolean;
		renaming?: boolean;
		cleanupMode?: boolean;
		selected?: boolean;
		onswitchsession?: (id: string) => void;
		ontoggleselection?: (id: string) => void;
		oncontextmenu?: (session: SessionInfo, anchor: HTMLElement) => void;
		onrename?: (id: string, title: string) => void;
		onrenameend?: () => void;
	} = $props();

	// ─── Local state ────────────────────────────────────────────────────────────

	let localRenaming = $state(false);
	let renameValue = $state("");
	let moreBtnEl: HTMLButtonElement | undefined = $state(undefined);

	// Combined rename state: local (double-click) OR external (context menu)
	const isRenaming = $derived(localRenaming || renamingProp);

	// Initialize rename value when context menu triggers rename mode.
	// Only reads renamingProp (no circular write to localRenaming).
	$effect(() => {
		if (renamingProp) {
			renameValue = session.title || "New Session";
		}
	});

	// ─── Derived ────────────────────────────────────────────────────────────────

	const displayTitle = $derived(session.title || "New Session");
	const timeAgo = $derived(formatTimeAgo(session.updatedAt));

	const metaText = $derived.by(() => {
		const parts: string[] = [];
		if (timeAgo) parts.push(timeAgo);
		if (session.messageCount !== undefined && session.messageCount > 0) {
			parts.push(
				`${session.messageCount} msg${session.messageCount === 1 ? "" : "s"}`,
			);
		}
		return parts.join(" \u00B7 ");
	});

	// Processing state: server flag OR local chat processing for active session
	const isProcessing = $derived(
		session.processing ||
			(session.id === sessionState.currentId && chatIsProcessing()),
	);

	// Sidebar indicator: attention > done-unviewed > processing
	const indicator = $derived(getSessionIndicator(session.id, sessionState.currentId));

	const itemClass = $derived(
		"session-item group flex items-center gap-1 px-2.5 rounded-md cursor-pointer relative text-base transition-colors duration-100" +
			(isRenaming ? " py-1.5" : "") +
			(active
				? " active bg-bg-surface text-text"
				: " text-text-secondary hover:bg-sidebar-hover hover:text-text"),
	);

	// ─── Handlers ───────────────────────────────────────────────────────────────

	function handleClick(e: MouseEvent) {
		if (href && (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)) {
			return;
		}
		e.preventDefault();
		if (!isRenaming) {
			onswitchsession?.(session.id);
		}
	}

	function handleMoreClick(e: MouseEvent) {
		e.preventDefault();
		e.stopPropagation();
		if (moreBtnEl) {
			oncontextmenuProp?.(session, moreBtnEl);
		}
	}

	function handleSelectionToggle(e: MouseEvent) {
		e.preventDefault();
		e.stopPropagation();
		ontoggleselection?.(session.id);
	}

	function startRename() {
		localRenaming = true;
		renameValue = session.title || "New Session";
	}

	function handleDblClick(e: MouseEvent) {
		if (cleanupMode) return;
		e.preventDefault();
		e.stopPropagation();
		startRename();
	}

	function commitRename() {
		const newTitle = renameValue.trim();
		localRenaming = false;
		onrenameend?.();
		if (newTitle && newTitle !== session.title) {
			onrename?.(session.id, newTitle);
		}
	}

	function cancelRename() {
		localRenaming = false;
		onrenameend?.();
	}

	function handleRenameKeydown(e: KeyboardEvent) {
		if (e.key === "Enter") {
			e.preventDefault();
			commitRename();
		} else if (e.key === "Escape") {
			e.preventDefault();
			cancelRename();
		}
	}

	function handleRenameBlur() {
		commitRename();
	}

	function handleRenameClick(e: MouseEvent) {
		e.preventDefault();
		e.stopPropagation();
	}

	// ─── Actions ────────────────────────────────────────────────────────────────

	function focusOnMount(node: HTMLElement) {
		node.focus();
	}
</script>

<div
	class={itemClass}
	style={active ? "box-shadow: inset 3px 0 0 var(--color-brand-a), inset 3px 0 12px rgba(255,45,123,0.1);" : ""}
	data-session-id={session.id}
>
	<!-- Selection circle (cleanup mode) -->
	{#if cleanupMode}
		<button
			type="button"
			class="shrink-0 w-6 h-6 border-none rounded p-0 bg-transparent cursor-pointer flex items-center justify-center transition-colors duration-100 {active ? (selected ? 'text-brand-a' : 'text-text-muted') : (selected ? 'text-accent' : 'text-text-dimmer')}"
			onclick={handleSelectionToggle}
		>
			<Icon name={selected ? "circle-check" : "circle"} size={16} />
		</button>
	{/if}

	{#if isRenaming}
		<!-- Session indicator dot: attention > done-unviewed > processing -->
		{#if indicator === "attention"}
			<span class="w-[7px] h-[7px] rounded-full shrink-0 bg-brand-b"></span>
		{:else if indicator === "done-unviewed"}
			<span class="w-[7px] h-[7px] rounded-full shrink-0 border-[1.5px] border-brand-b bg-transparent"></span>
		{:else if isProcessing}
			<span
				class="session-processing-dot w-[7px] h-[7px] rounded-full shrink-0 animate-pulse-dot {active ? 'bg-brand-a' : 'bg-accent'}"
			></span>
		{/if}

		<!-- Rename input (not nested inside <a>) -->
		<span class="session-item-title flex-1 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap font-brand">
			<input
				type="text"
				class="session-rename-input w-full bg-input-bg border border-accent rounded py-px px-1 text-[16px] md:text-xs text-text outline-none font-brand"
				bind:value={renameValue}
				onkeydown={handleRenameKeydown}
				onblur={handleRenameBlur}
				onclick={handleRenameClick}
				use:focusOnMount
			/>
		</span>

		<!-- Fork indicator -->
		{#if session.parentID}
			<span
				class="ml-1 text-xs text-text-dimmer shrink-0"
				title="Forked session"
			>
				<Icon name="git-fork" size={11} class="inline-block align-[-1px]" />
			</span>
		{/if}
	{:else}
		<a
			href={href || undefined}
			class="flex flex-1 min-w-0 items-center gap-1 py-1.5 no-underline text-inherit"
			onclick={handleClick}
			ondblclick={handleDblClick}
		>
			<!-- Session indicator dot: attention > done-unviewed > processing -->
			{#if indicator === "attention"}
				<span class="w-[7px] h-[7px] rounded-full shrink-0 bg-brand-b"></span>
			{:else if indicator === "done-unviewed"}
				<span class="w-[7px] h-[7px] rounded-full shrink-0 border-[1.5px] border-brand-b bg-transparent"></span>
			{:else if isProcessing}
				<span
					class="session-processing-dot w-[7px] h-[7px] rounded-full shrink-0 animate-pulse-dot {active ? 'bg-brand-a' : 'bg-accent'}"
				></span>
			{/if}

			<!-- Title -->
			<span class="session-item-title flex-1 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap font-brand">
				<span class="session-title-inner inline-block pr-[3em]">{displayTitle}</span>
			</span>

			<!-- Fork indicator -->
			{#if session.parentID}
				<span
					class="ml-1 text-xs text-text-dimmer shrink-0"
					title="Forked session"
				>
					<Icon name="git-fork" size={11} class="inline-block align-[-1px]" />
				</span>
			{/if}

			<!-- Meta (time ago + message count) -->
			{#if metaText}
				<span
					class="session-item-meta shrink-0 text-sm text-text-dimmer whitespace-nowrap font-brand"
				>
					{metaText}
				</span>
			{/if}
		</a>
	{/if}

	<!-- Three-dot more button (sibling of <a>, never nested inside <a>) -->
	{#if !isRenaming && !cleanupMode}
		<button
			bind:this={moreBtnEl}
			type="button"
			class="session-more-btn shrink-0 w-5 h-5 border-none rounded p-0 bg-transparent cursor-pointer flex items-center justify-center transition-[opacity,color] duration-100
			{active
				? 'text-text-muted group-hover:text-text-secondary hover:text-text hover:bg-bg-alt'
				: 'text-text-dimmer/50 group-hover:text-text-dimmer hover:text-text hover:bg-bg-alt'}"
			title="More options"
			onclick={handleMoreClick}
		>
			<Icon name="ellipsis" size={13} />
		</button>
	{/if}
</div>
