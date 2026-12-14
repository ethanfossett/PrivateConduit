// ─── Session Event Translators (v2) ──────────────────────────────────────────
// Pure stateless translators for session streaming, reasoning, tool lifecycle,
// step/execution, idle, and error SSE events.

import type { OpenCodeEvent, RelayMessage, ToolName } from "../../types.js";
import {
	isSessionErrorEvent,
	isSessionExecutionFailedEvent,
	isSessionIdleEvent,
	isSessionReasoningDeltaEvent,
	isSessionReasoningEndedEvent,
	isSessionReasoningStartedEvent,
	isSessionStepEndedEvent,
	isSessionTextDeltaEvent,
	isSessionTextEndedEvent,
	isSessionToolCalledEvent,
	isSessionToolFailedEvent,
	isSessionToolInputStartedEvent,
	isSessionToolProgressEvent,
	isSessionToolSuccessEvent,
	type StructuredError,
	type ToolContent,
} from "../opencode-events.js";

// ─── Tool name mapping ──────────────────────────────────────────────────────

const TOOL_NAME_MAP: Record<string, ToolName> = {
	read: "Read",
	edit: "Edit",
	write: "Write",
	bash: "Bash",
	glob: "Glob",
	grep: "Grep",
	webfetch: "WebFetch",
	websearch: "WebSearch",
	todowrite: "TodoWrite",
	todoread: "TodoRead",
	question: "AskUserQuestion",
	task: "Task",
	lsp: "LSP",
	skill: "Skill",
};

/** Map lowercase OpenCode tool name → PascalCase frontend name */
export function mapToolName(name: string): string {
	return TOOL_NAME_MAP[name] ?? name;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Collapse a v2 tool `content` array into a display string. */
export function flattenToolContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return (content as ToolContent[])
		.map((c) => {
			if (typeof c === "string") return c;
			if (c && typeof c === "object") {
				if (typeof c.text === "string") return c.text;
				if (typeof c.name === "string") return `[file: ${c.name}]`;
				if (typeof c.uri === "string") return `[file: ${c.uri}]`;
			}
			return "";
		})
		.filter((s) => s.length > 0)
		.join("\n");
}

/** Build the optional `{ messageId }` spread from an assistant message ID. */
function mid(
	value: string | undefined,
): { messageId?: string } | Record<string, never> {
	return value != null ? { messageId: value } : {};
}

/** Read an optional string field off an event's properties. */
export function readOptionalString(
	props: Record<string, unknown>,
	key: string,
): string | undefined {
	const value = props[key];
	return typeof value === "string" ? value : undefined;
}

// ─── Individual session translators (v2) ────────────────────────────────────

/** Translate `session.text.delta` → `delta` */
export function translateTextDelta(event: OpenCodeEvent): RelayMessage | null {
	if (!isSessionTextDeltaEvent(event)) return null;
	const props = event.properties;
	return {
		type: "delta",
		text: props.delta,
		...mid(props.assistantMessageID),
	};
}

/**
 * Translate `session.text.ended` → `delta` carrying the block's complete text.
 *
 * v2 emits incremental `session.text.delta` frames plus a single
 * `session.text.ended` frame that carries the full text of the block. If the
 * relay (or a client) starts observing after the deltas were already emitted
 * — a late join, an SSE gap, or a stopped poller — `session.text.ended` is the
 * only remaining carrier of the assistant's reply. The stateful translator
 * decides whether emitting it here would duplicate already-seen deltas; this
 * pure function just performs the mapping.
 */
export function translateTextEnded(
	event: OpenCodeEvent,
	streamedLength = 0,
): RelayMessage | null {
	if (!isSessionTextEndedEvent(event)) return null;
	const props = event.properties;
	const text = typeof props.text === "string" ? props.text : undefined;
	if (!text || text.length === 0) return null;
	const offset = Math.max(0, streamedLength);
	const remaining = offset > 0 ? text.slice(offset) : text;
	if (remaining.length === 0) return null;
	return {
		type: "delta",
		text: remaining,
		...mid(props.assistantMessageID),
	};
}

/** Translate `session.reasoning.started` → `thinking_start` */
export function translateReasoningStarted(
	event: OpenCodeEvent,
): RelayMessage | null {
	if (!isSessionReasoningStartedEvent(event)) return null;
	return {
		type: "thinking_start",
		...mid(event.properties.assistantMessageID),
	};
}

/** Translate `session.reasoning.delta` → `thinking_delta` */
export function translateReasoningDelta(
	event: OpenCodeEvent,
): RelayMessage | null {
	if (!isSessionReasoningDeltaEvent(event)) return null;
	const props = event.properties;
	return {
		type: "thinking_delta",
		text: props.delta,
		...mid(props.assistantMessageID),
	};
}

/** Translate `session.reasoning.ended` → `thinking_stop` */
export function translateReasoningEnded(
	event: OpenCodeEvent,
): RelayMessage | null {
	if (!isSessionReasoningEndedEvent(event)) return null;
	return {
		type: "thinking_stop",
		...mid(event.properties.assistantMessageID),
	};
}

/** Translate `session.tool.input.started` → `tool_start` */
export function translateToolInputStarted(
	event: OpenCodeEvent,
): RelayMessage | null {
	if (!isSessionToolInputStartedEvent(event)) return null;
	const props = event.properties;
	return {
		type: "tool_start",
		id: props.id,
		name: mapToolName(props.name ?? ""),
		...mid(props.assistantMessageID),
	};
}

/** Translate `session.tool.called` → `tool_executing` */
export function translateToolCalled(event: OpenCodeEvent): RelayMessage | null {
	if (!isSessionToolCalledEvent(event)) return null;
	const props = event.properties;
	const metadata =
		typeof props["metadata"] === "object" && props["metadata"] !== null
			? (props["metadata"] as Record<string, unknown>)
			: undefined;
	return {
		type: "tool_executing",
		id: props.id,
		name: mapToolName(readOptionalString(props, "name") ?? ""),
		input: props.input as Record<string, unknown> | undefined,
		...(metadata != null && { metadata }),
		...mid(props.assistantMessageID),
	};
}

/** Translate `session.tool.progress` → `tool_executing` */
export function translateToolProgress(
	event: OpenCodeEvent,
): RelayMessage | null {
	if (!isSessionToolProgressEvent(event)) return null;
	const props = event.properties;
	const metadata =
		props.metadata != null && typeof props.metadata === "object"
			? props.metadata
			: undefined;
	return {
		type: "tool_executing",
		id: props.id,
		name: mapToolName(readOptionalString(props, "name") ?? ""),
		input: undefined,
		...(metadata != null && { metadata }),
		...mid(props.assistantMessageID),
	};
}

/** Translate `session.tool.success` → `tool_result` (is_error=false) */
export function translateToolSuccess(
	event: OpenCodeEvent,
): RelayMessage | null {
	if (!isSessionToolSuccessEvent(event)) return null;
	const props = event.properties;
	return {
		type: "tool_result",
		id: props.id,
		content: flattenToolContent(props.content),
		is_error: false,
		...mid(props.assistantMessageID),
	};
}

/** Translate `session.tool.failed` → `tool_result` (is_error=true) */
export function translateToolFailed(event: OpenCodeEvent): RelayMessage | null {
	if (!isSessionToolFailedEvent(event)) return null;
	const props = event.properties;
	const content =
		flattenToolContent(props.content) ||
		props.error?.message ||
		"Unknown error";
	return {
		type: "tool_result",
		id: props.id,
		content,
		is_error: true,
		...mid(props.assistantMessageID),
	};
}

/** Translate `session.step.ended` → `result` */
export function translateStepEnded(
	event: OpenCodeEvent,
	_sessionId?: string,
): RelayMessage | null {
	if (!isSessionStepEndedEvent(event)) return null;
	const props = event.properties;
	const cache = props.tokens?.cache;
	return {
		type: "result",
		usage: {
			input: props.tokens?.input ?? 0,
			output: props.tokens?.output ?? 0,
			cache_read: cache?.read ?? 0,
			cache_creation: cache?.write ?? 0,
		},
		cost: props.cost ?? 0,
		duration: 0,
		sessionId: props.sessionID ?? _sessionId ?? "",
		...mid(props.assistantMessageID),
	};
}

/** Translate `session.execution.failed` → `error` */
export function translateExecutionFailed(
	event: OpenCodeEvent,
): RelayMessage | null {
	if (!isSessionExecutionFailedEvent(event)) return null;
	return {
		type: "error",
		code: "EXECUTION_FAILED",
		message: event.properties.error.message ?? "Execution failed",
	};
}

/** Translate `session.idle` → `done` (succeeded) or `error` */
export function translateIdle(event: OpenCodeEvent): RelayMessage | null {
	if (!isSessionIdleEvent(event)) return null;
	const outcome = event.properties.outcome;
	if (outcome === "succeeded") {
		return { type: "done", code: 0 };
	}
	if (outcome === "interrupted") {
		return {
			type: "error",
			code: "INTERRUPTED",
			message: "Session interrupted",
		};
	}
	return {
		type: "error",
		code: "EXECUTION_FAILED",
		message: outcome ? `Session ${outcome}` : "Session failed",
	};
}

/** Translate `session.error` → `error` */
export function translateSessionError(
	event: OpenCodeEvent,
): RelayMessage | null {
	if (!isSessionErrorEvent(event)) return null;
	const err: StructuredError | undefined = event.properties.error;
	return {
		type: "error",
		code: (err?.type as string | undefined) ?? "SESSION_ERROR",
		message: err?.message ?? "An error occurred",
	};
}
