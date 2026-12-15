import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { detectSandboxPosture } from "../../../src/lib/instance/sandbox-posture.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../../..");
const LAUNCHER_PATH = join(REPO_ROOT, "deploy/code/run-opencode.sh");

interface LauncherResult {
	status: number | null;
	stdout: string;
	stderr: string;
	args: string[];
}

function runLauncher(
	cliArgs: string[],
	envOverrides: Record<string, string | undefined>,
): LauncherResult {
	const env: NodeJS.ProcessEnv = {
		PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
		HOME: process.env["HOME"] ?? "/tmp",
	};
	for (const [key, value] of Object.entries(envOverrides)) {
		if (value === undefined) {
			delete env[key];
		} else {
			env[key] = value;
		}
	}

	const res = spawnSync("bash", [LAUNCHER_PATH, ...cliArgs], {
		env,
		encoding: "utf8",
	});

	const stdout = res.stdout ?? "";
	const stderr = res.stderr ?? "";
	const args = stdout.length > 0 ? stdout.trimEnd().split("\n") : [];

	return {
		status: res.status,
		stdout,
		stderr,
		args,
	};
}

function hasConsecutiveArgs(args: string[], ...sequence: string[]): boolean {
	if (sequence.length === 0 || sequence.length > args.length) return false;
	for (let i = 0; i <= args.length - sequence.length; i++) {
		let matched = true;
		for (let j = 0; j < sequence.length; j++) {
			if (args[i + j] !== sequence[j]) {
				matched = false;
				break;
			}
		}
		if (matched) return true;
	}
	return false;
}

function getBindTargets(
	args: string[],
): Array<{ flag: string; src: string; dest: string }> {
	const binds: Array<{ flag: string; src: string; dest: string }> = [];
	for (let i = 0; i < args.length - 2; i++) {
		const flag = args[i];
		if (flag === "--bind" || flag === "--ro-bind") {
			const src = args[i + 1];
			const dest = args[i + 2];
			if (src !== undefined && dest !== undefined) {
				binds.push({ flag, src, dest });
			}
		}
	}
	return binds;
}

function getSetenvMap(args: string[]): Record<string, string> {
	const result: Record<string, string> = {};
	for (let i = 0; i < args.length - 2; i++) {
		if (args[i] === "--setenv") {
			const key = args[i + 1];
			const val = args[i + 2];
			if (key !== undefined && val !== undefined) {
				result[key] = val;
			}
		}
	}
	return result;
}

describe("deploy/code/run-opencode.sh", () => {
	let tempRoot: string;
	let workspaceDir: string;
	let fakeHomeDir: string;
	let fakeSshDir: string;
	let fakePrivateConduitDir: string;
	let dummyBinary: string;
	let toolchainDir: string;
	let toolchainBinDir: string;
	let flatToolsDir: string;

	beforeAll(() => {
		const rawRoot = mkdtempSync(join(tmpdir(), "conduit-sandbox-test-"));
		tempRoot = realpathSync(rawRoot);

		workspaceDir = join(tempRoot, "workspace");
		mkdirSync(workspaceDir, { recursive: true });

		fakeHomeDir = join(tempRoot, "fake-home");
		fakeSshDir = join(fakeHomeDir, ".ssh");
		fakePrivateConduitDir = join(fakeHomeDir, ".config", "privateconduit");
		mkdirSync(fakeSshDir, { recursive: true });
		mkdirSync(fakePrivateConduitDir, { recursive: true });

		dummyBinary = join(tempRoot, "opencode-dummy");
		writeFileSync(dummyBinary, "#!/bin/sh\nexit 0\n", "utf8");
		chmodSync(dummyBinary, 0o755);

		toolchainDir = join(tempRoot, "toolchain");
		toolchainBinDir = join(toolchainDir, "bin");
		mkdirSync(toolchainBinDir, { recursive: true });
		const dummyTool = join(toolchainBinDir, "node");
		writeFileSync(dummyTool, "#!/bin/sh\nexit 0\n", "utf8");
		chmodSync(dummyTool, 0o755);

		flatToolsDir = join(tempRoot, "flat-tools");
		mkdirSync(flatToolsDir, { recursive: true });
		const flatTool = join(flatToolsDir, "mytool");
		writeFileSync(flatTool, "#!/bin/sh\nexit 0\n", "utf8");
		chmodSync(flatTool, 0o755);
	});

	afterAll(() => {
		rmSync(tempRoot, { recursive: true, force: true });
	});

	it("passes bash -n syntax check", () => {
		const res = spawnSync("bash", ["-n", LAUNCHER_PATH], { encoding: "utf8" });
		expect(res.status).toBe(0);
		expect(res.stderr).toBe("");
	});

	it("produces expected bwrap isolation args in --dry-run mode", () => {
		const res = runLauncher(["--dry-run"], {
			HOME: fakeHomeDir,
			CONDUIT_CODE_WORKSPACE: workspaceDir,
			CONDUIT_CODE_OPENCODE_BINARY: dummyBinary,
		});

		expect(res.status).toBe(0);
		expect(res.stderr).toBe("");
		expect(res.args[0]).toBe("bwrap");

		expect(res.args).toContain("--unshare-pid");
		expect(res.args).toContain("--unshare-uts");
		expect(res.args).toContain("--unshare-ipc");
		expect(res.args).toContain("--die-with-parent");
		expect(res.args).toContain("--new-session");
		expect(res.args).toContain("--clearenv");
		expect(res.args).not.toContain("--unshare-net");

		expect(hasConsecutiveArgs(res.args, "--tmpfs", "/home")).toBe(true);
		expect(hasConsecutiveArgs(res.args, "--dir", "/home/coder")).toBe(true);
		expect(
			hasConsecutiveArgs(res.args, "--bind", workspaceDir, workspaceDir),
		).toBe(true);
		expect(hasConsecutiveArgs(res.args, "--chdir", workspaceDir)).toBe(true);
		expect(
			hasConsecutiveArgs(
				res.args,
				"--ro-bind",
				dummyBinary,
				"/usr/local/bin/opencode",
			),
		).toBe(true);
		expect(hasConsecutiveArgs(res.args, "--hostname", "127.0.0.1")).toBe(true);
		expect(hasConsecutiveArgs(res.args, "--port", "4097")).toBe(true);

		const envMap = getSetenvMap(res.args);
		expect(envMap["HOME"]).toBe("/home/coder");
		expect(envMap["CONDUIT_SANDBOX"]).toBe("bwrap");
		expect(envMap["CONDUIT_SANDBOX_NO_NET"]).toBe("0");
		expect(envMap["OPENCODE_DISABLE_MODELS_FETCH"]).toBeUndefined();

		const binds = getBindTargets(res.args);
		const boundSources = binds.map((b) => b.src);
		expect(boundSources).not.toContain(fakeHomeDir);
		for (const sensitive of [
			".ssh",
			".aws",
			".gnupg",
			".kube",
			".config/privateconduit",
			"/etc/shadow",
		]) {
			expect(
				binds.some(
					(b) => b.src.includes(sensitive) || b.dest.includes(sensitive),
				),
			).toBe(false);
		}
		expect(binds.some((b) => b.dest === "/etc")).toBe(false);
	});

	it("supports CONDUIT_SANDBOX_DRY_RUN=1 and positional workspace argument", () => {
		const res = runLauncher([workspaceDir], {
			HOME: fakeHomeDir,
			CONDUIT_SANDBOX_DRY_RUN: "1",
			CONDUIT_CODE_OPENCODE_BINARY: "/bin/true",
			CONDUIT_CODE_PORT: "4123",
		});

		expect(res.status).toBe(0);
		expect(
			hasConsecutiveArgs(res.args, "--bind", workspaceDir, workspaceDir),
		).toBe(true);
		expect(hasConsecutiveArgs(res.args, "--port", "4123")).toBe(true);
	});

	it("never leaks OPENCODE_SERVER_PASSWORD into --dry-run argv", () => {
		const secret = "super-secret-opencode-pass-98765";
		const res = runLauncher(["--dry-run"], {
			HOME: fakeHomeDir,
			CONDUIT_CODE_WORKSPACE: workspaceDir,
			CONDUIT_CODE_OPENCODE_BINARY: dummyBinary,
			OPENCODE_SERVER_PASSWORD: secret,
		});

		expect(res.status).toBe(0);
		expect(res.stdout).not.toContain(secret);
		expect(res.stderr).not.toContain(secret);
		expect(res.args.some((arg) => arg.includes(secret))).toBe(false);
		expect(
			res.args.some((arg) => arg.includes("read -r OPENCODE_SERVER_PASSWORD")),
		).toBe(true);
	});

	it("enables --unshare-net, bridge mount, synthetic DNS, read-only OPENCODE_CONFIG, and offline env when CONDUIT_SANDBOX_NO_NET=1", () => {
		const res = runLauncher(["--dry-run"], {
			HOME: fakeHomeDir,
			CONDUIT_CODE_WORKSPACE: workspaceDir,
			CONDUIT_CODE_OPENCODE_BINARY: dummyBinary,
			CONDUIT_SANDBOX_NO_NET: "1",
		});

		expect(res.status).toBe(0);
		expect(res.args).toContain("--unshare-net");
		const binds = getBindTargets(res.args);
		expect(binds.some((b) => b.flag === "--bind" && b.dest === "/bridge")).toBe(
			true,
		);
		// Synthetic DNS hygiene: no host /etc/resolv.conf; synthetic hosts & nsswitch.conf
		expect(binds.some((b) => b.dest === "/etc/resolv.conf")).toBe(false);
		expect(
			binds.some(
				(b) =>
					b.flag === "--ro-bind" &&
					b.src.endsWith("/hosts") &&
					b.dest === "/etc/hosts",
			),
		).toBe(true);
		expect(
			binds.some(
				(b) =>
					b.flag === "--ro-bind" &&
					b.src.endsWith("/nsswitch.conf") &&
					b.dest === "/etc/nsswitch.conf",
			),
		).toBe(true);
		// Zero-repo-pollution read-only policy config
		expect(
			binds.some(
				(b) =>
					b.flag === "--ro-bind" &&
					b.src.endsWith("/deploy/code/opencode-policy.json") &&
					b.dest === "/code-opencode.json",
			),
		).toBe(true);

		const envMap = getSetenvMap(res.args);
		expect(envMap["CONDUIT_SANDBOX_NO_NET"]).toBe("1");
		expect(envMap["OPENCODE_DISABLE_MODELS_FETCH"]).toBe("1");
		expect(envMap["OPENCODE_CONFIG"]).toBe("/code-opencode.json");
		expect(res.args.some((arg) => arg.includes("/bridge/code.sock"))).toBe(
			true,
		);
	});

	it("mounts /bridge/mullvad-mcp.sock and /bridge/llm.sock cleanly under CONDUIT_SANDBOX_NO_NET=1 dry-run", () => {
		const dryMcpSock = join(tempRoot, "mullvad-mcp.sock");

		// 1. Remote TLS LLM host + Mullvad MCP bridge
		const res = runLauncher(["--dry-run"], {
			HOME: fakeHomeDir,
			CONDUIT_CODE_WORKSPACE: workspaceDir,
			CONDUIT_CODE_OPENCODE_BINARY: dummyBinary,
			CONDUIT_SANDBOX_NO_NET: "1",
			CONDUIT_SANDBOX_LLM_TARGET: "api.anthropic.com:443",
			CONDUIT_MULLVAD_MCP_SOCK: dryMcpSock,
			CONDUIT_MULLVAD_MCP_PORT: "8755",
		});

		expect(res.status).toBe(0);
		expect(res.stderr).toBe("");
		expect(res.args).toContain("--unshare-net");

		const binds = getBindTargets(res.args);
		expect(binds.some((b) => b.dest === "/etc/resolv.conf")).toBe(false);
		expect(
			hasConsecutiveArgs(
				res.args,
				"--ro-bind",
				dryMcpSock,
				"/bridge/mullvad-mcp.sock",
			),
		).toBe(true);

		const envMap = getSetenvMap(res.args);
		expect(envMap["CONDUIT_MULLVAD_MCP_BRIDGE"]).toBe("1");
		expect(envMap["CONDUIT_MULLVAD_MCP_PORT"]).toBe("8755");
		expect(envMap["OPENCODE_CONFIG"]).toBe("/code-opencode.json");

		expect(
			res.args.some(
				(arg) =>
					arg.includes("TCP4-LISTEN:8443,bind=127.0.0.2,reuseaddr,fork") &&
					arg.includes("UNIX-CONNECT:/bridge/llm.sock"),
			),
		).toBe(true);
		expect(
			res.args.some(
				(arg) =>
					arg.includes("TCP4-LISTEN:8755,bind=127.0.0.1,reuseaddr,fork") &&
					arg.includes("UNIX-CONNECT:/bridge/mullvad-mcp.sock"),
			),
		).toBe(true);

		// 2. Local loopback LLM target (e.g. Ollama on 127.0.0.1:11434)
		const localLlm = runLauncher(["--dry-run"], {
			HOME: fakeHomeDir,
			CONDUIT_CODE_WORKSPACE: workspaceDir,
			CONDUIT_CODE_OPENCODE_BINARY: dummyBinary,
			CONDUIT_SANDBOX_NO_NET: "1",
			CONDUIT_SANDBOX_LLM_TARGET: "127.0.0.1:11434",
		});
		expect(localLlm.status).toBe(0);
		expect(
			localLlm.args.some(
				(arg) =>
					arg.includes("TCP4-LISTEN:11434,bind=127.0.0.1,reuseaddr,fork") &&
					arg.includes("UNIX-CONNECT:/bridge/llm.sock"),
			),
		).toBe(true);

		// 3. Rejects sensitive MCP socket path & injected LLM targets
		const badSock = runLauncher(["--dry-run"], {
			HOME: fakeHomeDir,
			CONDUIT_CODE_WORKSPACE: workspaceDir,
			CONDUIT_CODE_OPENCODE_BINARY: dummyBinary,
			CONDUIT_SANDBOX_NO_NET: "1",
			CONDUIT_MULLVAD_MCP_SOCK: join(fakeSshDir, "mcp.sock"),
		});
		expect(badSock.status).not.toBe(0);
		expect(badSock.stderr.toLowerCase()).toContain("rejects sensitive path");

		for (const badTarget of [
			"api.anthropic.com:80",
			"10.0.0.1:443",
			"evil.com:443;id",
			"api.anthropic.com:443\n127.0.0.1 evil.com",
		]) {
			const badLlm = runLauncher(["--dry-run"], {
				HOME: fakeHomeDir,
				CONDUIT_CODE_WORKSPACE: workspaceDir,
				CONDUIT_CODE_OPENCODE_BINARY: dummyBinary,
				CONDUIT_SANDBOX_NO_NET: "1",
				CONDUIT_SANDBOX_LLM_TARGET: badTarget,
			});
			expect(badLlm.status, badTarget).not.toBe(0);
		}
	});

	it("bind-mounts dedicated 0700 Mullvad MCP socket parent dir at /bridge/mullvad-mcp to eliminate boot deadlock", () => {
		const dedicatedDir = join(tempRoot, "conduit-mullvad-mcp");
		const dedicatedSock = join(dedicatedDir, "mullvad-mcp.sock");

		// Works even when neither the socket nor the directory exists yet (boot deadlock fix)
		const res = runLauncher(["--dry-run"], {
			HOME: fakeHomeDir,
			CONDUIT_CODE_WORKSPACE: workspaceDir,
			CONDUIT_CODE_OPENCODE_BINARY: dummyBinary,
			CONDUIT_SANDBOX_NO_NET: "1",
			CONDUIT_MULLVAD_MCP_SOCK: dedicatedSock,
			CONDUIT_MULLVAD_MCP_PORT: "8755",
		});

		expect(res.status).toBe(0);
		expect(res.stderr).toBe("");
		expect(
			hasConsecutiveArgs(
				res.args,
				"--ro-bind",
				dedicatedDir,
				"/bridge/mullvad-mcp",
			),
		).toBe(true);
		expect(
			res.args.some(
				(arg) =>
					arg.includes("TCP4-LISTEN:8755,bind=127.0.0.1,reuseaddr,fork") &&
					arg.includes("UNIX-CONNECT:/bridge/mullvad-mcp/mullvad-mcp.sock"),
			),
		).toBe(true);

		// Rejects sensitive parent paths even when named conduit-mullvad-mcp
		const sensitiveDedicated = join(
			fakePrivateConduitDir,
			"conduit-mullvad-mcp",
			"mullvad-mcp.sock",
		);
		const badSensitive = runLauncher(["--dry-run"], {
			HOME: fakeHomeDir,
			CONDUIT_CODE_WORKSPACE: workspaceDir,
			CONDUIT_CODE_OPENCODE_BINARY: dummyBinary,
			CONDUIT_SANDBOX_NO_NET: "1",
			CONDUIT_MULLVAD_MCP_SOCK: sensitiveDedicated,
		});
		expect(badSensitive.status).not.toBe(0);

		// Never bind-mounts shared /tmp, $HOME, or /run/user/$UID root when socket does not exist
		for (const sharedPath of [
			"/tmp/mullvad-mcp.sock",
			join(fakeHomeDir, "mullvad-mcp.sock"),
		]) {
			const badShared = runLauncher([], {
				HOME: fakeHomeDir,
				CONDUIT_CODE_WORKSPACE: workspaceDir,
				CONDUIT_CODE_OPENCODE_BINARY: dummyBinary,
				CONDUIT_SANDBOX_NO_NET: "1",
				CONDUIT_MULLVAD_MCP_SOCK: sharedPath,
			});
			expect(badShared.status, sharedPath).not.toBe(0);
			expect(badShared.stderr).toContain("refuses to bind-mount");
		}

		// Rejects a dedicated socket dir with overly permissive mode (!= 0700) in live mode
		const looseDir = join(tempRoot, "loose-mullvad-mcp");
		mkdirSync(looseDir, { recursive: true, mode: 0o755 });
		chmodSync(looseDir, 0o755);
		const badMode = runLauncher([], {
			HOME: fakeHomeDir,
			CONDUIT_CODE_WORKSPACE: workspaceDir,
			CONDUIT_CODE_OPENCODE_BINARY: dummyBinary,
			CONDUIT_SANDBOX_NO_NET: "1",
			CONDUIT_MULLVAD_MCP_SOCK: join(looseDir, "mullvad-mcp.sock"),
		});
		expect(badMode.status).not.toBe(0);
		expect(badMode.stderr).toContain("mode 0700");
	});

	it("mounts read-only OPENCODE_CONFIG when CONDUIT_SANDBOX_MULLVAD_ONLY=1 even with NO_NET=0", () => {
		const res = runLauncher(["--dry-run"], {
			HOME: fakeHomeDir,
			CONDUIT_CODE_WORKSPACE: workspaceDir,
			CONDUIT_CODE_OPENCODE_BINARY: dummyBinary,
			CONDUIT_SANDBOX_MULLVAD_ONLY: "1",
		});
		expect(res.status).toBe(0);
		const envMap = getSetenvMap(res.args);
		expect(envMap["OPENCODE_CONFIG"]).toBe("/code-opencode.json");
		expect(
			getBindTargets(res.args).some(
				(b) =>
					b.flag === "--ro-bind" &&
					b.src.endsWith("/deploy/code/opencode-policy.json") &&
					b.dest === "/code-opencode.json",
			),
		).toBe(true);
	});

	it("binds valid CONDUIT_SANDBOX_RO_BINDS paths and prepends toolchain dirs to PATH", () => {
		const res = runLauncher(["--dry-run"], {
			HOME: fakeHomeDir,
			CONDUIT_CODE_WORKSPACE: workspaceDir,
			CONDUIT_CODE_OPENCODE_BINARY: dummyBinary,
			CONDUIT_SANDBOX_RO_BINDS: `${toolchainDir}:${flatToolsDir}`,
		});

		expect(res.status).toBe(0);
		expect(
			hasConsecutiveArgs(res.args, "--ro-bind", toolchainDir, toolchainDir),
		).toBe(true);
		expect(
			hasConsecutiveArgs(res.args, "--ro-bind", flatToolsDir, flatToolsDir),
		).toBe(true);

		const envMap = getSetenvMap(res.args);
		const pathParts = (envMap["PATH"] ?? "").split(":");
		expect(pathParts[0]).toBe(toolchainBinDir);
		expect(pathParts[1]).toBe(flatToolsDir);
		expect(pathParts).toContain("/usr/local/bin");
		expect(pathParts).toContain("/usr/bin");
	});

	it.each([
		["$HOME/.ssh", () => fakeSshDir],
		["$HOME/.config/privateconduit", () => fakePrivateConduitDir],
		["$HOME", () => fakeHomeDir],
		["/etc/shadow", () => "/etc/shadow"],
		["/", () => "/"],
		["/etc", () => "/etc"],
	])("rejects sensitive CONDUIT_SANDBOX_RO_BINDS path: %s", (_label, getPath) => {
		const res = runLauncher(["--dry-run"], {
			HOME: fakeHomeDir,
			CONDUIT_CODE_WORKSPACE: workspaceDir,
			CONDUIT_CODE_OPENCODE_BINARY: dummyBinary,
			CONDUIT_SANDBOX_RO_BINDS: getPath(),
		});

		expect(res.status).not.toBe(0);
		expect(res.stderr.toLowerCase()).toContain("rejects sensitive path");
	});

	it("rejects symlink in CONDUIT_SANDBOX_RO_BINDS resolving to sensitive path", () => {
		const sneakLink = join(tempRoot, "sneak-ssh-link");
		symlinkSync(fakeSshDir, sneakLink);

		const res = runLauncher(["--dry-run"], {
			HOME: fakeHomeDir,
			CONDUIT_CODE_WORKSPACE: workspaceDir,
			CONDUIT_CODE_OPENCODE_BINARY: dummyBinary,
			CONDUIT_SANDBOX_RO_BINDS: sneakLink,
		});

		expect(res.status).not.toBe(0);
		expect(res.stderr.toLowerCase()).toContain("rejects sensitive path");
	});

	it.each([
		["root /", () => "/"],
		["$HOME", () => fakeHomeDir],
		["/etc", () => "/etc"],
		["/etc/ssl (subpath of /etc)", () => "/etc/ssl"],
		["$HOME/.ssh", () => fakeSshDir],
		["$HOME/.config/privateconduit", () => fakePrivateConduitDir],
		["nonexistent dir", () => join(tempRoot, "does-not-exist")],
	])("rejects invalid or blocked workspace: %s", (_label, getWorkspace) => {
		const res = runLauncher(["--dry-run"], {
			HOME: fakeHomeDir,
			CONDUIT_CODE_WORKSPACE: getWorkspace(),
			CONDUIT_CODE_OPENCODE_BINARY: dummyBinary,
		});

		expect(res.status).not.toBe(0);
		expect(res.stdout).toBe("");
	});

	it("rejects missing workspace", () => {
		const res = runLauncher(["--dry-run"], {
			HOME: fakeHomeDir,
			CONDUIT_CODE_WORKSPACE: undefined,
			CONDUIT_CODE_OPENCODE_BINARY: dummyBinary,
		});

		expect(res.status).not.toBe(0);
	});

	it.each([
		"80",
		"1023",
		"65536",
		"99999",
		"abc",
		"04097",
	])("rejects invalid port: %s", (badPort) => {
		const res = runLauncher(["--dry-run"], {
			HOME: fakeHomeDir,
			CONDUIT_CODE_WORKSPACE: workspaceDir,
			CONDUIT_CODE_OPENCODE_BINARY: dummyBinary,
			CONDUIT_CODE_PORT: badPort,
		});

		expect(res.status).not.toBe(0);
		expect(res.stdout).toBe("");
	});
});

describe("detectSandboxPosture", () => {
	it("returns host defaults when no sandbox env vars are set", () => {
		expect(detectSandboxPosture({})).toEqual({
			sandboxed: false,
			sandboxMode: "host",
			networkIsolated: false,
		});
	});

	it("returns host defaults even when CONDUIT_SANDBOX_NO_NET=1 without bwrap", () => {
		expect(
			detectSandboxPosture({
				CONDUIT_SANDBOX_NO_NET: "1",
			}),
		).toEqual({
			sandboxed: false,
			sandboxMode: "host",
			networkIsolated: false,
		});
	});

	it("detects CONDUIT_SANDBOX=bwrap without network isolation", () => {
		expect(
			detectSandboxPosture({
				CONDUIT_SANDBOX: "bwrap",
			}),
		).toEqual({
			sandboxed: true,
			sandboxMode: "bwrap",
			networkIsolated: false,
		});
	});

	it("detects CONDUIT_CODE_SANDBOX=bwrap", () => {
		expect(
			detectSandboxPosture({
				CONDUIT_CODE_SANDBOX: "bwrap",
			}),
		).toEqual({
			sandboxed: true,
			sandboxMode: "bwrap",
			networkIsolated: false,
		});
	});

	it("detects network isolation when CONDUIT_SANDBOX_NO_NET=1 with bwrap", () => {
		expect(
			detectSandboxPosture({
				CONDUIT_SANDBOX: "bwrap",
				CONDUIT_SANDBOX_NO_NET: "1",
			}),
		).toEqual({
			sandboxed: true,
			sandboxMode: "bwrap",
			networkIsolated: true,
		});

		expect(
			detectSandboxPosture({
				CONDUIT_CODE_SANDBOX: "bwrap",
				CONDUIT_SANDBOX_NO_NET: "1",
			}),
		).toEqual({
			sandboxed: true,
			sandboxMode: "bwrap",
			networkIsolated: true,
		});
	});
});
