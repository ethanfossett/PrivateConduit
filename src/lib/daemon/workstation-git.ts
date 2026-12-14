import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	lstat,
	mkdir,
	open,
	readFile,
	unlink,
	writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import {
	isSensitiveFilePath,
	resolveContainedPath,
} from "../server/path-containment.js";
import type {
	VcsBranchInfo,
	VcsDiffEntry,
	VcsDiffMode,
	VcsFileEntry,
} from "../vcs-types.js";

const exec = promisify(execFile);

const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const UNTRACKED_PREVIEW_MAX_BYTES = 64 * 1024;
const MAX_COMMIT_MESSAGE_LENGTH = 8_192;

export class VcsGitError extends Error {
	readonly code: string;
	readonly statusCode: number;

	constructor(message: string, code: string, statusCode = 400) {
		super(message);
		this.name = "VcsGitError";
		this.code = code;
		this.statusCode = statusCode;
	}
}

async function gitRaw(directory: string, ...args: string[]): Promise<string> {
	const { stdout } = await exec(
		"git",
		[
			"--no-optional-locks",
			"-c",
			"core.hooksPath=/dev/null",
			"-C",
			directory,
			...args,
		],
		{
			timeout: GIT_TIMEOUT_MS,
			maxBuffer: GIT_MAX_BUFFER_BYTES,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		},
	);
	return stdout;
}

async function git(directory: string, ...args: string[]): Promise<string> {
	return (await gitRaw(directory, ...args)).trim();
}

async function hasHeadCommit(directory: string): Promise<boolean> {
	try {
		await git(directory, "rev-parse", "--verify", "HEAD");
		return true;
	} catch {
		return false;
	}
}

function validateRepoPath(
	projectDir: string,
	filePath: string,
): { resolvedPath: string; relativePath: string } {
	if (typeof filePath !== "string" || filePath.length === 0) {
		throw new VcsGitError("File path is required.", "FORBIDDEN_PATH", 400);
	}
	if (filePath.includes("\0")) {
		throw new VcsGitError(
			"File path contains NUL byte.",
			"FORBIDDEN_PATH",
			403,
		);
	}
	const trimmed = filePath.trim();
	if (trimmed === "" || trimmed === "." || trimmed === "./") {
		throw new VcsGitError("File path must name a file.", "FORBIDDEN_PATH", 400);
	}
	if (filePath.startsWith("-")) {
		throw new VcsGitError(
			"File path must not start with '-'.",
			"FORBIDDEN_PATH",
			403,
		);
	}

	const contained = resolveContainedPath(projectDir, filePath, {
		allowMissing: true,
	});
	if (!contained.ok) {
		throw new VcsGitError(contained.reason, "FORBIDDEN_PATH", 403);
	}

	const relPath = contained.relativePath.replace(/\\/g, "/");
	if (
		relPath === "" ||
		relPath === "." ||
		relPath.startsWith("-") ||
		relPath.includes("\0") ||
		relPath === ".git" ||
		relPath.startsWith(".git/")
	) {
		throw new VcsGitError(
			"Invalid repository file path.",
			"FORBIDDEN_PATH",
			403,
		);
	}

	return { resolvedPath: contained.resolvedPath, relativePath: relPath };
}

function mapPorcelainCode(code: string): string {
	switch (code) {
		case "A":
			return "added";
		case "D":
			return "deleted";
		case "R":
			return "renamed";
		case "C":
			return "copied";
		case "U":
			return "unmerged";
		case "?":
			return "untracked";
		default:
			return "modified";
	}
}

interface PorcelainEntry {
	x: string;
	y: string;
	path: string;
	oldPath?: string;
}

function parsePorcelainZ(raw: string): PorcelainEntry[] {
	if (!raw) return [];
	const tokens = raw.split("\0");
	const entries: PorcelainEntry[] = [];
	let i = 0;
	while (i < tokens.length) {
		const token = tokens[i];
		i++;
		if (!token || token.length < 4) continue;
		const x = token[0] ?? " ";
		const y = token[1] ?? " ";
		const path = token.slice(3);
		if (!path) continue;

		if (x === "R" || x === "C" || y === "R" || y === "C") {
			const origPath = tokens[i];
			i++;
			entries.push({
				x,
				y,
				path,
				...(origPath ? { oldPath: origPath } : {}),
			});
		} else {
			entries.push({ x, y, path });
		}
	}
	return entries;
}

function parseNumstatZ(
	raw: string,
): Map<string, { additions: number; deletions: number }> {
	const map = new Map<string, { additions: number; deletions: number }>();
	if (!raw) return map;
	const tokens = raw.split("\0");
	let i = 0;
	while (i < tokens.length) {
		const token = tokens[i];
		i++;
		if (!token) continue;
		const tab1 = token.indexOf("\t");
		if (tab1 === -1) continue;
		const tab2 = token.indexOf("\t", tab1 + 1);
		if (tab2 === -1) continue;

		const addStr = token.slice(0, tab1);
		const delStr = token.slice(tab1 + 1, tab2);
		const additions = addStr === "-" ? 0 : Number.parseInt(addStr, 10) || 0;
		const deletions = delStr === "-" ? 0 : Number.parseInt(delStr, 10) || 0;
		const rest = token.slice(tab2 + 1);

		if (rest === "") {
			// Rename format: "<add>\t<del>\t\0<oldPath>\0<newPath>\0"
			const _oldPath = tokens[i];
			const newPath = tokens[i + 1];
			i += 2;
			if (newPath) {
				map.set(newPath, { additions, deletions });
			}
		} else {
			map.set(rest, { additions, deletions });
		}
	}
	return map;
}

function parseTrackCounts(track: string): { ahead?: number; behind?: number } {
	if (!track) return {};
	const aheadMatch = /\bahead\s+(\d+)/.exec(track);
	const behindMatch = /\bbehind\s+(\d+)/.exec(track);
	return {
		...(aheadMatch?.[1] !== undefined && {
			ahead: Number.parseInt(aheadMatch[1], 10),
		}),
		...(behindMatch?.[1] !== undefined && {
			behind: Number.parseInt(behindMatch[1], 10),
		}),
	};
}

function parseMultiFileDiff(rawDiff: string): VcsDiffEntry[] {
	if (!rawDiff || !rawDiff.trim()) return [];
	const chunks = rawDiff.split(/(?=^diff --git )/m).filter((c) => c.trim());
	const diffs: VcsDiffEntry[] = [];

	for (const chunk of chunks) {
		const lines = chunk.split("\n");
		const headerLine = lines[0] ?? "";
		let path = "";
		let status = "modified";
		let additions = 0;
		let deletions = 0;

		const headerMatch = /^diff --git a\/(.+?) b\/(.+)$/.exec(headerLine);
		if (headerMatch?.[2]) {
			path = headerMatch[2];
		}

		for (const line of lines) {
			if (line.startsWith("+++ b/")) {
				path = line.slice(6);
			} else if (line.startsWith("new file mode")) {
				status = "added";
			} else if (line.startsWith("deleted file mode")) {
				status = "deleted";
			} else if (line.startsWith("rename from ")) {
				status = "renamed";
			} else if (line.startsWith("rename to ")) {
				path = line.slice(10);
			} else if (line.startsWith("+") && !line.startsWith("+++ ")) {
				additions++;
			} else if (line.startsWith("-") && !line.startsWith("--- ")) {
				deletions++;
			}
		}

		if (path) {
			diffs.push({
				path,
				diff: chunk.trimEnd(),
				additions,
				deletions,
				status,
			});
		}
	}

	return diffs;
}

function isBinarySlice(buf: Buffer, length: number): boolean {
	const checkLen = Math.min(length, 8_192);
	for (let i = 0; i < checkLen; i++) {
		if (buf[i] === 0) return true;
	}
	return false;
}

async function synthesizeUntrackedDiff(
	directory: string,
	relPath: string,
	allowSensitive: boolean,
): Promise<VcsDiffEntry | null> {
	if (!allowSensitive && isSensitiveFilePath(relPath)) {
		return {
			path: relPath,
			diff: [
				`diff --git a/${relPath} b/${relPath}`,
				"new file mode 100644",
				"--- /dev/null",
				`+++ b/${relPath}`,
				"# Sensitive file preview suppressed",
			].join("\n"),
			additions: 0,
			deletions: 0,
			status: "untracked",
		};
	}

	const contained = resolveContainedPath(directory, relPath);
	if (!contained.ok) return null;

	try {
		const st = await lstat(contained.resolvedPath);
		if (!st.isFile()) return null;

		const fh = await open(contained.resolvedPath, "r");
		try {
			const buf = Buffer.alloc(UNTRACKED_PREVIEW_MAX_BYTES + 1);
			const { bytesRead } = await fh.read(
				buf,
				0,
				UNTRACKED_PREVIEW_MAX_BYTES + 1,
				0,
			);
			if (isBinarySlice(buf, bytesRead)) {
				return null;
			}
			const truncated = bytesRead > UNTRACKED_PREVIEW_MAX_BYTES;
			const content = buf
				.subarray(0, Math.min(bytesRead, UNTRACKED_PREVIEW_MAX_BYTES))
				.toString("utf8");

			const contentLines =
				content.length === 0
					? []
					: content.endsWith("\n")
						? content.slice(0, -1).split("\n")
						: content.split("\n");

			const header = [
				`diff --git a/${relPath} b/${relPath}`,
				"new file mode 100644",
				"--- /dev/null",
				`+++ b/${relPath}`,
			];

			if (contentLines.length === 0) {
				return {
					path: relPath,
					diff: header.join("\n"),
					additions: 0,
					deletions: 0,
					status: "untracked",
				};
			}

			const hunkHeader = `@@ -0,0 +1,${contentLines.length} @@`;
			const addedLines = contentLines.map((l) => `+${l}`);
			if (truncated) {
				addedLines.push("\\ Preview truncated at 64 KiB");
			}

			return {
				path: relPath,
				diff: [...header, hunkHeader, ...addedLines].join("\n"),
				additions: contentLines.length,
				deletions: 0,
				status: "untracked",
			};
		} finally {
			await fh.close();
		}
	} catch {
		return null;
	}
}

// ─── Worktree & Code Review (existing exports) ──────────────────────────────

export async function createCodeWorktree(source: string, root: string) {
	const name = `task-${randomUUID().slice(0, 12)}`;
	const directory = join(root, name);
	const branch = `conduit/${name}`;
	const base = await git(source, "rev-parse", "HEAD");
	await mkdir(root, { recursive: true, mode: 0o700 });
	// Use the committed base and leave all changes in the source checkout alone.
	await git(source, "worktree", "add", "-b", branch, directory, base);
	await writeFile(
		join(root, `${name}.json`),
		JSON.stringify({ base, source }),
		{ mode: 0o600, flag: "wx" },
	);
	return { directory, branch, base };
}

export async function readCodeReview(directory: string, root: string) {
	const [branch, head, subject, upstream] = await Promise.all([
		git(directory, "branch", "--show-current"),
		git(directory, "rev-parse", "HEAD"),
		git(directory, "log", "-1", "--format=%s"),
		git(directory, "rev-parse", "--abbrev-ref", "@{upstream}").catch(() => ""),
	]);
	let base: string | undefined;
	if (
		dirname(directory) === root &&
		/^task-[0-9a-f-]+$/.test(basename(directory))
	) {
		const metadata: unknown = await readFile(
			join(root, `${basename(directory)}.json`),
			"utf8",
		)
			.then(JSON.parse)
			.catch(() => null);
		if (
			metadata &&
			typeof metadata === "object" &&
			"base" in metadata &&
			typeof metadata.base === "string" &&
			/^[0-9a-f]{40,64}$/.test(metadata.base)
		)
			base = metadata.base;
	}
	const [divergence, changed] = await Promise.all([
		upstream
			? git(
					directory,
					"rev-list",
					"--left-right",
					"--count",
					"HEAD...@{upstream}",
				).catch(() => "")
			: "",
		base
			? git(directory, "diff", "--name-status", base, "--").catch(() => "")
			: "",
	]);
	const [ahead, behind] = divergence ? divergence.split(/\s+/).map(Number) : [];
	return {
		directory,
		branch,
		head,
		subject,
		upstream,
		ahead,
		behind,
		base,
		changed,
	};
}

// ─── VCS Status, Diff, and Mutating Operations ──────────────────────────────

export async function isGitRepository(directory: string): Promise<boolean> {
	try {
		const out = await git(directory, "rev-parse", "--is-inside-work-tree");
		return out === "true";
	} catch {
		return false;
	}
}

export interface GitStatusResult {
	branch?: string;
	currentBranch?: string;
	defaultBranch?: string;
	branches: VcsBranchInfo[];
	ahead?: number;
	behind?: number;
	files: VcsFileEntry[];
	stagedFiles: VcsFileEntry[];
	unstagedFiles: VcsFileEntry[];
}

export async function getGitStatus(
	directory: string,
): Promise<GitStatusResult> {
	const [
		branchOut,
		porcelainRaw,
		stagedNumstatRaw,
		unstagedNumstatRaw,
		refsRaw,
		originHeadRaw,
	] = await Promise.all([
		git(directory, "branch", "--show-current").catch(() => ""),
		gitRaw(directory, "status", "--porcelain=v1", "-z", "-uall"),
		gitRaw(directory, "diff", "--cached", "--numstat", "-z").catch(() => ""),
		gitRaw(directory, "diff", "--numstat", "-z").catch(() => ""),
		gitRaw(
			directory,
			"for-each-ref",
			"--format=%(HEAD)%09%(refname:short)%09%(upstream:short)%09%(upstream:track,nobracket)",
			"refs/heads",
		).catch(() => ""),
		git(directory, "symbolic-ref", "--short", "refs/remotes/origin/HEAD").catch(
			() => "",
		),
	]);

	const currentBranch = branchOut || undefined;
	const stagedStats = parseNumstatZ(stagedNumstatRaw);
	const unstagedStats = parseNumstatZ(unstagedNumstatRaw);
	const entries = parsePorcelainZ(porcelainRaw);

	const stagedFiles: VcsFileEntry[] = [];
	const unstagedFiles: VcsFileEntry[] = [];
	const combinedMap = new Map<string, VcsFileEntry>();

	for (const entry of entries) {
		if (entry.x === "?" && entry.y === "?") {
			const item: VcsFileEntry = {
				path: entry.path,
				status: "untracked",
				staged: false,
			};
			unstagedFiles.push(item);
			combinedMap.set(entry.path, item);
			continue;
		}
		if (entry.x === "!" && entry.y === "!") continue;

		if (entry.x !== " " && entry.x !== "?") {
			const st = stagedStats.get(entry.path);
			const item: VcsFileEntry = {
				path: entry.path,
				status: mapPorcelainCode(entry.x),
				staged: true,
				...(st && { additions: st.additions, deletions: st.deletions }),
				...(entry.oldPath !== undefined && { oldPath: entry.oldPath }),
			};
			stagedFiles.push(item);
			combinedMap.set(entry.path, { ...item });
		}

		if (entry.y !== " " && entry.y !== "?") {
			const st = unstagedStats.get(entry.path);
			const item: VcsFileEntry = {
				path: entry.path,
				status: mapPorcelainCode(entry.y),
				staged: false,
				...(st && { additions: st.additions, deletions: st.deletions }),
				...(entry.oldPath !== undefined && { oldPath: entry.oldPath }),
			};
			unstagedFiles.push(item);

			const existing = combinedMap.get(entry.path);
			if (existing) {
				const totalAdd = (existing.additions ?? 0) + (st?.additions ?? 0);
				const totalDel = (existing.deletions ?? 0) + (st?.deletions ?? 0);
				combinedMap.set(entry.path, {
					...existing,
					...(existing.additions !== undefined || st
						? { additions: totalAdd, deletions: totalDel }
						: {}),
				});
			} else {
				combinedMap.set(entry.path, item);
			}
		}
	}

	const branches: VcsBranchInfo[] = [];
	let ahead: number | undefined;
	let behind: number | undefined;

	for (const line of refsRaw.split("\n")) {
		if (!line) continue;
		const [headFlag, name, upstream, track] = line.split("\t");
		if (!name) continue;
		const isCurrent = headFlag === "*" || name === currentBranch;
		const counts = parseTrackCounts(track ?? "");
		const info: VcsBranchInfo = {
			name,
			current: isCurrent,
			...(upstream ? { upstream } : {}),
			...(counts.ahead !== undefined && { ahead: counts.ahead }),
			...(counts.behind !== undefined && { behind: counts.behind }),
		};
		branches.push(info);
		if (isCurrent) {
			ahead = counts.ahead;
			behind = counts.behind;
		}
	}

	if (branches.length === 0 && currentBranch) {
		branches.push({ name: currentBranch, current: true });
	}

	let defaultBranch: string | undefined;
	if (originHeadRaw) {
		defaultBranch = originHeadRaw.replace(/^origin\//, "");
	} else {
		const mainBranch = branches.find(
			(b) => b.name === "main" || b.name === "master",
		);
		if (mainBranch) defaultBranch = mainBranch.name;
	}

	return {
		...(currentBranch !== undefined && {
			branch: currentBranch,
			currentBranch,
		}),
		...(defaultBranch !== undefined && { defaultBranch }),
		branches,
		...(ahead !== undefined && { ahead }),
		...(behind !== undefined && { behind }),
		files: Array.from(combinedMap.values()),
		stagedFiles,
		unstagedFiles,
	};
}

export interface GitDiffOptions {
	mode?: VcsDiffMode;
	base?: string;
	context?: number;
	path?: string;
	allowSensitive?: boolean;
}

export async function getGitDiff(
	directory: string,
	options: GitDiffOptions = {},
): Promise<VcsDiffEntry[]> {
	const mode = options.mode ?? "working";
	const context =
		typeof options.context === "number" && Number.isFinite(options.context)
			? Math.max(0, Math.min(20, Math.trunc(options.context)))
			: 3;
	const allowSensitive =
		options.allowSensitive ??
		process.env["CONDUIT_ALLOW_SENSITIVE_FILES"] === "1";

	let pathFilter: string | undefined;
	if (options.path !== undefined) {
		pathFilter = validateRepoPath(directory, options.path).relativePath;
	}

	const pathArgs = pathFilter ? ["--", pathFilter] : [];

	if (mode === "staged") {
		const raw = await gitRaw(
			directory,
			"diff",
			"--cached",
			`-U${context}`,
			"--no-color",
			...pathArgs,
		);
		return parseMultiFileDiff(raw);
	}

	if (mode === "branch") {
		let baseRef = options.base?.trim();
		if (baseRef) {
			if (baseRef.startsWith("-") || baseRef.includes("\0")) {
				throw new VcsGitError("Invalid base ref.", "VCS_INVALID_REF", 400);
			}
			try {
				await git(directory, "rev-parse", "--verify", `${baseRef}^{commit}`);
			} catch {
				throw new VcsGitError(
					`Base ref "${baseRef}" could not be resolved.`,
					"VCS_INVALID_REF",
					400,
				);
			}
		} else {
			baseRef = "HEAD";
		}
		const raw = await gitRaw(
			directory,
			"diff",
			`-U${context}`,
			"--no-color",
			`${baseRef}...HEAD`,
			...pathArgs,
		).catch(() => "");
		return parseMultiFileDiff(raw);
	}

	if (mode === "committed") {
		const raw = await gitRaw(
			directory,
			"show",
			`-U${context}`,
			"--no-color",
			"--format=",
			"HEAD",
			...pathArgs,
		).catch(() => "");
		return parseMultiFileDiff(raw);
	}

	// "unstaged" or "working"
	let trackedDiffs: VcsDiffEntry[] = [];
	if (mode === "unstaged") {
		const raw = await gitRaw(
			directory,
			"diff",
			`-U${context}`,
			"--no-color",
			...pathArgs,
		).catch(() => "");
		trackedDiffs = parseMultiFileDiff(raw);
	} else {
		// "working": diff against HEAD (or combine staged + unstaged on unborn HEAD)
		if (await hasHeadCommit(directory)) {
			const raw = await gitRaw(
				directory,
				"diff",
				"HEAD",
				`-U${context}`,
				"--no-color",
				...pathArgs,
			).catch(() => "");
			trackedDiffs = parseMultiFileDiff(raw);
		} else {
			const [stagedRaw, unstagedRaw] = await Promise.all([
				gitRaw(
					directory,
					"diff",
					"--cached",
					`-U${context}`,
					"--no-color",
					...pathArgs,
				).catch(() => ""),
				gitRaw(
					directory,
					"diff",
					`-U${context}`,
					"--no-color",
					...pathArgs,
				).catch(() => ""),
			]);
			const byPath = new Map<string, VcsDiffEntry>();
			for (const entry of [
				...parseMultiFileDiff(stagedRaw),
				...parseMultiFileDiff(unstagedRaw),
			]) {
				byPath.set(entry.path, entry);
			}
			trackedDiffs = Array.from(byPath.values());
		}
	}

	// Synthesize unified diffs for untracked files
	const statusRaw = await gitRaw(
		directory,
		"status",
		"--porcelain=v1",
		"-z",
		"-uall",
		...pathArgs,
	).catch(() => "");
	const untrackedPaths = parsePorcelainZ(statusRaw)
		.filter((e) => e.x === "?" && e.y === "?")
		.map((e) => e.path);

	const untrackedDiffs: VcsDiffEntry[] = [];
	for (const rel of untrackedPaths) {
		const entry = await synthesizeUntrackedDiff(directory, rel, allowSensitive);
		if (entry) untrackedDiffs.push(entry);
	}

	return [...trackedDiffs, ...untrackedDiffs];
}

export async function stageFiles(
	directory: string,
	options: { path?: string; all?: boolean },
): Promise<void> {
	if (options.all) {
		await git(directory, "add", "-A");
		return;
	}
	if (!options.path) {
		throw new VcsGitError(
			"Specify a file path or set all: true to stage.",
			"INVALID_REQUEST",
			400,
		);
	}
	const { relativePath } = validateRepoPath(directory, options.path);
	await git(directory, "add", "--", relativePath);
}

export async function unstageFiles(
	directory: string,
	options: { path?: string; all?: boolean },
): Promise<void> {
	if (options.all) {
		try {
			await git(directory, "restore", "--staged", ".");
			return;
		} catch {
			// Fallback for unborn HEAD or older git
		}
		if (await hasHeadCommit(directory)) {
			await git(directory, "reset", "-q", "HEAD", "--", ".");
		} else {
			await git(
				directory,
				"rm",
				"--cached",
				"-r",
				"--ignore-unmatch",
				"-q",
				"--",
				".",
			);
		}
		return;
	}

	if (!options.path) {
		throw new VcsGitError(
			"Specify a file path or set all: true to unstage.",
			"INVALID_REQUEST",
			400,
		);
	}
	const { relativePath } = validateRepoPath(directory, options.path);
	try {
		await git(directory, "restore", "--staged", "--", relativePath);
		return;
	} catch {
		// Fallback for unborn HEAD or older git
	}
	if (await hasHeadCommit(directory)) {
		await git(directory, "reset", "-q", "HEAD", "--", relativePath);
	} else {
		await git(
			directory,
			"rm",
			"--cached",
			"--ignore-unmatch",
			"-q",
			"--",
			relativePath,
		);
	}
}

export async function discardFile(
	directory: string,
	filePath: string,
): Promise<{ discarded: "tracked" | "untracked"; path: string }> {
	const { relativePath } = validateRepoPath(directory, filePath);

	const statusRaw = await gitRaw(
		directory,
		"status",
		"--porcelain=v1",
		"-z",
		"-uall",
		"--",
		relativePath,
	);
	const entries = parsePorcelainZ(statusRaw);
	const exactEntry = entries.find((e) => e.path === relativePath);

	if (exactEntry && exactEntry.x === "?" && exactEntry.y === "?") {
		const contained = resolveContainedPath(directory, filePath);
		if (!contained.ok) {
			throw new VcsGitError(contained.reason, "FORBIDDEN_PATH", 403);
		}
		const st = await lstat(contained.resolvedPath);
		if (!st.isFile() && !st.isSymbolicLink()) {
			throw new VcsGitError(
				"Refusing to discard directory or special file.",
				"VCS_DISCARD_BLOCKED",
				400,
			);
		}
		await unlink(contained.resolvedPath);
		return { discarded: "untracked", path: relativePath };
	}

	// Fail-closed check: if the path on disk is a directory and not a tracked file, refuse
	const existingCheck = resolveContainedPath(directory, filePath);
	if (existingCheck.ok) {
		try {
			const st = await lstat(existingCheck.resolvedPath);
			if (st.isDirectory()) {
				throw new VcsGitError(
					"Refusing to discard directory.",
					"VCS_DISCARD_BLOCKED",
					400,
				);
			}
		} catch (err) {
			if (err instanceof VcsGitError) throw err;
		}
	}

	// Verify file is tracked before running git checkout --
	try {
		await git(directory, "ls-files", "--error-unmatch", "--", relativePath);
	} catch {
		throw new VcsGitError(
			`File "${relativePath}" is not tracked or has no discardable changes.`,
			"VCS_FILE_NOT_FOUND",
			404,
		);
	}

	await git(directory, "checkout", "--", relativePath);
	return { discarded: "tracked", path: relativePath };
}

export async function commitStaged(
	directory: string,
	message: string,
): Promise<{ commitSha: string; message: string }> {
	if (typeof message !== "string" || message.includes("\0")) {
		throw new VcsGitError(
			"Commit message must be a valid string without NUL bytes.",
			"VCS_INVALID_COMMIT_MESSAGE",
			400,
		);
	}
	const trimmed = message.trim();
	if (trimmed.length === 0) {
		throw new VcsGitError(
			"Commit message cannot be empty.",
			"VCS_INVALID_COMMIT_MESSAGE",
			400,
		);
	}
	if (trimmed.length > MAX_COMMIT_MESSAGE_LENGTH) {
		throw new VcsGitError(
			`Commit message exceeds maximum length of ${MAX_COMMIT_MESSAGE_LENGTH} characters.`,
			"VCS_INVALID_COMMIT_MESSAGE",
			400,
		);
	}

	const stagedNames = await git(directory, "diff", "--cached", "--name-only");
	if (!stagedNames) {
		throw new VcsGitError(
			"No staged changes to commit.",
			"VCS_NOTHING_TO_COMMIT",
			400,
		);
	}

	await git(directory, "commit", "-m", trimmed);
	const commitSha = await git(directory, "rev-parse", "HEAD");
	return { commitSha, message: trimmed };
}

export async function switchBranch(
	directory: string,
	branch: string,
): Promise<{ branch: string }> {
	if (typeof branch !== "string" || branch.includes("\0")) {
		throw new VcsGitError("Invalid branch name.", "VCS_INVALID_BRANCH", 400);
	}
	const trimmed = branch.trim();
	if (trimmed.length === 0 || trimmed.startsWith("-")) {
		throw new VcsGitError("Invalid branch name.", "VCS_INVALID_BRANCH", 400);
	}

	try {
		await git(directory, "check-ref-format", "--branch", trimmed);
	} catch {
		throw new VcsGitError(
			`Invalid branch name "${trimmed}".`,
			"VCS_INVALID_BRANCH",
			400,
		);
	}

	// Fail-closed on dirty working trees (never auto-stash)
	const dirty = await gitRaw(
		directory,
		"status",
		"--porcelain=v1",
		"--untracked-files=no",
	);
	if (dirty.trim().length > 0) {
		throw new VcsGitError(
			"Commit or discard uncommitted changes before switching branches.",
			"VCS_DIRTY_WORKTREE",
			409,
		);
	}

	await git(directory, "checkout", trimmed);
	return { branch: trimmed };
}
