import { describe, expect, it } from "vitest";
import {
	createSSEParser,
	type SSEFrame,
	SSEFrameTooLargeError,
} from "../../../src/lib/sse-parser.js";

describe("createSSEParser", () => {
	it("parses LF, CRLF, and bare CR line endings", () => {
		const frames: SSEFrame[] = [];
		const parser = createSSEParser({
			onFrame: (frame) => frames.push(frame),
		});

		parser.feed("data: lf\n\n");
		parser.feed("data: crlf\r\n\r\n");
		parser.feed("data: cr\r\r");
		parser.end();

		expect(frames).toEqual([
			{ event: "", data: "lf" },
			{ event: "", data: "crlf" },
			{ event: "", data: "cr" },
		]);
	});

	it("handles CRLF split across chunk boundaries without spurious empty lines or premature dispatch", () => {
		const frames: SSEFrame[] = [];
		const parser = createSSEParser({
			onFrame: (frame) => frames.push(frame),
		});

		parser.feed("data: line1\r");
		expect(frames).toHaveLength(0);

		parser.feed("\ndata: line2\r\n\r");
		// Trailing \r is held until next feed() or end()
		expect(frames).toHaveLength(0);

		parser.feed("\n");
		expect(frames).toEqual([{ event: "", data: "line1\nline2" }]);

		// Another frame where \r is followed by a non-\n character (bare CR)
		parser.feed("data: a\r");
		parser.feed("data: b\r\r");
		parser.end();
		expect(frames).toEqual([
			{ event: "", data: "line1\nline2" },
			{ event: "", data: "a\nb" },
		]);
	});

	it("joins multi-line data blocks with newline and strips at most one leading space after colon", () => {
		const frames: SSEFrame[] = [];
		const parser = createSSEParser({
			onFrame: (frame) => frames.push(frame),
		});

		parser.feed(
			[
				"data:no-space",
				"data: one-space",
				"data:  two-spaces",
				"data: trailing-space   ",
				"data: \tkeep-tab",
				"data:",
				"data",
				"",
				"",
			].join("\n"),
		);

		expect(frames).toEqual([
			{
				event: "",
				data: [
					"no-space",
					"one-space",
					" two-spaces",
					"trailing-space   ",
					"\tkeep-tab",
					"",
					"",
				].join("\n"),
			},
		]);
	});

	it("strips leading UTF-8 BOM only on the first non-empty text and resets BOM state on reset()", () => {
		const frames: SSEFrame[] = [];
		const parser = createSSEParser({
			onFrame: (frame) => frames.push(frame),
		});

		parser.feed("");
		parser.feed("\uFEFFdata: first\n\n");
		// BOM in a later chunk is NOT stripped (becomes unknown field "\uFEFFdata")
		parser.feed("\uFEFFdata: ignored-field\n\n");
		expect(frames).toEqual([{ event: "", data: "first" }]);

		// After reset(), a new leading BOM is stripped again
		parser.reset();
		parser.feed("\uFEFFdata: after-reset\n\n");
		expect(frames).toEqual([
			{ event: "", data: "first" },
			{ event: "", data: "after-reset" },
		]);
	});

	it("dispatches comment heartbeats via onComment without triggering frames or clearing frame state", () => {
		const frames: SSEFrame[] = [];
		const comments: string[] = [];
		const parser = createSSEParser({
			onFrame: (frame) => frames.push(frame),
			onComment: (comment) => comments.push(comment),
		});

		parser.feed(": keepalive\n");
		parser.feed("event: update\n");
		parser.feed(":\n");
		parser.feed("data: payload\n");
		parser.feed(": mid-frame ping\n\n");

		expect(comments).toEqual([" keepalive", "", " mid-frame ping"]);
		expect(frames).toEqual([{ event: "update", data: "payload" }]);
	});

	it("parses event, id (ignoring NUL), retry (non-negative integers), and resets per-frame fields", () => {
		const frames: SSEFrame[] = [];
		const parser = createSSEParser({
			onFrame: (frame) => frames.push(frame),
		});

		parser.feed(
			[
				"event: custom",
				"id: evt-1",
				"id: ignored\0nul",
				"retry: 2500",
				"unknown: whatever",
				"data: one",
				"",
				// Next frame omits event/id/retry; previous values must not leak
				"data: two",
				"",
				// Blank line without data resets event/id/retry
				"event: orphan",
				"id: orphan-id",
				"retry: 500",
				"",
				"data: three",
				"",
				// Invalid retry values and NUL-only id are ignored; valid 0 retry and empty id are kept
				"id: bad\0only",
				"retry: -1",
				"retry: 10ms",
				"retry:  100",
				"data: four",
				"",
				"id:",
				"retry: 0",
				"data: five",
				"",
				"",
			].join("\n"),
		);

		expect(frames).toEqual([
			{ event: "custom", data: "one", id: "evt-1", retry: 2500 },
			{ event: "", data: "two" },
			{ event: "", data: "three" },
			{ event: "", data: "four" },
			{ event: "", data: "five", id: "", retry: 0 },
		]);
		expect("id" in (frames[1] ?? {})).toBe(false);
		expect("retry" in (frames[1] ?? {})).toBe(false);
		expect("id" in (frames[3] ?? {})).toBe(false);
		expect("retry" in (frames[3] ?? {})).toBe(false);
	});

	it("throws SSEFrameTooLargeError on line, accumulated data, and unparsed buffer overflows and resets state", () => {
		const frames: SSEFrame[] = [];
		const parser = createSSEParser({
			maxFrameBytes: 16,
			onFrame: (frame) => frames.push(frame),
		});

		// 1. Single line overflow (measured in UTF-8 bytes: 5 emojis = 20 bytes > 16)
		let err: unknown;
		try {
			parser.feed("data: 😀😀😀😀😀\n\n");
		} catch (e) {
			err = e;
		}
		expect(err).toBeInstanceOf(SSEFrameTooLargeError);
		expect((err as Error).name).toBe("SSEFrameTooLargeError");
		expect((err as Error).message).toContain("16");

		// Parser recovered cleanly after overflow
		parser.feed("data: ok\n\n");
		expect(frames).toEqual([{ event: "", data: "ok" }]);

		// 2. Accumulated multi-line data overflow (including "\n" separator bytes)
		// "12345678" (8) + "\n" (1) + "12345678" (8) = 17 > 16
		expect(() => {
			parser.feed("data: 12345678\ndata: 12345678\n\n");
		}).toThrow(SSEFrameTooLargeError);

		// Exact 16 bytes succeeds: "12345678" (8) + "\n" (1) + "1234567" (7) = 16
		parser.feed("data: 12345678\ndata: 1234567\n\n");
		expect(frames).toEqual([
			{ event: "", data: "ok" },
			{ event: "", data: "12345678\n1234567" },
		]);

		// 3. Unparsed trailing buffer overflow (no newline yet)
		expect(() => {
			parser.feed("x".repeat(17));
		}).toThrow(SSEFrameTooLargeError);

		// Buffer was cleared on overflow so subsequent valid frame parses cleanly
		parser.feed("data: clean\n\n");
		expect(frames[frames.length - 1]).toEqual({ event: "", data: "clean" });
	});

	it("allows a single chunk larger than maxFrameBytes when composed of small frames", () => {
		const frames: SSEFrame[] = [];
		const parser = createSSEParser({
			maxFrameBytes: 32,
			onFrame: (frame) => frames.push(frame),
		});

		const chunk = "data: hello\n\n".repeat(10);
		expect(Buffer.byteLength(chunk)).toBeGreaterThan(32);
		parser.feed(chunk);
		expect(frames).toHaveLength(10);
	});

	it("flushes trailing partial lines and held CR on end() and enforces maxFrameBytes on end()", () => {
		const frames: SSEFrame[] = [];
		const parser = createSSEParser({
			maxFrameBytes: 16,
			onFrame: (frame) => frames.push(frame),
		});

		// Trailing partial line without newline
		parser.feed("event: eof\ndata: partial");
		expect(frames).toHaveLength(0);
		parser.end();
		expect(frames).toEqual([{ event: "eof", data: "partial" }]);

		// Trailing held CR after data line
		parser.feed("data: cr-eof\r");
		expect(frames).toHaveLength(1);
		parser.end();
		expect(frames).toEqual([
			{ event: "eof", data: "partial" },
			{ event: "", data: "cr-eof" },
		]);

		// Trailing double CR at EOF dispatches once (no duplicate)
		parser.feed("data: double-cr\r\r");
		parser.end();
		expect(frames).toHaveLength(3);
		expect(frames[2]).toEqual({ event: "", data: "double-cr" });

		// Overflow triggered when flushing final line in end()
		parser.feed("data: 1234567890\n");
		parser.feed("data: 12345678"); // 14 bytes in buffer <= 16, but dataBytes 10+1+8=19 > 16 on end()
		expect(() => parser.end()).toThrow(SSEFrameTooLargeError);
	});

	it("resets cleanly on explicit reset(), re-entrant reset(), and exceptions inside onFrame", () => {
		const frames: SSEFrame[] = [];
		const parser = createSSEParser({
			onFrame(frame) {
				frames.push(frame);
				if (frame.data === "stop") {
					parser.reset();
				}
				if (frame.data === "throw") {
					throw new Error("callback-boom");
				}
			},
		});

		// Explicit reset discards buffered partial frame
		parser.feed("event: stale\nid: 99\nretry: 100\ndata: half");
		parser.reset();
		parser.feed("data: fresh\n\n");
		expect(frames).toEqual([{ event: "", data: "fresh" }]);

		// Re-entrant reset stops processing remaining frames in the same chunk
		parser.feed("data: stop\n\ndata: skipped\n\n");
		expect(frames).toEqual([
			{ event: "", data: "fresh" },
			{ event: "", data: "stop" },
		]);

		// Exception in onFrame leaves per-frame state clean
		expect(() => {
			parser.feed("event: bad\ndata: throw\n\n");
		}).toThrow("callback-boom");
		parser.feed("data: recovered\n\n");
		expect(frames[frames.length - 1]).toEqual({
			event: "",
			data: "recovered",
		});
	});
});
