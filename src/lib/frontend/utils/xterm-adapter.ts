// ─── xterm.js Adapter ────────────────────────────────────────────────────────
// Wraps @xterm/xterm (npm) with FitAddon. Implements TerminalAdapter interface.

import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { TerminalAdapter } from "../types.js";

// ─── ANSI Theme Colors (design system) ──────────────────────────────────────

export const ANSI_THEME: Record<string, string> = {
	background: "#111111",
	foreground: "#EEEEEE",
	cursor: "#EEEEEE",
	cursorAccent: "#111111",
	selectionBackground: "rgba(92, 156, 245, 0.3)",
	black: "#0A0A0A",
	red: "#E06C75",
	green: "#7FD88F",
	yellow: "#FAB283",
	blue: "#5C9CF5",
	magenta: "#9D7CD8",
	cyan: "#56B6C2",
	white: "#EEEEEE",
	brightBlack: "#606060",
	brightRed: "#E06C75",
	brightGreen: "#7FD88F",
	brightYellow: "#FAB283",
	brightBlue: "#5C9CF5",
	brightMagenta: "#9D7CD8",
	brightCyan: "#56B6C2",
	brightWhite: "#EEEEEE",
};

// ─── Options ────────────────────────────────────────────────────────────────

export interface XtermAdapterOptions {
	theme?: Record<string, string>;
	fontFamily?: string;
	fontSize?: number;
	cursorBlink?: boolean;
	cursorStyle?: "block" | "underline" | "bar";
	scrollback?: number;
}

export const DEFAULT_XTERM_OPTIONS: Required<XtermAdapterOptions> = {
	theme: ANSI_THEME,
	fontFamily:
		"Berkeley Mono, IBM Plex Mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, Liberation Mono, Courier New, monospace",
	fontSize: 13,
	cursorBlink: true,
	cursorStyle: "block",
	scrollback: 5000,
};

// ─── Agentic Terminal Extraction Constants & Helpers ────────────────────────

export const MAX_AGENT_TERMINAL_BYTES = 16 * 1024;
const TRUNCATION_PREFIX = "[...truncated to last 16 KB...]\n";

export interface TerminalExtractOptions {
	preferSelection?: boolean;
	maxLines?: number;
	maxBytes?: number;
}

export interface TerminalExtractResult {
	text: string;
	source: "selection" | "recent";
	lineCount: number;
	truncated: boolean;
}

export interface TerminalSearchResult {
	found: boolean;
	lineIndex: number;
	totalMatches: number;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI DCS/PM/APC sequence stripping
const ANSI_DCS_PM_APC_RE = /\x1b[P^_][\s\S]*?\x1b\\/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI OSC sequence stripping
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI CSI sequence stripping
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI charset ESC sequence stripping
const ANSI_CHARSET_RE = /\x1b[()#][A-Za-z0-9]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI single-char ESC sequence stripping
const ANSI_SINGLE_ESC_RE = /\x1b[@-Z\\-_78=>c]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control character stripping (preserves \t, \n, \r)
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

/**
 * Strip ANSI escape sequences (CSI, OSC, DCS/PM/APC, charset, single-char ESC)
 * and non-printable control characters, normalize CRLF to LF, resolve bare CR
 * carriage-return overwrites per line (so progress bars keep only the final
 * rendered frame), and trim trailing horizontal whitespace per line.
 */
export function stripAnsi(raw: string): string {
	if (!raw) return "";

	const cleaned = raw
		.replace(ANSI_DCS_PM_APC_RE, "")
		.replace(ANSI_OSC_RE, "")
		.replace(ANSI_CSI_RE, "")
		.replace(ANSI_CHARSET_RE, "")
		.replace(ANSI_SINGLE_ESC_RE, "")
		.replace(/\r\n/g, "\n")
		.replace(CONTROL_CHARS_RE, "");

	const lines = cleaned.split("\n");
	for (let i = 0; i < lines.length; i++) {
		let line = lines[i] ?? "";
		if (line.includes("\r")) {
			const segments = line.split("\r");
			let resolved = "";
			for (let j = segments.length - 1; j >= 0; j--) {
				const seg = segments[j] ?? "";
				if (seg.length > 0) {
					resolved = seg;
					break;
				}
			}
			line = resolved;
		}
		lines[i] = line.replace(/[ \t]+$/, "");
	}

	return lines.join("\n");
}

/**
 * Decode the trailing `maxBytes` of a UTF-8 byte array without splitting a
 * multi-byte UTF-8 character sequence.
 */
function decodeUtf8Tail(bytes: Uint8Array, maxBytes: number): string {
	if (maxBytes <= 0 || bytes.byteLength === 0) return "";
	let start = Math.max(0, bytes.byteLength - maxBytes);
	// Advance past any UTF-8 continuation bytes (0b10xxxxxx) so decoding
	// always begins on a valid character boundary.
	while (start < bytes.byteLength) {
		const byte = bytes[start];
		if (byte === undefined || (byte & 0xc0) !== 0x80) break;
		start++;
	}
	return textDecoder.decode(bytes.subarray(start));
}

/**
 * Enforce a UTF-8 byte cap on extracted terminal output, keeping the tail
 * (most recent lines/characters on a valid UTF-8 boundary) when over limit
 * and prepending `[...truncated to last 16 KB...]\n`.
 */
export function capTerminalOutput(
	text: string,
	maxBytes = MAX_AGENT_TERMINAL_BYTES,
): { text: string; truncated: boolean } {
	const bytes = textEncoder.encode(text);
	if (bytes.byteLength <= maxBytes) {
		return { text, truncated: false };
	}

	const prefixBytes = textEncoder.encode(TRUNCATION_PREFIX);
	if (maxBytes <= prefixBytes.byteLength) {
		return {
			text: decodeUtf8Tail(bytes, Math.max(0, maxBytes)),
			truncated: true,
		};
	}

	const budget = maxBytes - prefixBytes.byteLength;
	let tail = decodeUtf8Tail(bytes, budget);

	// Prefer starting on a clean line boundary when a partial leading line can
	// be skipped without discarding the bulk of the kept tail.
	const firstNewline = tail.indexOf("\n");
	if (
		firstNewline !== -1 &&
		firstNewline < tail.length - 1 &&
		tail.length - (firstNewline + 1) >= Math.floor(tail.length * 0.5)
	) {
		tail = tail.slice(firstNewline + 1);
	}

	return {
		text: `${TRUNCATION_PREFIX}${tail}`,
		truncated: true,
	};
}

/**
 * Count logical non-marker lines in an extracted output payload.
 */
export function countExtractedLines(text: string, truncated: boolean): number {
	const body =
		truncated && text.startsWith(TRUNCATION_PREFIX)
			? text.slice(TRUNCATION_PREFIX.length)
			: text;
	const trimmed = body.replace(/\n+$/, "");
	if (trimmed.length === 0) return 0;
	return trimmed.split("\n").length;
}

/**
 * Transform an ASCII letter or control symbol (`a-z`, `A-Z`, `[`, `\`, `]`,
 * `^`, `_`, `@`, `?`) into its corresponding terminal control byte.
 * When given multi-character input starting with a mappable character, only
 * the first character is transformed; escape sequences and non-mappable
 * characters are returned unchanged.
 */
export function applyStickyCtrl(data: string): string {
	if (!data) return data;
	const first = data.charCodeAt(0);
	let mapped: number | null = null;

	if (first >= 97 && first <= 122) {
		// a-z -> 0x01-0x1a
		mapped = first - 96;
	} else if (first >= 64 && first <= 95) {
		// @, A-Z, [, \, ], ^, _ -> 0x00-0x1f
		mapped = first - 64;
	} else if (first === 63) {
		// ? -> 0x7f (DEL)
		mapped = 0x7f;
	}

	if (mapped === null) return data;
	return String.fromCharCode(mapped) + data.slice(1);
}

// ─── XtermAdapter class ─────────────────────────────────────────────────────

export class XtermAdapter implements TerminalAdapter {
	private readonly terminal: Terminal;
	private readonly fitAddon: FitAddon;
	private disposed = false;
	private lastSearchQuery = "";
	private lastSearchMatchIndex = -1;

	constructor(options?: XtermAdapterOptions) {
		const mergedOpts = { ...DEFAULT_XTERM_OPTIONS, ...options };

		this.terminal = new Terminal({
			theme: mergedOpts.theme,
			fontFamily: mergedOpts.fontFamily,
			fontSize: mergedOpts.fontSize,
			cursorBlink: mergedOpts.cursorBlink,
			cursorStyle: mergedOpts.cursorStyle,
			scrollback: mergedOpts.scrollback,
		});

		this.fitAddon = new FitAddon();
		this.terminal.loadAddon(this.fitAddon);
	}

	/** Mount the terminal into a container element. */
	mount(container: HTMLElement): void {
		this.terminal.open(container);
		this.fitAddon.fit();
	}

	/** Write data to the terminal. */
	write(data: string): void {
		if (!this.disposed) {
			this.terminal.write(data);
		}
	}

	/** Register a callback for user input data. */
	onData(cb: (data: string) => void): void {
		this.terminal.onData(cb);
	}

	/** Register a callback for terminal resize events. */
	onResize(cb: (size: { cols: number; rows: number }) => void): void {
		this.terminal.onResize(cb);
	}

	/**
	 * Paste text as if typed. xterm routes it through onData and honors
	 * bracketed paste mode. Used by the mobile Paste button because iOS
	 * Safari does not show its paste callout on xterm's hidden textarea.
	 */
	paste(text: string): void {
		this.terminal.paste(text);
	}

	/** Fit the terminal to its container and return new dimensions. */
	resize(): { cols: number; rows: number } {
		this.fitAddon.fit();
		return { cols: this.terminal.cols, rows: this.terminal.rows };
	}

	/** Scroll the terminal viewport by a number of lines (negative = up). */
	scrollLines(n: number): void {
		this.terminal.scrollLines(n);
	}

	/** Update font size and re-fit. Returns new dimensions. */
	setFontSize(px: number): { cols: number; rows: number } {
		this.terminal.options.fontSize = px;
		this.fitAddon.fit();
		return { cols: this.terminal.cols, rows: this.terminal.rows };
	}

	/** Update the terminal theme at runtime */
	setTheme(theme: Record<string, string>): void {
		this.terminal.options.theme = theme;
	}

	/** Focus the terminal. */
	focus(): void {
		this.terminal.focus();
	}

	/** Clear the terminal scrollback buffer and reset search state. */
	clear(): void {
		if (this.disposed) return;
		this.terminal.clear();
		this.lastSearchQuery = "";
		this.lastSearchMatchIndex = -1;
	}

	/** Whether the terminal currently has a non-empty text selection. */
	hasSelection(): boolean {
		if (this.disposed) return false;
		return this.getSelectionText().length > 0;
	}

	/** Return the current terminal selection with ANSI codes stripped. */
	getSelectionText(): string {
		if (this.disposed) return "";
		return stripAnsi(this.terminal.getSelection());
	}

	/**
	 * Walk the active xterm buffer, joining wrapped rows, trimming trailing
	 * blank rows after the cursor, and returning the last `maxLines` logical
	 * lines with an ANSI-stripping safety pass.
	 */
	getBufferText(maxLines = 50): string {
		if (this.disposed || maxLines <= 0) return "";
		const buffer = this.terminal.buffer.active;
		const logicalLines: { text: string; lastRowIndex: number }[] = [];

		for (let i = 0; i < buffer.length; i++) {
			const line = buffer.getLine(i);
			if (!line) continue;
			const rowText = line.translateToString(true);
			if (line.isWrapped && logicalLines.length > 0) {
				const prev = logicalLines[logicalLines.length - 1];
				if (prev) {
					prev.text += rowText;
					prev.lastRowIndex = i;
				}
			} else {
				logicalLines.push({ text: rowText, lastRowIndex: i });
			}
		}

		// Trim trailing blank rows (after baseY + cursorY as well as empty tail rows).
		const cursorRow = buffer.baseY + buffer.cursorY;
		while (logicalLines.length > 0) {
			const last = logicalLines[logicalLines.length - 1];
			if (!last) break;
			if (last.text.trim() === "" && last.lastRowIndex >= cursorRow) {
				logicalLines.pop();
				continue;
			}
			if (last.text.trim() === "") {
				logicalLines.pop();
				continue;
			}
			break;
		}

		const recent = logicalLines.slice(-maxLines).map((entry) => entry.text);
		return stripAnsi(recent.join("\n"));
	}

	/**
	 * Extract ANSI-stripped terminal output capped to `maxBytes` (default 16 KiB)
	 * for sending or staging to the agent composer.
	 */
	extractForAgent(options?: TerminalExtractOptions): TerminalExtractResult {
		const preferSelection = options?.preferSelection ?? true;
		const maxLines = options?.maxLines ?? 50;
		const maxBytes = options?.maxBytes ?? MAX_AGENT_TERMINAL_BYTES;

		let source: "selection" | "recent" = "recent";
		let raw = "";
		if (preferSelection && this.hasSelection()) {
			source = "selection";
			raw = this.getSelectionText();
		} else {
			raw = this.getBufferText(maxLines);
		}

		const capped = capTerminalOutput(raw, maxBytes);
		return {
			text: capped.text,
			source,
			lineCount: countExtractedLines(capped.text, capped.truncated),
			truncated: capped.truncated,
		};
	}

	/**
	 * Case-insensitive search over the active terminal buffer. Tracks match
	 * position across successive next/prev calls and scrolls the matched line
	 * into the center of the viewport.
	 */
	findInBuffer(
		query: string,
		direction: "next" | "prev" = "next",
	): TerminalSearchResult {
		if (this.disposed || !query) {
			this.lastSearchQuery = "";
			this.lastSearchMatchIndex = -1;
			return { found: false, lineIndex: -1, totalMatches: 0 };
		}

		const buffer = this.terminal.buffer.active;
		const needle = query.toLowerCase();
		const logicalLines: { text: string; startRowIndex: number }[] = [];

		for (let i = 0; i < buffer.length; i++) {
			const line = buffer.getLine(i);
			if (!line) continue;
			const rowText = line.translateToString(true);
			if (line.isWrapped && logicalLines.length > 0) {
				const prev = logicalLines[logicalLines.length - 1];
				if (prev) {
					prev.text += rowText;
				}
			} else {
				logicalLines.push({ text: rowText, startRowIndex: i });
			}
		}

		const matches: number[] = [];
		for (const entry of logicalLines) {
			if (entry.text.toLowerCase().includes(needle)) {
				matches.push(entry.startRowIndex);
			}
		}

		if (matches.length === 0) {
			this.lastSearchQuery = needle;
			this.lastSearchMatchIndex = -1;
			return { found: false, lineIndex: -1, totalMatches: 0 };
		}

		let nextIndex: number;
		if (
			needle !== this.lastSearchQuery ||
			this.lastSearchMatchIndex < 0 ||
			this.lastSearchMatchIndex >= matches.length
		) {
			nextIndex = direction === "prev" ? matches.length - 1 : 0;
		} else if (direction === "prev") {
			nextIndex =
				(this.lastSearchMatchIndex - 1 + matches.length) % matches.length;
		} else {
			nextIndex = (this.lastSearchMatchIndex + 1) % matches.length;
		}

		this.lastSearchQuery = needle;
		this.lastSearchMatchIndex = nextIndex;

		const lineIndex = matches[nextIndex] ?? -1;
		if (lineIndex >= 0) {
			const halfViewport = Math.floor((this.terminal.rows || 0) / 2);
			this.terminal.scrollToLine(Math.max(0, lineIndex - halfViewport));
		}

		return {
			found: lineIndex >= 0,
			lineIndex,
			totalMatches: matches.length,
		};
	}

	/** Dispose of the terminal and its addons. */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.fitAddon.dispose();
		this.terminal.dispose();
	}

	/** Current column count. */
	get cols(): number {
		return this.terminal.cols;
	}

	/** Current row count. */
	get rows(): number {
		return this.terminal.rows;
	}
}

/** Factory function for creating XtermAdapter instances. */
export function createXtermAdapter(
	options?: XtermAdapterOptions,
): TerminalAdapter {
	return new XtermAdapter(options);
}
