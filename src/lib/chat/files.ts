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
import { AsyncMutex, KeyedLock } from "./locks.js";
import {
	extractPdf,
	pdfAvailable,
	pdfOcrAvailable,
	pdfPageTextLimit,
	recognizePdfPage,
	renderPdfPage,
} from "./pdf.js";
import { extractSearchTerms } from "./text-utils.js";
import type {
	ChatDocumentCitation,
	ChatDocumentContext,
	ChatFile,
	ChatFileSelection,
	ChatPageText,
	ChatPinnedDocument,
} from "./types.js";

interface DocumentRecord extends ChatFile {
	owner: string;
	text: string[];
	ocrPages?: number[];
}

interface FileFingerprint {
	ino: bigint;
	mtimeNs: bigint;
	size: bigint;
}

interface FileIndexEntry {
	fingerprint: FileFingerprint;
	record: DocumentRecord;
	nameLower: string;
	pagesLower: string[];
}

export interface ChatFilesOptions {
	warn?: (message: string, detail?: unknown) => void;
	maxMutationEpochs?: number;
}

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_TEMP_BYTES = 32 * 1024 * 1024;
const MAX_FILES = 100;
const DEFAULT_MAX_MUTATION_EPOCHS = 1024;
const RECONCILE_BATCH_SIZE = 16;
const FILE_ID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const FILE_DIR_PATTERN = /^[a-f0-9-]{36}$/;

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

function cloneRecord(record: DocumentRecord): DocumentRecord {
	return {
		...record,
		text: [...record.text],
		...(record.ocrPages && { ocrPages: [...record.ocrPages] }),
	};
}

function buildFileIndexEntry(
	record: DocumentRecord,
	fingerprint: FileFingerprint,
): FileIndexEntry {
	return {
		fingerprint,
		record: cloneRecord(record),
		nameLower: record.name.toLowerCase(),
		pagesLower: record.text.map((page) => page.toLowerCase()),
	};
}

function isValidDocumentRecord(value: unknown): value is DocumentRecord {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return false;
	}
	const record = value as Record<string, unknown>;
	return (
		typeof record["id"] === "string" &&
		FILE_ID_PATTERN.test(record["id"]) &&
		typeof record["owner"] === "string" &&
		typeof record["name"] === "string" &&
		typeof record["size"] === "number" &&
		Number.isFinite(record["size"]) &&
		typeof record["pages"] === "number" &&
		Number.isInteger(record["pages"]) &&
		typeof record["textPages"] === "number" &&
		Number.isInteger(record["textPages"]) &&
		typeof record["saved"] === "boolean" &&
		typeof record["temporary"] === "boolean" &&
		Array.isArray(record["text"])
	);
}

export class ChatFiles {
	private readonly temporary = new Map<
		string,
		{ record: DocumentRecord; bytes: Buffer }
	>();
	private readonly fileLocks = new KeyedLock<string>();
	private readonly quotaLock = new AsyncMutex();
	private readonly fileIndex = new Map<string, FileIndexEntry>();
	private readonly corrupt = new Map<string, FileFingerprint>();
	private readonly mutationEpoch = new Map<string, number>();
	private globalEpoch = 0;
	private readonly maxMutationEpochs: number;
	private reconcilePromise: Promise<void> | null = null;
	private readonly warn: (message: string, detail?: unknown) => void;

	constructor(
		private readonly directory: string,
		options?: ChatFilesOptions,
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

	get enabled() {
		return pdfAvailable();
	}

	get ocrEnabled() {
		return pdfOcrAvailable();
	}

	private bumpEpoch(id: string): number {
		const next = ++this.globalEpoch;
		if (this.mutationEpoch.has(id)) {
			this.mutationEpoch.delete(id);
		} else if (this.mutationEpoch.size >= this.maxMutationEpochs) {
			let pruned = false;
			for (const key of this.mutationEpoch.keys()) {
				if (!this.fileIndex.has(key)) {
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

	private evict(id: string): void {
		this.fileIndex.delete(id);
		this.corrupt.delete(id);
	}

	private async writeMetadata(record: DocumentRecord) {
		const folder = this.path(record.id);
		const target = join(folder, "metadata.json");
		const staging = join(folder, `.metadata-${randomUUID()}`);
		const serialized = JSON.stringify(record);
		try {
			await writeFile(staging, serialized, { mode: 0o600 });
			await rename(staging, target);
		} finally {
			await rm(staging, { force: true });
		}
		this.bumpEpoch(record.id);
		try {
			const st = await stat(target, { bigint: true });
			this.corrupt.delete(record.id);
			this.fileIndex.set(
				record.id,
				buildFileIndexEntry(record, toFingerprint(st)),
			);
		} catch {
			this.evict(record.id);
		}
	}

	private path(id: string) {
		if (!FILE_ID_PATTERN.test(id)) throw new ChatError(404, "PDF not found.");
		return join(this.directory, id);
	}

	private async record(id: string): Promise<DocumentRecord> {
		const temporary = this.temporary.get(id);
		if (temporary) return cloneRecord(temporary.record);
		const metadataPath = join(this.path(id), "metadata.json");
		const epochBefore = this.mutationEpoch.get(id) ?? 0;
		let st: { ino: bigint; mtimeNs: bigint; size: bigint };
		try {
			st = await stat(metadataPath, { bigint: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				if ((this.mutationEpoch.get(id) ?? 0) === epochBefore) {
					this.evict(id);
				}
				throw new ChatError(404, "PDF not found.");
			}
			throw error;
		}
		const fingerprint = toFingerprint(st);
		const cached = this.fileIndex.get(id);
		if (cached && sameFingerprint(cached.fingerprint, fingerprint)) {
			return cloneRecord(cached.record);
		}

		let raw: string;
		try {
			raw = await readFile(metadataPath, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				if ((this.mutationEpoch.get(id) ?? 0) === epochBefore) {
					this.evict(id);
				}
				throw new ChatError(404, "PDF not found.");
			}
			throw error;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			throw new ChatError(500, "PDF metadata is unreadable.");
		}
		if (!isValidDocumentRecord(parsed)) {
			throw new ChatError(500, "PDF metadata is unreadable.");
		}
		if ((this.mutationEpoch.get(id) ?? 0) === epochBefore) {
			this.corrupt.delete(id);
			this.fileIndex.set(id, buildFileIndexEntry(parsed, fingerprint));
		}
		return cloneRecord(parsed);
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
			(error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return null;
				throw error;
			},
		);
		if (names === null) {
			this.fileIndex.clear();
			this.corrupt.clear();
			return;
		}

		const presentIds = new Set<string>();
		const ids: string[] = [];
		for (const name of names) {
			if (!FILE_DIR_PATTERN.test(name)) continue;
			presentIds.add(name);
			ids.push(name);
		}

		for (const id of [...this.fileIndex.keys()]) {
			if (!presentIds.has(id)) {
				this.fileIndex.delete(id);
			}
		}
		for (const id of [...this.corrupt.keys()]) {
			if (!presentIds.has(id)) {
				this.corrupt.delete(id);
			}
		}

		for (let offset = 0; offset < ids.length; offset += RECONCILE_BATCH_SIZE) {
			const batch = ids.slice(offset, offset + RECONCILE_BATCH_SIZE);
			await Promise.all(batch.map((id) => this.reconcileEntry(id)));
		}
	}

	private async reconcileEntry(id: string): Promise<void> {
		const epochBefore = this.mutationEpoch.get(id) ?? 0;
		const metadataPath = join(this.directory, id, "metadata.json");
		let st: { ino: bigint; mtimeNs: bigint; size: bigint };
		try {
			st = await stat(metadataPath, { bigint: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				if ((this.mutationEpoch.get(id) ?? 0) === epochBefore) {
					this.evict(id);
				}
				return;
			}
			throw error;
		}
		const fingerprint = toFingerprint(st);
		const existing = this.fileIndex.get(id);
		if (existing && sameFingerprint(existing.fingerprint, fingerprint)) {
			return;
		}
		const knownCorrupt = this.corrupt.get(id);
		if (knownCorrupt && sameFingerprint(knownCorrupt, fingerprint)) {
			return;
		}

		let raw: string;
		try {
			raw = await readFile(metadataPath, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				if ((this.mutationEpoch.get(id) ?? 0) === epochBefore) {
					this.evict(id);
				}
				return;
			}
			throw error;
		}

		if ((this.mutationEpoch.get(id) ?? 0) !== epochBefore) {
			return;
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch (error) {
			this.fileIndex.delete(id);
			this.corrupt.set(id, fingerprint);
			this.warn(
				`Skipping corrupt PDF metadata file ${id}/metadata.json`,
				error,
			);
			return;
		}
		if (!isValidDocumentRecord(parsed)) {
			this.fileIndex.delete(id);
			this.corrupt.set(id, fingerprint);
			this.warn(
				`Skipping invalid PDF metadata file ${id}/metadata.json`,
				"Schema validation failed",
			);
			return;
		}

		if ((this.mutationEpoch.get(id) ?? 0) !== epochBefore) {
			return;
		}

		this.corrupt.delete(id);
		this.fileIndex.set(id, buildFileIndexEntry(parsed, fingerprint));
	}

	private summary({
		id,
		name,
		size,
		createdAt,
		pages,
		textPages,
		saved,
		temporary,
		autoDelete,
	}: DocumentRecord): ChatFile {
		return {
			id,
			name,
			size,
			pages,
			textPages,
			saved,
			temporary,
			...(createdAt !== undefined && { createdAt }),
			...(autoDelete === true && { autoDelete: true }),
		};
	}

	private checkQuota(temporary: boolean, incomingSize: number): void {
		const records = temporary
			? [...this.temporary.values()].map(({ record }) => record)
			: [...this.fileIndex.values()].map(({ record }) => record);
		const used = records.reduce((bytes, file) => bytes + file.size, 0);
		if (
			records.length >= MAX_FILES ||
			used + incomingSize > (temporary ? MAX_TEMP_BYTES : MAX_TOTAL_BYTES)
		) {
			throw new ChatError(
				429,
				"File storage is full. Delete files before uploading more.",
			);
		}
	}

	async upload(
		owner: string,
		name: string,
		data: Buffer,
		temporary: boolean,
	): Promise<ChatFile> {
		if (!this.enabled)
			throw new ChatError(503, "PDF tools are unavailable on this server.");
		if (!data.length || data.length > MAX_FILE_BYTES)
			throw new ChatError(413, "Choose a PDF of up to 10 MB.");

		// Fast-path quota pre-check before spending CPU on PDF text extraction
		if (!temporary) {
			await this.reconcileIndex();
		}
		this.checkQuota(temporary, data.length);

		// Run PDF extraction unlocked so concurrent reads/uploads are not blocked
		const text = await extractPdf(data);

		return this.quotaLock.withLock(async () => {
			if (!temporary) {
				await this.reconcileIndex();
			}
			this.checkQuota(temporary, data.length);

			const record: DocumentRecord = {
				id: randomUUID(),
				owner,
				name: cleanName(name),
				size: data.length,
				createdAt: Date.now(),
				pages: text.length,
				textPages: text.filter(Boolean).length,
				saved: false,
				temporary,
				text,
			};
			if (temporary) {
				this.temporary.set(record.id, { record, bytes: data });
			} else {
				await mkdir(this.directory, { recursive: true, mode: 0o700 });
				const staging = join(this.directory, `.upload-${record.id}`);
				const targetDir = this.path(record.id);
				await mkdir(staging, { mode: 0o700 });
				try {
					await writeFile(join(staging, "original.pdf"), data, { mode: 0o600 });
					await writeFile(
						join(staging, "metadata.json"),
						JSON.stringify(record),
						{ mode: 0o600 },
					);
					await rename(staging, targetDir);
				} finally {
					await rm(staging, { recursive: true, force: true });
				}
				this.bumpEpoch(record.id);
				try {
					const st = await stat(join(targetDir, "metadata.json"), {
						bigint: true,
					});
					this.corrupt.delete(record.id);
					this.fileIndex.set(
						record.id,
						buildFileIndexEntry(record, toFingerprint(st)),
					);
				} catch {
					this.evict(record.id);
				}
			}
			return this.summary(record);
		});
	}

	async list(query: string, owner?: string, all = false) {
		const test = query.toLowerCase().trim();
		await this.reconcileIndex();
		const entries = [...this.fileIndex.values()];
		return entries
			.filter(({ record }) => all || record.saved || record.owner === owner)
			.filter(
				({ nameLower, pagesLower }) =>
					!test ||
					nameLower.includes(test) ||
					pagesLower.some((page) => page.includes(test)),
			)
			.sort((a, b) => (b.record.createdAt ?? 0) - (a.record.createdAt ?? 0))
			.map(({ record }) => this.summary(record));
	}

	async retained(
		documents: ChatDocumentContext[],
	): Promise<ChatDocumentContext[]> {
		const present = await Promise.all(
			documents.map(async (document) => {
				try {
					await this.record(document.id);
					return document;
				} catch (error) {
					if (!(error instanceof ChatError) || error.status !== 404)
						throw error;
					return undefined;
				}
			}),
		);
		return present.filter((document) => document !== undefined);
	}

	async details(id: string) {
		return this.summary(await this.record(id));
	}

	async ownedNonLibraryIds(owner: string): Promise<string[]> {
		await this.reconcileIndex();
		const ids: string[] = [];
		for (const { record } of this.fileIndex.values()) {
			if (!record.saved && !record.temporary && record.owner === owner) {
				ids.push(record.id);
			}
		}
		return ids;
	}

	async update(
		id: string,
		changes: { name?: string; saved?: boolean; autoDelete?: boolean },
	) {
		return this.fileLocks.withLock(id, async () => {
			const file = await this.record(id);
			if (file.temporary)
				throw new ChatError(403, "Temporary files stay in this chat.");
			const updated: DocumentRecord = {
				...file,
				...changes,
				...(changes.name !== undefined && { name: cleanName(changes.name) }),
			};
			if (updated.autoDelete === false) {
				delete updated.autoDelete;
			}
			await this.writeMetadata(updated);
			return this.summary(updated);
		});
	}

	async remove(id: string) {
		return this.fileLocks.withLock(id, () =>
			this.quotaLock.withLock(async () => {
				const file = await this.record(id);
				if (file.temporary) {
					this.temporary.delete(id);
				} else {
					await rm(this.path(id), { recursive: true, force: true });
					this.bumpEpoch(id);
					this.evict(id);
				}
			}),
		);
	}

	dropTemporary(owner: string) {
		for (const [id, { record }] of this.temporary) {
			if (record.owner === owner) this.temporary.delete(id);
		}
	}

	async content(id: string) {
		const record = await this.record(id);
		const bytes =
			this.temporary.get(id)?.bytes ??
			(await readFile(join(this.path(id), "original.pdf")));
		return { file: this.summary(record), bytes };
	}

	async page(id: string, page: number) {
		const { file, bytes } = await this.content(id);
		if (!Number.isInteger(page) || page < 1 || page > file.pages)
			throw new ChatError(404, "Page not found.");
		return renderPdfPage(bytes, page);
	}

	async readPageText(
		id: string,
		page: number,
		chatId?: string,
	): Promise<ChatPageText> {
		const prepared = await this.fileLocks.withLock(id, async () => {
			const record = await this.record(id);
			if (record.temporary && record.owner !== chatId)
				throw new ChatError(
					403,
					"Temporary files stay in their original chat.",
				);
			if (!Number.isInteger(page) || page < 1 || page > record.pages)
				throw new ChatError(404, "Page not found.");
			const existing = record.text[page - 1];
			if (existing) {
				return {
					done: true as const,
					result: {
						file: this.summary(record),
						page,
						text: existing,
						source: (record.ocrPages?.includes(page) ? "ocr" : "native") as
							| "ocr"
							| "native",
					},
				};
			}
			const transient = this.temporary.get(id);
			const bytes =
				transient?.bytes ??
				(await readFile(join(this.path(id), "original.pdf")));
			return {
				done: false as const,
				transient,
				bytes,
				pageCount: record.pages,
			};
		});

		if (prepared.done) {
			return prepared.result;
		}

		// Run OCR unlocked so other files/reads are never stalled by 15s Tesseract runs
		const text = (await recognizePdfPage(prepared.bytes, page)).slice(
			0,
			pdfPageTextLimit(prepared.pageCount),
		);

		return this.fileLocks.withLock(id, async () => {
			if (prepared.transient) {
				const currentTemp = this.temporary.get(id);
				if (currentTemp !== prepared.transient) {
					throw new ChatError(404, "Temporary PDF expired.");
				}
			}
			const current = await this.record(id);
			const existing = current.text[page - 1];
			if (existing) {
				return {
					file: this.summary(current),
					page,
					text: existing,
					source: current.ocrPages?.includes(page) ? "ocr" : "native",
				};
			}
			const pages = [...current.text];
			pages[page - 1] = text;
			const ocrPages = current.ocrPages?.includes(page)
				? [...current.ocrPages]
				: [...(current.ocrPages ?? []), page];
			const updated: DocumentRecord = {
				...current,
				text: pages,
				textPages: pages.filter(Boolean).length,
				ocrPages,
			};
			if (prepared.transient) {
				this.temporary.set(id, { record: updated, bytes: prepared.bytes });
			} else {
				await this.writeMetadata(updated);
			}
			return { file: this.summary(updated), page, text, source: "ocr" };
		});
	}

	async context(
		owner: string,
		temporary: boolean,
		selections: ChatFileSelection[],
		query: string,
	): Promise<ChatDocumentContext[]> {
		return Promise.all(
			selections.map(async (selection) => {
				const record = await this.record(selection.id);
				if (record.owner !== owner && (!record.saved || temporary))
					throw new ChatError(
						403,
						"This PDF is unavailable in the selected chat.",
					);
				const pages = choosePages(record, selection.pages, query);
				if (!pages.length)
					throw new ChatError(
						422,
						"No text is available for the selected pages. Open a page and choose Read text from this page.",
					);
				return { id: record.id, name: record.name, pages };
			}),
		);
	}
}

function cleanName(name: string) {
	const base = (name.split(/[\\/]/).at(-1) || "Document.pdf")
		.replace(/[\p{Cc}\p{Cf}]/gu, "")
		.trim()
		.slice(0, 120);
	return base || "Document.pdf";
}

const PDF_EXCERPT_WINDOW = 2_200;
const MAX_HITS_PER_TERM = 40;

function snapWindowStart(
	text: string,
	rawStart: number,
	maxStart: number,
): number {
	if (rawStart <= 0) return 0;
	if (/\s/.test(text[rawStart - 1] ?? "")) return rawStart;
	const searchEnd = Math.min(maxStart, rawStart + 80);
	for (let i = rawStart; i < searchEnd; i++) {
		if (text[i] === "\n") return i + 1;
	}
	for (let i = rawStart; i < searchEnd; i++) {
		const ch = text[i];
		if (ch === " " || ch === "\t") return i + 1;
	}
	return rawStart;
}

function snapWindowEnd(text: string, rawEnd: number, minEnd: number): number {
	if (rawEnd >= text.length) return text.length;
	if (/\s/.test(text[rawEnd] ?? "")) return rawEnd;
	const searchStart = Math.max(minEnd, rawEnd - 120);
	for (let i = rawEnd; i > searchStart; i--) {
		if (text[i - 1] === "\n") return i - 1;
	}
	for (let i = rawEnd; i > searchStart; i--) {
		const ch = text[i - 1];
		if (ch === " " || ch === "\t") return i - 1;
	}
	return rawEnd;
}

function selectBestDensityExcerpt(
	text: string,
	lower: string,
	terms: readonly string[],
	idf: ReadonlyMap<string, number>,
): { excerpt: string; score: number } {
	if (text.length <= PDF_EXCERPT_WINDOW) {
		let score = 0;
		for (const term of terms) {
			let pos = lower.indexOf(term);
			if (pos < 0) continue;
			let count = 0;
			while (pos >= 0 && count < MAX_HITS_PER_TERM) {
				count++;
				pos = lower.indexOf(term, pos + term.length);
			}
			score += (idf.get(term) ?? 1) * (1 + Math.log(1 + count));
		}
		return { excerpt: text, score };
	}

	const hits: Array<{
		pos: number;
		end: number;
		term: string;
		weight: number;
	}> = [];
	let fullPageCoverage = 0;
	for (const term of terms) {
		const weight = idf.get(term) ?? 1;
		let pos = lower.indexOf(term);
		if (pos < 0) continue;
		fullPageCoverage += weight * 0.15;
		let count = 0;
		while (pos >= 0 && count < MAX_HITS_PER_TERM) {
			hits.push({ pos, end: pos + term.length, term, weight });
			count++;
			pos = lower.indexOf(term, pos + term.length);
		}
	}

	if (hits.length === 0) {
		const end = snapWindowEnd(text, PDF_EXCERPT_WINDOW, 0);
		return { excerpt: text.slice(0, end), score: 0 };
	}

	hits.sort((a, b) => a.pos - b.pos);

	// Best-density 2,200-char sliding window over sorted term occurrences.
	const termCounts = new Map<string, number>();
	let windowWeight = 0;
	let bestScore = -1;
	let bestLeft = 0;
	let bestRight = 0;
	let left = 0;

	for (let right = 0; right < hits.length; right++) {
		const rh = hits[right];
		if (!rh) continue;
		windowWeight += rh.weight;
		termCounts.set(rh.term, (termCounts.get(rh.term) ?? 0) + 1);

		while (
			left < right &&
			rh.end - (hits[left]?.pos ?? 0) > PDF_EXCERPT_WINDOW - 40
		) {
			const lh = hits[left];
			if (lh) {
				windowWeight -= lh.weight;
				const next = (termCounts.get(lh.term) ?? 1) - 1;
				if (next <= 0) termCounts.delete(lh.term);
				else termCounts.set(lh.term, next);
			}
			left++;
		}

		const candidateScore = windowWeight + termCounts.size * 1.5;
		if (candidateScore > bestScore) {
			bestScore = candidateScore;
			bestLeft = left;
			bestRight = right;
		}
	}

	const clusterStart = hits[bestLeft]?.pos ?? 0;
	const clusterEnd = hits[bestRight]?.end ?? clusterStart;
	const clusterSpan = Math.max(0, clusterEnd - clusterStart);
	const slack = Math.max(0, PDF_EXCERPT_WINDOW - clusterSpan);
	const leadPad = Math.min(280, Math.floor(slack / 3));
	const rawStart = Math.max(
		0,
		Math.min(text.length - PDF_EXCERPT_WINDOW, clusterStart - leadPad),
	);
	const start = snapWindowStart(text, rawStart, clusterStart);
	const rawEnd = Math.min(text.length, start + PDF_EXCERPT_WINDOW);
	const end = snapWindowEnd(text, rawEnd, Math.min(rawEnd, clusterEnd));

	return {
		excerpt: text.slice(start, end),
		score: bestScore + fullPageCoverage,
	};
}

function choosePages(
	record: DocumentRecord,
	selected: number[] | undefined,
	query: string,
) {
	if (selected?.some((page) => page < 1 || page > record.pages))
		throw new ChatError(400, "A selected PDF page is out of range.");
	if (selected?.some((page) => !record.text[page - 1]))
		throw new ChatError(
			422,
			"A selected page has no text yet. Open it and choose Read text from this page.",
		);

	const terms = [...extractSearchTerms(query, 24_000)].slice(0, 32);
	const nonEmptyLower = record.text
		.filter((t) => Boolean(t))
		.map((t) => t.toLowerCase());
	const pageCount = Math.max(1, nonEmptyLower.length);
	const idf = new Map<string, number>();
	for (const term of terms) {
		let df = 0;
		for (const pageLower of nonEmptyLower) {
			if (pageLower.includes(term)) df++;
		}
		idf.set(term, Math.log(1 + pageCount / (1 + df)) + 0.5);
	}

	const pages = record.text.flatMap((text, index) => {
		const page = index + 1;
		if (!text || (selected && !selected.includes(page))) return [];
		const lower = text.toLowerCase();
		const { excerpt, score } = selectBestDensityExcerpt(
			text,
			lower,
			terms,
			idf,
		);
		return [{ page, excerpt, score }];
	});
	if (!selected) {
		pages.sort((a, b) => b.score - a.score || a.page - b.page);
	}
	return pages
		.slice(0, selected ? 8 : 4)
		.sort((a, b) => a.page - b.page)
		.map(({ page, excerpt }) => ({ page, excerpt }));
}

export function documentCitations(
	reply: string,
	documents: ChatDocumentContext[],
	pinnedDocuments: readonly ChatPinnedDocument[] = [],
): ChatDocumentCitation[] {
	const seen = new Set<string>();
	const citations: ChatDocumentCitation[] = [];
	for (const match of reply.matchAll(/\[([DP])(\d+):p(\d+)\]/gi)) {
		const kind = match[1]?.toUpperCase();
		const list = kind === "P" ? pinnedDocuments : documents;
		const document = list[Number(match[2]) - 1];
		const excerpt = document?.pages.find(
			({ page }) => page === Number(match[3]),
		);
		if (!document || !excerpt) continue;
		const key = `${document.id}:${excerpt.page}`;
		if (seen.has(key)) continue;
		seen.add(key);
		citations.push({ id: document.id, name: document.name, ...excerpt });
	}
	return citations;
}
