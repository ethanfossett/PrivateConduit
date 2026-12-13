// ─── Track 2C Regression Tests: Daemon, Instance, PTY & Session Manager ─────

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleClientConnected } from "../../../src/lib/bridges/client-init.js";
import { Daemon } from "../../../src/lib/daemon/daemon.js";
import type { DaemonIPCContext } from "../../../src/lib/daemon/daemon-ipc.js";
import {
	closeIPCServer,
	type DaemonLifecycleContext,
	MAX_IPC_LINE_BYTES,
	startIPCServer,
} from "../../../src/lib/daemon/daemon-lifecycle.js";
import { ProjectRegistry } from "../../../src/lib/daemon/project-registry.js";
import { ServiceRegistry } from "../../../src/lib/daemon/service-registry.js";
import { handlePtyCreate } from "../../../src/lib/handlers/terminal.js";
import { InstanceManager } from "../../../src/lib/instance/instance-manager.js";
import {
	MAX_INJECTED_SYSTEM_PROMPTS,
	OpenCodeClient,
} from "../../../src/lib/instance/opencode-client.js";
import { createSilentLogger, type Logger } from "../../../src/lib/logger.js";
import {
	PtyManager,
	type PtyUpstream,
} from "../../../src/lib/relay/pty-manager.js";
import * as relaySettingsMod from "../../../src/lib/relay/relay-settings.js";
import {
	SearchCancelledError,
	SessionManager,
} from "../../../src/lib/session/session-manager.js";
import type { StoredProject } from "../../../src/lib/types.js";
import {
	createMockClientInitDeps,
	createMockHandlerDeps,
	failingRelayFactory,
	immediateRelayFactory,
} from "../../helpers/mock-factories.js";

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function makeProject(slug: string, dir?: string): StoredProject {
	return {
		slug,
		directory: dir ?? `/tmp/conduit-test-${slug}`,
		title: slug,
		lastUsed: Date.now(),
	};
}

function createSpyLogger(): {
	log: Logger;
	debug: ReturnType<typeof vi.fn>;
	warn: ReturnType<typeof vi.fn>;
} {
	const debug = vi.fn();
	const warn = vi.fn();
	const log: Logger = {
		debug,
		verbose: vi.fn(),
		info: vi.fn(),
		warn,
		error: vi.fn(),
		child: () => log,
	};
	return { log, debug, warn };
}

// ─── 1. Managed OpenCode 64 KB Pipe Deadlock ────────────────────────────────

describe("Track 2C #1 — Managed OpenCode pipe draining", () => {
	it("drains >128 KiB stdout/stderr from a real piped child without deadlocking", async () => {
		const registry = new ServiceRegistry();
		const { log, debug, warn } = createSpyLogger();
		const mgr = new InstanceManager(registry, {
			log,
			healthPollIntervalMs: 60_000,
		});

		let exitPromise!: Promise<number | null>;
		mgr.setSpawner(async () => {
			// Real Node child emitting 140 KiB on stdout and 80 KiB on stderr (> Linux 64 KiB pipe buffer)
			const proc = spawn(
				process.execPath,
				[
					"-e",
					[
						'const chunk = "A".repeat(1024) + "\\n";',
						"for (let i = 0; i < 140; i++) process.stdout.write(chunk);",
						'const errChunk = "E".repeat(1024) + "\\n";',
						"for (let i = 0; i < 80; i++) process.stderr.write(errChunk);",
					].join(" "),
				],
				{ stdio: "pipe" },
			);
			exitPromise = new Promise((resolve) => {
				proc.once("exit", (code) => resolve(code));
			});
			await new Promise<void>((resolve, reject) => {
				proc.once("spawn", () => resolve());
				proc.once("error", reject);
			});
			// biome-ignore lint/style/noNonNullAssertion: safe after spawn event
			return { pid: proc.pid!, process: proc };
		});
		mgr.setHealthChecker(async () => true);

		mgr.addInstance("noisy", { name: "Noisy", port: 4199, managed: true });
		await mgr.startInstance("noisy");

		const exitCode = await exitPromise;
		expect(exitCode).toBe(0);
		expect(debug).toHaveBeenCalled();
		expect(warn).toHaveBeenCalled();

		await registry.drainAll();
	});

	it("caps individual log lines at 4 KiB and cleans up stream listeners on stop", async () => {
		const registry = new ServiceRegistry();
		const { log, debug, warn } = createSpyLogger();
		const mgr = new InstanceManager(registry, {
			log,
			healthPollIntervalMs: 60_000,
		});

		const stdout = new PassThrough();
		const stderr = new PassThrough();
		const fakeProc = Object.assign(new EventEmitter(), {
			pid: 4242,
			stdout,
			stderr,
			kill: vi.fn(),
		});

		mgr.setSpawner(async () => ({
			pid: 4242,
			process: fakeProc as unknown as import("node:child_process").ChildProcess,
		}));
		mgr.setHealthChecker(async () => true);

		mgr.addInstance("cap", { name: "Cap", port: 4198, managed: true });
		await mgr.startInstance("cap");

		expect(stdout.listenerCount("data")).toBe(1);
		expect(stderr.listenerCount("data")).toBe(1);

		// Emit a 10 KiB line without newline and then a newline
		stdout.write(`${"X".repeat(10_000)}\n`);
		stderr.write("err-line\n");

		for (const call of debug.mock.calls) {
			const msg = call[1] as string;
			expect(msg.length).toBeLessThanOrEqual(4096);
		}
		expect(warn).toHaveBeenCalledWith(
			{ instanceId: "cap", stream: "stderr" },
			"err-line",
		);

		mgr.stopInstance("cap");
		expect(stdout.listenerCount("data")).toBe(0);
		expect(stderr.listenerCount("data")).toBe(0);
		await registry.drainAll();
	});
});

// ─── 2. Error-State Recovery, Health Checker & Tracked Prefetch ─────────────

describe("Track 2C #2 — ProjectRegistry.resetError & Daemon health/prefetch", () => {
	const daemons: Daemon[] = [];
	const dirs: string[] = [];
	const origPassword = process.env["OPENCODE_SERVER_PASSWORD"];

	afterEach(async () => {
		vi.restoreAllMocks();
		if (origPassword === undefined) {
			delete process.env["OPENCODE_SERVER_PASSWORD"];
		} else {
			process.env["OPENCODE_SERVER_PASSWORD"] = origPassword;
		}
		while (daemons.length > 0) {
			await daemons.pop()?.stop();
		}
		while (dirs.length > 0) {
			const d = dirs.pop();
			if (d) rmSync(d, { recursive: true, force: true });
		}
	});

	it("ProjectRegistry.resetError resets error entries to registering and returns false otherwise", async () => {
		const reg = new ProjectRegistry(new ServiceRegistry());

		// Unknown slug
		expect(reg.resetError("missing")).toBe(false);

		// Registering slug
		reg.addWithoutRelay(makeProject("reg-only"), { silent: true });
		expect(reg.resetError("reg-only")).toBe(false);

		// Ready slug
		reg.add(makeProject("ready-one"), immediateRelayFactory());
		await vi.waitFor(() => expect(reg.isReady("ready-one")).toBe(true));
		expect(reg.resetError("ready-one")).toBe(false);
		expect(reg.isReady("ready-one")).toBe(true);

		// Error slug -> reset to registering
		reg.add(makeProject("broken"), failingRelayFactory("boom"));
		await vi.waitFor(() => expect(reg.get("broken")?.status).toBe("error"));
		expect(reg.resetError("broken")).toBe(true);
		expect(reg.get("broken")?.status).toBe("registering");
		// Calling again returns false (already registering)
		expect(reg.resetError("broken")).toBe(false);

		await reg.drain();
	});

	it("Daemon resets error-state projects without throwing when instance becomes healthy", async () => {
		const tmpDir = makeTempDir("daemon-2c-reset-");
		dirs.push(tmpDir);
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

		d.registry.add(makeProject("errored", tmpDir), failingRelayFactory("down"));
		await vi.waitFor(() =>
			expect(d.registry.get("errored")?.status).toBe("error"),
		);

		// Trigger instance status_changed -> healthy
		const instMgr = (d as unknown as { instanceManager: InstanceManager })
			.instanceManager;
		expect(() => {
			instMgr.emit("status_changed", {
				id: "default",
				name: "Default",
				port: 4096,
				managed: false,
				status: "healthy",
				restartCount: 0,
				createdAt: Date.now(),
			});
		}).not.toThrow();

		expect(d.registry.get("errored")?.status).toBe("registering");
	});

	it("Daemon health checker uses configured external URL, probes /api/location with AbortSignal, falls back on 404, and enforces loopback password guard", async () => {
		process.env["OPENCODE_SERVER_PASSWORD"] = "host-secret";
		const origRemote = process.env["CONDUIT_ALLOW_REMOTE_INSTANCES"];
		process.env["CONDUIT_ALLOW_REMOTE_INSTANCES"] = "1";

		try {
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async (input, _init) => {
					const url = String(input);
					if (url.endsWith("/api/location") && url.includes("4111")) {
						return new Response("not found", { status: 404 });
					}
					return new Response("ok", { status: 200 });
				});

			const tmpDir = makeTempDir("daemon-2c-health-");
			dirs.push(tmpDir);
			const d = new Daemon({
				port: 0,
				configDir: tmpDir,
				socketPath: join(tmpDir, "relay.sock"),
				pidPath: join(tmpDir, "daemon.pid"),
				logPath: join(tmpDir, "daemon.log"),
				smartDefault: false,
			});
			daemons.push(d);

			const instMgr = (d as unknown as { instanceManager: InstanceManager })
				.instanceManager;
			const healthChecker = (
				instMgr as unknown as {
					healthChecker: (
						port: number,
						inst: import("../../../src/lib/types.js").OpenCodeInstance,
					) => Promise<boolean>;
				}
			).healthChecker;

			// 1. Remote external URL with trailing slash -> must hit external URL /api/location, pass AbortSignal, and NOT send global host password
			const remoteInst = instMgr.addInstance("remote-ext", {
				name: "Remote",
				port: 9999,
				managed: false,
				url: "https://remote.example.com:8443/",
			});
			const remoteOk = await healthChecker(remoteInst.port, remoteInst);
			expect(remoteOk).toBe(true);
			const remoteCall = fetchSpy.mock.calls.find(
				(c) => String(c[0]) === "https://remote.example.com:8443/api/location",
			);
			expect(remoteCall).toBeDefined();
			expect(remoteCall?.[1]?.signal).toBeInstanceOf(AbortSignal);
			const remoteHeaders = remoteCall?.[1]?.headers as
				| Record<string, string>
				| undefined;
			expect(remoteHeaders?.["Authorization"]).toBeUndefined();

			// 2. Loopback instance -> gets Basic auth from global password & falls back to /health on 404
			const localInst = instMgr.addInstance("local-4111", {
				name: "Local",
				port: 4111,
				managed: true,
			});
			const localOk = await healthChecker(localInst.port, localInst);
			expect(localOk).toBe(true);
			const locCall = fetchSpy.mock.calls.find(
				(c) => String(c[0]) === "http://127.0.0.1:4111/api/location",
			);
			const healthFallbackCall = fetchSpy.mock.calls.find(
				(c) => String(c[0]) === "http://127.0.0.1:4111/health",
			);
			expect(locCall).toBeDefined();
			expect(healthFallbackCall).toBeDefined();
			const localHeaders = locCall?.[1]?.headers as
				| Record<string, string>
				| undefined;
			expect(localHeaders?.["Authorization"]).toMatch(/^Basic /);
		} finally {
			if (origRemote === undefined) {
				delete process.env["CONDUIT_ALLOW_REMOTE_INSTANCES"];
			} else {
				process.env["CONDUIT_ALLOW_REMOTE_INSTANCES"] = origRemote;
			}
		}
	});

	it("Daemon tracks prefetchSessionCounts via AsyncTracker and aborts on stop()", async () => {
		let capturedSignal: AbortSignal | undefined;
		let fetchStarted!: () => void;
		const startedPromise = new Promise<void>((r) => {
			fetchStarted = r;
		});

		vi.spyOn(globalThis, "fetch").mockImplementation(
			(_url, init) =>
				new Promise<Response>((_resolve, reject) => {
					capturedSignal = init?.signal ?? undefined;
					fetchStarted();
					capturedSignal?.addEventListener("abort", () => {
						reject(new DOMException("Aborted", "AbortError"));
					});
				}),
		);

		const tmpDir = makeTempDir("daemon-2c-prefetch-");
		dirs.push(tmpDir);
		const d = new Daemon({
			port: 0,
			configDir: tmpDir,
			socketPath: join(tmpDir, "relay.sock"),
			pidPath: join(tmpDir, "daemon.pid"),
			logPath: join(tmpDir, "daemon.log"),
			opencodeUrl: "http://127.0.0.1:4096",
			smartDefault: false,
		});
		daemons.push(d);

		// Pre-register a project without persisted count before start() triggers prefetch
		d.registry.addWithoutRelay(makeProject("pref-proj", tmpDir), {
			silent: true,
		});

		await d.start();
		await startedPromise;

		expect(capturedSignal).toBeInstanceOf(AbortSignal);
		expect(capturedSignal?.aborted).toBe(false);

		const tracker = (d as unknown as { tracker: { pendingCount: number } })
			.tracker;
		expect(tracker.pendingCount).toBeGreaterThanOrEqual(1);

		await d.stop();
		daemons.pop();

		expect(capturedSignal?.aborted).toBe(true);
		expect(tracker.pendingCount).toBe(0);
	});
});

// ─── 3. ServiceRegistry.unregister ──────────────────────────────────────────

describe("Track 2C #3 — ServiceRegistry.unregister", () => {
	it("unregisters a service and skips it during drainAll", async () => {
		const registry = new ServiceRegistry();
		const s1 = { drain: vi.fn().mockResolvedValue(undefined) };
		const s2 = { drain: vi.fn().mockResolvedValue(undefined) };

		registry.register(s1);
		registry.register(s2);
		expect(registry.size).toBe(2);

		expect(registry.unregister(s1)).toBe(true);
		expect(registry.unregister(s1)).toBe(false);
		expect(registry.size).toBe(1);

		await registry.drainAll();
		expect(s1.drain).not.toHaveBeenCalled();
		expect(s2.drain).toHaveBeenCalledTimes(1);
		expect(registry.size).toBe(0);
	});
});

// ─── 4. IPC Per-Socket Serialization & 64 KiB Line Cap ──────────────────────

describe("Track 2C #4 — IPC per-socket serialization & 64 KiB line cap", () => {
	let tmpDir: string;
	let ctx: DaemonLifecycleContext;

	function makeIpcContext(
		overrides?: Partial<DaemonIPCContext>,
	): DaemonIPCContext {
		return {
			addProject: vi.fn().mockResolvedValue({
				slug: "p",
				directory: "/tmp/p",
				title: "p",
			}),
			removeProject: vi.fn().mockResolvedValue(undefined),
			getProjects: vi.fn().mockReturnValue([]),
			setProjectTitle: vi.fn(),
			getPinHash: () => null,
			setPinHash: vi.fn(),
			getKeepAwake: () => false,
			setKeepAwake: () => ({ supported: false, active: false }),
			setKeepAwakeCommand: vi.fn(),
			persistConfig: vi.fn(),
			scheduleShutdown: vi.fn(),
			getInstances: () => [],
			getInstance: () => undefined,
			addInstance: vi.fn(),
			removeInstance: vi.fn(),
			startInstance: vi.fn().mockResolvedValue(undefined),
			stopInstance: vi.fn(),
			updateInstance: vi.fn(),
			...overrides,
		};
	}

	afterEach(async () => {
		if (ctx?.ipcServer) {
			for (const s of ctx.ipcClients) s.destroy();
			await closeIPCServer(ctx);
		}
		if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
	});

	it("rejects IPC frames exceeding 64 KiB (with or without newline) and destroys socket", async () => {
		tmpDir = makeTempDir("ipc-cap-");
		const socketPath = join(tmpDir, "relay.sock");
		ctx = {
			port: 0,
			host: "127.0.0.1",
			httpServer: null,
			onboardingServer: null,
			upgradeServer: null,
			ipcServer: null,
			ipcClients: new Set(),
			clientCount: 0,
			socketPath,
			router: null,
		};

		await startIPCServer(ctx, makeIpcContext(), () => ({
			ok: true,
			uptime: 1,
			port: 0,
			host: "127.0.0.1",
			projectCount: 0,
			sessionCount: 0,
			clientCount: 0,
			pinEnabled: false,
			tlsEnabled: false,
			keepAwake: false,
			projects: [],
		}));

		expect(statSync(socketPath).mode & 0o777).toBe(0o600);

		const responseText = await new Promise<string>((resolve, reject) => {
			let data = "";
			const client: Socket = connect(socketPath, () => {
				// Send >64 KiB without a trailing newline across two chunks
				client.write("x".repeat(40 * 1024));
				client.write("y".repeat(30 * 1024));
			});
			client.on("data", (chunk) => {
				data += chunk.toString("utf-8");
			});
			client.on("close", () => resolve(data));
			client.on("error", reject);
		});

		expect(MAX_IPC_LINE_BYTES).toBe(64 * 1024);
		const parsed = JSON.parse(responseText.trim()) as {
			ok: boolean;
			error: string;
		};
		expect(parsed).toEqual({ ok: false, error: "IPC message too large" });
	});

	it("executes pipelined commands on a single socket strictly in FIFO order", async () => {
		tmpDir = makeTempDir("ipc-fifo-");
		const socketPath = join(tmpDir, "relay.sock");
		ctx = {
			port: 0,
			host: "127.0.0.1",
			httpServer: null,
			onboardingServer: null,
			upgradeServer: null,
			ipcServer: null,
			ipcClients: new Set(),
			clientCount: 0,
			socketPath,
			router: null,
		};

		const executionOrder: string[] = [];
		const ipcCtx = makeIpcContext({
			addProject: vi.fn(async (dir: string) => {
				executionOrder.push(`start:${dir}`);
				// First call is intentionally slower than second call
				const delay = dir.endsWith("first") ? 60 : 5;
				await new Promise((r) => setTimeout(r, delay));
				executionOrder.push(`end:${dir}`);
				return { slug: dir, directory: dir, title: dir };
			}),
		});

		await startIPCServer(ctx, ipcCtx, () => ({
			ok: true,
			uptime: 1,
			port: 0,
			host: "127.0.0.1",
			projectCount: 0,
			sessionCount: 0,
			clientCount: 0,
			pinEnabled: false,
			tlsEnabled: false,
			keepAwake: false,
			projects: [],
		}));

		const lines = await new Promise<string[]>((resolve, reject) => {
			let buf = "";
			const received: string[] = [];
			const client = connect(socketPath, () => {
				// Pipeline two commands in separate back-to-back writes
				client.write(
					`${JSON.stringify({ cmd: "add_project", directory: "/tmp/first" })}\n`,
				);
				client.write(
					`${JSON.stringify({ cmd: "add_project", directory: "/tmp/second" })}\n`,
				);
			});
			client.on("data", (chunk) => {
				buf += chunk.toString("utf-8");
				let idx: number;
				while ((idx = buf.indexOf("\n")) !== -1) {
					received.push(buf.slice(0, idx));
					buf = buf.slice(idx + 1);
				}
				if (received.length >= 2) {
					client.end();
					resolve(received);
				}
			});
			client.on("error", reject);
		});

		// Must finish "first" completely before starting "second"
		expect(executionOrder).toEqual([
			"start:/tmp/first",
			"end:/tmp/first",
			"start:/tmp/second",
			"end:/tmp/second",
		]);
		const r1 = JSON.parse(lines[0] ?? "{}") as { slug?: string };
		const r2 = JSON.parse(lines[1] ?? "{}") as { slug?: string };
		expect(r1.slug).toBe("/tmp/first");
		expect(r2.slug).toBe("/tmp/second");
	});
});

// ─── 5. OpenCodeClient Timeouts & Bounded injectedSystemPrompts ─────────────

describe("Track 2C #5 — OpenCodeClient timeouts & bounded injectedSystemPrompts", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("passes AbortSignal.timeout(this.timeout) on getFileContent and writeFile", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
			(_url, init) =>
				new Promise<Response>((_resolve, reject) => {
					const sig = init?.signal;
					expect(sig).toBeInstanceOf(AbortSignal);
					sig?.addEventListener("abort", () => {
						reject(sig.reason ?? new DOMException("Timeout", "TimeoutError"));
					});
				}),
		);

		const client = new OpenCodeClient({
			baseUrl: "http://127.0.0.1:4096",
			timeout: 30,
			retries: 0,
		});

		await expect(client.getFileContent("slow.txt")).rejects.toThrow();
		await expect(client.writeFile("slow.txt", "data")).rejects.toThrow();
		expect(fetchSpy).toHaveBeenCalledTimes(2);
	});

	it("bounds injectedSystemPrompts to MAX_INJECTED_SYSTEM_PROMPTS (500) using LRU eviction", async () => {
		const syntheticCalls: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
			const u = String(url);
			if (u.endsWith("/synthetic")) {
				syntheticCalls.push(u);
			}
			return new Response(JSON.stringify({ data: {} }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		});

		const client = new OpenCodeClient({
			baseUrl: "http://127.0.0.1:4096",
			retries: 0,
		});

		const total = MAX_INJECTED_SYSTEM_PROMPTS + 5;
		for (let i = 0; i < total; i++) {
			await client.sendMessageAsync(`ses_${i}`, {
				text: "hi",
				system: `sys-${i}`,
			});
		}
		expect(syntheticCalls).toHaveLength(total);

		// Most recent session is still cached -> no extra /synthetic call
		syntheticCalls.length = 0;
		await client.sendMessageAsync(`ses_${total - 1}`, {
			text: "hi again",
			system: `sys-${total - 1}`,
		});
		expect(syntheticCalls).toHaveLength(0);

		// Oldest session (ses_0) was evicted -> re-injects /synthetic
		await client.sendMessageAsync("ses_0", {
			text: "hi again",
			system: "sys-0",
		});
		expect(syntheticCalls).toHaveLength(1);
	});
});

// ─── 6. Orphaned Persistent PTY Reap & Single-Chunk Scrollback Clamp ────────

describe("Track 2C #6 — Orphaned PTY reap & single-chunk scrollback clamp", () => {
	it("reaps local + upstream persistent PTY when connectPtyUpstream fails", async () => {
		const deps = createMockHandlerDeps();
		vi.mocked(deps.wsHandler.getClientSession).mockReturnValue("session-1");
		vi.mocked(deps.connectPtyUpstream).mockRejectedValue(
			new Error("upstream WS failed"),
		);

		await handlePtyCreate(deps, "client-1", {});

		expect(deps.ptyManager.closeSession).toHaveBeenCalledWith("pty-1");
		expect(deps.client.deletePersistentPty).toHaveBeenCalledWith("pty-1");
		expect(deps.wsHandler.broadcast).toHaveBeenCalledWith({
			type: "pty_deleted",
			ptyId: "pty-1",
		});
		expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
			"client-1",
			expect.objectContaining({ type: "error", code: "PTY_CONNECT_FAILED" }),
		);
	});

	it("still cleans up browser state if reaping upstream PTY throws", async () => {
		const deps = createMockHandlerDeps();
		vi.mocked(deps.wsHandler.getClientSession).mockReturnValue("session-1");
		vi.mocked(deps.connectPtyUpstream).mockRejectedValue(
			new Error("upstream WS failed"),
		);
		vi.mocked(deps.client.deletePersistentPty).mockRejectedValue(
			new Error("delete failed"),
		);

		await handlePtyCreate(deps, "client-1", {});

		expect(deps.ptyManager.closeSession).toHaveBeenCalledWith("pty-1");
		expect(deps.client.deletePersistentPty).toHaveBeenCalledWith("pty-1");
		expect(deps.wsHandler.broadcast).toHaveBeenCalledWith({
			type: "pty_deleted",
			ptyId: "pty-1",
		});
		expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
			"client-1",
			expect.objectContaining({ type: "error", code: "PTY_CONNECT_FAILED" }),
		);
	});

	it("PtyManager.appendScrollback clamps a single oversized chunk to scrollbackMax", () => {
		const mgr = new PtyManager({
			log: createSilentLogger(),
			scrollbackMax: 50 * 1024,
		});
		const upstream: PtyUpstream = {
			readyState: 1,
			send: vi.fn(),
			close: vi.fn(),
			terminate: vi.fn(),
		};
		mgr.registerSession("pty-big", upstream);

		const hugeChunk = `${"A".repeat(150 * 1024)}${"Z".repeat(50 * 1024)}`;
		mgr.appendScrollback("pty-big", hugeChunk);

		const retained = mgr.getScrollback("pty-big");
		expect(retained.length).toBe(50 * 1024);
		expect(retained).toBe("Z".repeat(50 * 1024));
		expect(mgr.getSession("pty-big")?.scrollbackSize).toBe(50 * 1024);
	});
});

// ─── 7. Per-Client SessionManager State, roots Title Guard & client-init ────

describe("Track 2C #7 — SessionManager per-client isolation & client-init parallelization", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("preserves cached subagent titles when listSessions({ roots: true }) is called", async () => {
		const listSessions = vi
			.fn()
			.mockResolvedValueOnce([
				{ id: "root-1", title: "Root 1", time: { created: 1, updated: 2 } },
				{
					id: "sub-1",
					title: "Subagent Task",
					parentID: "root-1",
					time: { created: 2, updated: 3 },
				},
			])
			.mockResolvedValueOnce([
				{
					id: "root-1",
					title: "Root 1 Updated",
					time: { created: 1, updated: 4 },
				},
			]);

		const mgr = new SessionManager({
			client: { listSessions } as unknown as OpenCodeClient,
		});

		await mgr.listSessions();
		expect(mgr.getCachedSessionTitle("root-1")).toBe("Root 1");
		expect(mgr.getCachedSessionTitle("sub-1")).toBe("Subagent Task");

		await mgr.listSessions({ roots: true });
		expect(mgr.getCachedSessionTitle("root-1")).toBe("Root 1 Updated");
		// Subagent title MUST survive roots-only fetch
		expect(mgr.getCachedSessionTitle("sub-1")).toBe("Subagent Task");
	});

	it("isolates paginationCursors per client and clears across all clients when clientId is omitted", async () => {
		const getMessagesPage = vi.fn(
			async (_sessionId: string, opts?: { before?: string }) => {
				if (!opts?.before) {
					return [{ id: "m10" }, { id: "m11" }];
				}
				if (opts.before === "m10") {
					return [{ id: "m5" }, { id: "m6" }];
				}
				if (opts.before === "m5") {
					return [{ id: "m1" }];
				}
				return [];
			},
		);

		const mgr = new SessionManager({
			client: { getMessagesPage } as unknown as OpenCodeClient,
			historyPageSize: 2,
		});

		// Client A loads page 0 (cursor -> m10), then page 1 (cursor -> m5)
		await mgr.loadHistory("ses_1", 0, "client-a");
		await mgr.loadHistory("ses_1", 2, "client-a");

		// Client B loads page 0 (cursor -> m10) — must NOT overwrite Client A's m5 cursor
		await mgr.loadHistory("ses_1", 0, "client-b");

		// Client A paginates again -> must use m5
		await mgr.loadHistory("ses_1", 4, "client-a");
		expect(getMessagesPage).toHaveBeenLastCalledWith("ses_1", {
			limit: 2,
			before: "m5",
		});

		// Client B paginates -> must use m10
		await mgr.loadHistory("ses_1", 2, "client-b");
		expect(getMessagesPage).toHaveBeenLastCalledWith("ses_1", {
			limit: 2,
			before: "m10",
		});

		// Clearing only client-a leaves client-b intact
		mgr.clearPaginationCursor("ses_1", "client-a");
		expect(await mgr.loadHistory("ses_1", 6, "client-a")).toEqual({
			messages: [],
			hasMore: false,
		});

		// Client B still has its cursor (m5)
		await mgr.loadHistory("ses_1", 4, "client-b");
		expect(getMessagesPage).toHaveBeenLastCalledWith("ses_1", {
			limit: 2,
			before: "m5",
		});

		// Global clearPaginationCursor(sessionId) clears ALL clients
		mgr.seedPaginationCursor("ses_1", "m9", "client-a");
		mgr.clearPaginationCursor("ses_1");
		expect(await mgr.loadHistory("ses_1", 2, "client-a")).toEqual({
			messages: [],
			hasMore: false,
		});
		expect(await mgr.loadHistory("ses_1", 2, "client-b")).toEqual({
			messages: [],
			hasMore: false,
		});
	});

	it("isolates activeSearches per client and clearClientState cleans up cursors + aborts search", async () => {
		const resolvers = new Map<
			string,
			(v: {
				sessions: Array<{
					id: string;
					title: string;
					time: { created: number; updated: number };
				}>;
				cursor: { previous: null; next: null };
			}) => void
		>();

		const listSessionsPage = vi.fn(
			(opts: { search?: string; signal?: AbortSignal }) =>
				new Promise((resolve, reject) => {
					const q = opts.search ?? "";
					opts.signal?.addEventListener("abort", () =>
						reject(new Error("aborted")),
					);
					resolvers.set(q, resolve);
				}),
		);

		const mgr = new SessionManager({
			client: { listSessionsPage } as unknown as OpenCodeClient,
		});

		// Client A and Client B search concurrently — neither aborts the other
		const a1 = mgr.searchSessionsPage("alpha-1", { clientId: "client-a" });
		const b1 = mgr.searchSessionsPage("beta-1", { clientId: "client-b" });

		// Client A starts a newer search -> aborts a1 ONLY, b1 stays alive
		const a2 = mgr.searchSessionsPage("alpha-2", { clientId: "client-a" });
		await expect(a1).rejects.toBeInstanceOf(SearchCancelledError);

		// clearClientState("client-a") aborts a2 and drops client-a's cursors, leaves b1 untouched
		mgr.seedPaginationCursor("ses_1", "m1", "client-a");
		mgr.clearClientState("client-a");
		await expect(a2).rejects.toBeInstanceOf(SearchCancelledError);
		expect(await mgr.loadHistory("ses_1", 2, "client-a")).toEqual({
			messages: [],
			hasMore: false,
		});

		resolvers.get("beta-1")?.({
			sessions: [
				{ id: "ses_b", title: "Beta", time: { created: 1, updated: 2 } },
			],
			cursor: { previous: null, next: null },
		});
		const bRes = await b1;
		expect(bRes.sessions.map((s) => s.id)).toEqual(["ses_b"]);
	});

	it("client-init loads relay settings once and parallelizes independent REST fetches", async () => {
		const loadSettingsSpy = vi
			.spyOn(relaySettingsMod, "loadRelaySettings")
			.mockReturnValue({
				sessionAgents: { "session-1": "coder" },
				sessionVariants: { "session-1": "high" },
			});

		let inFlight = 0;
		let maxInFlight = 0;
		const deferreds: Array<() => void> = [];
		const gate = <T>(val: T) =>
			new Promise<T>((resolve) => {
				inFlight++;
				maxInFlight = Math.max(maxInFlight, inFlight);
				deferreds.push(() => {
					inFlight--;
					resolve(val);
				});
			});

		const deps = createMockClientInitDeps({
			configDir: "/tmp/fake-config-dir",
		});
		vi.mocked(deps.overrides.isModelUserSelected).mockReturnValue(true);
		vi.mocked(deps.overrides.getModel).mockReturnValue({
			providerID: "openai",
			modelID: "gpt-4",
		});
		vi.mocked(deps.client.listPendingPermissions).mockImplementation(() =>
			gate([]),
		);
		vi.mocked(deps.client.listPendingQuestions).mockImplementation(() =>
			gate([]),
		);
		vi.mocked(deps.client.listAgents).mockImplementation(() =>
			gate([{ id: "coder", name: "coder" }]),
		);
		vi.mocked(deps.client.listProviders).mockImplementation(() =>
			gate({
				providers: [
					{
						id: "openai",
						name: "OpenAI",
						models: [{ id: "gpt-4", name: "GPT-4", variants: { high: {} } }],
					},
				],
				defaults: { openai: "gpt-4" },
				connected: ["openai"],
			}),
		);

		const initPromise = handleClientConnected(deps, "client-1", "session-1");

		// Wait one tick so all parallel promises start before any resolves
		await new Promise((r) => setTimeout(r, 10));
		expect(maxInFlight).toBe(4);

		for (const release of deferreds) release();
		await initPromise;

		// loadRelaySettings was called ONCE (not twice for agent + variant sections)
		expect(loadSettingsSpy).toHaveBeenCalledTimes(1);
		expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
			"client-1",
			expect.objectContaining({ type: "agent_info", agent: "coder" }),
		);
		expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
			"client-1",
			expect.objectContaining({ type: "variant_info", variant: "high" }),
		);
	});
});
