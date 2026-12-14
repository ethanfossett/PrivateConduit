// ─── Fuzzy File Search & FileViewer Utility Tests ────────────────────────────
// Unit tests for fuzzy path scoring/ranking, highlight indices, sensitive-file
// detection/filtering, in-file search match locator, line-range quote
// formatting, balanced highlight splitting, and git status directory rollups.

import { describe, expect, it } from "vitest";
import {
	buildGitStatusIndex,
	buildHighlightSegments,
	extractLineRangeText,
	findInFileMatches,
	formatLineQuote,
	formatLineReference,
	fuzzyMatchFiles,
	getMatchedLineSet,
	lookupGitTreeStatus,
	mapExtToLanguage,
	normalizeGitStatus,
	normalizeLineRange,
	normalizeRepoPath,
	splitHighlightedLines,
	splitPathParts,
} from "../../../src/lib/frontend/utils/fuzzy-file-search.js";

describe("splitPathParts", () => {
	it("splits nested file paths into directory and basename", () => {
		expect(
			splitPathParts("src/lib/frontend/components/file/FileViewer.svelte"),
		).toEqual({
			path: "src/lib/frontend/components/file/FileViewer.svelte",
			basename: "FileViewer.svelte",
			directory: "src/lib/frontend/components/file/",
			isDirectory: false,
		});
	});

	it("handles root-level files and trailing-slash directories", () => {
		expect(splitPathParts("README.md")).toEqual({
			path: "README.md",
			basename: "README.md",
			directory: "",
			isDirectory: false,
		});

		expect(splitPathParts("src/lib/")).toEqual({
			path: "src/lib/",
			basename: "lib",
			directory: "src/",
			isDirectory: true,
		});
	});
});

describe("fuzzyMatchFiles — scoring & ranking", () => {
	const sampleTree = [
		"README.md",
		"package.json",
		"src/",
		"src/lib/",
		"src/lib/frontend/components/file/FileViewer.svelte",
		"src/lib/frontend/components/file/FuzzyFileFinder.svelte",
		"src/lib/frontend/components/file/FileTreeNode.svelte",
		"src/lib/frontend/components/file/SidebarFilePanel.svelte",
		"src/lib/frontend/utils/fuzzy-file-search.ts",
		"src/lib/frontend/utils/secret-scanner.ts",
		"src/lib/frontend/stores/file-tree.svelte.ts",
		"test/unit/frontend/fuzzy-file-search.test.ts",
		"deep/nested/folder/viewer.ts",
		"viewer.ts",
		"my-viewer-helper.ts",
		"src/viewer/index.ts",
	];

	it("ranks exact basename > basename prefix > basename substring > path substring > subsequence", () => {
		const results = fuzzyMatchFiles(sampleTree, "viewer.ts");
		const paths = results.map((r) => r.path);

		// Exact basename matches come first, shorter path before deeper path
		expect(paths[0]).toBe("viewer.ts");
		expect(paths[1]).toBe("deep/nested/folder/viewer.ts");

		// Prefix vs substring ranking
		const prefixResults = fuzzyMatchFiles(
			[
				"src/my-file-viewer.ts",
				"src/file-viewer-utils.ts",
				"src/other/file-viewer/index.ts",
				"src/f_v_x.ts",
			],
			"file-viewer",
		);
		expect(prefixResults[0]?.path).toBe("src/file-viewer-utils.ts");
		expect(prefixResults[1]?.path).toBe("src/my-file-viewer.ts");
		expect(prefixResults[2]?.path).toBe("src/other/file-viewer/index.ts");
	});

	it("supports subsequence fuzzy queries with camelCase boundary bonuses", () => {
		const results = fuzzyMatchFiles(sampleTree, "fff");
		expect(results.length).toBeGreaterThan(0);
		expect(results[0]?.path).toBe(
			"src/lib/frontend/components/file/FuzzyFileFinder.svelte",
		);

		const fvResults = fuzzyMatchFiles(sampleTree, "fv");
		const fvPaths = fvResults.map((r) => r.path);
		expect(fvPaths).toContain(
			"src/lib/frontend/components/file/FileViewer.svelte",
		);
	});

	it("supports multi-token space-separated path queries with AND semantics", () => {
		const results = fuzzyMatchFiles(sampleTree, "file viewer");
		expect(results[0]?.path).toBe(
			"src/lib/frontend/components/file/FileViewer.svelte",
		);
		// Entries missing either token are excluded
		expect(results.some((r) => r.path === "README.md")).toBe(false);
		expect(results.some((r) => r.path === "viewer.ts")).toBe(false);

		const testQuery = fuzzyMatchFiles(sampleTree, "test fuzzy");
		expect(testQuery[0]?.path).toBe(
			"test/unit/frontend/fuzzy-file-search.test.ts",
		);

		const unitQuery = fuzzyMatchFiles(sampleTree, "unit fuzzy");
		expect(unitQuery.map((r) => r.path)).toEqual([
			"test/unit/frontend/fuzzy-file-search.test.ts",
		]);
	});

	it("excludes directory entries by default and prioritizes files when includeDirectories is true", () => {
		const defaultRes = fuzzyMatchFiles(sampleTree, "src");
		expect(defaultRes.every((r) => !r.isDirectory)).toBe(true);

		const withDirs = fuzzyMatchFiles(sampleTree, "src", {
			includeDirectories: true,
		});
		expect(withDirs.some((r) => r.path === "src/")).toBe(true);

		const emptyWithDirs = fuzzyMatchFiles(
			["z-dir/", "a-file.ts", "a-dir/"],
			"",
			{ includeDirectories: true },
		);
		expect(emptyWithDirs[0]?.path).toBe("a-file.ts");
	});

	it("handles empty queries and respects limit", () => {
		const limited = fuzzyMatchFiles(sampleTree, "   ", { limit: 3 });
		expect(limited).toHaveLength(3);
		expect(limited.every((r) => r.matchIndices.length === 0)).toBe(true);
		expect(fuzzyMatchFiles(sampleTree, "file", { limit: 0 })).toEqual([]);
	});
});

describe("fuzzyMatchFiles — highlight indices & buildHighlightSegments", () => {
	it("returns sorted deduplicated matchIndices matching the queried characters", () => {
		const [match] = fuzzyMatchFiles(
			["src/lib/frontend/components/file/FuzzyFileFinder.svelte"],
			"fff",
		);
		expect(match).toBeDefined();
		if (!match) return;

		// Indices must be strictly increasing
		for (let i = 1; i < match.matchIndices.length; i++) {
			expect(match.matchIndices[i]).toBeGreaterThan(
				match.matchIndices[i - 1] ?? -1,
			);
		}
		const reconstructed = match.matchIndices
			.map((idx) => match.path[idx]?.toLowerCase() ?? "")
			.join("");
		expect(reconstructed).toBe("fff");
	});

	it("splits directory and basename into contiguous highlight segments using offset", () => {
		const path = "src/components/FileViewer.svelte";
		const parts = splitPathParts(path);
		// Highlight "src" (0,1,2) and "File" (15,16,17,18)
		const indices = [0, 1, 2, 15, 16, 17, 18];

		const dirSegs = buildHighlightSegments(parts.directory, indices, 0);
		expect(dirSegs).toEqual([
			{ text: "src", matched: true },
			{ text: "/components/", matched: false },
		]);

		const baseSegs = buildHighlightSegments(
			parts.basename,
			indices,
			parts.directory.length,
		);
		expect(baseSegs).toEqual([
			{ text: "File", matched: true },
			{ text: "Viewer.svelte", matched: false },
		]);
	});
});

describe("fuzzyMatchFiles — sensitive file detection & filtering", () => {
	const entriesWithSecrets = [
		".env",
		".env.local",
		".env.production",
		".env.example",
		".env.template",
		"certs/server.pem",
		"certs/private.key",
		".ssh/id_rsa",
		".npmrc",
		".git/config",
		"config/secrets.json",
		"config/credentials.yaml",
		"src/lib/frontend/utils/secret-scanner.ts",
		"src/lib/server/credential-handler.ts",
	];

	it("excludes sensitive files by default while preserving safe templates and source code", () => {
		const results = fuzzyMatchFiles(entriesWithSecrets, "");
		const paths = results.map((r) => r.path);

		expect(paths).toContain(".env.example");
		expect(paths).toContain(".env.template");
		expect(paths).toContain("src/lib/frontend/utils/secret-scanner.ts");
		expect(paths).toContain("src/lib/server/credential-handler.ts");

		expect(paths).not.toContain(".env");
		expect(paths).not.toContain(".env.local");
		expect(paths).not.toContain(".env.production");
		expect(paths).not.toContain("certs/server.pem");
		expect(paths).not.toContain("certs/private.key");
		expect(paths).not.toContain(".ssh/id_rsa");
		expect(paths).not.toContain(".npmrc");
		expect(paths).not.toContain(".git/config");
		expect(paths).not.toContain("config/secrets.json");
		expect(paths).not.toContain("config/credentials.yaml");
	});

	it("includes sensitive files tagged with sensitive=true when includeSensitive is enabled", () => {
		const results = fuzzyMatchFiles(entriesWithSecrets, "env", {
			includeSensitive: true,
		});
		const byPath = new Map(results.map((r) => [r.path, r]));

		expect(byPath.get(".env")?.sensitive).toBe(true);
		expect(byPath.get(".env.local")?.sensitive).toBe(true);
		expect(byPath.get(".env.example")?.sensitive).toBe(false);
		expect(byPath.get(".env.template")?.sensitive).toBe(false);
	});
});

describe("findInFileMatches & getMatchedLineSet", () => {
	const sampleCode = [
		"const foo = 1;",
		"const FOO = foo + 2;",
		"const bar = 'aaaa';",
		"export { foo, FOO, bar };",
	].join("\n");

	it("locates all matches across lines with 1-based lines and 0-based columns", () => {
		const matches = findInFileMatches(sampleCode, "foo");
		expect(matches).toEqual([
			{ line: 1, column: 6, length: 3 },
			{ line: 2, column: 6, length: 3 },
			{ line: 2, column: 12, length: 3 },
			{ line: 4, column: 9, length: 3 },
			{ line: 4, column: 14, length: 3 },
		]);

		const lineSet = getMatchedLineSet(matches);
		expect(Array.from(lineSet)).toEqual([1, 2, 4]);
	});

	it("supports caseSensitive option and non-overlapping matches", () => {
		const sensitive = findInFileMatches(sampleCode, "FOO", {
			caseSensitive: true,
		});
		expect(sensitive).toEqual([
			{ line: 2, column: 6, length: 3 },
			{ line: 4, column: 14, length: 3 },
		]);

		const nonOverlapping = findInFileMatches(sampleCode, "aa");
		expect(nonOverlapping).toEqual([
			{ line: 3, column: 13, length: 2 },
			{ line: 3, column: 15, length: 2 },
		]);
	});

	it("returns empty array for empty content, empty query, or no matches", () => {
		expect(findInFileMatches("", "foo")).toEqual([]);
		expect(findInFileMatches(sampleCode, "")).toEqual([]);
		expect(findInFileMatches(sampleCode, "does-not-exist")).toEqual([]);
	});
});

describe("line-range quote formatting & highlighting helpers", () => {
	it("formats single-line and multi-line quotes with @path:L10 and @path:L10-L40", () => {
		const single = formatLineQuote(
			"src/app.ts",
			10,
			10,
			"const x = 42;",
			"typescript",
		);
		expect(single).toBe("@src/app.ts:L10\n```typescript\nconst x = 42;\n```\n");

		const multi = formatLineQuote(
			"src/app.ts",
			10,
			40,
			"line 10\nline 40",
			"typescript",
		);
		expect(multi).toBe(
			"@src/app.ts:L10-L40\n```typescript\nline 10\nline 40\n```\n",
		);
	});

	it("normalizes reversed ranges and handles missing language", () => {
		expect(formatLineReference("src/a.ts", 40, 10)).toBe("@src/a.ts:L10-L40");
		expect(formatLineReference("src/a.ts", 7)).toBe("@src/a.ts:L7");
		expect(formatLineQuote("notes.txt", 3, 1, "a\nb\nc")).toBe(
			"@notes.txt:L1-L3\n```\na\nb\nc\n```\n",
		);
	});

	it("clamps line ranges and extracts exact line slices", () => {
		expect(normalizeLineRange(-5, 99, 10)).toEqual({ start: 1, end: 10 });
		expect(normalizeLineRange(8, 3, 10)).toEqual({ start: 3, end: 8 });

		const text = "one\ntwo\nthree\nfour\nfive";
		expect(extractLineRangeText(text, 2, 4)).toBe("two\nthree\nfour");
		expect(extractLineRangeText(text, 4, 2)).toBe("two\nthree\nfour");
		expect(extractLineRangeText(text, 4, 99)).toBe("four\nfive");
	});

	it("maps extensions and special filenames to highlight languages", () => {
		expect(mapExtToLanguage("src/FileViewer.svelte")).toBe("xml");
		expect(mapExtToLanguage("src/index.ts")).toBe("typescript");
		expect(mapExtToLanguage("Dockerfile")).toBe("dockerfile");
		expect(mapExtToLanguage("Makefile")).toBe("makefile");
		expect(mapExtToLanguage("unknown.xyz")).toBeUndefined();
	});

	it("splits multi-line highlight.js spans into balanced per-line HTML", () => {
		const html =
			'<span class="hljs-comment">/* start\n * middle\n * end */</span>\n<span class="hljs-keyword">const</span> x = 1;';
		const lines = splitHighlightedLines(html);
		expect(lines).toEqual([
			'<span class="hljs-comment">/* start</span>',
			'<span class="hljs-comment"> * middle</span>',
			'<span class="hljs-comment"> * end */</span>',
			'<span class="hljs-keyword">const</span> x = 1;',
		]);
	});
});

describe("git status lookup & directory rollups", () => {
	it("normalizes VCS status strings into M/A/D/U badges", () => {
		expect(normalizeGitStatus("added")).toBe("A");
		expect(normalizeGitStatus("A")).toBe("A");
		expect(normalizeGitStatus("deleted")).toBe("D");
		expect(normalizeGitStatus("D")).toBe("D");
		expect(normalizeGitStatus("untracked")).toBe("U");
		expect(normalizeGitStatus("?")).toBe("U");
		expect(normalizeGitStatus("??")).toBe("U");
		expect(normalizeGitStatus("modified")).toBe("M");
		expect(normalizeGitStatus("renamed")).toBe("M");
	});

	it("normalizes repository paths consistently", () => {
		expect(normalizeRepoPath("./src/lib/a.ts")).toBe("src/lib/a.ts");
		expect(normalizeRepoPath("/src\\lib\\a.ts/")).toBe("src/lib/a.ts");
	});

	it("builds file badge map and ancestor directory dirty rollups", () => {
		const index = buildGitStatusIndex([
			{
				path: "src/lib/frontend/components/file/FileViewer.svelte",
				status: "modified",
			},
			{
				path: "./src/lib/frontend/utils/fuzzy-file-search.ts",
				status: "added",
			},
			{ path: "old/removed.ts", status: "deleted" },
			{ path: "notes/scratch.md", status: "??" },
		]);

		// Direct file statuses
		expect(
			lookupGitTreeStatus(
				index,
				"src/lib/frontend/components/file/FileViewer.svelte",
				false,
			),
		).toBe("M");
		expect(
			lookupGitTreeStatus(
				index,
				"src/lib/frontend/utils/fuzzy-file-search.ts",
				false,
			),
		).toBe("A");
		expect(lookupGitTreeStatus(index, "old/removed.ts", false)).toBe("D");
		expect(lookupGitTreeStatus(index, "notes/scratch.md", false)).toBe("U");
		expect(lookupGitTreeStatus(index, "README.md", false)).toBeUndefined();

		// Ancestor directory rollups
		expect(lookupGitTreeStatus(index, "src", true)).toBe("dirty-dir");
		expect(lookupGitTreeStatus(index, "src/lib", true)).toBe("dirty-dir");
		expect(lookupGitTreeStatus(index, "src/lib/frontend", true)).toBe(
			"dirty-dir",
		);
		expect(
			lookupGitTreeStatus(index, "src/lib/frontend/components/file", true),
		).toBe("dirty-dir");
		expect(lookupGitTreeStatus(index, "old", true)).toBe("dirty-dir");
		expect(lookupGitTreeStatus(index, "notes", true)).toBe("dirty-dir");

		// Clean directories
		expect(lookupGitTreeStatus(index, "docs", true)).toBeUndefined();
		expect(lookupGitTreeStatus(index, "src/lib/server", true)).toBeUndefined();
	});
});
