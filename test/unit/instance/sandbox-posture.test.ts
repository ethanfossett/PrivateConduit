import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenCodeClient } from "../../../src/lib/instance/opencode-client.js";
import {
	PRIVATE_MULLVAD_MCP_NAME,
	registerPrivateMullvadMcp,
} from "../../../src/lib/instance/opencode-integrations.js";
import {
	deriveChatWebEgressMode,
	deriveCodeWebEgressMode,
	detectAllInstancesSandboxPosture,
	inspectLocalOpencodeSandboxPosture,
} from "../../../src/lib/instance/sandbox-posture.js";

const tempDirs: string[] = [];

function makeFakeProc(): string {
	const dir = mkdtempSync(join(tmpdir(), "conduit-sandbox-posture-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	vi.unstubAllGlobals();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("WebEgressMode pure fail-closed derivations", () => {
	it("derives all 4 Code WebEgressMode states honestly", () => {
		// 1. mullvad_verified
		expect(
			deriveCodeWebEgressMode(
				{ sandboxed: true, networkIsolated: true, webBridge: "mullvad-mcp" },
				{ status: "verified", checkedAt: Date.now() },
			),
		).toBe("mullvad_verified");

		// 2. offline (isolated netns, no web bridge)
		expect(
			deriveCodeWebEgressMode(
				{ sandboxed: true, networkIsolated: true, webBridge: "none" },
				{ status: "verified" },
			),
		).toBe("offline");
		expect(
			deriveCodeWebEgressMode(
				{ sandboxed: true, networkIsolated: true, webBridge: "none" },
				{ status: "blocked" },
			),
		).toBe("offline");

		// 3. mullvad_blocked (bridge enabled, tunnel unverified / blocked / unknown)
		expect(
			deriveCodeWebEgressMode(
				{ sandboxed: true, networkIsolated: true, webBridge: "mullvad-mcp" },
				{ status: "blocked" },
			),
		).toBe("mullvad_blocked");
		expect(
			deriveCodeWebEgressMode(
				{ sandboxed: true, networkIsolated: true, webBridge: "mullvad-mcp" },
				{ status: "unconfigured" },
			),
		).toBe("mullvad_blocked");
		expect(
			deriveCodeWebEgressMode(
				{ sandboxed: true, networkIsolated: true, webBridge: "mullvad-mcp" },
				undefined,
			),
		).toBe("mullvad_blocked");

		// 4. direct_host (NOT network isolated OR NOT sandboxed — never claims Mullvad)
		expect(
			deriveCodeWebEgressMode(
				{ sandboxed: true, networkIsolated: false, webBridge: "mullvad-mcp" },
				{ status: "verified" },
			),
		).toBe("direct_host");
		expect(
			deriveCodeWebEgressMode(
				{ sandboxed: false, networkIsolated: false, webBridge: "none" },
				{ status: "verified" },
			),
		).toBe("direct_host");
	});

	it("derives Chat WebEgressMode from Mullvad health", () => {
		expect(deriveChatWebEgressMode({ status: "verified" })).toBe(
			"mullvad_verified",
		);
		expect(deriveChatWebEgressMode({ status: "blocked" })).toBe(
			"mullvad_blocked",
		);
		expect(deriveChatWebEgressMode({ status: "unconfigured" })).toBe("offline");
		expect(deriveChatWebEgressMode(undefined)).toBe("offline");
	});
});

describe("inspectLocalOpencodeSandboxPosture (/proc webBridge detection)", () => {
	it("detects mullvad-mcp bridge ONLY when networkIsolated + /proc marker + host MCP registered", () => {
		const procRoot = makeFakeProc();

		// PID 501: bwrap --unshare-net child with CONDUIT_MULLVAD_MCP_BRIDGE=1
		mkdirSync(join(procRoot, "501"), { recursive: true });
		writeFileSync(
			join(procRoot, "501", "environ"),
			"CONDUIT_SANDBOX=bwrap\0CONDUIT_SANDBOX_NO_NET=1\0CONDUIT_MULLVAD_MCP_BRIDGE=1\0",
		);
		writeFileSync(
			join(procRoot, "501", "status"),
			"Name:\topencode\nPPid:\t500\nNSpid:\t501\t2\n",
		);

		// Verified registration + verified Mullvad -> mullvad_verified
		expect(
			inspectLocalOpencodeSandboxPosture(501, {
				procRoot,
				mullvadMcpRegistered: true,
				mullvad: { status: "verified" },
			}),
		).toEqual({
			sandboxed: true,
			sandboxMode: "bwrap",
			networkIsolated: true,
			source: "process",
			pid: 501,
			webBridge: "mullvad-mcp",
			egressMode: "mullvad_verified",
		});

		// Verified registration + blocked Mullvad -> mullvad_blocked (fail-closed)
		expect(
			inspectLocalOpencodeSandboxPosture(501, {
				procRoot,
				mullvadMcpRegistered: true,
				mullvad: { status: "blocked" },
			}),
		).toMatchObject({
			webBridge: "mullvad-mcp",
			egressMode: "mullvad_blocked",
		});

		// NOT registered on host -> fails closed to webBridge: "none", egressMode: "offline"
		expect(
			inspectLocalOpencodeSandboxPosture(501, {
				procRoot,
				mullvadMcpRegistered: false,
				mullvad: { status: "verified" },
			}),
		).toMatchObject({
			webBridge: "none",
			egressMode: "offline",
		});
	});

	it("rejects spoofed CONDUIT_MULLVAD_MCP_BRIDGE=1 when networkIsolated is false", () => {
		const procRoot = makeFakeProc();
		mkdirSync(join(procRoot, "601"), { recursive: true });
		writeFileSync(
			join(procRoot, "601", "environ"),
			"CONDUIT_SANDBOX=bwrap\0CONDUIT_SANDBOX_NO_NET=0\0CONDUIT_MULLVAD_MCP_BRIDGE=1\0",
		);
		writeFileSync(
			join(procRoot, "601", "status"),
			"Name:\topencode\nPPid:\t1\nNSpid:\t601\t2\n",
		);

		expect(
			inspectLocalOpencodeSandboxPosture(601, {
				procRoot,
				mullvadMcpRegistered: true,
				mullvad: { status: "verified" },
			}),
		).toMatchObject({
			sandboxed: true,
			networkIsolated: false,
			webBridge: "none",
			egressMode: "direct_host",
		});
	});

	it("detects mullvad-mcp.sock on sibling bwrap process when listener PID is host-side socat", () => {
		const procRoot = makeFakeProc();

		// Host-side socat listening on 127.0.0.1:4097
		mkdirSync(join(procRoot, "701"), { recursive: true });
		writeFileSync(join(procRoot, "701", "comm"), "socat\n");
		writeFileSync(
			join(procRoot, "701", "status"),
			"Name:\tsocat\nPPid:\t700\nNSpid:\t701\n",
		);
		writeFileSync(
			join(procRoot, "701", "cmdline"),
			"socat\0TCP4-LISTEN:4097,bind=127.0.0.1,reuseaddr,fork\0UNIX-CONNECT:/tmp/conduit-code-abc/code.sock\0",
		);

		// Sibling bwrap sharing /tmp/conduit-code-abc with --unshare-net & /bridge/mullvad-mcp.sock
		mkdirSync(join(procRoot, "702"), { recursive: true });
		writeFileSync(join(procRoot, "702", "comm"), "bwrap\n");
		writeFileSync(
			join(procRoot, "702", "status"),
			"Name:\tbwrap\nPPid:\t700\nNSpid:\t702\n",
		);
		writeFileSync(
			join(procRoot, "702", "cmdline"),
			[
				"/usr/bin/bwrap",
				"--unshare-net",
				"--bind",
				"/tmp/conduit-code-abc",
				"/bridge",
				"--ro-bind",
				"/tmp/mullvad.sock",
				"/bridge/mullvad-mcp.sock",
				"--setenv",
				"CONDUIT_MULLVAD_MCP_BRIDGE",
				"1",
			].join("\0"),
		);

		const res = inspectLocalOpencodeSandboxPosture(701, {
			procRoot,
			mullvadMcpRegistered: true,
			mullvad: { status: "verified" },
		});
		expect(res).toMatchObject({
			sandboxed: true,
			networkIsolated: true,
			webBridge: "mullvad-mcp",
			egressMode: "mullvad_verified",
		});

		const aggregate = detectAllInstancesSandboxPosture(
			[{ id: "code", port: 4097, managed: false, status: "healthy", pid: 701 }],
			{
				procRoot,
				mullvadMcpRegistered: true,
				mullvad: { status: "verified" },
			},
		);
		expect(aggregate.webBridge).toBe("mullvad-mcp");
		expect(aggregate.egressMode).toBe("mullvad_verified");
		expect(aggregate.mullvad?.status).toBe("verified");
	});
});

describe("registerPrivateMullvadMcp", () => {
	const validToken = "a".repeat(64);

	it("PUTs remote MCP config with Bearer header and oauth:false via OpenCodeClient", async () => {
		const calls: Array<{ url: string; method: string; body: unknown }> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				calls.push({
					url,
					method: init?.method ?? "GET",
					body: init?.body ? JSON.parse(init.body as string) : undefined,
				});
				return {
					ok: true,
					status: 204,
					headers: { get: () => "" },
					json: async () => undefined,
					text: async () => "",
				};
			}),
		);

		const client = new OpenCodeClient({
			baseUrl: "http://127.0.0.1:4097",
			retries: 0,
		});
		await registerPrivateMullvadMcp(client, { port: 8755, token: validToken });

		expect(calls).toHaveLength(1);
		expect(calls[0]).toEqual({
			url: `http://127.0.0.1:4097/api/experimental/mcp/${PRIVATE_MULLVAD_MCP_NAME}`,
			method: "PUT",
			body: {
				config: {
					type: "remote",
					url: "http://127.0.0.1:8755/mcp",
					headers: {
						Authorization: `Bearer ${validToken}`,
					},
					oauth: false,
				},
			},
		});
	});

	it("also supports direct OpenCodeTransportContext.put and validates port/token fail-closed", async () => {
		const put = vi.fn().mockResolvedValue(undefined);
		await registerPrivateMullvadMcp({ put }, { token: validToken });
		expect(put).toHaveBeenCalledWith("/experimental/mcp/private_mullvad", {
			config: {
				type: "remote",
				url: "http://127.0.0.1:8755/mcp",
				headers: { Authorization: `Bearer ${validToken}` },
				oauth: false,
			},
		});

		await expect(
			registerPrivateMullvadMcp({ put }, { port: 80, token: validToken }),
		).rejects.toThrow(/port/);
		await expect(
			registerPrivateMullvadMcp({ put }, { port: 8755, token: "not-hex" }),
		).rejects.toThrow(/64-character/);
	});
});
