import {
	DEFAULT_HOSTED_CONTEXT_BYTES,
	DEFAULT_LOCAL_CONTEXT_BYTES,
	DEFAULT_VOICE_CONTEXT_BYTES,
} from "./config.js";
import {
	extractSearchTerms,
	truncateAtBoundary,
	truncateToByteLimit,
} from "./text-utils.js";
import type {
	ChatContextEntry,
	ChatContextStats,
	ChatConversation,
	ChatMessage,
	ChatPinnedDocument,
} from "./types.js";

const CHUNK_EVICT_STEP = 8;
const MIN_RECENT_WINDOW = 8;
const RECENT_HIGH_WATER_RATIO = 0.85;
const PARTIAL_FIT_MIN_BUDGET = 600;
const MAX_BRIEF_BYTES = 1_200;

export const MAX_PINNED_DOCUMENTS = 2;
export const MAX_PINNED_DOCUMENTS_BYTES = 8_000;

function formatPageRanges(pages: number[]): string {
	const sorted = [...new Set(pages)].sort((a, b) => a - b);
	const first = sorted[0];
	if (first === undefined) return "";
	const ranges: string[] = [];
	let start = first;
	let prev = start;
	for (let i = 1; i < sorted.length; i++) {
		const cur = sorted[i];
		if (cur === undefined) continue;
		if (cur === prev + 1) {
			prev = cur;
		} else {
			ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
			start = cur;
			prev = cur;
		}
	}
	ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
	return `p.${ranges.join(",")}`;
}

/**
 * Format a historical message for model context: preserves plain prompt/reply
 * text and appends lightweight metadata stubs for sourced turns without ever
 * re-sending raw PDF excerpts, attachment bodies, or web snippets.
 */
export function formatHistoryMessageText(message: ChatMessage): string {
	const stubs: string[] = [];
	if (message.documents?.length) {
		for (const doc of message.documents) {
			const pageLabel = formatPageRanges(doc.pages.map((p) => p.page));
			const safeName = doc.name.replace(/[\r\n"]/g, " ").trim() || "document";
			stubs.push(
				`[Earlier turn referenced PDF "${safeName}"${pageLabel ? ` ${pageLabel}` : ""} — excerpts not re-sent]`,
			);
		}
	}
	if (message.attachments?.length) {
		const names = message.attachments
			.map((a) => `"${a.name.replace(/[\r\n"]/g, " ").trim() || "file"}"`)
			.join(", ");
		stubs.push(`[Earlier turn attached ${names} — contents not re-sent]`);
	}
	if (message.sourceContext) {
		const count = message.sourceContext.sources.length;
		stubs.push(
			`[Earlier turn included ${count} web source${count === 1 ? "" : "s"} — snippets not re-sent]`,
		);
	}
	if (stubs.length === 0) return message.text;
	return `${message.text}\n${stubs.join("\n")}`;
}

export function measurePinnedDocumentsBytes(
	pinnedDocuments?: readonly ChatPinnedDocument[],
): number {
	if (!pinnedDocuments?.length) return 0;
	let total = 0;
	for (const doc of pinnedDocuments) {
		for (const page of doc.pages) {
			total += Buffer.byteLength(page.excerpt);
		}
	}
	return total;
}

/**
 * Whether a message at `index` is eligible to participate in future model
 * context. Tier 2.2 allows sourced turns' plain user prompt & assistant reply
 * (via lightweight stubs, never raw payloads) while still strictly respecting
 * `contextStart` (including `deleteFile(..., scrub=true)` hard resets).
 */
export function canRecall(
	chat: ChatConversation,
	index: number,
	through = chat.messages.length,
): boolean {
	const message = chat.messages[index];
	return (
		Number.isInteger(index) &&
		index >= (chat.contextStart ?? 0) &&
		index < through &&
		Boolean(message?.text)
	);
}

const BRIEF =
	/^(?:[-*•]\s+)?(goal|decision|constraint|open question)\s*:\s*(\S.{0,599})$/i;
const NATURAL_BRIEF =
	/^(?:(?<goal>(?:my|our|the) goal is|i want to|we want to)|(?<decision>let['’]s go with|i decided to|we decided to|we(?:'|’)ll use|use .* instead)|(?<constraint>(?:we|you|it) must|do not|never)|(?<question>(?:the|an) open question is|we still need to decide))\b.{1,570}$/i;
const KIND = {
	goal: "Goal",
	decision: "Decision",
	constraint: "Constraint",
	"open question": "Open question",
} as const;

type BriefKind = (typeof KIND)[keyof typeof KIND];

const BRIEF_CAPS: Record<BriefKind, number> = {
	Goal: 1,
	Decision: 3,
	Constraint: 3,
	"Open question": 2,
};

const BRIEF_PRIORITY: Record<BriefKind, number> = {
	Goal: 4,
	Constraint: 3,
	Decision: 2,
	"Open question": 1,
};

export interface AssembleHistoryOptions {
	isLocal?: boolean | undefined;
	localContextBytes?: number | undefined;
	pinnedDocsBytes?: number | undefined;
}

export interface AssembledHistoryResult {
	entries: ChatContextEntry[];
	pinnedEntries: ChatContextEntry[];
	recentEntries: ChatContextEntry[];
	briefEntries: ChatContextEntry[];
	recalledEntries: ChatContextEntry[];
	nextWindowAnchor: number;
	stats: ChatContextStats;
}

interface ExtractedBriefItem {
	kind: BriefKind;
	text: string;
}

function extractBriefItemsFromMessage(text: string): ExtractedBriefItem[] {
	const lines = text.split(/\r?\n/).slice(0, 40);
	const items: ExtractedBriefItem[] = [];
	let i = 0;
	while (i < lines.length) {
		const raw = lines[i] ?? "";
		const cleaned = raw.trim();
		if (!cleaned) {
			i++;
			continue;
		}
		const explicit = BRIEF.exec(cleaned);
		const natural = explicit ? undefined : NATURAL_BRIEF.exec(cleaned)?.groups;
		const label =
			explicit?.[1]?.toLowerCase() ??
			Object.keys(natural ?? {}).find((key) => natural?.[key]);
		if (!label) {
			i++;
			continue;
		}
		const kind =
			KIND[
				label === "question" ? "open question" : (label as keyof typeof KIND)
			];
		let content = explicit?.[2]?.trim() ?? cleaned;
		// Capture multi-line continuations (indented lines or sub-bullets) for explicit labels
		if (explicit) {
			let j = i + 1;
			while (j < lines.length && content.length < 300) {
				const nextRaw = lines[j] ?? "";
				const nextTrim = nextRaw.trim();
				if (!nextTrim) break;
				if (BRIEF.test(nextTrim) || NATURAL_BRIEF.test(nextTrim)) break;
				if (/^(?:\s{2,}|\t|[-*•]\s+)/.test(nextRaw)) {
					content = `${content}\n${nextTrim}`.slice(0, 320);
					j++;
				} else {
					break;
				}
			}
			i = j;
		} else {
			i++;
		}
		if (kind && content) {
			items.push({ kind, text: content });
		}
	}
	return items;
}

function entryByteCost(entry: ChatContextEntry): number {
	return Buffer.byteLength(JSON.stringify(entry)) + 1;
}

export function assembleHistoryDetailed(
	chat: ChatConversation,
	through: number,
	prompt: string,
	latestBytes: number,
	voice = false,
	options?: AssembleHistoryOptions,
): AssembledHistoryResult {
	const contextFloor = chat.contextStart ?? 0;
	const indices = Array.from({ length: through }, (_, index) => index).filter(
		(index) =>
			canRecall(chat, index, through) &&
			!chat.excludedContext?.includes(index) &&
			!(
				chat.messages[index]?.role === "assistant" &&
				chat.excludedContext?.includes(index - 1)
			),
	);
	const eligibleSet = new Set(indices);
	const pins = new Set(chat.pinnedContext);

	const budgetBytes = voice
		? DEFAULT_VOICE_CONTEXT_BYTES
		: options?.isLocal
			? (options.localContextBytes ?? DEFAULT_LOCAL_CONTEXT_BYTES)
			: DEFAULT_HOSTED_CONTEXT_BYTES;
	const pinnedDocsBytes =
		options?.pinnedDocsBytes ??
		measurePinnedDocumentsBytes(chat.pinnedDocuments);

	let budget = Math.max(0, budgetBytes - latestBytes - pinnedDocsBytes);
	const recentLimit = voice ? 1_800 : 6_000;
	const pinLimit = voice ? 1_200 : 4_000;
	const recallLimit = voice ? 1_200 : 4_000;

	const selected = new Map<number, ChatContextEntry>();
	const truncatedSet = new Set<number>();
	let usedHistoryBytes = 0;

	function addEntry(
		index: number,
		kind: ChatContextEntry["kind"],
		rawText: string,
		charLimit: number,
		allowPartial = true,
	): boolean {
		const role = chat.messages[index]?.role;
		if (!role || !rawText || selected.has(index)) return false;

		const bounded = truncateAtBoundary(rawText, charLimit);
		let entry: ChatContextEntry = { index, kind, role, text: bounded.text };
		let wasTruncated = bounded.truncated;
		let bytes = entryByteCost(entry);

		if (bytes > budget) {
			if (!allowPartial || budget < PARTIAL_FIT_MIN_BUDGET) {
				return false;
			}
			const overhead = entryByteCost({ index, kind, role, text: "" });
			const textBudget = Math.max(0, budget - overhead - 16);
			if (textBudget < 200) return false;
			const fitted = truncateToByteLimit(bounded.text, textBudget);
			if (!fitted.text) return false;
			entry = { index, kind, role, text: fitted.text };
			wasTruncated = true;
			bytes = entryByteCost(entry);
			if (bytes > budget) return false;
		}

		budget -= bytes;
		usedHistoryBytes += bytes;
		selected.set(index, entry);
		if (wasTruncated) truncatedSet.add(index);
		return true;
	}

	const formattedCache = new Map<number, string>();
	function getFormatted(index: number): string {
		let cached = formattedCache.get(index);
		if (cached === undefined) {
			const msg = chat.messages[index];
			cached = msg ? formatHistoryMessageText(msg) : "";
			formattedCache.set(index, cached);
		}
		return cached;
	}

	// 1. Stable Pinned messages (consistent pinLimit so pins never mutate size).
	const pinnedIndices = indices.filter((index) => pins.has(index));
	for (const index of [...pinnedIndices].reverse()) {
		addEntry(index, "Pinned", getFormatted(index), pinLimit, true);
	}

	// 2. Stable chunk-evicted Recent window (prioritizing newest -8..-1 BEFORE recall).
	const nonPinned = indices.filter((index) => !pins.has(index));
	let nextWindowAnchor = Math.max(
		contextFloor,
		chat.windowAnchor ?? contextFloor,
	);
	let windowCandidates = nonPinned.filter((index) => index >= nextWindowAnchor);
	if (windowCandidates.length === 0 && nonPinned.length > 0) {
		windowCandidates = nonPinned.slice(-MIN_RECENT_WINDOW);
		nextWindowAnchor = windowCandidates[0] ?? contextFloor;
	}

	const remainingAfterPins = budget;
	const highWaterBytes = Math.floor(
		remainingAfterPins * RECENT_HIGH_WATER_RATIO,
	);

	const estimateWindowBytes = (list: number[]): number => {
		let sum = 0;
		for (const idx of list) {
			const role = chat.messages[idx]?.role;
			if (!role) continue;
			const { text } = truncateAtBoundary(getFormatted(idx), recentLimit);
			sum += entryByteCost({ index: idx, kind: "Recent", role, text });
		}
		return sum;
	};

	while (
		windowCandidates.length > MIN_RECENT_WINDOW &&
		estimateWindowBytes(windowCandidates) > highWaterBytes
	) {
		let drop = Math.min(
			CHUNK_EVICT_STEP,
			windowCandidates.length - MIN_RECENT_WINDOW,
		);
		// Align eviction chunk to a user turn boundary when possible (8–10 messages).
		const nextHead = windowCandidates[drop];
		if (
			nextHead !== undefined &&
			chat.messages[nextHead]?.role === "assistant" &&
			windowCandidates.length - (drop + 1) >= MIN_RECENT_WINDOW
		) {
			drop += 1;
		}
		windowCandidates = windowCandidates.slice(drop);
		nextWindowAnchor = windowCandidates[0] ?? through;
	}

	// Fill the most recent 8 turns first (newest-first) so current continuity
	// always wins over recall, then fill the older portion of the stable window.
	const newestRecent = windowCandidates.slice(-MIN_RECENT_WINDOW);
	const olderRecent = windowCandidates.slice(0, -MIN_RECENT_WINDOW);
	for (const index of [...newestRecent].reverse()) {
		addEntry(index, "Recent", getFormatted(index), recentLimit, true);
	}
	for (const index of [...olderRecent].reverse()) {
		addEntry(index, "Recent", getFormatted(index), recentLimit, true);
	}

	// 3. Deterministic Working Brief (multi-line, no early break, up to 3 active
	//    decisions & constraints, bounded at 1,200 bytes total).
	const briefCounts: Record<BriefKind, number> = {
		Goal: 0,
		Decision: 0,
		Constraint: 0,
		"Open question": 0,
	};
	let briefBytesUsed = 0;
	for (const index of [...indices].reverse()) {
		const message = chat.messages[index];
		if (message?.role !== "user") continue;
		const extracted = extractBriefItemsFromMessage(message.text);
		if (extracted.length === 0) continue;

		const keptForMessage: ExtractedBriefItem[] = [];
		for (const item of extracted) {
			if (briefCounts[item.kind] >= BRIEF_CAPS[item.kind]) continue;
			briefCounts[item.kind]++;
			if (!selected.has(index)) {
				keptForMessage.push(item);
			}
		}
		const firstItem = keptForMessage[0];
		if (!firstItem) continue;

		// Primary kind is highest-priority label found in this message
		const primaryKind = keptForMessage.reduce<BriefKind>(
			(best, cur) =>
				BRIEF_PRIORITY[cur.kind] > BRIEF_PRIORITY[best] ? cur.kind : best,
			firstItem.kind,
		);
		const combinedText =
			keptForMessage.length === 1
				? firstItem.text
				: keptForMessage.map((it) => `${it.kind}: ${it.text}`).join("\n");
		const remainingBriefCap = MAX_BRIEF_BYTES - briefBytesUsed;
		if (remainingBriefCap <= 60) break;

		const capped = truncateToByteLimit(combinedText, remainingBriefCap);
		const beforeBudget = budget;
		if (addEntry(index, primaryKind, capped.text, capped.text.length, false)) {
			briefBytesUsed += beforeBudget - budget;
		}
	}

	// 4. In-chat IDF Recall over older non-selected messages (24K char scan,
	//    2–3 char tech token allowlist, opposite-role partner verification).
	const termCache = new Map<number, Set<string>>();
	const docFreq = new Map<string, number>();
	for (const index of indices) {
		const msgTerms = extractSearchTerms(getFormatted(index), 24_000);
		termCache.set(index, msgTerms);
		for (const t of msgTerms) {
			docFreq.set(t, (docFreq.get(t) ?? 0) + 1);
		}
	}
	const docCount = Math.max(1, indices.length);
	const idfOf = (term: string): number =>
		Math.log(1 + docCount / (1 + (docFreq.get(term) ?? 0))) + 0.5;

	const query = extractSearchTerms(prompt, 24_000);
	const previousUser = [...windowCandidates]
		.reverse()
		.find((index) => chat.messages[index]?.role === "user");
	const followup =
		query.size < 3 && previousUser !== undefined
			? extractSearchTerms(getFormatted(previousUser), 24_000)
			: new Set<string>();
	const originalOptions =
		/\b(first|original|earliest) (?:option|plan|approach|proposal|idea)s?\b/i.test(
			prompt,
		);

	const scored = indices
		.filter((index) => !selected.has(index))
		.map((index) => {
			let score = 0;
			const msgTerms = termCache.get(index) ?? new Set<string>();
			for (const term of msgTerms) {
				if (query.has(term)) score += idfOf(term) * 3;
				else if (followup.has(term)) score += idfOf(term);
			}
			const option =
				originalOptions &&
				/\b(?:option|approach|proposal|alternatives)\b/i.test(
					chat.messages[index]?.text ?? "",
				);
			return { index, score: score + (option ? 1_000 - index : 0) };
		});

	for (const { index } of scored
		.filter(({ score }) => score > 0)
		.sort((a, b) => b.score - a.score || b.index - a.index)
		.slice(0, 6)) {
		if (!addEntry(index, "Recalled", getFormatted(index), recallLimit, true)) {
			continue;
		}
		// Recover the other half of a matching exchange only if it has the opposite role.
		const role = chat.messages[index]?.role;
		const expectedPartnerRole = role === "user" ? "assistant" : "user";
		const partner = index + (role === "user" ? 1 : -1);
		if (
			eligibleSet.has(partner) &&
			chat.messages[partner]?.role === expectedPartnerRole
		) {
			addEntry(partner, "Recalled", getFormatted(partner), recallLimit, true);
		}
	}

	const entries = [...selected.values()].sort((a, b) => a.index - b.index);
	const pinnedEntries = entries.filter((e) => e.kind === "Pinned");
	const recentEntries = entries.filter((e) => e.kind === "Recent");
	const briefEntries = entries.filter(
		(e) =>
			e.kind === "Goal" ||
			e.kind === "Decision" ||
			e.kind === "Constraint" ||
			e.kind === "Open question",
	);
	const recalledEntries = entries.filter((e) => e.kind === "Recalled");

	const stats: ChatContextStats = {
		usedBytes: usedHistoryBytes + pinnedDocsBytes,
		budgetBytes,
		draftBytes: latestBytes,
		pinnedCount: pinnedEntries.length,
		recalledCount: recalledEntries.length + briefEntries.length,
		omittedCount: Math.max(0, indices.length - entries.length),
		truncatedIndices: [...truncatedSet].sort((a, b) => a - b),
		totalEligible: indices.length,
		...(pinnedDocsBytes > 0 && { pinnedDocsBytes }),
	};

	return {
		entries,
		pinnedEntries,
		recentEntries,
		briefEntries,
		recalledEntries,
		nextWindowAnchor,
		stats,
	};
}

export function assembleHistory(
	chat: ChatConversation,
	through: number,
	prompt: string,
	latestBytes: number,
	voice = false,
	options?: AssembleHistoryOptions,
): ChatContextEntry[] {
	return assembleHistoryDetailed(
		chat,
		through,
		prompt,
		latestBytes,
		voice,
		options,
	).entries;
}
