// ─── Composer Pure Helpers & Attachment / Secret / Submission Pipelines ──────
// Extracted from InputArea.svelte: slash/file query resolution, clipboard &
// file-picker helpers, @reference attachment loading, hosted secret scans,
// and prompt/slash-command submission orchestration.

import { addUserMessage } from "../../stores/chat.svelte.js";
import { formatModelName } from "../../stores/discovery.svelte.js";
import { isSensitiveAutocompletePath } from "../../stores/file-tree.svelte.js";
import {
	findReferenceByMention,
	referenceMentionAttachment,
} from "../../stores/reference.svelte.js";
import { slugState } from "../../stores/router.svelte.js";
import { sessionState } from "../../stores/session.svelte.js";
import { submitPrompt } from "../../stores/submissions.svelte.js";
import { wsSend } from "../../stores/ws.svelte.js";
import type {
	CommandInfo,
	ModelInfo,
	PendingAttachment,
	PromptFileAttachment,
	ProviderInfo,
	ReferenceInfo,
} from "../../types.js";
import { clearAcceptedAttachmentDraft } from "../../utils/attachment-drafts.js";
import { clearAcceptedDraft, draftKey } from "../../utils/drafts.js";
import {
	buildAttachedMessage,
	type FileAttachment,
	parseAtReferences,
} from "../../utils/file-attach.js";
import { formatFileSize } from "../../utils/format.js";
import {
	decodeTextDataUrl,
	type SecretMatch,
	scanOutboundPayload,
} from "../../utils/secret-scanner.js";
import {
	detectMimeType,
	fetchDirectoryListing,
	fetchFileContent,
	isImageMime,
	MAX_ATTACHMENT_BYTES,
	readFileAsDataUrl,
	resizeImageIfNeeded,
} from "./input-utils.js";

export type SecretReviewDecision = "redact" | "send_anyway" | "cancel";

export interface QuerySlice {
	start: number;
	end: number;
	query: string;
}

export interface AttachedResearchRef {
	searchId: string;
	sourceIndices: number[];
	query?: string;
}

export interface DraftSnapshot {
	sessionId: string | null;
	project: string | null;
	text: string;
	attachments: readonly PendingAttachment[];
	researchId?: string | null;
	researchSourceIndices?: readonly number[];
}

/** Check whether the current composer state still matches a pre-async snapshot. */
export function matchesDraftSnapshot(
	expected: DraftSnapshot,
	current: DraftSnapshot,
): boolean {
	const expectedIndices = expected.researchSourceIndices ?? [];
	const currentIndices = current.researchSourceIndices ?? [];
	return (
		expected.sessionId === current.sessionId &&
		expected.project === current.project &&
		expected.text === current.text &&
		expected.attachments.length === current.attachments.length &&
		expected.attachments.every(
			(att, i) => att.id === current.attachments[i]?.id,
		) &&
		(expected.researchId ?? null) === (current.researchId ?? null) &&
		expectedIndices.length === currentIndices.length &&
		expectedIndices.every((idx, i) => idx === currentIndices[i])
	);
}

/** Detect a leading slash command in the input against discovered commands. */
export function parseSlashCommand(
	text: string,
	commands: readonly CommandInfo[],
): { name: string; args: string } | null {
	const match = text.match(/^\/(\S+)\s*([\s\S]*)$/);
	if (!match) return null;
	const name = match[1] ?? "";
	if (!name) return null;
	if (!commands.some((c) => c.name === name)) return null;
	return { name, args: (match[2] ?? "").trim() };
}

/** Resolve selection of a slash command from CommandMenu (insert vs immediate run). */
export function resolveSlashCommandSelection(
	command: string,
	inputText: string,
	slashQuery: QuerySlice | null,
	commands: readonly CommandInfo[],
	meta?: { command: CommandInfo; trigger: "enter" | "tab" | "click" },
):
	| { action: "insert"; text: string; cursorPos: number }
	| { action: "run"; name: string; args: string }
	| null {
	const name = command.trim().replace(/^\//, "").split(/\s+/)[0] ?? "";
	if (!name) return null;
	const cmdInfo = meta?.command ?? commands.find((c) => c.name === name);
	const hasArgsSpec = Boolean(cmdInfo?.args?.trim());
	const args = slashQuery ? inputText.slice(slashQuery.end).trim() : "";

	if (!args && (hasArgsSpec || meta?.trigger === "tab")) {
		const start = slashQuery?.start ?? 0;
		const end = slashQuery?.end ?? inputText.length;
		const insertion = `/${name} `;
		return {
			action: "insert",
			text: inputText.slice(0, start) + insertion + inputText.slice(end),
			cursorPos: start + insertion.length,
		};
	}

	return { action: "run", name, args };
}

/** Replace an `@query` slice with `@path ` and compute the new cursor offset. */
export function resolveFileSelection(
	path: string,
	inputText: string,
	atQuery: QuerySlice,
): { text: string; cursorPos: number } {
	const insertion = `@${path} `;
	return {
		text:
			inputText.slice(0, atQuery.start) +
			insertion +
			inputText.slice(atQuery.end),
		cursorPos: atQuery.start + insertion.length,
	};
}

/** Remove an active slash or `@` query slice from inputText. */
export function removeQuerySlice(
	inputText: string,
	query: QuerySlice | null,
	fallbackEmpty = false,
): string {
	if (query) {
		return inputText.slice(0, query.start) + inputText.slice(query.end);
	}
	return fallbackEmpty ? "" : inputText;
}

/** Append a voice dictation transcript with whitespace separation if needed. */
export function appendDictationTranscript(
	inputText: string,
	transcript: string,
): string {
	const separator = inputText.length > 0 && !/\s$/.test(inputText) ? " " : "";
	return `${inputText}${separator}${transcript}`;
}

/** Build a human-readable label for the currently selected provider/model. */
export function formatActiveProviderLabel(
	providers: readonly ProviderInfo[],
	currentProviderId: string,
	currentModelId: string,
	activeModel: ModelInfo | undefined,
): string {
	const provider = providers.find((p) => p.id === currentProviderId);
	if (provider?.name && activeModel) {
		return `${provider.name} (${formatModelName(activeModel)})`;
	}
	if (provider?.name) return provider.name;
	if (currentProviderId) return currentProviderId;
	if (currentModelId) return currentModelId;
	return "Selected provider";
}

/** Extract pasted files and detect whether plain text is also on the clipboard. */
export function extractClipboardFiles(clipboard: DataTransfer): {
	files: File[];
	hasPlainText: boolean;
} {
	const files: File[] = [];
	if (clipboard.items && clipboard.items.length > 0) {
		for (const item of Array.from(clipboard.items)) {
			if (item.kind === "file" || item.type.startsWith("image/")) {
				const file = item.getAsFile();
				if (file) files.push(file);
			}
		}
	}
	if (files.length === 0 && clipboard.files && clipboard.files.length > 0) {
		files.push(...Array.from(clipboard.files));
	}
	const plainText =
		typeof clipboard.getData === "function"
			? clipboard.getData("text/plain")
			: "";
	return { files, hasPlainText: Boolean(plainText) };
}

export function hasDraggedFiles(e: DragEvent): boolean {
	const types = e.dataTransfer?.types;
	if (!types) return false;
	return Array.from(types).includes("Files");
}

/** Trigger a transient hidden `<input type="file">` dialog. */
export function openFilePicker(
	options: { accept?: string; capture?: string; multiple?: boolean },
	onFiles: (files: FileList | null) => void,
): void {
	const fileInput = document.createElement("input");
	fileInput.type = "file";
	if (options.accept !== undefined) fileInput.accept = options.accept;
	if (options.capture !== undefined) fileInput.capture = options.capture;
	if (options.multiple !== undefined) fileInput.multiple = options.multiple;
	fileInput.onchange = () => onFiles(fileInput.files);
	fileInput.click();
}

const LINE_RANGE_REF_RE = /^(.+?):L?(\d+)(?:-L?(\d+))?$/i;

function escapeRegExp(raw: string): string {
	return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasInlineFencedQuoteForRef(text: string, ref: string): boolean {
	const pattern = new RegExp(
		`(?:^|[\\s(])@${escapeRegExp(ref)}[^\\n]*\\n\\s*\`\`\``,
	);
	return pattern.test(text);
}

/** Resolve `@file`, `@file:L10-L40`, `@dir/`, and server-side `@reference` mentions in a prompt. */
export async function resolvePromptAtReferences(
	text: string,
	fileTreeEntries: readonly string[],
	references: ReferenceInfo[],
	confirmSensitive: (ref: string) => Promise<boolean>,
	onAttachError: (ref: string) => void,
): Promise<
	| { ok: true; messageText: string; attachments: PromptFileAttachment[] }
	| { ok: false }
> {
	const refs = parseAtReferences(text, [
		...fileTreeEntries,
		...references.map((r) => r.name),
	]);
	let messageText = text;
	const attachments: PromptFileAttachment[] = [];

	if (refs.length === 0) return { ok: true, messageText, attachments };

	const fileAttachments: FileAttachment[] = [];
	let cursor = 0;

	for (const ref of refs) {
		const reference = findReferenceByMention(references, ref);
		if (reference) {
			const { attachment, nextIndex } = referenceMentionAttachment(
				reference,
				messageText,
				cursor,
			);
			attachments.push(attachment);
			cursor = nextIndex;
			continue;
		}

		const rangeMatch = !ref.endsWith("/") ? LINE_RANGE_REF_RE.exec(ref) : null;
		const basePath = rangeMatch?.[1] ? rangeMatch[1] : ref;

		if (!basePath.endsWith("/") && isSensitiveAutocompletePath(basePath)) {
			const allowed = await confirmSensitive(basePath);
			if (!allowed) return { ok: false };
		}

		if (rangeMatch && hasInlineFencedQuoteForRef(text, ref)) {
			// Quoted code/diff lines are already embedded inline right below @path:L...
			continue;
		}

		try {
			if (basePath.endsWith("/")) {
				const content = await fetchDirectoryListing(basePath);
				fileAttachments.push({ path: basePath, type: "directory", content });
			} else {
				const result = await fetchFileContent(basePath);
				if (result.binary) {
					fileAttachments.push({ path: basePath, type: "binary" });
				} else if (rangeMatch) {
					const rawStart = Number.parseInt(rangeMatch[2] ?? "1", 10) || 1;
					const rawEnd =
						rangeMatch[3] !== undefined
							? Number.parseInt(rangeMatch[3], 10) || rawStart
							: rawStart;
					const lines = result.content.split("\n");
					const start = Math.max(1, Math.min(rawStart, rawEnd));
					const end = Math.min(lines.length, Math.max(rawStart, rawEnd));
					const sliced = lines.slice(start - 1, end).join("\n");
					fileAttachments.push({
						path: `${basePath}:L${start}${end > start ? `-L${end}` : ""}`,
						type: "file",
						content: sliced,
					});
				} else {
					fileAttachments.push({
						path: basePath,
						type: "file",
						content: result.content,
					});
				}
			}
		} catch {
			onAttachError(basePath);
			return { ok: false };
		}
	}

	if (fileAttachments.length > 0) {
		messageText = buildAttachedMessage(text, fileAttachments);
	}

	return { ok: true, messageText, attachments };
}

/**
 * Decode any text-scannable attachment data URL, including non-NUL UTF-8
 * `application/octet-stream` files (e.g. `id_rsa`, `.npmrc`, `credentials`)
 * and `image/svg+xml` vector files that must not bypass secret scanning.
 */
function decodeScannableAttachmentDataUrl(
	dataUrl: string,
	mime?: string,
	name?: string,
): { text: string; encode: (redacted: string) => string } | null {
	const standard = decodeTextDataUrl(dataUrl, mime, name);
	if (standard) return standard;

	if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:")) return null;
	const commaIdx = dataUrl.indexOf(",");
	if (commaIdx < 0) return null;

	const header = dataUrl.slice(5, commaIdx);
	const body = dataUrl.slice(commaIdx + 1);
	const isBase64 = /;base64$/i.test(header);
	const headerMime = (isBase64 ? header.slice(0, -7) : header)
		.split(";")[0]
		?.trim()
		.toLowerCase();
	const effectiveMime =
		(mime || headerMime || "").split(";")[0]?.trim().toLowerCase() ?? "";

	if (
		effectiveMime !== "application/octet-stream" &&
		effectiveMime !== "image/svg+xml"
	) {
		return null;
	}

	let text: string;
	try {
		if (isBase64) {
			const bin = atob(body.replace(/\s+/g, ""));
			const bytes = new Uint8Array(bin.length);
			for (let i = 0; i < bin.length; i++) {
				const code = bin.charCodeAt(i);
				if (code === 0) return null; // binary NUL byte
				bytes[i] = code;
			}
			text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		} else {
			text = decodeURIComponent(body);
			if (text.includes("\0")) return null;
		}
	} catch {
		return null;
	}

	const prefix = dataUrl.slice(0, commaIdx + 1);
	return {
		text,
		encode: (redacted: string) => {
			if (!isBase64) return `${prefix}${encodeURIComponent(redacted)}`;
			const bytes = new TextEncoder().encode(redacted);
			let bin = "";
			for (let i = 0; i < bytes.length; i++) {
				bin += String.fromCharCode(bytes[i] ?? 0);
			}
			return `${prefix}${btoa(bin)}`;
		},
	};
}

/** Run pre-send secret scanning on hosted/proxy-hosted models. */
export async function scanAndRedactHostedPrompt(options: {
	messageText: string;
	nonImageAttachments: readonly PendingAttachment[];
	originalAttachments: readonly PendingAttachment[];
	providerLabel: string;
	localityLabel: string;
	requestReview: (
		matches: SecretMatch[],
		providerLabel: string,
		localityLabel: string,
	) => Promise<SecretReviewDecision>;
}): Promise<
	| {
			ok: true;
			messageText: string;
			displayAttachments: PendingAttachment[];
			resolvedAttachmentUris: Map<string, string>;
			allowSecretsOnce: boolean;
	  }
	| { ok: false }
> {
	let messageText = options.messageText;
	let displayAttachments = [...options.originalAttachments];
	const resolvedAttachmentUris = new Map<string, string>();
	let allowSecretsOnce = false;
	const decodedById = new Map<
		string,
		{ text: string; encode: (redacted: string) => string }
	>();
	const textAttachments: Array<{ id: string; name: string; content: string }> =
		[];

	for (const att of options.nonImageAttachments) {
		const decoded = decodeScannableAttachmentDataUrl(
			att.dataUrl,
			att.mime,
			att.name,
		);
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
		const decision = await options.requestReview(
			scan.matches,
			options.providerLabel,
			options.localityLabel,
		);
		if (decision === "cancel") return { ok: false };
		if (decision === "send_anyway") {
			allowSecretsOnce = true;
		} else if (decision === "redact") {
			const redacted = scan.redactAll();
			messageText = redacted.promptText;
			for (const [attId, redactedText] of redacted.redactedAttachments) {
				const codec = decodedById.get(attId);
				if (codec)
					resolvedAttachmentUris.set(attId, codec.encode(redactedText));
			}
			if (resolvedAttachmentUris.size > 0) {
				displayAttachments = options.originalAttachments.map((att) => {
					const nextUri = resolvedAttachmentUris.get(att.id);
					return nextUri ? { ...att, dataUrl: nextUri } : att;
				});
			}
		}
	}

	return {
		ok: true,
		messageText,
		displayAttachments,
		resolvedAttachmentUris,
		allowSecretsOnce,
	};
}

/** Full prompt submission pipeline (attachments, secret scan, receipt, draft clear). */
export async function executePromptSubmission(options: {
	text: string;
	originalText: string;
	originalAttachments: PendingAttachment[];
	attachedResearch?: AttachedResearchRef | null;
	targetSession: string;
	targetProject: string | null;
	delivery: "steer" | "queue" | undefined;
	fileTreeEntries: readonly string[];
	references: ReferenceInfo[];
	isHostedModel: boolean;
	providerLabel: string;
	localityLabel: string;
	confirmSensitive: (ref: string) => Promise<boolean>;
	requestReview: (
		matches: SecretMatch[],
		providerLabel: string,
		localityLabel: string,
	) => Promise<SecretReviewDecision>;
	getCurrentSnapshot: () => DraftSnapshot;
	isDestroyed: () => boolean;
	clearInputSyncTimer: () => void;
	onWarn: (message: string) => void;
	onWarnAttachmentStorage: () => void;
	onAcceptedCurrent: (targetSession: string, recovered: boolean) => void;
}): Promise<void> {
	const research =
		options.attachedResearch?.searchId &&
		options.attachedResearch.sourceIndices.length > 0
			? options.attachedResearch
			: null;
	const snapshot: DraftSnapshot = {
		sessionId: options.targetSession,
		project: options.targetProject,
		text: options.originalText,
		attachments: options.originalAttachments,
		...(research && {
			researchId: research.searchId,
			researchSourceIndices: [...research.sourceIndices],
		}),
	};

	const resolved = await resolvePromptAtReferences(
		options.text,
		options.fileTreeEntries,
		options.references,
		options.confirmSensitive,
		(ref) => options.onWarn(`Could not attach ${ref}. Your draft is retained.`),
	);
	if (!resolved.ok) return;

	let messageText = resolved.messageText;
	const attachments = resolved.attachments;
	const imageAttachments = options.originalAttachments.filter(
		(att) => att.kind === "image",
	);
	const nonImageAttachments = options.originalAttachments.filter(
		(att) => att.kind !== "image",
	);

	let displayAttachments = options.originalAttachments;
	let resolvedAttachmentUris = new Map<string, string>();
	let allowSecretsOnce = false;
	if (options.isHostedModel) {
		const scanned = await scanAndRedactHostedPrompt({
			messageText,
			nonImageAttachments,
			originalAttachments: options.originalAttachments,
			providerLabel: options.providerLabel,
			localityLabel: options.localityLabel,
			requestReview: options.requestReview,
		});
		if (!scanned.ok) return;
		messageText = scanned.messageText;
		displayAttachments = scanned.displayAttachments;
		resolvedAttachmentUris = scanned.resolvedAttachmentUris;
		allowSecretsOnce = scanned.allowSecretsOnce;
	}

	for (const attachment of nonImageAttachments) {
		attachments.push({
			uri: resolvedAttachmentUris.get(attachment.id) ?? attachment.dataUrl,
			name: attachment.name,
		});
	}

	const imageUrls = imageAttachments.map((att) => att.dataUrl);
	const images = imageUrls.length > 0 ? imageUrls : undefined;

	if (!matchesDraftSnapshot(snapshot, options.getCurrentSnapshot())) {
		options.onWarn(
			"The chat or draft changed while preparing attachments. Review it and send again.",
		);
		return;
	}
	options.clearInputSyncTimer();
	const submission = await submitPrompt(
		{
			type: "message",
			sessionId: options.targetSession,
			text: messageText,
			...(images && { images }),
			...(attachments.length > 0 && { files: attachments }),
			...(options.delivery && { delivery: options.delivery }),
			...(allowSecretsOnce && { allowSecretsOnce: true }),
			...(research && {
				researchId: research.searchId,
				researchSourceIndices: [...research.sourceIndices],
			}),
		},
		options.targetProject ?? "standalone",
		() =>
			!options.isDestroyed() &&
			matchesDraftSnapshot(snapshot, options.getCurrentSnapshot()),
	);
	if (!submission) return;
	if (!submission.recovered) {
		addUserMessage(
			messageText,
			images,
			options.delivery === "queue",
			displayAttachments.length ? displayAttachments : undefined,
			submission.requestId,
		);
	}
	if (!(await submission.accepted)) return;
	if (
		options.targetSession !== sessionState.currentId ||
		options.targetProject !== slugState.current
	) {
		const acceptedKey = draftKey(
			options.targetProject ?? "standalone",
			options.targetSession,
		);
		if (
			clearAcceptedDraft(acceptedKey, options.originalText) &&
			options.targetProject === slugState.current
		) {
			wsSend({
				type: "input_sync",
				text: "",
				sessionId: options.targetSession,
			});
		}
		void clearAcceptedAttachmentDraft(
			acceptedKey,
			options.originalAttachments,
		).catch(() => options.onWarnAttachmentStorage());
	}
	if (!matchesDraftSnapshot(snapshot, options.getCurrentSnapshot())) return;
	options.onAcceptedCurrent(options.targetSession, submission.recovered);
}

/** Full slash-command submission pipeline (secret scan, receipt, draft clear). */
export async function executeSlashCommandSubmission(options: {
	name: string;
	args: string;
	delivery: "steer" | "queue" | undefined;
	targetSession: string;
	targetProject: string | null;
	originalText: string;
	isHostedModel: boolean;
	providerLabel: string;
	localityLabel: string;
	requestReview: (
		matches: SecretMatch[],
		providerLabel: string,
		localityLabel: string,
	) => Promise<SecretReviewDecision>;
	getCurrentInputText: () => string;
	isDestroyed: () => boolean;
	clearInputSyncTimer: () => void;
	onAcceptedCurrent: (targetSession: string, recovered: boolean) => void;
}): Promise<void> {
	let outboundArgs = options.args;
	let allowSecretsOnce = false;
	if (options.isHostedModel && outboundArgs.trim().length > 0) {
		const scan = scanOutboundPayload({ promptText: outboundArgs });
		if (scan.hasSecrets) {
			const decision = await options.requestReview(
				scan.matches,
				options.providerLabel,
				options.localityLabel,
			);
			if (decision === "cancel") return;
			if (decision === "send_anyway") {
				allowSecretsOnce = true;
			} else if (decision === "redact") {
				outboundArgs = scan.redactAll().promptText;
			}
		}
	}
	const display = `/${options.name}${outboundArgs ? ` ${outboundArgs}` : ""}`;
	options.clearInputSyncTimer();
	const submission = await submitPrompt(
		{
			type: "run_command",
			name: options.name,
			text: outboundArgs,
			sessionId: sessionState.currentId ?? undefined,
			...(options.delivery && { delivery: options.delivery }),
			...(allowSecretsOnce && { allowSecretsOnce: true }),
		},
		options.targetProject ?? "standalone",
		() =>
			options.targetSession === sessionState.currentId &&
			options.targetProject === slugState.current &&
			options.getCurrentInputText() === options.originalText &&
			!options.isDestroyed(),
	);
	if (!submission) return;
	if (!submission.recovered) {
		addUserMessage(
			display,
			undefined,
			options.delivery === "queue",
			undefined,
			submission.requestId,
		);
	}
	if (!(await submission.accepted)) return;
	if (
		options.targetSession !== sessionState.currentId ||
		options.targetProject !== slugState.current
	) {
		const acceptedKey = draftKey(
			options.targetProject ?? "standalone",
			options.targetSession,
		);
		if (
			clearAcceptedDraft(acceptedKey, options.originalText) &&
			options.targetProject === slugState.current
		) {
			wsSend({
				type: "input_sync",
				text: "",
				sessionId: options.targetSession,
			});
		}
	}
	if (
		options.targetSession !== sessionState.currentId ||
		options.targetProject !== slugState.current ||
		options.getCurrentInputText() !== options.originalText
	)
		return;
	options.onAcceptedCurrent(options.targetSession, submission.recovered);
}

/** Read and validate dropped/pasted/selected files, invoking callbacks per file. */
export async function processAttachmentFiles(options: {
	files: FileList | File[] | null;
	isStillCurrent: () => boolean;
	onAdd: (attachment: PendingAttachment) => void;
	onWarn: (message: string) => void;
	onError: (message: string) => void;
}): Promise<void> {
	const fileList = options.files ? Array.from(options.files) : [];
	for (const file of fileList) {
		const mime = detectMimeType(file);
		try {
			if (isImageMime(mime)) {
				const dataUrl = await readFileAsDataUrl(file);
				const { dataUrl: finalUrl, resized } =
					await resizeImageIfNeeded(dataUrl);
				if (!options.isStillCurrent()) {
					options.onWarn(
						"The chat changed while reading the file. Select it again in the intended chat.",
					);
					return;
				}
				options.onAdd({
					id: crypto.randomUUID(),
					dataUrl: finalUrl,
					name: file.name || "image",
					size: file.size,
					mime,
					kind: "image",
				});
				if (resized) {
					options.onWarn(
						`"${file.name}" was resized to fit the 5 MB encoded size limit`,
					);
				}
			} else {
				if (file.size > MAX_ATTACHMENT_BYTES) {
					options.onError(
						`"${file.name}" is too large (${formatFileSize(file.size)}). Attachments are limited to 20 MB.`,
					);
					continue;
				}
				const dataUrl = await readFileAsDataUrl(file);
				if (!options.isStillCurrent()) {
					options.onWarn(
						"The chat changed while reading the file. Select it again in the intended chat.",
					);
					return;
				}
				options.onAdd({
					id: crypto.randomUUID(),
					dataUrl,
					name: file.name || "file",
					size: file.size,
					mime,
					kind: "file",
				});
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : "Attachment failed";
			options.onError(msg);
		}
	}
}
