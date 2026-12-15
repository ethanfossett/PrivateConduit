<!-- ─── Composer Bottom Toolbar ────────────────────────────────────────────── -->
<!-- Single-row Liquid Glass ghost toolbar for Code composer.                  -->
<!-- Desktop & 844px landscape: +, Agent, Model, Variant, Plan, Research,      -->
<!-- Dictate, Queue/Send/Stop.                                                 -->
<!-- Portrait (390px): guaranteed single row (+, Model▾, 🛡, 🔍, 🎤, ↑);       -->
<!-- Effort & Agent tuck into ModelSelector's native <dialog> sheet.           -->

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
		researchAvailable = true,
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
		onDictationStatus,
		onDictationTranscript,
		onQueueClick,
		onSendClick,
		onStop,
	}: {
		attachMenuOpen: boolean;
		hasAttachments: boolean;
		researchOpen?: boolean;
		hasAttachedResearch?: boolean;
		researchAvailable?: boolean;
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
		onDictationStatus?: ((status: string) => void) | undefined;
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
		if (!researchAvailable) return;
		if (onToggleResearch) {
			onToggleResearch();
		} else {
			window.dispatchEvent(new CustomEvent("research:toggle"));
		}
	}
</script>

<!-- Bottom row: attach + agent + model + plan + research + dictation + send -->
<div id="input-bottom" class="composer-toolbar">
	<div
		id="input-bottom-left"
		class="flex items-center gap-1 min-w-0 flex-1 flex-nowrap"
	>
		<!-- Consolidated + tools & attachments button + menu -->
		<AttachMenu
			open={attachMenuOpen}
			active={hasAttachments || hasSystemPrompt}
			{hasSystemPrompt}
			skills={discoveryState.skills}
			onToggle={onToggleAttachMenu}
			onClose={onCloseAttachMenu}
			onCamera={onAttachCamera}
			onPhotos={onAttachPhotos}
			onFiles={onAttachFiles}
			onSystemPrompt={handleSystemPromptOpen}
			onSelectSkill={handleSkillSelect}
		/>

		<!-- Agent selector (inline on desktop/landscape; tucked into Model sheet on < 768px) -->
		<div id="agent-selector-wrap" class="hidden md:block shrink-0">
			<AgentSelector />
		</div>

		<!-- Model selector (flex-1 truncating on < 768px portrait for guaranteed single row) -->
		<ModelSelector />

		<!-- Read-Only / Plan safety toggle -->
		<button
			id="readonly-toggle-btn"
			data-testid="readonly-toggle-btn"
			type="button"
			aria-pressed={isReadOnly}
			aria-label={isReadOnly ? "Read-Only mode active" : "Plan (Read-Only mode)"}
			title={isReadOnly
				? "Read-Only / Plan safety mode active — edits & shell commands blocked"
				: "Enable Read-Only / Plan safety mode"}
			class="composer-ghost-btn shrink-0 max-lg:px-0"
			class:is-warn={isReadOnly}
			onclick={() => toggleReadOnlyMode(wsSend, sessionState.currentId ?? undefined)}
		>
			<Icon name="shield" size={15} class="shrink-0" />
			<span class="hidden lg:inline">{isReadOnly ? "Read-Only" : "Plan"}</span>
		</button>

		<!-- Private Research (Mullvad-backed) trigger -->
		<button
			id="code-research-btn"
			data-testid="code-research-btn"
			type="button"
			disabled={!researchAvailable}
			aria-pressed={researchOpen || hasAttachedResearch}
			aria-label="Private web research"
			title={!researchAvailable
				? "Private web research is disabled in Mullvad settings"
				: "Private web research through Mullvad VPN"}
			class="composer-ghost-btn shrink-0 max-lg:px-0"
			class:is-active={researchAvailable && (researchOpen || hasAttachedResearch)}
			onclick={handleResearchClick}
		>
			<Icon name={hasAttachedResearch ? "shield-check" : "search"} size={15} class="shrink-0" />
			<span class="hidden lg:inline">Research</span>
		</button>
	</div>

	<div
		id="input-bottom-right"
		class="flex items-center gap-1 shrink-0 flex-nowrap"
	>
		<!-- Shared dictation lifecycle (keyed per session) -->
		{#each [sessionState.currentId ?? "none"] as dictationSessionId (dictationSessionId)}
			<ChatDictation
				disabled={preparingSend || attachmentsLoading}
				onCapture={() => {}}
				onActivity={onDictationActivity}
				onStatusChange={onDictationStatus}
				onTranscript={(transcript) =>
					onDictationTranscript(dictationSessionId, transcript)}
			/>
		{/each}

		<!-- Queue & Send buttons: while processing with an empty draft, swap cleanly to Stop only -->
		{#if isProcessing() && canSend}
			<button
				id="queue"
				type="button"
				class="composer-ghost-btn shrink-0 max-lg:px-0"
				aria-label="Queue message"
				title="Queue message (wait for this turn)"
				onclick={onQueueClick}
			>
				<Icon name="clock" size={15} />
				<span class="hidden lg:inline text-xs font-brand">Queue</span>
			</button>
		{/if}

		<!-- Send (steer) button -->
		{#if !isProcessing() || canSend}
			<button
				id="send"
				type="button"
				class="send-btn composer-send-btn"
				disabled={!canSend}
				aria-label={isProcessing() ? "Send now" : "Send message"}
				title={isProcessing() ? "Send now — interrupts the running turn" : "Send message"}
				onclick={onSendClick}
			>
				<Icon name="arrow-up" size={18} />
			</button>
		{/if}

		<!-- Stop button (only while a turn is running) -->
		{#if isProcessing()}
			<button
				id="stop"
				type="button"
				class="composer-stop-btn"
				aria-label="Stop generating"
				title="Stop generating"
				onclick={onStop}
			>
				<Icon name="square" size={15} />
			</button>
		{/if}
	</div>
</div>
