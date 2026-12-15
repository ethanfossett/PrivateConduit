// ─── xterm.js Adapter ────────────────────────────────────────────────────────
// Wraps @xterm/xterm (npm) with FitAddon. Implements TerminalAdapter interface.

import { FitAddon } from "@xterm/addon-fit";
import { type IDisposable, type IMarker, Terminal } from "@xterm/xterm";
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
import {
	capTerminalOutput,
	countExtractedLines,
	extractLastCommandFromLines,
	isBarePromptLine,
	MAX_AGENT_TERMINAL_BYTES,
	stripAnsi,
	type TerminalExtractOptions,
	type TerminalExtractResult,
	type TerminalSearchResult,
} from "./terminal-text.js";

export {
	capTerminalOutput,
	countExtractedLines,
	MAX_AGENT_TERMINAL_BYTES,
	stripAnsi,
	type TerminalExtractOptions,
	type TerminalExtractResult,
	type TerminalSearchResult,
};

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
	private prevCmdMarker: IMarker | null = null;
	private lastCmdMarker: IMarker | null = null;
	private onDataTrackingDisposable: IDisposable | null = null;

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

		// Track command submissions (Enter in normal buffer) with xterm markers
		// so "Copy last command" can extract the exact command + output range.
		this.onDataTrackingDisposable =
			this.terminal.onData((data) => {
				if (this.disposed) return;
				if (data.includes("\r") || data.includes("\n")) {
					this.recordCommandBoundary();
				}
			}) ?? null;
	}

	private recordCommandBoundary(): void {
		if (this.disposed) return;
		const activeBuffer = this.terminal.buffer?.active;
		if (activeBuffer?.type === "alternate") return;
		if (typeof this.terminal.registerMarker !== "function") return;
		const marker = this.terminal.registerMarker(0);
		if (!marker) return;
		this.prevCmdMarker?.dispose();
		this.prevCmdMarker = this.lastCmdMarker;
		this.lastCmdMarker = marker;
	}

	private disposeCommandMarkers(): void {
		this.prevCmdMarker?.dispose();
		this.prevCmdMarker = null;
		this.lastCmdMarker?.dispose();
		this.lastCmdMarker = null;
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

	/** Clear the terminal scrollback buffer and reset search/command state. */
	clear(): void {
		if (this.disposed) return;
		this.disposeCommandMarkers();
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
	 * Walk the active xterm buffer and join soft-wrapped physical rows into
	 * logical lines. Calls `translateToString(!continued)` so trailing spaces
	 * are preserved across wrap seams and trimmed only on the final physical
	 * row of each logical line.
	 */
	private getLogicalLines(): {
		text: string;
		startRowIndex: number;
		lastRowIndex: number;
	}[] {
		const buffer = this.terminal.buffer.active;
		const logicalLines: {
			text: string;
			startRowIndex: number;
			lastRowIndex: number;
		}[] = [];

		for (let i = 0; i < buffer.length; i++) {
			const line = buffer.getLine(i);
			if (!line) continue;
			const nextLine =
				i + 1 < buffer.length ? buffer.getLine(i + 1) : undefined;
			const continued = Boolean(nextLine?.isWrapped);
			const rowText = line.translateToString(!continued);
			if (line.isWrapped && logicalLines.length > 0) {
				const prev = logicalLines[logicalLines.length - 1];
				if (prev) {
					prev.text += rowText;
					prev.lastRowIndex = i;
				}
			} else {
				logicalLines.push({
					text: rowText,
					startRowIndex: i,
					lastRowIndex: i,
				});
			}
		}

		return logicalLines;
	}

	/**
	 * Walk the active xterm buffer, joining wrapped rows without dropping
	 * spaces at wrap seams, trimming trailing blank logical lines, and
	 * returning the last `maxLines` logical lines with ANSI stripped.
	 * Never injects the 16 KiB agent truncation banner.
	 */
	getBufferText(maxLines = 50): string {
		if (this.disposed || maxLines <= 0) return "";
		const logicalLines = this.getLogicalLines();

		while (logicalLines.length > 0) {
			const last = logicalLines[logicalLines.length - 1];
			if (!last || last.text.trim() !== "") break;
			logicalLines.pop();
		}

		const slice = Number.isFinite(maxLines)
			? logicalLines.slice(-maxLines)
			: logicalLines;
		return stripAnsi(slice.map((entry) => entry.text).join("\n"));
	}

	/**
	 * Extract the most recent command and its output using xterm command
	 * markers recorded on `\r` in the normal buffer, falling back to a
	 * shell-prompt heuristic and finally to the last `fallbackLines` lines.
	 */
	getLastCommandOutput(fallbackLines = 25): string {
		if (this.disposed) return "";
		const logicalLines = this.getLogicalLines();

		while (logicalLines.length > 0) {
			const last = logicalLines[logicalLines.length - 1];
			if (!last || last.text.trim() !== "") break;
			logicalLines.pop();
		}

		if (logicalLines.length === 0) return "";

		const extractRange = (startLine: number, endLineExclusive?: number) => {
			const matched = logicalLines
				.filter(
					(entry) =>
						entry.lastRowIndex >= startLine &&
						(endLineExclusive === undefined ||
							entry.startRowIndex < endLineExclusive),
				)
				.map((entry) => entry.text);

			// Strip trailing blank lines and idle prompt lines.
			while (
				matched.length > 0 &&
				((matched[matched.length - 1] ?? "").trim() === "" ||
					isBarePromptLine(matched[matched.length - 1] ?? ""))
			) {
				matched.pop();
			}
			return matched;
		};

		if (this.lastCmdMarker && this.lastCmdMarker.line >= 0) {
			const fromLast = extractRange(this.lastCmdMarker.line);
			if (fromLast.length > 0) {
				return stripAnsi(fromLast.join("\n"));
			}
			// User likely hit Enter on an empty prompt; check previous command marker.
			if (this.prevCmdMarker && this.prevCmdMarker.line >= 0) {
				const endExcl =
					this.lastCmdMarker.line > this.prevCmdMarker.line
						? this.lastCmdMarker.line
						: undefined;
				const fromPrev = extractRange(this.prevCmdMarker.line, endExcl);
				if (fromPrev.length > 0) {
					return stripAnsi(fromPrev.join("\n"));
				}
			}
		}

		return stripAnsi(
			extractLastCommandFromLines(
				logicalLines.map((entry) => entry.text),
				fallbackLines,
			),
		);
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

		const needle = query.toLowerCase();
		const logicalLines = this.getLogicalLines();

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
		this.disposeCommandMarkers();
		this.onDataTrackingDisposable?.dispose();
		this.onDataTrackingDisposable = null;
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
