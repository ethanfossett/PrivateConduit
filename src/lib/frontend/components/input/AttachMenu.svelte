<!-- ─── Attach Menu ─────────────────────────────────────────────────────────── -->
<!-- Consolidated + tools & attachments popover (camera/photos/files, system prompt, skills). -->

<script lang="ts">
	import type { SkillInfo } from "../../types.js";
	import Icon from "../shared/Icon.svelte";

	let {
		open,
		active = false,
		hasSystemPrompt = false,
		skills = [],
		onToggle,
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
		onCamera: () => void;
		onPhotos: () => void;
		onFiles?: () => void;
		onSystemPrompt?: () => void;
		onSelectSkill?: (skill: SkillInfo) => void;
	} = $props();

	let skillsExpanded = $state(false);

	$effect(() => {
		if (!open) {
			skillsExpanded = false;
		}
	});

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

<div id="attach-wrap" class="relative shrink-0">
	<button
		id="attach-btn"
		type="button"
		aria-label="Tools and attachments"
		aria-expanded={open}
		class="w-8 h-8 max-md:min-h-[44px] max-md:min-w-[44px] rounded-[10px] border bg-bg-alt cursor-pointer flex items-center justify-center transition-[background,color,border-color] duration-150 touch-manipulation hover:bg-bg-surface hover:text-text"
		class:border-accent={active}
		class:text-accent={active}
		class:border-border={!active}
		class:text-text-muted={!active}
		onclick={onToggle}
	>
		<Icon name="plus" size={18} />
	</button>
	<div
		id="attach-menu"
		class="absolute bottom-[calc(100%+8px)] left-0 min-w-[220px] w-[min(260px,calc(100vw-1.5rem))] max-w-[calc(100vw-1.5rem)] max-h-[min(70dvh,420px)] overflow-y-auto bg-bg-surface border border-border rounded-[10px] p-1 shadow-[0_-4px_24px_rgba(var(--shadow-rgb),0.4)] z-30"
		class:hidden={!open}
	>
		<button
			class="attach-menu-item flex items-center gap-2.5 w-full min-h-[40px] max-md:min-h-[44px] py-2.5 px-3.5 border-none bg-transparent text-text-secondary text-sm text-left rounded-md cursor-pointer transition-[background,color] duration-150 hover:bg-[rgba(var(--overlay-rgb),0.04)] hover:text-text font-brand"
			id="attach-camera"
			type="button"
			onclick={onCamera}
		>
			<Icon name="camera" size={18} class="shrink-0" />
			<span>Take Photo</span>
		</button>
		<button
			class="attach-menu-item flex items-center gap-2.5 w-full min-h-[40px] max-md:min-h-[44px] py-2.5 px-3.5 border-none bg-transparent text-text-secondary text-sm text-left rounded-md cursor-pointer transition-[background,color] duration-150 hover:bg-[rgba(var(--overlay-rgb),0.04)] hover:text-text font-brand"
			id="attach-photos"
			type="button"
			onclick={onPhotos}
		>
			<Icon name="image" size={18} class="shrink-0" />
			<span>Add Photos</span>
		</button>
		{#if onFiles}
			<button
				class="attach-menu-item flex items-center gap-2.5 w-full min-h-[40px] max-md:min-h-[44px] py-2.5 px-3.5 border-none bg-transparent text-text-secondary text-sm text-left rounded-md cursor-pointer transition-[background,color] duration-150 hover:bg-[rgba(var(--overlay-rgb),0.04)] hover:text-text font-brand"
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
				class="attach-menu-item flex items-center justify-between gap-2 w-full min-h-[40px] max-md:min-h-[44px] py-2.5 px-3.5 border-none bg-transparent text-sm text-left rounded-md cursor-pointer transition-[background,color] duration-150 hover:bg-[rgba(var(--overlay-rgb),0.04)] font-brand {hasSystemPrompt ? 'text-accent' : 'text-text-secondary hover:text-text'}"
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
				class="attach-menu-item flex items-center justify-between gap-2 w-full min-h-[40px] max-md:min-h-[44px] py-2.5 px-3.5 border-none bg-transparent text-text-secondary text-sm text-left rounded-md cursor-pointer transition-[background,color] duration-150 hover:bg-[rgba(var(--overlay-rgb),0.04)] hover:text-text font-brand"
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
								class="flex flex-col items-start gap-0.5 w-full min-h-[38px] max-md:min-h-[44px] py-2 px-2.5 border-none bg-transparent text-left cursor-pointer transition-[background,color] duration-150 rounded-md hover:bg-[rgba(var(--overlay-rgb),0.04)]"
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
	</div>
</div>
