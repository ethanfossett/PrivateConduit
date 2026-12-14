// ─── Unit Tests: Daemon Bootstrap & Service Wiring ──────────────────────────
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthManager } from "../../../src/lib/auth.js";
import type { ChatService } from "../../../src/lib/chat/service.js";
import * as chatServiceMod from "../../../src/lib/chat/service.js";
import * as tlsMod from "../../../src/lib/cli/tls.js";
import { AsyncTracker } from "../../../src/lib/daemon/async-tracker.js";
import {
	buildDaemonIPCCallbacks,
	createDaemonChatService,
	createDaemonRequestRouter,
	setupDaemonTls,
	startBackgroundServices,
	wireInstanceHealthAndStatus,
} from "../../../src/lib/daemon/daemon-bootstrap.js";
import type { KeepAwake } from "../../../src/lib/daemon/keep-awake.js";
import type { ProjectRegistry } from "../../../src/lib/daemon/project-registry.js";
import { ServiceRegistry } from "../../../src/lib/daemon/service-registry.js";
import type { InstanceManager } from "../../../src/lib/instance/instance-manager.js";
import { createSilentLogger } from "../../../src/lib/logger.js";
import type {
	OpenCodeInstance,
	StoredProject,
} from "../../../src/lib/types.js";

function createFakeInstanceManager() {
	const emitter = new EventEmitter();
	let healthChecker:
		| ((port: number, instance: OpenCodeInstance) => Promise<boolean>)
		| null = null;
	const externalUrls = new Map<string, string>();
	const instances: OpenCodeInstance[] = [];

	const mgr = Object.assign(emitter, {
		setHealthChecker: vi.fn(
			(fn: (port: number, instance: OpenCodeInstance) => Promise<boolean>) => {
				healthChecker = fn;
			},
		),
		getExternalUrl: vi.fn((id: string) => externalUrls.get(id)),
		getInstances: vi.fn(() => instances),
		getInstance: vi.fn((id: string) => instances.find((i) => i.id === id)),
		getSanitizedInstances: vi.fn(() => instances),
		addInstance: vi.fn(),
		removeInstance: vi.fn(),
		startInstance: vi.fn(),
		stopInstance: vi.fn(),
		updateInstance: vi.fn(),
	});

	return {
		mgr: mgr as unknown as InstanceManager,
		getHealthChecker: () => healthChecker,
		externalUrls,
		instances,
	};
}

function createFakeRegistry(projects: StoredProject[] = []) {
	const entries = new Map<
		string,
		{ project: StoredProject; status: "ready" | "registering" | "error" }
	>();
	for (const p of projects) {
		entries.set(p.slug, { project: p, status: "registering" });
	}
	const registry = {
		broadcastToAll: vi.fn(),
		allProjects: vi.fn(() => projects),
		get: vi.fn((slug: string) => entries.get(slug)),
		updateProject: vi.fn(),
		evictOldestSessions: vi.fn(() => ["ses_evicted_1"]),
	};
	return registry as unknown as ProjectRegistry & {
		broadcastToAll: ReturnType<typeof vi.fn>;
		evictOldestSessions: ReturnType<typeof vi.fn>;
		updateProject: ReturnType<typeof vi.fn>;
	};
}

describe("daemon-bootstrap", () => {
	const origEnv = { ...process.env };
	const origFetch = globalThis.fetch;

	beforeEach(() => {
		vi.restoreAllMocks();
	});

	afterEach(() => {
		process.env = { ...origEnv };
		globalThis.fetch = origFetch;
		vi.useRealTimers();
	});

	describe("wireInstanceHealthAndStatus", () => {
		it("checks /api/location with Basic Auth from instance.env and falls back to /health on 404", async () => {
			const { mgr, getHealthChecker } = createFakeInstanceManager();
			const registry = createFakeRegistry();
			const tracker = new AsyncTracker();

			wireInstanceHealthAndStatus(mgr, registry, tracker);

			const checker = getHealthChecker();
			expect(checker).not.toBeNull();

			const calls: Array<{ url: string; auth: string | undefined }> = [];
			globalThis.fetch = vi.fn(async (input, init) => {
				const url = String(input);
				const headers = (init?.headers ?? {}) as Record<string, string>;
				calls.push({ url, auth: headers["Authorization"] });
				if (url.endsWith("/api/location")) {
					return new Response("Not Found", { status: 404 });
				}
				return new Response("ok", { status: 200 });
			}) as unknown as typeof fetch;

			const instance: OpenCodeInstance = {
				id: "inst-1",
				name: "inst-1",
				port: 4096,
				managed: true,
				status: "healthy",
				restartCount: 0,
				createdAt: Date.now(),
				env: {
					OPENCODE_SERVER_USERNAME: "custom",
					OPENCODE_SERVER_PASSWORD: "secret",
				},
			};

			const ok = await checker?.(4096, instance);
			expect(ok).toBe(true);
			expect(calls).toHaveLength(2);
			expect(calls[0]?.url).toBe("http://127.0.0.1:4096/api/location");
			expect(calls[1]?.url).toBe("http://127.0.0.1:4096/health");
			const expectedAuth = `Basic ${Buffer.from("custom:secret").toString("base64")}`;
			expect(calls[0]?.auth).toBe(expectedAuth);
			expect(calls[1]?.auth).toBe(expectedAuth);
		});

		it("returns false on network error and does not leak global password to non-loopback URLs", async () => {
			process.env["OPENCODE_SERVER_PASSWORD"] = "global-secret";
			const { mgr, getHealthChecker, externalUrls } =
				createFakeInstanceManager();
			externalUrls.set("ext-1", "https://remote.example.com:4096");
			const registry = createFakeRegistry();
			const tracker = new AsyncTracker();

			wireInstanceHealthAndStatus(mgr, registry, tracker);
			const checker = getHealthChecker();

			let seenAuth: string | undefined;
			globalThis.fetch = vi.fn(async (_input, init) => {
				const headers = (init?.headers ?? {}) as Record<string, string>;
				seenAuth = headers["Authorization"];
				throw new Error("ECONNREFUSED");
			}) as unknown as typeof fetch;

			const instance: OpenCodeInstance = {
				id: "ext-1",
				name: "ext-1",
				port: 4096,
				managed: false,
				status: "stopped",
				restartCount: 0,
				createdAt: Date.now(),
			};

			const ok = await checker?.(4096, instance);
			expect(ok).toBe(false);
			expect(seenAuth).toBeUndefined();
		});

		it("broadcasts instance_status when InstanceManager emits status_changed", () => {
			const { mgr } = createFakeInstanceManager();
			const registry = createFakeRegistry();
			const tracker = new AsyncTracker();

			wireInstanceHealthAndStatus(mgr, registry, tracker);

			(mgr as unknown as EventEmitter).emit("status_changed", {
				id: "inst-2",
				status: "healthy",
			});

			expect(registry.broadcastToAll).toHaveBeenCalledWith({
				type: "instance_status",
				instanceId: "inst-2",
				status: "healthy",
			});
		});
	});

	describe("setupDaemonTls", () => {
		it("returns HTTP unchanged when tlsEnabled is false", async () => {
			const result = await setupDaemonTls({
				tlsEnabled: false,
				host: "127.0.0.1",
				hostExplicit: false,
				configDir: "/tmp/test-config",
				log: createSilentLogger(),
			});
			expect(result).toEqual({
				tlsEnabled: false,
				tlsCerts: null,
				host: "127.0.0.1",
			});
		});

		it("falls back to HTTP when ensureCerts returns null or throws", async () => {
			vi.spyOn(tlsMod, "ensureCerts").mockResolvedValueOnce(null);
			const res1 = await setupDaemonTls({
				tlsEnabled: true,
				host: "127.0.0.1",
				hostExplicit: false,
				configDir: "/tmp/test-config",
				log: createSilentLogger(),
			});
			expect(res1.tlsEnabled).toBe(false);
			expect(res1.tlsCerts).toBeNull();
			expect(res1.host).toBe("127.0.0.1");

			vi.spyOn(tlsMod, "ensureCerts").mockRejectedValueOnce(
				new Error("mkcert boom"),
			);
			const res2 = await setupDaemonTls({
				tlsEnabled: true,
				host: "127.0.0.1",
				hostExplicit: false,
				configDir: "/tmp/test-config",
				log: createSilentLogger(),
			});
			expect(res2.tlsEnabled).toBe(false);
			expect(res2.tlsCerts).toBeNull();
		});

		it("binds 0.0.0.0 when certs load and hostExplicit is false, or preserves explicit host", async () => {
			const fakeCerts: tlsMod.TlsCerts = {
				key: Buffer.from("k"),
				cert: Buffer.from("c"),
				caRoot: "/tmp/ca.pem",
				caCertDer: null,
				caCertPem: null,
			};
			vi.spyOn(tlsMod, "ensureCerts").mockResolvedValue(fakeCerts);

			const implicitHost = await setupDaemonTls({
				tlsEnabled: true,
				host: "127.0.0.1",
				hostExplicit: false,
				configDir: "/tmp/test-config",
				log: createSilentLogger(),
			});
			expect(implicitHost.tlsEnabled).toBe(true);
			expect(implicitHost.host).toBe("0.0.0.0");

			const explicitHost = await setupDaemonTls({
				tlsEnabled: true,
				host: "127.0.0.1",
				hostExplicit: true,
				configDir: "/tmp/test-config",
				log: createSilentLogger(),
			});
			expect(explicitHost.tlsEnabled).toBe(true);
			expect(explicitHost.host).toBe("127.0.0.1");
		});
	});

	describe("createDaemonChatService", () => {
		it("returns undefined and logs a warning when createConfiguredChat throws", () => {
			vi.spyOn(chatServiceMod, "createConfiguredChat").mockImplementation(
				() => {
					throw new Error("Invalid chat config");
				},
			);
			const log = createSilentLogger();
			const warnSpy = vi.spyOn(log, "warn");
			const { mgr } = createFakeInstanceManager();

			const chat = createDaemonChatService({
				configDir: "/tmp/test-config",
				instanceManager: mgr,
				pushManager: null,
				log,
			});

			expect(chat).toBeUndefined();
			expect(warnSpy).toHaveBeenCalled();
		});

		it("returns the configured ChatService when creation succeeds", () => {
			const fakeChat = { enabled: true } as unknown as ChatService;
			vi.spyOn(chatServiceMod, "createConfiguredChat").mockReturnValue(
				fakeChat,
			);
			const { mgr } = createFakeInstanceManager();

			const chat = createDaemonChatService({
				configDir: "/tmp/test-config",
				instanceManager: mgr,
				pushManager: null,
				log: createSilentLogger(),
			});

			expect(chat).toBe(fakeChat);
		});
	});

	describe("createDaemonRequestRouter & startBackgroundServices", () => {
		it("constructs a RequestRouter with expected health/status wiring", () => {
			const registry = createFakeRegistry([
				{
					slug: "demo",
					directory: "/tmp/demo",
					title: "Demo",
					lastUsed: 1,
				},
			]);
			const router = createDaemonRequestRouter({
				chat: undefined,
				auth: new AuthManager(),
				staticDir: "/tmp/static",
				configDir: "/tmp/config",
				registry,
				persistedSessionCounts: new Map([["demo", 4]]),
				port: 2645,
				tlsEnabled: false,
				pushManager: null,
				tlsCerts: null,
				hasPin: () => true,
				getStatus: () => ({
					ok: true,
					uptime: 10,
					port: 2645,
					host: "127.0.0.1",
					clientCount: 0,
					sessionCount: 0,
					projectCount: 1,
					projects: [],
					pinEnabled: true,
					tlsEnabled: false,
					keepAwake: false,
				}),
				addProject: vi.fn(),
				removeProject: vi.fn(),
			});
			expect(router).toBeDefined();
		});

		it("wires VersionChecker and StorageMonitor events to ProjectRegistry", async () => {
			const serviceRegistry = new ServiceRegistry();
			const registry = createFakeRegistry();
			const bg = startBackgroundServices({
				serviceRegistry,
				registry,
				keepAwake: false,
				keepAwakeCommand: undefined,
				keepAwakeArgs: undefined,
				storagePath: "/tmp",
				log: createSilentLogger(),
			});

			try {
				bg.versionChecker.emit("update_available", {
					current: "0.1.0",
					latest: "0.2.0",
				});
				expect(registry.broadcastToAll).toHaveBeenCalledWith({
					type: "update_available",
					version: "0.2.0",
				});

				bg.storageMonitor.emit("low_disk_space", {
					availableBytes: 50 * 1024 * 1024,
					thresholdBytes: 100 * 1024 * 1024,
				});
				expect(registry.evictOldestSessions).toHaveBeenCalledWith(3);
			} finally {
				clearInterval(bg.eventLoopTimer);
				await serviceRegistry.drainAll();
			}
		});
	});

	describe("buildDaemonIPCCallbacks", () => {
		it("updates pin hash, keep-awake state, project session counts, and scheduled shutdown", () => {
			vi.useFakeTimers();
			const serviceRegistry = new ServiceRegistry();
			const project: StoredProject = {
				slug: "proj-a",
				directory: "/tmp/proj-a",
				title: "Proj A",
				lastUsed: 1,
			};
			const registry = createFakeRegistry([project]);
			const { mgr } = createFakeInstanceManager();
			const auth = new AuthManager();
			const setAuthPinSpy = vi.spyOn(auth, "setPinHash");
			const persistConfig = vi.fn();
			const stop = vi.fn(async () => {});
			let pinHash: string | null = null;
			let keepAwake = false;
			let shutdownTimer: ReturnType<typeof setTimeout> | null = null;
			const fakeKeepAwake = {
				setEnabled: vi.fn(),
				isSupported: vi.fn(() => true),
				isActive: vi.fn(() => keepAwake),
				deactivate: vi.fn(),
			} as unknown as KeepAwake;
			let keepAwakeMgr: KeepAwake | null = fakeKeepAwake;

			const ipc = buildDaemonIPCCallbacks({
				registry,
				persistedSessionCounts: new Map([["proj-a", 7]]),
				instanceManager: mgr,
				serviceRegistry,
				auth,
				log: createSilentLogger(),
				addProject: vi.fn(),
				removeProject: vi.fn(),
				getPinHash: () => pinHash,
				setPinHash: (h) => {
					pinHash = h;
				},
				getKeepAwake: () => keepAwake,
				setKeepAwake: (e) => {
					keepAwake = e;
				},
				getKeepAwakeManager: () => keepAwakeMgr,
				setKeepAwakeManager: (m) => {
					keepAwakeMgr = m;
				},
				setKeepAwakeCommandConfig: vi.fn(),
				persistConfig,
				setShutdownTimer: (t) => {
					shutdownTimer = t;
				},
				stop,
			});

			// getProjects falls back to persistedSessionCounts when relay is not ready
			const listed = ipc.getProjects();
			expect(listed).toHaveLength(1);
			expect(listed[0]?.sessions).toBe(7);

			// setPinHash propagates to state, auth, and config persistence
			ipc.setPinHash("abc123");
			expect(pinHash).toBe("abc123");
			expect(setAuthPinSpy).toHaveBeenCalledWith("abc123");
			expect(persistConfig).toHaveBeenCalled();

			// setKeepAwake updates manager and returns status
			const kaStatus = ipc.setKeepAwake(true);
			expect(kaStatus).toEqual({ supported: true, active: true });

			// scheduleShutdown triggers stop after delay
			ipc.scheduleShutdown();
			expect(shutdownTimer).not.toBeNull();
			vi.runAllTimers();
			expect(stop).toHaveBeenCalledTimes(1);
		});
	});
});
