import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AsyncTracker } from "../../../src/lib/daemon/async-tracker.js";
import {
	type DaemonConfig,
	saveDaemonConfig,
} from "../../../src/lib/daemon/config-persistence.js";
import { Daemon } from "../../../src/lib/daemon/daemon.js";
import {
	buildConfig,
	ConfigSaveQueue,
	rehydrateDaemonConfig,
	resolveAndValidateProjectPath,
} from "../../../src/lib/daemon/daemon-config-store.js";
import {
	discoverProjects,
	prefetchSessionCounts,
	resolveSmartDefaultInstance,
} from "../../../src/lib/daemon/daemon-discovery.js";
import {
	type DaemonWsUpgradeDeps,
	handleWsUpgradeRequest,
} from "../../../src/lib/daemon/daemon-ws-upgrade.js";
import { ProjectRegistry } from "../../../src/lib/daemon/project-registry.js";
import { ServiceRegistry } from "../../../src/lib/daemon/service-registry.js";
import { InstanceManager } from "../../../src/lib/instance/instance-manager.js";
import { createSilentLogger } from "../../../src/lib/logger.js";
import type { ProjectRelay } from "../../../src/lib/relay/relay-stack.js";

function createMockSocket() {
	const chunks: string[] = [];
	let destroyed = false;
	const socket = {
		get destroyed() {
			return destroyed;
		},
		writable: true,
		write: vi.fn((chunk: string) => {
			chunks.push(chunk);
			return true;
		}),
		destroy: vi.fn(() => {
			destroyed = true;
		}),
	} as unknown as Duplex & {
		write: ReturnType<typeof vi.fn>;
		destroy: ReturnType<typeof vi.fn>;
	};
	return { socket, chunks };
}

function createMockReq(
	url: string,
	headers: Record<string, string> = {},
): IncomingMessage {
	return {
		url,
		headers: {
			host: "127.0.0.1:2633",
			origin: "http://127.0.0.1:2633",
			...headers,
		},
	} as unknown as IncomingMessage;
}

describe("daemon-ws-upgrade", () => {
	it("rejects cross-origin CSWSH upgrade attempts immediately", async () => {
		const { socket } = createMockSocket();
		const ensureRelayStarted = vi.fn();
		const deps: DaemonWsUpgradeDeps = {
			isTlsEnabled: () => false,
			hasPin: () => false,
			checkAuth: () => true,
			isShuttingDown: () => false,
			ensureRelayStarted,
			waitForRelay: vi.fn(),
			touchLastUsed: vi.fn(),
			log: createSilentLogger(),
		};

		await handleWsUpgradeRequest(
			createMockReq("/p/demo/ws", { origin: "https://evil.example" }),
			socket,
			Buffer.alloc(0),
			deps,
		);

		expect(socket.destroy).toHaveBeenCalledTimes(1);
		expect(ensureRelayStarted).not.toHaveBeenCalled();
	});

	it("rejects non-matching URLs", async () => {
		const { socket } = createMockSocket();
		const ensureRelayStarted = vi.fn();
		await handleWsUpgradeRequest(
			createMockReq("/api/status"),
			socket,
			Buffer.alloc(0),
			{
				isTlsEnabled: () => false,
				hasPin: () => false,
				checkAuth: () => true,
				isShuttingDown: () => false,
				ensureRelayStarted,
				waitForRelay: vi.fn(),
				touchLastUsed: vi.fn(),
				log: createSilentLogger(),
			},
		);
		expect(socket.destroy).toHaveBeenCalledTimes(1);
		expect(ensureRelayStarted).not.toHaveBeenCalled();
	});

	it("enforces PIN auth gate before lazy relay startup", async () => {
		const { socket } = createMockSocket();
		const ensureRelayStarted = vi.fn();
		await handleWsUpgradeRequest(
			createMockReq("/p/demo/ws"),
			socket,
			Buffer.alloc(0),
			{
				isTlsEnabled: () => false,
				hasPin: () => true,
				checkAuth: () => false,
				isShuttingDown: () => false,
				ensureRelayStarted,
				waitForRelay: vi.fn(),
				touchLastUsed: vi.fn(),
				log: createSilentLogger(),
			},
		);
		expect(socket.destroy).toHaveBeenCalledTimes(1);
		expect(ensureRelayStarted).not.toHaveBeenCalled();
	});

	it("triggers lazy relay start, touches lastUsed, and delegates upgrade on success", async () => {
		const { socket } = createMockSocket();
		const handleUpgrade = vi.fn();
		const ensureRelayStarted = vi.fn();
		const touchLastUsed = vi.fn();
		const fakeRelay = {
			wsHandler: { handleUpgrade },
		} as unknown as ProjectRelay;

		const req = createMockReq("/p/my-app/ws?token=1");
		const head = Buffer.from("abc");
		await handleWsUpgradeRequest(req, socket, head, {
			isTlsEnabled: () => false,
			hasPin: () => true,
			checkAuth: () => true,
			isShuttingDown: () => false,
			ensureRelayStarted,
			waitForRelay: vi.fn().mockResolvedValue(fakeRelay),
			touchLastUsed,
			log: createSilentLogger(),
		});

		expect(ensureRelayStarted).toHaveBeenCalledWith("my-app");
		expect(touchLastUsed).toHaveBeenCalledWith("my-app");
		expect(handleUpgrade).toHaveBeenCalledWith(req, socket, head);
	});

	it("writes 503 Service Unavailable and destroys socket when waitForRelay fails", async () => {
		const { socket, chunks } = createMockSocket();
		await handleWsUpgradeRequest(
			createMockReq("/p/broken/ws"),
			socket,
			Buffer.alloc(0),
			{
				isTlsEnabled: () => false,
				hasPin: () => false,
				checkAuth: () => true,
				isShuttingDown: () => false,
				ensureRelayStarted: vi.fn(),
				waitForRelay: vi.fn().mockRejectedValue(new Error("Relay timeout")),
				touchLastUsed: vi.fn(),
				log: createSilentLogger(),
			},
		);

		expect(chunks.join("")).toContain("HTTP/1.1 503 Service Unavailable");
		expect(socket.destroy).toHaveBeenCalledTimes(1);
	});
});

describe("daemon-config-store", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const d of tempDirs.splice(0)) {
			rmSync(d, { recursive: true, force: true });
		}
	});

	it("coalesces rapid scheduleConfigSave calls into at most 2 serialized writes", async () => {
		let releaseFirst!: () => void;
		const saves: number[] = [];
		const queue = new ConfigSaveQueue(async (cfg) => {
			saves.push(cfg.port);
			if (saves.length === 1) {
				await new Promise<void>((r) => {
					releaseFirst = r;
				});
			}
		});

		let currentPort = 2633;
		const makeConfig = (): DaemonConfig => ({
			pid: 1,
			port: currentPort,
			pinHash: null,
			tls: false,
			debug: false,
			keepAwake: false,
			dangerouslySkipPermissions: false,
			projects: [],
		});

		queue.scheduleConfigSave(makeConfig, "/tmp");
		currentPort = 2634;
		queue.scheduleConfigSave(makeConfig, "/tmp");
		currentPort = 2635;
		queue.scheduleConfigSave(makeConfig, "/tmp");

		releaseFirst();
		await queue.flushConfigSave();

		expect(saves).toEqual([2633, 2635]);
	});

	it("serializes and rehydrates DaemonConfig round-trip", async () => {
		const dir = mkdtempSync(join(tmpdir(), "conduit-cfg-store-"));
		tempDirs.push(dir);

		const sr1 = new ServiceRegistry();
		const im1 = new InstanceManager(sr1);
		const reg1 = new ProjectRegistry(sr1);
		im1.addInstance("default", {
			name: "Primary",
			port: 4096,
			managed: false,
			url: "http://127.0.0.1:4096",
		});
		reg1.addWithoutRelay(
			{
				slug: "proj-a",
				directory: "/tmp/proj-a",
				title: "proj-a",
				lastUsed: 12345,
				instanceId: "default",
			},
			{ silent: true },
		);

		const cfg = buildConfig({
			port: 2777,
			pinHash: "hash123",
			tlsEnabled: false,
			keepAwake: true,
			keepAwakeCommand: "caffeinate",
			keepAwakeArgs: ["-i"],
			projects: reg1.allProjects(),
			registry: reg1,
			instanceManager: im1,
			dismissedPaths: new Set(["/tmp/dismissed"]),
		});
		await saveDaemonConfig(cfg, dir);

		const sr2 = new ServiceRegistry();
		const im2 = new InstanceManager(sr2);
		const reg2 = new ProjectRegistry(sr2);
		const counts = new Map<string, number>();
		const dismissed = new Set<string>();
		let kaCmd: string | undefined;
		let kaArgs: string[] | undefined;

		rehydrateDaemonConfig({
			configDir: dir,
			chatPorts: new Set(),
			instanceManager: im2,
			registry: reg2,
			persistedSessionCounts: counts,
			dismissedPaths: dismissed,
			setKeepAwakeCommand: (c) => {
				kaCmd = c;
			},
			setKeepAwakeArgs: (a) => {
				kaArgs = a;
			},
			log: createSilentLogger(),
		});

		expect(im2.getInstance("default")?.name).toBe("Primary");
		expect(reg2.has("proj-a")).toBe(true);
		expect(dismissed.has("/tmp/dismissed")).toBe(true);
		expect(kaCmd).toBe("caffeinate");
		expect(kaArgs).toEqual(["-i"]);

		await sr1.drainAll();
		await sr2.drainAll();
	});

	it("blocks null bytes and hard-blocked paths, while allowing managed worktrees", () => {
		const dir = mkdtempSync(join(tmpdir(), "conduit-path-val-"));
		tempDirs.push(dir);

		expect(() => resolveAndValidateProjectPath("", dir, [])).toThrow(
			"Invalid project directory",
		);
		expect(() => resolveAndValidateProjectPath("/tmp/a\0b", dir, [])).toThrow(
			"Invalid project directory",
		);
		expect(() => resolveAndValidateProjectPath("/etc", dir, [])).toThrow(
			/blocked/i,
		);

		const wtDir = join(dir, "worktrees", "wt-1");
		const resolved = resolveAndValidateProjectPath(wtDir, dir, []);
		expect(resolved).toContain("worktrees");
	});
});

describe("daemon-discovery", () => {
	it("registers unmanaged default when OpenCode is already reachable", async () => {
		const sr = new ServiceRegistry();
		const im = new InstanceManager(sr);

		await resolveSmartDefaultInstance({
			smartDefault: true,
			instanceManager: im,
			log: createSilentLogger(),
			probeFn: async () => true,
		});

		const inst = im.getInstance("default");
		expect(inst).toBeDefined();
		expect(inst?.managed).toBe(false);
		expect(inst?.port).toBe(4096);
		await sr.drainAll();
	});

	it("skips dismissed paths during discoverProjects", async () => {
		const sr = new ServiceRegistry();
		const reg = new ProjectRegistry(sr);
		const added: string[] = [];

		await discoverProjects({
			resolveOpencodeUrl: () => "http://127.0.0.1:4096",
			dismissedPaths: new Set(["/tmp/ignored-proj"]),
			registry: reg,
			addProject: async (dir) => {
				added.push(dir);
				const p = {
					slug: "kept-proj",
					directory: dir,
					title: "kept-proj",
					lastUsed: Date.now(),
				};
				reg.addWithoutRelay(p, { silent: true });
				return p;
			},
			listProjectsFn: async () => [
				{ worktree: "/tmp/ignored-proj" },
				{ worktree: "/tmp/kept-proj" },
				{ worktree: "/" },
			],
		});

		expect(added).toEqual(["/tmp/kept-proj"]);
		await sr.drainAll();
	});

	it("prefetches v2 session counts into persistedSessionCounts", async () => {
		const sr = new ServiceRegistry();
		const im = new InstanceManager(sr);
		const reg = new ProjectRegistry(sr);
		const tracker = new AsyncTracker();
		const counts = new Map<string, number>();

		im.addInstance("default", {
			name: "Default",
			port: 4096,
			managed: false,
			url: "http://127.0.0.1:4096",
		});
		reg.addWithoutRelay(
			{
				slug: "demo",
				directory: "/tmp/demo",
				title: "demo",
				lastUsed: Date.now(),
				instanceId: "default",
			},
			{ silent: true },
		);

		prefetchSessionCounts({
			registry: reg,
			persistedSessionCounts: counts,
			instanceManager: im,
			resolveOpencodeUrl: () => "http://127.0.0.1:4096",
			tracker,
			isShuttingDown: () => false,
			log: createSilentLogger(),
			fetchFn: (async () =>
				({
					ok: true,
					json: async () => ({ data: [{ id: "s1" }, { id: "s2" }] }),
				}) as unknown as Response) as typeof fetch,
		});

		await tracker.drain();
		expect(counts.get("demo")).toBe(2);
		await sr.drainAll();
	});
});

describe("Daemon facade invariants", () => {
	it("exposes expected public properties and prototype/static methods", () => {
		const dir = mkdtempSync(join(tmpdir(), "conduit-daemon-facade-"));
		try {
			const daemon = new Daemon({
				configDir: dir,
				port: 0,
				smartDefault: false,
			});
			expect(daemon.port).toBe(0);
			expect(daemon.configDir).toBe(dir);
			expect(daemon.registry).toBeInstanceOf(ProjectRegistry);
			expect(typeof daemon.start).toBe("function");
			expect(typeof daemon.stop).toBe("function");
			expect(typeof daemon.addProject).toBe("function");
			expect(typeof daemon.removeProject).toBe("function");
			expect(typeof daemon.getProjects).toBe("function");
			expect(typeof daemon.getInstances).toBe("function");
			expect(typeof daemon.getScanner).toBe("function");
			expect(typeof daemon.setProjectInstance).toBe("function");
			expect(typeof daemon.discoverProjects).toBe("function");
			expect(typeof daemon.getStatus).toBe("function");
			expect(typeof daemon.flushConfigSave).toBe("function");
			expect(typeof Daemon.isRunning).toBe("function");
			expect(typeof Daemon.buildSpawnConfig).toBe("function");
			expect(typeof Daemon.spawn).toBe("function");

			const status = daemon.getStatus();
			expect(status.ok).toBe(true);
			expect(status.projectCount).toBe(0);
			expect(status.pinEnabled).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
