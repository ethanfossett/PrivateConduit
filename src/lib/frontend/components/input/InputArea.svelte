<!-- ─── Input Area ──────────────────────────────────────────────────────────── -->
<!-- Auto-expanding textarea with send/stop button, attach menu, agent/model pills. -->
<!-- Command menu triggered by "/" prefix. -->

<script lang="ts">
	import { onDestroy, onMount, untrack } from "svelte";
	import Icon from "../shared/Icon.svelte";
	import AgentSelector from "../model/AgentSelector.svelte";
	import AttachMenu from "./AttachMenu.svelte";
	// biome-ignore lint/style/useImportType: CommandMenu is used as a value for bind:this
	import CommandMenu from "./CommandMenu.svelte";
	import ContextBar from "./ContextBar.svelte";
	// biome-ignore lint/style/useImportType: FileMenu is used as a value for bind:this
	import FileMenu from "./FileMenu.svelte";
	import ModelSelector from "../model/ModelSelector.svelte";
	// biome-ignore lint/style/useImportType: SubagentBackBar is used as a value for bind:this
	import SubagentBackBar from "../chat/SubagentBackBar.svelte";
	import ChatDictation from "../chat/ChatDictation.svelte";
	import PastePreview from "../chat/PastePreview.svelte";
	import SecretReviewModal from "./SecretReviewModal.svelte";
	import { addUserMessage, inputSyncState, isProcessing } from "../../stores/chat.svelte.js";
	import {
		cancelInboxItem,
		getQueuedItems,
		setInboxDelivery,
	} from "../../stores/inbox.svelte.js";
	import {
		discoveryState,
		extractSlashQuery,
		formatModelName,
		getActiveModel,
		getCurrentProviderLocality,
		isCurrentSessionReadOnly,
		toggleReadOnlyMode,
	} from "../../stores/discovery.svelte.js";
	import {
		extractAtQuery,
		fileTreeState,
		filterFiles,
		isSensitiveAutocompletePath,
	} from "../../stores/file-tree.svelte.js";
	import {
		filterReferences,
		findReferenceByMention,
		referenceMentionAttachment,
		referenceState,
	} from "../../stores/reference.svelte.js";
	import type {
		CommandInfo,
		PendingAttachment,
		PromptFileAttachment,
		SkillInfo,
	} from "../../types.js";
	import {
		detectMimeType,
		fetchFileContent,
		fetchDirectoryListing,
		isImageMime,
		MAX_ATTACHMENT_BYTES,
		readFileAsDataUrl,
		resizeImageIfNeeded,
	} from "./input-utils.js";
	import { clearAcceptedAttachmentDraft, loadAttachmentDraft, peekAttachmentDraft, saveAttachmentDraft } from "../../utils/attachment-drafts.js";
	import { clearAcceptedDraft, draftKey, loadDraft, saveDraft } from "../../utils/drafts.js";
	import { slugState } from "../../stores/router.svelte.js";
	import { sessionState } from "../../stores/session.svelte.js";
	import { confirm, showToast, uiState } from "../../stores/ui.svelte.js";
	import { hasUnconfirmedSubmission } from "../../utils/submission-identity.js";
	import { submissionState, submitPrompt } from "../../stores/submissions.svelte.js";
	import { wsSend } from "../../stores/ws.svelte.js";
	import { formatFileSize } from "../../utils/format.js";
	import { buildAttachedMessage, parseAtReferences } from "../../utils/file-attach.js";
	import type { FileAttachment } from "../../utils/file-attach.js";
	import {
		formatLocalityLabel,
		isHostedLocality,
	} from "../../utils/provider-locality.js";
	import {
		decodeTextDataUrl,
		type SecretMatch,
		scanOutboundPayload,
	} from "../../utils/secret-scanner.js";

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

	type SecretReviewDecision = "redact" | "send_anyway" | "cancel";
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

	// ─── Per-session input drafts ─────────────────────────────────────────────
	// Each session keeps its own unsent input text. Switching sessions saves the
	// current draft and restores the target session's draft (or empty string).

	let attachmentsLoading = $state(false);
	let attachmentsSaving = $state(false);
	let attachmentGeneration = 0;
	let attachmentWrite = 0;
	let destroyed = false;
	let previousDraftKey: string | null = null;
	let warnedStorage = false;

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
		void saveAttachmentDraft(key, attachments).then((saved) => {
			if (!saved) warnAttachmentStorage();
		}).finally(() => {
			if (write === attachmentWrite) attachmentsSaving = false;
		});
	}

	onDestroy(() => {
		destroyed = true;
		attachmentGeneration++;
		if (secretReview) {
			secretReview.resolve("cancel");
			secretReview = null;
		}
		if (previousDraftKey && !attachmentsLoading) persistAttachments(previousDraftKey, pendingAttachments);
		if (inputSyncTimer) clearTimeout(inputSyncTimer);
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
					void loadAttachmentDraft(key).then((saved) => {
						if (!destroyed && generation === attachmentGeneration && key === previousDraftKey) pendingAttachments = saved;
					}).catch(() => warnAttachmentStorage()).finally(() => {
						if (!destroyed && generation === attachmentGeneration) attachmentsLoading = false;
					});
				}
				if (inputSyncTimer) {
					clearTimeout(inputSyncTimer);
					inputSyncTimer = null;
				}
				requestAnimationFrame(() => autoResize());
			}
		});
	});

	$effect(() => {
		const text = inputText;
		const id = sessionState.currentId;
		const project = slugState.current ?? "standalone";
		untrack(() => {
			if (id) persistDraft(draftKey(project, id), text);
		});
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

	// ─── Input sync (cross-tab) ───────────────────────────────────────────────

	/** Track which sync we last applied to avoid re-applying our own. */
	let lastSyncApplied = 0;

	/** Receive input sync from another tab viewing the same session. */
	$effect(() => {
		if (inputSyncState.lastUpdated > lastSyncApplied) {
			lastSyncApplied = inputSyncState.lastUpdated;
			// Never replace an unsent local draft with a reconnect snapshot or
			// another device's edits. The local author decides what to send.
			if (!inputText || inputText === inputSyncState.text) {
				inputText = inputSyncState.text;
			}
		}
	});

	/** Timer for debounced outgoing input sync. */
	let inputSyncTimer: ReturnType<typeof setTimeout> | null = null;

	// ─── Command menu state ────────────────────────────────────────────────────

	const slashQuery = $derived(extractSlashQuery(inputText, cursorPos));
	const commandMenuVisible = $derived(slashQuery !== null);
	const commandQuery = $derived(slashQuery?.query ?? "");

	// ─── File menu state ──────────────────────────────────────────────────────

	const atQuery = $derived(extractAtQuery(inputText, cursorPos));
	const fileMenuVisible = $derived(
		!commandMenuVisible && atQuery !== null,
	);
	const fileQuery = $derived(atQuery?.query ?? "");
	const filteredFiles = $derived(
		fileMenuVisible ? filterFiles(fileTreeState.entries, fileQuery) : [],
	);
	const filteredReferences = $derived(
		fileMenuVisible
			? filterReferences(referenceState.references, fileQuery).map((ref) => ({
					value: ref.name,
					label: ref.name,
					...(ref.description != null && { description: ref.description }),
				}))
			: [],
	);

	// ─── Derived ───────────────────────────────────────────────────────────────

	const canSend = $derived(
		!preparingSend &&
			!attachmentsLoading &&
			!dictationActive &&
			(inputText.trim().length > 0 || pendingAttachments.length > 0),
	);
	const showContextMini = $derived(uiState.contextPercent > 0);
	const hasSystemPrompt = $derived(discoveryState.systemPrompt.trim().length > 0);
	const queuedItems = $derived(getQueuedItems());
	const isReadOnly = $derived(isCurrentSessionReadOnly());
	const activeLocality = $derived(getCurrentProviderLocality());
	const isHostedModel = $derived(isHostedLocality(activeLocality));
	const activeProviderLabel = $derived.by(() => {
		const provider = discoveryState.providers.find(
			(p) => p.id === discoveryState.currentProviderId,
		);
		const model = getActiveModel();
		if (provider?.name && model) return `${provider.name} (${formatModelName(model)})`;
		if (provider?.name) return provider.name;
		if (discoveryState.currentProviderId) return discoveryState.currentProviderId;
		if (discoveryState.currentModelId) return discoveryState.currentModelId;
		return "Selected provider";
	});
	const sandboxPosture = $derived(discoveryState.sandboxPosture);

	// ─── Auto-resize textarea ──────────────────────────────────────────────────

	function autoResize() {
		if (!textareaEl) return;
		textareaEl.style.height = "auto";
		textareaEl.style.height = `${Math.min(textareaEl.scrollHeight, 120)}px`;
	}

	// ─── Handlers ──────────────────────────────────────────────────────────────

	function handleInput() {
		if (textareaEl) {
			cursorPos = textareaEl.selectionStart ?? 0;
		}
		autoResize();

		// Debounced outgoing input sync to other tabs
		if (inputSyncTimer) clearTimeout(inputSyncTimer);
		inputSyncTimer = setTimeout(() => {
			inputSyncTimer = null;
			wsSend({
				type: "input_sync",
				text: inputText,
				sessionId: sessionState.currentId ?? undefined,
			});
		}, 300);
	}

	function handleKeyup() {
		if (textareaEl) {
			cursorPos = textareaEl.selectionStart ?? 0;
		}
	}

	function handleClick() {
		if (textareaEl) {
			cursorPos = textareaEl.selectionStart ?? 0;
		}
	}

	function handleKeydown(e: KeyboardEvent) {
		// Forward keyboard events to CommandMenu when visible
		if (commandMenuVisible && commandMenuRef) {
			const handled = commandMenuRef.handleKeydown(e);
			if (handled) return;
		}
		// Forward keyboard events to FileMenu when visible
		if (fileMenuVisible && fileMenuRef) {
			const handled = fileMenuRef.handleKeydown(e);
			if (handled) return;
		}
		if (commandMenuVisible && e.key === "Escape") {
			e.preventDefault();
			handleCommandClose();
			return;
		}
		if (e.key === "Enter" && !e.isComposing) {
			if (e.metaKey || e.ctrlKey) {
				e.preventDefault();
				sendMessage("steer");
				return;
			}
			if (!e.shiftKey && !isCoarsePointer) {
				e.preventDefault();
				sendMessage("steer");
			}
		}
	}

	async function sendMessage(delivery?: "steer" | "queue") {
		if (preparingSend || attachmentsLoading || dictationActive) return;
		const originalText = inputText;
		const text = inputText.trim();
		const originalAttachments = [...pendingAttachments];
		const targetSession = sessionState.currentId;
		const targetProject = slugState.current;
		if ((!text && originalAttachments.length === 0) || !targetSession) return;

		// A leading slash command runs via the v2 command endpoint instead of
		// being sent as an ordinary chat message.
		const command = parseSlashCommand(text);
		if (command) {
			runSlashCommand(command.name, command.args, delivery);
			return;
		}

		preparingSend = true;
		try {
			// Parse @references. Server-side references are attached as file URIs
			// (v2 PromptInput.FileAttachment); project files are fetched and
			// inlined as XML exactly as before.
			const refs = parseAtReferences(text, [...fileTreeState.entries, ...referenceState.references.map((reference) => reference.name)]);
			let messageText = text;
			const attachments: PromptFileAttachment[] = [];

			if (refs.length > 0) {
				const fileAttachments: FileAttachment[] = [];
				let cursor = 0;

				for (const ref of refs) {
					const reference = findReferenceByMention(referenceState.references, ref);
					if (reference) {
						// Attach the reference itself; record where the @name token
						// sits so OpenCode can render the mention.
						const { attachment, nextIndex } = referenceMentionAttachment(
							reference,
							messageText,
							cursor,
						);
						attachments.push(attachment);
						cursor = nextIndex;
						continue;
					}
					if (!ref.endsWith("/") && isSensitiveAutocompletePath(ref)) {
						const allowed = await confirm(
							`Include sensitive file @${ref} in this prompt?`,
							"Include file",
						);
						if (!allowed) return;
					}
					try {
						if (ref.endsWith("/")) {
							// Directory: fetch listing
							const content = await fetchDirectoryListing(ref);
							fileAttachments.push({ path: ref, type: "directory", content });
						} else {
							// File: fetch content
							const result = await fetchFileContent(ref);
							if (result.binary) {
								fileAttachments.push({ path: ref, type: "binary" });
							} else {
								fileAttachments.push({
									path: ref,
									type: "file",
									content: result.content,
								});
							}
						}
					} catch {
						showToast(`Could not attach ${ref}. Your draft is retained.`, { variant: "warn" });
						return;
					}
				}

				if (fileAttachments.length > 0) {
					messageText = buildAttachedMessage(text, fileAttachments);
				}
			}

			// Pending images ride along in the legacy `images` field; arbitrary
			// files are sent as data: URI file attachments.
			const imageAttachments = originalAttachments.filter(
				(att) => att.kind === "image",
			);
			const nonImageAttachments = originalAttachments.filter(
				(att) => att.kind !== "image",
			);

			// Pre-send secret scan on hosted & proxy-hosted models (zero friction on local models)
			let displayAttachments = originalAttachments;
			const resolvedAttachmentUris = new Map<string, string>();
			if (isHostedModel) {
				const decodedById = new Map<
					string,
					{ text: string; encode: (redacted: string) => string }
				>();
				const textAttachments: Array<{ id: string; name: string; content: string }> = [];
				for (const att of nonImageAttachments) {
					const decoded = decodeTextDataUrl(att.dataUrl, att.mime, att.name);
					if (decoded) {
						decodedById.set(att.id, decoded);
						textAttachments.push({
							id: att.id,
							name: att.name,
							content: decoded.text,
						});
					}
				}
				const scan = scanOutboundPayload({
					promptText: messageText,
					textAttachments,
				});
				if (scan.hasSecrets) {
					const decision = await requestSecretReview(
						scan.matches,
						activeProviderLabel,
						formatLocalityLabel(activeLocality),
					);
					if (decision === "cancel") return;
					if (decision === "redact") {
						const redacted = scan.redactAll();
						messageText = redacted.promptText;
						for (const [attId, redactedText] of redacted.redactedAttachments) {
							const codec = decodedById.get(attId);
							if (codec) {
								resolvedAttachmentUris.set(attId, codec.encode(redactedText));
							}
						}
						if (resolvedAttachmentUris.size > 0) {
							displayAttachments = originalAttachments.map((att) => {
								const nextUri = resolvedAttachmentUris.get(att.id);
								return nextUri ? { ...att, dataUrl: nextUri } : att;
							});
						}
					}
				}
			}

			for (const attachment of nonImageAttachments) {
				attachments.push({
					uri: resolvedAttachmentUris.get(attachment.id) ?? attachment.dataUrl,
					name: attachment.name,
				});
			}

			// Collect image data URLs from pending images (legacy field).
			const imageUrls = imageAttachments.map((att) => att.dataUrl);
			const images = imageUrls.length > 0 ? imageUrls : undefined;

			// The user explicitly chooses delivery while a turn is running:
			//   "steer" → send now (interrupt/wake the running turn)
			//   "queue" → wait for the current turn to finish
			// Only an explicit queue records `sentDuringEpoch` (drives the "Queued"
			// shimmer); the server inbox is the authoritative queue.
			// File loading can yield while the user navigates or edits the composer.
			// Keep the original draft instead of submitting it to a different chat.
			if (targetSession !== sessionState.currentId || targetProject !== slugState.current || inputText !== originalText || originalAttachments.length !== pendingAttachments.length || originalAttachments.some((att, i) => att.id !== pendingAttachments[i]?.id)) {
				showToast("The chat or draft changed while preparing attachments. Review it and send again.", { variant: "warn" });
				return;
			}
			if (inputSyncTimer) {
				clearTimeout(inputSyncTimer);
				inputSyncTimer = null;
			}
			const submission = await submitPrompt({
				type: "message",
				sessionId: targetSession,
				text: messageText,
				...(images && { images }),
				...(attachments.length > 0 && { files: attachments }),
				...(delivery && { delivery }),
			}, targetProject ?? "standalone", () => targetSession === sessionState.currentId && targetProject === slugState.current && inputText === originalText && originalAttachments.length === pendingAttachments.length && originalAttachments.every((attachment, i) => attachment.id === pendingAttachments[i]?.id) && !destroyed);
			if (!submission) return;
			if (!submission.recovered) addUserMessage(messageText, images, delivery === "queue", displayAttachments.length ? displayAttachments : undefined, submission.requestId);
			if (!await submission.accepted) return;
			if (targetSession !== sessionState.currentId || targetProject !== slugState.current) {
				const acceptedKey = draftKey(targetProject ?? "standalone", targetSession);
				if (clearAcceptedDraft(acceptedKey, originalText) && targetProject === slugState.current) {
					wsSend({ type: "input_sync", text: "", sessionId: targetSession });
				}
				void clearAcceptedAttachmentDraft(acceptedKey, originalAttachments).catch(() => warnAttachmentStorage());
			}
			// Acceptance may arrive after a navigation or a new local edit. Never
			// clear another chat or edits made while awaiting the receipt.
			if (targetSession !== sessionState.currentId || targetProject !== slugState.current || inputText !== originalText || originalAttachments.length !== pendingAttachments.length || originalAttachments.some((att, i) => att.id !== pendingAttachments[i]?.id)) return;

			// Clear pending attachments
			pendingAttachments = [];

			inputText = "";
			cursorPos = 0;
			if (sessionState.currentId) {
				persistDraft(draftKey(slugState.current ?? "standalone", sessionState.currentId), "");
				persistAttachments(draftKey(slugState.current ?? "standalone", sessionState.currentId), []);
			}
			// Cancel any pending debounced input_sync (it would re-sync the old
			// draft text to the server after we just cleared it) and send an
			// immediate empty sync so the server-side draft store is cleared too.
			if (inputSyncTimer) {
				clearTimeout(inputSyncTimer);
				inputSyncTimer = null;
			}
			wsSend({ type: "input_sync", text: "", sessionId: sessionState.currentId ?? undefined });
			if (submission.recovered) wsSend({ type: "view_session", sessionId: targetSession });
			if (textareaEl) {
				textareaEl.style.height = "auto";
			}
		} finally {
			preparingSend = false;
		}

	}

	function handleStop() {
		const sessionId = sessionState.currentId;
		if (sessionId) wsSend({ type: "cancel", sessionId });
	}

	function handleSendClick() {
		// Default delivery matches OpenCode's own default ("steer").
		sendMessage("steer");
	}

	function handleQueueClick() {
		sendMessage("queue");
	}

	// ─── Tools popover actions (system prompt & skills) ───────────────────────

	function handleSystemPromptOpen() {
		attachMenuOpen = false;
		window.dispatchEvent(new CustomEvent("systemprompt:open"));
	}

	function handleSkillSelect(skill: SkillInfo) {
		attachMenuOpen = false;
		wsSend({
			type: "activate_skill",
			skillId: skill.id,
			sessionId: sessionState.currentId ?? undefined,
		});
	}

	// ─── Voice dictation (shared ChatDictation lifecycle) ─────────────────────

	function scheduleInputSync() {
		if (inputSyncTimer) clearTimeout(inputSyncTimer);
		inputSyncTimer = setTimeout(() => {
			inputSyncTimer = null;
			wsSend({
				type: "input_sync",
				text: inputText,
				sessionId: sessionState.currentId ?? undefined,
			});
		}, 300);
	}

	function handleDictationTranscript(
		capturedSessionId: string,
		transcript: string,
	): boolean {
		if ((sessionState.currentId ?? "none") !== capturedSessionId) return false;
		const separator = inputText.length > 0 && !/\s$/.test(inputText) ? " " : "";
		inputText = `${inputText}${separator}${transcript}`;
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

	// ─── Clipboard paste & drag-and-drop attachments ──────────────────────────

	function handlePaste(e: ClipboardEvent) {
		const clipboard = e.clipboardData;
		if (!clipboard) return;
		const extracted: File[] = [];
		if (clipboard.items && clipboard.items.length > 0) {
			for (const item of Array.from(clipboard.items)) {
				if (item.kind === "file" || item.type.startsWith("image/")) {
					const file = item.getAsFile();
					if (file) extracted.push(file);
				}
			}
		}
		if (
			extracted.length === 0 &&
			clipboard.files &&
			clipboard.files.length > 0
		) {
			extracted.push(...Array.from(clipboard.files));
		}
		if (extracted.length === 0) return;

		const plainText =
			typeof clipboard.getData === "function"
				? clipboard.getData("text/plain")
				: "";
		if (!plainText) {
			e.preventDefault();
		}
		void processSelectedFiles(extracted);
	}

	function hasDraggedFiles(e: DragEvent): boolean {
		const types = e.dataTransfer?.types;
		if (!types) return false;
		return Array.from(types).includes("Files");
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
		if (e.dataTransfer) {
			e.dataTransfer.dropEffect = "copy";
		}
		isDragOver = true;
	}

	function handleDragLeave(e: DragEvent) {
		if (!hasDraggedFiles(e) && !isDragOver) return;
		dragDepth = Math.max(0, dragDepth - 1);
		if (dragDepth === 0) {
			isDragOver = false;
		}
	}

	function handleDrop(e: DragEvent) {
		dragDepth = 0;
		isDragOver = false;
		const files = e.dataTransfer?.files;
		if (!files || files.length === 0) return;
		e.preventDefault();
		void processSelectedFiles(files);
	}

	function toggleAttachMenu() {
		if (attachmentsLoading) return;
		attachMenuOpen = !attachMenuOpen;
	}

	function handleAttachCamera() {
		attachMenuOpen = false;
		const fileInput = document.createElement("input");
		fileInput.type = "file";
		fileInput.accept = "image/*";
		fileInput.capture = "environment";
		fileInput.onchange = () => processSelectedFiles(fileInput.files);
		fileInput.click();
	}

	function handleAttachPhotos() {
		attachMenuOpen = false;
		const fileInput = document.createElement("input");
		fileInput.type = "file";
		fileInput.accept = "image/*";
		fileInput.multiple = true;
		fileInput.onchange = () => processSelectedFiles(fileInput.files);
		fileInput.click();
	}

	function handleAttachFiles() {
		attachMenuOpen = false;
		const fileInput = document.createElement("input");
		fileInput.type = "file";
		fileInput.multiple = true;
		fileInput.onchange = () => processSelectedFiles(fileInput.files);
		fileInput.click();
	}

	// ─── Attachment helpers ────────────────────────────────────────────────────

	/**
	 * Read selected files from a file input. Images are auto-resized if they
	 * exceed the API limit; arbitrary files are capped at the same 20 MiB limit
	 * OpenCode enforces, with a clear toast when a file is too large.
	 */
	async function processSelectedFiles(files: FileList | File[] | null) {
		const fileList = files ? Array.from(files) : [];
		if (fileList.length === 0 || attachmentsLoading) return;
		const targetKey = previousDraftKey;
		const generation = attachmentGeneration;
		const stillCurrent = () => !destroyed && targetKey === previousDraftKey && generation === attachmentGeneration;
		for (const file of fileList) {
			const mime = detectMimeType(file);
			try {
				if (isImageMime(mime)) {
					const dataUrl = await readFileAsDataUrl(file);
					const { dataUrl: finalUrl, resized } =
						await resizeImageIfNeeded(dataUrl);
					if (!stillCurrent()) {
						showToast("The chat changed while reading the file. Select it again in the intended chat.", { variant: "warn" });
						return;
					}
					pendingAttachments = [...pendingAttachments, {
						id: crypto.randomUUID(),
						dataUrl: finalUrl,
						name: file.name || "image",
						size: file.size,
						mime,
						kind: "image",
					}];
					if (resized) {
						showToast(`"${file.name}" was resized to fit the 5 MB encoded size limit`, { variant: "warn" });
					}
				} else {
					if (file.size > MAX_ATTACHMENT_BYTES) {
						showToast(
							`"${file.name}" is too large (${formatFileSize(file.size)}). Attachments are limited to 20 MB.`,
							{ variant: "error" },
						);
						continue;
					}
					const dataUrl = await readFileAsDataUrl(file);
					if (!stillCurrent()) {
						showToast("The chat changed while reading the file. Select it again in the intended chat.", { variant: "warn" });
						return;
					}
					pendingAttachments = [...pendingAttachments, {
						id: crypto.randomUUID(),
						dataUrl,
						name: file.name || "file",
						size: file.size,
						mime,
						kind: "file",
					}];
				}
			} catch (err) {
				const msg = err instanceof Error ? err.message : "Attachment failed";
				showToast(msg, { variant: "error" });
			}
		}
	}

	function removePendingAttachment(id: string) {
		pendingAttachments = pendingAttachments.filter((att) => att.id !== id);
	}

	// ─── Command menu handlers ─────────────────────────────────────────────────

	/**
	 * Detect a leading slash command in the input. Returns the command name and
	 * its argument text, or null when the text is not a known command. The name
	 * is matched against the project's discovered command list.
	 */
	function parseSlashCommand(
		text: string,
	): { name: string; args: string } | null {
		const match = text.match(/^\/(\S+)\s*([\s\S]*)$/);
		if (!match) return null;
		const name = match[1] ?? "";
		if (!name) return null;
		const known = discoveryState.commands.some((c) => c.name === name);
		if (!known) return null;
		return { name, args: (match[2] ?? "").trim() };
	}

	/**
	 * Run a slash command through the relay (v2 POST /session/{id}/command).
	 * Adds the command to the timeline locally, clears the draft, and lets the
	 * server broadcast it to other tabs.
	 */
	async function runSlashCommand(
		name: string,
		args: string,
		delivery?: "steer" | "queue",
	) {
		if (!name || !sessionState.currentId || preparingSend || attachmentsLoading || dictationActive) return;
		if (pendingAttachments.length > 0) {
			showToast("Slash commands do not accept attachments. Remove them before running the command.", { variant: "warn" });
			return;
		}
		const targetSession = sessionState.currentId;
		const targetProject = slugState.current;
		const originalText = inputText;
		let outboundArgs = args;
		preparingSend = true;
		try {
			if (isHostedModel && outboundArgs.trim().length > 0) {
				const scan = scanOutboundPayload({ promptText: outboundArgs });
				if (scan.hasSecrets) {
					const decision = await requestSecretReview(
						scan.matches,
						activeProviderLabel,
						formatLocalityLabel(activeLocality),
					);
					if (decision === "cancel") return;
					if (decision === "redact") {
						outboundArgs = scan.redactAll().promptText;
					}
				}
			}
			const display = `/${name}${outboundArgs ? ` ${outboundArgs}` : ""}`;
			if (inputSyncTimer) {
				clearTimeout(inputSyncTimer);
				inputSyncTimer = null;
			}
			const submission = await submitPrompt({
				type: "run_command",
				name,
				text: outboundArgs,
				sessionId: sessionState.currentId ?? undefined,
				...(delivery && { delivery }),
			}, targetProject ?? "standalone", () => targetSession === sessionState.currentId && targetProject === slugState.current && inputText === originalText && !destroyed);
			if (!submission) return;
			if (!submission.recovered) addUserMessage(display, undefined, delivery === "queue", undefined, submission.requestId);
			if (!await submission.accepted) return;
			if (targetSession !== sessionState.currentId || targetProject !== slugState.current) {
				const acceptedKey = draftKey(targetProject ?? "standalone", targetSession);
				if (clearAcceptedDraft(acceptedKey, originalText) && targetProject === slugState.current) {
					wsSend({ type: "input_sync", text: "", sessionId: targetSession });
				}
			}
			if (targetSession !== sessionState.currentId || targetProject !== slugState.current || inputText !== originalText) return;

			inputText = "";
			cursorPos = 0;
			if (sessionState.currentId) {
				persistDraft(draftKey(slugState.current ?? "standalone", sessionState.currentId), "");
				persistAttachments(draftKey(slugState.current ?? "standalone", sessionState.currentId), []);
			}
			if (inputSyncTimer) {
				clearTimeout(inputSyncTimer);
				inputSyncTimer = null;
			}
			wsSend({
				type: "input_sync",
				text: "",
				sessionId: sessionState.currentId ?? undefined,
			});
			if (submission.recovered) wsSend({ type: "view_session", sessionId: targetSession });
			if (textareaEl) {
				textareaEl.style.height = "auto";
			}
		} finally {
			preparingSend = false;
		}

	}

	function handleCommandSelect(
		command: string,
		meta?: { command: CommandInfo; trigger: "enter" | "tab" | "click" },
	) {
		const name = command.trim().replace(/^\//, "").split(/\s+/)[0] ?? "";
		if (!name) return;
		const cmdInfo =
			meta?.command ?? discoveryState.commands.find((c) => c.name === name);
		const hasArgsSpec = Boolean(cmdInfo?.args?.trim());
		const args = slashQuery ? inputText.slice(slashQuery.end).trim() : "";

		if (!args && (hasArgsSpec || meta?.trigger === "tab")) {
			const start = slashQuery?.start ?? 0;
			const end = slashQuery?.end ?? inputText.length;
			const before = inputText.slice(0, start);
			const after = inputText.slice(end);
			const insertion = `/${name} `;
			inputText = before + insertion + after;
			const newCursorPos = start + insertion.length;
			cursorPos = newCursorPos;
			autoResize();
			scheduleInputSync();
			const expectedText = inputText;
			requestAnimationFrame(() => {
				if (textareaEl && inputText === expectedText) {
					textareaEl.focus();
					textareaEl.selectionStart = newCursorPos;
					textareaEl.selectionEnd = newCursorPos;
					cursorPos = newCursorPos;
				}
			});
			return;
		}

		runSlashCommand(name, args);
	}

	function handleCommandClose() {
		if (slashQuery) {
			const before = inputText.slice(0, slashQuery.start);
			const after = inputText.slice(slashQuery.end);
			inputText = before + after;
		} else {
			inputText = "";
		}
	}

	// ─── File menu handlers ───────────────────────────────────────────────────

	function handleFileSelect(path: string) {
		if (!atQuery || !textareaEl) return;

		// Replace @query with @path (with trailing space)
		const before = inputText.slice(0, atQuery.start);
		const after = inputText.slice(atQuery.end);
		const insertion = `@${path} `;
		inputText = before + insertion + after;

		// Move cursor to after the inserted path
		const newCursorPos = atQuery.start + insertion.length;
		requestAnimationFrame(() => {
			if (textareaEl) {
				textareaEl.focus();
				textareaEl.selectionStart = newCursorPos;
				textareaEl.selectionEnd = newCursorPos;
				cursorPos = newCursorPos;
			}
		});
	}

	function handleFileMenuClose() {
		// Remove the @ trigger character
		if (atQuery) {
			const before = inputText.slice(0, atQuery.start);
			const after = inputText.slice(atQuery.end);
			inputText = before + after;
		}
	}

	// Close attach menu on outside click
	function handleDocumentClick(e: MouseEvent) {
		const target = e.target as HTMLElement;
		if (attachMenuOpen && !target.closest("#attach-wrap")) {
			attachMenuOpen = false;
		}
	}

	// ─── Lifecycle ─────────────────────────────────────────────────────────────

	$effect(() => {
		document.addEventListener("click", handleDocumentClick);
		return () => document.removeEventListener("click", handleDocumentClick);
	});

	// Navigate to parent session or close attach menu on ESC — works regardless of focus
	$effect(() => {
		function handleGlobalEsc(e: KeyboardEvent) {
			if (e.key === "Escape" && attachMenuOpen) {
				e.preventDefault();
				attachMenuOpen = false;
				return;
			}
			if (
				e.key === "Escape" &&
				!inputText.trim() &&
				!commandMenuVisible &&
				!fileMenuVisible &&
				subagentBackBarRef
			) {
				const handled = subagentBackBarRef.triggerNavigateBack();
				if (handled) {
					e.preventDefault();
				}
			}
		}
		document.addEventListener("keydown", handleGlobalEsc);
		return () => document.removeEventListener("keydown", handleGlobalEsc);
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
		<!-- Subagent context bar (above input area) -->
		<SubagentBackBar bind:this={subagentBackBarRef} />

		<!-- Context usage bar (above input) -->
		{#if showContextMini}
			<ContextBar percent={uiState.contextPercent} />
		{/if}

		<!-- Queued messages (server inbox): cancel or send now -->
		{#if queuedItems.length > 0}
			<div
				id="queued-items"
				class="flex flex-wrap items-center gap-1.5 px-2 pb-1.5"
			>
				{#each queuedItems as item (item.id)}
					<div
						class="flex items-center gap-1.5 max-w-full bg-bg-alt border border-border rounded-full pl-2.5 pr-1 py-0.5"
						title={item.text}
					>
						<span class="text-text-muted text-xs font-mono shrink-0">Queued</span>
						<span class="text-text-secondary text-xs truncate max-w-[180px] max-md:max-w-[120px]">{item.text}</span>
						<button
							type="button"
							class="shrink-0 border-none bg-transparent text-text-muted cursor-pointer p-0.5 leading-none hover:text-text touch-manipulation"
							title="Send now"
							aria-label="Send now"
							onclick={() => setInboxDelivery(wsSend, item.id, "steer")}
						>
							<Icon name="zap" size={13} />
						</button>
						<button
							type="button"
							class="shrink-0 border-none bg-transparent text-text-muted cursor-pointer p-0.5 leading-none hover:text-text touch-manipulation"
							title="Cancel queued message"
							aria-label="Cancel queued message"
							onclick={() => cancelInboxItem(wsSend, item.id)}
						>
							<Icon name="x" size={13} />
						</button>
					</div>
				{/each}
			</div>
		{/if}

		<!-- Processing indicator: animated bounce bar aligned with context mini bar -->
		{#if isProcessing()}
			<div class="flex items-center gap-2 pb-1.5 px-2">
				<div class="min-w-6"></div>
				<div
					class="flex-1 h-[3px] rounded-full overflow-hidden bg-bg-alt"
					style="--bounce-width: 0.3;"
				>
					<div
						class="h-full rounded-full bg-accent animate-bounce-bar"
						style="width: calc(var(--bounce-width) * 100%);"
					></div>
				</div>
			</div>
		{/if}

		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div
			id="input-row"
			class="flex flex-col border rounded-3xl py-1.5 px-1.5 transition-[border-color,box-shadow,background-color] duration-200 max-md:rounded-[20px] focus-within:border-text-dimmer focus-within:shadow-[0_0_0_1px_var(--color-border)] {isDragOver ? 'border-accent bg-accent-bg/20' : 'border-border bg-input-bg'}"
			ondragenter={handleDragEnter}
			ondragover={handleDragOver}
			ondragleave={handleDragLeave}
			ondrop={handleDrop}
		>

			<!-- Textarea row -->
			<div class="flex items-start">
				<textarea
					id="input"
					rows="1"
					placeholder="Message OpenCode&hellip;"
					autocomplete="off"
					enterkeyhint={isCoarsePointer ? "enter" : "send"}
					class="flex-1 min-w-0 bg-transparent border-none text-text text-[16px] md:text-[14px] font-sans leading-[1.4] pt-2 pb-1 px-2.5 resize-none outline-none min-h-6 max-h-[120px] overflow-y-auto placeholder:text-text-muted"
					bind:value={inputText}
					bind:this={textareaEl}
					oninput={handleInput}
					onkeydown={handleKeydown}
					onkeyup={handleKeyup}
					onclick={handleClick}
					onpaste={handlePaste}
				></textarea>
			</div>

						<!-- Pending attachment previews -->
			{#if pendingAttachments.length > 0}
				<PastePreview attachments={pendingAttachments} onRemove={removePendingAttachment} />
				<details class="mx-4 mb-2 text-xs text-text-muted">
					<summary class="min-h-[32px] cursor-pointer">Review files sent with this prompt</summary>
					<ul class="list-disc ps-4">{#each pendingAttachments as attachment}<li class="break-all">{attachment.name}</li>{/each}</ul>
					<p class="mt-1">These attachments go to the model selected below when you send.</p>
				</details>
			{/if}
			{#if attachmentsLoading || attachmentsSaving}
				<p class="text-xs text-text-muted px-4 py-1" role="status">{attachmentsLoading ? "Restoring attachments…" : "Saving attachment draft…"}</p>
			{/if}

			{#if unconfirmedSend && !preparingSend}
				<p class="text-xs text-text-muted px-4 py-1" role="status">A previous send is unconfirmed. Check chat history before retrying. Nothing resends automatically.</p>
			{/if}

			<!-- Bottom row: attach + agent + model + dictation + send -->
			<div id="input-bottom" class="flex items-center justify-between gap-1 max-md:flex-wrap max-md:gap-y-1.5">
				<div
					id="input-bottom-left"
					class="flex items-center gap-1 min-w-0 flex-wrap"
				>
					<!-- Consolidated + tools & attachments button + menu -->
					<AttachMenu
						open={attachMenuOpen}
						active={pendingAttachments.length > 0 || hasSystemPrompt}
						{hasSystemPrompt}
						skills={discoveryState.skills}
						onToggle={toggleAttachMenu}
						onCamera={handleAttachCamera}
						onPhotos={handleAttachPhotos}
						onFiles={handleAttachFiles}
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
							onActivity={(active) => {
								dictationActive = active;
							}}
							onTranscript={(transcript) =>
								handleDictationTranscript(dictationSessionId, transcript)}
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
							onclick={handleQueueClick}
						>
							<Icon name="clock" size={15} />
							<span class="text-xs font-brand">Queue</span>
						</button>
					{/if}
					<!-- Send (steer) / Stop buttons -->
					<button
						id="send"
						type="button"
						class="send-btn shrink-0 w-8 h-8 max-md:min-h-[44px] max-md:min-w-[44px] rounded-[10px] border-none bg-brand-a text-white cursor-pointer flex items-center justify-center transition-[background,opacity] duration-150 touch-manipulation hover:not-disabled:opacity-90 disabled:opacity-25 disabled:cursor-default active:not-disabled:opacity-70"
						disabled={!canSend}
						title={isProcessing() ? "Send now — interrupts the running turn" : "Send message"}
						onclick={handleSendClick}
					>
						<Icon name="arrow-up" size={18} />
					</button>
					{#if isProcessing()}
						<button
							id="stop"
							type="button"
							class="shrink-0 w-8 h-8 max-md:min-h-[44px] max-md:min-w-[44px] rounded-[10px] bg-transparent border border-border text-text-muted cursor-pointer flex items-center justify-center transition-[background,color,opacity] duration-150 touch-manipulation hover:bg-bg-alt hover:text-text active:opacity-70"
							title="Stop generating"
							onclick={handleStop}
						>
							<Icon name="square" size={18} />
						</button>
					{/if}
				</div>
			</div>
		</div>

		{#if discoveryState.currentModelId || discoveryState.currentProviderId || sandboxPosture || isReadOnly}
			<div
				data-testid="composer-privacy-footer"
				class="flex flex-wrap items-center gap-x-2 gap-y-0.5 px-3 pt-1.5 text-[11px] text-text-muted"
			>
				{#if discoveryState.currentModelId || discoveryState.currentProviderId}
					<span>
						{activeLocality === "local"
							? "Local model · runs on OpenCode host"
							: `${formatLocalityLabel(activeLocality)} model · pre-send secret scan active`}
					</span>
				{/if}
				{#if sandboxPosture}
					<span>· {sandboxPosture.sandboxed ? "bwrap sandbox" : "Host runtime"}</span>
				{/if}
				{#if isReadOnly}
					<span class="text-warning">· Read-Only safety active</span>
				{/if}
			</div>
		{/if}
	</div>
</div>

<SecretReviewModal
	open={secretReview !== null}
	providerLabel={secretReview?.providerLabel ?? ""}
	localityLabel={secretReview?.localityLabel ?? "Hosted"}
	matches={secretReview?.matches ?? []}
	onRedactAndSend={() => resolveSecretReview("redact")}
	onSendAnyway={() => resolveSecretReview("send_anyway")}
	onCancel={() => resolveSecretReview("cancel")}
/>
