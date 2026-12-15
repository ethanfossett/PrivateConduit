// ─── Daemon Process (Ticket 3.1) ────────────────────────────────────────────
// Background daemon that persists across terminal sessions. Manages the HTTP
// server, multiple projects, and communicates with CLI via Unix socket IPC.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import type { Server as HttpServer } from "node:http";
import type { Server as NetServer, Socket } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AuthManager } from "../auth.js";
import { type ChatService, configuredChatPorts } from "../chat/service.js";
import { getAllIPs, getTailscaleIP, type TlsCerts } from "../cli/tls.js";
import { DEFAULT_OPENCODE_PORT } from "../constants.js";
import { DEFAULT_CONFIG_DIR, DEFAULT_PORT } from "../env.js";
import { formatErrorDetail } from "../errors.js";
import { isValidSinglePublicHostname } from "../handlers/permissions.js";
import {
	InstanceManager,
	isLoopbackUrl,
} from "../instance/instance-manager.js";
import { OpenCodeClient } from "../instance/opencode-client.js";
import {
	DEFAULT_MULLVAD_MCP_PORT,
	PRIVATE_MULLVAD_MCP_NAME,
	registerPrivateMullvadMcp,
} from "../instance/opencode-integrations.js";
import {
	detectAllInstancesSandboxPosture,
	type SandboxPosture,
} from "../instance/sandbox-posture.js";
import {
	createLogger,
	type LogFormat,
	type Logger,
	type LogLevel,
	setLogFormat,
	setLogLevel,
} from "../logger.js";
import {
	createMullvadMcpServer,
	type MullvadMcpServer,
} from "../privacy/mullvad-mcp-server.js";
import {
	createConfiguredMullvadSearch,
	type MullvadHealthPosture,
	MullvadSearchService,
} from "../privacy/mullvad-search.js";
import {
	DEFAULT_MULLVAD_RUNTIME_SETTINGS,
	loadRelaySettings,
	type MullvadRuntimeSettings,
	normalizeMullvadSettings,
	saveRelaySettings,
} from "../relay/relay-settings.js";
import type { ProjectRelay } from "../relay/relay-stack.js";
import type { RequestRouter } from "../server/http-router.js";
import type { PushNotificationManager } from "../server/push.js";
import type {
	MullvadCapabilitiesSnapshot,
	MullvadControlAdapter,
} from "../server/routes/research.js";
import type { OpenCodeInstance, StoredProject } from "../types.js";
import { generateSlug } from "../utils.js";
import { AsyncTracker } from "./async-tracker.js";
import {
	clearCrashInfo,
	type DaemonConfig,
	saveDaemonConfig,
} from "./config-persistence.js";
import { CrashCounter } from "./crash-counter.js";
import {
	buildDaemonIPCCallbacks,
	buildDaemonRelayFactory,
	createDaemonChatService,
	createDaemonRequestRouter,
	initPushManager,
	setupDaemonTls,
	startBackgroundServices,
	wireInstanceHealthAndStatus,
} from "./daemon-bootstrap.js";
import {
	buildConfig as buildDaemonConfigImpl,
	ConfigSaveQueue,
	rehydrateDaemonConfig,
	resolveAndValidateProjectPath,
	syncDaemonRecentProjects,
} from "./daemon-config-store.js";
import {
	discoverProjects as discoverProjectsImpl,
	prefetchSessionCounts as prefetchSessionCountsImpl,
	resolveSmartDefaultInstance,
	startDaemonPortScanner,
} from "./daemon-discovery.js";
import {
	closeHttpServer as closeHttpServerImpl,
	closeIPCServer as closeIPCServerImpl,
	closeOnboardingServer as closeOnboardingServerImpl,
	type DaemonLifecycleContext,
	startHttpServer as startHttpServerImpl,
	startIPCServer as startIPCServerImpl,
	startOnboardingServer as startOnboardingServerImpl,
} from "./daemon-lifecycle.js";
import {
	buildSpawnConfig as buildSpawnConfigImpl,
	spawnDaemon,
} from "./daemon-spawn.js";
import { attachWebSocketUpgradeHandler } from "./daemon-ws-upgrade.js";
import type { KeepAwake } from "./keep-awake.js";
import {
	cleanupStalePidFiles,
	removePidFile,
	removeSocketFile,
	writePidFile,
} from "./pid-manager.js";
import type { PortScanner } from "./port-scanner.js";
import { ProjectRegistry } from "./project-registry.js";
import { ServiceRegistry } from "./service-registry.js";
import {
	installSignalHandlers,
	removeSignalHandlers,
} from "./signal-handlers.js";
import type { StorageMonitor } from "./storage-monitor.js";
import type { VersionChecker } from "./version-check.js";
import { removeManagedWorktree } from "./workstation-git.js";

/**
 * Default frontend directory resolved relative to this file.
 * Compiled: dist/src/lib/daemon/daemon.js → 3×.. → dist/ → dist/frontend/
 * Dev (tsx): src/lib/daemon/daemon.ts → 3×.. → repo root → frontend/ (doesn't exist)
 * Falls back to cwd-based resolution for dev mode.
 */
const _candidate = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
	"..",
	"frontend",
);
const DEFAULT_STATIC_DIR = existsSync(_candidate)
	? _candidate
	: join(process.cwd(), "dist", "frontend");

// ─── Types ──────────────────────────────────────────────────────────────────

export interface DaemonOptions {
	port?: number;
	/** Bind address for the HTTP server (default: "127.0.0.1"). Set to "0.0.0.0" to listen on all interfaces. */
	host?: string;
	configDir?: string;
	socketPath?: string;
	logPath?: string;
	pidPath?: string;
	pinHash?: string;
	tlsEnabled?: boolean;
	keepAwake?: boolean;
	/** User-provided keep-awake command (overrides auto-detection). */
	keepAwakeCommand?: string;
	/** Args for user-provided keep-awake command. */
	keepAwakeArgs?: string[];
	/** OpenCode server URL (e.g., "http://localhost:4096") */
	opencodeUrl?: string;
	/** Override the static file directory (default: dist/frontend relative to cwd) */
	staticDir?: string;
	/**
	 * Enable smart default detection in start().
	 * When true (default) and no opencodeUrl is provided, probes localhost:4096
	 * to decide whether to connect as unmanaged or spawn as managed.
	 * Also controls the port scanner (auto-discovery of OpenCode instances)
	 * and startup project discovery from running instances.
	 * Set to false in tests that don't want network probing.
	 */
	smartDefault?: boolean;
	/** Log level override (default: info). */
	logLevel?: LogLevel;
	/** Log format override (default: json for daemon, pretty for foreground). */
	logFormat?: LogFormat;
	/** Optional host-side Mullvad MCP UDS path (overrides CONDUIT_MULLVAD_MCP_SOCK). */
	mullvadMcpSocketPath?: string;
	/** Optional in-sandbox Mullvad MCP loopback port (overrides CONDUIT_MULLVAD_MCP_PORT, default 8755). */
	mullvadMcpPort?: number;
	/** Optional pre-configured MullvadSearchService (for testing). */
	mullvadSearch?: MullvadSearchService;
}

export interface DaemonStatus {
	ok: boolean;
	uptime: number;
	port: number;
	host: string;
	/** Tailscale IP if detected, for share URL construction. */
	tailscaleIP?: string;
	/** First LAN IP (non-Tailscale routable address), for share URL construction. */
	lanIP?: string;
	projectCount: number;
	sessionCount: number;
	clientCount: number;
	pinEnabled: boolean;
	tlsEnabled: boolean;
	keepAwake: boolean;
	/** Runtime sandbox posture metadata (bwrap vs host). */
	sandbox?: SandboxPosture;
	/** Cached Mullvad private research tunnel posture. */
	mullvad?: MullvadHealthPosture;
	projects: Array<{
		slug: string;
		directory: string;
		title: string;
		status?: string;
		lastUsed?: number;
	}>;
}

/** Spawn configuration built by buildSpawnConfig() — testable without mocking */
export interface SpawnConfig {
	execPath: string;
	args: string[];
	options: import("node:child_process").SpawnOptions;
}

// ─── Daemon ─────────────────────────────────────────────────────────────────

export class Daemon {
	port: number;
	private host: string;
	readonly configDir: string;
	readonly socketPath: string;
	readonly logPath: string;
	readonly pidPath: string;

	private httpServer: HttpServer | null = null;
	/** Inner HTTPS server for WebSocket upgrades when protocol detection is active. */
	private upgradeServer: HttpServer | null = null;
	private onboardingServer: HttpServer | null = null;
	private ipcServer: NetServer | null = null;
	private ipcClients: Set<Socket> = new Set();
	/**
	 * Project registry — intentionally public (not private) so tests and
	 * lifecycle helpers can inspect project/relay state without exposing
	 * dedicated getter methods for every query.
	 */
	readonly registry: ProjectRegistry;
	/** Session counts persisted from previous daemon run — for instant CLI display. */
	private readonly persistedSessionCounts = new Map<string, number>();
	/** Directories the user explicitly removed — skipped by auto-discovery. */
	private readonly dismissedPaths = new Set<string>();
	private startTime: number = Date.now();
	private clientCount = 0;
	private shuttingDown = false;
	private _eventLoopTimer: ReturnType<typeof setInterval> | null = null;

	// Enhanced daemon fields (Ticket 8.7)
	private pinHash: string | null;
	private readonly auth: AuthManager;
	private tlsEnabled: boolean;
	private keepAwake: boolean;
	private readonly smartDefault: boolean;
	private tlsCerts: TlsCerts | null = null;
	/** True when host was explicitly provided via options (not auto-defaulted). */
	private readonly hostExplicit: boolean;

	// Relay integration
	private readonly instanceManager: InstanceManager;
	private readonly staticDir: string;
	private pushManager: PushNotificationManager | null = null;

	// Version checker (Ticket 3.4)
	private versionChecker: VersionChecker | null = null;

	// Keep-awake manager (Ticket 3.5)
	private keepAwakeManager: KeepAwake | null = null;
	private keepAwakeCommand: string | undefined;
	private keepAwakeArgs: string[] | undefined;

	// Storage monitor (Ticket 6.2 AC8)
	private storageMonitor: StorageMonitor | null = null;

	// Port scanner for auto-discovery
	private scanner: PortScanner | null = null;

	// HTTP request router & shared Mullvad search service
	private router: RequestRouter | null = null;
	private chat: ChatService | undefined;
	/** Single shared daemon-owned Mullvad private research service. */
	mullvadSearch: MullvadSearchService;
	/** Optional host-side Mullvad MCP UDS server (active when CONDUIT_MULLVAD_MCP_SOCK + mullvadSearch are configured). */
	private mullvadMcpServer: MullvadMcpServer | null = null;
	private readonly mullvadMcpSocketPathOption: string | undefined;
	private readonly mullvadMcpPortOption: number | undefined;
	private resolvedMullvadMcpSocketPath: string | undefined;
	/** Persisted runtime Mullvad privacy controls (Chat, Code, Agent MCP, excerpt budget, max results). */
	private mullvadSettings: MullvadRuntimeSettings = {
		...DEFAULT_MULLVAD_RUNTIME_SETTINGS,
	};
	/** OpenCode instance IDs that have actively registered `private_mullvad` MCP. */
	private readonly mullvadMcpRegisteredInstances = new Set<string>();

	// Crash counter & config save queue
	private readonly crashCounter = new CrashCounter();
	private readonly configSaveQueue = new ConfigSaveQueue();

	// Structured logger — initialised in the constructor after setLogLevel()
	private readonly log: Logger;

	// ── Async lifecycle management ──────────────────────────────────────
	private serviceRegistry = new ServiceRegistry();
	private tracker = new AsyncTracker();
	private shutdownTimer: ReturnType<typeof setTimeout> | null = null;

	// Process error handlers — stored so stop() can remove them (prevents listener leak)
	private _onUnhandledRejection: ((err: unknown) => void) | null = null;
	private _onUncaughtException: ((err: Error) => void) | null = null;

	constructor(options?: DaemonOptions) {
		// Apply log configuration first so every logger created below uses the
		// requested level/format (including this.log).
		if (options?.logLevel) setLogLevel(options.logLevel);
		if (options?.logFormat) setLogFormat(options.logFormat);
		this.log = createLogger("daemon");

		const configDir = options?.configDir ?? DEFAULT_CONFIG_DIR;
		this.port = options?.port ?? DEFAULT_PORT;
		this.hostExplicit = options?.host != null;
		this.host = options?.host ?? "127.0.0.1";
		this.configDir = configDir;
		this.socketPath = options?.socketPath ?? join(configDir, "relay.sock");
		this.logPath = options?.logPath ?? join(configDir, "daemon.log");
		this.pidPath = options?.pidPath ?? join(configDir, "daemon.pid");
		this.pinHash = options?.pinHash ?? null;
		this.auth = new AuthManager({
			statePath: join(configDir, "auth-cookies.json"),
			pinHash: this.pinHash,
		});
		this.tlsEnabled = options?.tlsEnabled ?? false;
		this.keepAwake = options?.keepAwake ?? false;
		this.keepAwakeCommand = options?.keepAwakeCommand;
		this.keepAwakeArgs = options?.keepAwakeArgs;
		this.smartDefault = options?.smartDefault ?? true;
		this.mullvadMcpSocketPathOption = options?.mullvadMcpSocketPath?.trim()
			? options.mullvadMcpSocketPath.trim()
			: undefined;
		this.mullvadMcpPortOption = options?.mullvadMcpPort;
		this.mullvadSettings = normalizeMullvadSettings(
			loadRelaySettings(this.configDir).mullvad,
		);
		this.mullvadSearch =
			options?.mullvadSearch ??
			createConfiguredMullvadSearch() ??
			new MullvadSearchService();
		this.bindMullvadSearchRuntimeHooks();
		this.instanceManager = new InstanceManager(this.serviceRegistry);
		this.registry = new ProjectRegistry(this.serviceRegistry);

		// Auto-persist config on project mutations
		this.registry.on("project_added", () => this.persistConfig());
		this.registry.on("project_ready", () => this.persistConfig());
		this.registry.on("project_updated", () => this.persistConfig());
		this.registry.on("project_removed", () => {
			// Skip auto-persist during shutdown — stop() already saved final config
			// before calling stopAll(), and the registry is being torn down.
			if (!this.shuttingDown) this.persistConfig();
		});

		// Log state transitions
		this.registry.on("project_added", (slug) =>
			this.log.info({ slug }, "Project registered"),
		);
		this.registry.on("project_ready", (slug) =>
			this.log.info({ slug }, "Project relay ready"),
		);
		this.registry.on("project_error", (slug, error) =>
			this.log.warn({ slug, error }, "Project relay failed"),
		);
		this.registry.on("project_removed", (slug) =>
			this.log.info({ slug }, "Project removed"),
		);

		wireInstanceHealthAndStatus(
			this.instanceManager,
			this.registry,
			this.tracker,
		);

		// Backward compatibility: create "default" instance from opencodeUrl
		const initialUrl = options?.opencodeUrl ?? null;
		if (initialUrl) {
			const urlPort = (() => {
				try {
					return new URL(initialUrl).port;
				} catch {
					return "";
				}
			})();
			const port = urlPort ? parseInt(urlPort, 10) : DEFAULT_OPENCODE_PORT;
			this.instanceManager.addInstance("default", {
				name: "Default",
				port,
				managed: false,
				url: initialUrl,
			});
		}

		this.staticDir = options?.staticDir ?? DEFAULT_STATIC_DIR;
	}

	// ─── Lifecycle ──────────────────────────────────────────────────────────

	/** Start the daemon: HTTP server + IPC socket + signal handlers */
	async start(): Promise<void> {
		const startupT0 = Date.now();
		const elapsed = () => `${Date.now() - startupT0}ms`;

		// Ensure config directory exists with owner-only permissions
		if (!existsSync(this.configDir)) {
			mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
		}

		// Record crash for crash-counter tracking
		this.crashCounter.record();
		if (this.crashCounter.shouldGiveUp()) {
			throw new Error(
				"Daemon crashed too many times within crash window — giving up",
			);
		}

		// Write PID file
		writePidFile(this.configDir, this.pidPath);
		this.log.debug(`[startup:${elapsed()}] PID file + crash counter done`);

		// Rehydrate instances, projects, dismissed paths, and keep-awake config
		const chatPorts = new Set(configuredChatPorts());
		const savedConfig = rehydrateDaemonConfig({
			configDir: this.configDir,
			chatPorts,
			instanceManager: this.instanceManager,
			registry: this.registry,
			persistedSessionCounts: this.persistedSessionCounts,
			dismissedPaths: this.dismissedPaths,
			setKeepAwakeCommand: (cmd) => {
				this.keepAwakeCommand = cmd;
			},
			setKeepAwakeArgs: (args) => {
				this.keepAwakeArgs = args;
			},
			log: this.log,
		});

		this.log.info(
			`[startup:${elapsed()}] Rehydrated config (${this.registry.size} projects, ${savedConfig?.instances?.length ?? 0} instances)`,
		);
		this.log.debug(`[startup:${elapsed()}] Rehydration complete`);

		// Smart-default OpenCode detection / managed spawn / auto-start
		await resolveSmartDefaultInstance(
			{
				smartDefault: this.smartDefault,
				instanceManager: this.instanceManager,
				log: this.log,
			},
			elapsed,
		);

		// Start IPC server early so the CLI can send commands while the rest
		// of the daemon initialises (TLS, HTTP, relays, port scanning).
		await this.startIPCServer();
		this.log.debug(`[startup:${elapsed()}] IPC server listening`);

		// Initialize push notification manager (non-fatal if it fails)
		this.pushManager = await initPushManager(this.configDir, this.log);
		this.log.debug(`[startup:${elapsed()}] Push notifications init done`);

		// Load TLS certificates when TLS is enabled.
		const tlsResult = await setupDaemonTls({
			tlsEnabled: this.tlsEnabled,
			host: this.host,
			hostExplicit: this.hostExplicit,
			configDir: this.configDir,
			log: this.log,
		});
		this.tlsEnabled = tlsResult.tlsEnabled;
		this.tlsCerts = tlsResult.tlsCerts;
		this.host = tlsResult.host;
		this.log.info(
			`[startup:${elapsed()}] TLS certs ${this.tlsEnabled ? "loaded" : "skipped"}`,
		);

		// Reload persisted Mullvad runtime controls before starting MCP or wiring services
		this.mullvadSettings = normalizeMullvadSettings(
			loadRelaySettings(this.configDir).mullvad,
		);

		// Refresh shared Mullvad search service if env vars were set after construction
		if (!this.mullvadSearch.configured) {
			const configured = createConfiguredMullvadSearch();
			if (configured) {
				this.mullvadSearch = configured;
			}
		}
		this.bindMullvadSearchRuntimeHooks();

		// Warm up Mullvad health cache non-blockingly and start optional host MCP UDS server
		this.resolvedMullvadMcpSocketPath =
			this.mullvadMcpSocketPathOption ??
			(process.env["CONDUIT_MULLVAD_MCP_SOCK"]?.trim() || undefined);
		if (this.mullvadSearch.configured) {
			this.tracker.track(
				this.mullvadSearch.getHealthStatus().catch((err) => {
					this.log.debug(
						{ error: formatErrorDetail(err) },
						"Initial Mullvad health probe failed (fail-closed)",
					);
				}),
			);
			if (this.resolvedMullvadMcpSocketPath) {
				await this.startMullvadMcpServer(this.resolvedMullvadMcpSocketPath);
			}
		}

		// Create ChatService and HTTP RequestRouter wired to the single shared MullvadSearchService
		this.chat = createDaemonChatService({
			configDir: this.configDir,
			instanceManager: this.instanceManager,
			pushManager: this.pushManager,
			log: this.log,
		});
		this.chat?.bindMullvadSearch(this.mullvadSearch);
		this.chat?.setSearchOptions({
			isSearchEnabled: () => this.mullvadSettings.interactiveChatEnabled,
			getMaxSearchResults: () => this.mullvadSettings.maxResults,
		});
		this.router = createDaemonRequestRouter({
			chat: this.chat,
			auth: this.auth,
			staticDir: this.staticDir,
			configDir: this.configDir,
			registry: this.registry,
			persistedSessionCounts: this.persistedSessionCounts,
			port: this.port,
			tlsEnabled: this.tlsEnabled,
			pushManager: this.pushManager,
			tlsCerts: this.tlsCerts,
			hasPin: () => this.pinHash !== null,
			getStatus: () => this.getStatus(),
			addProject: (dir, slug, instanceId) =>
				this.addProject(dir, slug, instanceId),
			removeProject: (slug) => this.removeProject(slug),
			mullvadControl: this.buildMullvadControlAdapter(),
		});
		this.router.setMullvadSearch(this.mullvadSearch);

		// Start HTTP server
		await this.startHttpServer();
		this.log.debug(`[startup:${elapsed()}] HTTP server listening`);

		// Start HTTP onboarding server on port+1 when TLS is active
		if (this.tlsEnabled) {
			await this.startOnboardingServer();
		}

		// WebSocket upgrade router — routes /p/{slug}/ws to the correct relay's WSS.
		const wsServer = this.upgradeServer ?? this.httpServer;
		// biome-ignore lint/style/noNonNullAssertion: safe — initialized by startHttpServer above
		attachWebSocketUpgradeHandler(wsServer!, {
			isTlsEnabled: () => this.tlsEnabled,
			hasPin: () => this.auth.hasPin(),
			// biome-ignore lint/style/noNonNullAssertion: safe — router initialized before HTTP server
			checkAuth: (req) => this.router!.checkAuth(req),
			isShuttingDown: () => this.shuttingDown,
			ensureRelayStarted: (slug) => this.ensureRelayStarted(slug),
			waitForRelay: (slug, timeoutMs) =>
				this.registry.waitForRelay(slug, timeoutMs),
			touchLastUsed: (slug) => this.registry.touchLastUsed(slug),
			log: this.log,
		});

		// Port scanner for auto-discovery (skipped when smartDefault is false)
		if (this.smartDefault) {
			this.scanner = startDaemonPortScanner({
				serviceRegistry: this.serviceRegistry,
				instanceManager: this.instanceManager,
				registry: this.registry,
				tracker: this.tracker,
				chatPorts,
				log: this.log,
			});
		}

		this.log.info(
			`[startup:${elapsed()}] Port scanner + WS upgrade handler ready`,
		);
		this.log.info(
			`[startup:${elapsed()}] Relay startup dispatched for ${this.registry.size} project(s)`,
		);

		// Eagerly fetch session counts from OpenCode before slow relay init finishes
		this.prefetchSessionCounts();

		// When an instance becomes healthy, reset error-state relays for lazy retry
		// and register the host-side Mullvad MCP bridge if active.
		this.instanceManager.on("status_changed", (instance: OpenCodeInstance) => {
			if (instance.status !== "healthy") {
				this.mullvadMcpRegisteredInstances.delete(instance.id);
				return;
			}
			for (const slug of this.registry.slugs()) {
				if (this.registry.resetError(slug)) {
					this.log.info({ slug }, "Reset error-state project for lazy retry");
				}
			}
			if (this.mullvadMcpServer && this.mullvadSettings.agentMcpEnabled) {
				this.tracker.track(
					this.registerMullvadMcpForInstance(instance).catch(() => {}),
				);
			}
		});

		// Register Mullvad MCP on any already-healthy loopback instances
		if (this.mullvadMcpServer && this.mullvadSettings.agentMcpEnabled) {
			for (const inst of this.instanceManager.getInstances()) {
				if (inst.status === "healthy") {
					this.tracker.track(
						this.registerMullvadMcpForInstance(inst).catch(() => {}),
					);
				}
			}
		}

		// Install signal handlers
		installSignalHandlers(() => {
			this.stop();
		});

		// Prevent unhandled rejections and uncaught exceptions from crashing the daemon
		this._onUnhandledRejection = (err) => {
			this.log.error(
				{ error: err instanceof Error ? err.message : String(err) },
				"Unhandled rejection (daemon kept alive)",
			);
		};
		this._onUncaughtException = (err) => {
			this.log.error(
				{ error: err.message, stack: err.stack },
				"Uncaught exception (daemon kept alive)",
			);
		};
		process.on("unhandledRejection", this._onUnhandledRejection);
		process.on("uncaughtException", this._onUncaughtException);

		// Mark start time (resets crash window on success)
		this.startTime = Date.now();

		// Discover projects from OpenCode (non-blocking)
		if (this.smartDefault) {
			this.tracker.track(
				this.discoverProjects().catch((err) => {
					this.log.warn(
						"Failed to discover projects on startup:",
						formatErrorDetail(err),
					);
				}),
			);
		}

		// Clear any previous crash info and save config (Ticket 8.7)
		clearCrashInfo(this.configDir);
		await saveDaemonConfig(this.buildConfig(), this.configDir);

		// Start background services (VersionChecker, KeepAwake, StorageMonitor, event loop detector)
		const firstProject = this.getProjects()[0];
		const services = startBackgroundServices({
			serviceRegistry: this.serviceRegistry,
			registry: this.registry,
			keepAwake: this.keepAwake,
			keepAwakeCommand: this.keepAwakeCommand,
			keepAwakeArgs: this.keepAwakeArgs,
			storagePath: firstProject?.directory ?? process.cwd(),
			log: this.log,
		});
		this.versionChecker = services.versionChecker;
		this.keepAwakeManager = services.keepAwakeManager;
		this.storageMonitor = services.storageMonitor;
		this._eventLoopTimer = services.eventLoopTimer;

		this.log.info(`Daemon fully started in ${elapsed()}`);
	}

	/** Gracefully stop the daemon */
	async stop(): Promise<void> {
		if (this.shuttingDown) return;
		this.shuttingDown = true;

		// Clear shutdown timer if stop() called through another path
		if (this.shutdownTimer) {
			clearTimeout(this.shutdownTimer);
			this.shutdownTimer = null;
		}

		// Remove signal handlers
		removeSignalHandlers();

		// Remove process error handlers (prevents listener leak across start/stop cycles)
		if (this._onUnhandledRejection) {
			process.removeListener("unhandledRejection", this._onUnhandledRejection);
			this._onUnhandledRejection = null;
		}
		if (this._onUncaughtException) {
			process.removeListener("uncaughtException", this._onUncaughtException);
			this._onUncaughtException = null;
		}

		// Stop event loop monitor
		if (this._eventLoopTimer) clearInterval(this._eventLoopTimer);
		this._eventLoopTimer = null;

		// Wait for any in-flight config save, then persist final config (Fix #11)
		await this.flushConfigSave();
		await saveDaemonConfig(this.buildConfig(), this.configDir);

		// Drain ALL tracked services (PortScanner, VersionChecker, StorageMonitor,
		// KeepAwake, InstanceManager, ProjectRegistry, and all relay services)
		await this.serviceRegistry.drainAll();

		// Drain Daemon's own tracked promises
		await this.tracker.drain();

		// Null out service references that are NOT readonly
		this.scanner = null;
		this.versionChecker = null;
		this.storageMonitor = null;
		this.keepAwakeManager = null;

		// Close IPC clients
		for (const client of this.ipcClients) {
			try {
				client.destroy();
			} catch {
				/* already closed */
			}
		}
		this.ipcClients.clear();

		// Close IPC server
		await this.closeIPC();

		// Close onboarding server
		await this.closeOnboarding();

		// Close active Chat SSE streams and timers before closing HTTP server
		this.chat?.close();
		this.chat = undefined;
		this.mullvadSearch.clearAll();

		// Close optional host-side Mullvad MCP UDS server and unlink its socket
		if (this.mullvadMcpServer) {
			await this.mullvadMcpServer.close();
			this.mullvadMcpServer = null;
		}
		this.mullvadMcpRegisteredInstances.clear();

		// Close HTTP server
		await this.closeHttp();

		// Remove PID file
		removePidFile(this.pidPath);

		// Remove socket file
		removeSocketFile(this.socketPath);

		this.shuttingDown = false;
	}

	// ─── Project management ─────────────────────────────────────────────────

	/** Add a project, generating a slug if needed */
	async addProject(
		directory: string,
		slug?: string,
		instanceId?: string,
	): Promise<StoredProject> {
		const validatedDir = resolveAndValidateProjectPath(
			directory,
			this.configDir,
			this.getProjects().map((p) => p.directory),
		);

		// Un-dismiss: explicit add overrides a prior removal
		this.dismissedPaths.delete(validatedDir);

		// Check if directory is already registered
		const existing = this.registry.findByDirectory(validatedDir);
		if (existing) {
			return existing.project;
		}

		const existingSlugs = new Set(this.registry.slugs());
		const resolvedSlug = slug ?? generateSlug(validatedDir, existingSlugs);
		const parts = validatedDir.replace(/\\/g, "/").split("/").filter(Boolean);
		const title = parts[parts.length - 1] ?? "project";

		// Resolve instance: explicit > first healthy > first available > undefined
		const resolvedInstanceId =
			instanceId ??
			this.instanceManager.getInstances().find((i) => i.status === "healthy")
				?.id ??
			this.instanceManager.getInstances()[0]?.id;

		const project: StoredProject = {
			slug: resolvedSlug,
			directory: validatedDir,
			title,
			lastUsed: Date.now(),
			...(resolvedInstanceId != null && { instanceId: resolvedInstanceId }),
		};

		// Register the project without starting a relay. Relays are started
		// lazily on first WS connection (see ensureRelayStarted).
		this.registry.addWithoutRelay(project);

		// Sync recent projects
		syncDaemonRecentProjects(this.getProjects(), this.configDir);

		// Wait for the config save triggered by project_added event
		await this.flushConfigSave();

		return project;
	}

	/** Remove a project by slug */
	async removeProject(slug: string): Promise<void> {
		const entry = this.registry.get(slug);
		if (!entry) {
			throw new Error(`Project "${slug}" not found`);
		}

		const directory = entry.project.directory;
		// Remember the directory so auto-discovery won't re-add it
		this.dismissedPaths.add(directory);

		await this.registry.remove(slug);

		// Best-effort cleanup of daemon-managed git worktrees (<configDir>/worktrees/task-*)
		try {
			await removeManagedWorktree(directory, join(this.configDir, "worktrees"));
		} catch (err) {
			this.log.warn(
				`Failed to clean up managed worktree for "${slug}":`,
				formatErrorDetail(err),
			);
		}

		// Sync recent projects
		syncDaemonRecentProjects(this.getProjects(), this.configDir);

		// Wait for the config save triggered by project removal events
		await this.flushConfigSave();
	}

	/** Get all registered projects */
	getProjects(): ReadonlyArray<Readonly<StoredProject>> {
		return this.registry.allProjects();
	}

	/** Get all registered OpenCode instances */
	getInstances(): ReadonlyArray<Readonly<OpenCodeInstance>> {
		return this.instanceManager.getInstances();
	}

	/** Get the port scanner (for scan_now handler). */
	getScanner(): PortScanner | null {
		return this.scanner;
	}

	/**
	 * Switch a project's instance binding and rebuild its relay.
	 * Stops the old relay (if any), resolves the new instance URL, and creates
	 * a fresh relay connected to the new OpenCode server.
	 */
	async setProjectInstance(slug: string, instanceId: string): Promise<void> {
		this.registry.updateProject(slug, { instanceId });

		// biome-ignore lint/style/noNonNullAssertion: safe — updateProject just succeeded
		const project = this.registry.getProject(slug)!;
		const opencodeUrl = this.resolveOpencodeUrl(instanceId);
		if (opencodeUrl) {
			await this.registry.replaceRelay(
				slug,
				this.buildRelayFactory(project, opencodeUrl),
			);
		}
	}

	/**
	 * Discover and register projects from OpenCode's /project API.
	 * Non-fatal: logs errors but doesn't throw.
	 */
	async discoverProjects(): Promise<void> {
		return discoverProjectsImpl({
			resolveOpencodeUrl: () => this.resolveOpencodeUrl(),
			dismissedPaths: this.dismissedPaths,
			registry: this.registry,
			addProject: (dir) => this.addProject(dir),
		});
	}

	// ─── Status ─────────────────────────────────────────────────────────────

	/** Get daemon status */
	getStatus(): DaemonStatus {
		const tsIP = getTailscaleIP();
		const allIPs = getAllIPs();
		const lanIP = allIPs.find((ip) => !ip.startsWith("100.")) ?? null;

		// Sum session counts across all projects
		let sessionCount = 0;
		for (const slug of this.registry.slugs()) {
			const e = this.registry.get(slug);
			if (!e) continue;
			const relay = e.status === "ready" ? e.relay : undefined;
			sessionCount +=
				relay?.sessionMgr.getLastKnownSessionCount() ||
				relay?.messageCache.sessionCount() ||
				this.persistedSessionCounts.get(slug) ||
				0;
		}

		const mullvad = this.mullvadSearch.getCachedHealthStatus();
		const sandbox = detectAllInstancesSandboxPosture(
			this.instanceManager.getInstances().map((inst) => {
				const extUrl = this.instanceManager.getExternalUrl(inst.id);
				return {
					id: inst.id,
					port: inst.port,
					managed: inst.managed,
					status: inst.status,
					...(inst.pid !== undefined && { pid: inst.pid }),
					...(extUrl !== undefined && { url: extUrl }),
					mullvadMcpRegistered: this.mullvadMcpRegisteredInstances.has(inst.id),
				};
			}),
			{
				mullvad: {
					status: mullvad.status,
					checkedAt: mullvad.checkedAt,
					...(mullvad.errorCode !== undefined && { error: mullvad.errorCode }),
				},
			},
		);

		return {
			ok: true,
			uptime: (Date.now() - this.startTime) / 1000,
			port: this.port,
			host: this.host,
			...(tsIP != null && { tailscaleIP: tsIP }),
			...(lanIP != null && { lanIP }),
			projectCount: this.registry.size,
			sessionCount,
			clientCount: this.clientCount,
			pinEnabled: this.pinHash !== null,
			tlsEnabled: this.tlsEnabled,
			keepAwake: this.keepAwake,
			sandbox,
			mullvad,
			projects: Array.from(this.registry.slugs()).map((slug) => {
				// biome-ignore lint/style/noNonNullAssertion: slug comes from registry.slugs(), entry is guaranteed
				const entry = this.registry.get(slug)!;
				return {
					slug,
					directory: entry.project.directory,
					title: entry.project.title,
					status: entry.status,
					...(entry.project.lastUsed != null && {
						lastUsed: entry.project.lastUsed,
					}),
				};
			}),
		};
	}

	// ─── Private: Helper methods ────────────────────────────────────────────

	/** Get the running host-side Mullvad MCP server (if active). */
	getMullvadMcpServer(): MullvadMcpServer | null {
		return this.mullvadMcpServer;
	}

	/** Check whether `private_mullvad` MCP is actively registered on an instance. */
	isMullvadMcpRegistered(instanceId: string): boolean {
		return this.mullvadMcpRegisteredInstances.has(instanceId);
	}

	/** Current persisted Mullvad runtime settings snapshot. */
	getMullvadRuntimeSettings(): MullvadRuntimeSettings {
		return { ...this.mullvadSettings };
	}

	/**
	 * Persist and live-apply Mullvad runtime settings (Chat, Code, Agent MCP,
	 * excerpt budget, max results) with zero OpenCode restart.
	 */
	async updateMullvadRuntimeSettings(
		patch: Partial<MullvadRuntimeSettings>,
	): Promise<MullvadRuntimeSettings> {
		const next = normalizeMullvadSettings(patch, this.mullvadSettings);
		saveRelaySettings({ mullvad: next }, this.configDir);
		this.mullvadSettings = next;

		if (this.mullvadMcpServer) {
			this.mullvadMcpServer.setEnabled(next.agentMcpEnabled);
		}

		// Dual-layer live Agent MCP toggle across healthy loopback OpenCode instances
		if (!next.agentMcpEnabled) {
			const instances = this.instanceManager.getInstances();
			await Promise.all(
				instances
					.filter(
						(inst) =>
							inst.status === "healthy" ||
							this.mullvadMcpRegisteredInstances.has(inst.id),
					)
					.map((inst) => this.disconnectMullvadMcpForInstance(inst)),
			);
			this.mullvadMcpRegisteredInstances.clear();
		} else if (this.mullvadMcpServer) {
			const instances = this.instanceManager.getInstances();
			await Promise.all(
				instances
					.filter((inst) => inst.status === "healthy")
					.map((inst) => this.registerMullvadMcpForInstance(inst)),
			);
		}

		return { ...this.mullvadSettings };
	}

	/** Honest read-only host capability & sandbox posture snapshot for Mullvad Control Center. */
	getMullvadCapabilities(
		posture?: MullvadHealthPosture,
	): MullvadCapabilitiesSnapshot {
		const effectivePosture =
			posture ?? this.mullvadSearch.getCachedHealthStatus();
		const sandbox = detectAllInstancesSandboxPosture(
			this.instanceManager.getInstances().map((inst) => {
				const extUrl = this.instanceManager.getExternalUrl(inst.id);
				return {
					id: inst.id,
					port: inst.port,
					managed: inst.managed,
					status: inst.status,
					...(inst.pid !== undefined && { pid: inst.pid }),
					...(extUrl !== undefined && { url: extUrl }),
					mullvadMcpRegistered: this.mullvadMcpRegisteredInstances.has(inst.id),
				};
			}),
			{
				mullvad: {
					status: effectivePosture.status,
					checkedAt: effectivePosture.checkedAt,
					...(effectivePosture.errorCode !== undefined && {
						error: effectivePosture.errorCode,
					}),
				},
			},
		);

		const mcpSocketConfigured = Boolean(
			this.resolvedMullvadMcpSocketPath ??
				this.mullvadMcpSocketPathOption ??
				process.env["CONDUIT_MULLVAD_MCP_SOCK"]?.trim(),
		);

		return {
			workerConfigured: this.mullvadSearch.configured,
			provider: effectivePosture.provider ?? "unknown",
			mcpSocketConfigured,
			mcpServerRunning: this.mullvadMcpServer !== null,
			mcpRegisteredCount: this.mullvadMcpRegisteredInstances.size,
			sandboxed: sandbox.sandboxed,
			networkIsolated: sandbox.networkIsolated,
			webBridge: sandbox.webBridge ?? "none",
			egressMode: sandbox.egressMode ?? "direct_host",
		};
	}

	private bindMullvadSearchRuntimeHooks(): void {
		this.mullvadSearch.setRuntimeHooks({
			getDefaultMaxResults: () => this.mullvadSettings.maxResults,
			getDefaultCodeMaxChars: () => this.mullvadSettings.codeMaxChars,
			isSurfaceEnabled: (surface) =>
				surface === "chat"
					? this.mullvadSettings.interactiveChatEnabled
					: this.mullvadSettings.interactiveCodeEnabled,
		});
	}

	private createOpenCodeClientForInstance(
		instance: OpenCodeInstance,
	): OpenCodeClient | null {
		const url = this.resolveOpencodeUrl(instance.id);
		if (!url || !isLoopbackUrl(url)) return null;
		const password =
			instance.env?.["OPENCODE_SERVER_PASSWORD"] ??
			process.env["OPENCODE_SERVER_PASSWORD"];
		const username =
			instance.env?.["OPENCODE_SERVER_USERNAME"] ??
			process.env["OPENCODE_SERVER_USERNAME"] ??
			"opencode";
		return new OpenCodeClient({
			baseUrl: url,
			...(password ? { auth: { username, password } } : {}),
			timeout: 5_000,
			retries: 0,
		});
	}

	private resolveOpenCodeClientForProject(slug: string): OpenCodeClient | null {
		const entry = this.registry.get(slug);
		if (!entry) return null;
		if (entry.status === "ready" && entry.relay?.client) {
			return entry.relay.client;
		}
		const instanceId = entry.project.instanceId;
		const inst = instanceId
			? this.instanceManager.getInstance(instanceId)
			: this.instanceManager.getInstances()[0];
		if (!inst) return null;
		return this.createOpenCodeClientForInstance(inst);
	}

	private buildMullvadControlAdapter(): MullvadControlAdapter {
		const FETCH_ACTION = "private_mullvad__private_web_fetch";
		const extractDomains = (
			rules: ReadonlyArray<{
				action: string;
				resource: string;
				effect: string;
			}>,
		): string[] => {
			const seen = new Set<string>();
			for (const r of rules) {
				if (r.action !== FETCH_ACTION || r.effect !== "allow") continue;
				const host = r.resource.trim().toLowerCase();
				if (isValidSinglePublicHostname(host)) {
					seen.add(host);
				}
			}
			return [...seen].sort();
		};

		return {
			getSettings: () => this.getMullvadRuntimeSettings(),
			updateSettings: (patch) => this.updateMullvadRuntimeSettings(patch),
			getCapabilities: (posture) => this.getMullvadCapabilities(posture),
			domains: {
				listDomains: async (slug, sessionId) => {
					const client = this.resolveOpenCodeClientForProject(slug);
					if (!client) {
						throw new Error(`No OpenCode client available for project ${slug}`);
					}
					const rules = await client.getSessionPermissions(sessionId);
					return extractDomains(rules);
				},
				addDomain: async (slug, sessionId, host) => {
					const client = this.resolveOpenCodeClientForProject(slug);
					if (!client) {
						throw new Error(`No OpenCode client available for project ${slug}`);
					}
					await client.addSessionPermission(sessionId, {
						action: FETCH_ACTION,
						resource: host,
						effect: "allow",
					});
					const rules = await client.getSessionPermissions(sessionId);
					return extractDomains(rules);
				},
				removeDomain: async (slug, sessionId, host) => {
					const client = this.resolveOpenCodeClientForProject(slug);
					if (!client) {
						throw new Error(`No OpenCode client available for project ${slug}`);
					}
					const current = await client.getSessionPermissions(sessionId);
					const next = current.filter(
						(r) =>
							!(
								r.action === FETCH_ACTION &&
								r.effect === "allow" &&
								r.resource.trim().toLowerCase() === host
							),
					);
					await client.updateSessionPermissions(sessionId, next);
					return extractDomains(next);
				},
				clearDomains: async (slug, sessionId) => {
					const client = this.resolveOpenCodeClientForProject(slug);
					if (!client) {
						throw new Error(`No OpenCode client available for project ${slug}`);
					}
					const current = await client.getSessionPermissions(sessionId);
					const next = current.filter(
						(r) => !(r.action === FETCH_ACTION && r.effect === "allow"),
					);
					await client.updateSessionPermissions(sessionId, next);
					return [];
				},
			},
		};
	}

	private resolveMullvadMcpPort(): number {
		if (
			this.mullvadMcpPortOption !== undefined &&
			Number.isInteger(this.mullvadMcpPortOption) &&
			this.mullvadMcpPortOption >= 1024 &&
			this.mullvadMcpPortOption <= 65535
		) {
			return this.mullvadMcpPortOption;
		}
		const envPortRaw = process.env["CONDUIT_MULLVAD_MCP_PORT"]?.trim();
		if (envPortRaw) {
			const parsed = Number.parseInt(envPortRaw, 10);
			if (Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65535) {
				return parsed;
			}
		}
		return DEFAULT_MULLVAD_MCP_PORT;
	}

	private async startMullvadMcpServer(socketPath: string): Promise<void> {
		try {
			const sockDir = dirname(socketPath);
			if (!existsSync(sockDir)) {
				mkdirSync(sockDir, { recursive: true, mode: 0o700 });
			}
			const server = createMullvadMcpServer({
				socketPath,
				backend: {
					searchDirect: (query, opts) =>
						this.mullvadSearch.searchDirect(query, opts),
					readDirect: (url, opts) => this.mullvadSearch.readDirect(url, opts),
				},
				isEnabled: () => this.mullvadSettings.agentMcpEnabled,
				getMaxResults: () => this.mullvadSettings.maxResults,
				getMaxFetchChars: () => this.mullvadSettings.codeMaxChars,
				onBackendError: () => {
					this.mullvadSearch.invalidateHealth("exit_unverified");
				},
			});
			server.setEnabled(this.mullvadSettings.agentMcpEnabled);
			await server.start();
			this.mullvadMcpServer = server;
			this.log.info(
				{ socketPath },
				"Host Mullvad MCP server listening (mode 0600)",
			);
		} catch (err) {
			this.mullvadMcpServer = null;
			this.log.warn(
				{ socketPath, error: formatErrorDetail(err) },
				"Failed to start host Mullvad MCP server (fail-closed)",
			);
		}
	}

	private async registerMullvadMcpForInstance(
		instance: OpenCodeInstance,
	): Promise<boolean> {
		if (
			!this.mullvadMcpServer ||
			!this.mullvadSettings.agentMcpEnabled ||
			this.shuttingDown
		) {
			return false;
		}
		if (instance.status !== "healthy") {
			this.mullvadMcpRegisteredInstances.delete(instance.id);
			return false;
		}
		const client = this.createOpenCodeClientForInstance(instance);
		if (!client) {
			this.mullvadMcpRegisteredInstances.delete(instance.id);
			return false;
		}
		const port = this.resolveMullvadMcpPort();
		try {
			await registerPrivateMullvadMcp(client, {
				port,
				token: this.mullvadMcpServer.token,
			});
			await client.connectMcpServer(PRIVATE_MULLVAD_MCP_NAME).catch(() => {});
			this.mullvadMcpRegisteredInstances.add(instance.id);
			this.log.info(
				{ instanceId: instance.id, port },
				"Registered private_mullvad MCP on OpenCode instance",
			);
			return true;
		} catch (err) {
			this.mullvadMcpRegisteredInstances.delete(instance.id);
			this.log.warn(
				{ instanceId: instance.id, error: formatErrorDetail(err) },
				"Failed to register private_mullvad MCP on OpenCode instance (fail-closed)",
			);
			return false;
		}
	}

	private async disconnectMullvadMcpForInstance(
		instance: OpenCodeInstance,
	): Promise<void> {
		this.mullvadMcpRegisteredInstances.delete(instance.id);
		const client = this.createOpenCodeClientForInstance(instance);
		if (!client) return;
		try {
			await client.disconnectMcpServer(PRIVATE_MULLVAD_MCP_NAME);
			this.log.info(
				{ instanceId: instance.id },
				"Disconnected private_mullvad MCP on OpenCode instance",
			);
		} catch (err) {
			this.log.debug(
				{ instanceId: instance.id, error: formatErrorDetail(err) },
				"Disconnect private_mullvad MCP ignored (instance may not have registered it)",
			);
		}
	}

	private resolveOpencodeUrl(instanceId?: string): string | null {
		if (!instanceId) {
			// Fall back to first available instance
			const instances = this.instanceManager.getInstances();
			if (instances.length === 0) return null;
			try {
				// biome-ignore lint/style/noNonNullAssertion: safe — guarded by length check
				return this.instanceManager.getInstanceUrl(instances[0]!.id);
			} catch {
				this.log.debug(
					"Failed to resolve OpenCode URL for first available instance",
				);
				return null;
			}
		}
		try {
			return this.instanceManager.getInstanceUrl(instanceId);
		} catch {
			this.log.debug(
				{ instanceId },
				"Failed to resolve OpenCode URL for instance",
			);
			return null;
		}
	}

	/**
	 * Start a relay for a project if one isn't already started or in-flight.
	 * Called lazily from the WS upgrade handler on first client connection.
	 * No-op if the relay is already ready or being created.
	 */
	private ensureRelayStarted(slug: string): void {
		const entry = this.registry.get(slug);
		if (!entry) return;
		if (entry.status === "ready") return;
		if (entry.status === "registering" && this.registry.isStarting(slug))
			return;
		const opencodeUrl = this.resolveOpencodeUrl(entry.project.instanceId);
		if (!opencodeUrl) return;
		this.log.info({ slug }, "Lazy-starting relay on first client connection");
		this.registry.startRelay(
			slug,
			this.buildRelayFactory(entry.project, opencodeUrl),
		);
	}

	private buildRelayFactory(
		project: StoredProject,
		opencodeUrl: string,
	): (signal: AbortSignal) => Promise<ProjectRelay> {
		return buildDaemonRelayFactory(project, opencodeUrl, {
			getHttpServer: () => this.httpServer,
			serviceRegistry: this.serviceRegistry,
			registry: this.registry,
			instanceManager: this.instanceManager,
			getScanner: () => this.scanner,
			getPushManager: () => this.pushManager,
			configDir: this.configDir,
			getProjects: () => this.getProjects(),
			addProject: (dir) => this.addProject(dir),
			removeProject: (slug) => this.removeProject(slug),
			setProjectInstance: (slug, instanceId) =>
				this.setProjectInstance(slug, instanceId),
			persistConfig: () => this.persistConfig(),
		});
	}

	private persistConfig(): void {
		this.configSaveQueue.scheduleConfigSave(
			() => this.buildConfig(),
			this.configDir,
		);
	}

	/** Wait for any in-flight config save (including cascading re-saves) to complete. */
	async flushConfigSave(): Promise<void> {
		await this.configSaveQueue.flushConfigSave();
	}

	// ─── Private: Context adapters ─────────────────────────────────────────

	/** Mutable context adapter for lifecycle functions (get/set backed by this). */
	private asLifecycleContext(): DaemonLifecycleContext {
		// eslint-disable-next-line @typescript-eslint/no-this-alias
		const self = this;
		return {
			get port() {
				return self.port;
			},
			set port(v: number) {
				self.port = v;
			},
			get host() {
				return self.host;
			},
			get httpServer() {
				return self.httpServer;
			},
			set httpServer(v) {
				self.httpServer = v;
			},
			get upgradeServer() {
				return self.upgradeServer;
			},
			set upgradeServer(v) {
				self.upgradeServer = v;
			},
			get onboardingServer() {
				return self.onboardingServer;
			},
			set onboardingServer(v) {
				self.onboardingServer = v;
			},
			get ipcServer() {
				return self.ipcServer;
			},
			set ipcServer(v) {
				self.ipcServer = v;
			},
			ipcClients: this.ipcClients,
			get clientCount() {
				return self.clientCount;
			},
			set clientCount(v: number) {
				self.clientCount = v;
			},
			socketPath: this.socketPath,
			get router() {
				return self.router;
			},
			...(this.tlsCerts != null && {
				tls: {
					key: this.tlsCerts.key,
					// Include CA root in cert chain so clients receive the full chain
					// during TLS handshake (helps iOS and other strict TLS clients).
					cert: this.tlsCerts.caCertPem
						? Buffer.concat([
								this.tlsCerts.cert,
								Buffer.from("\n"),
								this.tlsCerts.caCertPem,
							])
						: this.tlsCerts.cert,
				},
			}),
		};
	}

	// ─── Private: Config building (Ticket 8.7) ─────────────────────────────

	private buildConfig(): DaemonConfig {
		return buildDaemonConfigImpl({
			port: this.port,
			pinHash: this.pinHash,
			tlsEnabled: this.tlsEnabled,
			keepAwake: this.keepAwake,
			keepAwakeCommand: this.keepAwakeCommand,
			keepAwakeArgs: this.keepAwakeArgs,
			projects: this.getProjects(),
			registry: this.registry,
			instanceManager: this.instanceManager,
			dismissedPaths: this.dismissedPaths,
		});
	}

	// ─── Static methods ─────────────────────────────────────────────────────

	/** Check if a daemon is already running */
	static async isRunning(socketPath?: string): Promise<boolean> {
		const resolvedSocketPath =
			socketPath ?? join(DEFAULT_CONFIG_DIR, "relay.sock");
		const pidPath = resolvedSocketPath.replace(/relay\.sock$/, "daemon.pid");

		// Check PID file
		let pid: number | null = null;
		try {
			const content = readFileSync(pidPath, "utf-8").trim();
			pid = Number.parseInt(content, 10);
		} catch {
			// No PID file — try socket directly (PID file may have been
			// cleaned up while the daemon is still running)
		}

		if (pid !== null && !Number.isNaN(pid)) {
			// Check if PID is alive
			try {
				process.kill(pid, 0);
			} catch {
				// Process doesn't exist — stale
				cleanupStalePidFiles(pidPath, resolvedSocketPath);
				return false;
			}
		}

		// Verify via socket connection (works even without PID file)
		const { connect } = await import("node:net");
		return new Promise((resolve) => {
			const client = connect(resolvedSocketPath);
			const timeout = setTimeout(() => {
				client.destroy();
				resolve(false);
			}, 2000);

			client.on("connect", () => {
				clearTimeout(timeout);
				client.destroy();
				resolve(true);
			});

			client.on("error", () => {
				clearTimeout(timeout);
				if (pid !== null) {
					cleanupStalePidFiles(pidPath, resolvedSocketPath);
				}
				resolve(false);
			});
		});
	}

	/**
	 * Build spawn configuration without actually spawning.
	 * Exposed as a static method so tests can verify the config shape.
	 * Delegates to daemon-spawn.ts.
	 */
	static buildSpawnConfig(options?: DaemonOptions): SpawnConfig {
		return buildSpawnConfigImpl(options);
	}

	/** Spawn a new daemon as a detached background process. Delegates to daemon-spawn.ts. */
	static async spawn(
		options?: DaemonOptions,
	): Promise<{ pid: number; port: number }> {
		return spawnDaemon(options, Daemon.isRunning);
	}

	// ─── Private: HTTP Server ───────────────────────────────────────────────

	private startHttpServer(): Promise<void> {
		return startHttpServerImpl(this.asLifecycleContext());
	}

	private startOnboardingServer(): Promise<void> {
		return startOnboardingServerImpl(this.asLifecycleContext(), {
			caRootPath: this.tlsCerts?.caRoot ?? null,
			caCertDer: this.tlsCerts?.caCertDer ?? null,
			staticDir: this.staticDir,
		});
	}

	private closeOnboarding(): Promise<void> {
		return closeOnboardingServerImpl(this.asLifecycleContext());
	}

	private closeHttp(): Promise<void> {
		return closeHttpServerImpl(this.asLifecycleContext());
	}

	// ─── Private: IPC Server ────────────────────────────────────────────────

	private startIPCServer(): Promise<void> {
		return startIPCServerImpl(
			this.asLifecycleContext(),
			buildDaemonIPCCallbacks({
				registry: this.registry,
				persistedSessionCounts: this.persistedSessionCounts,
				instanceManager: this.instanceManager,
				serviceRegistry: this.serviceRegistry,
				auth: this.auth,
				log: this.log,
				addProject: (dir) => this.addProject(dir),
				removeProject: (slug) => this.removeProject(slug),
				getPinHash: () => this.pinHash,
				setPinHash: (hash) => {
					this.pinHash = hash;
				},
				getKeepAwake: () => this.keepAwake,
				setKeepAwake: (enabled) => {
					this.keepAwake = enabled;
				},
				getKeepAwakeManager: () => this.keepAwakeManager,
				setKeepAwakeManager: (mgr) => {
					this.keepAwakeManager = mgr;
				},
				setKeepAwakeCommandConfig: (command, args) => {
					this.keepAwakeCommand = command;
					this.keepAwakeArgs = args;
				},
				persistConfig: () => this.persistConfig(),
				setShutdownTimer: (timer) => {
					this.shutdownTimer = timer;
				},
				stop: () => this.stop(),
			}),
			() => this.getStatus(),
		);
	}

	private closeIPC(): Promise<void> {
		return closeIPCServerImpl(this.asLifecycleContext());
	}

	// ─── Private: Session Prefetch ──────────────────────────────────────────

	private prefetchSessionCounts(): void {
		prefetchSessionCountsImpl({
			registry: this.registry,
			persistedSessionCounts: this.persistedSessionCounts,
			instanceManager: this.instanceManager,
			resolveOpencodeUrl: (id) => this.resolveOpencodeUrl(id),
			tracker: this.tracker,
			isShuttingDown: () => this.shuttingDown,
			log: this.log,
		});
	}

	/**
	 * Get crash timestamps (for testing).
	 */
	getCrashTimestamps(): number[] {
		return this.crashCounter.getTimestamps();
	}

	/** Reset crash counter (for testing). */
	resetCrashCounter(): void {
		this.crashCounter.reset();
	}
}
