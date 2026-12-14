<!-- ─── Composer Bottom Toolbar & Privacy Footer ───────────────────────────── -->
<!-- Renders attach menu, agent/model selectors, Read-Only toggle, dictation,
     queue/send/stop controls, and the privacy/sandbox posture footer. -->

<script lang="ts">
	import { isProcessing } from "../../stores/chat.svelte.js";
	import {
		discoveryState,
		isCurrentSessionReadOnly,
		toggleReadOnlyMode,
	} from "../../stores/discovery.svelte.js";
	import { sessionState } from "../../stores/session.svelte.js";
	import { wsSend } from "../../stores/ws.svelte.js";
	import type { SkillInfo } from "../../types.js";
	import ChatDictation from "../chat/ChatDictation.svelte";
	import AgentSelector from "../model/AgentSelector.svelte";
	import ModelSelector from "../model/ModelSelector.svelte";
	import Icon from "../shared/Icon.svelte";
	import AttachMenu from "./AttachMenu.svelte";

	let {
		attachMenuOpen,
		hasAttachments,
		researchOpen = false,
		hasAttachedResearch = false,
		preparingSend,
		attachmentsLoading,
		canSend,
		onToggleAttachMenu,
		onCloseAttachMenu,
		onAttachCamera,
		onAttachPhotos,
		onAttachFiles,
		onToggleResearch,
		onDictationActivity,
		onDictationTranscript,
		onQueueClick,
		onSendClick,
		onStop,
	}: {
		attachMenuOpen: boolean;
		hasAttachments: boolean;
		researchOpen?: boolean;
		hasAttachedResearch?: boolean;
		preparingSend: boolean;
		attachmentsLoading: boolean;
		canSend: boolean;
		onToggleAttachMenu: () => void;
		onCloseAttachMenu: () => void;
		onAttachCamera: () => void;
		onAttachPhotos: () => void;
		onAttachFiles: () => void;
		onToggleResearch?: () => void;
		onDictationActivity: (active: boolean) => void;
		onDictationTranscript: (
			capturedSessionId: string,
			transcript: string,
		) => boolean;
		onQueueClick: () => void;
		onSendClick: () => void;
		onStop: () => void;
	} = $props();

	const hasSystemPrompt = $derived(
		discoveryState.systemPrompt.trim().length > 0,
	);
	const isReadOnly = $derived(isCurrentSessionReadOnly());

	function handleSystemPromptOpen() {
		onCloseAttachMenu();
		window.dispatchEvent(new CustomEvent("systemprompt:open"));
	}

	function handleSkillSelect(skill: SkillInfo) {
		onCloseAttachMenu();
		wsSend({
			type: "activate_skill",
			skillId: skill.id,
			sessionId: sessionState.currentId ?? undefined,
		});
	}
	function handleResearchClick() {
		if (onToggleResearch) {
			onToggleResearch();
		} else {
			window.dispatchEvent(new CustomEvent("research:toggle"));
		}
	}
</script>

<!-- Bottom row: attach + agent + model + dictation + send -->
<div id="input-bottom" class="flex items-center justify-between gap-1 max-md:flex-wrap max-md:gap-y-1.5">
	<div
		id="input-bottom-left"
		class="flex items-center gap-1 min-w-0 flex-wrap"
	>
		<!-- Consolidated + tools & attachments button + menu -->
		<AttachMenu
			open={attachMenuOpen}
			active={hasAttachments || hasSystemPrompt}
			{hasSystemPrompt}
			skills={discoveryState.skills}
			onToggle={onToggleAttachMenu}
			onCamera={onAttachCamera}
			onPhotos={onAttachPhotos}
			onFiles={onAttachFiles}
			onSystemPrompt={handleSystemPromptOpen}
			onSelectSkill={handleSkillSelect}
		/>

		<!-- Agent selector -->
		<div id="agent-selector-wrap">
			<AgentSelector />
		</div>

		<!-- Model selector -->
		<ModelSelector />

		<!-- Read-Only / Plan safety toggle -->
		<button
			id="readonly-toggle-btn"
			data-testid="readonly-toggle-btn"
			type="button"
			aria-pressed={isReadOnly}
			title={isReadOnly
				? "Read-Only / Plan safety mode active — edits & shell commands blocked"
				: "Enable Read-Only / Plan safety mode"}
			class="inline-flex items-center gap-1 h-8 max-md:min-h-[44px] px-2 rounded-[10px] border text-xs font-brand cursor-pointer transition-colors duration-150 touch-manipulation {isReadOnly ? 'border-warning/50 bg-warning-bg text-warning font-medium' : 'border-transparent bg-transparent text-text-muted hover:bg-bg-alt hover:text-text-secondary'}"
			onclick={() => toggleReadOnlyMode(wsSend, sessionState.currentId ?? undefined)}
		>
			<Icon name="shield" size={13} class="shrink-0" />
			<span>{isReadOnly ? "Read-Only" : "Plan"}</span>
		</button>

		<!-- Private Research (Mullvad-backed) trigger -->
		<button
			id="code-research-btn"
			data-testid="code-research-btn"
			type="button"
			aria-pressed={researchOpen || hasAttachedResearch}
			title="Private web research through Mullvad VPN"
			class="inline-flex items-center gap-1 h-8 max-md:min-h-[44px] max-md:min-w-[44px] px-2 rounded-[10px] border text-xs font-brand cursor-pointer transition-colors duration-150 touch-manipulation {researchOpen || hasAttachedResearch ? 'border-accent/50 bg-accent-bg text-accent font-medium' : 'border-transparent bg-transparent text-text-muted hover:bg-bg-alt hover:text-text-secondary'}"
			onclick={handleResearchClick}
		>
			<Icon name={hasAttachedResearch ? "shield-check" : "search"} size={13} class="shrink-0" />
			<span>Research</span>
		</button>
	</div>

	<div
		id="input-bottom-right"
		class="flex items-center gap-1 shrink-0"
	>
		<!-- Shared dictation lifecycle (keyed per session) -->
		{#each [sessionState.currentId ?? "none"] as dictationSessionId (dictationSessionId)}
			<ChatDictation
				disabled={preparingSend || attachmentsLoading}
				onCapture={() => {}}
				onActivity={onDictationActivity}
				onTranscript={(transcript) =>
					onDictationTranscript(dictationSessionId, transcript)}
			/>
		{/each}
		<!-- Queue button (only while a turn is running) -->
		{#if isProcessing()}
			<button
				id="queue"
				type="button"
				class="shrink-0 h-8 max-md:min-h-[44px] max-md:min-w-[44px] px-2.5 rounded-[10px] bg-transparent border border-border text-text-muted cursor-pointer flex items-center justify-center gap-1 transition-[background,color,opacity] duration-150 touch-manipulation hover:bg-bg-alt hover:text-text disabled:opacity-25 disabled:cursor-default active:not-disabled:opacity-70"
				disabled={!canSend}
				title="Queue message (wait for this turn)"
				onclick={onQueueClick}
			>
				<Icon name="clock" size={15} />
				<span class="text-xs font-brand">Queue</span>
			</button>
		{/if}
		<!-- Send (steer) / Stop buttons -->
		<button
			id="send"
			type="button"
			class="send-btn shrink-0 w-8 h-8 max-md:min-h-[44px] max-md:min-w-[44px] rounded-full border-none bg-accent text-[var(--color-accent-fg)] cursor-pointer flex items-center justify-center transition-[background,opacity,transform] duration-150 touch-manipulation hover:not-disabled:bg-accent-hover disabled:opacity-25 disabled:cursor-default active:not-disabled:scale-95"
			disabled={!canSend}
			title={isProcessing() ? "Send now — interrupts the running turn" : "Send message"}
			onclick={onSendClick}
		>
			<Icon name="arrow-up" size={18} />
		</button>
		{#if isProcessing()}
			<button
				id="stop"
				type="button"
				class="shrink-0 w-8 h-8 max-md:min-h-[44px] max-md:min-w-[44px] rounded-[10px] bg-transparent border border-border text-text-muted cursor-pointer flex items-center justify-center transition-[background,color,opacity] duration-150 touch-manipulation hover:bg-bg-alt hover:text-text active:opacity-70"
				title="Stop generating"
				onclick={onStop}
			>
				<Icon name="square" size={18} />
			</button>
		{/if}
	</div>
</div>
