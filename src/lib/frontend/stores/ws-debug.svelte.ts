// ─── WebSocket Debug Store ──────────────────────────────────────────────────
// Ring buffer of timestamped WS lifecycle events for diagnostics.
// Only records events when featureFlags.debug is true, and redacts sensitive
// keys before storing or logging to console.
// Access from browser console: window.__wsDebug()

import { featureFlags } from "./feature-flags.svelte.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export interface WsDebugEvent {
	time: number;
	event: string;
	detail?: string | undefined;
	state: string; // ConnectionStatus at time of event
	/** When true, this event is only shown in verbose mode (non-sampled ws:message). */
	verbose?: boolean | undefined;
	/** Redacted parsed message payload (for ws:message events, debug mode only). */
	payload?: unknown;
	/** Transient UI flag (not persisted). */
	_expanded?: boolean;
}

export interface WsDebugSnapshot {
	timeInState: number;
	eventCount: number;
	events: WsDebugEvent[];
}

// ─── Constants ──────────────────────────────────────────────────────────────

const MAX_EVENTS = 300;
const MAX_STRING_LEN = 500;
const MAX_REDACT_DEPTH = 6;
const SENSITIVE_KEY_RE =
	/^(env|content|diff|text|data|token|key|apiKey|api_key|secret|password|authorization|cookie|pin|pinHash|privateKey|passphrase|credential|value)$/i;

// ─── Redaction ──────────────────────────────────────────────────────────────

function redactInternal(
	value: unknown,
	depth: number,
	seen: WeakSet<object>,
): unknown {
	if (typeof value === "string") {
		if (value.length > MAX_STRING_LEN) {
			return `${value.slice(0, MAX_STRING_LEN - 1)}…`;
		}
		return value;
	}
	if (value === null || value === undefined || typeof value !== "object") {
		return value;
	}
	if (depth >= MAX_REDACT_DEPTH) {
		return "[MAX_DEPTH]";
	}
	if (seen.has(value)) {
		return "[CIRCULAR]";
	}
	seen.add(value);

	if (Array.isArray(value)) {
		const out = value.map((item) => redactInternal(item, depth + 1, seen));
		seen.delete(value);
		return out;
	}

	const result: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		if (SENSITIVE_KEY_RE.test(k)) {
			result[k] = "[REDACTED]";
		} else {
			result[k] = redactInternal(v, depth + 1, seen);
		}
	}
	seen.delete(value);
	return result;
}

/**
 * Recursively redact sensitive keys, cap recursion depth at 6, and truncate
 * long strings (>500 chars) so debug logs never retain secrets or transcripts.
 */
export function redactDebugValue(value: unknown, depth = 0): unknown {
	return redactInternal(value, depth, new WeakSet<object>());
}

// ─── State ──────────────────────────────────────────────────────────────────

let _events: WsDebugEvent[] = [];
let _lastTransitionTime = Date.now();
let _messageCount = 0;

export const wsDebugState = $state({
	/** Monotonic revision counter — triggers reactivity for the panel.
	 *  Increments on every push (unlike array length which plateaus at MAX_EVENTS). */
	eventCount: 0,
	/** Timestamp of last state transition. */
	lastTransitionTime: Date.now(),
	/** When true, log every ws:message instead of 1-per-100. */
	verboseMessages: false,
});

// ─── Core ───────────────────────────────────────────────────────────────────

/** State transition events that reset the time-in-state counter. */
const TRANSITION_EVENTS = new Set([
	"connect",
	"ws:open",
	"ws:close",
	"disconnect",
	"timeout",
	"self-heal",
]);

/**
 * Log a WebSocket lifecycle event.
 * Always updates transition timing on state transitions.
 * Only pushes to the ring buffer and logs to console when featureFlags.debug is true.
 *
 * @param event - Event name (e.g. "connect", "ws:open", "timeout")
 * @param state - Current ConnectionStatus value from wsState.status
 * @param detail - Optional detail string (e.g. "slug=my-project")
 */
export function wsDebugLog(
	event: string,
	state: string,
	detail?: string,
): void {
	const now = Date.now();

	// Always track state transitions for time-in-state calculation
	if (TRANSITION_EVENTS.has(event)) {
		_lastTransitionTime = now;
		wsDebugState.lastTransitionTime = now;
	}

	if (!featureFlags.debug) return;

	const safeDetail =
		detail !== undefined ? (redactDebugValue(detail) as string) : undefined;
	const entry: WsDebugEvent = {
		time: now,
		event,
		detail: safeDetail,
		state,
	};

	_events.push(entry);
	if (_events.length > MAX_EVENTS) {
		_events = _events.slice(-MAX_EVENTS);
	}

	wsDebugState.eventCount++;

	const prefix = `[ws] ${event}`;
	if (safeDetail) {
		console.debug(prefix, safeDetail);
	} else {
		console.debug(prefix);
	}
}

/**
 * Log ws:message events when featureFlags.debug is enabled.
 * No-op when featureFlags.debug is false. Sensitive payload fields are
 * recursively redacted before storing or logging.
 *
 * Sampled messages: the first message and every 100th thereafter.
 *
 * @param state - Current ConnectionStatus value
 * @param msgType - The parsed message type (e.g. "event", "session.list", "messages")
 * @param payload - The parsed message object (redacted before storage/logging)
 */
export function wsDebugLogMessage(
	state: string,
	msgType?: string,
	payload?: unknown,
): void {
	if (!featureFlags.debug) return;

	_messageCount++;
	const isSampled = _messageCount === 1 || _messageCount % 100 === 0;
	const detail = msgType ? `#${_messageCount} ${msgType}` : `#${_messageCount}`;
	const safePayload =
		payload !== undefined ? redactDebugValue(payload) : undefined;

	const entry: WsDebugEvent = {
		time: Date.now(),
		event: "ws:message",
		detail,
		state,
		...(isSampled ? {} : { verbose: true }),
		...(safePayload !== undefined ? { payload: safePayload } : {}),
	};

	_events.push(entry);
	if (_events.length > MAX_EVENTS) {
		_events = _events.slice(-MAX_EVENTS);
	}

	wsDebugState.eventCount++;

	if (wsDebugState.verboseMessages || isSampled) {
		const prefix = "[ws] ws:message";
		if (safePayload !== undefined) {
			console.debug(prefix, detail, safePayload);
		} else {
			console.debug(prefix, detail);
		}
	}
}

/** Reset the message counter (call on new connection). */
export function wsDebugResetMessageCount(): void {
	_messageCount = 0;
}

/** Get a JSON-serializable snapshot of the current debug state. */
export function getDebugSnapshot(): WsDebugSnapshot {
	if (!featureFlags.debug) {
		return {
			timeInState: Date.now() - _lastTransitionTime,
			eventCount: 0,
			events: [],
		};
	}
	return {
		timeInState: Date.now() - _lastTransitionTime,
		eventCount: _events.length,
		events: [..._events],
	};
}

/**
 * Get the events array for display. When verboseMessages is off, non-sampled
 * ws:message events (tagged verbose) are filtered out.
 */
export function getDebugEvents(): readonly WsDebugEvent[] {
	if (!featureFlags.debug) return [];
	if (wsDebugState.verboseMessages) {
		return _events;
	}
	return _events.filter((e) => !e.verbose);
}

/** Clear the event buffer. */
export function clearDebugLog(): void {
	_events = [];
	_messageCount = 0;
	wsDebugState.eventCount = 0;
}

// ─── Global debug function ──────────────────────────────────────────────────
// Gated on featureFlags.debug so production tabs do not expose payloads.

if (typeof window !== "undefined") {
	(window as unknown as Record<string, unknown>)["__wsDebug"] = () => {
		if (!featureFlags.debug) {
			return {
				timeInState: Date.now() - _lastTransitionTime,
				eventCount: 0,
				events: [],
			};
		}
		const snap = getDebugSnapshot();
		console.table(snap.events);
		return snap;
	};
}
