import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// ─── localStorage mock (needed by feature-flags module) ─────────────────────
const storage = new Map<string, string>();
beforeAll(() => {
	vi.stubGlobal("localStorage", {
		getItem: (key: string) => storage.get(key) ?? null,
		setItem: (key: string, val: string) => storage.set(key, val),
		removeItem: (key: string) => storage.delete(key),
		clear: () => storage.clear(),
	});
});

import { featureFlags } from "../../../src/lib/frontend/stores/feature-flags.svelte.js";
import {
	clearDebugLog,
	getDebugEvents,
	getDebugSnapshot,
	redactDebugValue,
	wsDebugLog,
	wsDebugLogMessage,
	wsDebugResetMessageCount,
	wsDebugState,
} from "../../../src/lib/frontend/stores/ws-debug.svelte.js";

describe("ws-debug", () => {
	beforeEach(() => {
		clearDebugLog();
		featureFlags.debug = true;
		wsDebugState.verboseMessages = false;
	});

	describe("wsDebugLog", () => {
		it("pushes events to the ring buffer when debug is enabled", () => {
			wsDebugLog("connect", "connecting", "slug=test");
			const events = getDebugEvents();
			expect(events).toHaveLength(1);
			expect(events[0]?.event).toBe("connect");
			expect(events[0]?.state).toBe("connecting");
			expect(events[0]?.detail).toBe("slug=test");
			expect(events[0]?.time).toBeGreaterThan(0);
		});

		it("does NOT store events when featureFlags.debug is false, but updates transition timing", () => {
			featureFlags.debug = false;
			const before = Date.now();
			wsDebugLog("connect", "connecting", "slug=secret");
			wsDebugLog("relay:status", "connecting", "status=ready");
			expect(wsDebugState.lastTransitionTime).toBeGreaterThanOrEqual(before);
			expect(wsDebugState.eventCount).toBe(0);
			expect(getDebugEvents()).toHaveLength(0);
			expect(getDebugSnapshot().events).toHaveLength(0);
			expect(getDebugSnapshot().eventCount).toBe(0);
		});

		it("caps ring buffer at 300 events", () => {
			for (let i = 0; i < 310; i++) {
				wsDebugLog(`event-${i}`, "connected");
			}
			const events = getDebugEvents();
			expect(events).toHaveLength(300);
			expect(events[0]?.event).toBe("event-10");
			expect(events[299]?.event).toBe("event-309");
		});

		it("updates wsDebugState.eventCount reactively", () => {
			wsDebugLog("connect", "connecting");
			expect(wsDebugState.eventCount).toBe(1);
			wsDebugLog("ws:open", "connected");
			expect(wsDebugState.eventCount).toBe(2);
		});

		it("updates lastTransitionTime for transition events", () => {
			const before = Date.now();
			wsDebugLog("connect", "connecting");
			expect(wsDebugState.lastTransitionTime).toBeGreaterThanOrEqual(before);
		});

		it("does NOT update lastTransitionTime for non-transition events", () => {
			wsDebugLog("connect", "connecting");
			const afterConnect = wsDebugState.lastTransitionTime;
			wsDebugLog("relay:status", "connecting", "status=ready");
			expect(wsDebugState.lastTransitionTime).toBe(afterConnect);
		});

		it("calls console.debug when featureFlags.debug is true", () => {
			const spy = vi.spyOn(console, "debug").mockImplementation(() => {});
			featureFlags.debug = true;
			wsDebugLog("connect", "connecting", "slug=test");
			expect(spy).toHaveBeenCalledWith("[ws] connect", "slug=test");
			spy.mockRestore();
		});

		it("does NOT call console.debug when featureFlags.debug is false", () => {
			const spy = vi.spyOn(console, "debug").mockImplementation(() => {});
			featureFlags.debug = false;
			wsDebugLog("connect", "connecting");
			expect(spy).not.toHaveBeenCalled();
			spy.mockRestore();
		});

		it("logs without detail when detail is omitted", () => {
			const spy = vi.spyOn(console, "debug").mockImplementation(() => {});
			featureFlags.debug = true;
			wsDebugLog("ws:open", "connected");
			expect(spy).toHaveBeenCalledWith("[ws] ws:open");
			spy.mockRestore();
		});
	});

	describe("wsDebugLogMessage", () => {
		it("is a complete no-op when featureFlags.debug is false", () => {
			const spy = vi.spyOn(console, "debug").mockImplementation(() => {});
			featureFlags.debug = false;
			wsDebugLogMessage("connected", "event", {
				type: "delta",
				text: "secret prompt",
			});
			expect(wsDebugState.eventCount).toBe(0);
			expect(getDebugEvents()).toHaveLength(0);
			expect(spy).not.toHaveBeenCalled();
			spy.mockRestore();
		});

		it("logs first message without msgType", () => {
			wsDebugLogMessage("connected");
			expect(getDebugEvents()).toHaveLength(1);
			expect(getDebugEvents()[0]?.detail).toBe("#1");
		});

		it("logs first message with msgType", () => {
			wsDebugLogMessage("connected", "event");
			expect(getDebugEvents()).toHaveLength(1);
			expect(getDebugEvents()[0]?.detail).toBe("#1 event");
		});

		it("throttles: does not log messages 2-99", () => {
			for (let i = 0; i < 99; i++) {
				wsDebugLogMessage("connected", "event");
			}
			expect(getDebugEvents()).toHaveLength(1);
		});

		it("logs every 100th message with msgType", () => {
			for (let i = 0; i < 100; i++) {
				wsDebugLogMessage("connected", "event");
			}
			expect(getDebugEvents()).toHaveLength(2);
			expect(getDebugEvents()[1]?.detail).toBe("#100 event");
		});

		it("verbose mode logs every message", () => {
			wsDebugState.verboseMessages = true;
			for (let i = 0; i < 5; i++) {
				wsDebugLogMessage("connected", "event");
			}
			expect(getDebugEvents()).toHaveLength(5);
		});

		it("toggling verbose changes displayed events (display-time filter)", () => {
			for (let i = 0; i < 5; i++) {
				wsDebugLogMessage("connected", "event");
			}

			wsDebugState.verboseMessages = false;
			expect(getDebugEvents()).toHaveLength(1);

			wsDebugState.verboseMessages = true;
			expect(getDebugEvents()).toHaveLength(5);

			wsDebugState.verboseMessages = false;
			expect(getDebugEvents()).toHaveLength(1);
		});

		it("lifecycle events are always visible regardless of verbose setting", () => {
			wsDebugLog("connect", "connecting");
			wsDebugLog("ws:open", "connected");
			wsDebugLogMessage("connected", "event"); // #1 sampled
			wsDebugLogMessage("connected", "event"); // #2 verbose-only

			wsDebugState.verboseMessages = false;
			const filtered = getDebugEvents();
			expect(filtered).toHaveLength(3);

			wsDebugState.verboseMessages = true;
			const all = getDebugEvents();
			expect(all).toHaveLength(4);
		});

		it("stores redacted payload when provided", () => {
			const msg = { type: "event", id: "123", data: { secret: "top-secret" } };
			wsDebugLogMessage("connected", "event", msg);
			wsDebugState.verboseMessages = true;
			const events = getDebugEvents();
			expect(events).toHaveLength(1);
			expect(events[0]?.payload).toEqual({
				type: "event",
				id: "123",
				data: "[REDACTED]",
			});
		});

		it("does not include payload key when payload is omitted", () => {
			wsDebugLogMessage("connected", "event");
			wsDebugState.verboseMessages = true;
			const events = getDebugEvents();
			expect(events).toHaveLength(1);
			expect("payload" in (events[0] ?? {})).toBe(false);
		});

		it("includes redacted payload in console.debug when debug enabled", () => {
			const spy = vi.spyOn(console, "debug").mockImplementation(() => {});
			featureFlags.debug = true;
			const msg = { type: "event", id: "456", token: "abc", text: "hi" };
			wsDebugLogMessage("connected", "event", msg);
			expect(spy).toHaveBeenCalledWith("[ws] ws:message", "#1 event", {
				type: "event",
				id: "456",
				token: "[REDACTED]",
				text: "[REDACTED]",
			});
			spy.mockRestore();
		});

		it("logs without payload in console.debug when payload is omitted", () => {
			const spy = vi.spyOn(console, "debug").mockImplementation(() => {});
			featureFlags.debug = true;
			wsDebugLogMessage("connected", "event");
			expect(spy).toHaveBeenCalledWith("[ws] ws:message", "#1 event");
			spy.mockRestore();
		});
	});

	describe("redactDebugValue", () => {
		it("redacts sensitive keys recursively and caps depth and string length", () => {
			const longStr = "x".repeat(700);
			const input = {
				ok: "visible",
				longField: longStr,
				nested: {
					apiKey: "sk-123",
					password: "pw",
					env: { SECRET: "1" },
					content: "file contents",
				},
			};
			const out = redactDebugValue(input) as Record<string, unknown>;
			expect(out["ok"]).toBe("visible");
			expect((out["longField"] as string).length).toBeLessThanOrEqual(500);
			expect(out["nested"]).toEqual({
				apiKey: "[REDACTED]",
				password: "[REDACTED]",
				env: "[REDACTED]",
				content: "[REDACTED]",
			});
		});
	});

	describe("wsDebugResetMessageCount", () => {
		it("resets so next message is logged as #1", () => {
			wsDebugLogMessage("connected"); // #1
			wsDebugResetMessageCount();
			wsDebugLogMessage("connected"); // #1 again
			const events = getDebugEvents();
			expect(events).toHaveLength(2);
			expect(events[1]?.detail).toBe("#1");
		});
	});

	describe("getDebugSnapshot", () => {
		it("returns a serializable snapshot", () => {
			wsDebugLog("connect", "connecting", "slug=test");
			const snap = getDebugSnapshot();
			expect(snap.eventCount).toBe(1);
			expect(snap.timeInState).toBeGreaterThanOrEqual(0);
			expect(snap.events).toHaveLength(1);
			expect(snap.events).not.toBe(getDebugEvents());
		});
	});

	describe("clearDebugLog", () => {
		it("empties the buffer and resets counters", () => {
			wsDebugLog("connect", "connecting");
			wsDebugLogMessage("connected");
			clearDebugLog();
			expect(getDebugEvents()).toHaveLength(0);
			expect(wsDebugState.eventCount).toBe(0);
			wsDebugLogMessage("connected");
			expect(getDebugEvents()[0]?.detail).toBe("#1");
		});
	});
});
