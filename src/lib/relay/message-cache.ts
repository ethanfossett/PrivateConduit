// ─── Per-Session Message Cache ───────────────────────────────────────────────
// Records every translated event per session in real-time (memory + JSONL file),
// replays on session switch through existing client handlers.
//
// Modeled after claude-relay's doSendAndRecord + appendToSessionFile pattern:
//   - Record synchronously before broadcast (identical to claude-relay)
//   - Append-only JSONL files (crash-safe, O(1) per event)
//   - Fallback chain: memory → file → null (caller uses REST API)

import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { isValidSessionId } from "../server/path-containment.js";
import type { RelayMessage } from "../types.js";
import { repairColdSession } from "./cold-cache-repair.js";

/** Maximum events per session before eviction. */
const MAX_EVENTS = 5000;

/** After eviction, keep this fraction of events (newest). */
const KEEP_RATIO = 0.8;

/** Default disk retention TTL for `.jsonl` session cache files (14 days). */
const DEFAULT_TTL_MS = 14 * 24 * 60 * 60 * 1000;

// ─── Types ───────────────────────────────────────────────────────────────────

export interface FileOpResult {
	ok: boolean;
	error?: string;
}

export interface MessageCacheOptions {
	/** Maximum number of sessions kept resident in RAM (LRU-evicted to disk). Default: 32. */
	maxMemorySessions?: number;
	/** Disk retention TTL in milliseconds for `.jsonl` files (0 disables TTL pruning). Default: 14 days. */
	ttlMs?: number;
}

interface SessionCache {
	events: RelayMessage[];
	approxBytes: number;
	lastAccessedAt: number;
	/**
	 * True when this RAM entry was recreated for a session that already has
	 * older events stored on disk (e.g. after RAM LRU eviction). `getEvents()`
	 * hydrates and prepends the disk prefix before serving.
	 */
	partial?: boolean;
}

// ─── MessageCache ────────────────────────────────────────────────────────────

export class MessageCache {
	private static readonly DEFAULT_MAX_MEMORY_SESSIONS = 32;
	private static readonly MAX_META_ENTRIES = 2_000;

	private readonly sessions = new Map<string, SessionCache>();
	private readonly diskBackedSessions = new Set<string>();
	private readonly inFlightLoads = new Map<
		string,
		Promise<RelayMessage[] | null>
	>();
	private readonly inFlightLiveAppends = new Map<string, RelayMessage[]>();
	private readonly removeEpoch = new Map<string, number>();
	private readonly cacheDir: string;
	private readonly maxMemorySessions: number;
	private readonly ttlMs: number;
	private tmpSeq = 0;

	constructor(cacheDir: string, options?: MessageCacheOptions) {
		this.cacheDir = cacheDir;
		const cap =
			options?.maxMemorySessions ?? MessageCache.DEFAULT_MAX_MEMORY_SESSIONS;
		this.maxMemorySessions = Math.max(1, Math.floor(cap));
		this.ttlMs =
			options?.ttlMs !== undefined
				? Math.max(0, options.ttlMs)
				: DEFAULT_TTL_MS;
		mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
	}

	private assertValidSessionId(sessionId: string): void {
		if (!isValidSessionId(sessionId)) {
			throw new Error(`Invalid session ID: ${JSON.stringify(sessionId)}`);
		}
	}

	// ── Recording (real-time, identical to doSendAndRecord) ────────────

	/**
	 * Append event to memory + file. Called synchronously before broadcast.
	 * Identical to claude-relay's doSendAndRecord pattern.
	 * Evicts oldest events when MAX_EVENTS is exceeded.
	 */
	recordEvent(sessionId: string, event: RelayMessage): void {
		this.assertValidSessionId(sessionId);
		const session = this.ensureSession(sessionId);
		session.events.push(event);
		const liveDuringLoad = this.inFlightLiveAppends.get(sessionId);
		if (liveDuringLoad) {
			liveDuringLoad.push(event);
		}

		// Serialize once — reuse for both byte tracking and file append
		const serialized = JSON.stringify(event);
		session.approxBytes += serialized.length * 2;
		session.lastAccessedAt = Date.now();

		this.appendToFileSerialized(sessionId, serialized);

		// Evict oldest events when over limit (never rewrite a partial RAM entry
		// over a full disk history — wait until full hydration).
		if (!session.partial && session.events.length > MAX_EVENTS) {
			const keepCount = Math.floor(MAX_EVENTS * KEEP_RATIO);
			const evicted = session.events.length - keepCount;
			session.events = session.events.slice(-keepCount);
			// Approximate: reduce bytes proportionally to evicted fraction
			session.approxBytes = Math.floor(
				session.approxBytes * (keepCount / (keepCount + evicted)),
			);
			this.rewriteFile(sessionId, session.events);
		}
	}

	// ── Serving (fallback chain) ───────────────────────────────────────

	/**
	 * Get raw events for a session. Fallback chain:
	 *   1. Complete in-memory events → return if found
	 *   2. Deduplicated load from JSONL file on disk (hydrating disk prefix for
	 *      LRU-evicted partial entries and merging any concurrent live appends)
	 *   3. Return null → caller fetches from OpenCode REST API
	 */
	async getEvents(sessionId: string): Promise<RelayMessage[] | null> {
		this.assertValidSessionId(sessionId);

		// 0. Join any in-flight disk load for this session
		const inFlight = this.inFlightLoads.get(sessionId);
		if (inFlight) {
			return inFlight;
		}

		// 1. Complete in-memory hit
		const session = this.sessions.get(sessionId);
		if (session && !session.partial && session.events.length > 0) {
			this.touchSession(sessionId, session);
			return session.events;
		}

		// 2. Hydrate from disk while preserving any pre-read and in-flight live appends.
		// Flush pending appends for this session first so disk has all pre-read
		// events; while `inFlightLoads.has(sessionId)`, periodic `flushSync()`
		// skips this session and `recordEvent()` captures concurrent appends in
		// `liveDuringLoad`, which is merged cleanly once disk I/O resolves.
		this.flushSessionSync(sessionId);
		const epochBefore = this.removeEpoch.get(sessionId) ?? 0;
		const liveDuringLoad: RelayMessage[] = [];
		this.inFlightLiveAppends.set(sessionId, liveDuringLoad);

		let loadPromise!: Promise<RelayMessage[] | null>;
		loadPromise = (async (): Promise<RelayMessage[] | null> => {
			try {
				const loaded = await this.loadFromFile(sessionId);
				const epochAfter = this.removeEpoch.get(sessionId) ?? 0;
				const currentLive = this.sessions.get(sessionId);

				if (epochAfter !== epochBefore) {
					// Session was explicitly removed while loading — never resurrect disk data.
					if (currentLive && currentLive.events.length > 0) {
						this.touchSession(sessionId, currentLive);
						return currentLive.events;
					}
					return null;
				}

				const diskEvents = loaded?.events ?? [];
				let mergedEvents: RelayMessage[];
				if (diskEvents.length > 0 && liveDuringLoad.length > 0) {
					mergedEvents = [...diskEvents, ...liveDuringLoad];
				} else if (diskEvents.length > 0) {
					mergedEvents = diskEvents;
				} else if (currentLive && currentLive.events.length > 0) {
					mergedEvents = currentLive.events;
				} else {
					return null;
				}

				if (mergedEvents.length > MAX_EVENTS) {
					const keepCount = Math.floor(MAX_EVENTS * KEEP_RATIO);
					mergedEvents = mergedEvents.slice(-keepCount);
				}

				let approxBytes = loaded?.approxBytes ?? 0;
				if (diskEvents.length === 0) {
					approxBytes = currentLive?.approxBytes ?? 0;
				} else if (
					liveDuringLoad.length > 0 ||
					mergedEvents.length !== diskEvents.length
				) {
					approxBytes = mergedEvents.reduce(
						(sum, e) => sum + JSON.stringify(e).length * 2,
						0,
					);
				}

				const hydrated: SessionCache = {
					events: mergedEvents,
					approxBytes,
					lastAccessedAt: Date.now(),
					partial: false,
				};
				this.sessions.set(sessionId, hydrated);
				this.diskBackedSessions.add(sessionId);
				this.evictMemoryIfNeeded(sessionId);
				return hydrated.events;
			} finally {
				if (this.inFlightLiveAppends.get(sessionId) === liveDuringLoad) {
					this.inFlightLiveAppends.delete(sessionId);
				}
				if (this.inFlightLoads.get(sessionId) === loadPromise) {
					this.inFlightLoads.delete(sessionId);
				}
			}
		})();

		this.inFlightLoads.set(sessionId, loadPromise);
		return loadPromise;
	}

	// ── Lifecycle ──────────────────────────────────────────────────────

	/**
	 * Load the most-recently-modified .jsonl files into memory (up to
	 * maxMemorySessions). Older .jsonl files remain on disk and are lazy-loaded
	 * automatically on demand by getEvents(). Called once on startup.
	 */
	async loadFromDisk(): Promise<void> {
		let files: string[];
		try {
			files = await readdir(this.cacheDir);
		} catch {
			return;
		}

		const now = Date.now();
		const candidates: Array<{ sessionId: string; mtimeMs: number }> = [];
		for (const file of files) {
			if (!file.endsWith(".jsonl")) continue;
			const sessionId = file.slice(0, -6); // Remove ".jsonl"
			if (!isValidSessionId(sessionId)) continue;
			try {
				const st = await stat(join(this.cacheDir, file));
				if (this.ttlMs > 0 && now - st.mtimeMs > this.ttlMs) {
					try {
						unlinkSync(join(this.cacheDir, file));
					} catch {
						// Best-effort expired file cleanup
					}
					this.openCodeUpdatedAt.delete(sessionId);
					this.diskBackedSessions.delete(sessionId);
					continue;
				}
				this.diskBackedSessions.add(sessionId);
				candidates.push({ sessionId, mtimeMs: st.mtimeMs });
			} catch {
				// File vanished or unreadable — skip
			}
		}

		// Keep only the newest maxMemorySessions files in RAM; older files remain
		// on disk and will be lazy-loaded on demand by getEvents().
		candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
		const toLoad = candidates.slice(0, this.maxMemorySessions);
		// Insert oldest-first so Map iteration order reflects recency (newest last)
		for (let i = toLoad.length - 1; i >= 0; i--) {
			// biome-ignore lint/style/noNonNullAssertion: index within bounds
			const { sessionId, mtimeMs } = toLoad[i]!;
			if (this.sessions.has(sessionId) || this.inFlightLoads.has(sessionId)) {
				continue;
			}
			const loaded = await this.loadFromFile(sessionId);
			if (
				loaded &&
				loaded.events.length > 0 &&
				!this.sessions.has(sessionId) &&
				!this.inFlightLoads.has(sessionId)
			) {
				loaded.lastAccessedAt = mtimeMs;
				this.sessions.set(sessionId, loaded);
			}
		}
		this.evictMemoryIfNeeded();
	}

	/**
	 * Prune `.jsonl` cache files on disk whose `mtimeMs` is older than `ttlMs`.
	 * Returns the list of pruned session IDs.
	 */
	async pruneExpired(nowMs = Date.now()): Promise<string[]> {
		if (this.ttlMs <= 0) return [];
		let files: string[];
		try {
			files = await readdir(this.cacheDir);
		} catch {
			return [];
		}

		const pruned: string[] = [];
		for (const file of files) {
			if (!file.endsWith(".jsonl")) continue;
			const sessionId = file.slice(0, -6);
			if (!isValidSessionId(sessionId)) continue;
			if (this.inFlightLoads.has(sessionId)) continue;
			try {
				const st = await stat(join(this.cacheDir, file));
				const mem = this.sessions.get(sessionId);
				const lastActivity = Math.max(st.mtimeMs, mem?.lastAccessedAt ?? 0);
				if (nowMs - lastActivity > this.ttlMs) {
					this.remove(sessionId);
					pruned.push(sessionId);
				}
			} catch {
				// Vanished or unreadable — skip
			}
		}
		return pruned;
	}

	/**
	 * Prune `.jsonl` cache files and metadata entries for sessions that no longer
	 * exist upstream. Returns the list of pruned orphan session IDs.
	 */
	async pruneOrphans(
		knownSessionIds: ReadonlySet<string> | readonly string[],
	): Promise<string[]> {
		const known =
			knownSessionIds instanceof Set
				? knownSessionIds
				: new Set(knownSessionIds);
		const orphanIds = new Set<string>();

		try {
			const files = await readdir(this.cacheDir);
			for (const file of files) {
				if (!file.endsWith(".jsonl")) continue;
				const sessionId = file.slice(0, -6);
				if (!isValidSessionId(sessionId)) continue;
				if (!known.has(sessionId) && !this.inFlightLoads.has(sessionId)) {
					orphanIds.add(sessionId);
				}
			}
		} catch {
			// Directory unreadable — still check metadata below
		}

		for (const sessionId of this.openCodeUpdatedAt.keys()) {
			if (!known.has(sessionId) && !this.inFlightLoads.has(sessionId)) {
				orphanIds.add(sessionId);
			}
		}

		const pruned: string[] = [];
		for (const sessionId of orphanIds) {
			this.remove(sessionId);
			pruned.push(sessionId);
		}
		return pruned;
	}

	/**
	 * Repair all sessions loaded from disk by removing incomplete assistant turns.
	 * Called once after loadFromDisk() during relay startup.
	 *
	 * Uses the existing rewriteFile() and flush() mechanisms — no direct I/O.
	 */
	async repairColdSessions(): Promise<void> {
		let repairedCount = 0;
		for (const [sessionId, session] of this.sessions) {
			const { repaired, changed } = repairColdSession(session.events);
			if (changed) {
				if (repaired.length === 0) {
					// Nothing survives repair — remove the session entirely
					this.remove(sessionId);
				} else {
					session.events = repaired;
					// Recalculate approx bytes from repaired events
					session.approxBytes = repaired.reduce(
						(sum, e) => sum + JSON.stringify(e).length * 2,
						0,
					);
					this.rewriteFile(sessionId, repaired);
				}
				repairedCount++;
			}
		}
		if (repairedCount > 0) {
			await this.flush();
		}
	}

	/** Check if a session has cached events in memory. */
	has(sessionId: string): boolean {
		const session = this.sessions.get(sessionId);
		return session !== undefined && session.events.length > 0;
	}

	// ─── OpenCode timestamp tracking (stale-tail detection) ───────────
	// Tracks the last known session.time.updated from OpenCode per session.
	// Persisted in cache-meta.json alongside the JSONL event files.
	// On restart, the stored value is compared against the fresh value from
	// sessionMgr.initialize() — a mismatch means events happened while
	// conduit was down and the cache is stale.

	private openCodeUpdatedAt = new Map<string, number>();
	private static readonly META_FILE = "cache-meta.json";

	private metaFilePath(): string {
		return join(this.cacheDir, MessageCache.META_FILE);
	}

	/** Load persisted metadata from disk. Called once after loadFromDisk(). */
	loadMeta(): void {
		try {
			const content = readFileSync(this.metaFilePath(), "utf8");
			const parsed = JSON.parse(content) as Record<
				string,
				{ openCodeUpdatedAt?: number }
			>;
			for (const [sessionId, meta] of Object.entries(parsed)) {
				if (typeof meta.openCodeUpdatedAt === "number") {
					this.openCodeUpdatedAt.set(sessionId, meta.openCodeUpdatedAt);
				}
			}
			this.trimMetaIfNeeded();
		} catch {
			// File doesn't exist or is corrupt — start fresh.
		}
	}

	/** Persist metadata to disk atomically. Called during flush cycle. */
	private saveMeta(): void {
		const data: Record<string, { openCodeUpdatedAt: number }> = {};
		for (const [sessionId, ts] of this.openCodeUpdatedAt) {
			// Persist metadata for all known sessions (including ones evicted from
			// RAM to disk); remove(sessionId) deletes entries for deleted sessions.
			data[sessionId] = { openCodeUpdatedAt: ts };
		}
		try {
			this.writeFileAtomicSync(
				this.metaFilePath(),
				"cache-meta",
				JSON.stringify(data),
			);
		} catch {
			// Best-effort
		}
	}

	private trimMetaIfNeeded(): void {
		while (this.openCodeUpdatedAt.size > MessageCache.MAX_META_ENTRIES) {
			const oldest = this.openCodeUpdatedAt.keys().next().value;
			if (oldest === undefined) break;
			this.openCodeUpdatedAt.delete(oldest);
		}
	}

	/**
	 * Record that OpenCode's session.time.updated for a session is `timestamp`.
	 * Called from relay-stack wiring when SSE events arrive or sessions are seeded.
	 */
	setOpenCodeUpdatedAt(sessionId: string, timestamp: number): void {
		this.assertValidSessionId(sessionId);
		const existing = this.openCodeUpdatedAt.get(sessionId);
		if (!existing || timestamp > existing) {
			this.openCodeUpdatedAt.delete(sessionId);
			this.openCodeUpdatedAt.set(sessionId, timestamp);
			this.trimMetaIfNeeded();
			this.markMetaDirty();
		}
	}

	/**
	 * Get the last known session.time.updated for a session, as recorded
	 * during the previous conduit run. Returns undefined if unknown.
	 */
	getOpenCodeUpdatedAt(sessionId: string): number | undefined {
		return this.openCodeUpdatedAt.get(sessionId);
	}

	private metaDirty = false;
	private markMetaDirty(): void {
		this.metaDirty = true;
		this.ensureFlushTimer();
	}

	/** Number of sessions currently cached. */
	sessionCount(): number {
		return this.sessions.size;
	}

	/** Total approximate bytes across all cached sessions. */
	approximateBytes(): number {
		let total = 0;
		for (const session of this.sessions.values()) {
			total += session.approxBytes;
		}
		return total;
	}

	/**
	 * Evict the session with the oldest `lastAccessedAt`.
	 * Removes both memory and disk data.
	 * Returns the evicted session ID, or `null` if no sessions exist.
	 */
	evictOldestSession(): string | null {
		if (this.sessions.size === 0) return null;

		let oldestId: string | null = null;
		let oldestTime = Infinity;

		for (const [id, session] of this.sessions) {
			if (session.lastAccessedAt < oldestTime) {
				oldestTime = session.lastAccessedAt;
				oldestId = id;
			}
		}

		if (oldestId !== null) {
			this.remove(oldestId);
		}

		return oldestId;
	}

	// ── Internal ───────────────────────────────────────────────────────

	private touchSession(sessionId: string, session: SessionCache): void {
		session.lastAccessedAt = Date.now();
		this.sessions.delete(sessionId);
		this.sessions.set(sessionId, session);
	}

	/**
	 * Evict least-recently-accessed sessions from RAM only when over
	 * maxMemorySessions. Pending writes for evicted sessions are flushed to disk
	 * first; their .jsonl files and openCodeUpdatedAt metadata are preserved.
	 */
	private evictMemoryIfNeeded(excludeSessionId?: string): void {
		while (this.sessions.size > this.maxMemorySessions) {
			let victimId: string | null = null;
			let oldestTime = Infinity;
			for (const [id, session] of this.sessions) {
				if (id === excludeSessionId) continue;
				if (session.lastAccessedAt < oldestTime) {
					oldestTime = session.lastAccessedAt;
					victimId = id;
				}
			}
			if (victimId === null) break;
			this.flushSessionSync(victimId);
			this.diskBackedSessions.add(victimId);
			this.sessions.delete(victimId);
		}
	}

	private ensureSession(sessionId: string): SessionCache {
		const existing = this.sessions.get(sessionId);
		if (existing) {
			this.touchSession(sessionId, existing);
			return existing;
		}

		const hasDiskHistory =
			this.diskBackedSessions.has(sessionId) ||
			existsSync(this.filePath(sessionId));
		if (hasDiskHistory) {
			this.diskBackedSessions.add(sessionId);
		}

		const session: SessionCache = {
			events: [],
			approxBytes: 0,
			lastAccessedAt: Date.now(),
			...(hasDiskHistory && { partial: true }),
		};
		this.sessions.set(sessionId, session);
		this.evictMemoryIfNeeded(sessionId);
		return session;
	}

	private filePath(sessionId: string): string {
		this.assertValidSessionId(sessionId);
		return join(this.cacheDir, `${sessionId}.jsonl`);
	}

	/** Atomic write via temp file in cacheDir (mode 0o600) + renameSync. */
	private writeFileAtomicSync(
		targetPath: string,
		name: string,
		content: string,
	): void {
		const tmpPath = join(
			this.cacheDir,
			`.${name}.${process.pid}.${++this.tmpSeq}.tmp`,
		);
		try {
			writeFileSync(tmpPath, content, { mode: 0o600 });
			renameSync(tmpPath, targetPath);
		} catch (err) {
			try {
				unlinkSync(tmpPath);
			} catch {
				// Best-effort temp file cleanup
			}
			throw err;
		}
	}

	private async loadFromFile(sessionId: string): Promise<SessionCache | null> {
		this.assertValidSessionId(sessionId);
		let content: string;
		try {
			content = await readFile(this.filePath(sessionId), "utf8");
		} catch {
			return null;
		}

		const lines = content.trim().split("\n");
		if (lines.length === 0 || (lines.length === 1 && lines[0] === "")) {
			return null;
		}

		const events: RelayMessage[] = [];
		let approxBytes = 0;
		for (const line of lines) {
			if (!line) continue;
			try {
				events.push(JSON.parse(line) as RelayMessage);
				// Track bytes incrementally (UTF-16 estimate from line length)
				approxBytes += line.length * 2;
			} catch {
				// Skip malformed lines (crash-safe: partial last line is OK)
			}
		}
		if (events.length === 0) return null;
		if (events.length > MAX_EVENTS) {
			const keepCount = Math.floor(MAX_EVENTS * KEEP_RATIO);
			const trimmed = events.slice(-keepCount);
			const trimmedBytes = trimmed.reduce(
				(sum, e) => sum + JSON.stringify(e).length * 2,
				0,
			);
			return {
				events: trimmed,
				approxBytes: trimmedBytes,
				lastAccessedAt: Date.now(),
			};
		}
		return { events, approxBytes, lastAccessedAt: Date.now() };
	}

	/**
	 * Pending write buffer: accumulated serialized lines per session.
	 * Flushed to disk every FLUSH_INTERVAL_MS via a batched appendFileSync.
	 * This avoids both: (a) blocking the event loop per-event (old sync approach)
	 * and (b) creating hundreds of concurrent async file operations (crash-prone).
	 */
	private pendingAppends = new Map<string, string[]>();
	private pendingRewrites = new Map<string, string>();
	private flushTimer: ReturnType<typeof setInterval> | null = null;
	private static readonly FLUSH_INTERVAL_MS = 200;

	private ensureFlushTimer(): void {
		if (this.flushTimer) return;
		this.flushTimer = setInterval(
			() => this.flushSync(),
			MessageCache.FLUSH_INTERVAL_MS,
		);
		this.flushTimer.unref();
	}

	/** Flush pending rewrite + post-rewrite appends for a single session. */
	private flushSessionSync(sessionId: string): void {
		const rewriteContent = this.pendingRewrites.get(sessionId);
		if (rewriteContent !== undefined) {
			this.pendingRewrites.delete(sessionId);
			try {
				this.writeFileAtomicSync(
					this.filePath(sessionId),
					sessionId,
					rewriteContent,
				);
			} catch {
				// Best-effort
			}
		}

		// Append any lines recorded AFTER rewriteFile() (or regular appends)
		const lines = this.pendingAppends.get(sessionId);
		if (lines !== undefined) {
			this.pendingAppends.delete(sessionId);
			if (lines.length > 0) {
				try {
					appendFileSync(this.filePath(sessionId), lines.join(""), {
						mode: 0o600,
					});
				} catch {
					// Best-effort
				}
			}
		}
	}

	/** Synchronous batch flush of all pending writes. */
	private flushSync(includeInFlight = false): void {
		// Process rewrites first (atomic temp + rename). Do NOT discard
		// pendingAppends here: rewriteFile() already cleared pre-rewrite appends,
		// so any pendingAppends present now were recorded AFTER the rewrite and
		// must be appended right after it to avoid data loss.
		for (const [sessionId, content] of [...this.pendingRewrites.entries()]) {
			if (!includeInFlight && this.inFlightLoads.has(sessionId)) continue;
			this.pendingRewrites.delete(sessionId);
			try {
				this.writeFileAtomicSync(this.filePath(sessionId), sessionId, content);
				this.diskBackedSessions.add(sessionId);
			} catch {
				// Best-effort
			}
		}

		// Process appends (batched into one write per session)
		for (const [sessionId, lines] of [...this.pendingAppends.entries()]) {
			if (!includeInFlight && this.inFlightLoads.has(sessionId)) continue;
			this.pendingAppends.delete(sessionId);
			if (lines.length === 0) continue;
			try {
				appendFileSync(this.filePath(sessionId), lines.join(""), {
					mode: 0o600,
				});
				this.diskBackedSessions.add(sessionId);
			} catch {
				// Best-effort
			}
		}

		// Flush metadata if dirty
		if (this.metaDirty) {
			this.saveMeta();
			this.metaDirty = false;
		}
	}

	private appendToFileSerialized(sessionId: string, serialized: string): void {
		const lines = this.pendingAppends.get(sessionId) ?? [];
		lines.push(`${serialized}\n`);
		this.pendingAppends.set(sessionId, lines);
		this.ensureFlushTimer();
	}

	/** Rewrite the JSONL file with only the given events (after eviction or repair). */
	private rewriteFile(sessionId: string, events: RelayMessage[]): void {
		// Clear pre-rewrite appends since `events` supersedes them; any events
		// recorded after this call will accumulate in pendingAppends and be
		// appended immediately after the atomic rewrite in flushSync().
		this.pendingAppends.delete(sessionId);
		const content = `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
		this.pendingRewrites.set(sessionId, content);
		this.ensureFlushTimer();
	}

	/** Remove all data (memory + file). Called on session delete. */
	remove(sessionId: string): void {
		this.assertValidSessionId(sessionId);
		this.removeEpoch.set(sessionId, (this.removeEpoch.get(sessionId) ?? 0) + 1);
		this.inFlightLiveAppends.delete(sessionId);
		this.sessions.delete(sessionId);
		this.diskBackedSessions.delete(sessionId);
		if (this.openCodeUpdatedAt.delete(sessionId)) {
			this.markMetaDirty();
		}
		this.pendingAppends.delete(sessionId);
		this.pendingRewrites.delete(sessionId);
		try {
			unlinkSync(this.filePath(sessionId));
		} catch {
			// File may not exist — that's fine
		}
	}

	/** Wait for all pending writes to flush. */
	async flush(): Promise<void> {
		this.flushSync(true);
	}

	/** Stop the background flush interval and perform one final synchronous flush. */
	dispose(): void {
		if (this.flushTimer) {
			clearInterval(this.flushTimer);
			this.flushTimer = null;
		}
		this.flushSync(true);
	}
}
