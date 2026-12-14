// ─── Event Translator (v2) ──────────────────────────────────────────────────
// Translates OpenCode v2 SSE events → relay WebSocket messages.
// Stateful: tracks seen parts for lifecycle detection / FIFO eviction.

import type {
	OpenCodeEvent,
	PartType,
	RelayMessage,
	ToolStatus,
} from "../types.js";
import type { KnownOpenCodeEventType } from "./opencode-events.js";
import {
	isSessionToolCalledEvent,
	isSessionToolFailedEvent,
	isSessionToolInputStartedEvent,
	isSessionToolProgressEvent,
	isSessionToolSuccessEvent,
} from "./opencode-events.js";
import {
	createTranslatorState,
	evictOldestFromMap,
	ordinalKey,
	type SeenPart,
} from "./translator-state.js";
import {
	mapToolName,
	readOptionalString,
	translateExecutionFailed,
	translateIdle,
	translateReasoningDelta,
	translateReasoningEnded,
	translateReasoningStarted,
	translateSessionError,
	translateStepEnded,
	translateTextDelta,
	translateTextEnded,
	translateToolCalled,
	translateToolFailed,
	translateToolInputStarted,
	translateToolProgress,
	translateToolSuccess,
} from "./translators/session-translators.js";
import {
	translateFileChanged,
	translateForm,
	translateInstallationUpdate,
	translatePermission,
	translatePtyEvent,
	translateTodoUpdated,
} from "./translators/system-translators.js";

export type { SeenPart } from "./translator-state.js";
export {
	flattenToolContent,
	mapToolName,
	translateExecutionFailed,
	translateIdle,
	translateReasoningDelta,
	translateReasoningEnded,
	translateReasoningStarted,
	translateSessionError,
	translateStepEnded,
	translateTextDelta,
	translateTextEnded,
	translateToolCalled,
	translateToolFailed,
	translateToolInputStarted,
	translateToolProgress,
	translateToolSuccess,
} from "./translators/session-translators.js";
export {
	mapFormField,
	translateFileChanged,
	translateForm,
	translateInstallationUpdate,
	translatePermission,
	translatePtyEvent,
	translateTodoUpdated,
} from "./translators/system-translators.js";

// ─── Compile-time exhaustiveness assertion ──────────────────────────────────
// If a new event type is added to KnownOpenCodeEvent but not handled here,
// _MissingTypes will be non-never and this file will fail to compile.

type _HandledByTranslator =
	| "session.text.delta"
	| "session.text.ended"
	| "session.reasoning.started"
	| "session.reasoning.delta"
	| "session.reasoning.ended"
	| "session.tool.input.started"
	| "session.tool.called"
	| "session.tool.progress"
	| "session.tool.success"
	| "session.tool.failed"
	| "session.step.ended"
	| "session.execution.failed"
	| "session.idle"
	| "session.error"
	| "permission.asked"
	| "form.created"
	| "pty.created"
	| "pty.exited"
	| "pty.deleted"
	| "filesystem.changed"
	| "installation.update-available"
	| "todo.updated";

type _HandledByBridge =
	| "permission.replied"
	| "form.replied"
	| "form.cancelled";

type _IgnoredByTranslator =
	| "server.connected"
	| "session.execution.started"
	| "session.execution.succeeded"
	| "session.execution.interrupted"
	| "session.step.started"
	| "session.step.failed"
	| "session.text.started"
	| "session.tool.input.delta"
	| "session.tool.input.ended"
	| "session.skill.activated"
	| "session.compaction.started"
	| "session.compaction.delta"
	| "session.compaction.ended"
	| "session.compaction.failed"
	| "session.shell.started"
	| "session.shell.ended"
	| "session.updated"
	| "session.created"
	| "session.renamed"
	| "session.deleted"
	| "session.moved"
	| "session.active"
	| "pty.updated"
	| "provider.updated"
	| "model.updated"
	| "integration.updated"
	| "credential.switched"
	| "agent.updated"
	| "command.updated"
	| "skill.updated"
	| "reference.updated";

type _MissingTypes = Exclude<
	KnownOpenCodeEventType,
	_HandledByTranslator | _HandledByBridge | _IgnoredByTranslator
>;
type _AssertAllHandled = _MissingTypes extends never
	? true
	: { error: "Unhandled event type(s)"; types: _MissingTypes };
const _exhaustiveCheck: _AssertAllHandled = true;

// ─── TranslateResult discriminated union ────────────────────────────────────

export type TranslateResult =
	| { ok: true; messages: RelayMessage[] }
	| { ok: false; reason: string };

/** Optional context passed to the translator (e.g. session scope). */
export interface TranslateContext {
	sessionId?: string | undefined;
}

/** Wrap a sub-translator return value into a TranslateResult */
function wrapResult(
	result: RelayMessage | RelayMessage[] | null,
	fallbackReason: string,
): TranslateResult {
	if (!result) return { ok: false, reason: fallbackReason };
	return { ok: true, messages: Array.isArray(result) ? result : [result] };
}

// ─── Stateful translator ────────────────────────────────────────────────────

export interface Translator {
	translate(event: OpenCodeEvent, context?: TranslateContext): TranslateResult;
	/** Clear tracked parts. If sessionId provided, only that session. If omitted, all sessions. */
	reset(sessionId?: string): void;
	/** Get tracked parts for a session (or the default/fallback session if no sessionId). */
	getSeenParts(sessionId?: string): ReadonlyMap<string, SeenPart> | undefined;
	/** Rebuild part tracking from REST history for a specific session. */
	rebuildStateFromHistory(
		sessionId: string,
		messages: Array<{
			parts?: Array<{
				id: string;
				type: PartType;
				state?: { status?: ToolStatus };
				/** Tool name (REST `part.tool`) — lets tool.called recover it. */
				name?: string;
			}>;
		}>,
	): void;
}

export function createTranslator(): Translator {
	const state = createTranslatorState();

	return {
		translate(
			event: OpenCodeEvent,
			context?: TranslateContext,
		): TranslateResult {
			const eventType = event.type;
			const props = event.properties;
			const sessionId =
				context?.sessionId ?? readOptionalString(props, "sessionID");
			const seenParts = state.getOrCreateSessionParts(sessionId);

			// ── Streaming text ─────────────────────────────────────────────
			if (eventType === "session.text.delta") {
				const translated = translateTextDelta(event);
				const id = ordinalKey(props);
				if (id && translated && translated.type === "delta") {
					const progressMap = state.getOrCreateTextDeltaProgress(sessionId);
					const existing = progressMap.get(id);
					progressMap.set(id, {
						streamedLength:
							(existing?.streamedLength ?? 0) + translated.text.length,
						ended: existing?.ended ?? false,
					});
					evictOldestFromMap(progressMap);
				}
				return wrapResult(translated, "text delta: invalid event");
			}
			if (eventType === "session.text.started") {
				const id = ordinalKey(props);
				if (id) state.track(seenParts, id, "text");
				return { ok: false, reason: "text started: no message emitted" };
			}
			if (eventType === "session.text.ended") {
				const id = ordinalKey(props);
				const progressMap = state.getOrCreateTextDeltaProgress(sessionId);
				const existing = id != null ? progressMap.get(id) : undefined;

				if (existing?.ended) {
					return {
						ok: false,
						reason: "text ended: duplicate ended event",
					};
				}

				const streamedLen = existing?.streamedLength ?? 0;
				const fullMessage = translateTextEnded(event);
				if (!fullMessage || fullMessage.type !== "delta") {
					if (id != null) {
						progressMap.set(id, {
							streamedLength: streamedLen,
							ended: true,
						});
						evictOldestFromMap(progressMap);
					}
					return {
						ok: false,
						reason: "text ended: no message emitted (empty text)",
					};
				}

				const fullText = fullMessage.text;
				if (id != null) {
					progressMap.set(id, {
						streamedLength: Math.max(streamedLen, fullText.length),
						ended: true,
					});
					evictOldestFromMap(progressMap);
				}

				if (streamedLen >= fullText.length) {
					return {
						ok: false,
						reason: "text ended: deltas already streamed",
					};
				}

				const suffixMessage = translateTextEnded(event, streamedLen);
				if (!suffixMessage) {
					return {
						ok: false,
						reason: "text ended: deltas already streamed",
					};
				}
				return { ok: true, messages: [suffixMessage] };
			}

			// ── Reasoning ──────────────────────────────────────────────────
			if (eventType === "session.reasoning.started") {
				const id = ordinalKey(props);
				if (id) state.track(seenParts, id, "reasoning");
				return wrapResult(
					translateReasoningStarted(event),
					"reasoning started: invalid event",
				);
			}
			if (eventType === "session.reasoning.delta") {
				return wrapResult(
					translateReasoningDelta(event),
					"reasoning delta: invalid event",
				);
			}
			if (eventType === "session.reasoning.ended") {
				return wrapResult(
					translateReasoningEnded(event),
					"reasoning ended: invalid event",
				);
			}

			// ── Tools ──────────────────────────────────────────────────────
			if (eventType === "session.tool.input.started") {
				let toolId: string | undefined;
				let rawName: string | undefined;
				if (isSessionToolInputStartedEvent(event)) {
					toolId = event.properties.id;
					rawName =
						readOptionalString(event.properties, "name") ??
						readOptionalString(event.properties, "tool");
					// tool.input.started is the ONLY v2 frame that carries the
					// tool name; remember it so the name-less tool.called frame
					// can recover it (the observed v2 behaviour).
					state.track(seenParts, toolId, "tool", "pending", rawName);
				}
				return applyTrackedToolName(
					wrapResult(
						translateToolInputStarted(event),
						"tool input started: invalid event",
					),
					seenParts,
					toolId,
				);
			}
			if (eventType === "session.tool.called") {
				let toolId: string | undefined;
				let rawName: string | undefined;
				if (isSessionToolCalledEvent(event)) {
					toolId = event.properties.id;
					rawName =
						readOptionalString(event.properties, "name") ??
						readOptionalString(event.properties, "tool");
					state.track(seenParts, toolId, "tool", "running", rawName);
				}
				return applyTrackedToolName(
					wrapResult(translateToolCalled(event), "tool called: invalid event"),
					seenParts,
					toolId,
				);
			}
			if (eventType === "session.tool.progress") {
				const toolId = isSessionToolProgressEvent(event)
					? event.properties.id
					: undefined;
				return applyTrackedToolName(
					wrapResult(
						translateToolProgress(event),
						"tool progress: invalid event",
					),
					seenParts,
					toolId,
				);
			}
			if (eventType === "session.tool.success") {
				if (isSessionToolSuccessEvent(event)) {
					state.track(seenParts, event.properties.id, "tool", "completed");
				}
				return wrapResult(
					translateToolSuccess(event),
					"tool success: invalid event",
				);
			}
			if (eventType === "session.tool.failed") {
				if (isSessionToolFailedEvent(event)) {
					state.track(seenParts, event.properties.id, "tool", "error");
				}
				return wrapResult(
					translateToolFailed(event),
					"tool failed: invalid event",
				);
			}

			// ── Step / execution ───────────────────────────────────────────
			if (eventType === "session.step.ended") {
				return wrapResult(
					translateStepEnded(event),
					"step ended: invalid event",
				);
			}
			if (eventType === "session.execution.failed") {
				return wrapResult(
					translateExecutionFailed(event),
					"execution failed: invalid event",
				);
			}

			// ── Session lifecycle ──────────────────────────────────────────
			if (eventType === "session.idle") {
				return wrapResult(translateIdle(event), "idle: invalid event");
			}
			if (eventType === "session.error") {
				return wrapResult(
					translateSessionError(event),
					"session error: invalid event",
				);
			}

			// ── Permission / form ──────────────────────────────────────────
			if (eventType === "permission.asked") {
				return wrapResult(
					translatePermission(event, context?.sessionId),
					"permission asked: invalid event or no sessionId",
				);
			}
			if (eventType === "form.created") {
				return wrapResult(
					translateForm(event, context?.sessionId),
					"form created: invalid form",
				);
			}

			// ── PTY ────────────────────────────────────────────────────────
			if (eventType.startsWith("pty.")) {
				return wrapResult(
					translatePtyEvent(event),
					"pty event: unhandled pty event type",
				);
			}

			// ── Filesystem ─────────────────────────────────────────────────
			if (eventType === "filesystem.changed") {
				return wrapResult(
					translateFileChanged(event),
					"filesystem changed: invalid event",
				);
			}

			// ── Installation / todo ────────────────────────────────────────
			if (eventType === "installation.update-available") {
				return wrapResult(
					translateInstallationUpdate(event),
					"installation update: invalid event",
				);
			}
			if (eventType === "todo.updated") {
				return wrapResult(
					translateTodoUpdated(event),
					"todo updated: invalid event",
				);
			}

			// ── Known event types handled by bridge / SSE wiring ───────────
			if (
				eventType === "permission.replied" ||
				eventType === "form.replied" ||
				eventType === "form.cancelled"
			) {
				return { ok: false, reason: `${eventType} handled by bridge` };
			}

			// ── Catalog refresh / informational events (intentionally ignored) ──
			if (
				eventType === "server.connected" ||
				eventType === "session.execution.started" ||
				eventType === "session.execution.succeeded" ||
				eventType === "session.execution.interrupted" ||
				eventType === "session.step.started" ||
				eventType === "session.step.failed" ||
				eventType === "session.tool.input.delta" ||
				eventType === "session.tool.input.ended" ||
				eventType === "session.skill.activated" ||
				eventType.startsWith("session.compaction.") ||
				eventType.startsWith("session.shell.") ||
				eventType === "session.updated" ||
				eventType === "session.created" ||
				eventType === "session.renamed" ||
				eventType === "session.deleted" ||
				eventType === "session.moved" ||
				eventType === "session.active" ||
				eventType === "pty.updated" ||
				eventType === "provider.updated" ||
				eventType === "model.updated" ||
				eventType === "integration.updated" ||
				eventType === "credential.switched" ||
				eventType === "agent.updated" ||
				eventType === "command.updated" ||
				eventType === "skill.updated" ||
				eventType === "reference.updated"
			) {
				return { ok: false, reason: `${eventType} ignored by translator` };
			}

			// Unknown event type
			return {
				ok: false,
				reason: `unhandled event type: ${eventType}`,
			};
		},

		reset(sessionId?: string) {
			state.reset(sessionId);
		},

		getSeenParts(sessionId?: string) {
			return state.getSeenParts(sessionId);
		},

		rebuildStateFromHistory(sessionId, messages) {
			state.rebuildStateFromHistory(sessionId, messages);
		},
	};
}

/**
 * Fill in an empty tool name on a translated `tool_start`/`tool_executing`
 * message using the name previously captured from `session.tool.input.started`.
 *
 * v2's `session.tool.called` frame carries no `name`, so the naive translation
 * produced `name: ""`; the name is only available on the earlier
 * `session.tool.input.started` frame. Reuse the translator's tracked state.
 */
function applyTrackedToolName(
	result: TranslateResult,
	seenParts: Map<string, SeenPart>,
	toolId: string | undefined,
): TranslateResult {
	if (!result.ok || toolId == null) return result;
	const known = seenParts.get(toolId)?.name;
	if (!known) return result;
	let mutated = false;
	const messages = result.messages.map((m) => {
		if (
			(m.type === "tool_start" || m.type === "tool_executing") &&
			m.name === ""
		) {
			mutated = true;
			return { ...m, name: mapToolName(known) };
		}
		return m;
	});
	return mutated ? { ok: true, messages } : result;
}

/**
 * Rebuild translator state from REST API messages.
 * Fetches messages for the given session and populates the translator's
 * seenParts map so it knows which parts already exist (prevents duplicate
 * tool_start/thinking_start on session switch or SSE reconnection).
 */
export async function rebuildTranslatorFromHistory<
	M extends {
		parts?: Array<{ id: string; type: string; [key: string]: unknown }>;
	},
>(
	translator: Translator,
	getMessages: (sessionId: string) => Promise<M[]>,
	sessionId: string,
	log: { warn(...args: unknown[]): void },
): Promise<M[] | undefined> {
	try {
		const messages = await getMessages(sessionId);
		const parts = messages.map((m) => {
			const rawParts = (m as { parts?: unknown[] }).parts as
				| Array<{
						id: string;
						type: PartType;
						state?: { status?: ToolStatus };
						tool?: unknown;
				  }>
				| undefined;
			if (rawParts == null) return {};
			return {
				parts: rawParts.map((p) => ({
					id: p.id,
					type: p.type,
					...(p.state != null ? { state: p.state } : {}),
					...(typeof p.tool === "string" && p.tool.length > 0
						? { name: p.tool }
						: {}),
				})),
			};
		});
		translator.rebuildStateFromHistory(sessionId, parts);
		return messages;
	} catch (err) {
		log.warn(
			`rebuildStateFromHistory failed for ${sessionId}: ${err instanceof Error ? err.message : err}`,
		);
		return undefined;
	}
}
