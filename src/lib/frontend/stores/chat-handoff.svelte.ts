import { draftKey, loadDraft, saveDraft } from "../utils/drafts.js";

export const CODE_TO_CHAT_MAX_CHARS = 12_000;
const HANDOFF_EXPIRY_MS = 10 * 60_000;

interface ChatHandoff {
	project: string;
	text: string;
	requestId?: string;
	truncated?: boolean;
	originalLength?: number;
}

export const chatHandoff = $state<{ pending: ChatHandoff | null }>({
	pending: null,
});

let expiration: ReturnType<typeof setTimeout> | undefined;

export function clearChatHandoff(): void {
	clearTimeout(expiration);
	expiration = undefined;
	chatHandoff.pending = null;
}

export function stageChatHandoff(
	project: string,
	text: string,
	meta?: { truncated?: boolean; originalLength?: number },
): void {
	clearChatHandoff();
	chatHandoff.pending = {
		project,
		text,
		...(meta?.truncated && { truncated: true }),
		...(meta?.originalLength !== undefined && {
			originalLength: meta.originalLength,
		}),
	};
	expiration = setTimeout(clearChatHandoff, HANDOFF_EXPIRY_MS);
}

export function recordChatHandoffRequest(
	project: string,
	requestId: string,
): void {
	if (chatHandoff.pending?.project === project) {
		chatHandoff.pending.requestId = requestId;
	}
}

/** Called before the Code composer switches to the new session and loads its draft. */
export function completeChatHandoff(
	project: string | null,
	requestId: string | undefined,
	sessionId: string,
): void {
	const pending = chatHandoff.pending;
	if (
		!project ||
		!requestId ||
		pending?.project !== project ||
		pending.requestId !== requestId
	)
		return;
	const key = draftKey(project, sessionId);
	if (loadDraft(key)) return;
	saveDraft(key, pending.text);
	clearChatHandoff();
}

// ─── Code → Chat Handoff ────────────────────────────────────────────────────

export interface CodeToChatHandoff {
	text: string;
	sourceProject?: string | null;
	sourceSessionId?: string;
	truncated?: boolean;
	originalLength?: number;
}

export const codeToChatHandoff = $state<{ pending: CodeToChatHandoff | null }>({
	pending: null,
});

let codeToChatExpiration: ReturnType<typeof setTimeout> | undefined;

export function clearCodeToChatHandoff(): void {
	clearTimeout(codeToChatExpiration);
	codeToChatExpiration = undefined;
	codeToChatHandoff.pending = null;
}

export function stageCodeToChatHandoff(
	text: string,
	meta?: { sourceProject?: string | null; sourceSessionId?: string },
): { truncated: boolean; originalLength: number } {
	clearCodeToChatHandoff();
	const trimmedFull = text.trim();
	if (!trimmedFull) return { truncated: false, originalLength: 0 };
	const truncated = trimmedFull.length > CODE_TO_CHAT_MAX_CHARS;
	const trimmed = truncated
		? trimmedFull.slice(0, CODE_TO_CHAT_MAX_CHARS)
		: trimmedFull;
	codeToChatHandoff.pending = {
		text: trimmed,
		...(truncated && { truncated: true, originalLength: trimmedFull.length }),
		...(meta?.sourceProject !== undefined && {
			sourceProject: meta.sourceProject,
		}),
		...(meta?.sourceSessionId !== undefined && {
			sourceSessionId: meta.sourceSessionId,
		}),
	};
	codeToChatExpiration = setTimeout(clearCodeToChatHandoff, HANDOFF_EXPIRY_MS);
	return { truncated, originalLength: trimmedFull.length };
}

/** Read pending Code → Chat handoff without clearing it (call clearCodeToChatHandoff after success). */
export function peekCodeToChatHandoff(): CodeToChatHandoff | null {
	return codeToChatHandoff.pending;
}

export function consumeCodeToChatHandoff(): CodeToChatHandoff | null {
	const pending = codeToChatHandoff.pending;
	if (!pending) return null;
	clearCodeToChatHandoff();
	return pending;
}
