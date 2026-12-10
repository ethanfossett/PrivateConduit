import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	getAllowedWorkspaceRoots,
	isHardBlockedPath,
	isPathAllowedForBrowsing,
	isSensitiveFilePath,
	isValidSessionId,
	resolveContainedPath,
	validatePromptFileUri,
	validateWorkspaceDirectory,
} from "../../../src/lib/server/path-containment.js";

let sandbox: string;
let fakeHome: string;
let projectsRoot: string;
let projectDir: string;

beforeEach(() => {
	sandbox = realpathSync(mkdtempSync(join(tmpdir(), "conduit-contain-")));
	fakeHome = join(sandbox, "home");
	projectsRoot = join(fakeHome, "Projects");
	projectDir = join(projectsRoot, "demo");
	mkdirSync(join(projectDir, "src"), { recursive: true });
	writeFileSync(join(projectDir, "src", "index.ts"), "export const x = 1;\n");
	writeFileSync(join(projectDir, ".env"), "SECRET=123\n");
	writeFileSync(join(projectDir, ".env.example"), "SECRET=\n");
});

afterEach(() => {
	rmSync(sandbox, { recursive: true, force: true });
});

describe("isHardBlockedPath", () => {
	it("blocks empty strings, NUL bytes, /, and $HOME itself", () => {
		expect(isHardBlockedPath("", fakeHome)).toBe(true);
		expect(isHardBlockedPath("/tmp/a\0b", fakeHome)).toBe(true);
		expect(isHardBlockedPath("/", fakeHome)).toBe(true);
		expect(isHardBlockedPath(fakeHome, fakeHome)).toBe(true);
		expect(isHardBlockedPath("~", fakeHome)).toBe(true);
	});

	it("blocks sensitive system directories and their descendants", () => {
		for (const p of [
			"/etc",
			"/etc/passwd",
			"/proc",
			"/proc/1/environ",
			"/sys",
			"/sys/kernel",
			"/dev",
			"/dev/null",
			"/root",
			"/root/.bashrc",
			"/boot",
			"/boot/grub",
			"/var/run",
			"/var/run/docker.sock",
			"/run",
			"/run/systemd",
		]) {
			expect(isHardBlockedPath(p, fakeHome), p).toBe(true);
		}
	});

	it("blocks sensitive home subtrees and their descendants", () => {
		for (const sub of [
			".ssh",
			".ssh/id_rsa",
			".aws",
			".aws/credentials",
			".gnupg",
			".kube",
			".kube/config",
			".config/privateconduit",
			".config/privateconduit/daemon.json",
			".local/share/opencode",
			".local/share/opencode/auth.json",
			".conduit",
			".docker",
			".docker/config.json",
			".netrc",
			".npmrc",
			".pypirc",
		]) {
			expect(isHardBlockedPath(join(fakeHome, sub), fakeHome), sub).toBe(true);
			expect(isHardBlockedPath(`~/${sub}`, fakeHome), `~/${sub}`).toBe(true);
		}
	});

	it("allows normal workspace paths and avoids sibling-prefix false positives", () => {
		expect(isHardBlockedPath(projectsRoot, fakeHome)).toBe(false);
		expect(isHardBlockedPath(projectDir, fakeHome)).toBe(false);
		expect(isHardBlockedPath("/etcetera/app", fakeHome)).toBe(false);
		expect(isHardBlockedPath(join(fakeHome, ".ssh-tools"), fakeHome)).toBe(
			false,
		);
	});
});

describe("getAllowedWorkspaceRoots", () => {
	it("uses CONDUIT_ALLOWED_ROOTS exclusively when set, filtering blocked paths", () => {
		const custom = join(sandbox, "custom-work");
		mkdirSync(custom, { recursive: true });
		const env = {
			CONDUIT_ALLOWED_ROOTS: [
				custom,
				"/etc",
				"~/.ssh",
				custom,
				"~/Projects",
			].join(delimiter),
		};

		const roots = getAllowedWorkspaceRoots(
			[join(sandbox, "ignored-registered")],
			env,
			fakeHome,
		);
		expect(roots).toEqual([custom, projectsRoot]);
	});

	it("unions registeredDirs with existing standard workspace roots under homeDir", () => {
		const extra = join(sandbox, "extra-repo");
		mkdirSync(extra, { recursive: true });
		const codeDir = join(fakeHome, "Code");
		mkdirSync(codeDir, { recursive: true });

		const roots = getAllowedWorkspaceRoots(
			[extra, "/etc", extra],
			{},
			fakeHome,
		);
		expect(roots).toEqual([extra, projectsRoot, codeDir]);
	});

	it("returns empty array on fresh host with no standard roots and no registered dirs", () => {
		const freshHome = join(sandbox, "fresh-home");
		mkdirSync(freshHome, { recursive: true });
		expect(getAllowedWorkspaceRoots([], {}, freshHome)).toEqual([]);
	});
});

describe("validateWorkspaceDirectory", () => {
	it("accepts directories inside allowed workspace roots and expands tilde", () => {
		const res = validateWorkspaceDirectory("~/Projects/demo", {
			env: {},
			homeDir: fakeHome,
			mustExist: true,
		});
		expect(res).toEqual({ ok: true, resolvedPath: projectDir });
	});

	it("rejects empty, NUL, hard-blocked, and out-of-allowlist directories", () => {
		expect(
			validateWorkspaceDirectory("", { env: {}, homeDir: fakeHome }).ok,
		).toBe(false);
		expect(
			validateWorkspaceDirectory(`${projectDir}\0`, {
				env: {},
				homeDir: fakeHome,
			}).ok,
		).toBe(false);
		expect(
			validateWorkspaceDirectory("/etc", { env: {}, homeDir: fakeHome }).ok,
		).toBe(false);
		expect(
			validateWorkspaceDirectory(fakeHome, { env: {}, homeDir: fakeHome }).ok,
		).toBe(false);
		expect(
			validateWorkspaceDirectory(join(sandbox, "outside"), {
				env: {},
				homeDir: fakeHome,
			}).ok,
		).toBe(false);
	});

	it("fails closed when no allowed workspace roots exist", () => {
		const freshHome = join(sandbox, "fresh-home-2");
		const dir = join(freshHome, "random");
		mkdirSync(dir, { recursive: true });
		const res = validateWorkspaceDirectory(dir, {
			registeredDirs: [],
			env: {},
			homeDir: freshHome,
		});
		expect(res.ok).toBe(false);
	});

	it("enforces mustExist and rejects files", () => {
		expect(
			validateWorkspaceDirectory(join(projectsRoot, "does-not-exist"), {
				env: {},
				homeDir: fakeHome,
				mustExist: true,
			}).ok,
		).toBe(false);

		expect(
			validateWorkspaceDirectory(join(projectDir, "src", "index.ts"), {
				env: {},
				homeDir: fakeHome,
				mustExist: true,
			}).ok,
		).toBe(false);
	});

	it("blocks symlinks escaping allowed workspace roots", () => {
		const outside = join(sandbox, "secret-outside");
		mkdirSync(outside, { recursive: true });
		const escapeLink = join(projectsRoot, "escape-link");
		symlinkSync(outside, escapeLink);

		const res = validateWorkspaceDirectory(escapeLink, {
			env: {},
			homeDir: fakeHome,
		});
		expect(res.ok).toBe(false);
	});
});

describe("isPathAllowedForBrowsing", () => {
	it("allows browsing inside an allowed root", () => {
		const res = isPathAllowedForBrowsing(projectsRoot, {
			env: {},
			homeDir: fakeHome,
		});
		expect(res).toEqual({ allowed: true, ancestorOfRoots: [] });
	});

	it("returns ancestorOfRoots for $HOME without allowing direct readdir", () => {
		const res = isPathAllowedForBrowsing(fakeHome, {
			env: {},
			homeDir: fakeHome,
		});
		expect(res.allowed).toBe(false);
		expect(res.ancestorOfRoots).toEqual([projectsRoot]);
	});

	it("returns disallowed and empty ancestorOfRoots for /etc, ~/.ssh, and NUL", () => {
		expect(
			isPathAllowedForBrowsing("/etc", { env: {}, homeDir: fakeHome }),
		).toEqual({ allowed: false, ancestorOfRoots: [] });
		expect(
			isPathAllowedForBrowsing(join(fakeHome, ".ssh"), {
				env: {},
				homeDir: fakeHome,
			}),
		).toEqual({ allowed: false, ancestorOfRoots: [] });
		expect(
			isPathAllowedForBrowsing(`${projectsRoot}\0`, {
				env: {},
				homeDir: fakeHome,
			}),
		).toEqual({ allowed: false, ancestorOfRoots: [] });
	});
});

describe("resolveContainedPath", () => {
	it("resolves valid relative paths and project root '.'", () => {
		expect(resolveContainedPath(projectDir, ".")).toEqual({
			ok: true,
			resolvedPath: projectDir,
			relativePath: ".",
		});
		expect(resolveContainedPath(projectDir, "src/index.ts")).toEqual({
			ok: true,
			resolvedPath: join(projectDir, "src", "index.ts"),
			relativePath: "src/index.ts",
		});
	});

	it("blocks traversal, sibling-prefix bypass, NUL bytes, and empty paths", () => {
		const sibling = `${projectDir}-secret`;
		mkdirSync(sibling, { recursive: true });
		writeFileSync(join(sibling, "leak.txt"), "top secret");

		expect(resolveContainedPath(projectDir, "").ok).toBe(false);
		expect(resolveContainedPath(projectDir, "src/\0index.ts").ok).toBe(false);
		expect(resolveContainedPath(projectDir, "../demo-secret/leak.txt").ok).toBe(
			false,
		);
		expect(resolveContainedPath(projectDir, "../../etc/passwd").ok).toBe(false);
		expect(resolveContainedPath(projectDir, "/etc/passwd").ok).toBe(false);
	});

	it("blocks symlink escapes and symlinked parent escapes on save (allowMissing)", () => {
		const outside = join(sandbox, "outside-dir");
		mkdirSync(outside, { recursive: true });
		const outsideFile = join(outside, "secret.txt");
		writeFileSync(outsideFile, "secret");

		// Direct file symlink escape
		symlinkSync(outsideFile, join(projectDir, "link.txt"));
		expect(resolveContainedPath(projectDir, "link.txt").ok).toBe(false);

		// Symlinked directory parent escape for a non-existent file (save_file)
		symlinkSync(outside, join(projectDir, "linked-dir"));
		expect(
			resolveContainedPath(projectDir, "linked-dir/new.txt", {
				allowMissing: true,
			}).ok,
		).toBe(false);

		// Dangling symlink pointing outside project
		symlinkSync(
			join(outside, "dangling-target.txt"),
			join(projectDir, "dangling.txt"),
		);
		expect(
			resolveContainedPath(projectDir, "dangling.txt", {
				allowMissing: true,
			}).ok,
		).toBe(false);

		// Valid new file inside project with allowMissing: true
		const validNew = resolveContainedPath(projectDir, "src/new-file.ts", {
			allowMissing: true,
		});
		expect(validNew).toEqual({
			ok: true,
			resolvedPath: join(projectDir, "src", "new-file.ts"),
			relativePath: "src/new-file.ts",
		});

		// Missing file without allowMissing fails when projectDir exists
		expect(resolveContainedPath(projectDir, "src/does-not-exist.ts").ok).toBe(
			false,
		);
	});

	it("supports mock non-existent projectDir lexically while still blocking traversal", () => {
		expect(
			resolveContainedPath("/mock/nonexistent/proj", "src/app.ts"),
		).toEqual({
			ok: true,
			resolvedPath: "/mock/nonexistent/proj/src/app.ts",
			relativePath: "src/app.ts",
		});
		expect(
			resolveContainedPath("/mock/nonexistent/proj", "../other/app.ts").ok,
		).toBe(false);
	});
});

describe("isSensitiveFilePath", () => {
	it("blocks secret, key, credential, and dotenv files", () => {
		for (const sensitive of [
			".env",
			".env.local",
			".env.production",
			"config/.env.staging",
			"cert.pem",
			"ssl/private.key",
			"bundle.p12",
			"client.pfx",
			"trust.jks",
			"release.keystore",
			"id_rsa",
			"id_rsa.pub",
			"id_ed25519",
			"id_ed25519.bak",
			".git/config",
			"/repo/.git/config",
			".npmrc",
			".pypirc",
			".netrc",
			"htpasswd",
			".htpasswd",
			"credentials.json",
			"aws-credentials",
			"secrets.yaml",
			"secrets.yml",
			"config/app-secret.toml",
			".secrets",
		]) {
			expect(isSensitiveFilePath(sensitive), sensitive).toBe(true);
		}
	});

	it("allows safe templates and regular source code without false positives", () => {
		for (const safe of [
			".env.example",
			".env.sample",
			".env.template",
			"src/secret-scanner.ts",
			"src/credential-handler.ts",
			"src/lib/handlers/credentials.ts",
			"src/lib/frontend/CredentialsPanel.svelte",
			"test/unit/secret.test.ts",
			"README.md",
			"package.json",
			"tsconfig.json",
		]) {
			expect(isSensitiveFilePath(safe), safe).toBe(false);
		}
	});
});

describe("validatePromptFileUri", () => {
	it("allows valid data: URIs and contained non-sensitive file: URIs", () => {
		expect(
			validatePromptFileUri("data:text/plain;base64,aGk=", projectDir).ok,
		).toBe(true);

		const fileUri = pathToFileURL(join(projectDir, "src", "index.ts")).href;
		expect(validatePromptFileUri(fileUri, projectDir)).toEqual({
			ok: true,
			uri: fileUri,
		});
	});

	it("rejects out-of-root file:, sensitive file:, non-file/data schemes, oversized data:, and NUL", () => {
		expect(
			validatePromptFileUri(pathToFileURL("/etc/passwd").href, projectDir).ok,
		).toBe(false);
		expect(
			validatePromptFileUri(
				pathToFileURL(join(projectDir, ".env")).href,
				projectDir,
			).ok,
		).toBe(false);
		expect(
			validatePromptFileUri("https://example.com/a.png", projectDir).ok,
		).toBe(false);
		expect(validatePromptFileUri("http://127.0.0.1/a.txt", projectDir).ok).toBe(
			false,
		);
		expect(validatePromptFileUri("javascript:alert(1)", projectDir).ok).toBe(
			false,
		);
		expect(validatePromptFileUri("ftp://host/file", projectDir).ok).toBe(false);
		expect(
			validatePromptFileUri("file://evil.com/share/a.txt", projectDir).ok,
		).toBe(false);
		expect(
			validatePromptFileUri("data:text/plain;base64,abc\0def", projectDir).ok,
		).toBe(false);
		expect(
			validatePromptFileUri(
				`data:text/plain;base64,${"A".repeat(20 * 1024 * 1024 + 1)}`,
				projectDir,
			).ok,
		).toBe(false);
	});
});

describe("isValidSessionId", () => {
	it("accepts well-formed session IDs", () => {
		for (const id of ["s1", "session-1", "ses_abc123", "A.b_c-9"]) {
			expect(isValidSessionId(id), id).toBe(true);
		}
	});

	it("rejects traversal, separators, NUL, whitespace, empty, and overly long IDs", () => {
		for (const bad of [
			"",
			"..",
			"../etc/passwd",
			"a..b",
			"a/b",
			"a\\b",
			"a\0b",
			"a b",
			".hidden",
			"-leading-dash",
			"a".repeat(129),
		]) {
			expect(isValidSessionId(bad), bad).toBe(false);
		}
	});
});
