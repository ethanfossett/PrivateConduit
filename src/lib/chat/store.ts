import { randomUUID } from "node:crypto";
import {
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { ChatError } from "./errors.js";
import type { ChatConversation, ChatMessage, ChatSummary } from "./types.js";

const CHAT_ID_PATTERN = /^[0-9a-f-]{36}$/;
const CHAT_FILENAME_PATTERN = /^[0-9a-f-]{36}\.json$/;
const MAX_CACHED_RECORDS = 32;
const DEFAULT_MAX_MUTATION_EPOCHS = 1024;
const RECONCILE_BATCH_SIZE = 16;
export const TEMPORARY_LIFETIME = 60 * 60 * 1000;

export interface FileFingerprint {
	ino: bigint;
	mtimeNs: bigint;
	size: bigint;
}

export interface ChatIndexEntry {
	fingerprint: FileFingerprint;
	summary: ChatSummary;
	titleLower: string;
	messageTextsLower: string[];
	fileIds: Set<string>;
}

export interface ChatConversationStore {
	get(id: string): Promise<ChatConversation>;
	save(chat: ChatConversation): Promise<void>;
	remove(id: string): Promise<void>;
	list(
		query?: string,
		activeOverlay?: ReadonlyMap<string, ChatConversation>,
	): Promise<ChatSummary[]>;
	count(): Promise<number>;
	fileUses(
		fileId: string,
		activeOverlay?: ReadonlyMap<string, ChatConversation>,
	): Promise<{ id: string; title: string }[]>;
}

export interface FileChatStoreOptions {
	warn?: (message: string, detail?: unknown) => void;
	maxMutationEpochs?: number;
}

function sameFingerprint(a: FileFingerprint, b: FileFingerprint): boolean {
	return a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.size === b.size;
}

function toFingerprint(st: {
	ino: bigint;
	mtimeNs: bigint;
	size: bigint;
}): FileFingerprint {
	return { ino: st.ino, mtimeNs: st.mtimeNs, size: st.size };
}

function collectMessageFileIds(message: ChatMessage, into: Set<string>): void {
	if (message.documents) {
		for (const doc of message.documents) {
			into.add(doc.id);
		}
	}
	if (message.fileCitations) {
		for (const citation of message.fileCitations) {
			into.add(citation.id);
		}
	}
}

export function extractFileIds(chat: ChatConversation): Set<string> {
	const fileIds = new Set<string>();
	for (const message of chat.messages) {
		collectMessageFileIds(message, fileIds);
	}
	if (chat.turn?.prompt) {
		collectMessageFileIds(chat.turn.prompt, fileIds);
	}
	if (chat.pinnedDocuments) {
		for (const doc of chat.pinnedDocuments) {
			fileIds.add(doc.id);
		}
	}
	return fileIds;
}

function toSummary(chat: ChatConversation): ChatSummary {
	const { id, title, updatedAt, pinned, archived } = chat;
	return {
		id,
		title,
		updatedAt,
		...(pinned && { pinned }),
		...(archived && { archived }),
	};
}

function buildIndexEntry(
	chat: ChatConversation,
	fingerprint: FileFingerprint,
): ChatIndexEntry {
	return {
		fingerprint,
		summary: toSummary(chat),
		titleLower: chat.title.toLowerCase(),
		messageTextsLower: chat.messages.map(({ text }) => text.toLowerCase()),
		fileIds: extractFileIds(chat),
	};
}

function isValidConversation(value: unknown): value is ChatConversation {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return false;
	}
	const record = value as Record<string, unknown>;
	return (
		typeof record["id"] === "string" &&
		CHAT_ID_PATTERN.test(record["id"]) &&
		typeof record["title"] === "string" &&
		typeof record["updatedAt"] === "number" &&
		Number.isFinite(record["updatedAt"]) &&
		typeof record["temporary"] === "boolean" &&
		Array.isArray(record["messages"])
	);
}

function normalizeForRead(chat: ChatConversation): ChatConversation {
	if (chat.turn?.status === "running") {
		return {
			...chat,
			turn: {
				...chat.turn,
				status: "failed",
				error:
					"Private Conduit restarted before this reply finished. Retry to generate a new reply.",
			},
		};
	}
	return {
		...chat,
		...(chat.turn && { turn: { ...chat.turn } }),
	};
}

function matchesQuery(
	titleLower: string,
	messageTextsLower: string[],
	match: string,
): boolean {
	if (!match) return true;
	return (
		titleLower.includes(match) ||
		messageTextsLower.some((text) => text.includes(match))
	);
}

export class FileChatStore implements ChatConversationStore {
	private readonly index = new Map<string, ChatIndexEntry>();
	private readonly corrupt = new Map<string, FileFingerprint>();
	private readonly recordCache = new Map<
		string,
		{ fingerprint: FileFingerprint; chat: ChatConversation }
	>();
	private readonly mutationEpoch = new Map<string, number>();
	private globalEpoch = 0;
	private readonly maxMutationEpochs: number;
	private reconcilePromise: Promise<void> | null = null;
	private readonly warn: (message: string, detail?: unknown) => void;

	constructor(
		private readonly directory: string,
		options?: FileChatStoreOptions,
	) {
		this.maxMutationEpochs = Math.max(
			1,
			options?.maxMutationEpochs ?? DEFAULT_MAX_MUTATION_EPOCHS,
		);
		this.warn =
			options?.warn ??
			((message, detail) => {
				console.warn(message, detail);
			});
	}

	private path(id: string): string {
		if (!CHAT_ID_PATTERN.test(id)) {
			throw new ChatError(404, "Conversation not found.");
		}
		return join(this.directory, `${id}.json`);
	}

	private bumpEpoch(id: string): number {
		const next = ++this.globalEpoch;
		if (this.mutationEpoch.has(id)) {
			this.mutationEpoch.delete(id);
		} else if (this.mutationEpoch.size >= this.maxMutationEpochs) {
			let pruned = false;
			for (const key of this.mutationEpoch.keys()) {
				if (!this.index.has(key)) {
					this.mutationEpoch.delete(key);
					pruned = true;
					break;
				}
			}
			if (!pruned) {
				const oldest = this.mutationEpoch.keys().next().value;
				if (oldest !== undefined) this.mutationEpoch.delete(oldest);
			}
		}
		this.mutationEpoch.set(id, next);
		return next;
	}

	private setCachedRecord(
		id: string,
		fingerprint: FileFingerprint,
		chat: ChatConversation,
	): void {
		if (this.recordCache.has(id)) {
			this.recordCache.delete(id);
		} else if (this.recordCache.size >= MAX_CACHED_RECORDS) {
			const oldest = this.recordCache.keys().next().value;
			if (oldest !== undefined) this.recordCache.delete(oldest);
		}
		this.recordCache.set(id, { fingerprint, chat });
	}

	private evict(id: string): void {
		this.index.delete(id);
		this.corrupt.delete(id);
		this.recordCache.delete(id);
	}

	async get(id: string): Promise<ChatConversation> {
		const filePath = this.path(id);
		const epochBefore = this.mutationEpoch.get(id) ?? 0;
		let st: { ino: bigint; mtimeNs: bigint; size: bigint };
		try {
			st = await stat(filePath, { bigint: true });
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				if ((this.mutationEpoch.get(id) ?? 0) === epochBefore) {
					this.evict(id);
				}
				throw new ChatError(404, "Conversation not found.");
			}
			throw err;
		}
		const fingerprint = toFingerprint(st);
		const cached = this.recordCache.get(id);
		if (cached && sameFingerprint(cached.fingerprint, fingerprint)) {
			// Refresh LRU position only when no concurrent mutation occurred
			if ((this.mutationEpoch.get(id) ?? 0) === epochBefore) {
				this.recordCache.delete(id);
				this.recordCache.set(id, cached);
			}
			return normalizeForRead(cached.chat);
		}

		let raw: string;
		try {
			raw = await readFile(filePath, "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				if ((this.mutationEpoch.get(id) ?? 0) === epochBefore) {
					this.evict(id);
				}
				throw new ChatError(404, "Conversation not found.");
			}
			throw err;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			throw new ChatError(500, "Conversation file is unreadable.");
		}
		if (!isValidConversation(parsed)) {
			throw new ChatError(500, "Conversation file is unreadable.");
		}
		if ((this.mutationEpoch.get(id) ?? 0) === epochBefore) {
			this.corrupt.delete(id);
			this.setCachedRecord(id, fingerprint, parsed);
			this.index.set(id, buildIndexEntry(parsed, fingerprint));
		}
		return normalizeForRead(parsed);
	}

	async save(chat: ChatConversation): Promise<void> {
		await mkdir(this.directory, { recursive: true, mode: 0o700 });
		const target = this.path(chat.id);
		const staging = `${target}.${randomUUID()}.tmp`;
		const serialized = JSON.stringify(chat);
		try {
			await writeFile(staging, serialized, {
				mode: 0o600,
				flag: "wx",
			});
			await rename(staging, target);
		} finally {
			await rm(staging, { force: true });
		}
		this.bumpEpoch(chat.id);
		try {
			const st = await stat(target, { bigint: true });
			const fingerprint = toFingerprint(st);
			const snapshot = JSON.parse(serialized) as ChatConversation;
			this.corrupt.delete(chat.id);
			this.setCachedRecord(chat.id, fingerprint, snapshot);
			this.index.set(chat.id, buildIndexEntry(snapshot, fingerprint));
		} catch {
			this.evict(chat.id);
		}
	}

	async remove(id: string): Promise<void> {
		const target = this.path(id);
		await rm(target, { force: true });
		this.bumpEpoch(id);
		this.evict(id);
	}

	private async reconcileIndex(): Promise<void> {
		if (this.reconcilePromise) {
			return this.reconcilePromise;
		}
		const run = this.doReconcileIndex().finally(() => {
			if (this.reconcilePromise === run) {
				this.reconcilePromise = null;
			}
		});
		this.reconcilePromise = run;
		return run;
	}

	private async doReconcileIndex(): Promise<void> {
		const names = await readdir(this.directory).catch(
			(err: NodeJS.ErrnoException) => {
				if (err.code === "ENOENT") return null;
				throw err;
			},
		);
		if (names === null) {
			this.index.clear();
			this.corrupt.clear();
			this.recordCache.clear();
			return;
		}

		const presentIds = new Set<string>();
		const ids: string[] = [];
		for (const name of names) {
			if (!CHAT_FILENAME_PATTERN.test(name)) continue;
			const id = name.slice(0, -5);
			presentIds.add(id);
			ids.push(id);
		}

		for (const id of [...this.index.keys()]) {
			if (!presentIds.has(id)) {
				this.index.delete(id);
				this.recordCache.delete(id);
			}
		}
		for (const id of [...this.corrupt.keys()]) {
			if (!presentIds.has(id)) {
				this.corrupt.delete(id);
			}
		}
		for (const id of [...this.recordCache.keys()]) {
			if (!presentIds.has(id)) {
				this.recordCache.delete(id);
			}
		}

		for (let offset = 0; offset < ids.length; offset += RECONCILE_BATCH_SIZE) {
			const batch = ids.slice(offset, offset + RECONCILE_BATCH_SIZE);
			await Promise.all(batch.map((id) => this.reconcileEntry(id)));
		}
	}

	private async reconcileEntry(id: string): Promise<void> {
		const epochBefore = this.mutationEpoch.get(id) ?? 0;
		const filePath = join(this.directory, `${id}.json`);
		let st: { ino: bigint; mtimeNs: bigint; size: bigint };
		try {
			st = await stat(filePath, { bigint: true });
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				if ((this.mutationEpoch.get(id) ?? 0) === epochBefore) {
					this.evict(id);
				}
				return;
			}
			throw err;
		}
		const fingerprint = toFingerprint(st);
		const existing = this.index.get(id);
		if (existing && sameFingerprint(existing.fingerprint, fingerprint)) {
			return;
		}
		const knownCorrupt = this.corrupt.get(id);
		if (knownCorrupt && sameFingerprint(knownCorrupt, fingerprint)) {
			return;
		}

		let raw: string;
		try {
			raw = await readFile(filePath, "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				if ((this.mutationEpoch.get(id) ?? 0) === epochBefore) {
					this.evict(id);
				}
				return;
			}
			throw err;
		}

		if ((this.mutationEpoch.get(id) ?? 0) !== epochBefore) {
			return;
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch (err) {
			this.index.delete(id);
			this.recordCache.delete(id);
			this.corrupt.set(id, fingerprint);
			this.warn(`Skipping corrupt chat conversation file ${id}.json`, err);
			return;
		}
		if (!isValidConversation(parsed)) {
			this.index.delete(id);
			this.recordCache.delete(id);
			this.corrupt.set(id, fingerprint);
			this.warn(
				`Skipping invalid chat conversation file ${id}.json`,
				"Schema validation failed",
			);
			return;
		}

		if ((this.mutationEpoch.get(id) ?? 0) !== epochBefore) {
			return;
		}

		this.corrupt.delete(id);
		this.index.set(id, buildIndexEntry(parsed, fingerprint));
		if (
			this.recordCache.has(id) ||
			this.recordCache.size < MAX_CACHED_RECORDS
		) {
			this.setCachedRecord(id, fingerprint, parsed);
		}
	}

	async list(
		query = "",
		activeOverlay?: ReadonlyMap<string, ChatConversation>,
	): Promise<ChatSummary[]> {
		await this.reconcileIndex();
		const match = query.trim().toLowerCase();
		const conversations: ChatSummary[] = [];

		for (const [id, entry] of this.index) {
			const live = activeOverlay?.get(id);
			if (live && !live.temporary) {
				if (
					matchesQuery(
						live.title.toLowerCase(),
						live.messages.map(({ text }) => text.toLowerCase()),
						match,
					)
				) {
					conversations.push(toSummary(live));
				}
				continue;
			}
			if (matchesQuery(entry.titleLower, entry.messageTextsLower, match)) {
				conversations.push({ ...entry.summary });
			}
		}

		return conversations.sort(
			(a, b) =>
				Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt,
		);
	}

	async count(): Promise<number> {
		await this.reconcileIndex();
		return this.index.size;
	}

	async fileUses(
		fileId: string,
		activeOverlay?: ReadonlyMap<string, ChatConversation>,
	): Promise<{ id: string; title: string }[]> {
		await this.reconcileIndex();
		const uses: { id: string; title: string }[] = [];
		for (const [id, entry] of this.index) {
			const live = activeOverlay?.get(id);
			if (live && !live.temporary) {
				if (extractFileIds(live).has(fileId)) {
					uses.push({ id: live.id, title: live.title });
				}
				continue;
			}
			if (entry.fileIds.has(fileId)) {
				uses.push({ id: entry.summary.id, title: entry.summary.title });
			}
		}
		return uses;
	}
}

export interface TemporaryChatStoreOptions {
	lifetimeMs?: number;
	now?: () => number;
	onEvict?: (id: string) => void;
}

export class TemporaryChatStore {
	private readonly entries = new Map<
		string,
		{ chat: ChatConversation; timer: NodeJS.Timeout }
	>();
	private readonly lifetimeMs: number;
	private readonly now: () => number;
	private readonly onEvict: ((id: string) => void) | undefined;

	constructor(options?: TemporaryChatStoreOptions) {
		this.lifetimeMs = options?.lifetimeMs ?? TEMPORARY_LIFETIME;
		this.now = options?.now ?? (() => Date.now());
		this.onEvict = options?.onEvict;
	}

	get size(): number {
		return this.entries.size;
	}

	has(id: string): boolean {
		return this.entries.has(id);
	}

	get(id: string): ChatConversation | undefined {
		return this.entries.get(id)?.chat;
	}

	values(): ChatConversation[] {
		return [...this.entries.values()].map(({ chat }) => chat);
	}

	set(chat: ChatConversation, onTimer: () => void): void {
		const previous = this.entries.get(chat.id);
		if (previous) clearTimeout(previous.timer);
		const timer = setTimeout(onTimer, this.lifetimeMs).unref();
		this.entries.set(chat.id, { chat, timer });
	}

	remove(id: string): void {
		const stored = this.entries.get(id);
		if (stored) clearTimeout(stored.timer);
		this.entries.delete(id);
		this.onEvict?.(id);
	}

	expire(isBusy: (id: string) => boolean): void {
		const cutoff = this.now() - this.lifetimeMs;
		for (const [id, { chat }] of this.entries) {
			if (chat.updatedAt <= cutoff && !isBusy(id)) {
				this.remove(id);
			}
		}
	}

	clearTimers(): void {
		for (const { timer } of this.entries.values()) {
			clearTimeout(timer);
		}
	}
}
