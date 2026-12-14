// ─── Svelte Diff Utilities — Unit Tests ──────────────────────────────────────
// Tests computeDiff, renderUnifiedDiff, renderSplitDiff, buildSplitRows, diffStats.

import { describe, expect, test } from "vitest";
import type { DiffOp } from "../../../src/lib/frontend/utils/diff.js";
import {
	buildSplitRows,
	collapseUnchangedContext,
	computeDiff,
	computeDiffWithMeta,
	diffStats,
	formatDiffOpsAsText,
	parseUnifiedDiff,
	renderSplitDiff,
	renderUnifiedDiff,
} from "../../../src/lib/frontend/utils/diff.js";

// ─── computeDiff ─────────────────────────────────────────────────────────────

describe("computeDiff", () => {
	test("returns empty array for two empty arrays", () => {
		expect(computeDiff([], [])).toEqual([]);
	});

	test("all equal for identical lines", () => {
		const lines = ["alpha", "beta", "gamma"];
		const result = computeDiff(lines, lines);
		expect(result).toHaveLength(3);
		for (const op of result) {
			expect(op.type).toBe("equal");
		}
		expect(result[0]).toEqual({
			type: "equal",
			line: "alpha",
			oldLineNo: 1,
			newLineNo: 1,
		});
	});

	test("all additions when old is empty", () => {
		const result = computeDiff([], ["a", "b"]);
		expect(result).toHaveLength(2);
		expect(result[0]).toEqual({ type: "add", line: "a", newLineNo: 1 });
		expect(result[1]).toEqual({ type: "add", line: "b", newLineNo: 2 });
	});

	test("all removals when new is empty", () => {
		const result = computeDiff(["a", "b"], []);
		expect(result).toHaveLength(2);
		expect(result[0]).toEqual({ type: "remove", line: "a", oldLineNo: 1 });
		expect(result[1]).toEqual({ type: "remove", line: "b", oldLineNo: 2 });
	});

	test("detects single line change", () => {
		const result = computeDiff(["hello"], ["world"]);
		expect(result).toEqual([
			{ type: "remove", line: "hello", oldLineNo: 1 },
			{ type: "add", line: "world", newLineNo: 1 },
		]);
	});

	test("detects insertion in the middle", () => {
		const result = computeDiff(["a", "c"], ["a", "b", "c"]);
		const types = result.map((op) => op.type);
		expect(types).toContain("equal");
		expect(types).toContain("add");
		// "a" and "c" should be equal
		const equalOps = result.filter((op) => op.type === "equal");
		expect(equalOps).toHaveLength(2);
		// biome-ignore lint/style/noNonNullAssertion: safe — index within bounds
		expect(equalOps[0]!.line).toBe("a");
		// biome-ignore lint/style/noNonNullAssertion: safe — index within bounds
		expect(equalOps[1]!.line).toBe("c");
		// "b" is added
		const addOps = result.filter((op) => op.type === "add");
		expect(addOps).toHaveLength(1);
		// biome-ignore lint/style/noNonNullAssertion: safe — index within bounds
		expect(addOps[0]!.line).toBe("b");
	});

	test("detects deletion in the middle", () => {
		const result = computeDiff(["a", "b", "c"], ["a", "c"]);
		const removeOps = result.filter((op) => op.type === "remove");
		expect(removeOps).toHaveLength(1);
		// biome-ignore lint/style/noNonNullAssertion: safe — index within bounds
		expect(removeOps[0]!.line).toBe("b");
	});

	test("handles multi-line diff with mixed operations", () => {
		const oldLines = ["line1", "line2", "line3", "line4"];
		const newLines = ["line1", "modified", "line3", "line4", "line5"];
		const result = computeDiff(oldLines, newLines);

		const adds = result.filter((op) => op.type === "add");
		const removes = result.filter((op) => op.type === "remove");
		const equals = result.filter((op) => op.type === "equal");
		expect(equals.length).toBeGreaterThanOrEqual(3); // line1, line3, line4
		expect(adds.length).toBeGreaterThanOrEqual(1);
		expect(removes.length).toBeGreaterThanOrEqual(1);
	});

	test("assigns correct line numbers", () => {
		const result = computeDiff(["a", "b"], ["a", "c"]);
		// "a" is equal -> oldLineNo=1, newLineNo=1
		const equalOp = result.find((op) => op.type === "equal");
		expect(equalOp?.oldLineNo).toBe(1);
		expect(equalOp?.newLineNo).toBe(1);
	});

	test("handles single empty line in both", () => {
		const result = computeDiff([""], [""]);
		expect(result).toEqual([
			{ type: "equal", line: "", oldLineNo: 1, newLineNo: 1 },
		]);
	});
});

// ─── renderUnifiedDiff ───────────────────────────────────────────────────────

describe("renderUnifiedDiff", () => {
	test("returns HTML string wrapping a diff viewer", () => {
		const html = renderUnifiedDiff("a", "a");
		expect(html).toContain("diff-viewer");
		expect(html).toContain("diff-line");
	});

	test("marks equal lines with diff-equal class", () => {
		const html = renderUnifiedDiff("hello", "hello");
		expect(html).toContain("diff-equal");
	});

	test("marks added lines with diff-add class and + marker", () => {
		const html = renderUnifiedDiff("", "new line");
		expect(html).toContain("diff-add");
		expect(html).toContain("+");
	});

	test("marks removed lines with diff-remove class and - marker", () => {
		const html = renderUnifiedDiff("old line", "");
		expect(html).toContain("diff-remove");
		expect(html).toContain("-");
	});

	test("escapes HTML in diff content", () => {
		const html = renderUnifiedDiff("<script>", "<div>");
		expect(html).toContain("&lt;script&gt;");
		expect(html).toContain("&lt;div&gt;");
		// Should not contain raw HTML tags from content
		expect(html).not.toContain("<script>");
	});

	test("handles multi-line diffs", () => {
		const old = "line1\nline2\nline3";
		const new_ = "line1\nmodified\nline3";
		const html = renderUnifiedDiff(old, new_);
		expect(html).toContain("diff-equal");
		expect(html).toContain("diff-add");
		expect(html).toContain("diff-remove");
	});

	test("includes line numbers in gutter", () => {
		const html = renderUnifiedDiff("a\nb", "a\nb");
		expect(html).toContain(">1<");
		expect(html).toContain(">2<");
	});

	test("returns empty diff viewer for two empty strings", () => {
		const html = renderUnifiedDiff("", "");
		expect(html).toContain("diff-viewer");
		expect(html).toContain("diff-equal");
	});
});

// ─── buildSplitRows ──────────────────────────────────────────────────────────

describe("buildSplitRows", () => {
	test("returns empty array for empty ops", () => {
		expect(buildSplitRows([])).toEqual([]);
	});

	test("builds equal rows for equal ops", () => {
		const ops: DiffOp[] = [
			{ type: "equal", line: "hello", oldLineNo: 1, newLineNo: 1 },
		];
		const rows = buildSplitRows(ops);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toEqual({
			type: "equal",
			oldLineNo: 1,
			oldLine: "hello",
			newLineNo: 1,
			newLine: "hello",
		});
	});

	test("pairs adjacent remove+add into a change row", () => {
		const ops: DiffOp[] = [
			{ type: "remove", line: "old", oldLineNo: 1 },
			{ type: "add", line: "new", newLineNo: 1 },
		];
		const rows = buildSplitRows(ops);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toEqual({
			type: "change",
			oldLineNo: 1,
			oldLine: "old",
			newLineNo: 1,
			newLine: "new",
		});
	});

	test("standalone remove becomes remove row", () => {
		const ops: DiffOp[] = [{ type: "remove", line: "deleted", oldLineNo: 3 }];
		const rows = buildSplitRows(ops);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toEqual({
			type: "remove",
			oldLineNo: 3,
			oldLine: "deleted",
			newLineNo: null,
			newLine: null,
		});
	});

	test("standalone add becomes add row", () => {
		const ops: DiffOp[] = [{ type: "add", line: "added", newLineNo: 5 }];
		const rows = buildSplitRows(ops);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toEqual({
			type: "add",
			oldLineNo: null,
			oldLine: null,
			newLineNo: 5,
			newLine: "added",
		});
	});

	test("remove followed by equal is not paired as change", () => {
		const ops: DiffOp[] = [
			{ type: "remove", line: "old", oldLineNo: 1 },
			{ type: "equal", line: "same", oldLineNo: 2, newLineNo: 1 },
		];
		const rows = buildSplitRows(ops);
		expect(rows).toHaveLength(2);
		// biome-ignore lint/style/noNonNullAssertion: safe — index within bounds
		expect(rows[0]!.type).toBe("remove");
		// biome-ignore lint/style/noNonNullAssertion: safe — index within bounds
		expect(rows[1]!.type).toBe("equal");
	});

	test("handles complex sequence: equal, remove+add, equal", () => {
		const ops: DiffOp[] = [
			{ type: "equal", line: "a", oldLineNo: 1, newLineNo: 1 },
			{ type: "remove", line: "b", oldLineNo: 2 },
			{ type: "add", line: "B", newLineNo: 2 },
			{ type: "equal", line: "c", oldLineNo: 3, newLineNo: 3 },
		];
		const rows = buildSplitRows(ops);
		expect(rows).toHaveLength(3);
		// biome-ignore lint/style/noNonNullAssertion: safe — index within bounds
		expect(rows[0]!.type).toBe("equal");
		// biome-ignore lint/style/noNonNullAssertion: safe — index within bounds
		expect(rows[1]!.type).toBe("change");
		// biome-ignore lint/style/noNonNullAssertion: safe — index within bounds
		expect(rows[1]!.oldLine).toBe("b");
		// biome-ignore lint/style/noNonNullAssertion: safe — index within bounds
		expect(rows[1]!.newLine).toBe("B");
		// biome-ignore lint/style/noNonNullAssertion: safe — index within bounds
		expect(rows[2]!.type).toBe("equal");
	});

	test("handles multiple consecutive removes", () => {
		const ops: DiffOp[] = [
			{ type: "remove", line: "a", oldLineNo: 1 },
			{ type: "remove", line: "b", oldLineNo: 2 },
		];
		const rows = buildSplitRows(ops);
		expect(rows).toHaveLength(2);
		// biome-ignore lint/style/noNonNullAssertion: safe — index within bounds
		expect(rows[0]!.type).toBe("remove");
		// biome-ignore lint/style/noNonNullAssertion: safe — index within bounds
		expect(rows[1]!.type).toBe("remove");
	});

	test("handles remove then remove then add (only first remove+? check applies per iteration)", () => {
		const ops: DiffOp[] = [
			{ type: "remove", line: "a", oldLineNo: 1 },
			{ type: "remove", line: "b", oldLineNo: 2 },
			{ type: "add", line: "c", newLineNo: 1 },
		];
		const rows = buildSplitRows(ops);
		// First remove is followed by another remove, not add, so it's standalone remove.
		// Second remove is followed by add, so it pairs as change.
		expect(rows).toHaveLength(2);
		// biome-ignore lint/style/noNonNullAssertion: safe — index within bounds
		expect(rows[0]!.type).toBe("remove");
		// biome-ignore lint/style/noNonNullAssertion: safe — index within bounds
		expect(rows[0]!.oldLine).toBe("a");
		// biome-ignore lint/style/noNonNullAssertion: safe — index within bounds
		expect(rows[1]!.type).toBe("change");
		// biome-ignore lint/style/noNonNullAssertion: safe — index within bounds
		expect(rows[1]!.oldLine).toBe("b");
		// biome-ignore lint/style/noNonNullAssertion: safe — index within bounds
		expect(rows[1]!.newLine).toBe("c");
	});
});

// ─── renderSplitDiff ─────────────────────────────────────────────────────────

describe("renderSplitDiff", () => {
	test("returns HTML with split-view wrapper and table", () => {
		const html = renderSplitDiff("a", "a");
		expect(html).toContain("diff-split-view");
		expect(html).toContain("<table");
		expect(html).toContain("</table>");
	});

	test("renders equal rows", () => {
		const html = renderSplitDiff("hello", "hello");
		expect(html).toContain("diff-equal");
	});

	test("renders add rows for pure insertions", () => {
		// Use multi-line to get a genuine add (not paired with a remove)
		const html = renderSplitDiff("a\nc", "a\nb\nc");
		expect(html).toContain("diff-add");
		expect(html).toContain("+");
	});

	test("renders remove rows for pure deletions", () => {
		// Use multi-line to get a genuine remove (not paired with an add)
		const html = renderSplitDiff("a\nb\nc", "a\nc");
		expect(html).toContain("diff-remove");
		expect(html).toContain("-");
	});

	test("renders change rows when old and new differ on a single line", () => {
		// Single-line old vs single-line new produces remove+add -> change
		const html = renderSplitDiff("old", "new");
		expect(html).toContain("diff-change");
	});

	test("escapes HTML in content", () => {
		const html = renderSplitDiff("<b>bold</b>", "<i>italic</i>");
		expect(html).toContain("&lt;b&gt;");
		expect(html).toContain("&lt;i&gt;");
	});

	test("includes line numbers", () => {
		const html = renderSplitDiff("a\nb", "a\nb");
		expect(html).toContain(">1<");
		expect(html).toContain(">2<");
	});

	test("renders old and new columns in table cells", () => {
		const html = renderSplitDiff("left", "right");
		expect(html).toContain("diff-code-old");
		expect(html).toContain("diff-code-new");
		expect(html).toContain("diff-ln-old");
		expect(html).toContain("diff-ln-new");
	});
});

// ─── diffStats ───────────────────────────────────────────────────────────────

describe("diffStats", () => {
	test("returns zero for identical texts", () => {
		expect(diffStats("abc", "abc")).toEqual({ additions: 0, deletions: 0 });
	});

	test("counts additions from empty text", () => {
		// "" splits to [""], so diffing [""] vs ["a","b","c"] yields:
		// 1 removal (the empty line) + 3 additions
		const result = diffStats("", "a\nb\nc");
		expect(result.additions).toBe(3);
		expect(result.deletions).toBe(1);
	});

	test("counts deletions to empty text", () => {
		// ["a","b","c"] vs [""] yields 3 removals + 1 addition (the empty line)
		const result = diffStats("a\nb\nc", "");
		expect(result.deletions).toBe(3);
		expect(result.additions).toBe(1);
	});

	test("counts pure additions (no empty-line artifact)", () => {
		// Using [] vs ["a","b","c"] via computeDiff directly avoids the empty line issue
		// But diffStats splits on \n, so use multi-line that share no common lines
		const result = diffStats("x", "x\na\nb");
		// "x" is equal, "a" and "b" are added
		expect(result.additions).toBe(2);
		expect(result.deletions).toBe(0);
	});

	test("counts pure deletions", () => {
		const result = diffStats("x\na\nb", "x");
		expect(result.additions).toBe(0);
		expect(result.deletions).toBe(2);
	});

	test("counts mixed additions and deletions", () => {
		const result = diffStats("a\nb\nc", "a\nB\nc");
		expect(result.additions).toBe(1);
		expect(result.deletions).toBe(1);
	});

	test("handles empty strings (both empty)", () => {
		expect(diffStats("", "")).toEqual({ additions: 0, deletions: 0 });
	});

	test("handles multi-line insertion", () => {
		const old = "line1\nline3";
		const new_ = "line1\nline2\nline3";
		const result = diffStats(old, new_);
		expect(result.additions).toBe(1);
		expect(result.deletions).toBe(0);
	});

	test("handles complete replacement", () => {
		const result = diffStats("a\nb\nc", "x\ny\nz");
		expect(result.additions).toBe(3);
		expect(result.deletions).toBe(3);
	});
});

// ─── Myers Performance & Large-File Caps ─────────────────────────────────────

describe("Myers diff & large-file safety caps", () => {
	test("handles localized edits in a 5,000-line file rapidly without truncation", () => {
		const oldLines = Array.from({ length: 5_000 }, (_, i) => `line-${i + 1}`);
		const newLines = [...oldLines];
		newLines[2_500] = "line-2501-modified";
		newLines.splice(2_502, 0, "inserted-line");

		const start = performance.now();
		const res = computeDiffWithMeta(oldLines, newLines);
		const elapsedMs = performance.now() - start;

		expect(res.truncated).toBe(false);
		expect(res.additions).toBe(2);
		expect(res.deletions).toBe(1);
		expect(elapsedMs).toBeLessThan(250);
	});

	test("orders removals before additions inside contiguous changed blocks", () => {
		const ops = computeDiff(["a", "b", "c"], ["a", "x", "y", "c"]);
		const nonEqual = ops.filter((o) => o.type !== "equal");
		expect(nonEqual.map((o) => o.type)).toEqual(["remove", "add", "add"]);
	});

	test("truncates cleanly when changed region exceeds maxChangedLines cap", () => {
		const oldLines = Array.from({ length: 300 }, (_, i) => `old-${i}`);
		const newLines = Array.from({ length: 300 }, (_, i) => `new-${i}`);

		const res = computeDiffWithMeta(oldLines, newLines, {
			maxChangedLines: 100,
		});
		expect(res.truncated).toBe(true);
		expect(res.reason).toContain("exceeds 100 lines");
		expect(res.additions).toBe(300);
		expect(res.deletions).toBe(300);
		expect(res.ops.length).toBeGreaterThan(0);
	});

	test("truncates cleanly when total character volume exceeds maxChars cap", () => {
		const bigA = ["a".repeat(2_000), "b".repeat(2_000)];
		const bigB = ["x".repeat(2_000), "y".repeat(2_000)];

		const res = computeDiffWithMeta(bigA, bigB, { maxChars: 1_000 });
		expect(res.truncated).toBe(true);
		expect(res.reason).toContain("characters");
	});

	test("truncates cleanly when edit distance exceeds maxEditDistance", () => {
		const oldLines = Array.from({ length: 40 }, (_, i) => `old-${i}`);
		const newLines = Array.from({ length: 40 }, (_, i) => `new-${i}`);

		const res = computeDiffWithMeta(oldLines, newLines, {
			maxEditDistance: 10,
		});
		expect(res.truncated).toBe(true);
		expect(res.reason).toContain("edit distance");
	});
});

// ─── parseUnifiedDiff ────────────────────────────────────────────────────────

describe("parseUnifiedDiff", () => {
	test("parses multi-hunk unified patch with line numbers and stats", () => {
		const patch = [
			"diff --git a/src/app.ts b/src/app.ts",
			"index 1111111..2222222 100644",
			"--- a/src/app.ts",
			"+++ b/src/app.ts",
			"@@ -1,3 +1,4 @@",
			" const a = 1;",
			"-const b = 2;",
			"+const b = 20;",
			"+const c = 3;",
			" export { a, b };",
			"@@ -10 +11,2 @@ function run()",
			" return true;",
			"+// trailing",
			"\\ No newline at end of file",
		].join("\n");

		const parsed = parseUnifiedDiff(patch);
		expect(parsed.isBinary).toBe(false);
		expect(parsed.hunks).toHaveLength(2);
		expect(parsed.additions).toBe(3);
		expect(parsed.deletions).toBe(1);

		const firstHunk = parsed.hunks[0];
		expect(firstHunk?.oldStart).toBe(1);
		expect(firstHunk?.oldCount).toBe(3);
		expect(firstHunk?.newStart).toBe(1);
		expect(firstHunk?.newCount).toBe(4);
		expect(firstHunk?.ops[0]).toEqual({
			type: "equal",
			line: "const a = 1;",
			oldLineNo: 1,
			newLineNo: 1,
		});
		expect(firstHunk?.ops[1]).toEqual({
			type: "remove",
			line: "const b = 2;",
			oldLineNo: 2,
		});
		expect(firstHunk?.ops[2]).toEqual({
			type: "add",
			line: "const b = 20;",
			newLineNo: 2,
		});

		const secondHunk = parsed.hunks[1];
		expect(secondHunk?.oldStart).toBe(10);
		expect(secondHunk?.oldCount).toBe(1);
		expect(secondHunk?.newStart).toBe(11);
		expect(secondHunk?.newCount).toBe(2);
	});

	test("detects binary file diff markers", () => {
		const patch = [
			"diff --git a/logo.png b/logo.png",
			"Binary files a/logo.png and b/logo.png differ",
		].join("\n");
		const parsed = parseUnifiedDiff(patch);
		expect(parsed.isBinary).toBe(true);
		expect(parsed.hunks).toHaveLength(0);
		expect(parsed.notice).toContain("Binary files");
	});

	test("preserves sensitive file suppression notice", () => {
		const patch = [
			"diff --git a/.env b/.env",
			"new file mode 100644",
			"--- /dev/null",
			"+++ b/.env",
			"# Sensitive file preview suppressed",
		].join("\n");
		const parsed = parseUnifiedDiff(patch);
		expect(parsed.hunks).toHaveLength(0);
		expect(parsed.notice).toBe("Sensitive file preview suppressed");
	});

	test("formats diff ops back to unified text", () => {
		const ops = computeDiff(["a", "b"], ["a", "c"]);
		const text = formatDiffOpsAsText(ops, "demo.ts");
		expect(text).toContain("--- a/demo.ts");
		expect(text).toContain("+++ b/demo.ts");
		expect(text).toContain(" a");
		expect(text).toContain("-b");
		expect(text).toContain("+c");
	});
});

// ─── collapseUnchangedContext ────────────────────────────────────────────────

describe("collapseUnchangedContext", () => {
	test("collapses long unchanged runs at start, middle, and end while keeping context", () => {
		const oldLines = Array.from({ length: 30 }, (_, i) => `L${i + 1}`);
		const newLines = [...oldLines];
		newLines[8] = "L9-changed";
		newLines[22] = "L23-changed";

		const ops = computeDiff(oldLines, newLines);
		const segments = collapseUnchangedContext(ops, 2);

		const collapsed = segments.filter((s) => s.type === "collapsed");
		expect(collapsed).toHaveLength(3);
		// Leading lines 1..6 collapsed (lines 7..8 kept as 2 context lines before L9)
		expect(collapsed[0]?.count).toBe(6);
		// Middle between L9 (idx 8) and L23 (idx 22): 13 equal lines -> keep 2+2, collapse 9
		expect(collapsed[1]?.count).toBe(9);
		// Trailing after L23: 7 equal lines -> keep 2, collapse 5
		expect(collapsed[2]?.count).toBe(5);

		// Re-expanding all segments reproduces the exact original ops list
		const flattened = segments.flatMap((s) => s.ops);
		expect(flattened).toEqual(ops);
	});

	test("does not collapse short unchanged runs within context window", () => {
		const ops = computeDiff(["a", "b", "c", "d"], ["a", "B", "c", "d"]);
		const segments = collapseUnchangedContext(ops, 3);
		expect(segments).toHaveLength(1);
		expect(segments[0]?.type).toBe("lines");
	});
});

// ─── Post-trim maxChars safety cap (H21) ─────────────────────────────────────

describe("computeDiffWithMeta post-trim maxChars", () => {
	test("does NOT truncate a small edit inside a file larger than maxChars", () => {
		const line = "x".repeat(200);
		// 150 lines * 201 chars = ~30,150 chars per side (>60,000 combined),
		// far above a small maxChars=2000, yet only 1 line changed.
		const oldLines = Array.from({ length: 150 }, (_, i) => `${i}:${line}`);
		const newLines = [...oldLines];
		newLines[75] = "75:edited-line";

		const result = computeDiffWithMeta(oldLines, newLines, { maxChars: 2_000 });
		expect(result.truncated).toBe(false);
		expect(result.additions).toBe(1);
		expect(result.deletions).toBe(1);
	});

	test("still truncates when the changed middle region itself exceeds maxChars", () => {
		const oldLines = ["same-head", "a".repeat(600), "same-tail"];
		const newLines = ["same-head", "b".repeat(600), "same-tail"];

		const result = computeDiffWithMeta(oldLines, newLines, { maxChars: 500 });
		expect(result.truncated).toBe(true);
		expect(result.reason).toContain("500");
	});
});
