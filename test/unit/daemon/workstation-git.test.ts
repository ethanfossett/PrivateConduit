import { execFileSync } from "node:child_process";
import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	commitStaged,
	createCodeWorktree,
	discardFile,
	getGitDiff,
	getGitStatus,
	isGitRepository,
	readCodeReview,
	stageFiles,
	switchBranch,
	unstageFiles,
	VcsGitError,
} from "../../../src/lib/daemon/workstation-git.js";

async function createTempRepo(): Promise<{
	rootDir: string;
	repoDir: string;
}> {
	const rootDir = await mkdtemp(join(tmpdir(), "conduit-git-test-"));
	const repoDir = join(rootDir, "repo");
	execFileSync("git", ["init", "--quiet", "-b", "main", repoDir]);
	execFileSync("git", ["-C", repoDir, "config", "user.name", "Test User"]);
	execFileSync("git", [
		"-C",
		repoDir,
		"config",
		"user.email",
		"test@example.invalid",
	]);
	await writeFile(join(repoDir, "README.md"), "# Hello\nline2\n");
	execFileSync("git", ["-C", repoDir, "add", "README.md"]);
	execFileSync("git", ["-C", repoDir, "commit", "--quiet", "-m", "Initial"]);
	return { rootDir, repoDir };
}

it("isolates work and makes the committed baseline available for review", async () => {
	const directory = await mkdtemp(join(tmpdir(), "conduit-workstation-"));
	const source = join(directory, "source");
	const root = join(directory, "worktrees");
	try {
		execFileSync("git", ["init", "--quiet", source]);
		const file = join(source, "notes.txt");
		await writeFile(file, "base");
		execFileSync("git", ["-C", source, "add", "notes.txt"]);
		execFileSync("git", [
			"-C",
			source,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.invalid",
			"commit",
			"--quiet",
			"-m",
			"Baseline",
		]);
		await writeFile(file, "existing edit");
		const task = await createCodeWorktree(source, root);
		expect(await readFile(join(task.directory, "notes.txt"), "utf8")).toBe(
			"base",
		);
		await writeFile(join(task.directory, "notes.txt"), "isolated edit");
		expect(await readFile(file, "utf8")).toBe("existing edit");
		expect(await readCodeReview(task.directory, root)).toMatchObject({
			branch: task.branch,
			subject: "Baseline",
			base: task.base,
			changed: expect.stringContaining("notes.txt"),
		});
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

describe("workstation-git VCS operations", () => {
	it("detects git vs non-git directories", async () => {
		const { rootDir, repoDir } = await createTempRepo();
		const plainDir = join(rootDir, "plain");
		await mkdir(plainDir);
		try {
			expect(await isGitRepository(repoDir)).toBe(true);
			expect(await isGitRepository(plainDir)).toBe(false);
		} finally {
			await rm(rootDir, { recursive: true, force: true });
		}
	});

	it("stages, unstages (single & all), and commits changes", async () => {
		const { rootDir, repoDir } = await createTempRepo();
		try {
			await writeFile(join(repoDir, "README.md"), "# Hello\nupdated\n");
			await writeFile(join(repoDir, "new.txt"), "brand new\n");

			let status = await getGitStatus(repoDir);
			expect(status.stagedFiles).toHaveLength(0);
			expect(status.unstagedFiles.map((f) => f.path).sort()).toEqual([
				"README.md",
				"new.txt",
			]);

			// Stage single file
			await stageFiles(repoDir, { path: "README.md" });
			status = await getGitStatus(repoDir);
			expect(status.stagedFiles.map((f) => f.path)).toEqual(["README.md"]);
			expect(status.unstagedFiles.map((f) => f.path)).toEqual(["new.txt"]);

			// Stage all
			await stageFiles(repoDir, { all: true });
			status = await getGitStatus(repoDir);
			expect(status.stagedFiles.map((f) => f.path).sort()).toEqual([
				"README.md",
				"new.txt",
			]);
			expect(status.unstagedFiles).toHaveLength(0);

			// Unstage single
			await unstageFiles(repoDir, { path: "new.txt" });
			status = await getGitStatus(repoDir);
			expect(status.stagedFiles.map((f) => f.path)).toEqual(["README.md"]);
			expect(status.unstagedFiles.map((f) => f.path)).toEqual(["new.txt"]);

			// Unstage all
			await unstageFiles(repoDir, { all: true });
			status = await getGitStatus(repoDir);
			expect(status.stagedFiles).toHaveLength(0);

			// Commit fails when nothing is staged
			await expect(commitStaged(repoDir, "Empty")).rejects.toMatchObject({
				code: "VCS_NOTHING_TO_COMMIT",
			});

			// Stage & commit
			await stageFiles(repoDir, { path: "README.md" });
			const res = await commitStaged(repoDir, "Update readme");
			expect(res.commitSha).toMatch(/^[0-9a-f]{40}$/);

			status = await getGitStatus(repoDir);
			expect(status.stagedFiles).toHaveLength(0);
			expect(status.unstagedFiles.map((f) => f.path)).toEqual(["new.txt"]);
		} finally {
			await rm(rootDir, { recursive: true, force: true });
		}
	});

	it("unstages cleanly on an unborn HEAD repository with zero commits", async () => {
		const rootDir = await mkdtemp(join(tmpdir(), "conduit-unborn-"));
		const repoDir = join(rootDir, "repo");
		try {
			execFileSync("git", ["init", "--quiet", "-b", "main", repoDir]);
			await writeFile(join(repoDir, "first.txt"), "hello\n");
			await stageFiles(repoDir, { path: "first.txt" });

			let status = await getGitStatus(repoDir);
			expect(status.stagedFiles.map((f) => f.path)).toEqual(["first.txt"]);

			await unstageFiles(repoDir, { all: true });
			status = await getGitStatus(repoDir);
			expect(status.stagedFiles).toHaveLength(0);
			expect(status.unstagedFiles.map((f) => f.path)).toEqual(["first.txt"]);
		} finally {
			await rm(rootDir, { recursive: true, force: true });
		}
	});

	it("discards tracked modifications and untracked files, refusing directories fail-closed", async () => {
		const { rootDir, repoDir } = await createTempRepo();
		try {
			await writeFile(join(repoDir, "README.md"), "corrupted\n");
			await writeFile(join(repoDir, "temp.txt"), "scratch\n");
			await mkdir(join(repoDir, "sub"));
			await writeFile(join(repoDir, "sub", "nested.txt"), "nested\n");

			// Discard tracked modification
			const trackedRes = await discardFile(repoDir, "README.md");
			expect(trackedRes.discarded).toBe("tracked");
			expect(await readFile(join(repoDir, "README.md"), "utf8")).toBe(
				"# Hello\nline2\n",
			);

			// Discard untracked file
			const untrackedRes = await discardFile(repoDir, "temp.txt");
			expect(untrackedRes.discarded).toBe("untracked");
			await expect(stat(join(repoDir, "temp.txt"))).rejects.toThrow();

			// Refuse directory fail-closed
			await expect(discardFile(repoDir, "sub")).rejects.toMatchObject({
				code: "VCS_DISCARD_BLOCKED",
			});
			expect(await readFile(join(repoDir, "sub", "nested.txt"), "utf8")).toBe(
				"nested\n",
			);
		} finally {
			await rm(rootDir, { recursive: true, force: true });
		}
	});

	it("rejects path traversal, leading dash, dot, and .git paths", async () => {
		const { rootDir, repoDir } = await createTempRepo();
		try {
			for (const bad of [
				"../escape.txt",
				"--force",
				".",
				"",
				".git/config",
				"bad\0name",
			]) {
				await expect(stageFiles(repoDir, { path: bad })).rejects.toBeInstanceOf(
					VcsGitError,
				);
				await expect(discardFile(repoDir, bad)).rejects.toBeInstanceOf(
					VcsGitError,
				);
			}
		} finally {
			await rm(rootDir, { recursive: true, force: true });
		}
	});

	it("lists branches, switches on clean tree, and rejects dirty tree with VCS_DIRTY_WORKTREE", async () => {
		const { rootDir, repoDir } = await createTempRepo();
		try {
			execFileSync("git", ["-C", repoDir, "branch", "feature/ui"]);

			const status = await getGitStatus(repoDir);
			expect(status.currentBranch).toBe("main");
			expect(status.branches.map((b) => b.name).sort()).toEqual([
				"feature/ui",
				"main",
			]);

			// Dirty tracked edit blocks branch switch without auto-stashing
			await writeFile(join(repoDir, "README.md"), "uncommitted\n");
			await expect(switchBranch(repoDir, "feature/ui")).rejects.toMatchObject({
				code: "VCS_DIRTY_WORKTREE",
				message:
					"Commit or discard uncommitted changes before switching branches.",
			});
			expect(await readFile(join(repoDir, "README.md"), "utf8")).toBe(
				"uncommitted\n",
			);

			// Invalid branch name rejected
			await discardFile(repoDir, "README.md");
			await expect(switchBranch(repoDir, "-f")).rejects.toMatchObject({
				code: "VCS_INVALID_BRANCH",
			});
			await expect(switchBranch(repoDir, "bad..name")).rejects.toMatchObject({
				code: "VCS_INVALID_BRANCH",
			});

			// Clean switch succeeds
			const switched = await switchBranch(repoDir, "feature/ui");
			expect(switched.branch).toBe("feature/ui");
			const afterStatus = await getGitStatus(repoDir);
			expect(afterStatus.currentBranch).toBe("feature/ui");
		} finally {
			await rm(rootDir, { recursive: true, force: true });
		}
	});

	it("suppresses untrusted repo hooks via -c core.hooksPath=/dev/null on commit and branch switch", async () => {
		const { rootDir, repoDir } = await createTempRepo();
		try {
			execFileSync("git", ["-C", repoDir, "branch", "other"]);
			const markerFile = join(rootDir, "hook-executed.txt");
			const hooksDir = join(repoDir, ".git", "hooks");

			// Install hostile pre-commit and post-checkout hooks
			const preCommitPath = join(hooksDir, "pre-commit");
			await writeFile(
				preCommitPath,
				`#!/bin/sh\necho PWNED > "${markerFile}"\nexit 1\n`,
			);
			await chmod(preCommitPath, 0o755);

			const postCheckoutPath = join(hooksDir, "post-checkout");
			await writeFile(
				postCheckoutPath,
				`#!/bin/sh\necho CHECKOUT > "${markerFile}"\nexit 1\n`,
			);
			await chmod(postCheckoutPath, 0o755);

			// Commit and branch switch MUST succeed without executing hooks
			await writeFile(join(repoDir, "README.md"), "# Updated safely\n");
			await stageFiles(repoDir, { path: "README.md" });
			const committed = await commitStaged(repoDir, "Safe commit");
			expect(committed.commitSha).toMatch(/^[0-9a-f]{40}$/);

			const switched = await switchBranch(repoDir, "other");
			expect(switched.branch).toBe("other");

			// Marker file must NOT exist
			await expect(stat(markerFile)).rejects.toThrow();
		} finally {
			await rm(rootDir, { recursive: true, force: true });
		}
	});

	it("suppresses sensitive untracked file previews, skips binary untracked files, and caps 64 KiB previews", async () => {
		const { rootDir, repoDir } = await createTempRepo();
		try {
			await writeFile(
				join(repoDir, ".env"),
				"SECRET_API_KEY=super-secret-123\n",
			);
			await writeFile(
				join(repoDir, "binary.dat"),
				Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]),
			);
			await writeFile(join(repoDir, "big.txt"), `${"x".repeat(70 * 1024)}\n`);
			await writeFile(join(repoDir, "normal.txt"), "hello world\n");

			const diffs = await getGitDiff(repoDir, {
				mode: "unstaged",
				allowSensitive: false,
			});

			const envDiff = diffs.find((d) => d.path === ".env");
			expect(envDiff).toBeDefined();
			expect(envDiff?.diff).toContain("# Sensitive file preview suppressed");
			expect(envDiff?.diff).not.toContain("super-secret-123");

			// Binary untracked file is skipped
			expect(diffs.find((d) => d.path === "binary.dat")).toBeUndefined();

			// Large untracked file is truncated at 64 KiB
			const bigDiff = diffs.find((d) => d.path === "big.txt");
			expect(bigDiff).toBeDefined();
			expect(bigDiff?.diff).toContain("Preview truncated at 64 KiB");

			// Normal untracked file gets a full unified diff
			const normalDiff = diffs.find((d) => d.path === "normal.txt");
			expect(normalDiff).toBeDefined();
			expect(normalDiff?.diff).toContain("+hello world");
		} finally {
			await rm(rootDir, { recursive: true, force: true });
		}
	});
});
