// ─── Event Translator State ──────────────────────────────────────────────────
// Bounded FIFO seenParts & 256-session LRU state management for the v2 event
// translator (sessionParts, sessionTextDeltasSeen, and history rehydration).

import type { PartType, ToolStatus } from "../types.js";

/** Maximum number of tracked parts before FIFO eviction kicks in. */
export const SEEN_PARTS_MAX = 10_000;
/** Number of oldest entries to evict when the cap is reached. */
export const SEEN_PARTS_EVICT_COUNT = 2_000;
/** Maximum number of distinct sessions tracked concurrently before LRU eviction. */
export const MAX_TRACKED_SESSIONS = 256;
/** Fallback session key when no sessionId is provided in TranslateContext. */
export const DEFAULT_SESSION = "__default__";

/**
 * Tracked state for a single streamed part (tool / reasoning / text).
 * `name` is only meaningful for tool parts — it lets `session.tool.called`
 * (which carries no name in v2) recover the tool name captured earlier by
 * `session.tool.input.started`.
 */
export interface SeenPart {
	type: PartType;
	status?: ToolStatus;
	name?: string;
}

/**
 * Tracks how much text has already been streamed for a `messageId:ordinal`
 * text part and whether `session.text.ended` has already been processed.
 */
export interface TextDeltaProgress {
	streamedLength: number;
	ended: boolean;
}

/**
 * FIFO eviction: if seenParts exceeds the max cap, delete the oldest entries.
 * Map preserves insertion order, so iterating keys() yields oldest first.
 */
export function evictOldestIfNeeded(seenParts: Map<string, SeenPart>): void {
	if (seenParts.size <= SEEN_PARTS_MAX) return;
	let evicted = 0;
	for (const key of seenParts.keys()) {
		if (evicted >= SEEN_PARTS_EVICT_COUNT) break;
		seenParts.delete(key);
		evicted++;
	}
}

/**
 * FIFO eviction for a per-session map (such as text-delta progress). Map
 * preserves insertion order, so iterating keys() yields oldest first.
 */
export function evictOldestFromMap<V>(map: Map<string, V>): void {
	if (map.size <= SEEN_PARTS_MAX) return;
	let evicted = 0;
	for (const key of map.keys()) {
		if (evicted >= SEEN_PARTS_EVICT_COUNT) break;
		map.delete(key);
		evicted++;
	}
}

/**
 * FIFO eviction for the per-session text-delta key set. Set preserves insertion
 * order, so iterating keys() yields oldest first.
 */
export function evictOldestFromSet(seen: Set<string>): void {
	if (seen.size <= SEEN_PARTS_MAX) return;
	let evicted = 0;
	for (const key of seen.keys()) {
		if (evicted >= SEEN_PARTS_EVICT_COUNT) break;
		seen.delete(key);
		evicted++;
	}
}

/** Build a stable tracking key from a message id + ordinal. */
export function ordinalKey(props: Record<string, unknown>): string | undefined {
	const rawMessageId = props["assistantMessageID"];
	const messageId = typeof rawMessageId === "string" ? rawMessageId : undefined;
	const ordinal = props["ordinal"];
	if (messageId == null && ordinal == null) return undefined;
	return `${messageId ?? "?"}:${String(ordinal ?? "?")}`;
}

export interface HistoryPartInput {
	id: string;
	type: PartType;
	state?: { status?: ToolStatus };
	/** Tool name (REST `part.tool`) — lets tool.called recover it. */
	name?: string;
}

export interface TranslatorState {
	getOrCreateSessionParts(sessionId: string | undefined): Map<string, SeenPart>;
	getOrCreateTextDeltaProgress(
		sessionId: string | undefined,
	): Map<string, TextDeltaProgress>;
	track(
		seenParts: Map<string, SeenPart>,
		id: string,
		type: PartType,
		status?: ToolStatus,
		name?: string,
	): void;
	reset(sessionId?: string): void;
	getSeenParts(sessionId?: string): ReadonlyMap<string, SeenPart> | undefined;
	rebuildStateFromHistory(
		sessionId: string,
		messages: Array<{ parts?: HistoryPartInput[] }>,
	): void;
}

export function createTranslatorState(): TranslatorState {
	const sessionParts = new Map<string, Map<string, SeenPart>>();

	/**
	 * Per-session map of `messageId:ordinal` -> streamed character length and
	 * ended status. Lets `session.text.ended` emit any missing suffix beyond
	 * what was streamed (recovering dropped mid-stream deltas) while never
	 * double-emitting on duplicate `ended` frames.
	 */
	const sessionTextDeltaProgress = new Map<
		string,
		Map<string, TextDeltaProgress>
	>();

	function evictOldestSessionsIfNeeded(): void {
		while (sessionParts.size > MAX_TRACKED_SESSIONS) {
			const oldest = sessionParts.keys().next().value;
			if (oldest === undefined) break;
			sessionParts.delete(oldest);
			sessionTextDeltaProgress.delete(oldest);
		}
		while (sessionTextDeltaProgress.size > MAX_TRACKED_SESSIONS) {
			const oldest = sessionTextDeltaProgress.keys().next().value;
			if (oldest === undefined) break;
			sessionTextDeltaProgress.delete(oldest);
			sessionParts.delete(oldest);
		}
	}

	function getOrCreateSessionParts(
		sessionId: string | undefined,
	): Map<string, SeenPart> {
		const key = sessionId ?? DEFAULT_SESSION;
		let parts = sessionParts.get(key);
		if (parts) {
			// Refresh LRU position
			sessionParts.delete(key);
			sessionParts.set(key, parts);
			return parts;
		}
		parts = new Map();
		sessionParts.set(key, parts);
		evictOldestSessionsIfNeeded();
		return parts;
	}

	function getOrCreateTextDeltaProgress(
		sessionId: string | undefined,
	): Map<string, TextDeltaProgress> {
		const key = sessionId ?? DEFAULT_SESSION;
		let progress = sessionTextDeltaProgress.get(key);
		if (progress) {
			// Refresh LRU position
			sessionTextDeltaProgress.delete(key);
			sessionTextDeltaProgress.set(key, progress);
			return progress;
		}
		progress = new Map();
		sessionTextDeltaProgress.set(key, progress);
		evictOldestSessionsIfNeeded();
		return progress;
	}

	function track(
		seenParts: Map<string, SeenPart>,
		id: string,
		type: PartType,
		status?: ToolStatus,
		name?: string,
	): void {
		const existing = seenParts.get(id);
		// Preserve a previously-recorded name unless the caller provides one
		// (tool.input.started carries the name; tool.called does not).
		const resolvedName = name ?? existing?.name;
		seenParts.set(id, {
			type,
			...(status != null && { status }),
			...(resolvedName != null && { name: resolvedName }),
		});
		evictOldestIfNeeded(seenParts);
	}

	return {
		getOrCreateSessionParts,
		getOrCreateTextDeltaProgress,
		track,

		reset(sessionId?: string) {
			if (sessionId != null) {
				sessionParts.delete(sessionId);
				sessionTextDeltaProgress.delete(sessionId);
			} else {
				sessionParts.clear();
				sessionTextDeltaProgress.clear();
			}
		},

		getSeenParts(sessionId?: string) {
			return sessionParts.get(sessionId ?? DEFAULT_SESSION);
		},

		rebuildStateFromHistory(
			sessionId: string,
			messages: Array<{ parts?: HistoryPartInput[] }>,
		) {
			const parts = getOrCreateSessionParts(sessionId);
			parts.clear();
			for (const msg of messages) {
				for (const part of msg.parts ?? []) {
					parts.set(part.id, {
						type: part.type,
						...(part.state?.status != null && { status: part.state.status }),
						...(part.name != null && { name: part.name }),
					});
					evictOldestIfNeeded(parts);
				}
			}
		},
	};
}
