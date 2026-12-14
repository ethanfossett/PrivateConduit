// ─── Question / Ask-User Bridge ──────────────────────────────────────────────

import type { AskUserQuestion } from "../types.js";

const MAX_TRACKED_QUESTIONS = 1000;

/**
 * Tracks `toolId -> sessionId` ownership for pending questions/forms so that
 * `ask_user_response` and `question_reject` always route to the question's
 * owning session (even when triggered from a subagent or after switching tabs).
 */
export class QuestionBridge {
	private readonly owners = new Map<string, string>();

	/** Record the owning sessionId for a pending question/form toolId. */
	recordQuestion(toolId: string, sessionId: string): void {
		if (!toolId || !sessionId) return;
		if (this.owners.has(toolId)) {
			this.owners.delete(toolId);
		}
		this.owners.set(toolId, sessionId);
		while (this.owners.size > MAX_TRACKED_QUESTIONS) {
			const oldest = this.owners.keys().next().value;
			if (oldest === undefined) break;
			this.owners.delete(oldest);
		}
	}

	/** Look up the owning sessionId for a question toolId without removing it. */
	getSessionId(toolId: string): string | undefined {
		return this.owners.get(toolId);
	}

	/** Remove and return the owning sessionId when a question is answered or cancelled. */
	resolveQuestion(toolId: string): string | undefined {
		const sid = this.owners.get(toolId);
		this.owners.delete(toolId);
		return sid;
	}

	/**
	 * Reconcile tracked question ownership against the authoritative upstream
	 * pending question list (e.g. on SSE reconnect). Prunes stale entries no
	 * longer pending upstream and records all active toolId -> sessionId pairs.
	 */
	reconcile(
		pending: ReadonlyArray<{ id: string; sessionId?: string | undefined }>,
	): void {
		const activeIds = new Set<string>();
		for (const q of pending) {
			if (!q.id) continue;
			activeIds.add(q.id);
			if (q.sessionId) {
				this.recordQuestion(q.id, q.sessionId);
			}
		}
		for (const id of [...this.owners.keys()]) {
			if (!activeIds.has(id)) {
				this.owners.delete(id);
			}
		}
	}

	/** Clear all tracked entries. */
	clear(): void {
		this.owners.clear();
	}

	/** Number of tracked pending questions. */
	get size(): number {
		return this.owners.size;
	}
}

/**
 * Map OpenCode question format (with `multiple` field) to frontend format (with `multiSelect` field).
 */
export function mapQuestionFields(
	ocQuestions: Array<{
		question?: string;
		header?: string;
		options?: Array<{ label?: string; description?: string }>;
		multiple?: boolean;
		custom?: boolean;
		key?: string;
		fieldType?: string;
	}>,
): AskUserQuestion[] {
	return ocQuestions.map((q) => ({
		question: q.question ?? "",
		header: q.header ?? "",
		options: (q.options ?? []).map((o) => ({
			label: o.label ?? "",
			description: o.description ?? "",
		})),
		multiSelect: q.multiple ?? false,
		custom: q.custom ?? true,
		...(q.key != null && { key: q.key }),
		...(q.fieldType != null && { fieldType: q.fieldType }),
	}));
}
