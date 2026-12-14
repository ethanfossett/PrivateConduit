// ─── Diff Algorithm ──────────────────────────────────────────────────────────
// Myers O((N+M)D) line diff with safety caps, unified patch/hunk parser,
// context collapsing, and unified/split rendering.
// Pure functions — no DOM or framework dependencies.

import { assertNever } from "../../utils.js";
import type { DiffOp, SplitRow } from "../types.js";
import { escapeHtml } from "./format.js";

// Re-export types for convenience
export type { DiffOp, SplitRow };

export const DEFAULT_MAX_DIFF_CHANGED_LINES = 2_500;
export const DEFAULT_MAX_DIFF_CHARS = 200_000;
export const DEFAULT_MAX_EDIT_DISTANCE = 2_500;
const TRUNCATED_PREVIEW_SIDE_LINES = 200;

export interface DiffComputeOptions {
	maxChangedLines?: number;
	maxChars?: number;
	maxEditDistance?: number;
}

export interface ComputedDiffResult {
	ops: DiffOp[];
	truncated: boolean;
	reason?: string;
	additions: number;
	deletions: number;
}

export interface DiffHunk {
	header: string;
	oldStart: number;
	oldCount: number;
	newStart: number;
	newCount: number;
	ops: DiffOp[];
	additions: number;
	deletions: number;
}

export interface ParsedUnifiedDiff {
	hunks: DiffHunk[];
	ops: DiffOp[];
	additions: number;
	deletions: number;
	isBinary: boolean;
	notice?: string;
}

export type CollapsedDiffSegment =
	| { type: "lines"; ops: DiffOp[] }
	| {
			type: "collapsed";
			id: string;
			count: number;
			ops: DiffOp[];
			startOldLine?: number;
			startNewLine?: number;
	  };

// ─── Internal Helpers ────────────────────────────────────────────────────────

/** Order removals before additions inside each contiguous non-equal block. */
function normalizeChangeBlocks(ops: DiffOp[]): DiffOp[] {
	const result: DiffOp[] = [];
	let removes: DiffOp[] = [];
	let adds: DiffOp[] = [];

	const flush = () => {
		if (removes.length > 0) {
			result.push(...removes);
			removes = [];
		}
		if (adds.length > 0) {
			result.push(...adds);
			adds = [];
		}
	};

	for (const op of ops) {
		if (op.type === "equal") {
			flush();
			result.push(op);
		} else if (op.type === "remove") {
			removes.push(op);
		} else {
			adds.push(op);
		}
	}
	flush();
	return result;
}

function buildTruncatedPreview(
	oldLines: string[],
	newLines: string[],
	prefixLen: number,
	suffixLen: number,
	reason: string,
): ComputedDiffResult {
	const oldMidLen = oldLines.length - prefixLen - suffixLen;
	const newMidLen = newLines.length - prefixLen - suffixLen;
	const ops: DiffOp[] = [];

	// Keep up to 3 leading context lines right before the changed region
	const leadStart = Math.max(0, prefixLen - 3);
	for (let i = leadStart; i < prefixLen; i++) {
		ops.push({
			type: "equal",
			// biome-ignore lint/style/noNonNullAssertion: safe — bounded by prefixLen
			line: oldLines[i]!,
			oldLineNo: i + 1,
			newLineNo: i + 1,
		});
	}

	const previewRem = Math.min(oldMidLen, TRUNCATED_PREVIEW_SIDE_LINES);
	for (let i = 0; i < previewRem; i++) {
		const idx = prefixLen + i;
		ops.push({
			type: "remove",
			// biome-ignore lint/style/noNonNullAssertion: safe — bounded by oldLines.length
			line: oldLines[idx]!,
			oldLineNo: idx + 1,
		});
	}

	const previewAdd = Math.min(newMidLen, TRUNCATED_PREVIEW_SIDE_LINES);
	for (let i = 0; i < previewAdd; i++) {
		const idx = prefixLen + i;
		ops.push({
			type: "add",
			// biome-ignore lint/style/noNonNullAssertion: safe — bounded by newLines.length
			line: newLines[idx]!,
			newLineNo: idx + 1,
		});
	}

	// Keep up to 3 trailing context lines right after the changed region
	const trailCount = Math.min(suffixLen, 3);
	const oldSuffixStart = oldLines.length - suffixLen;
	const newSuffixStart = newLines.length - suffixLen;
	for (let i = 0; i < trailCount; i++) {
		ops.push({
			type: "equal",
			// biome-ignore lint/style/noNonNullAssertion: safe — bounded by oldLines.length
			line: oldLines[oldSuffixStart + i]!,
			oldLineNo: oldSuffixStart + i + 1,
			newLineNo: newSuffixStart + i + 1,
		});
	}

	return {
		ops,
		truncated: true,
		reason,
		additions: newMidLen,
		deletions: oldMidLen,
	};
}

/**
 * Compute Myers O((N+M)D) line diff with safety caps and metadata.
 * Trims common prefix/suffix first so small edits in large files stay O(N).
 */
export function computeDiffWithMeta(
	oldLines: string[],
	newLines: string[],
	options?: DiffComputeOptions,
): ComputedDiffResult {
	const m = oldLines.length;
	const n = newLines.length;
	if (m === 0 && n === 0) {
		return { ops: [], truncated: false, additions: 0, deletions: 0 };
	}

	const maxChangedLines =
		options?.maxChangedLines ?? DEFAULT_MAX_DIFF_CHANGED_LINES;
	const maxChars = options?.maxChars ?? DEFAULT_MAX_DIFF_CHARS;
	const maxEditDistance = options?.maxEditDistance ?? DEFAULT_MAX_EDIT_DISTANCE;

	// Trim common prefix
	let prefixLen = 0;
	const minLen = Math.min(m, n);
	while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
		prefixLen++;
	}

	// Trim common suffix (without overlapping prefix)
	let suffixLen = 0;
	while (
		suffixLen < minLen - prefixLen &&
		oldLines[m - 1 - suffixLen] === newLines[n - 1 - suffixLen]
	) {
		suffixLen++;
	}

	const oldMidLen = m - prefixLen - suffixLen;
	const newMidLen = n - prefixLen - suffixLen;

	// Fast path: identical files
	if (oldMidLen === 0 && newMidLen === 0) {
		const ops: DiffOp[] = new Array(m);
		for (let i = 0; i < m; i++) {
			ops[i] = {
				type: "equal",
				// biome-ignore lint/style/noNonNullAssertion: safe — loop bounded by m
				line: oldLines[i]!,
				oldLineNo: i + 1,
				newLineNo: i + 1,
			};
		}
		return { ops, truncated: false, additions: 0, deletions: 0 };
	}

	// Safety cap 1: total character volume of the changed (post-trim) region.
	// Checked AFTER prefix/suffix trimming so a small edit in a large file does
	// not prematurely bail out as truncated.
	let totalChars = 0;
	for (let i = 0; i < oldMidLen; i++) {
		// biome-ignore lint/style/noNonNullAssertion: safe — loop bounded by oldMidLen
		totalChars += oldLines[prefixLen + i]!.length + 1;
		if (totalChars > maxChars) {
			return buildTruncatedPreview(
				oldLines,
				newLines,
				prefixLen,
				suffixLen,
				`Diff truncated: content exceeds ${maxChars.toLocaleString()} characters.`,
			);
		}
	}
	for (let j = 0; j < newMidLen; j++) {
		// biome-ignore lint/style/noNonNullAssertion: safe — loop bounded by newMidLen
		totalChars += newLines[prefixLen + j]!.length + 1;
		if (totalChars > maxChars) {
			return buildTruncatedPreview(
				oldLines,
				newLines,
				prefixLen,
				suffixLen,
				`Diff truncated: content exceeds ${maxChars.toLocaleString()} characters.`,
			);
		}
	}

	// Safety cap 2: changed region line count
	if (oldMidLen > maxChangedLines || newMidLen > maxChangedLines) {
		return buildTruncatedPreview(
			oldLines,
			newLines,
			prefixLen,
			suffixLen,
			`Diff truncated: changed region exceeds ${maxChangedLines.toLocaleString()} lines.`,
		);
	}

	// Fast path: pure insertion or pure deletion in the middle
	if (oldMidLen === 0 || newMidLen === 0) {
		const ops: DiffOp[] = [];
		for (let i = 0; i < prefixLen; i++) {
			ops.push({
				type: "equal",
				// biome-ignore lint/style/noNonNullAssertion: safe — loop bounded by prefixLen
				line: oldLines[i]!,
				oldLineNo: i + 1,
				newLineNo: i + 1,
			});
		}
		for (let i = 0; i < oldMidLen; i++) {
			ops.push({
				type: "remove",
				// biome-ignore lint/style/noNonNullAssertion: safe — loop bounded by m
				line: oldLines[prefixLen + i]!,
				oldLineNo: prefixLen + i + 1,
			});
		}
		for (let j = 0; j < newMidLen; j++) {
			ops.push({
				type: "add",
				// biome-ignore lint/style/noNonNullAssertion: safe — loop bounded by n
				line: newLines[prefixLen + j]!,
				newLineNo: prefixLen + j + 1,
			});
		}
		for (let i = 0; i < suffixLen; i++) {
			const oldIdx = m - suffixLen + i;
			const newIdx = n - suffixLen + i;
			ops.push({
				type: "equal",
				// biome-ignore lint/style/noNonNullAssertion: safe — loop bounded by m
				line: oldLines[oldIdx]!,
				oldLineNo: oldIdx + 1,
				newLineNo: newIdx + 1,
			});
		}
		return {
			ops,
			truncated: false,
			additions: newMidLen,
			deletions: oldMidLen,
		};
	}

	// Myers O((N+M)D) algorithm on the trimmed middle slices
	const maxD = Math.min(oldMidLen + newMidLen, maxEditDistance);
	const offset = maxD;
	const v = new Int32Array(2 * maxD + 1);
	const trace: Int32Array[] = [];

	let foundD = -1;
	for (let d = 0; d <= maxD; d++) {
		for (let k = -d; k <= d; k += 2) {
			let x: number;
			if (
				k === -d ||
				// biome-ignore lint/style/noNonNullAssertion: safe — offset+k±1 within [0, 2*maxD]
				(k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
			) {
				// biome-ignore lint/style/noNonNullAssertion: safe — bounded by 2*maxD
				x = v[offset + k + 1]!;
			} else {
				// biome-ignore lint/style/noNonNullAssertion: safe — bounded by 2*maxD
				x = v[offset + k - 1]! + 1;
			}
			let y = x - k;
			while (
				x < oldMidLen &&
				y < newMidLen &&
				oldLines[prefixLen + x] === newLines[prefixLen + y]
			) {
				x++;
				y++;
			}
			v[offset + k] = x;
			if (x >= oldMidLen && y >= newMidLen) {
				foundD = d;
				break;
			}
		}
		trace.push(v.slice(offset - d, offset + d + 1));
		if (foundD !== -1) break;
	}

	if (foundD === -1) {
		return buildTruncatedPreview(
			oldLines,
			newLines,
			prefixLen,
			suffixLen,
			`Diff truncated: edit distance exceeds ${maxEditDistance.toLocaleString()} lines.`,
		);
	}

	// Backtrack from (oldMidLen, newMidLen) to (0, 0) using push + reverse (no unshift)
	const revMidOps: DiffOp[] = [];
	let x = oldMidLen;
	let y = newMidLen;

	for (let d = foundD; d > 0; d--) {
		// biome-ignore lint/style/noNonNullAssertion: safe — d-1 within trace bounds
		const prev = trace[d - 1]!;
		const prevShift = d - 1;
		const k = x - y;

		let prevK: number;
		if (
			k === -d ||
			// biome-ignore lint/style/noNonNullAssertion: safe — bounded by prev.length
			(k !== d && prev[k - 1 + prevShift]! < prev[k + 1 + prevShift]!)
		) {
			prevK = k + 1;
		} else {
			prevK = k - 1;
		}

		// biome-ignore lint/style/noNonNullAssertion: safe — bounded by prev.length
		const prevX = prev[prevK + prevShift]!;
		const prevY = prevX - prevK;

		while (x > prevX && y > prevY) {
			revMidOps.push({
				type: "equal",
				// biome-ignore lint/style/noNonNullAssertion: safe — bounded by m
				line: oldLines[prefixLen + x - 1]!,
				oldLineNo: prefixLen + x,
				newLineNo: prefixLen + y,
			});
			x--;
			y--;
		}

		if (x === prevX) {
			revMidOps.push({
				type: "add",
				// biome-ignore lint/style/noNonNullAssertion: safe — bounded by n
				line: newLines[prefixLen + y - 1]!,
				newLineNo: prefixLen + y,
			});
			y--;
		} else {
			revMidOps.push({
				type: "remove",
				// biome-ignore lint/style/noNonNullAssertion: safe — bounded by m
				line: oldLines[prefixLen + x - 1]!,
				oldLineNo: prefixLen + x,
			});
			x--;
		}
	}

	while (x > 0 && y > 0) {
		revMidOps.push({
			type: "equal",
			// biome-ignore lint/style/noNonNullAssertion: safe — bounded by m
			line: oldLines[prefixLen + x - 1]!,
			oldLineNo: prefixLen + x,
			newLineNo: prefixLen + y,
		});
		x--;
		y--;
	}

	revMidOps.reverse();
	const normalizedMid = normalizeChangeBlocks(revMidOps);

	const ops: DiffOp[] = [];
	for (let i = 0; i < prefixLen; i++) {
		ops.push({
			type: "equal",
			// biome-ignore lint/style/noNonNullAssertion: safe — bounded by prefixLen
			line: oldLines[i]!,
			oldLineNo: i + 1,
			newLineNo: i + 1,
		});
	}
	ops.push(...normalizedMid);
	for (let i = 0; i < suffixLen; i++) {
		const oldIdx = m - suffixLen + i;
		const newIdx = n - suffixLen + i;
		ops.push({
			type: "equal",
			// biome-ignore lint/style/noNonNullAssertion: safe — bounded by m
			line: oldLines[oldIdx]!,
			oldLineNo: oldIdx + 1,
			newLineNo: newIdx + 1,
		});
	}

	let additions = 0;
	let deletions = 0;
	for (const op of normalizedMid) {
		if (op.type === "add") additions++;
		else if (op.type === "remove") deletions++;
	}

	return { ops, truncated: false, additions, deletions };
}

/** Compute Myers O((N+M)D) diff between two arrays of lines. */
export function computeDiff(oldLines: string[], newLines: string[]): DiffOp[] {
	return computeDiffWithMeta(oldLines, newLines).ops;
}

// ─── Unified Patch Parser ────────────────────────────────────────────────────

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/** Parse a unified diff string (git diff / OpenCode patch) into structured hunks and ops. */
export function parseUnifiedDiff(patch: string): ParsedUnifiedDiff {
	if (!patch || !patch.trim()) {
		return {
			hunks: [],
			ops: [],
			additions: 0,
			deletions: 0,
			isBinary: false,
		};
	}

	const lines = patch.replace(/\r\n/g, "\n").split("\n");
	const hunks: DiffHunk[] = [];
	const allOps: DiffOp[] = [];
	let currentHunk: DiffHunk | null = null;
	let oldLineNo = 0;
	let newLineNo = 0;
	let totalAdditions = 0;
	let totalDeletions = 0;
	let isBinary = false;
	let notice: string | undefined;

	for (const raw of lines) {
		if (raw.startsWith("Binary files ") || raw === "GIT binary patch") {
			isBinary = true;
			notice = raw;
			continue;
		}

		if (raw.startsWith("# ") && currentHunk === null) {
			notice = raw.slice(2).trim();
			continue;
		}

		const hunkMatch = HUNK_HEADER_RE.exec(raw);
		if (hunkMatch) {
			const oldStart = Number.parseInt(hunkMatch[1] ?? "0", 10);
			const oldCount =
				hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
			const newStart = Number.parseInt(hunkMatch[3] ?? "0", 10);
			const newCount =
				hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;

			currentHunk = {
				header: raw,
				oldStart,
				oldCount,
				newStart,
				newCount,
				ops: [],
				additions: 0,
				deletions: 0,
			};
			hunks.push(currentHunk);
			oldLineNo = oldStart;
			newLineNo = newStart;
			continue;
		}

		if (!currentHunk) {
			// Skip file headers (diff --git, index, ---, +++, new file mode, etc.)
			continue;
		}

		if (raw.startsWith("\\ ")) {
			// e.g. "\ No newline at end of file" or "\ Preview truncated at 64 KiB"
			if (raw.includes("Preview truncated")) {
				notice = raw.slice(2).trim();
			}
			continue;
		}

		if (raw.startsWith("+")) {
			const op: DiffOp = {
				type: "add",
				line: raw.slice(1),
				newLineNo: newLineNo++,
			};
			currentHunk.ops.push(op);
			allOps.push(op);
			currentHunk.additions++;
			totalAdditions++;
		} else if (raw.startsWith("-")) {
			const op: DiffOp = {
				type: "remove",
				line: raw.slice(1),
				oldLineNo: oldLineNo++,
			};
			currentHunk.ops.push(op);
			allOps.push(op);
			currentHunk.deletions++;
			totalDeletions++;
		} else if (raw.startsWith(" ")) {
			const op: DiffOp = {
				type: "equal",
				line: raw.slice(1),
				oldLineNo: oldLineNo++,
				newLineNo: newLineNo++,
			};
			currentHunk.ops.push(op);
			allOps.push(op);
		}
	}

	return {
		hunks,
		ops: allOps,
		additions: totalAdditions,
		deletions: totalDeletions,
		isBinary,
		...(notice !== undefined && { notice }),
	};
}

// ─── Context Collapsing ──────────────────────────────────────────────────────

/**
 * Collapse long runs of unchanged ("equal") diff lines, keeping `contextLines`
 * around every change so reviewers focus on actual modifications.
 */
export function collapseUnchangedContext(
	ops: DiffOp[],
	contextLines = 3,
): CollapsedDiffSegment[] {
	if (ops.length === 0) return [];
	const ctx = Math.max(0, Math.trunc(contextLines));

	const hasAnyChange = ops.some((op) => op.type !== "equal");
	if (!hasAnyChange) {
		if (ops.length <= ctx * 2 + 1) {
			return [{ type: "lines", ops }];
		}
		const visible = ops.slice(0, ctx);
		const hidden = ops.slice(ctx);
		const firstHidden = hidden[0];
		const segments: CollapsedDiffSegment[] = [];
		if (visible.length > 0) {
			segments.push({ type: "lines", ops: visible });
		}
		segments.push({
			type: "collapsed",
			id: `collapsed-${ctx}`,
			count: hidden.length,
			ops: hidden,
			...(firstHidden?.oldLineNo !== undefined && {
				startOldLine: firstHidden.oldLineNo,
			}),
			...(firstHidden?.newLineNo !== undefined && {
				startNewLine: firstHidden.newLineNo,
			}),
		});
		return segments;
	}

	const segments: CollapsedDiffSegment[] = [];
	const pushLines = (chunk: DiffOp[]) => {
		if (chunk.length === 0) return;
		const last = segments[segments.length - 1];
		if (last && last.type === "lines") {
			last.ops.push(...chunk);
		} else {
			segments.push({ type: "lines", ops: [...chunk] });
		}
	};

	let i = 0;
	while (i < ops.length) {
		// biome-ignore lint/style/noNonNullAssertion: safe — loop bounded by ops.length
		if (ops[i]!.type !== "equal") {
			const start = i;
			// biome-ignore lint/style/noNonNullAssertion: safe — loop bounded by ops.length
			while (i < ops.length && ops[i]!.type !== "equal") i++;
			pushLines(ops.slice(start, i));
			continue;
		}

		// Contiguous run of equal lines [runStart, runEnd)
		const runStart = i;
		// biome-ignore lint/style/noNonNullAssertion: safe — loop bounded by ops.length
		while (i < ops.length && ops[i]!.type === "equal") i++;
		const runEnd = i;
		const runLen = runEnd - runStart;

		const atStart = runStart === 0;
		const atEnd = runEnd === ops.length;

		if (atStart) {
			if (runLen > ctx + 1) {
				const hideEnd = runEnd - ctx;
				const hidden = ops.slice(runStart, hideEnd);
				const firstHidden = hidden[0];
				segments.push({
					type: "collapsed",
					id: `collapsed-${runStart}`,
					count: hidden.length,
					ops: hidden,
					...(firstHidden?.oldLineNo !== undefined && {
						startOldLine: firstHidden.oldLineNo,
					}),
					...(firstHidden?.newLineNo !== undefined && {
						startNewLine: firstHidden.newLineNo,
					}),
				});
				pushLines(ops.slice(hideEnd, runEnd));
			} else {
				pushLines(ops.slice(runStart, runEnd));
			}
		} else if (atEnd) {
			if (runLen > ctx + 1) {
				const hideStart = runStart + ctx;
				pushLines(ops.slice(runStart, hideStart));
				const hidden = ops.slice(hideStart, runEnd);
				const firstHidden = hidden[0];
				segments.push({
					type: "collapsed",
					id: `collapsed-${hideStart}`,
					count: hidden.length,
					ops: hidden,
					...(firstHidden?.oldLineNo !== undefined && {
						startOldLine: firstHidden.oldLineNo,
					}),
					...(firstHidden?.newLineNo !== undefined && {
						startNewLine: firstHidden.newLineNo,
					}),
				});
			} else {
				pushLines(ops.slice(runStart, runEnd));
			}
		} else {
			// Between two changed hunks
			if (runLen > ctx * 2 + 1) {
				const hideStart = runStart + ctx;
				const hideEnd = runEnd - ctx;
				pushLines(ops.slice(runStart, hideStart));
				const hidden = ops.slice(hideStart, hideEnd);
				const firstHidden = hidden[0];
				segments.push({
					type: "collapsed",
					id: `collapsed-${hideStart}`,
					count: hidden.length,
					ops: hidden,
					...(firstHidden?.oldLineNo !== undefined && {
						startOldLine: firstHidden.oldLineNo,
					}),
					...(firstHidden?.newLineNo !== undefined && {
						startNewLine: firstHidden.newLineNo,
					}),
				});
				pushLines(ops.slice(hideEnd, runEnd));
			} else {
				pushLines(ops.slice(runStart, runEnd));
			}
		}
	}

	return segments;
}

/** Format a list of DiffOps as plain unified diff text (useful for copy-to-clipboard). */
export function formatDiffOpsAsText(ops: DiffOp[], filename?: string): string {
	const lines: string[] = [];
	if (filename) {
		lines.push(`--- a/${filename}`);
		lines.push(`+++ b/${filename}`);
	}
	for (const op of ops) {
		if (op.type === "add") lines.push(`+${op.line}`);
		else if (op.type === "remove") lines.push(`-${op.line}`);
		else lines.push(` ${op.line}`);
	}
	return lines.join("\n");
}

// ─── HTML Renderers & Split Rows (Backward-Compatible Exports) ───────────────

/** Render unified diff as HTML string. */
export function renderUnifiedDiff(oldText: string, newText: string): string {
	const oldLines = oldText.split("\n");
	const newLines = newText.split("\n");
	const ops = computeDiff(oldLines, newLines);

	const lines: string[] = [];

	for (const op of ops) {
		const escapedLine = escapeHtml(op.line || "");
		const oldNo = op.oldLineNo ?? "";
		const newNo = op.newLineNo ?? "";

		const gutterOld =
			"diff-gutter diff-gutter-old min-w-[40px] px-2 text-right text-text-dimmer select-none shrink-0 text-[11px]";
		const gutterNew =
			"diff-gutter diff-gutter-new min-w-[40px] px-2 text-right text-text-dimmer select-none shrink-0 text-[11px]";
		const gutterOldBorder = `${gutterOld} border-r border-border-subtle`;

		switch (op.type) {
			case "equal":
				lines.push(
					`<div class="diff-line diff-equal flex min-h-[20px] whitespace-pre"><span class="${gutterOldBorder}">${oldNo}</span><span class="${gutterNew}">${newNo}</span><span class="diff-marker min-w-[20px] text-center shrink-0 font-semibold select-none">&nbsp;</span><span class="diff-text flex-1 pr-3 text-text-secondary">${escapedLine}</span></div>`,
				);
				break;
			case "add":
				lines.push(
					`<div class="diff-line diff-add flex min-h-[20px] whitespace-pre bg-[rgba(26,127,35,0.08)]"><span class="${gutterOldBorder}"></span><span class="${gutterNew}">${newNo}</span><span class="diff-marker min-w-[20px] text-center shrink-0 font-semibold select-none text-success">+</span><span class="diff-text flex-1 pr-3 text-success">${escapedLine}</span></div>`,
				);
				break;
			case "remove":
				lines.push(
					`<div class="diff-line diff-remove flex min-h-[20px] whitespace-pre bg-[rgba(192,57,43,0.08)]"><span class="${gutterOldBorder}">${oldNo}</span><span class="${gutterNew}"></span><span class="diff-marker min-w-[20px] text-center shrink-0 font-semibold select-none text-error">-</span><span class="diff-text flex-1 pr-3 text-error">${escapedLine}</span></div>`,
				);
				break;
			default:
				assertNever(op.type);
		}
	}

	return `<div class="diff-viewer font-mono text-xs leading-normal overflow-x-auto bg-code-bg border border-border-subtle rounded-lg">${lines.join("")}</div>`;
}

/** Build aligned rows for a split diff, pairing adjacent remove+add ops. */
export function buildSplitRows(ops: DiffOp[]): SplitRow[] {
	const rows: SplitRow[] = [];
	let i = 0;
	while (i < ops.length) {
		// biome-ignore lint/style/noNonNullAssertion: safe — loop bounded by array length
		const op = ops[i]!;
		if (op.type === "equal") {
			rows.push({
				type: "equal",
				oldLineNo: op.oldLineNo ?? null,
				oldLine: op.line,
				newLineNo: op.newLineNo ?? null,
				newLine: op.line,
			});
			i++;
		} else if (
			op.type === "remove" &&
			i + 1 < ops.length &&
			// biome-ignore lint/style/noNonNullAssertion: safe — guarded by length check
			ops[i + 1]!.type === "add"
		) {
			// biome-ignore lint/style/noNonNullAssertion: safe — guarded by length check
			const next = ops[i + 1]!;
			rows.push({
				type: "change",
				oldLineNo: op.oldLineNo ?? null,
				oldLine: op.line,
				newLineNo: next.newLineNo ?? null,
				newLine: next.line,
			});
			i += 2;
		} else if (op.type === "remove") {
			rows.push({
				type: "remove",
				oldLineNo: op.oldLineNo ?? null,
				oldLine: op.line,
				newLineNo: null,
				newLine: null,
			});
			i++;
		} else {
			rows.push({
				type: "add",
				oldLineNo: null,
				oldLine: null,
				newLineNo: op.newLineNo ?? null,
				newLine: op.line,
			});
			i++;
		}
	}
	return rows;
}

/** Render split (side-by-side) diff as HTML string. */
export function renderSplitDiff(oldText: string, newText: string): string {
	const oldLines = oldText.split("\n");
	const newLines = newText.split("\n");
	const ops = computeDiff(oldLines, newLines);
	const rows = buildSplitRows(ops);

	const htmlRows: string[] = [];
	for (const row of rows) {
		const oldNo = row.oldLineNo ?? "";
		const newNo = row.newLineNo ?? "";
		const oldMarker =
			row.type === "remove" || row.type === "change" ? "-" : "&nbsp;";
		const newMarker =
			row.type === "add" || row.type === "change" ? "+" : "&nbsp;";
		const oldCode = row.oldLine !== null ? escapeHtml(row.oldLine) : "&nbsp;";
		const newCode = row.newLine !== null ? escapeHtml(row.newLine) : "&nbsp;";

		const rowClass =
			row.type === "change"
				? "diff-row diff-change"
				: `diff-row diff-${row.type}`;

		htmlRows.push(
			`<tr class="${rowClass}">` +
				`<td class="diff-ln diff-ln-old">${oldNo}</td>` +
				`<td class="diff-marker diff-marker-old">${oldMarker}</td>` +
				`<td class="diff-code diff-code-old">${oldCode}</td>` +
				`<td class="diff-ln diff-ln-new">${newNo}</td>` +
				`<td class="diff-marker diff-marker-new">${newMarker}</td>` +
				`<td class="diff-code diff-code-new">${newCode}</td>` +
				"</tr>",
		);
	}

	return (
		'<div class="diff-split-view">' +
		'<table class="diff-table">' +
		htmlRows.join("") +
		"</table>" +
		"</div>"
	);
}

/** Compute diff stats (additions and deletions). */
export function diffStats(
	oldText: string,
	newText: string,
): { additions: number; deletions: number } {
	const result = computeDiffWithMeta(oldText.split("\n"), newText.split("\n"));
	return { additions: result.additions, deletions: result.deletions };
}
