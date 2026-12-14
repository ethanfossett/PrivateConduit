// src/lib/session/session-switch.ts
// ─── Session Switch — Centralized session switching ─────────────────────────
// Single entry point for all session switches. Handlers delegate here instead
// of constructing session_switched messages manually.

import { isLastTurnActive } from "../event-classify.js";
import { loadRelaySettings } from "../relay/relay-settings.js";
import type { HistoryMessage, RequestId } from "../shared-types.js";
import type { RelayMessage } from "../types.js";

// ─── Pure data types ────────────────────────────────────────────────────────

/** Discriminated union describing where session history came from. */
export type SessionHistorySource =
	| {
			readonly kind: "cached-events";
			readonly events: readonly RelayMessage[];
			/** True when the event cache does not cover the full session
			 *  (eviction, late relay start). The frontend should fall through
			 *  to server pagination when the local replay buffer is exhausted. */
			readonly hasMore: boolean;
	  }
	| {
			readonly kind: "rest-history";
			readonly history: {
				readonly messages: readonly HistoryMessage[];
				readonly hasMore: boolean;
				readonly total?: number;
			};
	  }
	| { readonly kind: "empty" };

/** Options for building the session_switched message. */
export interface SessionSwitchMessageOptions {
	readonly draft?: string;
	readonly requestId?: RequestId;
}

/** Options for the switchClientToSession orchestrator. */
export interface SwitchClientOptions {
	readonly requestId?: RequestId;
	/** Skip cache/REST history lookup — send empty session_switched. Default: false. */
	readonly skipHistory?: boolean;
	/** Skip poller seeding. Default: false. */
	readonly skipPollerSeed?: boolean;
}

// ─── Dependency interface (principle of least privilege) ────────────────────

/** Narrowed deps for switchClientToSession — only what's needed, nothing more. */
export interface SessionSwitchDeps {
	readonly messageCache: {
		getEvents(sessionId: string): Promise<RelayMessage[] | null>;
		getOpenCodeUpdatedAt?(sessionId: string): number | undefined;
		setOpenCodeUpdatedAt?(sessionId: string, timestamp: number): void;
	};
	readonly sessionMgr: {
		loadPreRenderedHistory(
			sessionId: string,
			offset?: number,
			clientId?: string,
		): Promise<{
			messages: HistoryMessage[];
			hasMore: boolean;
			total?: number;
		}>;
		seedPaginationCursor(
			sessionId: string,
			messageId: string,
			clientId?: string,
		): void;
		getLastMessageAtMap?(): ReadonlyMap<string, number>;
	};
	readonly wsHandler: {
		sendTo(clientId: string, msg: RelayMessage): void;
		setClientSession(clientId: string, sessionId: string): void;
	};
	readonly statusPoller?: { isProcessing(sessionId: string): boolean };
	readonly pollerManager?: {
		isPolling(sessionId: string): boolean;
		startPolling(sessionId: string, messages?: unknown[]): void;
	};
	readonly log: {
		info(...args: unknown[]): void;
		warn(...args: unknown[]): void;
	};
	readonly getInputDraft: (sessionId: string) => string | undefined;
	/** Fork metadata — used to force REST for fork sessions (SSE cache lacks inherited messages). */
	readonly forkMeta?: {
		getForkEntry(
			sessionId: string,
		): { forkMessageId: string; parentID: string } | undefined;
	};
	/** Optional overrides & configDir used to restore and emit per-session Read-Only state on switch. */
	readonly overrides?: {
		isReadOnly?(sessionId: string): boolean;
		setReadOnly?(sessionId: string, enabled: boolean): void;
	};
	readonly configDir?: string;
}

// ─── Pure functions ─────────────────────────────────────────────────────────

/**
 * Classify whether cached SSE events contain renderable chat content.
 * Pure function — no side effects, no I/O.
 */
export function classifyHistorySource(
	events: readonly RelayMessage[] | null | undefined,
): "cached-events" | "needs-rest" {
	if (!events || events.length === 0) return "needs-rest";
	const hasChatContent = events.some(
		(e) => e.type === "user_message" || e.type === "delta",
	);
	return hasChatContent ? "cached-events" : "needs-rest";
}

/**
 * Detect cached SSE events that are internally inconsistent — evidence the
 * relay observed the stream mid-flight (late join, SSE gap, dropped deltas).
 *
 * The concrete signal is an ORPHAN `tool_result`: a tool result whose tool id
 * was never opened by an earlier `tool_start`/`tool_executing`. In a healthy
 * stream the tool lifecycle is always emitted in order, so an orphan result
 * means the message's earlier events (reasoning / text / tool start) were
 * missed — the exact shape left behind when v2 drops the streaming frames but
 * still delivers a final `session.tool.failed` (e.g. "Tool execution
 * interrupted"). Serving such a cache hides the assistant's reply, so the
 * caller should fall back to the authoritative REST history.
 *
 * Pure function — no side effects, no I/O.
 */
export function cachedEventsLookIncomplete(
	events: readonly RelayMessage[],
): boolean {
	const openedTools = new Set<string>();
	for (const e of events) {
		switch (e.type) {
			case "tool_start":
			case "tool_executing":
				openedTools.add(e.id);
				break;
			case "tool_result":
				if (!openedTools.has(e.id)) return true;
				break;
			default:
				break;
		}
	}
	return false;
}

/**
 * Count unique OpenCode messages referenced in cached events.
 * Uses optional `messageId` fields from streaming/tool events (each unique
 * messageId = one assistant message), plus counts `user_message` events.
 *
 * This is a conservative heuristic — SSE-path events may lack `messageId`,
 * causing undercounting and unnecessary REST fallbacks. This is safe:
 * correctness is preserved at the cost of one extra REST call on session view.
 */
export function countUniqueMessages(events: readonly RelayMessage[]): number {
	const messageIds = new Set<string>();
	let userMessageCount = 0;
	for (const e of events) {
		if (e.type === "user_message") {
			userMessageCount++;
		} else if (
			"messageId" in e &&
			typeof e.messageId === "string" &&
			e.messageId
		) {
			messageIds.add(e.messageId);
		}
	}
	return messageIds.size + userMessageCount;
}

/**
 * Extract the oldest OpenCode message ID from cached events.
 *
 * Iterates events in chronological order, returning the first `messageId`
 * found. This is used to seed the pagination cursor so that server-based
 * history loading can pick up where the event cache leaves off.
 *
 * Returns undefined if no events carry a messageId (e.g. only user_message
 * events with no assistant responses).
 */
export function extractOldestMessageId(
	events: readonly RelayMessage[],
): string | undefined {
	for (const e of events) {
		if ("messageId" in e && typeof e.messageId === "string" && e.messageId) {
			return e.messageId;
		}
	}
	return undefined;
}

/**
 * If session is idle and the cached event stream ends with an active
 * (unterminated) LLM turn, append a synthetic `done`.
 *
 * Uses {@link isLastTurnActive} — the canonical shared function for LLM turn
 * boundary detection. This ensures the server's patch logic matches the
 * frontend's `llmActive` tracking in `replayEvents()`.
 *
 * Pure function — returns a new source or the original unchanged.
 */
export function patchMissingDone(
	source: SessionHistorySource,
	statusPoller: SessionSwitchDeps["statusPoller"],
	sessionId: string,
): SessionHistorySource {
	if (source.kind !== "cached-events") return source;
	if (statusPoller?.isProcessing(sessionId)) return source;

	if (!isLastTurnActive(source.events)) return source;

	return {
		kind: "cached-events",
		events: [...source.events, { type: "done", code: 0 }],
		hasMore: source.hasMore,
	};
}

/**
 * Build a session_switched message from resolved history source.
 * Pure function — no side effects, no I/O.
 *
 * @remarks Uses conditional spreads to satisfy exactOptionalPropertyTypes.
 * Never assigns `undefined` to optional properties.
 */
export function buildSessionSwitchedMessage(
	sessionId: string,
	source: SessionHistorySource,
	options?: SessionSwitchMessageOptions,
): Extract<RelayMessage, { type: "session_switched" }> {
	const optionalFields = {
		...(options?.draft ? { inputText: options.draft } : {}),
		...(options?.requestId != null ? { requestId: options.requestId } : {}),
	};

	switch (source.kind) {
		case "cached-events":
			return {
				type: "session_switched",
				id: sessionId,
				events: source.events as RelayMessage[],
				...(source.hasMore ? { eventsHasMore: true } : {}),
				...optionalFields,
			};
		case "rest-history":
			return {
				type: "session_switched",
				id: sessionId,
				history: {
					messages: source.history.messages as HistoryMessage[],
					hasMore: source.history.hasMore,
					...(source.history.total != null
						? { total: source.history.total }
						: {}),
				},
				...optionalFields,
			};
		case "empty":
			return {
				type: "session_switched",
				id: sessionId,
				...optionalFields,
			};
	}
}

// ─── Async I/O functions ────────────────────────────────────────────────────

/**
 * Resolve session history from cache or REST API.
 * Impure — reads from cache and may call REST.
 *
 * When the cache has chat content, it is validated against OpenCode's
 * session.time.updated timestamp. If OpenCode updated the session after
 * the cache was last written (e.g. session continued while conduit was
 * down), the cache is stale and we fall through to REST for full history.
 *
 * When the cache is fresh, it is served directly WITHOUT a full REST fetch.
 * This avoids fetching all messages (which can be 40MB+ for large sessions)
 * and prevents OOM when many project relays are loaded.
 */
export async function resolveSessionHistory(
	sessionId: string,
	deps: Pick<
		SessionSwitchDeps,
		"messageCache" | "sessionMgr" | "log" | "forkMeta" | "statusPoller"
	>,
	clientId?: string,
): Promise<SessionHistorySource> {
	const loadHistory = () =>
		clientId !== undefined
			? deps.sessionMgr.loadPreRenderedHistory(sessionId, undefined, clientId)
			: deps.sessionMgr.loadPreRenderedHistory(sessionId);

	const events = await deps.messageCache.getEvents(sessionId);
	const classification = classifyHistorySource(events);

	if (classification === "cached-events" && events) {
		// SSE does not backfill: a cache that starts mid-conversation is a partial
		// window, and an idle session whose last turn never received its `done`
		// (or whose final text was emitted while the stream was down) would replay
		// without the newest response. In both cases REST history is authoritative.
		const cacheHeadComplete = events[0]?.type === "user_message";
		const cacheTailComplete = !isLastTurnActive(events);
		// A structurally inconsistent cache (orphan tool_result) means the
		// stream was observed mid-flight and is missing content — even if it
		// ends in a clean `done`. REST is authoritative in that case.
		const cacheContentIncomplete = cachedEventsLookIncomplete(events);
		const processing = deps.statusPoller?.isProcessing?.(sessionId) ?? false;
		if (
			!cacheHeadComplete ||
			cacheContentIncomplete ||
			(!processing && !cacheTailComplete)
		) {
			deps.log.info(
				`Session ${sessionId.slice(0, 16)}: cache incomplete (head=${cacheHeadComplete}, content=${!cacheContentIncomplete}, tail=${cacheTailComplete}, processing=${processing}) — using REST`,
			);
			try {
				const history = await loadHistory();
				const freshUpdatedAt = deps.sessionMgr
					.getLastMessageAtMap?.()
					?.get(sessionId);
				if (freshUpdatedAt != null) {
					deps.messageCache.setOpenCodeUpdatedAt?.(sessionId, freshUpdatedAt);
				}
				return { kind: "rest-history", history };
			} catch (err) {
				deps.log.warn(
					`Failed to load REST history for ${sessionId}: ${err instanceof Error ? err.message : err} — falling back to cache`,
				);
			}
		}

		// Fork sessions: the SSE cache only has events from after the fork was
		// opened — it never contains the inherited parent messages. Force REST
		// so the frontend gets the full history with timestamps for splitting.
		const isFork = !!deps.forkMeta?.getForkEntry(sessionId);
		if (isFork) {
			deps.log.info(
				`Fork session ${sessionId.slice(0, 16)}: SSE cache has ${events.length} events but lacks inherited messages — using REST`,
			);
			try {
				const history = await loadHistory();
				return { kind: "rest-history", history };
			} catch (err) {
				deps.log.warn(
					`Failed to load history for fork ${sessionId}: ${err instanceof Error ? err.message : err}`,
				);
				return { kind: "empty" };
			}
		}

		// Stale-tail detection: compare the session.time.updated stored when
		// the cache was last active against the fresh value from OpenCode
		// (fetched during sessionMgr.initialize()). The stored value is set
		// by the SSE wiring (Date.now() at event receipt, always >= OpenCode's
		// time.updated). If the fresh value is greater, events happened while
		// conduit was down → cache is stale.
		//
		// When no stored timestamp exists (first run with this feature, or
		// new session), treat as potentially stale — one-time REST validation
		// to establish the baseline.
		const cachedUpdatedAt = deps.messageCache.getOpenCodeUpdatedAt?.(sessionId);
		const freshUpdatedAt = deps.sessionMgr
			.getLastMessageAtMap?.()
			?.get(sessionId);
		const cacheIsStale =
			freshUpdatedAt != null &&
			(cachedUpdatedAt == null || freshUpdatedAt > cachedUpdatedAt);
		if (cacheIsStale) {
			deps.log.info(
				`Session ${sessionId.slice(0, 16)}: cache stale (cached updatedAt ${cachedUpdatedAt}, fresh ${freshUpdatedAt}) — using REST`,
			);
			try {
				const history = await loadHistory();
				// Update stored timestamp so subsequent switches to this session
				// don't re-detect staleness and re-fetch REST.
				deps.messageCache.setOpenCodeUpdatedAt?.(sessionId, freshUpdatedAt);
				return { kind: "rest-history", history };
			} catch (err) {
				deps.log.warn(
					`Failed to load fresh history for ${sessionId}: ${err instanceof Error ? err.message : err} — falling back to stale cache`,
				);
				// Fall through to serve stale cache rather than showing nothing
			}
		}

		// Heuristic: if the first event is a user_message, the cache starts
		// from session creation and covers the full session. If the first
		// event is mid-conversation (delta, tool_*, etc.), the cache was
		// truncated (eviction or late relay start) and older messages exist.
		const cacheAppearsComplete = events[0]?.type === "user_message";

		// Update stored timestamp with the fresh value for the NEXT restart.
		// This ensures that if the session has new activity before the next
		// restart, the stored value will be older than the new time.updated.
		if (freshUpdatedAt != null) {
			deps.messageCache.setOpenCodeUpdatedAt?.(sessionId, freshUpdatedAt);
		}

		return {
			kind: "cached-events",
			events,
			hasMore: !cacheAppearsComplete,
		};
	}

	try {
		const history = await loadHistory();
		return { kind: "rest-history", history };
	} catch (err) {
		deps.log.warn(
			`Failed to load history for ${sessionId}: ${err instanceof Error ? err.message : err}`,
		);
		return { kind: "empty" };
	}
}

// ─── Orchestrator ───────────────────────────────────────────────────────────

/**
 * Switch a client to a session: resolve history, build and send the
 * session_switched message, send processing status, and seed the poller.
 *
 * This is the SINGLE entry point for all session switches. Handlers must
 * call this instead of constructing session_switched messages manually.
 */
export async function switchClientToSession(
	deps: SessionSwitchDeps,
	clientId: string,
	sessionId: string,
	options?: SwitchClientOptions,
): Promise<void> {
	if (!sessionId) return;

	deps.wsHandler.setClientSession(clientId, sessionId);

	// Resolve history source — cache-first, paginated REST fallback, no full-fetch
	const source: SessionHistorySource = options?.skipHistory
		? { kind: "empty" }
		: await resolveSessionHistory(sessionId, deps, clientId);

	// Patch missing done event for idle sessions served from cache
	const patchedSource = patchMissingDone(source, deps.statusPoller, sessionId);

	// Seed pagination cursor only when the cache is incomplete (hasMore=true).
	// Complete caches cover the full session — no server fallback needed.
	if (patchedSource.kind === "cached-events" && patchedSource.hasMore) {
		const oldestMsgId = extractOldestMessageId(patchedSource.events);
		if (oldestMsgId) {
			deps.sessionMgr.seedPaginationCursor(sessionId, oldestMsgId, clientId);
		}
	}

	// Build and send session_switched
	const draft = deps.getInputDraft(sessionId);
	const message = buildSessionSwitchedMessage(sessionId, patchedSource, {
		...(draft ? { draft } : {}),
		...(options?.requestId != null ? { requestId: options.requestId } : {}),
	});
	deps.wsHandler.sendTo(clientId, message);

	// Send processing status (poller lifecycle is owned exclusively by
	// monitoring-reducer.ts when statusPoller detects busy without SSE).
	deps.wsHandler.sendTo(clientId, {
		type: "status",
		status: deps.statusPoller?.isProcessing(sessionId) ? "processing" : "idle",
		sessionId,
	});

	// Restore and emit per-session Read-Only state when overrides/configDir are supplied.
	if (deps.overrides || deps.configDir !== undefined) {
		let persistedReadOnly = false;
		if (deps.configDir) {
			const relaySettings = loadRelaySettings(deps.configDir);
			persistedReadOnly = Boolean(relaySettings.sessionReadOnly?.[sessionId]);
		}
		const inMemoryReadOnly = deps.overrides?.isReadOnly?.(sessionId) ?? false;
		const enabled = inMemoryReadOnly || persistedReadOnly;
		if (!inMemoryReadOnly && persistedReadOnly) {
			deps.overrides?.setReadOnly?.(sessionId, true);
		}
		deps.wsHandler.sendTo(clientId, {
			type: "read_only_info",
			enabled,
			sessionId,
		});
	}
}
