<!-- ─── Attach Menu ─────────────────────────────────────────────────────────── -->
<!-- Consolidated + tools & attachments picker (camera/photos/files, system    -->
<!-- prompt, skills). Desktop: .glass-modal popover. Touch / short landscape:  -->
<!-- native <dialog>.showModal() .glass-dialog bottom sheet.                   -->

<script lang="ts">
	import { onMount } from "svelte";
	import type { SkillInfo } from "../../types.js";
	import {
		observeSheetViewport,
		syncModalDialog,
	} from "../../utils/sheet-mode.svelte.js";
	import Icon from "../shared/Icon.svelte";

	let {
		open,
		active = false,
		hasSystemPrompt = false,
		skills = [],
		onToggle,
		onClose,
		onCamera,
		onPhotos,
		onFiles,
		onSystemPrompt,
		onSelectSkill,
	}: {
		open: boolean;
		active?: boolean;
		hasSystemPrompt?: boolean;
		skills?: SkillInfo[];
		onToggle: () => void;
		onClose?: (() => void) | undefined;
		onCamera: () => void;
		onPhotos: () => void;
		onFiles?: () => void;
		onSystemPrompt?: () => void;
		onSelectSkill?: (skill: SkillInfo) => void;
	} = $props();

	let skillsExpanded = $state(false);
	let isSheetMode = $state(false);
	let dialogEl: HTMLDialogElement | undefined = $state();

	onMount(() => {
		return observeSheetViewport((next) => {
			isSheetMode = next;
		});
	});

	$effect(() => {
		if (!open) {
			skillsExpanded = false;
		}
	});

	$effect(() => {
		if (isSheetMode) {
			syncModalDialog(dialogEl, open);
		}
	});

	function closeMenu() {
		if (onClose) {
			onClose();
		} else if (open) {
			onToggle();
		}
	}

	function handleDialogCancel(e: Event) {
		e.preventDefault();
		closeMenu();
	}

	function handleDialogClick(e: MouseEvent) {
		if (e.target === dialogEl) {
			closeMenu();
		}
	}

	function handleSystemPromptClick() {
		if (onSystemPrompt) {
			onSystemPrompt();
		} else {
			window.dispatchEvent(new CustomEvent("systemprompt:open"));
		}
	}

	function handleSkillClick(skill: SkillInfo) {
		skillsExpanded = false;
		onSelectSkill?.(skill);
	}
</script>

{#snippet menuItems()}
	<button
		class="attach-menu-item flex items-center gap-2.5 w-full min-h-[40px] max-md:min-h-[44px] py-2.5 px-3 border-none bg-transparent text-text-secondary text-sm text-left rounded-xl cursor-pointer transition-[background,color] duration-150 hover:bg-[rgba(var(--overlay-rgb),0.06)] hover:text-text font-brand"
		id="attach-camera"
		type="button"
		onclick={onCamera}
	>
		<Icon name="camera" size={18} class="shrink-0" />
		<span>Take Photo</span>
	</button>
	<button
		class="attach-menu-item flex items-center gap-2.5 w-full min-h-[40px] max-md:min-h-[44px] py-2.5 px-3 border-none bg-transparent text-text-secondary text-sm text-left rounded-xl cursor-pointer transition-[background,color] duration-150 hover:bg-[rgba(var(--overlay-rgb),0.06)] hover:text-text font-brand"
		id="attach-photos"
		type="button"
		onclick={onPhotos}
	>
		<Icon name="image" size={18} class="shrink-0" />
		<span>Add Photos</span>
	</button>
	{#if onFiles}
		<button
			class="attach-menu-item flex items-center gap-2.5 w-full min-h-[40px] max-md:min-h-[44px] py-2.5 px-3 border-none bg-transparent text-text-secondary text-sm text-left rounded-xl cursor-pointer transition-[background,color] duration-150 hover:bg-[rgba(var(--overlay-rgb),0.06)] hover:text-text font-brand"
			id="attach-files"
			type="button"
			onclick={onFiles}
		>
			<Icon name="paperclip" size={18} class="shrink-0" />
			<span>Add Files</span>
		</button>
	{/if}

	{#if onSystemPrompt || onSelectSkill}
		<div class="my-1 border-t border-border-subtle"></div>
	{/if}

	{#if onSystemPrompt}
		<button
			id="system-prompt-btn"
			type="button"
			class="attach-menu-item flex items-center justify-between gap-2 w-full min-h-[40px] max-md:min-h-[44px] py-2.5 px-3 border-none bg-transparent text-sm text-left rounded-xl cursor-pointer transition-[background,color] duration-150 hover:bg-[rgba(var(--overlay-rgb),0.06)] font-brand {hasSystemPrompt ? 'text-accent' : 'text-text-secondary hover:text-text'}"
			title={hasSystemPrompt ? "Edit system prompt" : "Set system prompt"}
			onclick={handleSystemPromptClick}
		>
			<span class="flex items-center gap-2.5 min-w-0">
				<Icon name="file-text" size={17} class="shrink-0" />
				<span class="truncate">System Prompt</span>
			</span>
			{#if hasSystemPrompt}
				<span class="shrink-0 rounded-full bg-accent-bg px-1.5 py-0.5 text-[10px] font-medium text-accent">
					Active
				</span>
			{/if}
		</button>
	{/if}

	{#if onSelectSkill}
		<button
			id="skill-btn"
			type="button"
			aria-expanded={skillsExpanded}
			title="Activate a skill"
			class="attach-menu-item flex items-center justify-between gap-2 w-full min-h-[40px] max-md:min-h-[44px] py-2.5 px-3 border-none bg-transparent text-text-secondary text-sm text-left rounded-xl cursor-pointer transition-[background,color] duration-150 hover:bg-[rgba(var(--overlay-rgb),0.06)] hover:text-text font-brand"
			onclick={() => {
				skillsExpanded = !skillsExpanded;
			}}
		>
			<span class="flex items-center gap-2.5 min-w-0">
				<Icon name="sparkles" size={17} class="shrink-0" />
				<span class="truncate">Activate Skill</span>
			</span>
			<span class="flex items-center gap-1 shrink-0 text-xs text-text-muted">
				{#if skills.length > 0}
					<span>{skills.length}</span>
				{/if}
				<Icon name={skillsExpanded ? "chevron-down" : "chevron-right"} size={14} />
			</span>
		</button>
		{#if skillsExpanded}
			<div
				id="attach-skill-list"
				class="mt-0.5 mb-1 ml-2 pl-2 border-l border-border-subtle max-h-[200px] overflow-y-auto"
			>
				{#if skills.length === 0}
					<div class="px-2.5 py-2 text-text-muted text-xs font-brand">
						No skills found
					</div>
				{:else}
					{#each skills as skill (skill.id)}
						<button
							type="button"
							class="flex flex-col items-start gap-0.5 w-full min-h-[38px] max-md:min-h-[44px] py-2 px-2.5 border-none bg-transparent text-left cursor-pointer transition-[background,color] duration-150 rounded-xl hover:bg-[rgba(var(--overlay-rgb),0.06)]"
							onclick={() => handleSkillClick(skill)}
						>
							<span class="text-text text-xs font-medium font-brand">{skill.name || skill.id}</span>
							{#if skill.description}
								<span class="text-text-muted text-[11px] leading-snug line-clamp-2">{skill.description}</span>
							{/if}
						</button>
					{/each}
				{/if}
			</div>
		{/if}
	{/if}
{/snippet}

<div id="attach-wrap" class="relative shrink-0">
	<button
		id="attach-btn"
		type="button"
		aria-label="Tools and attachments"
		aria-expanded={open}
		class="composer-ghost-btn is-icon shrink-0"
		class:is-active={active}
		class:border-accent={active}
		class:text-accent={active}
		onclick={onToggle}
	>
		<Icon name="plus" size={18} />
	</button>

	{#if isSheetMode}
		{#if open}
			<!-- svelte-ignore a11y_click_events_have_key_events -->
			<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
			<dialog
				bind:this={dialogEl}
				id="attach-menu"
				data-testid="attach-sheet"
				aria-modal="true"
				aria-label="Tools and attachments"
				class="glass-dialog composer-sheet-dialog text-text font-brand"
				oncancel={handleDialogCancel}
				onclick={handleDialogClick}
			>
				<div class="flex max-h-[82dvh] flex-col">
					<header class="flex items-center justify-between gap-2 border-b border-border-subtle px-4 py-2.5 shrink-0">
						<span class="text-sm font-semibold text-text">Tools &amp; Attachments</span>
						<button
							type="button"
							aria-label="Close tools menu"
							class="composer-ghost-btn is-icon"
							onclick={closeMenu}
						>
							<Icon name="x" size={16} />
						</button>
					</header>
					<div class="flex-1 overflow-y-auto p-2 space-y-0.5">
						{@render menuItems()}
					</div>
				</div>
			</dialog>
		{/if}
	{:else}
		<div
			id="attach-menu"
			class="glass-modal absolute bottom-[calc(100%+10px)] left-0 min-w-[228px] w-[min(264px,calc(100vw-1.5rem))] max-w-[calc(100vw-1.5rem)] max-h-[min(70dvh,420px)] overflow-y-auto rounded-2xl p-1.5 z-30"
			class:hidden={!open}
		>
			{@render menuItems()}
		</div>
	{/if}
</div>
