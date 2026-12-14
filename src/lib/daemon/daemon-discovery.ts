// ─── Daemon Auto-Discovery & Session Prefetch ────────────────────────────────
// OpenCode smart-default probing/spawning, PortScanner auto-discovery wiring,
// project discovery from OpenCode's /project API, and eager session-count prefetch.

import { resolve } from "node:path";
import { DEFAULT_OPENCODE_PORT, DEFAULT_OPENCODE_URL } from "../constants.js";
import { formatErrorDetail } from "../errors.js";
import {
	type InstanceManager,
	isLoopbackUrl,
} from "../instance/instance-manager.js";
import { createLogger, type Logger } from "../logger.js";
import type { StoredProject } from "../types.js";
import type { AsyncTracker } from "./async-tracker.js";
import {
	findFreePort,
	isOpencodeInstalled,
	probeOpenCode,
	probeOpenCodePort,
} from "./daemon-utils.js";
import { PortScanner, type ScanResult } from "./port-scanner.js";
import type { ProjectRegistry } from "./project-registry.js";
import type { ServiceRegistry } from "./service-registry.js";

// ─── Smart-Default OpenCode Probing / Spawning ───────────────────────────────

export interface SmartDefaultDeps {
	smartDefault: boolean;
	instanceManager: InstanceManager;
	log: Logger;
	probeFn?: (url: string) => Promise<boolean>;
	isInstalledFn?: () => Promise<boolean>;
	findFreePortFn?: (preferred: number) => Promise<number>;
}

/**
 * Probe-and-convert an unmanaged "default" instance (or detect/spawn one when
 * none exists), then auto-start a managed default instance if stopped.
 */
export async function resolveSmartDefaultInstance(
	deps: SmartDefaultDeps,
	elapsed?: () => string,
): Promise<void> {
	const probe = deps.probeFn ?? probeOpenCode;
	const isInstalled = deps.isInstalledFn ?? isOpencodeInstalled;
	const findPort = deps.findFreePortFn ?? findFreePort;
	const mark = elapsed ?? (() => "0ms");

	// ── Probe-and-convert: if the "default" instance was created as
	// unmanaged (via opencodeUrl from CLI), check whether it's actually
	// reachable. If not, convert to managed so we auto-spawn OpenCode.
	const existingDefault = deps.instanceManager.getInstance("default");
	if (deps.smartDefault && existingDefault && !existingDefault.managed) {
		const url = `http://localhost:${existingDefault.port}`;
		const reachable = await probe(url);

		if (!reachable) {
			if (!(await isInstalled())) {
				throw new Error(
					`OpenCode is not running at ${url} and the "opencode" binary ` +
						"was not found on PATH.\n" +
						"Install OpenCode first: https://opencode.ai\n" +
						"Or start it manually: opencode serve --port " +
						`${existingDefault.port}`,
				);
			}
			// Convert to managed — remove and re-add
			const { name, port: originalPort } = existingDefault;
			deps.instanceManager.removeInstance("default");
			const port = await findPort(originalPort);
			deps.instanceManager.addInstance("default", {
				name,
				port,
				managed: true,
			});
			deps.log.info(
				`OpenCode not reachable at ${url} — will spawn managed instance on port ${port}`,
			);
		}
	}

	deps.log.debug(`[startup:${mark()}] Probe-and-convert done`);

	// Smart default: if no "default" instance exists (neither from constructor
	// opencodeUrl nor from rehydrated config), probe localhost:4096 to decide
	// whether to connect as unmanaged or spawn as managed.
	if (deps.smartDefault && !deps.instanceManager.getInstance("default")) {
		const probeUrl = DEFAULT_OPENCODE_URL;
		const reachable = await probe(probeUrl);

		if (reachable) {
			// OpenCode is already running — connect as unmanaged
			deps.instanceManager.addInstance("default", {
				name: "Default",
				port: DEFAULT_OPENCODE_PORT,
				managed: false,
				url: probeUrl,
			});
			deps.log.info(
				"Detected running OpenCode at localhost:4096 — connecting as unmanaged",
			);
		} else {
			// OpenCode not running — spawn as managed
			if (!(await isInstalled())) {
				throw new Error(
					`OpenCode is not running at ${probeUrl} and the "opencode" ` +
						"binary was not found on PATH.\n" +
						"Install OpenCode first: https://opencode.ai\n" +
						`Or start it manually: opencode serve --port ${DEFAULT_OPENCODE_PORT}`,
				);
			}
			const port = await findPort(DEFAULT_OPENCODE_PORT);
			deps.instanceManager.addInstance("default", {
				name: "Default",
				port,
				managed: true,
			});
			deps.log.info(
				`No OpenCode detected — will spawn managed instance on port ${port}`,
			);
		}
	}

	deps.log.debug(`[startup:${mark()}] Smart default detection done`);

	// Auto-start managed default instance (if it was just created by smart
	// detection or rehydrated from config). Non-fatal if it fails.
	const defaultInst = deps.instanceManager.getInstance("default");
	if (defaultInst?.managed && defaultInst.status === "stopped") {
		try {
			await deps.instanceManager.startInstance("default");
		} catch (err) {
			deps.log.warn(
				"Failed to auto-start default instance:",
				formatErrorDetail(err),
			);
		}
	}

	deps.log.debug(`[startup:${mark()}] Instance auto-start done`);
}

// ─── Port Scanner Auto-Discovery ─────────────────────────────────────────────

export interface PortScannerSetupDeps {
	serviceRegistry: ServiceRegistry;
	instanceManager: InstanceManager;
	registry: ProjectRegistry;
	tracker: AsyncTracker;
	chatPorts: ReadonlySet<number>;
	log: Logger;
	probePortFn?: (port: number) => Promise<boolean>;
}

/**
 * Create, wire, and start the PortScanner for auto-discovering OpenCode
 * instances on ports 4096–4110 every 30s.
 */
export function startDaemonPortScanner(
	deps: PortScannerSetupDeps,
): PortScanner {
	const scanner = new PortScanner(
		deps.serviceRegistry,
		{
			portRange: [4096, 4110],
			intervalMs: 30_000,
			probeTimeoutMs: 2000,
			removalThreshold: 3,
		},
		deps.probePortFn ?? ((port) => probeOpenCodePort(port)),
	);

	// Exclude ports already occupied by managed instances
	const managedPorts = new Set(
		deps.instanceManager
			.getInstances()
			.filter((i) => i.managed)
			.map((i) => i.port),
	);
	for (const port of deps.chatPorts) managedPorts.add(port);
	scanner.excludePorts(managedPorts);

	scanner.on("scan", (result: ScanResult) => {
		for (const port of result.discovered) {
			// Skip if an instance already occupies this port
			const existing = deps.instanceManager
				.getInstances()
				.find((i) => i.port === port);
			if (existing) continue;

			const id = `discovered-${port}`;
			try {
				deps.instanceManager.addInstance(id, {
					name: `OpenCode :${port}`,
					port,
					managed: false,
				});
				deps.log.info(`Auto-discovered OpenCode instance on port ${port}`);
			} catch (err) {
				// Max instances or other error — non-fatal
				deps.log.warn(
					`Failed to register discovered instance on port ${port}:`,
					formatErrorDetail(err),
				);
			}
		}

		for (const port of result.lost) {
			const instance = deps.instanceManager
				.getInstances()
				.find((i) => i.port === port && !i.managed);
			if (instance) {
				try {
					deps.instanceManager.removeInstance(instance.id);
					deps.log.info(
						`Removed lost instance "${instance.id}" (port ${port})`,
					);
				} catch {
					// Already removed — ignore
				}
			}
		}

		// Broadcast updated instance list to all clients (sanitized — no env values)
		if (result.discovered.length > 0 || result.lost.length > 0) {
			const instances = deps.instanceManager.getSanitizedInstances();
			deps.registry.broadcastToAll({
				type: "instance_list",
				instances,
			});
		}
	});

	scanner.start();
	// Run initial scan immediately
	deps.tracker.track(scanner.scan());
	return scanner;
}

// ─── Project Discovery ───────────────────────────────────────────────────────

export interface DiscoverProjectsDeps {
	resolveOpencodeUrl: () => string | null;
	dismissedPaths: ReadonlySet<string>;
	registry: ProjectRegistry;
	addProject: (dir: string) => Promise<StoredProject>;
	listProjectsFn?: (
		baseUrl: string,
	) => Promise<Array<{ worktree?: string; path?: string }>>;
}

/**
 * Discover and register projects from OpenCode's /project API.
 * Non-fatal: logs errors but doesn't throw.
 */
export async function discoverProjects(
	deps: DiscoverProjectsDeps,
): Promise<void> {
	const discoveryUrl = deps.resolveOpencodeUrl();
	if (!discoveryUrl) return;

	const discoveryLog = createLogger("relay").child("discovery");

	try {
		const projects = deps.listProjectsFn
			? await deps.listProjectsFn(discoveryUrl)
			: await (async () => {
					const { OpenCodeClient } = await import(
						"../instance/opencode-client.js"
					);
					const client = new OpenCodeClient({ baseUrl: discoveryUrl });
					return client.listProjects();
				})();

		let added = 0;
		for (const p of projects) {
			const dir = p.worktree ?? p.path;
			if (dir && dir !== "/") {
				// Skip directories the user explicitly removed
				const normalizedDir = resolve(dir);
				if (deps.dismissedPaths.has(normalizedDir)) continue;
				try {
					const sizeBefore = deps.registry.size;
					await deps.addProject(dir);
					if (deps.registry.size > sizeBefore) added++;
				} catch {
					// Non-fatal: individual project registration failure
				}
			}
		}

		// Reset error-state projects so next WS connection can retry.
		// Relays are started lazily, not eagerly.
		for (const slug of deps.registry.slugs()) {
			if (deps.registry.resetError(slug)) {
				discoveryLog.info({ slug }, "Reset error-state project for lazy retry");
			}
		}

		discoveryLog.info(
			`Discovered ${projects.length} project(s) from OpenCode, registered ${added}`,
		);
	} catch (err) {
		discoveryLog.warn(
			"Failed to discover projects from OpenCode:",
			formatErrorDetail(err),
		);
	}
}

// ─── Session Count Prefetch ──────────────────────────────────────────────────

export interface PrefetchSessionCountsDeps {
	registry: ProjectRegistry;
	persistedSessionCounts: Map<string, number>;
	instanceManager: InstanceManager;
	resolveOpencodeUrl: (instanceId?: string) => string | null;
	tracker: AsyncTracker;
	isShuttingDown: () => boolean;
	log: Logger;
	fetchFn?: typeof fetch;
}

/**
 * Eagerly fetch session counts per-project from OpenCode.
 * Fire-and-forget — stores results for immediate use before relays finish
 * their slow initialize() (which fetches messages per session).
 */
export function prefetchSessionCounts(deps: PrefetchSessionCountsDeps): void {
	const doFetch = deps.fetchFn ?? fetch;

	for (const slug of deps.registry.slugs()) {
		const entry = deps.registry.get(slug);
		if (!entry) continue;
		if (deps.persistedSessionCounts.has(slug)) continue;
		const url = deps.resolveOpencodeUrl(entry.project.instanceId);
		if (!url) continue;

		const baseUrl = url.replace(/\/+$/, "");
		const instanceId = entry.project.instanceId ?? "default";
		const instance = deps.instanceManager.getInstance(instanceId);
		const password =
			instance?.env?.["OPENCODE_SERVER_PASSWORD"] ??
			(isLoopbackUrl(baseUrl)
				? process.env["OPENCODE_SERVER_PASSWORD"]
				: undefined) ??
			"";
		const username =
			instance?.env?.["OPENCODE_SERVER_USERNAME"] ??
			process.env["OPENCODE_SERVER_USERNAME"] ??
			"opencode";
		const headers: Record<string, string> = {
			"x-opencode-directory": entry.project.directory,
		};
		if (password) {
			headers["Authorization"] =
				`Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
		}

		const signal = AbortSignal.any([
			deps.tracker.signal,
			AbortSignal.timeout(10_000),
		]);

		deps.tracker.track(
			doFetch(`${baseUrl}/api/session?limit=10000`, { headers, signal })
				.then((res) => {
					if (!res.ok) return undefined;
					return res.json();
				})
				.then((data: unknown) => {
					// v2 list envelope: { data: [...], cursor }
					const list = Array.isArray(data)
						? data
						: data &&
								typeof data === "object" &&
								Array.isArray((data as { data?: unknown }).data)
							? (data as { data: unknown[] }).data
							: undefined;
					if (Array.isArray(list)) {
						deps.persistedSessionCounts.set(slug, list.length);
					}
				})
				.catch((err) => {
					// Best-effort — relays will provide counts when ready
					if (!deps.isShuttingDown() && !deps.tracker.signal.aborted) {
						deps.log.debug(
							{ slug, error: formatErrorDetail(err) },
							"Prefetch session count failed (non-fatal)",
						);
					}
				}),
		);
	}
}
