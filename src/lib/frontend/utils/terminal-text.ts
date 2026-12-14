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
