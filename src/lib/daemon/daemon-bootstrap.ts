// ─── Daemon Bootstrap & Service Wiring ───────────────────────────────────────
// TLS cert setup, health checker & instance status wiring, ChatService wiring,
// RequestRouter construction, background service startup (VersionChecker,
// KeepAwake, StorageMonitor, event loop monitor), and relay/IPC callback builders.

import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import type { Server as HttpServer } from "node:http";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { AuthManager } from "../auth.js";
import { type ChatService, createConfiguredChat } from "../chat/service.js";
import { ensureCerts, type TlsCerts } from "../cli/tls.js";
import { DAEMON_SHUTDOWN_DELAY_MS } from "../constants.js";
import { formatErrorDetail } from "../errors.js";
import {
	type InstanceManager,
	isLoopbackUrl,
} from "../instance/instance-manager.js";
import { createLogger, type Logger } from "../logger.js";
import type { MullvadSearchService } from "../privacy/mullvad-search.js";
import { loadRelaySettings } from "../relay/relay-settings.js";
import type { ProjectRelay } from "../relay/relay-stack.js";
import { RequestRouter, type RouterProject } from "../server/http-router.js";
import type { PushNotificationManager } from "../server/push.js";
import type { MullvadControlAdapter } from "../server/routes/research.js";
import type { OpenCodeInstance, StoredProject } from "../types.js";
import type { AsyncTracker } from "./async-tracker.js";
import type { DaemonStatus } from "./daemon.js";
import type { DaemonIPCContext } from "./daemon-ipc.js";
import { KeepAwake } from "./keep-awake.js";
import type { PortScanner } from "./port-scanner.js";
import type { ProjectRegistry } from "./project-registry.js";
import type { ServiceRegistry } from "./service-registry.js";
import { StorageMonitor } from "./storage-monitor.js";
import { isVersionCheckEnabled, VersionChecker } from "./version-check.js";
import { createCodeWorktree, readCodeReview } from "./workstation-git.js";

const execFileAsync = promisify(execFile);

/**
 * Weakly tracks the shared MullvadSearchService bound to a daemon's
 * RequestRouter via `router.setMullvadSearch(...)` so `buildDaemonRelayFactory`
 * can forward it to project relays even when `daemon.ts` constructs both with
 * the same `ProjectRegistry` instance.
 */
const registryMullvadSearch = new WeakMap<
	ProjectRegistry,
	MullvadSearchService | undefined
>();

/**
 * Roll back a newly created Conduit git worktree + branch + metadata JSON file
 * (e.g. when `addProject` fails after `createCodeWorktree` already succeeded).
 */
export async function rollbackCodeWorktree(
	sourceDir: string,
	worktreeRoot: string,
	worktree: { directory: string; branch: string },
): Promise<void> {
	const safeGitArgs = [
		"--no-optional-locks",
		"-c",
		"core.hooksPath=/dev/null",
		"-c",
		"core.fsmonitor=false",
		"-C",
		sourceDir,
	];
	try {
		await execFileAsync(
			"git",
			[...safeGitArgs, "worktree", "remove", "--force", worktree.directory],
			{ timeout: 10_000 },
		);
	} catch {
		// Best-effort — fall through to directory + branch cleanup
	}
	await rm(worktree.directory, { recursive: true, force: true }).catch(
		() => undefined,
	);
	await rm(join(worktreeRoot, `${basename(worktree.directory)}.json`), {
		force: true,
	}).catch(() => undefined);
	if (worktree.branch) {
		try {
			await execFileAsync(
				"git",
				[...safeGitArgs, "branch", "-D", worktree.branch],
				{ timeout: 10_000 },
			);
		} catch {
			// Best-effort — branch may already be absent
		}
	}
}

// ─── Instance Health Checker & Status Wiring ─────────────────────────────────

/**
 * Inject auth-aware health checker on InstanceManager and broadcast
 * `instance_status` events to all connected browser clients.
 */
export function wireInstanceHealthAndStatus(
	instanceManager: InstanceManager,
	registry: ProjectRegistry,
	tracker: AsyncTracker,
): void {
	// Read directly from process.env (not ENV) because ENV captures values
	// at module load time, but the daemon constructor may run after env vars
	// are set (e.g. in tests or dynamic configuration).
	const globalPassword = process.env["OPENCODE_SERVER_PASSWORD"];
	const globalUsername = process.env["OPENCODE_SERVER_USERNAME"] ?? "opencode";

	instanceManager.setHealthChecker(
		async (port: number, instance: OpenCodeInstance) => {
			const configuredUrl =
				instanceManager.getExternalUrl(instance.id) ??
				`http://127.0.0.1:${port}`;
			const baseUrl = configuredUrl.replace(/\/+$/, "");
			const healthUrl = `${baseUrl}/api/location`;
			const password =
				instance.env?.["OPENCODE_SERVER_PASSWORD"] ??
				(isLoopbackUrl(healthUrl) ? globalPassword : undefined);
			const headers: Record<string, string> = {};
			if (password) {
				const username =
					instance.env?.["OPENCODE_SERVER_USERNAME"] ?? globalUsername;
				const encoded = Buffer.from(`${username}:${password}`).toString(
					"base64",
				);
				headers["Authorization"] = `Basic ${encoded}`;
			}
			const initHeaders =
				Object.keys(headers).length > 0 ? { headers } : undefined;
			try {
				const res = await fetch(healthUrl, {
					...initHeaders,
					signal: AbortSignal.any([tracker.signal, AbortSignal.timeout(5_000)]),
				});
				if (res.ok) return true;
				if (res.status === 404) {
					const fallbackRes = await fetch(`${baseUrl}/health`, {
						...initHeaders,
						signal: AbortSignal.any([
							tracker.signal,
							AbortSignal.timeout(5_000),
						]),
					});
					return fallbackRes.ok;
				}
				return false;
			} catch {
				return false;
			}
		},
	);

	// Broadcast instance status changes to all connected browser clients
	instanceManager.on("status_changed", (instance: OpenCodeInstance) => {
		registry.broadcastToAll({
			type: "instance_status",
			instanceId: instance.id,
			status: instance.status,
		});
	});
}

// ─── Push Manager & TLS Setup ────────────────────────────────────────────────

/** Initialize push notification manager (non-fatal if unavailable). */
export async function initPushManager(
	configDir: string,
	log: Logger,
): Promise<PushNotificationManager | null> {
	try {
		const { PushNotificationManager } = await import("../server/push.js");
		const pushManager = new PushNotificationManager({ configDir });
		await pushManager.init();
		return pushManager;
	} catch (err) {
		log.warn("Push notifications unavailable:", formatErrorDetail(err));
		return null;
	}
}

export interface SetupTlsResult {
	tlsEnabled: boolean;
	tlsCerts: TlsCerts | null;
	host: string;
}

/**
 * Load TLS certificates when TLS is enabled, falling back to HTTP if mkcert
 * is unavailable or cert loading fails.
 */
export async function setupDaemonTls(options: {
	tlsEnabled: boolean;
	host: string;
	hostExplicit: boolean;
	configDir: string;
	log: Logger;
}): Promise<SetupTlsResult> {
	let { tlsEnabled, host } = options;
	let tlsCerts: TlsCerts | null = null;

	if (tlsEnabled) {
		try {
			tlsCerts = await ensureCerts({ configDir: options.configDir });
			if (!tlsCerts) {
				options.log.warn(
					"TLS enabled but mkcert not available — falling back to HTTP",
				);
				tlsEnabled = false;
			} else if (!options.hostExplicit) {
				// With TLS, bind to all interfaces so the daemon is accessible
				// over Tailscale / LAN (the cert covers all routable IPs).
				host = "0.0.0.0";
			}
		} catch (err) {
			options.log.warn(
				"TLS cert loading failed — falling back to HTTP:",
				formatErrorDetail(err),
			);
			tlsEnabled = false;
		}
	}

	return { tlsEnabled, tlsCerts, host };
}

// ─── ChatService & RequestRouter Wiring ──────────────────────────────────────

/** Wire configured ChatService with push notification delivery. */
export function createDaemonChatService(deps: {
	configDir: string;
	instanceManager: InstanceManager;
	pushManager: PushNotificationManager | null;
	log: Logger;
}): ChatService | undefined {
	try {
		return createConfiguredChat(
			join(deps.configDir, "chat"),
			() =>
				deps.instanceManager.getInstances().map((instance) => instance.port),
			(id, failed) => {
				void deps.pushManager
					?.sendToAll({
						type: failed ? "error" : "done",
						title: failed
							? "Private Conduit · Chat reply failed"
							: "Private Conduit · Chat reply ready",
						body: failed
							? "Tap to review this conversation."
							: "Tap to read your reply.",
						tag: `conduit-chat:${id}`,
						url: `/chat?c=${encodeURIComponent(id)}`,
					})
					.catch(() => deps.log.warn("Chat push delivery failed"));
			},
		);
	} catch (err) {
		deps.log.warn(
			{ error: formatErrorDetail(err) },
			"Chat configuration rejected",
		);
		return undefined;
	}
}

export interface CreateRouterDeps {
	chat: ChatService | undefined;
	auth: AuthManager;
	staticDir: string;
	configDir: string;
	registry: ProjectRegistry;
	persistedSessionCounts: ReadonlyMap<string, number>;
	port: number;
	tlsEnabled: boolean;
	pushManager: PushNotificationManager | null;
	tlsCerts: TlsCerts | null;
	hasPin: () => boolean;
	getStatus: () => DaemonStatus;
	addProject: (
		dir: string,
		slug?: string,
		instanceId?: string,
	) => Promise<StoredProject>;
	removeProject: (slug: string) => Promise<void>;
	mullvadControl?: MullvadControlAdapter | undefined;
}

/** Construct the HTTP RequestRouter with `/health` vs `/api/status` separation. */
export function createDaemonRequestRouter(
	deps: CreateRouterDeps,
): RequestRouter {
	const router = new RequestRouter({
		...(deps.chat && { chat: deps.chat }),
		...(deps.mullvadControl && { mullvadControl: deps.mullvadControl }),
		auth: deps.auth,
		staticDir: deps.staticDir,
		getProjects: () => {
			// Use allProjects() for consistent lastUsed-descending sort order
			return deps.registry.allProjects().map((project) => {
				// biome-ignore lint/style/noNonNullAssertion: safe — slug comes from registry
				const entry = deps.registry.get(project.slug)!;
				const relay = entry.status === "ready" ? entry.relay : undefined;
				return {
					slug: project.slug,
					directory: project.directory,
					title: project.title,
					status: entry.status,
					...(entry.status === "error" && { error: entry.error }),
					clients: relay?.wsHandler.getClientCount() ?? 0,
					sessions:
						relay?.sessionMgr.getLastKnownSessionCount() ||
						relay?.messageCache.sessionCount() ||
						deps.persistedSessionCounts.get(project.slug) ||
						0,
					isProcessing: relay?.isAnySessionProcessing() ?? false,
				} satisfies RouterProject;
			});
		},
		codeReview: (slug) => {
			const project = deps.registry.get(slug)?.project;
			if (!project) throw new Error("Project not found");
			return readCodeReview(
				project.directory,
				join(deps.configDir, "worktrees"),
			);
		},
		createWorktree: async (slug) => {
			const project = deps.registry.get(slug)?.project;
			if (!project) throw new Error("Project not found");
			const worktreeRoot = join(deps.configDir, "worktrees");
			const worktree = await createCodeWorktree(
				project.directory,
				worktreeRoot,
			);
			try {
				const registered = await deps.addProject(
					worktree.directory,
					undefined,
					project.instanceId,
				);
				return { ...worktree, slug: registered.slug };
			} catch (err) {
				await rollbackCodeWorktree(project.directory, worktreeRoot, worktree);
				throw err;
			}
		},
		configDir: deps.configDir,
		isSessionReadOnly: (slug, sessionId) => {
			const entry = deps.registry.get(slug);
			if (entry?.status === "ready" && entry.relay.isSessionReadOnly) {
				return entry.relay.isSessionReadOnly(sessionId);
			}
			return Boolean(
				loadRelaySettings(deps.configDir).sessionReadOnly?.[sessionId],
			);
		},
		addProject: async (dir) => {
			const p = await deps.addProject(dir);
			return {
				slug: p.slug,
				directory: p.directory,
				title: p.title,
				status: "ready",
				sessions: 0,
				clients: 0,
				isProcessing: false,
			};
		},
		removeProject: (slug) => deps.removeProject(slug),
		port: deps.port,
		isTls: deps.tlsEnabled,
		...(deps.pushManager != null && { pushManager: deps.pushManager }),
		...(deps.tlsCerts?.caRoot != null && {
			caRootPath: deps.tlsCerts.caRoot,
		}),
		...(deps.tlsCerts?.caCertDer != null && {
			caCertDer: deps.tlsCerts.caCertDer,
		}),
		authExemptPaths: ["/setup", "/health", "/api/setup-info", "/api/themes"],
		getHealthResponse: () => ({
			ok: true,
			status: "ok",
			pinEnabled: deps.hasPin(),
		}),
		getStatusResponse: () => deps.getStatus(),
	});
	const originalSetMullvadSearch = router.setMullvadSearch.bind(router);
	router.setMullvadSearch = (service: MullvadSearchService | undefined) => {
		registryMullvadSearch.set(deps.registry, service);
		originalSetMullvadSearch(service);
	};
	return router;
}

// ─── Background Services Startup ─────────────────────────────────────────────

export interface BackgroundServices {
	versionChecker: VersionChecker;
	keepAwakeManager: KeepAwake;
	storageMonitor: StorageMonitor;
	eventLoopTimer: ReturnType<typeof setInterval>;
}

/**
 * Start VersionChecker, KeepAwake, StorageMonitor, and the event-loop
 * blocking detector timer.
 */
export function startBackgroundServices(deps: {
	serviceRegistry: ServiceRegistry;
	registry: ProjectRegistry;
	keepAwake: boolean;
	keepAwakeCommand: string | undefined;
	keepAwakeArgs: string[] | undefined;
	storagePath: string;
	log: Logger;
}): BackgroundServices {
	// Start version checker (opt-in only — zero unsolicited npm polling by default)
	const versionChecker = new VersionChecker(deps.serviceRegistry, {
		enabled: isVersionCheckEnabled(),
	});
	versionChecker.on("update_available", ({ latest }) => {
		deps.registry.broadcastToAll({
			type: "update_available",
			version: latest,
		});
	});
	versionChecker.start();

	// Initialize keep-awake (macOS caffeinate, Linux systemd-inhibit, or user-configured)
	const keepAwakeManager = new KeepAwake(deps.serviceRegistry, {
		enabled: deps.keepAwake,
		...(deps.keepAwakeCommand != null && { command: deps.keepAwakeCommand }),
		...(deps.keepAwakeArgs != null && { args: deps.keepAwakeArgs }),
	});
	keepAwakeManager.on("error", ({ error }) => {
		deps.log.warn("KeepAwake error:", formatErrorDetail(error));
	});
	keepAwakeManager.activate();

	// Start storage monitor (Ticket 6.2 AC8)
	const storageMonitor = new StorageMonitor(deps.serviceRegistry, {
		path: deps.storagePath,
	});
	storageMonitor.on("low_disk_space", ({ availableBytes, thresholdBytes }) => {
		deps.log.warn(
			`Low disk space warning: ${availableBytes / 1024 / 1024}MB available (threshold: ${thresholdBytes / 1024 / 1024}MB)`,
		);

		// Evict cached sessions to free memory/disk (up to 3 per relay)
		const evicted = deps.registry.evictOldestSessions(3);
		for (const id of evicted) {
			deps.log.info(`Evicted cached session "${id}" to free disk space`);
		}
	});
	storageMonitor.on("disk_space_ok", ({ availableBytes }) => {
		deps.log.info(
			`Disk space recovered: ${availableBytes / 1024 / 1024}MB available`,
		);
	});
	storageMonitor.start();

	// Event loop blocking detector — logs when the loop is blocked >100ms
	let lastTick = Date.now();
	const eventLoopTimer = setInterval(() => {
		const now = Date.now();
		const delta = now - lastTick;
		if (delta > 100) {
			deps.log.debug(`[eventloop] blocked for ${delta}ms`);
		}
		lastTick = now;
	}, 50);
	eventLoopTimer.unref(); // Don't prevent process exit

	return {
		versionChecker,
		keepAwakeManager,
		storageMonitor,
		eventLoopTimer,
	};
}

// ─── Relay Factory & IPC Callbacks ───────────────────────────────────────────

export interface RelayFactoryDeps {
	getHttpServer: () => HttpServer | null;
	serviceRegistry: ServiceRegistry;
	registry: ProjectRegistry;
	instanceManager: InstanceManager;
	getScanner: () => PortScanner | null;
	getPushManager: () => PushNotificationManager | null;
	getMullvadSearch?: () => MullvadSearchService | undefined;
	mullvadSearch?: MullvadSearchService;
	configDir: string;
	getProjects: () => ReadonlyArray<Readonly<StoredProject>>;
	addProject: (dir: string) => Promise<StoredProject>;
	removeProject: (slug: string) => Promise<void>;
	setProjectInstance: (slug: string, instanceId: string) => Promise<void>;
	persistConfig: () => void;
}

/** Build the lazy ProjectRelay factory passed to ProjectRegistry. */
export function buildDaemonRelayFactory(
	project: StoredProject,
	opencodeUrl: string,
	deps: RelayFactoryDeps,
): (signal: AbortSignal) => Promise<ProjectRelay> {
	return async (signal: AbortSignal) => {
		const { createProjectRelay } = await import("../relay/relay-stack.js");
		const scanner = deps.getScanner();
		const pushManager = deps.getPushManager();
		const mullvadSearch =
			deps.getMullvadSearch?.() ??
			deps.mullvadSearch ??
			registryMullvadSearch.get(deps.registry);
		return createProjectRelay({
			// biome-ignore lint/style/noNonNullAssertion: safe — only called when httpServer is available
			httpServer: deps.getHttpServer()!,
			opencodeUrl,
			projectDir: project.directory,
			slug: project.slug,
			noServer: true,
			signal,
			registry: deps.serviceRegistry,
			log: createLogger("relay"),
			getProjects: () => deps.getProjects(),
			addProject: async (dir: string) => {
				const p = await deps.addProject(dir);
				return {
					slug: p.slug,
					title: p.title,
					directory: p.directory,
					...(p.instanceId != null && { instanceId: p.instanceId }),
				};
			},
			removeProject: async (slug: string) => {
				await deps.removeProject(slug);
			},
			setProjectTitle: (slug: string, title: string) => {
				deps.registry.updateProject(slug, { title });
				deps.persistConfig();
			},
			getInstances: () => deps.instanceManager.getSanitizedInstances(),
			addInstance: (id, config) => deps.instanceManager.addInstance(id, config),
			removeInstance: (id) => deps.instanceManager.removeInstance(id),
			startInstance: (id) => deps.instanceManager.startInstance(id),
			stopInstance: (id) => deps.instanceManager.stopInstance(id),
			updateInstance: (id, updates) =>
				deps.instanceManager.updateInstance(id, updates),
			persistConfig: () => deps.persistConfig(),
			...(scanner != null && {
				triggerScan: () => {
					const activeScanner = deps.getScanner();
					if (!activeScanner) throw new Error("Scanner no longer available");
					return activeScanner.scan();
				},
			}),
			setProjectInstance: (slug: string, instanceId: string) =>
				deps.setProjectInstance(slug, instanceId),
			...(pushManager != null && { pushManager }),
			...(mullvadSearch != null && { mullvadSearch }),
			configDir: deps.configDir,
		});
	};
}

export interface IPCCallbacksDeps {
	registry: ProjectRegistry;
	persistedSessionCounts: ReadonlyMap<string, number>;
	instanceManager: InstanceManager;
	serviceRegistry: ServiceRegistry;
	auth: AuthManager;
	log: Logger;
	addProject: (dir: string) => Promise<StoredProject>;
	removeProject: (slug: string) => Promise<void>;
	getPinHash: () => string | null;
	setPinHash: (hash: string | null) => void;
	getKeepAwake: () => boolean;
	setKeepAwake: (enabled: boolean) => void;
	getKeepAwakeManager: () => KeepAwake | null;
	setKeepAwakeManager: (mgr: KeepAwake | null) => void;
	setKeepAwakeCommandConfig: (command: string, args: string[]) => void;
	persistConfig: () => void;
	setShutdownTimer: (timer: ReturnType<typeof setTimeout>) => void;
	stop: () => Promise<void>;
}

/** Build the IPC handler callbacks object passed to startIPCServerImpl. */
export function buildDaemonIPCCallbacks(
	deps: IPCCallbacksDeps,
): DaemonIPCContext {
	return {
		addProject: (dir) => deps.addProject(dir),
		removeProject: (slug) => deps.removeProject(slug),
		getProjects: () =>
			deps.registry.allProjects().map((project) => {
				// biome-ignore lint/style/noNonNullAssertion: safe — slug comes from registry
				const entry = deps.registry.get(project.slug)!;
				const relay = entry.status === "ready" ? entry.relay : undefined;
				return {
					...project,
					sessions:
						relay?.sessionMgr.getLastKnownSessionCount() ||
						relay?.messageCache.sessionCount() ||
						deps.persistedSessionCounts.get(project.slug) ||
						0,
					clients: relay?.wsHandler.getClientCount() ?? 0,
					isProcessing: relay?.isAnySessionProcessing() ?? false,
				};
			}),
		setProjectTitle: (slug, title) => {
			deps.registry.updateProject(slug, { title });
		},
		getPinHash: () => deps.getPinHash(),
		setPinHash: (hash) => {
			deps.setPinHash(hash);
			deps.auth.setPinHash(hash);
			deps.persistConfig();
		},
		getKeepAwake: () => deps.getKeepAwake(),
		setKeepAwake: (enabled) => {
			deps.setKeepAwake(enabled);
			const mgr = deps.getKeepAwakeManager();
			mgr?.setEnabled(enabled);
			deps.persistConfig();
			return {
				supported: mgr?.isSupported() ?? false,
				active: mgr?.isActive() ?? false,
			};
		},
		setKeepAwakeCommand: (command, args) => {
			deps.setKeepAwakeCommandConfig(command, args);
			// Deactivate old manager to clean up spawned processes
			deps.getKeepAwakeManager()?.deactivate();
			// Reconstruct with new command
			const mgr = new KeepAwake(deps.serviceRegistry, {
				enabled: deps.getKeepAwake(),
				command,
				args,
			});
			mgr.on("error", ({ error }) => {
				deps.log.warn("KeepAwake error:", formatErrorDetail(error));
			});
			if (deps.getKeepAwake()) {
				mgr.activate();
			}
			deps.setKeepAwakeManager(mgr);
			deps.persistConfig();
		},
		persistConfig: () => deps.persistConfig(),
		scheduleShutdown: () => {
			deps.setShutdownTimer(
				setTimeout(() => deps.stop(), DAEMON_SHUTDOWN_DELAY_MS),
			);
		},
		getInstances: () => deps.instanceManager.getInstances(),
		getInstance: (id) => deps.instanceManager.getInstance(id),
		addInstance: (id, config) => deps.instanceManager.addInstance(id, config),
		removeInstance: (id) => deps.instanceManager.removeInstance(id),
		startInstance: (id) => deps.instanceManager.startInstance(id),
		stopInstance: (id) => deps.instanceManager.stopInstance(id),
		updateInstance: (id, updates) =>
			deps.instanceManager.updateInstance(id, updates),
	};
}
