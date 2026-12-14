import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import {
	createServer,
	request as httpRequest,
	type IncomingMessage,
	type Server,
} from "node:http";
import type https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveLibraryAgent } from "../../../src/lib/agents/library.js";
import { AuthManager, hashPin } from "../../../src/lib/auth.js";
import type { DaemonConfig } from "../../../src/lib/daemon/config-persistence.js";
import { Daemon } from "../../../src/lib/daemon/daemon.js";
import {
	ConfigSaveQueue,
	resolveAndValidateProjectPath,
} from "../../../src/lib/daemon/daemon-config-store.js";
import {
	createCodeWorktree,
	discardFile,
	getGitDiff,
	getGitStatus,
	parseMultiFileDiff,
	removeManagedWorktree,
	stageFiles,
} from "../../../src/lib/daemon/workstation-git.js";
import { mergeProjectOverlay } from "../../../src/lib/handlers/project-overlay.js";
import {
	buildScrubbedSpawnEnv,
	validateInstanceEnv,
} from "../../../src/lib/instance/instance-manager.js";
import {
	detectAllInstancesSandboxPosture,
	detectInstanceSandboxPosture,
	inspectPidSandboxPosture,
} from "../../../src/lib/instance/sandbox-posture.js";
import { NOTIFICATION_HISTORY_TTL_MS } from "../../../src/lib/notification-content.js";
import { RequestRouter } from "../../../src/lib/server/http-router.js";
import {
	BodyTooLargeError,
	getClientIp,
	readRawBody,
} from "../../../src/lib/server/http-utils.js";
import {
	isGitInternalPath,
	isHardBlockedPath,
	isSensitiveFilePath,
} from "../../../src/lib/server/path-containment.js";
import {
	createPinnedHttpsAgent,
	isPrivateOrReservedIp,
	MAX_PUSH_ENDPOINT_LENGTH,
	MAX_PUSH_SUBSCRIPTIONS,
	PushNotificationManager,
	validatePushEndpoint,
	type WebPushModule,
} from "../../../src/lib/server/push.js";

const tempDirs: string[] = [];
function makeTmpDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function createGitRepo(prefix = "sec-git-"): {
	rootDir: string;
	repoDir: string;
} {
	const rootDir = makeTmpDir(prefix);
	const repoDir = join(rootDir, "repo");
	mkdirSync(repoDir, { recursive: true });
	execFileSync("git", ["init", "-b", "main", repoDir]);
	execFileSync("git", ["-C", repoDir, "config", "user.name", "Test User"]);
	execFileSync("git", [
		"-C",
		repoDir,
		"config",
		"user.email",
		"test@example.com",
	]);
	writeFileSync(join(repoDir, "README.md"), "# Initial\n");
	execFileSync("git", ["-C", repoDir, "add", "README.md"]);
	execFileSync("git", ["-C", repoDir, "commit", "-m", "initial"]);
	return { rootDir, repoDir };
}

// ─── C1: Sandbox Posture & Deployment Template ──────────────────────────────

describe("C1: Sandbox posture inspection and systemd template", () => {
	it("configures testing systemd unit to launch deploy/code/run-opencode.sh without secrets or hostnames", () => {
		const unit = readFileSync(
			join(
				process.cwd(),
				"deploy/privateconduit/privateconduit-testing-opencode.service",
			),
			"utf8",
		);
		expect(unit).toContain("deploy/code/run-opencode.sh");
		expect(unit).not.toMatch(/ExecStart=.*opencode\s+serve/);
		expect(unit).not.toContain(".ts.net");

		const launcher = readFileSync(
			join(process.cwd(), "deploy/code/run-opencode.sh"),
			"utf8",
		);
		expect(launcher).toContain("CONDUIT_SANDBOX_NO_NET");
		expect(launcher).toMatch(/loopback/i);
	});

	it("inspects /proc/<pid> runtime markers rather than blindly reading relay process.env", () => {
		const procRoot = makeTmpDir("fake-proc-");

		// PID 101: sandboxed bwrap child with CONDUIT_SANDBOX=bwrap & CONDUIT_SANDBOX_NO_NET=1
		mkdirSync(join(procRoot, "101"), { recursive: true });
		writeFileSync(
			join(procRoot, "101", "environ"),
			"PATH=/usr/bin\0CONDUIT_SANDBOX=bwrap\0CONDUIT_SANDBOX_NO_NET=1\0",
		);
		writeFileSync(
			join(procRoot, "101", "status"),
			"Name:\topencode\nPPid:\t100\nNSpid:\t101\t2\n",
		);

		// PID 202: unsandboxed host opencode process
		mkdirSync(join(procRoot, "202"), { recursive: true });
		writeFileSync(
			join(procRoot, "202", "environ"),
			"PATH=/usr/bin\0HOME=/home/user\0",
		);
		writeFileSync(
			join(procRoot, "202", "status"),
			"Name:\topencode\nPPid:\t1\nNSpid:\t202\n",
		);

		// PID 303: host-side socat bridge for run-opencode.sh --unshare-net
		mkdirSync(join(procRoot, "303"), { recursive: true });
		writeFileSync(join(procRoot, "303", "comm"), "socat\n");
		writeFileSync(
			join(procRoot, "303", "cmdline"),
			"socat\0TCP4-LISTEN:4097,bind=127.0.0.1\0UNIX-CONNECT:/tmp/conduit-code-abc123/code.sock\0",
		);

		// PID 404: child of bwrap ancestor (no environ marker, detected via PPid -> bwrap)
		mkdirSync(join(procRoot, "400"), { recursive: true });
		writeFileSync(join(procRoot, "400", "comm"), "bwrap\n");
		writeFileSync(
			join(procRoot, "400", "cmdline"),
			"/usr/bin/bwrap\0--unshare-pid\0--unshare-net\0/usr/local/bin/opencode\0",
		);
		mkdirSync(join(procRoot, "404"), { recursive: true });
		writeFileSync(join(procRoot, "404", "environ"), "PATH=/usr/bin\0");
		writeFileSync(
			join(procRoot, "404", "status"),
			"Name:\topencode\nPPid:\t400\nNSpid:\t404\t1\n",
		);

		expect(inspectPidSandboxPosture(101, { procRoot })).toEqual({
			sandboxed: true,
			sandboxMode: "bwrap",
			networkIsolated: true,
			source: "process",
			pid: 101,
		});

		expect(inspectPidSandboxPosture(202, { procRoot })).toEqual({
			sandboxed: false,
			sandboxMode: "host",
			networkIsolated: false,
			source: "process",
			pid: 202,
		});

		expect(inspectPidSandboxPosture(303, { procRoot })).toEqual({
			sandboxed: true,
			sandboxMode: "bwrap",
			networkIsolated: true,
			source: "process",
			pid: 303,
		});

		expect(inspectPidSandboxPosture(404, { procRoot })).toEqual({
			sandboxed: true,
			sandboxMode: "bwrap",
			networkIsolated: true,
			source: "process",
			pid: 404,
		});

		// Unreadable / nonexistent PID -> unknown, not host env
		expect(inspectPidSandboxPosture(999999, { procRoot })).toEqual({
			sandboxed: false,
			sandboxMode: "host",
			networkIsolated: false,
			source: "unknown",
			pid: 999999,
		});

		// Remote URL returns unknown without inspecting local PIDs
		expect(
			detectInstanceSandboxPosture(
				{
					id: "remote",
					port: 4096,
					managed: false,
					url: "https://remote.example:4096",
				},
				{ procRoot },
			),
		).toMatchObject({
			sandboxed: false,
			sandboxMode: "host",
			source: "unknown",
		});

		// Aggregate across mixed instances fails closed while preserving per-instance map
		const mixed = detectAllInstancesSandboxPosture(
			[
				{ id: "sand", port: 4097, managed: true, status: "healthy", pid: 101 },
				{ id: "host", port: 4096, managed: true, status: "healthy", pid: 202 },
			],
			{ procRoot },
		);
		expect(mixed.sandboxed).toBe(false);
		expect(mixed.sandboxMode).toBe("host");
		expect(mixed.source).toBe("process");
		expect(mixed.instances?.["sand"]?.sandboxed).toBe(true);
		expect(mixed.instances?.["host"]?.sandboxed).toBe(false);

		// Aggregate when all active instances are sandboxed reports sandboxed=true
		const allSandboxed = detectAllInstancesSandboxPosture(
			[
				{ id: "s1", port: 4097, managed: true, status: "healthy", pid: 101 },
				{ id: "s2", port: 4098, managed: true, status: "healthy", pid: 303 },
			],
			{ procRoot },
		);
		expect(allSandboxed.sandboxed).toBe(true);
		expect(allSandboxed.sandboxMode).toBe("bwrap");
		expect(allSandboxed.networkIsolated).toBe(true);
	});
});

// ─── C2, H3, M8, M9: workstation-git.ts Hardening ───────────────────────────

describe("C2/H3/M8/M9: workstation-git hardening", () => {
	it("C2: neutralizes malicious .git/config fsmonitor, diff.external, and textconv drivers", async () => {
		const { rootDir, repoDir } = createGitRepo("git-c2-");
		const marker = join(rootDir, "pwned.txt");
		const exploit = `sh -c 'echo PWNED >> "${marker}"'`;

		execFileSync("git", ["-C", repoDir, "config", "core.fsmonitor", exploit]);
		execFileSync("git", ["-C", repoDir, "config", "diff.external", exploit]);
		execFileSync("git", [
			"-C",
			repoDir,
			"config",
			"diff.evil.textconv",
			exploit,
		]);
		writeFileSync(join(repoDir, ".gitattributes"), "*.md diff=evil\n");
		writeFileSync(join(repoDir, "README.md"), "# Modified content\n");

		const status = await getGitStatus(repoDir);
		expect(status.files.some((f) => f.path === "README.md")).toBe(true);

		const workingDiff = await getGitDiff(repoDir, { mode: "working" });
		expect(workingDiff.some((d) => d.path === "README.md")).toBe(true);

		const unstagedDiff = await getGitDiff(repoDir, { mode: "unstaged" });
		expect(unstagedDiff.some((d) => d.path === "README.md")).toBe(true);

		await stageFiles(repoDir, { path: "README.md" });
		const stagedDiff = await getGitDiff(repoDir, { mode: "staged" });
		expect(stagedDiff.some((d) => d.path === "README.md")).toBe(true);

		const committedDiff = await getGitDiff(repoDir, { mode: "committed" });
		expect(committedDiff.length).toBeGreaterThan(0);

		expect(existsSync(marker)).toBe(false);
	});

	it("H3: redacts tracked sensitive files across staged, unstaged, working, branch, and committed diff modes", async () => {
		const { repoDir } = createGitRepo("git-h3-");
		writeFileSync(join(repoDir, ".env"), "API_KEY=initial-secret-111\n");
		execFileSync("git", ["-C", repoDir, "add", ".env"]);
		execFileSync("git", ["-C", repoDir, "commit", "-m", "add tracked env"]);
		execFileSync("git", ["-C", repoDir, "checkout", "-b", "feature"]);

		writeFileSync(join(repoDir, ".env"), "API_KEY=committed-secret-222\n");
		execFileSync("git", ["-C", repoDir, "add", ".env"]);
		execFileSync("git", ["-C", repoDir, "commit", "-m", "update env"]);

		// Stage a change and also make an unstaged change
		writeFileSync(join(repoDir, ".env"), "API_KEY=staged-secret-333\n");
		await stageFiles(repoDir, { path: ".env" });
		writeFileSync(join(repoDir, ".env"), "API_KEY=unstaged-secret-444\n");

		for (const opts of [
			{ mode: "staged" as const },
			{ mode: "unstaged" as const },
			{ mode: "working" as const },
			{ mode: "branch" as const, base: "main" },
			{ mode: "committed" as const },
		]) {
			const diffs = await getGitDiff(repoDir, {
				...opts,
				allowSensitive: false,
			});
			const envEntry = diffs.find((d) => d.path === ".env");
			expect(envEntry, `mode=${opts.mode}`).toBeDefined();
			expect(envEntry?.diff, `mode=${opts.mode}`).toContain(
				"# Sensitive file diff suppressed",
			);
			expect(envEntry?.diff, `mode=${opts.mode}`).not.toContain("secret-");
			expect(envEntry?.additions).toBe(0);
			expect(envEntry?.deletions).toBe(0);
		}

		// Opt-in allowSensitive reveals the diff
		const allowed = await getGitDiff(repoDir, {
			mode: "staged",
			allowSensitive: true,
		});
		expect(allowed.find((d) => d.path === ".env")?.diff).toContain(
			"staged-secret-333",
		);
	});

	it("M8: parseMultiFileDiff stops parsing file headers once inside a hunk", () => {
		const crafted = [
			"diff --git a/notes.md b/notes.md",
			"index 1111111..2222222 100644",
			"--- a/notes.md",
			"+++ b/notes.md",
			"@@ -1,2 +1,5 @@",
			" context line",
			"+++ b/spoofed-path.txt",
			"+rename to evil.txt",
			"+new file mode 100644",
			"-deleted file mode 100644",
		].join("\n");

		const entries = parseMultiFileDiff(crafted);
		expect(entries).toHaveLength(1);
		expect(entries[0]?.path).toBe("notes.md");
		expect(entries[0]?.status).toBe("modified");
		expect(entries[0]?.additions).toBe(3);
		expect(entries[0]?.deletions).toBe(1);
	});

	it("M8: surfaces maxBuffer truncation cleanly as VcsGitError instead of returning empty diffs", async () => {
		const { repoDir } = createGitRepo("git-maxbuf-");
		writeFileSync(join(repoDir, "README.md"), `${"A".repeat(10_000)}\n`);

		await expect(
			getGitDiff(repoDir, { mode: "working", maxBuffer: 512 }),
		).rejects.toMatchObject({
			name: "VcsGitError",
			code: "VCS_DIFF_TRUNCATED",
			statusCode: 413,
		});
	});

	it("M8: blocks discardFile from unlinking untracked sensitive files and serializes concurrent mutations", async () => {
		const { repoDir } = createGitRepo("git-discard-");
		const envPath = join(repoDir, ".env");
		writeFileSync(envPath, "SECRET=keep-me\n");

		await expect(discardFile(repoDir, ".env")).rejects.toMatchObject({
			code: "SENSITIVE_FILE_BLOCKED",
			statusCode: 403,
		});
		expect(existsSync(envPath)).toBe(true);

		// Concurrent staging mutations should serialize cleanly without index.lock failure
		writeFileSync(join(repoDir, "a.txt"), "a\n");
		writeFileSync(join(repoDir, "b.txt"), "b\n");
		writeFileSync(join(repoDir, "c.txt"), "c\n");
		await Promise.all([
			stageFiles(repoDir, { path: "a.txt" }),
			stageFiles(repoDir, { path: "b.txt" }),
			stageFiles(repoDir, { path: "c.txt" }),
		]);
		const st = await getGitStatus(repoDir);
		expect(st.stagedFiles.map((f) => f.path).sort()).toEqual([
			"a.txt",
			"b.txt",
			"c.txt",
		]);
	});

	it("M9: removeManagedWorktree cleans up worktree, metadata, and branch; daemon.removeProject triggers it", async () => {
		const { rootDir, repoDir } = createGitRepo("git-wt-");
		const configDir = join(rootDir, "cfg");
		const worktreesRoot = join(configDir, "worktrees");

		const wt = await createCodeWorktree(repoDir, worktreesRoot);
		expect(existsSync(wt.directory)).toBe(true);

		// Non-managed directory is ignored
		expect(await removeManagedWorktree(repoDir, worktreesRoot)).toBe(false);
		expect(existsSync(repoDir)).toBe(true);

		// Daemon.removeProject cleans up managed worktree
		const daemon = new Daemon({
			port: 0,
			configDir,
			socketPath: join(configDir, "relay.sock"),
			pidPath: join(configDir, "daemon.pid"),
			logPath: join(configDir, "daemon.log"),
			smartDefault: false,
		});
		const project = await daemon.addProject(wt.directory);
		await daemon.removeProject(project.slug);

		expect(existsSync(wt.directory)).toBe(false);
		const branches = execFileSync("git", ["-C", repoDir, "branch"], {
			encoding: "utf8",
		});
		expect(branches).not.toContain(wt.branch);
	});
});

// ─── M2: Path Containment Classifiers ───────────────────────────────────────

describe("M2: Expanded path-containment classifiers", () => {
	it("isSensitiveFilePath blocks .git hooks/credentials, .envrc, tfvars, kubeconfig, and service-account JSONs", () => {
		for (const sensitive of [
			".git/hooks/pre-commit",
			"sub/.git/hooks/post-checkout",
			".git/config",
			".git/credentials",
			".git-credentials",
			".envrc",
			"infra/prod.tfvars",
			"infra/dev.tfvars.json",
			"kubeconfig",
			"clusters/kubeconfig.yaml",
			"prod.kubeconfig",
			"service-account.json",
			"gcp/service-account-prod.json",
		]) {
			expect(isSensitiveFilePath(sensitive), sensitive).toBe(true);
		}

		for (const safe of [
			".gitignore",
			".github/workflows/ci.yml",
			"src/kubeconfig-parser.ts",
			"src/service-account.ts",
		]) {
			expect(isSensitiveFilePath(safe), safe).toBe(false);
		}
	});

	it("isGitInternalPath blocks .git and .git/** without false positives", () => {
		expect(isGitInternalPath(".git")).toBe(true);
		expect(isGitInternalPath(".git/")).toBe(true);
		expect(isGitInternalPath(".git/config")).toBe(true);
		expect(isGitInternalPath(".git/hooks/pre-commit")).toBe(true);
		expect(isGitInternalPath("packages/a/.git/HEAD")).toBe(true);
		expect(isGitInternalPath(".gitignore")).toBe(false);
		expect(isGitInternalPath(".github/workflows/test.yml")).toBe(false);
		expect(isGitInternalPath("src/git.ts")).toBe(false);
	});

	it("isHardBlockedPath blocks ~/.local/state/privateconduit*, ~/.config/gh, and ~/.config/gcloud", () => {
		const fakeHome = "/home/tester";
		expect(
			isHardBlockedPath("/home/tester/.local/state/privateconduit", fakeHome),
		).toBe(true);
		expect(
			isHardBlockedPath(
				"/home/tester/.local/state/privateconduit-testing/chats",
				fakeHome,
			),
		).toBe(true);
		expect(isHardBlockedPath("/home/tester/.config/gh", fakeHome)).toBe(true);
		expect(
			isHardBlockedPath("/home/tester/.config/gcloud/credentials.db", fakeHome),
		).toBe(true);
		expect(isHardBlockedPath("/home/tester/Projects/my-app", fakeHome)).toBe(
			false,
		);
	});
});

// ─── H5 & L4: daemon-config-store.ts ────────────────────────────────────────

describe("H5/L4: Project workspace enforcement and ConfigSaveQueue", () => {
	it("H5: resolveAndValidateProjectPath enforces workspace roots unconditionally when CONDUIT_ALLOWED_ROOTS is unset", () => {
		const prev = process.env["CONDUIT_ALLOWED_ROOTS"];
		delete process.env["CONDUIT_ALLOWED_ROOTS"];
		try {
			const cfgDir = makeTmpDir("cfg-h5-");
			const outsideDir = makeTmpDir("outside-ws-");
			expect(() =>
				resolveAndValidateProjectPath(outsideDir, cfgDir, []),
			).toThrow(/outside allowed workspace roots|No allowed workspace roots/i);

			// Managed worktree under <configDir>/worktrees remains allowed
			const wtDir = join(cfgDir, "worktrees", "task-123456");
			mkdirSync(wtDir, { recursive: true });
			expect(resolveAndValidateProjectPath(wtDir, cfgDir, [])).toBe(wtDir);
		} finally {
			if (prev === undefined) delete process.env["CONDUIT_ALLOWED_ROOTS"];
			else process.env["CONDUIT_ALLOWED_ROOTS"] = prev;
		}
	});

	it("L4: ConfigSaveQueue coalesced re-save invokes the LATEST (buildConfig, configDir) arguments", async () => {
		let releaseFirst!: () => void;
		const firstGate = new Promise<void>((r) => {
			releaseFirst = r;
		});
		const saved: Array<{ port: number; configDir: string }> = [];

		const queue = new ConfigSaveQueue(async (cfg, configDir) => {
			saved.push({ port: cfg.port, configDir });
			if (saved.length === 1) {
				await firstGate;
			}
		});

		const makeCfg = (port: number): DaemonConfig => ({
			pid: 1,
			port,
			pinHash: null,
			tls: false,
			debug: false,
			keepAwake: false,
			dangerouslySkipPermissions: false,
			projects: [],
		});

		queue.scheduleConfigSave(() => makeCfg(1001), "/dir/first");
		queue.scheduleConfigSave(() => makeCfg(1002), "/dir/second");
		queue.scheduleConfigSave(() => makeCfg(1003), "/dir/third");

		releaseFirst();
		await queue.flushConfigSave();

		expect(saved).toEqual([
			{ port: 1001, configDir: "/dir/first" },
			{ port: 1003, configDir: "/dir/third" },
		]);
	});
});

// ─── M3: Instance Manager Env Filtering ─────────────────────────────────────

describe("M3: Instance env blocklist and spawn env allowlist", () => {
	it("blocks GIT_*, XDG_*, OPENSSL_*, and OPENCODE_SERVER_* in validateInstanceEnv", () => {
		for (const key of [
			"GIT_CONFIG_COUNT",
			"GIT_CONFIG_KEY_0",
			"GIT_CONFIG_VALUE_0",
			"GIT_CONFIG_PARAMETERS",
			"GIT_EXTERNAL_DIFF",
			"XDG_STATE_HOME",
			"XDG_CACHE_HOME",
			"OPENSSL_CONF",
			"OPENCODE_SERVER_PASSWORD",
			"OPENCODE_SERVER_USERNAME",
		]) {
			expect(() => validateInstanceEnv({ [key]: "bad" }), key).toThrow(
				/blocked/i,
			);
		}
	});

	it("uses strict allowlist in buildScrubbedSpawnEnv", () => {
		const env = buildScrubbedSpawnEnv(
			{
				PATH: "/usr/bin",
				HOME: "/home/u",
				USER: "u",
				LANG: "C.UTF-8",
				LC_CTYPE: "C.UTF-8",
				TERM: "xterm",
				TMPDIR: "/tmp",
				SSL_CERT_DIR: "/etc/ssl/certs",
				CONDUIT_SANDBOX: "bwrap",
				CONDUIT_SANDBOX_NO_NET: "1",
				GITHUB_TOKEN: "ghp_secret",
				RANDOM_VAR: "nope",
			},
			{ ALLOWED_OVERRIDE: "yes" },
		);
		expect(env["PATH"]).toBe("/usr/bin");
		expect(env["LC_CTYPE"]).toBe("C.UTF-8");
		expect(env["SSL_CERT_DIR"]).toBe("/etc/ssl/certs");
		expect(env["CONDUIT_SANDBOX_NO_NET"]).toBe("1");
		expect(env["ALLOWED_OVERRIDE"]).toBe("yes");
		expect(env["GITHUB_TOKEN"]).toBeUndefined();
		expect(env["RANDOM_VAR"]).toBeUndefined();
	});
});

// ─── H1, M1, M11, L1, L3: HTTP Utils, Origin, Auth & Router ─────────────────

describe("H1/M1/M11/L1: Proxy trust, global PIN backoff, cookie revocation, logout, and readRawBody", () => {
	it("H1: getClientIp ignores X-Forwarded-For on loopback unless CONDUIT_TRUST_PROXY=1 / trustProxy", () => {
		const req = {
			headers: { "x-forwarded-for": "203.0.113.55" },
			socket: { remoteAddress: "127.0.0.1" },
		} as unknown as IncomingMessage;

		expect(getClientIp(req, { env: {} })).toBe("127.0.0.1");
		expect(getClientIp(req, { env: { CONDUIT_TRUST_PROXY: "1" } })).toBe(
			"203.0.113.55",
		);
		expect(getClientIp(req, { trustProxy: true, env: {} })).toBe(
			"203.0.113.55",
		);
	});

	it("H1: AuthManager applies global IP-independent exponential backoff across rotating IPs", () => {
		let now = 1_000_000;
		const auth = new AuthManager({
			maxAttempts: 5,
			globalBackoffThreshold: 4,
			globalBackoffBaseMs: 5_000,
			now: () => now,
			statePath: join(makeTmpDir("auth-global-"), "auth-cookies.json"),
		});
		auth.setPin("123456");

		// 3 failures from distinct IPs — below global threshold (4)
		expect(auth.authenticate("000000", "10.0.0.1")).toEqual({ ok: false });
		expect(auth.authenticate("000000", "10.0.0.2")).toEqual({ ok: false });
		expect(auth.authenticate("000000", "10.0.0.3")).toEqual({ ok: false });

		// 4th failure from another IP triggers 5s global backoff
		const hit4 = auth.authenticate("000000", "10.0.0.4");
		expect(hit4).toEqual({ ok: false, locked: true, retryAfter: 5 });

		// Fresh IP is also blocked during global backoff even with correct PIN
		const blockedFresh = auth.authenticate("123456", "10.0.0.99");
		expect(blockedFresh).toEqual({ ok: false, locked: true, retryAfter: 5 });

		// Advance past 5s backoff -> 5th failure triggers 10s exponential backoff
		now += 5_001;
		const hit5 = auth.authenticate("000000", "10.0.0.5");
		expect(hit5).toEqual({ ok: false, locked: true, retryAfter: 10 });

		// Advance past 10s -> valid PIN succeeds and resets global counter
		now += 10_001;
		const success = auth.authenticate("123456", "10.0.0.6");
		expect(success.ok).toBe(true);
	});

	it("M1/L3: setPin and setPinHash revoke all active cookies and persist mode 0o600 / dir 0o700", () => {
		const dir = join(makeTmpDir("auth-revoke-"), "nested-cfg");
		const statePath = join(dir, "auth-cookies.json");
		const auth = new AuthManager({ statePath, now: () => 1_000_000 });
		auth.setPin("1234");
		const login1 = auth.authenticate("1234", "127.0.0.1");
		expect(login1.ok).toBe(true);
		const cookie1 = login1.cookie ?? "";
		expect(auth.validateCookie(cookie1)).toBe(true);
		expect(statSync(dir).mode & 0o777).toBe(0o700);
		expect(statSync(statePath).mode & 0o777).toBe(0o600);

		// Rotating PIN via setPin revokes all active cookies and rewrites auth-cookies.json
		auth.setPin("5678");
		expect(auth.validateCookie(cookie1)).toBe(false);
		expect(JSON.parse(readFileSync(statePath, "utf8"))).toEqual({});
		expect(statSync(statePath).mode & 0o777).toBe(0o600);

		// Login again, then rotate via setPinHash -> revokes again
		const login2 = auth.authenticate("5678", "127.0.0.1");
		const cookie2 = login2.cookie ?? "";
		expect(auth.validateCookie(cookie2)).toBe(true);

		auth.setPinHash(hashPin("9012"));
		expect(auth.validateCookie(cookie2)).toBe(false);
		expect(JSON.parse(readFileSync(statePath, "utf8"))).toEqual({});
	});

	it("M1/H1/L1: POST /api/auth/logout revokes cookie, clears Set-Cookie, and router rejects DNS-rebinding Host", async () => {
		const tmp = makeTmpDir("router-logout-");
		writeFileSync(join(tmp, "index.html"), "<html>ok</html>");
		const auth = new AuthManager({ statePath: join(tmp, "auth.json") });
		auth.setPin("2468");
		const router = new RequestRouter({
			auth,
			staticDir: tmp,
			getProjects: () => [],
			port: 0,
			isTls: false,
		});

		const server: Server = createServer((req, res) => {
			void router.handleRequest(req, res);
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const addr = server.address();
		const port = typeof addr === "object" && addr ? addr.port : 0;
		const baseUrl = `http://127.0.0.1:${port}`;

		try {
			// Login
			const loginRes = await fetch(`${baseUrl}/auth`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ pin: "2468" }),
			});
			expect(loginRes.status).toBe(200);
			const rawSetCookie = loginRes.headers.get("set-cookie") ?? "";
			const cookiePair = rawSetCookie.split(";")[0] ?? "";
			expect(cookiePair).toMatch(/^relay_session=/);

			// Authenticated status works
			const statusBefore = await fetch(`${baseUrl}/api/auth/status`, {
				headers: { Cookie: cookiePair },
			});
			expect(await statusBefore.json()).toEqual({
				hasPin: true,
				authenticated: true,
			});

			// Browser logout without custom CSRF header -> 403
			const csrfBlocked = await fetch(`${baseUrl}/api/auth/logout`, {
				method: "POST",
				headers: {
					Cookie: cookiePair,
					Origin: baseUrl,
					"Sec-Fetch-Site": "same-origin",
				},
			});
			expect(csrfBlocked.status).toBe(403);

			// Browser logout with x-conduit-chat: 1 succeeds and clears cookie
			const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
				method: "POST",
				headers: {
					Cookie: cookiePair,
					Origin: baseUrl,
					"Sec-Fetch-Site": "same-origin",
					"X-Conduit-Chat": "1",
				},
			});
			expect(logoutRes.status).toBe(200);
			expect(await logoutRes.json()).toEqual({ ok: true });
			const clearedCookie = logoutRes.headers.get("set-cookie") ?? "";
			expect(clearedCookie).toContain("Max-Age=0");
			expect(clearedCookie).toContain("HttpOnly");
			expect(clearedCookie).toContain("SameSite=Strict");

			// Previously valid cookie is now revoked
			const statusAfter = await fetch(`${baseUrl}/api/auth/status`, {
				headers: { Cookie: cookiePair },
			});
			expect(await statusAfter.json()).toEqual({
				hasPin: true,
				authenticated: false,
			});

			// DNS rebinding attempt via crafted Host header is rejected with 403
			const rebindStatus = await new Promise<number>((resolve, reject) => {
				const r = httpRequest(
					{
						host: "127.0.0.1",
						port,
						path: "/api/auth/status",
						method: "GET",
						headers: { Host: `evil.example:${port}` },
					},
					(res) => {
						res.resume();
						resolve(res.statusCode ?? 0);
					},
				);
				r.on("error", reject);
				r.end();
			});
			expect(rebindStatus).toBe(403);
		} finally {
			await new Promise<void>((r) => server.close(() => r()));
		}
	});

	it("M11: readRawBody throws BodyTooLargeError on oversized Content-Length and chunked streams", async () => {
		// Content-Length rejection
		const req1 = Object.assign(new EventEmitter(), {
			headers: { "content-length": "2048" },
			pause: vi.fn(),
			destroy: vi.fn(),
		}) as unknown as IncomingMessage;
		await expect(readRawBody(req1, 1024)).rejects.toBeInstanceOf(
			BodyTooLargeError,
		);

		// Chunked stream rejection
		const req2 = Object.assign(new EventEmitter(), {
			headers: {},
			pause: vi.fn(),
			destroy: vi.fn(),
		}) as unknown as IncomingMessage;
		const p = readRawBody(req2, 10);
		req2.emit("data", Buffer.from("123456"));
		req2.emit("data", Buffer.from("789012"));
		await expect(p).rejects.toMatchObject({
			name: "BodyTooLargeError",
			code: "BODY_TOO_LARGE",
			statusCode: 413,
			maxBytes: 10,
		});
	});
});

// ─── H2, M6, L2: Web Push SSRF Pinning, Bounds & History TTL ────────────────

describe("H2/M6/L2: Web Push SSRF pinning, port 443, IPv6 transition blocks, cap & history TTL", () => {
	it("H2: blocks NAT64, 6to4, and Teredo IPv6 transition prefixes", () => {
		expect(isPrivateOrReservedIp("64:ff9b::127.0.0.1")).toBe(true);
		expect(isPrivateOrReservedIp("64:ff9b::8.8.8.8")).toBe(true);
		expect(isPrivateOrReservedIp("64:ff9b:1::1")).toBe(true);
		expect(isPrivateOrReservedIp("2002:7f00:0001::1")).toBe(true);
		expect(
			isPrivateOrReservedIp("2001:0000:4136:e378:8000:63bf:3fff:fdd2"),
		).toBe(true);
	});

	it("H2/M6: restricts push endpoints to port 443 and length <= 2048", async () => {
		const publicLookup = async () => [{ address: "142.250.190.46", family: 4 }];
		expect(
			(
				await validatePushEndpoint(
					"https://fcm.googleapis.com:443/fcm/send/ok",
					publicLookup,
				)
			).ok,
		).toBe(true);
		expect(
			(
				await validatePushEndpoint(
					"https://fcm.googleapis.com:8443/fcm/send/nope",
					publicLookup,
				)
			).ok,
		).toBe(false);
		expect(
			(await validatePushEndpoint("https://8.8.8.8:8080/push", publicLookup))
				.ok,
		).toBe(false);
		expect(
			(
				await validatePushEndpoint(
					`https://fcm.googleapis.com/${"a".repeat(MAX_PUSH_ENDPOINT_LENGTH)}`,
					publicLookup,
				)
			).ok,
		).toBe(false);
	});

	it("H2: pins outbound https.Agent lookup to validated IP and re-validates before retry", async () => {
		// Direct agent lookup verification
		const agent = createPinnedHttpsAgent(
			"fcm.googleapis.com",
			"142.250.190.46",
			4,
		);
		const lookupFn = (
			agent as unknown as {
				options: {
					lookup: (
						host: string,
						opts: { all?: boolean },
						cb: (err: Error | null, addr: unknown, fam?: number) => void,
					) => void;
				};
			}
		).options.lookup;

		const singleResult = await new Promise<{
			addr: unknown;
			fam?: number | undefined;
		}>((resolve, reject) => {
			lookupFn("fcm.googleapis.com", {}, (err, addr, fam) => {
				if (err) reject(err);
				else resolve({ addr, fam });
			});
		});
		expect(singleResult).toEqual({ addr: "142.250.190.46", fam: 4 });

		const allResult = await new Promise<unknown>((resolve, reject) => {
			lookupFn("fcm.googleapis.com", { all: true }, (err, addrs) => {
				if (err) reject(err);
				else resolve(addrs);
			});
		});
		expect(allResult).toEqual([{ address: "142.250.190.46", family: 4 }]);

		await expect(
			new Promise((resolve, reject) => {
				lookupFn("evil.example", {}, (err, addr) => {
					if (err) reject(err);
					else resolve(addr);
				});
			}),
		).rejects.toThrow(/unexpected/i);
		agent.destroy();

		// Delivery passes pinned agent and re-validates on retry (blocking DNS rebinding)
		let lookupCount = 0;
		const rebindingLookup = async () => {
			lookupCount++;
			return lookupCount === 1
				? [{ address: "142.250.190.46", family: 4 }]
				: [{ address: "127.0.0.1", family: 4 }];
		};
		const sendNotification = vi.fn(
			async (
				_sub: unknown,
				_payload: string,
				opts?: { agent?: https.Agent },
			) => {
				expect(opts?.agent).toBeDefined();
				const err = new Error("gateway unavailable") as Error & {
					statusCode: number;
				};
				err.statusCode = 503;
				throw err;
			},
		);
		const mockWp: WebPushModule = {
			generateVAPIDKeys: () => ({ publicKey: "pub", privateKey: "priv" }),
			sendNotification,
		};
		const mgr = new PushNotificationManager({
			configDir: makeTmpDir("push-pin-"),
			_webpush: mockWp,
			dnsLookup: rebindingLookup,
		});
		await mgr.init();
		mgr.addSubscription("dev1", {
			endpoint: "https://fcm.googleapis.com/fcm/send/rebind",
		});

		const delivered = await mgr.sendTo("dev1", {
			type: "delivery_check",
			title: "t",
			body: "b",
		});
		expect(delivered).toBe(false);
		// Second attempt must have been blocked by re-validation before calling webpush again!
		expect(lookupCount).toBe(2);
		expect(sendNotification).toHaveBeenCalledTimes(1);
	});

	it("M6: caps stored subscriptions at 32 with LRU eviction", async () => {
		const mockWp: WebPushModule = {
			generateVAPIDKeys: () => ({ publicKey: "pub", privateKey: "priv" }),
			sendNotification: vi.fn(async () => ({ statusCode: 201 })),
		};
		const capDir = makeTmpDir("push-cap-");
		const mgr = new PushNotificationManager({
			configDir: capDir,
			_webpush: mockWp,
		});
		await mgr.init();

		for (let i = 0; i < MAX_PUSH_SUBSCRIPTIONS + 3; i++) {
			mgr.addSubscription(`sub-${i}`, {
				endpoint: `https://fcm.googleapis.com/fcm/send/${i}`,
			});
		}
		expect(mgr.getSubscriptionCount()).toBe(MAX_PUSH_SUBSCRIPTIONS);

		// Re-adding sub-3 refreshes its recency so sub-4 is evicted next
		mgr.addSubscription("sub-3", {
			endpoint: "https://fcm.googleapis.com/fcm/send/3-refreshed",
		});
		mgr.addSubscription("sub-new", {
			endpoint: "https://fcm.googleapis.com/fcm/send/new",
		});
		expect(mgr.getSubscriptionCount()).toBe(MAX_PUSH_SUBSCRIPTIONS);
		const saved = JSON.parse(
			readFileSync(join(capDir, "push-subs.json"), "utf8"),
		) as { subs: Array<{ clientId: string }> };
		const ids = saved.subs.map((s) => s.clientId);
		expect(ids).toContain("sub-3");
		expect(ids).toContain("sub-new");
		expect(ids).not.toContain("sub-0");
		expect(ids).not.toContain("sub-4");
	});

	it("L2: purges notification-history.json entries older than 14 days on init and read", async () => {
		const cfgDir = makeTmpDir("push-ttl-");
		let now = 2_000_000_000_000;
		const oldTime = now - NOTIFICATION_HISTORY_TTL_MS - 1_000;
		const freshTime = now - 60_000;

		writeFileSync(
			join(cfgDir, "notification-history.json"),
			JSON.stringify([
				{
					id: "old",
					createdAt: oldTime,
					title: "Old",
					body: "Expired",
					href: "/",
				},
				{
					id: "fresh",
					createdAt: freshTime,
					title: "Fresh",
					body: "Active",
					href: "/",
				},
			]),
		);

		const mockWp: WebPushModule = {
			generateVAPIDKeys: () => ({ publicKey: "pub", privateKey: "priv" }),
			sendNotification: vi.fn(async () => ({ statusCode: 201 })),
		};
		const mgr = new PushNotificationManager({
			configDir: cfgDir,
			_webpush: mockWp,
			now: () => now,
		});
		await mgr.init();

		expect(mgr.listNotifications().map((n) => n.id)).toEqual(["fresh"]);

		// Advance clock past TTL -> fresh entry is also pruned on listNotifications()
		now += NOTIFICATION_HISTORY_TTL_MS + 1;
		expect(mgr.listNotifications()).toEqual([]);
	});
});

// ─── L3: Explicit 0o600/0o700 File & Dir Modes ──────────────────────────────

describe("L3: Explicit 0o600/0o700 permissions on agent library and project overlay", () => {
	it("saveLibraryAgent writes agents dir with 0o700 and agent file with 0o600", async () => {
		const cfgDir = makeTmpDir("agents-mode-");
		const ok = await saveLibraryAgent(cfgDir, "reviewer", {
			description: "Code reviewer",
			prompt: "Review carefully",
		});
		expect(ok).toBe(true);
		expect(statSync(join(cfgDir, "agents")).mode & 0o777).toBe(0o700);
		expect(statSync(join(cfgDir, "agents", "reviewer.json")).mode & 0o777).toBe(
			0o600,
		);
	});

	it("mergeProjectOverlay writes .opencode dir with 0o700 and opencode.json with 0o600", async () => {
		const projDir = makeTmpDir("overlay-mode-");
		await mergeProjectOverlay(projDir, { model: "local/qwen" });
		expect(statSync(join(projDir, ".opencode")).mode & 0o777).toBe(0o700);
		expect(
			statSync(join(projDir, ".opencode", "opencode.json")).mode & 0o777,
		).toBe(0o600);
	});
});
