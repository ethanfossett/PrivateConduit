// ─── Track 1 Wave 2 Security Integration Tests ──────────────────────────────
// Covers shared-file security boundaries across OpenCodeClient, Daemon,
// client-init, and session handlers:
// - Loopback-only OPENCODE_SERVER_PASSWORD Basic auth boundary
// - OpenCodeClient 1 MiB file cap, binary rejection, path containment, URI check,
//   and URL segment encodeURIComponent escaping
// - Daemon minimal /health vs authenticated /api/status, AuthManager statePath,
//   addProject hard-blocked/symlink rejection, sandbox posture metadata, and
//   sanitized instance_list DTOs
// - handleMoveSession / handleDeleteSession sessionId + workspace containment
//   and always-pattern replay in session metadata

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hashPin } from "../../../src/lib/auth.js";
import { handleClientConnected } from "../../../src/lib/bridges/client-init.js";
import { Daemon } from "../../../src/lib/daemon/daemon.js";
import {
	handleDeleteSession,
	handleMoveSession,
	handleViewSession,
} from "../../../src/lib/handlers/session.js";
import {
	MAX_FILE_READ_BYTES,
	OpenCodeClient,
} from "../../../src/lib/instance/opencode-client.js";
import type { PermissionId } from "../../../src/lib/shared-types.js";
import {
	createMockClientInitDeps,
	createMockHandlerDeps,
} from "../../helpers/mock-factories.js";

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

describe("Track 1 Wave 2: OpenCodeClient security boundaries", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("never attaches host OPENCODE_SERVER_PASSWORD to non-loopback baseUrl", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ data: [] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
		);

		// Even if ENV.opencodePassword were set, explicit non-loopback client
		// without options.auth must not send Basic Authorization.
		const remoteClient = new OpenCodeClient({
			baseUrl: "https://remote.example.com:4096",
		});
		await remoteClient.listAgents();

		expect(fetchSpy).toHaveBeenCalledTimes(1);
		const headers = fetchSpy.mock.calls[0]?.[1]?.headers as Record<
			string,
			string
		>;
		expect(headers["Authorization"]).toBeUndefined();
	});

	it("rejects getFileContent responses exceeding 1 MiB via Content-Length", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response("x", {
				status: 200,
				headers: {
					"Content-Length": String(MAX_FILE_READ_BYTES + 1),
				},
			}),
		);

		const client = new OpenCodeClient({ baseUrl: "http://127.0.0.1:4096" });
		await expect(client.getFileContent("big.log")).rejects.toMatchObject({
			responseStatus: 413,
		});
	});

	it("rejects streamed getFileContent responses exceeding 1 MiB without Content-Length", async () => {
		const chunk = new Uint8Array(600 * 1024).fill(65); // "A"
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(chunk);
				controller.enqueue(chunk);
				controller.close();
			},
		});
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(stream, { status: 200 }),
		);

		const client = new OpenCodeClient({ baseUrl: "http://127.0.0.1:4096" });
		await expect(client.getFileContent("stream-big.txt")).rejects.toMatchObject(
			{
				responseStatus: 413,
			},
		);
	});

	it("returns binary: true with empty content for binary files", async () => {
		const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]);
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(pngBytes, { status: 200 }),
		);

		const client = new OpenCodeClient({ baseUrl: "http://127.0.0.1:4096" });
		const res = await client.getFileContent("logo.png");
		expect(res).toEqual({ content: "", binary: true });
	});

	it("blocks path traversal in getFileContent and writeFile when directory is scoped", async () => {
		const dir = makeTempDir("oc-client-sec-");
		try {
			const fetchSpy = vi.spyOn(globalThis, "fetch");
			const client = new OpenCodeClient({
				baseUrl: "http://127.0.0.1:4096",
				directory: dir,
			});

			await expect(
				client.getFileContent("../../etc/passwd"),
			).rejects.toMatchObject({ responseStatus: 403 });
			await expect(
				client.writeFile("../../etc/evil", "nope"),
			).rejects.toMatchObject({ responseStatus: 403 });
			expect(fetchSpy).not.toHaveBeenCalled();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("blocks out-of-root file:// prompt attachments when directory is scoped", async () => {
		const dir = makeTempDir("oc-client-prompt-");
		try {
			const fetchSpy = vi.spyOn(globalThis, "fetch");
			const client = new OpenCodeClient({
				baseUrl: "http://127.0.0.1:4096",
				directory: dir,
			});

			await expect(
				client.sendMessageAsync("ses_1", {
					text: "read this",
					files: [{ uri: "file:///etc/passwd", name: "passwd" }],
				}),
			).rejects.toMatchObject({ responseStatus: 403 });
			expect(fetchSpy).not.toHaveBeenCalled();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("percent-encodes sessionId and ptyId path segments", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(JSON.stringify({ data: {} }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
		);

		const client = new OpenCodeClient({ baseUrl: "http://127.0.0.1:4096" });
		await client.deleteSession("ses/../../admin");
		await client.deletePty("pty/../../evil");

		expect(fetchSpy.mock.calls[0]?.[0]).toBe(
			"http://127.0.0.1:4096/api/session/ses%2F..%2F..%2Fadmin",
		);
		expect(fetchSpy.mock.calls[1]?.[0]).toBe(
			"http://127.0.0.1:4096/api/pty/pty%2F..%2F..%2Fevil",
		);
	});
});

describe("Track 1 Wave 2: Daemon security boundaries", () => {
	const dirs: string[] = [];
	const daemons: Daemon[] = [];

	afterEach(async () => {
		while (daemons.length > 0) {
			await daemons.pop()?.stop();
		}
		while (dirs.length > 0) {
			const d = dirs.pop();
			if (d) rmSync(d, { recursive: true, force: true });
		}
	});

	it("keeps /health minimal and auth-exempt while requiring PIN auth on /api/status", async () => {
		const tmpDir = makeTempDir("daemon-sec-health-");
		dirs.push(tmpDir);
		const d = new Daemon({
			port: 0,
			configDir: tmpDir,
			socketPath: join(tmpDir, "relay.sock"),
			pidPath: join(tmpDir, "daemon.pid"),
			logPath: join(tmpDir, "daemon.log"),
			pinHash: hashPin("4242"),
			smartDefault: false,
		});
		daemons.push(d);
		await d.start();

		const healthRes = await fetch(`http://127.0.0.1:${d.port}/health`);
		expect(healthRes.status).toBe(200);
		const healthBody = (await healthRes.json()) as Record<string, unknown>;
		expect(healthBody).toEqual({
			ok: true,
			status: "ok",
			pinEnabled: true,
		});
		expect(healthBody["projects"]).toBeUndefined();
		expect(healthBody["tailscaleIP"]).toBeUndefined();
		expect(healthBody["lanIP"]).toBeUndefined();

		const unauthedStatus = await fetch(`http://127.0.0.1:${d.port}/api/status`);
		expect(unauthedStatus.status).toBe(401);

		// Authenticate and confirm /api/status works + auth-cookies.json is stored in configDir
		const loginRes = await fetch(`http://127.0.0.1:${d.port}/auth`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ pin: "4242" }),
		});
		expect(loginRes.status).toBe(200);
		const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] ?? "";
		expect(existsSync(join(tmpDir, "auth-cookies.json"))).toBe(true);

		const authedStatus = await fetch(`http://127.0.0.1:${d.port}/api/status`, {
			headers: { Cookie: cookie },
		});
		expect(authedStatus.status).toBe(200);
		const statusBody = (await authedStatus.json()) as Record<string, unknown>;
		expect(statusBody["ok"]).toBe(true);
		expect(statusBody["sandbox"]).toMatchObject({
			sandboxed: expect.any(Boolean),
			sandboxMode: expect.stringMatching(/^(bwrap|host)$/),
			networkIsolated: expect.any(Boolean),
		});
	});

	it("rejects hard-blocked roots and symlinks to /etc in daemon.addProject", async () => {
		const tmpDir = makeTempDir("daemon-sec-proj-");
		dirs.push(tmpDir);
		const linkToEtc = join(tmpDir, "sneaky-etc");
		symlinkSync("/etc", linkToEtc);

		const d = new Daemon({
			port: 0,
			configDir: tmpDir,
			socketPath: join(tmpDir, "relay.sock"),
			pidPath: join(tmpDir, "daemon.pid"),
			logPath: join(tmpDir, "daemon.log"),
			smartDefault: false,
		});
		daemons.push(d);
		await d.start();

		await expect(d.addProject("/")).rejects.toThrow(/blocked/i);
		await expect(d.addProject("/etc")).rejects.toThrow(/blocked/i);
		await expect(d.addProject(homedir())).rejects.toThrow(/blocked/i);
		await expect(d.addProject(join(homedir(), ".ssh"))).rejects.toThrow(
			/blocked/i,
		);
		await expect(d.addProject(linkToEtc)).rejects.toThrow(/blocked/i);
	});
});

describe("Track 1 Wave 2: client-init & session handler boundaries", () => {
	it("strips instance env secrets in client-init instance_list broadcast", async () => {
		const deps = createMockClientInitDeps({
			getInstances: () => [
				{
					id: "managed-1",
					name: "Managed",
					port: 4096,
					managed: true,
					status: "healthy",
					restartCount: 0,
					createdAt: 1,
					env: { API_SECRET: "super-secret-value" },
				},
			],
		});

		await handleClientConnected(deps, "client-1");

		const instanceListCall = vi
			.mocked(deps.wsHandler.sendTo)
			.mock.calls.find(
				(c) => (c[1] as { type: string }).type === "instance_list",
			);
		expect(instanceListCall).toBeDefined();
		const instances = (
			instanceListCall?.[1] as unknown as {
				instances: Array<{ env?: unknown; envKeys?: string[] }>;
			}
		).instances;
		expect(instances[0]?.env).toBeUndefined();
		expect(instances[0]?.envKeys).toEqual(["API_SECRET"]);
	});

	it("replays always patterns on session switch metadata", async () => {
		const deps = createMockHandlerDeps();
		vi.mocked(deps.permissionBridge.getPending).mockReturnValue([
			{
				requestId: "perm-1" as PermissionId,
				sessionId: "ses_1",
				toolName: "bash",
				toolInput: { patterns: ["git status"], metadata: {} },
				always: ["git status"],
				timestamp: Date.now(),
			},
		]);
		vi.mocked(deps.client.listPendingPermissions).mockResolvedValue([
			{
				id: "perm-2",
				sessionID: "ses_1",
				permission: "edit",
				patterns: ["src/a.ts"],
				metadata: {},
				always: ["src/a.ts"],
			},
		]);

		await handleViewSession(deps, "client-1", { sessionId: "ses_1" });
		// Allow fire-and-forget sendSessionMetadata microtasks to settle
		await new Promise((r) => setTimeout(r, 20));

		const permMsgs = vi
			.mocked(deps.wsHandler.sendTo)
			.mock.calls.map((c) => c[1])
			.filter((m) => m.type === "permission_request");
		expect(permMsgs).toHaveLength(2);
		expect(permMsgs[0]).toMatchObject({
			requestId: "perm-1",
			always: ["git status"],
		});
		expect(permMsgs[1]).toMatchObject({
			requestId: "perm-2",
			always: ["src/a.ts"],
		});
	});

	it("blocks invalid sessionId in handleDeleteSession and out-of-workspace dir in handleMoveSession", async () => {
		const deps = createMockHandlerDeps();

		await handleDeleteSession(deps, "client-1", {
			sessionId: "../../etc/passwd",
		});
		expect(deps.messageCache.remove).not.toHaveBeenCalled();
		expect(deps.sessionMgr.deleteSession).not.toHaveBeenCalled();

		const sub = makeTempDir("move-sess-");
		mkdirSync(join(sub, "ok"), { recursive: true });
		try {
			await handleMoveSession(deps, "client-1", {
				sessionId: "ses_1",
				directory: "/etc",
			});
			expect(deps.client.moveSession).not.toHaveBeenCalled();
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
				"client-1",
				expect.objectContaining({ type: "error", code: "FORBIDDEN_PATH" }),
			);
		} finally {
			rmSync(sub, { recursive: true, force: true });
		}
	});
});
