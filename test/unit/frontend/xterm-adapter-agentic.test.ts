// ─── Agentic Terminal Adapter & Store Tests ──────────────────────────────────
// Tests ANSI stripping, 16 KiB UTF-8 byte capping, sticky Ctrl byte mapping,
// XtermAdapter buffer extraction/search/clear, and terminal.svelte.ts helpers.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface MockLine {
	text: string;
	isWrapped?: boolean;
}

interface MockMarker {
	id: number;
	line: number;
	isDisposed: boolean;
	dispose: ReturnType<typeof vi.fn>;
	onDispose: ReturnType<typeof vi.fn>;
}

interface MockTerminalController {
	cols: number;
	rows: number;
	selection: string;
	baseY: number;
	cursorY: number;
	bufferType: "normal" | "alternate";
	lines: MockLine[];
	markers: MockMarker[];
	emitData: (data: string) => void;
	clear: ReturnType<typeof vi.fn>;
	focus: ReturnType<typeof vi.fn>;
	paste: ReturnType<typeof vi.fn>;
	scrollToLine: ReturnType<typeof vi.fn>;
	scrollLines: ReturnType<typeof vi.fn>;
	write: ReturnType<typeof vi.fn>;
	open: ReturnType<typeof vi.fn>;
	dispose: ReturnType<typeof vi.fn>;
	loadAddon: ReturnType<typeof vi.fn>;
	onData: ReturnType<typeof vi.fn>;
	onResize: ReturnType<typeof vi.fn>;
	registerMarker: ReturnType<typeof vi.fn>;
}

const mockTerminalState = vi.hoisted(() => ({
	latest: null as MockTerminalController | null,
}));

vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

vi.mock("@xterm/addon-fit", () => ({
	FitAddon: class MockFitAddon {
		fit = vi.fn();
		dispose = vi.fn();
	},
}));

vi.mock("@xterm/xterm", () => ({
	Terminal: class MockTerminal {
		cols = 80;
		rows = 24;
		options: Record<string, unknown> = {};
		private selection = "";
		private baseY = 0;
		private cursorY = 0;
		private bufferType: "normal" | "alternate" = "normal";
		private lines: MockLine[] = [];
		private dataListeners: Array<(data: string) => void> = [];
		private markers: MockMarker[] = [];
		private nextMarkerId = 1;

		clear = vi.fn(() => {
			this.lines = [];
			this.baseY = 0;
			this.cursorY = 0;
		});
		focus = vi.fn();
		paste = vi.fn();
		scrollToLine = vi.fn();
		scrollLines = vi.fn();
		write = vi.fn();
		open = vi.fn();
		dispose = vi.fn();
		loadAddon = vi.fn();
		onData = vi.fn((cb: (data: string) => void) => {
			this.dataListeners.push(cb);
			return {
				dispose: () => {
					this.dataListeners = this.dataListeners.filter((fn) => fn !== cb);
				},
			};
		});
		onResize = vi.fn();
		registerMarker = vi.fn((cursorYOffset = 0) => {
			const marker: MockMarker = {
				id: this.nextMarkerId++,
				line: this.baseY + this.cursorY + cursorYOffset,
				isDisposed: false,
				dispose: vi.fn(() => {
					marker.isDisposed = true;
					marker.line = -1;
				}),
				onDispose: vi.fn(() => ({ dispose: vi.fn() })),
			};
			this.markers.push(marker);
			return marker;
		});

		constructor() {
			const self = this;
			mockTerminalState.latest = {
				get cols() {
					return self.cols;
				},
				set cols(v: number) {
					self.cols = v;
				},
				get rows() {
					return self.rows;
				},
				set rows(v: number) {
					self.rows = v;
				},
				get selection() {
					return self.selection;
				},
				set selection(v: string) {
					self.selection = v;
				},
				get baseY() {
					return self.baseY;
				},
				set baseY(v: number) {
					self.baseY = v;
				},
				get cursorY() {
					return self.cursorY;
				},
				set cursorY(v: number) {
					self.cursorY = v;
				},
				get bufferType() {
					return self.bufferType;
				},
				set bufferType(v: "normal" | "alternate") {
					self.bufferType = v;
				},
				get lines() {
					return self.lines;
				},
				set lines(v: MockLine[]) {
					self.lines = v;
				},
				get markers() {
					return self.markers;
				},
				emitData(data: string) {
					for (const fn of [...self.dataListeners]) fn(data);
				},
				clear: this.clear,
				focus: this.focus,
				paste: this.paste,
				scrollToLine: this.scrollToLine,
				scrollLines: this.scrollLines,
				write: this.write,
				open: this.open,
				dispose: this.dispose,
				loadAddon: this.loadAddon,
				onData: this.onData,
				onResize: this.onResize,
				registerMarker: this.registerMarker,
			};
		}

		getSelection(): string {
			return this.selection;
		}

		get buffer() {
			const self = this;
			return {
				active: {
					get type() {
						return self.bufferType;
					},
					get baseY() {
						return self.baseY;
					},
					get cursorY() {
						return self.cursorY;
					},
					get length() {
						return self.lines.length;
					},
					getLine(y: number) {
						const entry = self.lines[y];
						if (!entry) return undefined;
						return {
							isWrapped: Boolean(entry.isWrapped),
							translateToString(trimRight?: boolean) {
								return trimRight
									? entry.text.replace(/[ \t]+$/, "")
									: entry.text;
							},
						};
					},
				},
			};
		}
	},
}));

import {
	clearActiveTerminal,
	closePanel,
	consumeStickyCtrl,
	destroyAll,
	extractTerminalOutput,
	focusTerminal,
	getScrollback,
	handlePtyCreated,
	handlePtyOutput,
	hasTerminalSelection,
	registerTerminalAdapter,
	searchTerminalBuffer,
	terminalState,
	toggleStickyCtrl,
	unregisterTerminalAdapter,
} from "../../../src/lib/frontend/stores/terminal.svelte.js";
import {
	applyStickyCtrl,
	capTerminalOutput,
	MAX_AGENT_TERMINAL_BYTES,
	stripAnsi,
	XtermAdapter,
} from "../../../src/lib/frontend/utils/xterm-adapter.js";

const encoder = new TextEncoder();

describe("stripAnsi", () => {
	it("strips CSI color, cursor, and erase sequences", () => {
		const raw =
			"\x1b[1;32mPASS\x1b[0m \x1b[38;2;92;156;245mtest/foo.ts\x1b[0m\x1b[2K\x1b[?25h";
		expect(stripAnsi(raw)).toBe("PASS test/foo.ts");
	});

	it("strips OSC sequences terminated by BEL or ST including hyperlinks", () => {
		const raw =
			"\x1b]0;Window Title\x07\x1b]8;;https://example.com\x1b\\Click\x1b]8;;\x1b\\ ok";
		expect(stripAnsi(raw)).toBe("Click ok");
	});

	it("strips DCS, PM, APC, charset, and single-char ESC sequences", () => {
		const raw =
			"\x1bPtmux;\x1b[31mhidden\x1b\\A\x1b^pm-data\x1b\\B\x1b_apc-data\x1b\\C\x1b(BD\x1b=E\x1b>F\x1bMG\x1b7\x1b8\x1bcH";
		expect(stripAnsi(raw)).toBe("ABCDEFGH");
	});

	it("strips BEL, backspace, and non-printable control chars while preserving tabs and newlines", () => {
		const raw = "\tcol1\x07\x08\x00\x7f\tcol2\n\trow2";
		expect(stripAnsi(raw)).toBe("\tcol1\tcol2\n\trow2");
	});

	it("normalizes CRLF and resolves bare CR progress-bar overwrites", () => {
		const frames = Array.from(
			{ length: 500 },
			(_, i) => `Downloading ${i + 1}/500`,
		).join("\r");
		const raw = `Start\r\n${frames}\r\x1b[KDone 100%\r\nTrailing\r\n`;
		expect(stripAnsi(raw)).toBe("Start\nDone 100%\nTrailing\n");
	});

	it("keeps last non-empty CR segment when a line ends with a trailing CR", () => {
		expect(stripAnsi("50%\r100%\r")).toBe("100%");
		expect(stripAnsi("\r\r")).toBe("");
	});

	it("trims trailing horizontal whitespace per line while preserving leading indentation", () => {
		const raw = "  indented   \t \n\tkeep-tab  \nplain";
		expect(stripAnsi(raw)).toBe("  indented\n\tkeep-tab\nplain");
	});
});

describe("capTerminalOutput", () => {
	it("defines MAX_AGENT_TERMINAL_BYTES as 16 KiB", () => {
		expect(MAX_AGENT_TERMINAL_BYTES).toBe(16 * 1024);
	});

	it("returns text unchanged when within the 16 KiB UTF-8 byte cap", () => {
		const exact = "a".repeat(MAX_AGENT_TERMINAL_BYTES);
		const res = capTerminalOutput(exact);
		expect(res.truncated).toBe(false);
		expect(res.text).toBe(exact);
	});

	it("truncates to tail with 16 KB banner when exceeding limit", () => {
		const lines = Array.from(
			{ length: 600 },
			(_, i) => `line-${String(i).padStart(4, "0")}: ${"x".repeat(40)}`,
		);
		const input = lines.join("\n");
		const res = capTerminalOutput(input);

		expect(res.truncated).toBe(true);
		expect(res.text.startsWith("[...truncated to last 16 KB...]\n")).toBe(true);
		expect(encoder.encode(res.text).byteLength).toBeLessThanOrEqual(
			MAX_AGENT_TERMINAL_BYTES,
		);
		expect(res.text).toContain("line-0599:");
		expect(res.text).not.toContain("line-0000:");
	});

	it("preserves valid UTF-8 boundaries when truncating multi-byte emojis and CJK", () => {
		const input = "🔥你好".repeat(3000);
		const res = capTerminalOutput(input, 512);

		expect(res.truncated).toBe(true);
		expect(res.text.startsWith("[...truncated to last 16 KB...]\n")).toBe(true);
		expect(encoder.encode(res.text).byteLength).toBeLessThanOrEqual(512);
		expect(res.text).not.toContain("\uFFFD");
		expect(res.text.endsWith("🔥你好")).toBe(true);
	});

	it("handles tiny maxBytes smaller than the truncation banner", () => {
		const res = capTerminalOutput("🔥abcde", 5);
		expect(res.truncated).toBe(true);
		expect(encoder.encode(res.text).byteLength).toBeLessThanOrEqual(5);
		expect(res.text).toBe("abcde");
	});
});

describe("applyStickyCtrl", () => {
	it("maps lowercase and uppercase ASCII letters to control bytes", () => {
		expect(applyStickyCtrl("a")).toBe("\x01");
		expect(applyStickyCtrl("c")).toBe("\x03");
		expect(applyStickyCtrl("C")).toBe("\x03");
		expect(applyStickyCtrl("d")).toBe("\x04");
		expect(applyStickyCtrl("l")).toBe("\x0c");
		expect(applyStickyCtrl("z")).toBe("\x1a");
		expect(applyStickyCtrl("Z")).toBe("\x1a");
	});

	it("maps terminal control punctuation symbols", () => {
		expect(applyStickyCtrl("@")).toBe("\x00");
		expect(applyStickyCtrl("[")).toBe("\x1b");
		expect(applyStickyCtrl("\\")).toBe("\x1c");
		expect(applyStickyCtrl("]")).toBe("\x1d");
		expect(applyStickyCtrl("^")).toBe("\x1e");
		expect(applyStickyCtrl("_")).toBe("\x1f");
		expect(applyStickyCtrl("?")).toBe("\x7f");
	});

	it("transforms only the first character on multi-character input and leaves non-mappable input unchanged", () => {
		expect(applyStickyCtrl("cd")).toBe("\x03d");
		expect(applyStickyCtrl("\x1b[A")).toBe("\x1b[A");
		expect(applyStickyCtrl("/")).toBe("/");
		expect(applyStickyCtrl("|")).toBe("|");
		expect(applyStickyCtrl("-")).toBe("-");
		expect(applyStickyCtrl("1")).toBe("1");
		expect(applyStickyCtrl("")).toBe("");
	});
});

describe("XtermAdapter agentic methods", () => {
	let adapter: XtermAdapter;
	let ctrl: MockTerminalController;

	beforeEach(() => {
		adapter = new XtermAdapter();
		if (!mockTerminalState.latest) {
			throw new Error("MockTerminal was not initialized");
		}
		ctrl = mockTerminalState.latest;
	});

	afterEach(() => {
		adapter.dispose();
	});

	it("reads and ANSI-strips selections via hasSelection and getSelectionText", () => {
		expect(adapter.hasSelection()).toBe(false);
		expect(adapter.getSelectionText()).toBe("");

		ctrl.selection = "   \t  ";
		expect(adapter.hasSelection()).toBe(false);

		ctrl.selection = "\x1b[31mError:\x1b[0m build failed   \r\nsecond line  ";
		expect(adapter.hasSelection()).toBe(true);
		expect(adapter.getSelectionText()).toBe("Error: build failed\nsecond line");
	});

	it("joins wrapped buffer rows, trims blank rows after cursor, and returns last N logical lines", () => {
		ctrl.baseY = 0;
		ctrl.cursorY = 3;
		ctrl.lines = [
			{ text: "line 1   " },
			{ text: "wrapped-part-1-" },
			{ text: "wrapped-part-2", isWrapped: true },
			{ text: "\x1b[32mline 3\x1b[0m" },
			{ text: "" },
			{ text: "   " },
			{ text: "" },
		];

		expect(adapter.getBufferText(50)).toBe(
			"line 1\nwrapped-part-1-wrapped-part-2\nline 3",
		);
		expect(adapter.getBufferText(2)).toBe(
			"wrapped-part-1-wrapped-part-2\nline 3",
		);
	});

	it("preserves trailing spaces at soft-wrap seams without injecting 16 KiB banner", () => {
		ctrl.lines = [
			{ text: "foo bar " },
			{ text: "baz   ", isWrapped: true },
			{ text: "alpha " },
			{ text: "beta ", isWrapped: true },
			{ text: "gamma   ", isWrapped: true },
		];

		expect(adapter.getBufferText(50)).toBe("foo bar baz\nalpha beta gamma");

		// Over 16 KiB clipboard copy must NOT inject the agent truncation banner
		const bigLines: MockLine[] = Array.from({ length: 400 }, (_, i) => ({
			text: `row-${String(i).padStart(4, "0")}-${"x".repeat(60)}`,
		}));
		ctrl.lines = bigLines;
		const full = adapter.getBufferText(Number.POSITIVE_INFINITY);
		expect(full).not.toContain("[...truncated to last 16 KB...]");
		expect(full).toContain("row-0000-");
		expect(full).toContain("row-0399-");
	});

	it("tracks last command via registerMarker(0) on Enter, falls back to prevCmdMarker, prompt heuristic, and 25 lines", () => {
		// 1. Marker-based extraction on Enter
		ctrl.baseY = 0;
		ctrl.cursorY = 0;
		ctrl.lines = [{ text: "$ echo one" }];
		ctrl.emitData("\r"); // marker 1 pinned at line 0

		ctrl.lines = [
			{ text: "$ echo one" },
			{ text: "one" },
			{ text: "$ echo two" },
		];
		ctrl.cursorY = 2;
		ctrl.emitData("\r"); // marker 2 pinned at line 2

		ctrl.lines = [
			{ text: "$ echo one" },
			{ text: "one" },
			{ text: "$ echo two" },
			{ text: "two-a" },
			{ text: "two-b" },
			{ text: "$ " },
		];
		ctrl.cursorY = 5;
		expect(adapter.getLastCommandOutput()).toBe("$ echo two\ntwo-a\ntwo-b");

		// 2. Empty Enter falls back to prevCmdMarker
		ctrl.emitData("\r"); // marker 3 pinned at line 5 ("$ "), prev is marker 2 (line 2)
		ctrl.lines = [...ctrl.lines, { text: "$ " }];
		ctrl.cursorY = 6;
		expect(adapter.getLastCommandOutput()).toBe("$ echo two\ntwo-a\ntwo-b");

		// 3. Clear disposes command markers
		adapter.clear();
		expect(ctrl.markers.every((m) => m.isDisposed)).toBe(true);

		// 4. Alternate buffer (e.g. vim/htop) does NOT register markers
		const countBefore = ctrl.registerMarker.mock.calls.length;
		ctrl.bufferType = "alternate";
		ctrl.emitData("\r");
		expect(ctrl.registerMarker.mock.calls.length).toBe(countBefore);
		ctrl.bufferType = "normal";

		// 5. Prompt-heuristic fallback when no markers exist (reattached scrollback)
		ctrl.lines = [
			{ text: "ethan@devbox:~/proj$ git status" },
			{ text: "On branch testing" },
			{ text: "nothing to commit" },
			{ text: "ethan@devbox:~/proj$ " },
		];
		expect(adapter.getLastCommandOutput()).toBe(
			"ethan@devbox:~/proj$ git status\nOn branch testing\nnothing to commit",
		);

		// 6. 25-line fallback when neither markers nor recognizable prompts exist
		ctrl.lines = Array.from({ length: 40 }, (_, i) => ({
			text: `raw-log-line-${i}`,
		}));
		const fallback = adapter.getLastCommandOutput(25);
		expect(fallback.split("\n")).toHaveLength(25);
		expect(fallback).toContain("raw-log-line-15");
		expect(fallback).toContain("raw-log-line-39");
		expect(fallback).not.toContain("raw-log-line-14");
	});

	it("extractForAgent prefers selection when available and falls back to recent buffer", () => {
		ctrl.cursorY = 2;
		ctrl.lines = [
			{ text: "$ pnpm test" },
			{ text: "FAIL src/app.ts" },
			{ text: "AssertionError: expected 1 to be 2" },
		];

		ctrl.selection = "\x1b[31mFAIL src/app.ts\x1b[0m";
		const fromSel = adapter.extractForAgent({ preferSelection: true });
		expect(fromSel).toEqual({
			text: "FAIL src/app.ts",
			source: "selection",
			lineCount: 1,
			truncated: false,
		});

		const forcedRecent = adapter.extractForAgent({
			preferSelection: false,
			maxLines: 2,
		});
		expect(forcedRecent).toEqual({
			text: "FAIL src/app.ts\nAssertionError: expected 1 to be 2",
			source: "recent",
			lineCount: 2,
			truncated: false,
		});
	});

	it("findInBuffer matches case-insensitively across wrapped lines, cycles next/prev, and centers viewport", () => {
		ctrl.rows = 10;
		ctrl.lines = [
			{ text: "info: starting server" },
			{ text: "ERROR: failed to bind" },
			{ text: "wrapped err" },
			{ text: "or message", isWrapped: true },
			{ text: "done" },
			{ text: "Error: final crash" },
		];

		// Next cycles 1 -> 2 -> 5 -> 1
		expect(adapter.findInBuffer("error", "next")).toEqual({
			found: true,
			lineIndex: 1,
			totalMatches: 3,
		});
		expect(ctrl.scrollToLine).toHaveBeenLastCalledWith(0);

		expect(adapter.findInBuffer("error", "next")).toEqual({
			found: true,
			lineIndex: 2,
			totalMatches: 3,
		});

		expect(adapter.findInBuffer("error", "next")).toEqual({
			found: true,
			lineIndex: 5,
			totalMatches: 3,
		});
		expect(ctrl.scrollToLine).toHaveBeenLastCalledWith(0);

		// Wrap forward
		expect(adapter.findInBuffer("error", "next")).toEqual({
			found: true,
			lineIndex: 1,
			totalMatches: 3,
		});

		// Wrap backward
		expect(adapter.findInBuffer("error", "prev")).toEqual({
			found: true,
			lineIndex: 5,
			totalMatches: 3,
		});

		// Viewport centering on deeper line index
		const deepLines: MockLine[] = Array.from({ length: 40 }, (_, i) => ({
			text: i === 30 ? "TARGET needle here" : `row ${i}`,
		}));
		ctrl.lines = deepLines;
		expect(adapter.findInBuffer("needle", "next")).toEqual({
			found: true,
			lineIndex: 30,
			totalMatches: 1,
		});
		// lineIndex 30 - floor(10 / 2) = 25
		expect(ctrl.scrollToLine).toHaveBeenLastCalledWith(25);

		// No match and empty query
		expect(adapter.findInBuffer("missing", "next")).toEqual({
			found: false,
			lineIndex: -1,
			totalMatches: 0,
		});
		expect(adapter.findInBuffer("", "next")).toEqual({
			found: false,
			lineIndex: -1,
			totalMatches: 0,
		});
	});

	it("clear delegates to terminal.clear and resets search state", () => {
		ctrl.lines = [{ text: "match me" }];
		expect(adapter.findInBuffer("match", "next").found).toBe(true);

		adapter.clear();
		expect(ctrl.clear).toHaveBeenCalledTimes(1);
		expect(adapter.findInBuffer("match", "next")).toEqual({
			found: false,
			lineIndex: -1,
			totalMatches: 0,
		});
	});
});

describe("terminal.svelte.ts agentic helpers", () => {
	beforeEach(() => {
		destroyAll();
	});

	afterEach(() => {
		destroyAll();
	});

	it("manages sticky Ctrl and maximized flags and resets them on closePanel and destroyAll", () => {
		expect(terminalState.ctrlArmed).toBe(false);
		expect(terminalState.maximized).toBe(false);

		expect(toggleStickyCtrl()).toBe(true);
		expect(terminalState.ctrlArmed).toBe(true);
		expect(consumeStickyCtrl()).toBe(true);
		expect(terminalState.ctrlArmed).toBe(false);
		expect(consumeStickyCtrl()).toBe(false);

		toggleStickyCtrl();
		terminalState.maximized = true;
		closePanel();
		expect(terminalState.ctrlArmed).toBe(false);
		expect(terminalState.maximized).toBe(false);

		toggleStickyCtrl();
		terminalState.maximized = true;
		destroyAll();
		expect(terminalState.ctrlArmed).toBe(false);
		expect(terminalState.maximized).toBe(false);
	});

	it("falls back to ANSI-stripped scrollback when adapter omits extractForAgent", () => {
		handlePtyCreated({
			type: "pty_created",
			pty: {
				id: "pty-fb",
				title: "bash",
				command: "bash",
				cwd: "/tmp",
				status: "running",
				pid: 100,
			},
		});
		handlePtyOutput({
			type: "pty_output",
			ptyId: "pty-fb",
			data: "\x1b[32mline 1\x1b[0m\r\nprogress 10%\rprogress 100%\r\nline 3\r\n",
		});

		// Register minimal paste-only mock adapter (matches terminal-paste.test.ts)
		registerTerminalAdapter("pty-fb", { paste: vi.fn() });

		const extracted = extractTerminalOutput("pty-fb", { maxLines: 2 });
		expect(extracted).toEqual({
			text: "progress 100%\nline 3",
			source: "recent",
			lineCount: 2,
			truncated: false,
		});

		expect(clearActiveTerminal("pty-fb")).toBe(false);
		expect(focusTerminal("pty-fb")).toBe(false);
		expect(hasTerminalSelection("pty-fb")).toBe(false);
		expect(searchTerminalBuffer("pty-fb", "line")).toEqual({
			found: false,
			lineIndex: -1,
			totalMatches: 0,
		});

		unregisterTerminalAdapter("pty-fb");
	});

	it("delegates clear, focus, selection, extraction, and search to registered full adapter", () => {
		handlePtyCreated({
			type: "pty_created",
			pty: {
				id: "pty-full",
				title: "bash",
				command: "bash",
				cwd: "/tmp",
				status: "running",
				pid: 101,
			},
		});
		handlePtyOutput({
			type: "pty_output",
			ptyId: "pty-full",
			data: "old output\n",
		});

		const fullAdapter = {
			paste: vi.fn(),
			clear: vi.fn(),
			focus: vi.fn(),
			hasSelection: vi.fn(() => true),
			extractForAgent: vi.fn(() => ({
				text: "selected error",
				source: "selection" as const,
				lineCount: 1,
				truncated: false,
			})),
			findInBuffer: vi.fn(() => ({
				found: true,
				lineIndex: 4,
				totalMatches: 2,
			})),
		};

		registerTerminalAdapter("pty-full", fullAdapter);

		expect(focusTerminal("pty-full")).toBe(true);
		expect(fullAdapter.focus).toHaveBeenCalledTimes(1);

		expect(hasTerminalSelection("pty-full")).toBe(true);
		expect(
			extractTerminalOutput("pty-full", { preferSelection: true }),
		).toEqual({
			text: "selected error",
			source: "selection",
			lineCount: 1,
			truncated: false,
		});

		expect(searchTerminalBuffer("pty-full", "err", "prev")).toEqual({
			found: true,
			lineIndex: 4,
			totalMatches: 2,
		});
		expect(fullAdapter.findInBuffer).toHaveBeenCalledWith("err", "prev");

		expect(clearActiveTerminal("pty-full")).toBe(true);
		expect(fullAdapter.clear).toHaveBeenCalledTimes(1);
		expect(getScrollback("pty-full")).toEqual([]);

		unregisterTerminalAdapter("pty-full");
	});
});
