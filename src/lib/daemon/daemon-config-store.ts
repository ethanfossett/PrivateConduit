// ─── Daemon Config Store & Path Validation ───────────────────────────────────
// Handles DaemonConfig serialization/rehydration, serialized coalescing config
// save queue (scheduleConfigSave / flushConfigSave), project path validation,
// and recent-projects syncing.

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { formatErrorDetail } from "../errors.js";
import type { InstanceManager } from "../instance/instance-manager.js";
import type { Logger } from "../logger.js";
import {
	isHardBlockedPath,
	validateWorkspaceDirectory,
} from "../server/path-containment.js";
import type { StoredProject } from "../types.js";
import {
	type DaemonConfig,
	loadDaemonConfig,
	saveDaemonConfig,
	syncRecentProjects,
} from "./config-persistence.js";
import type { ProjectRegistry } from "./project-registry.js";

// ─── Coalescing Config Save Queue ────────────────────────────────────────────

export class ConfigSaveQueue {
	private pendingSave: Promise<void> | null = null;
	private needsResave = false;
	private latestArgs: {
		buildConfig: () => DaemonConfig;
		configDir: string;
	} | null = null;

	constructor(
		private readonly saveFn: (
			config: DaemonConfig,
			configDir: string,
		) => Promise<void> = saveDaemonConfig,
	) {}

	/**
	 * Persist config asynchronously with coalescing: rapid calls are batched
	 * into a single write. The latest config snapshot and configDir are always used.
	 */
	scheduleConfigSave(buildConfig: () => DaemonConfig, configDir: string): void {
		if (this.pendingSave) {
			this.needsResave = true;
			this.latestArgs = { buildConfig, configDir };
			return;
		}
		this.pendingSave = this.saveFn(buildConfig(), configDir)
			.catch(() => {
				// Best-effort — log but don't crash
			})
			.finally(() => {
				this.pendingSave = null;
				if (this.needsResave) {
					const next = this.latestArgs;
					this.needsResave = false;
					this.latestArgs = null;
					if (next) {
						this.scheduleConfigSave(next.buildConfig, next.configDir);
					}
				}
			});
	}

	/** Wait for any in-flight config save (including cascading re-saves) to complete. */
	async flushConfigSave(): Promise<void> {
		while (this.pendingSave) await this.pendingSave;
	}
}

// ─── Config Serialization ────────────────────────────────────────────────────

export interface BuildConfigInput {
	port: number;
	pinHash: string | null;
	tlsEnabled: boolean;
	keepAwake: boolean;
	keepAwakeCommand: string | undefined;
	keepAwakeArgs: string[] | undefined;
	projects: ReadonlyArray<Readonly<StoredProject>>;
	registry: ProjectRegistry;
	instanceManager: InstanceManager;
	dismissedPaths: ReadonlySet<string>;
}

/** Build a DaemonConfig snapshot from live daemon state. */
export function buildConfig(input: BuildConfigInput): DaemonConfig {
	return {
		pid: process.pid,
		port: input.port,
		pinHash: input.pinHash,
		tls: input.tlsEnabled,
		debug: false,
		keepAwake: input.keepAwake,
		...(input.keepAwakeCommand != null && {
			keepAwakeCommand: input.keepAwakeCommand,
		}),
		...(input.keepAwakeArgs != null && { keepAwakeArgs: input.keepAwakeArgs }),
		dangerouslySkipPermissions: false,
		projects: input.projects.map((p) => {
			const e = input.registry.get(p.slug);
			const relay = e?.status === "ready" ? e.relay : undefined;
			const sessionCount =
				relay?.sessionMgr.getLastKnownSessionCount() ||
				relay?.messageCache.sessionCount() ||
				0;
			return {
				path: p.directory,
				slug: p.slug,
				title: p.title,
				addedAt: p.lastUsed ?? Date.now(),
				...(p.instanceId != null && { instanceId: p.instanceId }),
				...(sessionCount > 0 && { sessionCount }),
			};
		}),
		instances: input.instanceManager.getInstances().map((inst) => {
			const extUrl = input.instanceManager.getExternalUrl(inst.id);
			return {
				id: inst.id,
				name: inst.name,
				port: inst.port,
				managed: inst.managed,
				...(inst.env != null && { env: inst.env }),
				...(extUrl != null && { url: extUrl }),
			};
		}),
		...(input.dismissedPaths.size > 0 && {
			dismissedPaths: Array.from(input.dismissedPaths),
		}),
	};
}

// ─── Config Rehydration ──────────────────────────────────────────────────────

export interface RehydrateConfigDeps {
	configDir: string;
	chatPorts: ReadonlySet<number>;
	instanceManager: InstanceManager;
	registry: ProjectRegistry;
	persistedSessionCounts: Map<string, number>;
	dismissedPaths: Set<string>;
	setKeepAwakeCommand: (cmd: string) => void;
	setKeepAwakeArgs: (args: string[]) => void;
	log: Logger;
}

/**
 * Rehydrate instances, projects, dismissed paths, and keep-awake overrides
 * from persisted daemon.json on startup.
 */
export function rehydrateDaemonConfig(
	deps: RehydrateConfigDeps,
): DaemonConfig | null {
	const savedConfig = loadDaemonConfig(deps.configDir);

	if (savedConfig?.instances) {
		for (const inst of savedConfig.instances) {
			if (
				deps.chatPorts.has(inst.port) &&
				inst.id === `discovered-${inst.port}` &&
				!inst.managed
			)
				continue;
			const existing = deps.instanceManager.getInstance(inst.id);
			if (existing) {
				// Apply saved name to constructor-created instances (e.g. "default")
				if (inst.name && inst.name !== existing.name) {
					try {
						deps.instanceManager.updateInstance(inst.id, {
							name: inst.name,
						});
					} catch {
						// Non-fatal — keep constructor name
					}
				}
				continue;
			}
			try {
				deps.instanceManager.addInstance(inst.id, {
					name: inst.name,
					port: inst.port,
					managed: inst.managed,
					...(inst.env != null && { env: inst.env }),
					...(inst.url != null && { url: inst.url }),
				});
			} catch (err) {
				// Log unexpected errors (e.g. maxInstances exceeded) but don't crash startup
				deps.log.warn(
					`Failed to rehydrate instance "${inst.id}":`,
					formatErrorDetail(err),
				);
			}
		}
	}

	if (savedConfig?.projects) {
		for (const proj of savedConfig.projects) {
			if (!proj.path || !proj.slug) continue;
			// Preserve session counts from previous run for instant display
			if (proj.sessionCount != null && proj.sessionCount > 0) {
				deps.persistedSessionCounts.set(proj.slug, proj.sessionCount);
			}
			// Skip if already registered
			if (deps.registry.has(proj.slug)) continue;
			const project: StoredProject = {
				slug: proj.slug,
				directory: proj.path,
				title: proj.title ?? proj.slug,
				lastUsed: proj.addedAt ?? Date.now(),
				...(proj.instanceId != null && { instanceId: proj.instanceId }),
			};
			deps.registry.addWithoutRelay(project, { silent: true });
		}
		if (deps.registry.size > 0) {
			deps.log.info(
				`Rehydrated ${deps.registry.size} project(s) from saved config`,
			);
		}
	}

	// Rehydrate dismissed paths (directories the user explicitly removed)
	if (savedConfig?.dismissedPaths) {
		for (const p of savedConfig.dismissedPaths) {
			if (typeof p === "string") deps.dismissedPaths.add(p);
		}
	}

	// Rehydrate keep-awake command overrides
	if (savedConfig?.keepAwakeCommand) {
		deps.setKeepAwakeCommand(savedConfig.keepAwakeCommand);
	}
	if (savedConfig?.keepAwakeArgs) {
		deps.setKeepAwakeArgs(savedConfig.keepAwakeArgs);
	}

	return savedConfig;
}

// ─── Project Path Validation & Recent Projects ───────────────────────────────

/**
 * Expand `~`, canonicalize symlinks when on disk, and enforce hard-blocked
 * paths + `CONDUIT_ALLOWED_ROOTS` (exempting daemon-managed worktrees under
 * `<configDir>/worktrees`).
 */
export function resolveAndValidateProjectPath(
	rawDirectory: string,
	configDir: string,
	registeredDirs: string[],
): string {
	if (!rawDirectory || rawDirectory.includes("\0")) {
		throw new Error("Invalid project directory");
	}
	let directory = rawDirectory;
	// Expand ~ to home directory
	if (directory.startsWith("~/") || directory === "~") {
		directory = directory.replace(/^~/, homedir());
	}
	// Normalize and canonicalize symlinks when the target exists on disk
	directory = resolve(directory);
	try {
		directory = realpathSync(directory);
	} catch {
		// Directory may not exist yet in synthetic tests — keep resolved path
	}

	// Allow daemon-managed worktrees under <configDir>/worktrees, otherwise
	// enforce hard-blocked system/credential roots and explicit CONDUIT_ALLOWED_ROOTS.
	const worktreesRoot = (() => {
		const base = resolve(join(configDir, "worktrees"));
		try {
			return realpathSync(base);
		} catch {
			return base;
		}
	})();
	const isManagedWorktree =
		directory === worktreesRoot || directory.startsWith(worktreesRoot + sep);

	if (!isManagedWorktree) {
		if (isHardBlockedPath(directory)) {
			throw new Error(`Project directory is blocked: ${directory}`);
		}
		const check = validateWorkspaceDirectory(directory, {
			registeredDirs,
			mustExist: false,
		});
		if (!check.ok) {
			throw new Error(check.reason);
		}
	}

	return directory;
}

/** Sync the current project list into recent-projects storage. */
export function syncDaemonRecentProjects(
	projects: ReadonlyArray<Readonly<StoredProject>>,
	configDir: string,
): void {
	syncRecentProjects(
		projects.map((p) => ({
			path: p.directory,
			slug: p.slug,
			title: p.title,
		})),
		configDir,
	);
}
