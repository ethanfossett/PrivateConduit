// ─── Fuzzy File Search, In-File Match Locator, Quote Formatter & Git Status ──
// Pure, framework-agnostic utilities used by FuzzyFileFinder, FileViewer,
// SidebarFilePanel, and FileTreeNode.

import { isSensitiveAutocompletePath } from "../stores/file-tree.svelte.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export interface FuzzyFileMatch {
	path: string;
	basename: string;
	directory: string;
	isDirectory: boolean;
	sensitive: boolean;
	score: number;
	/** Sorted, deduplicated character indices in `path` matched by the query. */
	matchIndices: number[];
}

export interface FuzzyMatchOptions {
	/** Include sensitive credential/secret paths (e.g. `.env`, keys). Default: false. */
	includeSensitive?: boolean;
	/** Include directory entries ending with `/`. Default: false. */
	includeDirectories?: boolean;
	/** Maximum number of results to return. Default: 50. */
	limit?: number;
}

export interface HighlightSegment {
	text: string;
	matched: boolean;
}

export interface InFileSearchMatch {
	/** 1-based line number. */
	line: number;
	/** 0-based column offset within the line. */
	column: number;
	/** Matched text length in UTF-16 code units. */
	length: number;
}

export interface LineRange {
	start: number;
	end: number;
}

export type GitFileBadge = "M" | "A" | "D" | "U";
export type GitTreeStatus = GitFileBadge | "dirty-dir";

export interface VcsFileEntry {
	path: string;
	status: string;
}

export interface GitStatusIndex {
	files: Map<string, GitFileBadge>;
	dirtyDirs: Set<string>;
}

// ─── Path Helpers ───────────────────────────────────────────────────────────

export function splitPathParts(entry: string): {
	path: string;
	basename: string;
	directory: string;
	isDirectory: boolean;
} {
	const isDirectory = entry.endsWith("/");
	const trimmed = isDirectory ? entry.slice(0, -1) : entry;
	const lastSlash = trimmed.lastIndexOf("/");
	if (lastSlash === -1) {
		return {
			path: entry,
			basename: trimmed,
			directory: "",
			isDirectory,
		};
	}
	return {
		path: entry,
		basename: trimmed.slice(lastSlash + 1),
		directory: trimmed.slice(0, lastSlash + 1),
		isDirectory,
	};
}

// ─── Fuzzy Path Matching & Scoring ──────────────────────────────────────────

interface TokenMatchResult {
	score: number;
	indices: number[];
	firstIndex: number;
}

function isSeparator(ch: string): boolean {
	return (
		ch === "/" ||
		ch === "\\" ||
		ch === "_" ||
		ch === "-" ||
		ch === "." ||
		ch === " "
	);
}

function isCamelBoundary(prev: string, curr: string): boolean {
	return prev >= "a" && prev <= "z" && curr >= "A" && curr <= "Z";
}

function isWordBoundary(text: string, index: number): boolean {
	if (index === 0) return true;
	const prev = text[index - 1];
	const curr = text[index];
	if (prev === undefined || curr === undefined) return false;
	return isSeparator(prev) || isCamelBoundary(prev, curr);
}

/**
 * Find the optimal subsequence match of `tokenLower` inside `target` (slice of
 * `fullPath` starting at `offset`) using dynamic programming so boundary hits
 * and contiguous runs are always preferred over naive greedy left-to-right picks.
 */
function findBestSubsequence(
	fullPath: string,
	fullPathLower: string,
	token: string,
	tokenLower: string,
	startOffset: number,
	endOffset: number,
	basenameStart: number,
): TokenMatchResult | null {
	const m = tokenLower.length;
	const n = endOffset - startOffset;
	if (m === 0 || m > n) return null;

	// Quick feasibility check before allocating DP tables
	let probe = startOffset;
	for (let i = 0; i < m; i++) {
		const found = fullPathLower.indexOf(tokenLower[i] ?? "", probe);
		if (found === -1 || found >= endOffset) return null;
		probe = found + 1;
	}

	const NEG_INF = -1e9;
	// dpMatch[i][j]: best score matching token[0..i] ending at target index j
	// dpBest[i][j]: best score matching token[0..i] ending at some index <= j
	const dpMatch = new Float64Array(m * n);
	const dpBest = new Float64Array(m * n);
	const prevIdx = new Int32Array(m * n);
	const bestPos = new Int32Array(m * n);

	dpMatch.fill(NEG_INF);
	dpBest.fill(NEG_INF);
	prevIdx.fill(-1);
	bestPos.fill(-1);

	for (let i = 0; i < m; i++) {
		const tCh = tokenLower[i] ?? "";
		const tOrig = token[i] ?? "";
		const row = i * n;
		const prevRow = (i - 1) * n;

		for (let j = i; j < n; j++) {
			const absPos = startOffset + j;
			const pCh = fullPathLower[absPos] ?? "";
			const pOrig = fullPath[absPos] ?? "";

			if (pCh === tCh) {
				let charBonus = 10;
				if (absPos >= basenameStart) {
					charBonus += 12;
				}
				if (absPos === basenameStart) {
					charBonus += 35;
				} else if (isWordBoundary(fullPath, absPos)) {
					charBonus += 24;
				}
				if (pOrig === tOrig) {
					charBonus += 2;
				}

				if (i === 0) {
					// Small penalty for matching later in the path
					dpMatch[row + j] = charBonus - j * 0.5;
					prevIdx[row + j] = -1;
				} else {
					// Option 1: contiguous extension from (i - 1, j - 1)
					const contPrev = dpMatch[prevRow + (j - 1)] ?? NEG_INF;
					const contScore =
						contPrev > NEG_INF / 2 ? contPrev + charBonus + 28 : NEG_INF;

					// Option 2: gap from best match at <= j - 1
					const bestPrevScore = dpBest[prevRow + (j - 1)] ?? NEG_INF;
					const bestPrevJ = bestPos[prevRow + (j - 1)] ?? -1;
					const gap = bestPrevJ >= 0 ? j - bestPrevJ - 1 : 0;
					const gapScore =
						bestPrevScore > NEG_INF / 2 && bestPrevJ >= 0
							? bestPrevScore + charBonus - Math.min(gap, 20) * 1.5
							: NEG_INF;

					if (contScore >= gapScore && contScore > NEG_INF / 2) {
						dpMatch[row + j] = contScore;
						prevIdx[row + j] = j - 1;
					} else if (gapScore > NEG_INF / 2) {
						dpMatch[row + j] = gapScore;
						prevIdx[row + j] = bestPrevJ;
					}
				}
			}

			// Update prefix best for row i
			const prevBest = j > 0 ? (dpBest[row + j - 1] ?? NEG_INF) : NEG_INF;
			const currMatch = dpMatch[row + j] ?? NEG_INF;
			if (currMatch > prevBest) {
				dpBest[row + j] = currMatch;
				bestPos[row + j] = j;
			} else {
				dpBest[row + j] = prevBest;
				bestPos[row + j] = j > 0 ? (bestPos[row + j - 1] ?? -1) : -1;
			}
		}
	}

	const lastRow = (m - 1) * n;
	const finalScore = dpBest[lastRow + n - 1] ?? NEG_INF;
	let cursor = bestPos[lastRow + n - 1] ?? -1;
	if (finalScore <= NEG_INF / 2 || cursor < 0) return null;

	const indices = new Array<number>(m);
	for (let i = m - 1; i >= 0; i--) {
		indices[i] = startOffset + cursor;
		cursor = prevIdx[i * n + cursor] ?? -1;
	}

	return {
		score: finalScore,
		indices,
		firstIndex: indices[0] ?? startOffset,
	};
}

/**
 * Score a single query token against a file path, giving explicit tier bonuses:
 * exact basename > basename prefix > basename substring > full-path substring >
 * basename subsequence > full-path subsequence.
 */
function scoreToken(
	fullPath: string,
	fullPathLower: string,
	basenameLower: string,
	basenameStart: number,
	basenameEnd: number,
	token: string,
	tokenLower: string,
): TokenMatchResult | null {
	const len = tokenLower.length;
	if (len === 0) return null;

	// 1. Exact basename match (case-insensitive)
	if (basenameLower === tokenLower) {
		const indices: number[] = [];
		for (let i = 0; i < len; i++) indices.push(basenameStart + i);
		return {
			score: 1200 + len * 20,
			indices,
			firstIndex: basenameStart,
		};
	}

	// 2. Exact basename prefix
	if (basenameLower.startsWith(tokenLower)) {
		const indices: number[] = [];
		for (let i = 0; i < len; i++) indices.push(basenameStart + i);
		const completeness = (len / Math.max(1, basenameLower.length)) * 80;
		return {
			score: 800 + len * 18 + completeness,
			indices,
			firstIndex: basenameStart,
		};
	}

	// 3. Basename contiguous substring
	const baseSubIdx = basenameLower.indexOf(tokenLower);
	if (baseSubIdx !== -1) {
		const absStart = basenameStart + baseSubIdx;
		const indices: number[] = [];
		for (let i = 0; i < len; i++) indices.push(absStart + i);
		const boundaryBonus = isWordBoundary(fullPath, absStart) ? 60 : 0;
		return {
			score: 520 + len * 16 + boundaryBonus - baseSubIdx * 2,
			indices,
			firstIndex: absStart,
		};
	}

	// 4. Full path contiguous substring
	const pathSubIdx = fullPathLower.indexOf(tokenLower);
	if (pathSubIdx !== -1) {
		const indices: number[] = [];
		for (let i = 0; i < len; i++) indices.push(pathSubIdx + i);
		const boundaryBonus = isWordBoundary(fullPath, pathSubIdx) ? 45 : 0;
		const touchesBasename = pathSubIdx + len > basenameStart ? 40 : 0;
		return {
			score:
				320 + len * 14 + boundaryBonus + touchesBasename - pathSubIdx * 0.5,
			indices,
			firstIndex: pathSubIdx,
		};
	}

	// 5. Basename subsequence match (prefer keeping match inside filename)
	const baseSubseq = findBestSubsequence(
		fullPath,
		fullPathLower,
		token,
		tokenLower,
		basenameStart,
		basenameEnd,
		basenameStart,
	);
	if (baseSubseq) {
		return {
			score: 180 + baseSubseq.score,
			indices: baseSubseq.indices,
			firstIndex: baseSubseq.firstIndex,
		};
	}

	// 6. Full-path subsequence match
	const pathSubseq = findBestSubsequence(
		fullPath,
		fullPathLower,
		token,
		tokenLower,
		0,
		fullPath.length,
		basenameStart,
	);
	if (pathSubseq) {
		return {
			score: pathSubseq.score,
			indices: pathSubseq.indices,
			firstIndex: pathSubseq.firstIndex,
		};
	}

	return null;
}

/**
 * Fuzzy-match and rank file paths for quick-open (`Cmd/Ctrl+P`).
 *
 * - Supports both subsequence fuzzy queries (`"fvf"` → `FuzzyFileFinder.svelte`)
 *   and space-separated multi-token path queries (`"file viewer"` → `src/.../FileViewer.svelte`).
 * - Prioritizes exact basename > basename prefix > basename substring >
 *   contiguous runs & boundary bonuses > shorter paths.
 * - Excludes sensitive secret/credential paths and directories by default.
 */
export function fuzzyMatchFiles(
	entries: readonly string[],
	query: string,
	options?: FuzzyMatchOptions,
): FuzzyFileMatch[] {
	const includeSensitive = options?.includeSensitive ?? false;
	const includeDirectories = options?.includeDirectories ?? false;
	const limit = options?.limit ?? 50;

	if (limit <= 0) return [];

	const trimmedQuery = query.trim();
	const tokens = trimmedQuery ? trimmedQuery.split(/\s+/).filter(Boolean) : [];
	const tokensLower = tokens.map((t) => t.toLowerCase());

	const matches: FuzzyFileMatch[] = [];

	for (const entry of entries) {
		if (!entry) continue;
		const parts = splitPathParts(entry);
		if (parts.isDirectory && !includeDirectories) continue;

		const sensitive = isSensitiveAutocompletePath(entry);
		if (sensitive && !includeSensitive) continue;

		if (tokens.length === 0) {
			matches.push({
				path: parts.path,
				basename: parts.basename,
				directory: parts.directory,
				isDirectory: parts.isDirectory,
				sensitive,
				score: parts.isDirectory ? -50 : 0,
				matchIndices: [],
			});
			continue;
		}

		const fullPathLower = parts.path.toLowerCase();
		const basenameLower = parts.basename.toLowerCase();
		const basenameStart = parts.directory.length;
		const basenameEnd = basenameStart + parts.basename.length;

		let totalScore = 0;
		const indexSet = new Set<number>();
		let prevFirstIndex = -1;
		let allMatched = true;

		for (let i = 0; i < tokens.length; i++) {
			const tok = tokens[i] ?? "";
			const tokLower = tokensLower[i] ?? "";
			const res = scoreToken(
				parts.path,
				fullPathLower,
				basenameLower,
				basenameStart,
				basenameEnd,
				tok,
				tokLower,
			);
			if (!res) {
				allMatched = false;
				break;
			}
			totalScore += res.score;
			if (prevFirstIndex !== -1 && res.firstIndex > prevFirstIndex) {
				// Bonus when multi-token queries appear in order across the path
				totalScore += 30;
			}
			prevFirstIndex = res.firstIndex;
			for (const idx of res.indices) {
				indexSet.add(idx);
			}
		}

		if (!allMatched) continue;

		// Prioritize files over directories when both are included
		if (parts.isDirectory) {
			totalScore -= 150;
		}

		// Slight preference for shorter, shallower paths to break ties cleanly
		const depth = parts.directory ? parts.directory.split("/").length - 1 : 0;
		totalScore -= parts.path.length * 0.35 + depth * 2;

		const matchIndices = Array.from(indexSet).sort((a, b) => a - b);

		matches.push({
			path: parts.path,
			basename: parts.basename,
			directory: parts.directory,
			isDirectory: parts.isDirectory,
			sensitive,
			score: totalScore,
			matchIndices,
		});
	}

	matches.sort((a, b) => {
		if (tokens.length === 0) {
			if (a.isDirectory !== b.isDirectory) return a.isDirectory ? 1 : -1;
			return a.path.localeCompare(b.path);
		}
		if (b.score !== a.score) return b.score - a.score;
		if (a.isDirectory !== b.isDirectory) return a.isDirectory ? 1 : -1;
		if (a.path.length !== b.path.length) return a.path.length - b.path.length;
		return a.path.localeCompare(b.path);
	});

	return matches.slice(0, limit);
}

/**
 * Split `text` into contiguous highlighted/plain segments using `matchIndices`
 * (character offsets into the full path). Pass `offset = directory.length` when
 * highlighting only the `basename` portion.
 */
export function buildHighlightSegments(
	text: string,
	matchIndices: readonly number[],
	offset = 0,
): HighlightSegment[] {
	if (!text) return [];
	if (matchIndices.length === 0) {
		return [{ text, matched: false }];
	}

	const endOffset = offset + text.length;
	const localMatched = new Set<number>();
	for (const idx of matchIndices) {
		if (idx >= offset && idx < endOffset) {
			localMatched.add(idx - offset);
		}
	}

	if (localMatched.size === 0) {
		return [{ text, matched: false }];
	}

	const segments: HighlightSegment[] = [];
	let currentMatched = localMatched.has(0);
	let chunkStart = 0;

	for (let i = 1; i < text.length; i++) {
		const isMatched = localMatched.has(i);
		if (isMatched !== currentMatched) {
			segments.push({
				text: text.slice(chunkStart, i),
				matched: currentMatched,
			});
			chunkStart = i;
			currentMatched = isMatched;
		}
	}

	segments.push({
		text: text.slice(chunkStart),
		matched: currentMatched,
	});

	return segments;
}

// ─── In-File Search Match Locator ───────────────────────────────────────────

/**
 * Locate all non-overlapping occurrences of `query` in `content`, returning
 * 1-based line numbers and 0-based columns. Case-insensitive by default.
 */
export function findInFileMatches(
	content: string,
	query: string,
	options?: { caseSensitive?: boolean },
): InFileSearchMatch[] {
	if (!content || !query) return [];

	const caseSensitive = options?.caseSensitive ?? false;
	const needle = caseSensitive ? query : query.toLowerCase();
	const lines = content.split("\n");
	const matches: InFileSearchMatch[] = [];

	for (let i = 0; i < lines.length; i++) {
		const rawLine = lines[i] ?? "";
		const haystack = caseSensitive ? rawLine : rawLine.toLowerCase();
		let startIdx = 0;
		while (startIdx <= haystack.length - needle.length) {
			const col = haystack.indexOf(needle, startIdx);
			if (col === -1) break;
			matches.push({
				line: i + 1,
				column: col,
				length: query.length,
			});
			startIdx = col + needle.length;
		}
	}

	return matches;
}

/** Build a fast lookup set of 1-based line numbers containing search matches. */
export function getMatchedLineSet(
	matches: readonly InFileSearchMatch[],
): Set<number> {
	const set = new Set<number>();
	for (const m of matches) {
		set.add(m.line);
	}
	return set;
}

// ─── Line-Range Quote Formatting & Highlight Splitting ──────────────────────

/** Normalize and optionally clamp a 1-based line range so `start <= end`. */
export function normalizeLineRange(
	startLine: number,
	endLine: number,
	maxLine?: number,
): LineRange {
	const safeMax =
		maxLine !== undefined ? Math.max(1, Math.floor(maxLine)) : undefined;
	const clamp = (n: number): number => {
		const floored = Number.isFinite(n) ? Math.floor(n) : 1;
		const minClamped = Math.max(1, floored);
		return safeMax !== undefined ? Math.min(safeMax, minClamped) : minClamped;
	};
	const a = clamp(startLine);
	const b = clamp(endLine);
	return a <= b ? { start: a, end: b } : { start: b, end: a };
}

/** Extract 1-based inclusive lines `[startLine..endLine]` from file content. */
export function extractLineRangeText(
	content: string,
	startLine: number,
	endLine: number,
): string {
	if (!content) return "";
	const lines = content.split("\n");
	const range = normalizeLineRange(startLine, endLine, lines.length);
	return lines.slice(range.start - 1, range.end).join("\n");
}

/** Format `@path:L10` (single line) or `@path:L10-L40` (range). */
export function formatLineReference(
	filePath: string,
	startLine: number,
	endLine?: number,
): string {
	const range = normalizeLineRange(startLine, endLine ?? startLine);
	if (range.start === range.end) {
		return `@${filePath}:L${range.start}`;
	}
	return `@${filePath}:L${range.start}-L${range.end}`;
}

/**
 * Format a line or line-range quote for the composer (`conduit:composer-insert`):
 * - Single line: `@path:L10\n\`\`\`lang\ncode\n\`\`\`\n`
 * - Multi-line:  `@path:L10-L40\n\`\`\`lang\ncode\n\`\`\`\n`
 */
export function formatLineQuote(
	filePath: string,
	startLine: number,
	endLine: number,
	selectedCode: string,
	language?: string,
): string {
	const ref = formatLineReference(filePath, startLine, endLine);
	const lang = language?.trim() ?? "";
	return `${ref}\n\`\`\`${lang}\n${selectedCode}\n\`\`\`\n`;
}

/** Map a file extension (or full filename/path) to a highlight.js / markdown fence language. */
export function mapExtToLanguage(extOrPath: string): string | undefined {
	if (!extOrPath) return undefined;
	const base = extOrPath.split("/").pop() ?? extOrPath;
	const lowerBase = base.toLowerCase();
	if (lowerBase === "dockerfile") return "dockerfile";
	if (lowerBase === "makefile") return "makefile";
	const dot = lowerBase.lastIndexOf(".");
	const ext = dot === -1 ? lowerBase : lowerBase.slice(dot + 1);

	const map: Record<string, string> = {
		js: "javascript",
		mjs: "javascript",
		cjs: "javascript",
		ts: "typescript",
		mts: "typescript",
		cts: "typescript",
		jsx: "javascript",
		tsx: "typescript",
		py: "python",
		rb: "ruby",
		go: "go",
		rs: "rust",
		java: "java",
		css: "css",
		scss: "scss",
		html: "xml",
		xml: "xml",
		json: "json",
		yaml: "yaml",
		yml: "yaml",
		md: "markdown",
		sh: "bash",
		bash: "bash",
		zsh: "bash",
		sql: "sql",
		c: "c",
		cpp: "cpp",
		h: "c",
		hpp: "cpp",
		cs: "csharp",
		swift: "swift",
		kt: "kotlin",
		vue: "xml",
		svelte: "xml",
		toml: "ini",
		dockerfile: "dockerfile",
		makefile: "makefile",
		r: "r",
		lua: "lua",
		php: "php",
		scala: "scala",
		zig: "zig",
	};
	return map[ext];
}

/**
 * Split syntax-highlighted HTML from highlight.js into balanced per-line HTML
 * strings so multi-line `<span>` elements (comments, template strings) stay
 * properly closed and reopened on every line row.
 */
export function splitHighlightedLines(highlightedHtml: string): string[] {
	const rawLines = highlightedHtml.split("\n");
	const openTags: string[] = [];
	const tagRegex = /<\/?span\b[^>]*>/g;

	return rawLines.map((line) => {
		const prefix = openTags.join("");
		tagRegex.lastIndex = 0;
		for (const match of line.matchAll(tagRegex)) {
			const tag = match[0];
			if (tag.startsWith("</")) {
				openTags.pop();
			} else {
				openTags.push(tag);
			}
		}
		const suffix = "</span>".repeat(openTags.length);
		return `${prefix}${line}${suffix}`;
	});
}

// ─── Git Status Lookup & Directory Rollups ──────────────────────────────────

/** Normalize a repository-relative path for consistent git status lookups. */
export function normalizeRepoPath(path: string): string {
	return path
		.replace(/\\/g, "/")
		.replace(/^(?:\.\/)+/, "")
		.replace(/^\/+/, "")
		.replace(/\/+$/, "");
}

/** Map a VCS status string to a compact single-letter badge (`M` | `A` | `D` | `U`). */
export function normalizeGitStatus(status: string): GitFileBadge {
	const s = status.trim().toLowerCase();
	if (s === "added" || s === "a") return "A";
	if (s === "deleted" || s === "d") return "D";
	if (s === "untracked" || s === "?" || s === "??" || s === "u") return "U";
	return "M";
}

/**
 * Build a fast lookup index of changed files (`M`/`A`/`D`/`U`) and every
 * ancestor directory that contains at least one changed file.
 */
export function buildGitStatusIndex(
	entries: readonly VcsFileEntry[],
): GitStatusIndex {
	const files = new Map<string, GitFileBadge>();
	const dirtyDirs = new Set<string>();

	for (const entry of entries) {
		const normalized = normalizeRepoPath(entry.path);
		if (!normalized) continue;

		files.set(normalized, normalizeGitStatus(entry.status));

		// Mark every ancestor directory as dirty
		let slashIdx = normalized.lastIndexOf("/");
		while (slashIdx > 0) {
			const dir = normalized.slice(0, slashIdx);
			dirtyDirs.add(dir);
			slashIdx = dir.lastIndexOf("/");
		}
	}

	return { files, dirtyDirs };
}

/** Look up git status badge for a file or dirty-dir indicator for a directory. */
export function lookupGitTreeStatus(
	index: GitStatusIndex,
	path: string,
	isDir: boolean,
): GitTreeStatus | undefined {
	const normalized = normalizeRepoPath(path);
	if (!normalized) return undefined;
	if (isDir) {
		return index.dirtyDirs.has(normalized) ? "dirty-dir" : undefined;
	}
	return index.files.get(normalized);
}
