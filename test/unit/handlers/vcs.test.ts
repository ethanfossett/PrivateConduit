// ─── VCS Handlers — Unit Tests ───────────────────────────────────────────────
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { HandlerDeps } from "../../../src/lib/handlers/types.js";
import {
	handleGetVcs,
	handleGetVcsDiff,
	handleVcsBranchSwitch,
	handleVcsCommit,
	handleVcsDiscard,
	handleVcsStage,
	handleVcsUnstage,
} from "../../../src/lib/handlers/vcs.js";
import type {
	VcsActionResultMessage,
	VcsDiffMessage,
	VcsInfoMessage,
} from "../../../src/lib/vcs-types.js";
import { createMockHandlerDeps } from "../../helpers/mock-factories.js";

async function initGitRepo(): Promise<{ rootDir: string; repoDir: string }> {
	const rootDir = await mkdtemp(join(tmpdir(), "conduit-vcs-handler-"));
	const repoDir = join(rootDir, "repo");
	execFileSync("git", ["init", "--quiet", "-b", "main", repoDir]);
	execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);
	execFileSync("git", [
		"-C",
		repoDir,
		"config",
		"user.email",
		"test@example.invalid",
	]);
	await writeFile(join(repoDir, "app.ts"), "export const v = 1;\n");
	execFileSync("git", ["-C", repoDir, "add", "app.ts"]);
	execFileSync("git", ["-C", repoDir, "commit", "--quiet", "-m", "Init"]);
	return { rootDir, repoDir };
}

function makeDeps(
	projectDir: string,
	overrides?: {
		client?: Partial<HandlerDeps["client"]>;
		sessionId?: string;
	},
) {
	const sent: Array<{ clientId: string; msg: unknown }> = [];
	const broadcast: unknown[] = [];

	const deps = createMockHandlerDeps({
		config: {
			projectDir,
		} as unknown as HandlerDeps["config"],
		client: {
			getVcs: vi.fn(async () => ({ provider: "mock", branch: "mock-main" })),
			getFileStatus: vi.fn(async () => [
				{ path: "mock.ts", status: "modified", additions: 2, deletions: 1 },
			]),
			getVcsDiff: vi.fn(async () => [
				{
					path: "mock.ts",
					diff: "@@ -1 +1 @@\n-old\n+new",
					additions: 1,
					deletions: 1,
					status: "modified",
				},
			]),
			getSessionDiff: vi.fn(async () => ({ diffs: [] })),
			...overrides?.client,
		} as unknown as HandlerDeps["client"],
		wsHandler: {
			sendTo: (clientId: string, msg: unknown) => {
				sent.push({ clientId, msg });
			},
			broadcast: (msg: unknown) => {
				broadcast.push(msg);
			},
			getClientSession: () => overrides?.sessionId,
		} as unknown as HandlerDeps["wsHandler"],
	});

	return { deps, sent, broadcast };
}

describe("handlers/vcs", () => {
	it("returns authoritative git status + sessionFiles in a git repository", async () => {
		const { rootDir, repoDir } = await initGitRepo();
		try {
			await writeFile(join(repoDir, "app.ts"), "export const v = 2;\n");
			await writeFile(join(repoDir, "extra.ts"), "export const x = 1;\n");

			const { deps, sent } = makeDeps(repoDir, {
				sessionId: "ses_1",
				client: {
					getSessionDiff: vi.fn(async () => ({
						diffs: [{ path: "app.ts", diff: "@@ -1 +1 @@\n-1\n+2" }],
					})),
				},
			});

			await handleGetVcs(deps, "c1", {});

			expect(sent).toHaveLength(1);
			// biome-ignore lint/style/noNonNullAssertion: safe — guarded by length assertion
			const info = sent[0]!.msg as VcsInfoMessage;
			expect(info.type).toBe("vcs_info");
			expect(info.provider).toBe("git");
			expect(info.isGitRepo).toBe(true);
			expect(info.currentBranch).toBe("main");
			expect(info.sessionFiles).toEqual(["app.ts"]);
			expect(info.unstagedFiles?.map((f) => f.path).sort()).toEqual([
				"app.ts",
				"extra.ts",
			]);
			expect(info.stagedFiles).toEqual([]);
		} finally {
			await rm(rootDir, { recursive: true, force: true });
		}
	});

	it("falls back cleanly to OpenCode client in non-git directories (replay fixtures)", async () => {
		const rootDir = await mkdtemp(join(tmpdir(), "conduit-non-git-"));
		const nonGitDir = join(rootDir, "fixture");
		await mkdir(nonGitDir);
		try {
			const { deps, sent } = makeDeps(nonGitDir);

			await handleGetVcs(deps, "c1", {});
			await handleGetVcsDiff(deps, "c1", { mode: "working" });

			expect(sent).toHaveLength(2);
			// biome-ignore lint/style/noNonNullAssertion: safe — guarded by length assertion
			const info = sent[0]!.msg as VcsInfoMessage;
			expect(info.type).toBe("vcs_info");
			expect(info.isGitRepo).toBe(false);
			expect(info.provider).toBe("mock");
			expect(info.branch).toBe("mock-main");
			expect(info.files).toHaveLength(1);

			// biome-ignore lint/style/noNonNullAssertion: safe — guarded by length assertion
			const diffMsg = sent[1]!.msg as VcsDiffMessage;
			expect(diffMsg.type).toBe("vcs_diff");
			expect(diffMsg.diffs).toHaveLength(1);
			expect(diffMsg.diffs[0]?.path).toBe("mock.ts");
		} finally {
			await rm(rootDir, { recursive: true, force: true });
		}
	});

	it("serves session diffs via getSessionDiff with working-diff fallback", async () => {
		const { rootDir, repoDir } = await initGitRepo();
		try {
			await writeFile(join(repoDir, "app.ts"), "export const v = 99;\n");

			// Case 1: getSessionDiff returns patch directly
			const direct = makeDeps(repoDir, {
				sessionId: "ses_direct",
				client: {
					getSessionDiff: vi.fn(async () => ({
						diffs: [
							{
								path: "app.ts",
								diff: "@@ -1 +1 @@\n-export const v = 1;\n+export const v = 99;",
							},
						],
					})),
				},
			});
			await handleGetVcsDiff(direct.deps, "c1", { mode: "session" });
			// biome-ignore lint/style/noNonNullAssertion: safe — guarded by single call
			const directMsg = direct.sent[0]!.msg as VcsDiffMessage;
			expect(directMsg.mode).toBe("session");
			expect(directMsg.diffs).toHaveLength(1);
			expect(directMsg.diffs[0]?.additions).toBe(1);
			expect(directMsg.diffs[0]?.deletions).toBe(1);

			// Case 2: getSessionDiff returns path with empty diff -> falls back to working diff filtered to sessionFiles
			const fallback = makeDeps(repoDir, {
				sessionId: "ses_fallback",
				client: {
					getSessionDiff: vi.fn(async () => ({
						diffs: [{ path: "app.ts", diff: "" }],
					})),
				},
			});
			await handleGetVcsDiff(fallback.deps, "c1", { mode: "session" });
			// biome-ignore lint/style/noNonNullAssertion: safe — guarded by single call
			const fbMsg = fallback.sent[0]!.msg as VcsDiffMessage;
			expect(fbMsg.diffs).toHaveLength(1);
			expect(fbMsg.diffs[0]?.diff).toContain("+export const v = 99;");
		} finally {
			await rm(rootDir, { recursive: true, force: true });
		}
	});

	it("protects sensitive untracked files from leaking raw contents in get_vcs_diff", async () => {
		const { rootDir, repoDir } = await initGitRepo();
		const prevAllow = process.env["CONDUIT_ALLOW_SENSITIVE_FILES"];
		delete process.env["CONDUIT_ALLOW_SENSITIVE_FILES"];
		try {
			await writeFile(join(repoDir, ".env"), "TOP_SECRET_TOKEN=leaked-value\n");
			const { deps, sent } = makeDeps(repoDir);

			await handleGetVcsDiff(deps, "c1", { mode: "unstaged" });

			// biome-ignore lint/style/noNonNullAssertion: safe — guarded by single call
			const msg = sent[0]!.msg as VcsDiffMessage;
			const envEntry = msg.diffs.find((d) => d.path === ".env");
			expect(envEntry).toBeDefined();
			expect(envEntry?.diff).toContain("# Sensitive file preview suppressed");
			expect(envEntry?.diff).not.toContain("leaked-value");
		} finally {
			if (prevAllow !== undefined) {
				process.env["CONDUIT_ALLOW_SENSITIVE_FILES"] = prevAllow;
			}
			await rm(rootDir, { recursive: true, force: true });
		}
	});

	it("rejects path traversal on diff, stage, unstage, and discard", async () => {
		const { rootDir, repoDir } = await initGitRepo();
		try {
			const { deps, sent } = makeDeps(repoDir);

			await handleGetVcsDiff(deps, "c1", {
				mode: "working",
				path: "../../etc/passwd",
			});
			await handleVcsStage(deps, "c1", { path: "../outside.txt" });
			await handleVcsUnstage(deps, "c1", { path: "--cached" });
			await handleVcsDiscard(deps, "c1", { path: "../outside.txt" });

			expect(sent).toHaveLength(4);
			expect(sent[0]?.msg).toMatchObject({
				type: "error",
				code: "FORBIDDEN_PATH",
			});
			expect(sent[1]?.msg).toMatchObject({
				type: "vcs_action_result",
				action: "vcs_stage",
				ok: false,
				code: "FORBIDDEN_PATH",
			});
			expect(sent[2]?.msg).toMatchObject({
				type: "vcs_action_result",
				action: "vcs_unstage",
				ok: false,
				code: "FORBIDDEN_PATH",
			});
			expect(sent[3]?.msg).toMatchObject({
				type: "vcs_action_result",
				action: "vcs_discard",
				ok: false,
				code: "FORBIDDEN_PATH",
			});
		} finally {
			await rm(rootDir, { recursive: true, force: true });
		}
	});

	it("handles stage, unstage, discard, commit, and branch_switch with acks and vcs_info broadcast", async () => {
		const { rootDir, repoDir } = await initGitRepo();
		try {
			execFileSync("git", ["-C", repoDir, "branch", "dev"]);
			await writeFile(join(repoDir, "app.ts"), "export const v = 2;\n");
			await writeFile(join(repoDir, "scratch.ts"), "export const s = 1;\n");

			const { deps, sent, broadcast } = makeDeps(repoDir);

			// Stage app.ts
			await handleVcsStage(deps, "c1", { path: "app.ts" });
			expect(sent.at(-1)?.msg).toMatchObject({
				type: "vcs_action_result",
				action: "vcs_stage",
				ok: true,
			});
			expect(broadcast.at(-1)).toMatchObject({
				type: "vcs_info",
				stagedFiles: [expect.objectContaining({ path: "app.ts" })],
			});

			// Unstage app.ts
			await handleVcsUnstage(deps, "c1", { path: "app.ts" });
			expect(sent.at(-1)?.msg).toMatchObject({
				type: "vcs_action_result",
				action: "vcs_unstage",
				ok: true,
			});

			// Discard untracked scratch.ts
			await handleVcsDiscard(deps, "c1", { path: "scratch.ts" });
			expect(sent.at(-1)?.msg).toMatchObject({
				type: "vcs_action_result",
				action: "vcs_discard",
				ok: true,
			});

			// Branch switch fails while app.ts has uncommitted tracked changes
			await handleVcsBranchSwitch(deps, "c1", { branch: "dev" });
			expect(sent.at(-1)?.msg).toMatchObject({
				type: "vcs_action_result",
				action: "vcs_branch_switch",
				ok: false,
				code: "VCS_DIRTY_WORKTREE",
			});

			// Stage and commit app.ts
			await handleVcsStage(deps, "c1", { path: "app.ts" });
			await handleVcsCommit(deps, "c1", { message: "Bump v to 2" });
			const commitAck = sent.at(-1)?.msg as VcsActionResultMessage;
			expect(commitAck.ok).toBe(true);
			expect(commitAck.action).toBe("vcs_commit");
			expect(commitAck.commitSha).toMatch(/^[0-9a-f]{40}$/);

			// Branch switch now succeeds on clean tree
			await handleVcsBranchSwitch(deps, "c1", { branch: "dev" });
			expect(sent.at(-1)?.msg).toMatchObject({
				type: "vcs_action_result",
				action: "vcs_branch_switch",
				ok: true,
				branch: "dev",
			});
			expect(broadcast.at(-1)).toMatchObject({
				type: "vcs_info",
				currentBranch: "dev",
			});
			expect(await readFile(join(repoDir, "app.ts"), "utf8")).toBe(
				"export const v = 1;\n",
			);
		} finally {
			await rm(rootDir, { recursive: true, force: true });
		}
	});
});
