// ─── Pure Terminal Text Extraction Helpers ───────────────────────────────────
// Extracted from xterm-adapter.ts so terminal.svelte.ts never statically pulls
// @xterm/xterm (345 KB) into the main application entry chunk.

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
 * carriage-return overwrites per line, and trim trailing horizontal whitespace.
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

function decodeUtf8Tail(bytes: Uint8Array, maxBytes: number): string {
	if (maxBytes <= 0 || bytes.byteLength === 0) return "";
	let start = Math.max(0, bytes.byteLength - maxBytes);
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

// ─── Prompt Heuristics & Last-Command Extraction ────────────────────────────

const BARE_PROMPT_RE =
	/^(?:[$❯›»]|(?:[\w.-]+@[\w.-]+[^\r\n]{0,80}|(?:~|\/)[^\r\n]{0,60})\s*[$#%❯›»])\s*$/;

const COMMAND_PROMPT_RE =
	/^(?:[$❯›»]|(?:[\w.-]+@[\w.-]+[^\r\n]{0,80}|(?:~|\/)[^\r\n]{0,60})\s*[$#%❯›»])\s+\S/;

/** Whether a line looks like an idle shell prompt with no command typed yet. */
export function isBarePromptLine(line: string): boolean {
	return BARE_PROMPT_RE.test(line.trim());
}

/** Whether a line looks like a shell prompt followed by a command. */
export function isCommandPromptLine(line: string): boolean {
	return COMMAND_PROMPT_RE.test(line.trim());
}

/**
 * Extract the last command and its output from an array of logical lines.
 * Falls back to the last `fallbackLines` lines when no shell prompt is found.
 */
export function extractLastCommandFromLines(
	lines: readonly string[],
	fallbackLines = 25,
): string {
	const trimmed = [...lines];
	while (
		trimmed.length > 0 &&
		(trimmed[trimmed.length - 1] ?? "").trim() === ""
	) {
		trimmed.pop();
	}
	if (trimmed.length === 0) return "";

	// Drop a single trailing idle prompt if there is content above it.
	if (
		trimmed.length > 1 &&
		isBarePromptLine(trimmed[trimmed.length - 1] ?? "")
	) {
		trimmed.pop();
		while (
			trimmed.length > 0 &&
			(trimmed[trimmed.length - 1] ?? "").trim() === ""
		) {
			trimmed.pop();
		}
	}

	// Scan backwards for the most recent command prompt line.
	for (let i = trimmed.length - 1; i >= 0; i--) {
		if (isCommandPromptLine(trimmed[i] ?? "")) {
			return trimmed.slice(i).join("\n");
		}
	}

	// No prompt recognized — fall back to last N lines.
	if (fallbackLines <= 0) return "";
	return trimmed.slice(-fallbackLines).join("\n");
}

// ─── Tab Title Sanitization & Compact Formatting ────────────────────────────

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional sanitization of terminal title control bytes
const TITLE_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;
const USER_HOST_TITLE_RE = /^[^@\s]+@[^:\s]+:\s*(.+)$/;
const MAX_TAB_TITLE_LENGTH = 120;

/** Sanitize a dynamic terminal title (strip control chars, trim, cap at 120). */
export function sanitizeTabTitle(raw: string): string {
	return raw
		.replace(TITLE_CONTROL_CHARS_RE, "")
		.trim()
		.slice(0, MAX_TAB_TITLE_LENGTH)
		.trim();
}

/**
 * Compact verbose shell titles (e.g. `user@host: /home/user/Projects/app`)
 * for narrow mobile tab labels while leaving short command titles intact.
 * The full title remains accessible via the `title` tooltip attribute.
 */
export function formatTerminalTabTitle(rawTitle: string): string {
	const trimmed = rawTitle.trim();
	if (!trimmed) return "Terminal";

	const hostMatch = USER_HOST_TITLE_RE.exec(trimmed);
	const candidate = hostMatch?.[1] ? hostMatch[1].trim() : trimmed;

	if (candidate === "~" || candidate === "/") return candidate;

	// If candidate is a path (or came from user@host: <path>), compact long paths
	// to their final directory/file segment for narrow tab strips.
	if (
		(candidate.startsWith("/") ||
			candidate.startsWith("~/") ||
			hostMatch !== null) &&
		candidate.includes("/")
	) {
		const withoutTrailing = candidate.replace(/\/+$/, "");
		if (!withoutTrailing) return "/";
		if (withoutTrailing.length <= 20) return withoutTrailing;
		const segments = withoutTrailing.split("/").filter(Boolean);
		const last = segments[segments.length - 1];
		if (last) return last;
	}

	return candidate;
}
