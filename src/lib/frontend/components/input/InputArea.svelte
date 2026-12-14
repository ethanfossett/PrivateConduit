<!-- ─── Input Area ──────────────────────────────────────────────────────────── -->
<!-- Auto-expanding textarea with send/stop button, attach menu, agent/model pills. -->
<!-- Command menu triggered by "/" prefix; file menu triggered by "@" prefix. -->

<script lang="ts">
	import { onDestroy, onMount, untrack } from "svelte";
	import { inputSyncState, isProcessing } from "../../stores/chat.svelte.js";
	import { discoveryState, extractSlashQuery, getActiveModel, getCurrentProviderLocality, isCurrentSessionReadOnly } from "../../stores/discovery.svelte.js";
	import { extractAtQuery, fileTreeState, filterFiles } from "../../stores/file-tree.svelte.js";
	import { cancelInboxItem, getQueuedItems, setInboxDelivery } from "../../stores/inbox.svelte.js";
	import { filterReferences, referenceState } from "../../stores/reference.svelte.js";
	import { slugState } from "../../stores/router.svelte.js";
	import { sessionState } from "../../stores/session.svelte.js";
	import { submissionState } from "../../stores/submissions.svelte.js";
	import { confirm, showToast, uiState } from "../../stores/ui.svelte.js";
	import { wsSend } from "../../stores/ws.svelte.js";
	import type { CommandInfo, PendingAttachment } from "../../types.js";
	import { loadAttachmentDraft, peekAttachmentDraft, saveAttachmentDraft } from "../../utils/attachment-drafts.js";
	import { draftKey, loadDraft, saveDraft } from "../../utils/drafts.js";
	import {
		classifyProviderLocality,
		formatLocalityLabel,
		isHostedLocality,
	} from "../../utils/provider-locality.js";
	import type { SecretMatch } from "../../utils/secret-scanner.js";
	import { hasUnconfirmedSubmission } from "../../utils/submission-identity.js";
	// biome-ignore lint/style/useImportType: SubagentBackBar is used as a value for bind:this
	import SubagentBackBar from "../chat/SubagentBackBar.svelte";
	import PrivacyStatusPill from "../privacy/PrivacyStatusPill.svelte";
	import Icon from "../shared/Icon.svelte";
	// biome-ignore lint/style/useImportType: CommandMenu is used as a value for bind:this
	import CommandMenu from "./CommandMenu.svelte";
	import ComposerAttachments from "./ComposerAttachments.svelte";
	import ComposerToolbar from "./ComposerToolbar.svelte";
	import ContextBar from "./ContextBar.svelte";
	// biome-ignore lint/style/useImportType: FileMenu is used as a value for bind:this
	import FileMenu from "./FileMenu.svelte";
	import SecretReviewModal from "./SecretReviewModal.svelte";
	import {
		appendDictationTranscript,
		type AttachedResearchRef,
		executePromptSubmission,
		executeSlashCommandSubmission,
		extractClipboardFiles,
		formatActiveProviderLabel,
		hasDraggedFiles,
		openFilePicker,
		parseSlashCommand,
		processAttachmentFiles,
		removeQuerySlice,
		resolveFileSelection,
		resolveSlashCommandSelection,
		type SecretReviewDecision,
	} from "./composer-commands.js";

	let {
		researchOpen = false,
		attachedResearch = null,
		onToggleResearch,
		onClearResearch,
	}: {
		researchOpen?: boolean;
		attachedResearch?: AttachedResearchRef | null;
		onToggleResearch?: () => void;
		onClearResearch?: () => void;
	} = $props();

	// ─── State ─────────────────────────────────────────────────────────────────

	let inputText = $state("");
	let textareaEl: HTMLTextAreaElement | undefined = $state();
	let attachMenuOpen = $state(false);
	let pendingAttachments = $state<PendingAttachment[]>([]);
	let preparingSend = $state(false);
	let unconfirmedSend = $state(false);
	let commandMenuRef: CommandMenu | undefined = $state();
	let fileMenuRef: FileMenu | undefined = $state();
	let subagentBackBarRef: SubagentBackBar | undefined = $state();
	let cursorPos = $state(0);
	let isCoarsePointer = $state(false);
	let dictationActive = $state(false);
	let isDragOver = $state(false);
	let dragDepth = 0;

	let attachmentsLoading = $state(false);
	let attachmentsSaving = $state(false);
	let attachmentGeneration = 0;
	let attachmentWrite = 0;
	let destroyed = false;
	let previousDraftKey: string | null = null;
	let warnedStorage = false;
	let inputSyncTimer: ReturnType<typeof setTimeout> | null = null;
	let lastSyncApplied = 0;

	let secretReview = $state<{
		matches: SecretMatch[];
		providerLabel: string;
		localityLabel: string;
		resolve: (decision: SecretReviewDecision) => void;
	} | null>(null);

	function requestSecretReview(
		matches: SecretMatch[],
		providerLabel: string,
		localityLabel: string,
	): Promise<SecretReviewDecision> {
		if (secretReview) {
			secretReview.resolve("cancel");
			secretReview = null;
		}
		return new Promise((resolve) => {
			secretReview = { matches, providerLabel, localityLabel, resolve };
		});
	}

	function resolveSecretReview(decision: SecretReviewDecision): void {
		if (!secretReview) return;
		const current = secretReview;
		secretReview = null;
		current.resolve(decision);
	}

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

	// ─── Per-session input drafts & sync ──────────────────────────────────────

	function persistDraft(key: string, text: string) {
		if (!saveDraft(key, text) && !warnedStorage) {
			warnedStorage = true;
			showToast("Browser storage is unavailable. Keep this tab open to retain your draft.", { variant: "warn" });
		}
	}

	function warnAttachmentStorage() {
		if (warnedStorage) return;
		warnedStorage = true;
		showToast("Attachment storage is unavailable. Keep this tab open to retain your files.", { variant: "warn" });
	}

	function persistAttachments(key: string, attachments: PendingAttachment[]) {
		const write = ++attachmentWrite;
		attachmentsSaving = true;
		void saveAttachmentDraft(key, attachments)
			.then((saved) => { if (!saved) warnAttachmentStorage(); })
			.finally(() => { if (write === attachmentWrite) attachmentsSaving = false; });
	}

	function clearInputSyncTimer() {
		if (inputSyncTimer) {
			clearTimeout(inputSyncTimer);
			inputSyncTimer = null;
		}
	}

	function scheduleInputSync() {
		clearInputSyncTimer();
		inputSyncTimer = setTimeout(() => {
			inputSyncTimer = null;
			wsSend({ type: "input_sync", text: inputText, sessionId: sessionState.currentId ?? undefined });
		}, 300);
	}

	onDestroy(() => {
		destroyed = true;
		attachmentGeneration++;
		if (secretReview) {
			secretReview.resolve("cancel");
			secretReview = null;
		}
		if (previousDraftKey && !attachmentsLoading) persistAttachments(previousDraftKey, pendingAttachments);
		clearInputSyncTimer();
		if (previousDraftKey) persistDraft(previousDraftKey, inputText);
	});

	$effect(() => {
		const currentId = sessionState.currentId;
		const project = slugState.current ?? "standalone";
		const key = currentId ? draftKey(project, currentId) : null;
		untrack(() => {
			if (key !== previousDraftKey) {
				if (previousDraftKey) {
					persistDraft(previousDraftKey, inputText);
					if (!attachmentsLoading) persistAttachments(previousDraftKey, pendingAttachments);
				}
				inputText = key ? loadDraft(key) : "";
				const cached = key ? peekAttachmentDraft(key) : undefined;
				pendingAttachments = cached ?? [];
				previousDraftKey = key;
				const generation = ++attachmentGeneration;
				attachmentsLoading = !!key && !cached;
				if (key && !cached) {
					void loadAttachmentDraft(key)
						.then((saved) => {
							if (!destroyed && generation === attachmentGeneration && key === previousDraftKey) pendingAttachments = saved;
						})
						.catch(() => warnAttachmentStorage())
						.finally(() => {
							if (!destroyed && generation === attachmentGeneration) attachmentsLoading = false;
						});
				}
				clearInputSyncTimer();
				requestAnimationFrame(() => autoResize());
			}
		});
	});

	$effect(() => {
		const text = inputText;
		const id = sessionState.currentId;
		const project = slugState.current ?? "standalone";
		untrack(() => { if (id) persistDraft(draftKey(project, id), text); });
	});

	$effect(() => {
		const id = sessionState.currentId;
		const project = slugState.current ?? "standalone";
		const attachments = pendingAttachments;
		const loading = attachmentsLoading;
		untrack(() => {
			const key = id ? draftKey(project, id) : null;
			if (key && key === previousDraftKey && !loading) persistAttachments(key, attachments);
		});
	});

	$effect(() => {
		const id = sessionState.currentId;
		const scope = slugState.current ?? "standalone";
		const _revision = submissionState.revision;
		untrack(() => { unconfirmedSend = !!id && hasUnconfirmedSubmission(scope, id); });
	});

	$effect(() => {
		if (inputSyncState.lastUpdated > lastSyncApplied) {
			lastSyncApplied = inputSyncState.lastUpdated;
			// Never replace an unsent local draft with another device's edits.
			if (!inputText || inputText === inputSyncState.text) inputText = inputSyncState.text;
		}
	});

	// ─── Derived ───────────────────────────────────────────────────────────────

	const slashQuery = $derived(extractSlashQuery(inputText, cursorPos));
	const commandMenuVisible = $derived(slashQuery !== null);
	const commandQuery = $derived(slashQuery?.query ?? "");
	const atQuery = $derived(extractAtQuery(inputText, cursorPos));
	const fileMenuVisible = $derived(!commandMenuVisible && atQuery !== null);
	const fileQuery = $derived(atQuery?.query ?? "");
	const filteredFiles = $derived(fileMenuVisible ? filterFiles(fileTreeState.entries, fileQuery) : []);
	const filteredReferences = $derived(
		fileMenuVisible
			? filterReferences(referenceState.references, fileQuery).map((ref) => ({
					value: ref.name,
					label: ref.name,
					...(ref.description != null && { description: ref.description }),
				}))
			: [],
	);
	const canSend = $derived(
		!preparingSend && !attachmentsLoading && !dictationActive && (inputText.trim().length > 0 || pendingAttachments.length > 0),
	);
	const showContextMini = $derived(uiState.contextPercent > 0);
	const queuedItems = $derived(getQueuedItems());
	const isReadOnly = $derived(isCurrentSessionReadOnly());
	const sandboxPosture = $derived(discoveryState.sandboxPosture);
	const activeLocality = $derived(getCurrentProviderLocality());
	const isHostedModel = $derived(isHostedLocality(activeLocality));
	const activeProviderName = $derived.by(() => {
		const provider = discoveryState.providers.find(
			(p) => p.id === discoveryState.currentProviderId,
		);
		return provider?.name || discoveryState.currentProviderId || "";
	});
	const activeProviderLabel = $derived(
		formatActiveProviderLabel(discoveryState.providers, discoveryState.currentProviderId, discoveryState.currentModelId, getActiveModel()),
	);
	const localModelHint = $derived.by(() => {
		for (const provider of discoveryState.providers) {
			if (provider.models.length === 0) continue;
			const loc = classifyProviderLocality({
				providerId: provider.id,
				providerName: provider.name,
				...(provider.location ? { location: provider.location } : {}),
				...(provider.endpointPort !== undefined ? { endpointPort: provider.endpointPort } : {}),
			});
			if (loc === "local") {
				return provider.name || provider.id;
			}
		}
		return undefined;
	});

	// ─── Textarea, Submission & Dictation Handlers ────────────────────────────

	function autoResize() {
		if (!textareaEl) return;
		textareaEl.style.height = "auto";
		textareaEl.style.height = `${Math.min(textareaEl.scrollHeight, 120)}px`;
	}

	function syncCursor() {
		if (textareaEl) cursorPos = textareaEl.selectionStart ?? 0;
	}

	function handleInput() {
		syncCursor();
		autoResize();
		scheduleInputSync();
	}

	function handleKeydown(e: KeyboardEvent) {
		if (commandMenuVisible && commandMenuRef?.handleKeydown(e)) return;
		if (fileMenuVisible && fileMenuRef?.handleKeydown(e)) return;
		if (commandMenuVisible && e.key === "Escape") {
			e.preventDefault();
			handleCommandClose();
			return;
		}
		if (e.key === "Enter" && !e.isComposing) {
			if (e.metaKey || e.ctrlKey || (!e.shiftKey && !isCoarsePointer)) {
				e.preventDefault();
				sendMessage("steer");
			}
		}
	}

	function clearComposerAfterAccept(targetSession: string, recovered: boolean) {
		pendingAttachments = [];
		inputText = "";
		cursorPos = 0;
		onClearResearch?.();
		if (sessionState.currentId) {
			const key = draftKey(slugState.current ?? "standalone", sessionState.currentId);
			persistDraft(key, "");
			persistAttachments(key, []);
		}
		clearInputSyncTimer();
		wsSend({ type: "input_sync", text: "", sessionId: sessionState.currentId ?? undefined });
		if (recovered) wsSend({ type: "view_session", sessionId: targetSession });
		if (textareaEl) textareaEl.style.height = "auto";
	}

	async function sendMessage(delivery?: "steer" | "queue") {
		if (preparingSend || attachmentsLoading || dictationActive) return;
		const originalText = inputText;
		const text = inputText.trim();
		const originalAttachments = [...pendingAttachments];
		const targetSession = sessionState.currentId;
		if ((!text && originalAttachments.length === 0) || !targetSession) return;

		const command = parseSlashCommand(text, discoveryState.commands);
		if (command) {
			runSlashCommand(command.name, command.args, delivery);
			return;
		}

		preparingSend = true;
		try {
			await executePromptSubmission({
				text,
				originalText,
				originalAttachments,
				attachedResearch,
				targetSession,
				targetProject: slugState.current,
				delivery,
				fileTreeEntries: fileTreeState.entries,
				references: referenceState.references,
				isHostedModel,
				providerLabel: activeProviderLabel,
				localityLabel: formatLocalityLabel(activeLocality),
				confirmSensitive: (ref) => confirm(`Include sensitive file @${ref} in this prompt?`, "Include file"),
				requestReview: requestSecretReview,
				getCurrentSnapshot: () => ({
					sessionId: sessionState.currentId,
					project: slugState.current,
					text: inputText,
					attachments: pendingAttachments,
					researchId: attachedResearch?.searchId ?? null,
					researchSourceIndices: attachedResearch?.sourceIndices ?? [],
				}),
				isDestroyed: () => destroyed,
				clearInputSyncTimer,
				onWarn: (msg) => showToast(msg, { variant: "warn" }),
				onWarnAttachmentStorage: warnAttachmentStorage,
				onAcceptedCurrent: clearComposerAfterAccept,
			});
		} finally {
			preparingSend = false;
		}
	}

	async function runSlashCommand(name: string, args: string, delivery?: "steer" | "queue") {
		if (!name || !sessionState.currentId || preparingSend || attachmentsLoading || dictationActive) return;
		if (pendingAttachments.length > 0) {
			showToast("Slash commands do not accept attachments. Remove them before running the command.", { variant: "warn" });
			return;
		}
		preparingSend = true;
		try {
			await executeSlashCommandSubmission({
				name,
				args,
				delivery,
				targetSession: sessionState.currentId,
				targetProject: slugState.current,
				originalText: inputText,
				isHostedModel,
				providerLabel: activeProviderLabel,
				localityLabel: formatLocalityLabel(activeLocality),
				requestReview: requestSecretReview,
				getCurrentInputText: () => inputText,
				isDestroyed: () => destroyed,
				clearInputSyncTimer,
				onAcceptedCurrent: clearComposerAfterAccept,
			});
		} finally {
			preparingSend = false;
		}
	}

	function handleStop() {
		if (sessionState.currentId) wsSend({ type: "cancel", sessionId: sessionState.currentId });
	}

	function handleDictationTranscript(capturedSessionId: string, transcript: string): boolean {
		if ((sessionState.currentId ?? "none") !== capturedSessionId) return false;
		inputText = appendDictationTranscript(inputText, transcript);
		cursorPos = inputText.length;
		autoResize();
		scheduleInputSync();
		requestAnimationFrame(() => {
			autoResize();
			textareaEl?.focus();
			textareaEl?.setSelectionRange(inputText.length, inputText.length);
		});
		return true;
	}

	// ─── Attachments, Clipboard Paste, Drag-and-Drop & Menus ──────────────────

	async function processSelectedFiles(files: FileList | File[] | null) {
		if (!files || attachmentsLoading) return;
		const targetKey = previousDraftKey;
		const generation = attachmentGeneration;
		await processAttachmentFiles({
			files,
			isStillCurrent: () => !destroyed && targetKey === previousDraftKey && generation === attachmentGeneration,
			onAdd: (att) => { pendingAttachments = [...pendingAttachments, att]; },
			onWarn: (msg) => showToast(msg, { variant: "warn" }),
			onError: (msg) => showToast(msg, { variant: "error" }),
		});
	}

	function handlePaste(e: ClipboardEvent) {
		if (!e.clipboardData) return;
		const { files, hasPlainText } = extractClipboardFiles(e.clipboardData);
		if (files.length === 0) return;
		if (!hasPlainText) e.preventDefault();
		void processSelectedFiles(files);
	}

	function handleDragEnter(e: DragEvent) {
		if (!hasDraggedFiles(e)) return;
		e.preventDefault();
		dragDepth += 1;
		isDragOver = true;
	}

	function handleDragOver(e: DragEvent) {
		if (!hasDraggedFiles(e)) return;
		e.preventDefault();
		if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
		isDragOver = true;
	}

	function handleDragLeave(e: DragEvent) {
		if (!hasDraggedFiles(e) && !isDragOver) return;
		dragDepth = Math.max(0, dragDepth - 1);
		if (dragDepth === 0) isDragOver = false;
	}

	function handleDrop(e: DragEvent) {
		dragDepth = 0;
		isDragOver = false;
		const files = e.dataTransfer?.files;
		if (!files || files.length === 0) return;
		e.preventDefault();
		void processSelectedFiles(files);
	}

	function handleCommandSelect(command: string, meta?: { command: CommandInfo; trigger: "enter" | "tab" | "click" }) {
		const result = resolveSlashCommandSelection(command, inputText, slashQuery, discoveryState.commands, meta);
		if (!result) return;
		if (result.action === "insert") {
			inputText = result.text;
			cursorPos = result.cursorPos;
			autoResize();
			scheduleInputSync();
			const expectedText = inputText;
			requestAnimationFrame(() => {
				if (textareaEl && inputText === expectedText) {
					textareaEl.focus();
					textareaEl.selectionStart = result.cursorPos;
					textareaEl.selectionEnd = result.cursorPos;
					cursorPos = result.cursorPos;
				}
			});
			return;
		}
		runSlashCommand(result.name, result.args);
	}

	function handleCommandClose() {
		inputText = removeQuerySlice(inputText, slashQuery, true);
	}

	function handleFileSelect(path: string) {
		if (!atQuery || !textareaEl) return;
		const next = resolveFileSelection(path, inputText, atQuery);
		inputText = next.text;
		requestAnimationFrame(() => {
			if (textareaEl) {
				textareaEl.focus();
				textareaEl.selectionStart = next.cursorPos;
				textareaEl.selectionEnd = next.cursorPos;
				cursorPos = next.cursorPos;
			}
		});
	}

	function handleFileMenuClose() {
		inputText = removeQuerySlice(inputText, atQuery, false);
	}

	interface ComposerInsertDetail {
		text: string;
		mode?: "append" | "replace" | "send";
		source?: string;
		focus?: boolean;
	}

	function handleComposerInsert(e: Event) {
		const detail = (e as CustomEvent<ComposerInsertDetail>).detail;
		if (!detail || typeof detail.text !== "string" || !detail.text) return;

		const mode = detail.mode ?? "append";
		if (mode === "replace" || !inputText) {
			inputText = detail.text;
		} else {
			const needsNewline =
				detail.text.includes("\n") && !inputText.endsWith("\n");
			const needsSpace =
				!detail.text.includes("\n") && !/\s$/.test(inputText);
			const sep = needsNewline ? "\n\n" : needsSpace ? " " : "";
			inputText = `${inputText}${sep}${detail.text}`;
		}
		cursorPos = inputText.length;
		autoResize();
		scheduleInputSync();

		if (detail.focus !== false) {
			const targetPos = inputText.length;
			requestAnimationFrame(() => {
				autoResize();
				textareaEl?.focus();
				textareaEl?.setSelectionRange(targetPos, targetPos);
			});
		}

		if (mode === "send") {
			// Routes through sendMessage -> executePromptSubmission -> SecretReviewModal on hosted models!
			void sendMessage("steer");
		}
	}

	$effect(() => {
		function handleDocumentClick(e: MouseEvent) {
			if (attachMenuOpen && !(e.target as HTMLElement).closest("#attach-wrap")) attachMenuOpen = false;
		}
		function handleGlobalEsc(e: KeyboardEvent) {
			if (e.key === "Escape" && attachMenuOpen) {
				e.preventDefault();
				attachMenuOpen = false;
				return;
			}
			if (e.key === "Escape" && !inputText.trim() && !commandMenuVisible && !fileMenuVisible && subagentBackBarRef?.triggerNavigateBack()) {
				e.preventDefault();
			}
		}
		function handleDraftsCleared() {
			inputText = "";
			pendingAttachments = [];
			cursorPos = 0;
			if (textareaEl) textareaEl.style.height = "auto";
		}
		document.addEventListener("click", handleDocumentClick);
		document.addEventListener("keydown", handleGlobalEsc);
		window.addEventListener("conduit:composer-insert", handleComposerInsert);
		window.addEventListener("conduit:drafts-cleared", handleDraftsCleared);
		return () => {
			document.removeEventListener("click", handleDocumentClick);
			document.removeEventListener("keydown", handleGlobalEsc);
			window.removeEventListener("conduit:composer-insert", handleComposerInsert);
			window.removeEventListener("conduit:drafts-cleared", handleDraftsCleared);
		};
	});
</script>

<!-- File Menu (above input when "@" is typed) -->
{#if fileMenuVisible}
	<div id="file-menu-wrap" class="relative w-full max-w-[760px] mx-auto px-4">
		<FileMenu
			bind:this={fileMenuRef}
			query={fileQuery}
			visible={fileMenuVisible}
			entries={filteredFiles}
			references={filteredReferences}
			onSelect={handleFileSelect}
			onClose={handleFileMenuClose}
			loading={fileTreeState.loading}
		/>
	</div>
{/if}

<!-- Command Menu (above input when "/" is typed) -->
{#if commandMenuVisible}
	<div id="command-menu-wrap" class="relative w-full max-w-[760px] mx-auto px-4">
		<CommandMenu
			bind:this={commandMenuRef}
			query={commandQuery}
			visible={commandMenuVisible}
			commands={discoveryState.commands}
			onSelect={handleCommandSelect}
			onClose={handleCommandClose}
		/>
	</div>
{/if}

<div
	id="input-area"
	class="shrink-0 py-2 pb-[calc(env(safe-area-inset-bottom,0px)+12px)] pl-[max(1rem,env(safe-area-inset-left,0px))] pr-[max(1rem,env(safe-area-inset-right,0px))] max-md:py-1.5 max-md:pb-[calc(env(safe-area-inset-bottom,0px)+8px)] max-md:pl-[max(0.75rem,env(safe-area-inset-left,0px))] max-md:pr-[max(0.75rem,env(safe-area-inset-right,0px))]"
>
	<div id="input-wrapper" class="max-w-[760px] mx-auto relative">
		<SubagentBackBar bind:this={subagentBackBarRef} />

		{#if showContextMini}
			<ContextBar percent={uiState.contextPercent} />
		{/if}

		<!-- Queued messages (server inbox): cancel or send now -->
		{#if queuedItems.length > 0}
			<div id="queued-items" class="flex flex-wrap items-center gap-1.5 px-2 pb-1.5">
				{#each queuedItems as item (item.id)}
					<div class="flex items-center gap-1.5 max-w-full bg-bg-alt border border-border rounded-full pl-2.5 pr-1 py-0.5" title={item.text}>
						<span class="text-text-muted text-xs font-mono shrink-0">Queued</span>
						<span class="text-text-secondary text-xs truncate max-w-[180px] max-md:max-w-[120px]">{item.text}</span>
						<button type="button" class="queue-action-btn shrink-0 inline-flex items-center justify-center border-none bg-transparent text-text-muted cursor-pointer p-1 leading-none hover:text-text touch-manipulation" title="Send now" aria-label="Send now" onclick={() => setInboxDelivery(wsSend, item.id, "steer")}>
							<Icon name="zap" size={13} />
						</button>
						<button type="button" class="queue-action-btn shrink-0 inline-flex items-center justify-center border-none bg-transparent text-text-muted cursor-pointer p-1 leading-none hover:text-text touch-manipulation" title="Cancel queued message" aria-label="Cancel queued message" onclick={() => cancelInboxItem(wsSend, item.id)}>
							<Icon name="x" size={13} />
						</button>
					</div>
				{/each}
			</div>
		{/if}

		{#if isProcessing()}
			<div class="flex items-center gap-2 pb-1.5 px-2">
				<div class="min-w-6"></div>
				<div class="flex-1 h-[3px] rounded-full overflow-hidden bg-bg-alt" style="--bounce-width: 0.3;">
					<div class="h-full rounded-full bg-accent animate-bounce-bar" style="width: calc(var(--bounce-width) * 100%);"></div>
				</div>
			</div>
		{/if}

		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div
			id="input-row"
			class="glass-bar flex flex-col border rounded-[24px] py-1.5 px-1.5 transition-[border-color,box-shadow,background-color] duration-200 max-md:rounded-[22px] focus-within:border-accent/50 {isDragOver ? 'border-accent bg-accent-bg/20' : ''}"
			ondragenter={handleDragEnter}
			ondragover={handleDragOver}
			ondragleave={handleDragLeave}
			ondrop={handleDrop}
		>
			<div class="flex items-start">
				<textarea
					id="input"
					rows="1"
					placeholder="Message coding agent&hellip;"
					autocomplete="off"
					enterkeyhint={isCoarsePointer ? "enter" : "send"}
					class="flex-1 min-w-0 bg-transparent border-none text-text text-[16px] md:text-[14px] font-sans leading-[1.4] pt-2 pb-1 px-2.5 resize-none outline-none min-h-6 max-h-[120px] overflow-y-auto placeholder:text-text-muted"
					bind:value={inputText}
					bind:this={textareaEl}
					oninput={handleInput}
					onkeydown={handleKeydown}
					onkeyup={syncCursor}
					onclick={syncCursor}
					onpaste={handlePaste}
				></textarea>
			</div>

			{#if attachedResearch && attachedResearch.sourceIndices.length > 0}
				<div
					data-testid="attached-research-chip"
					class="flex flex-wrap items-center gap-1.5 px-2 pb-1.5"
				>
					<span class="inline-flex items-center gap-1.5 rounded-full border border-accent/35 bg-accent-bg px-2.5 py-1 text-xs font-medium text-text">
						<Icon name="shield-check" size={13} class="text-success shrink-0" />
						<span>
							{`Research (${attachedResearch.sourceIndices.length} ${attachedResearch.sourceIndices.length === 1 ? "source" : "sources"})`}
						</span>
						<button
							type="button"
							data-testid="remove-research-chip-btn"
							aria-label="Remove attached research"
							class="inline-flex h-6 w-6 items-center justify-center rounded-full text-text-muted hover:bg-bg-alt hover:text-text cursor-pointer touch-manipulation"
							onclick={() => onClearResearch?.()}
						>
							<Icon name="x" size={12} />
						</button>
					</span>
				</div>
			{/if}

			<ComposerAttachments
				attachments={pendingAttachments}
				{attachmentsLoading}
				{attachmentsSaving}
				{unconfirmedSend}
				{preparingSend}
				onRemove={(id) => { pendingAttachments = pendingAttachments.filter((att) => att.id !== id); }}
			/>

			<ComposerToolbar
				{attachMenuOpen}
				hasAttachments={pendingAttachments.length > 0}
				{researchOpen}
				hasAttachedResearch={Boolean(attachedResearch && attachedResearch.sourceIndices.length > 0)}
				{preparingSend}
				{attachmentsLoading}
				{canSend}
				onToggleAttachMenu={() => { if (!attachmentsLoading) attachMenuOpen = !attachMenuOpen; }}
				onCloseAttachMenu={() => { attachMenuOpen = false; }}
				onAttachCamera={() => { attachMenuOpen = false; openFilePicker({ accept: "image/*", capture: "environment" }, processSelectedFiles); }}
				onAttachPhotos={() => { attachMenuOpen = false; openFilePicker({ accept: "image/*", multiple: true }, processSelectedFiles); }}
				onAttachFiles={() => { attachMenuOpen = false; openFilePicker({ multiple: true }, processSelectedFiles); }}
				{onToggleResearch}
				onDictationActivity={(active) => { dictationActive = active; }}
				onDictationTranscript={handleDictationTranscript}
				onQueueClick={() => sendMessage("queue")}
				onSendClick={() => sendMessage("steer")}
				onStop={handleStop}
			/>
		</div>

		{#if discoveryState.currentModelId || discoveryState.currentProviderId || sandboxPosture || isReadOnly}
			<div
				data-testid="composer-privacy-footer"
				class="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 pt-1.5 text-[11px] text-text-muted"
			>
				<PrivacyStatusPill
					surface="code"
					compact={true}
					testId="composer-privacy-pill"
					locality={activeLocality}
					providerName={activeProviderName}
					modelLabel={activeProviderLabel}
					readOnly={isReadOnly}
					sandboxed={sandboxPosture ? sandboxPosture.sandboxed : null}
					networkIsolated={sandboxPosture?.networkIsolated}
					onclick={() => window.dispatchEvent(new CustomEvent("privacy:open"))}
				/>
				<span class="hidden sm:inline text-text-dimmer">
					{activeLocality === "local"
						? "Runs on your workstation"
						: "Pre-send secret protection active"}
				</span>
			</div>
		{/if}
	</div>
</div>

<SecretReviewModal
	open={secretReview !== null}
	providerLabel={secretReview?.providerLabel ?? ""}
	localityLabel={secretReview?.localityLabel ?? "Cloud"}
	matches={secretReview?.matches ?? []}
	{localModelHint}
	onRedactAndSend={() => resolveSecretReview("redact")}
	onSendAnyway={() => resolveSecretReview("send_anyway")}
	onCancel={() => resolveSecretReview("cancel")}
/>
