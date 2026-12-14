import { readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";
import { isLoopbackUrl } from "./instance-manager.js";

export type SandboxPostureSource = "process" | "env" | "unknown";

export interface InstanceSandboxPosture {
	sandboxed: boolean;
	sandboxMode: "bwrap" | "host";
	networkIsolated: boolean;
	source: SandboxPostureSource;
	pid?: number;
	port?: number;
}

export interface SandboxPosture {
	sandboxed: boolean;
	sandboxMode: "bwrap" | "host";
	networkIsolated: boolean;
	source?: SandboxPostureSource;
	instances?: Record<string, InstanceSandboxPosture>;
}

export interface InstanceSandboxDescriptor {
	id: string;
	port: number;
	managed: boolean;
	status?: string;
	pid?: number;
	url?: string;
}

export interface SandboxInspectionOptions {
	/** Root path for Linux procfs (defaults to "/proc"; override in tests). */
	procRoot?: string;
	/** Disable short-lived port->PID lookup cache (always bypassed when procRoot !== "/proc"). */
	noCache?: boolean;
	/** Optional UID filter override for procfs FD scanning. */
	uid?: number;
}

const PORT_PID_CACHE_TTL_MS = 1_000;
const portPidCache = new Map<
	number,
	{ pid: number | null; expiresAt: number }
>();

/**
 * Legacy helper inspecting an explicit environment map (e.g. a process environ).
 * Callers inspecting live OpenCode instances should prefer
 * `detectInstanceSandboxPosture` / `detectAllInstancesSandboxPosture`.
 */
export function detectSandboxPosture(
	env: NodeJS.ProcessEnv = process.env,
): SandboxPosture {
	const isBwrap =
		env["CONDUIT_SANDBOX"] === "bwrap" ||
		env["CONDUIT_CODE_SANDBOX"] === "bwrap";

	if (isBwrap) {
		return {
			sandboxed: true,
			sandboxMode: "bwrap",
			networkIsolated: env["CONDUIT_SANDBOX_NO_NET"] === "1",
		};
	}

	return {
		sandboxed: false,
		sandboxMode: "host",
		networkIsolated: false,
	};
}

function parseProcEnviron(raw: Buffer): Record<string, string> {
	const env: Record<string, string> = {};
	const text = raw.toString("utf8");
	for (const entry of text.split("\0")) {
		if (!entry) continue;
		const eq = entry.indexOf("=");
		if (eq <= 0) continue;
		env[entry.slice(0, eq)] = entry.slice(eq + 1);
	}
	return env;
}

function readProcStatus(
	procRoot: string,
	pid: number,
): { ppid?: number; nsPidDepth: number; name?: string } | null {
	try {
		const raw = readFileSync(join(procRoot, String(pid), "status"), "utf8");
		let ppid: number | undefined;
		let nsPidDepth = 1;
		let name: string | undefined;
		for (const line of raw.split("\n")) {
			if (line.startsWith("PPid:")) {
				const parsed = Number.parseInt(line.slice(5).trim(), 10);
				if (Number.isFinite(parsed) && parsed > 0) ppid = parsed;
			} else if (line.startsWith("NSpid:")) {
				const parts = line.slice(6).trim().split(/\s+/).filter(Boolean);
				if (parts.length > 0) nsPidDepth = parts.length;
			} else if (line.startsWith("Name:")) {
				name = line.slice(5).trim();
			}
		}
		return {
			...(ppid !== undefined && { ppid }),
			nsPidDepth,
			...(name !== undefined && { name }),
		};
	} catch {
		return null;
	}
}

function readProcCmdline(procRoot: string, pid: number): string[] {
	try {
		const raw = readFileSync(join(procRoot, String(pid), "cmdline"), "utf8");
		return raw.split("\0").filter((s) => s.length > 0);
	} catch {
		return [];
	}
}

function readProcComm(procRoot: string, pid: number): string {
	try {
		return readFileSync(join(procRoot, String(pid), "comm"), "utf8").trim();
	} catch {
		return "";
	}
}

function hasDifferentNetNamespace(procRoot: string, pid: number): boolean {
	try {
		const selfNet = readlinkSync(join(procRoot, "self", "ns", "net"));
		const targetNet = readlinkSync(join(procRoot, String(pid), "ns", "net"));
		return selfNet.length > 0 && targetNet.length > 0 && selfNet !== targetNet;
	} catch {
		return false;
	}
}

function hasBwrapAncestor(
	procRoot: string,
	startPpid: number | undefined,
	maxHops = 4,
): { found: boolean; noNet: boolean } {
	let current = startPpid;
	for (let hop = 0; hop < maxHops && current && current > 1; hop++) {
		const comm = readProcComm(procRoot, current);
		const cmdline = readProcCmdline(procRoot, current);
		if (
			comm === "bwrap" ||
			cmdline[0]?.endsWith("/bwrap") ||
			cmdline[0] === "bwrap"
		) {
			return {
				found: true,
				noNet: cmdline.includes("--unshare-net"),
			};
		}
		const status = readProcStatus(procRoot, current);
		if (!status || status.ppid === current) break;
		current = status.ppid;
	}
	return { found: false, noNet: false };
}

/**
 * Inspect a single PID's `/proc/<pid>` metadata to determine whether the target
 * OpenCode runtime is running inside Bubblewrap (`bwrap`) and whether its
 * network namespace is isolated.
 */
export function inspectPidSandboxPosture(
	pid: number,
	options: SandboxInspectionOptions = {},
): InstanceSandboxPosture {
	const procRoot = options.procRoot ?? "/proc";
	if (!Number.isInteger(pid) || pid <= 0) {
		return {
			sandboxed: false,
			sandboxMode: "host",
			networkIsolated: false,
			source: "unknown",
		};
	}

	let inspectedAny = false;
	let env: Record<string, string> | null = null;
	try {
		env = parseProcEnviron(
			readFileSync(join(procRoot, String(pid), "environ")),
		);
		inspectedAny = true;
	} catch {
		// Unreadable environ (different user, exited, or non-Linux)
	}

	const status = readProcStatus(procRoot, pid);
	if (status) inspectedAny = true;

	const cmdline = readProcCmdline(procRoot, pid);
	if (cmdline.length > 0) inspectedAny = true;

	const comm = readProcComm(procRoot, pid) || status?.name || "";
	if (comm) inspectedAny = true;

	if (!inspectedAny) {
		return {
			sandboxed: false,
			sandboxMode: "host",
			networkIsolated: false,
			source: "unknown",
			pid,
		};
	}

	// 1. Check `deploy/code/run-opencode.sh` --unshare-net host-side socat bridge:
	//    When CONDUIT_SANDBOX_NO_NET=1, the listener on 127.0.0.1:<port> is a host
	//    socat forwarding into /tmp/conduit-code-*/code.sock inside the bwrap netns.
	if (
		comm === "socat" &&
		cmdline.some((arg) => /UNIX-CONNECT:.*conduit-code-.*code\.sock/.test(arg))
	) {
		return {
			sandboxed: true,
			sandboxMode: "bwrap",
			networkIsolated: true,
			source: "process",
			pid,
		};
	}

	// 2. Check process environ markers exported by run-opencode.sh
	const envPosture = env ? detectSandboxPosture(env) : null;
	const ancestor = hasBwrapAncestor(procRoot, status?.ppid);
	const inNestedPidNs = (status?.nsPidDepth ?? 1) > 1;
	const differentNetNs = hasDifferentNetNamespace(procRoot, pid);

	if (envPosture?.sandboxed) {
		return {
			sandboxed: true,
			sandboxMode: "bwrap",
			networkIsolated:
				envPosture.networkIsolated || ancestor.noNet || differentNetNs,
			source: "process",
			pid,
		};
	}

	// 3. Check bwrap parent process / PID namespace indicators
	if (ancestor.found || (inNestedPidNs && differentNetNs)) {
		return {
			sandboxed: true,
			sandboxMode: "bwrap",
			networkIsolated: ancestor.noNet || differentNetNs,
			source: "process",
			pid,
		};
	}

	// 4. Process was readable and shows no sandbox indicators -> host runtime
	return {
		sandboxed: false,
		sandboxMode: "host",
		networkIsolated: false,
		source: "process",
		pid,
	};
}

function findListeningSocketInodes(
	procRoot: string,
	port: number,
): Set<string> {
	const inodes = new Set<string>();
	const targetHexPort = port.toString(16).toUpperCase().padStart(4, "0");

	for (const table of ["tcp", "tcp6"]) {
		let content: string;
		try {
			content = readFileSync(join(procRoot, "net", table), "utf8");
		} catch {
			continue;
		}
		const lines = content.split("\n");
		for (let i = 1; i < lines.length; i++) {
			const cols = lines[i]?.trim().split(/\s+/);
			if (!cols || cols.length < 10) continue;
			const localAddr = cols[1];
			const state = cols[3];
			const inode = cols[9];
			// 0A == TCP_LISTEN
			if (state !== "0A" || !localAddr || !inode || inode === "0") continue;
			const colonIdx = localAddr.lastIndexOf(":");
			if (colonIdx === -1) continue;
			const portHex = localAddr.slice(colonIdx + 1).toUpperCase();
			if (portHex === targetHexPort) {
				inodes.add(inode);
			}
		}
	}

	return inodes;
}

/**
 * Resolve the PID listening on a local TCP port via Linux `/proc/net/tcp{,6}`
 * and `/proc/<pid>/fd/*` socket inodes. Returns `null` if unavailable.
 */
export function findListeningPidForPort(
	port: number,
	options: SandboxInspectionOptions = {},
): number | null {
	if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
	const procRoot = options.procRoot ?? "/proc";
	const useCache = procRoot === "/proc" && !options.noCache;

	if (useCache) {
		const cached = portPidCache.get(port);
		if (cached && cached.expiresAt > Date.now()) {
			return cached.pid;
		}
	}

	let foundPid: number | null = null;
	const inodes = findListeningSocketInodes(procRoot, port);
	if (inodes.size > 0) {
		const targetUid =
			options.uid ??
			(typeof process.getuid === "function" ? process.getuid() : undefined);
		let procEntries: string[] = [];
		try {
			procEntries = readdirSync(procRoot);
		} catch {
			procEntries = [];
		}

		for (const entry of procEntries) {
			if (!/^\d+$/.test(entry)) continue;
			const pid = Number.parseInt(entry, 10);
			const pidDir = join(procRoot, entry);
			if (targetUid !== undefined && procRoot === "/proc") {
				try {
					if (statSync(pidDir).uid !== targetUid) continue;
				} catch {
					continue;
				}
			}

			let fds: string[];
			try {
				fds = readdirSync(join(pidDir, "fd"));
			} catch {
				continue;
			}
			for (const fd of fds) {
				try {
					const target = readlinkSync(join(pidDir, "fd", fd));
					if (target.startsWith("socket:[") && target.endsWith("]")) {
						const inode = target.slice(8, -1);
						if (inodes.has(inode)) {
							foundPid = pid;
							break;
						}
					}
				} catch {
					// FD closed or unreadable
				}
			}
			if (foundPid !== null) break;
		}
	}

	if (useCache) {
		portPidCache.set(port, {
			pid: foundPid,
			expiresAt: Date.now() + PORT_PID_CACHE_TTL_MS,
		});
	}

	return foundPid;
}

/**
 * Detect the real runtime sandbox posture for a single OpenCode instance by
 * inspecting its managed child PID or the local process listening on its port.
 * Does NOT blindly read the relay daemon's own `process.env`.
 */
export function detectInstanceSandboxPosture(
	instance: InstanceSandboxDescriptor,
	options: SandboxInspectionOptions = {},
): InstanceSandboxPosture {
	// Remote unmanaged instances cannot be inspected via local procfs
	if (instance.url && !isLoopbackUrl(instance.url)) {
		return {
			sandboxed: false,
			sandboxMode: "host",
			networkIsolated: false,
			source: "unknown",
			port: instance.port,
		};
	}

	let pid = instance.pid;
	if (!pid && instance.port > 0) {
		pid = findListeningPidForPort(instance.port, options) ?? undefined;
	}

	if (!pid) {
		return {
			sandboxed: false,
			sandboxMode: "host",
			networkIsolated: false,
			source: "unknown",
			port: instance.port,
		};
	}

	const inspected = inspectPidSandboxPosture(pid, options);
	return {
		...inspected,
		port: instance.port,
	};
}

/**
 * Inspect all configured OpenCode instances and synthesize an aggregate
 * `SandboxPosture` (fail-closed: overall `sandboxed` is true only when every
 * active/inspected OpenCode instance is verified to run inside `bwrap`).
 */
export function detectAllInstancesSandboxPosture(
	instances: ReadonlyArray<InstanceSandboxDescriptor>,
	options: SandboxInspectionOptions = {},
): SandboxPosture {
	if (instances.length === 0) {
		return {
			sandboxed: false,
			sandboxMode: "host",
			networkIsolated: false,
			source: "unknown",
			instances: {},
		};
	}

	const perInstance: Record<string, InstanceSandboxPosture> = {};
	for (const inst of instances) {
		perInstance[inst.id] = detectInstanceSandboxPosture(inst, options);
	}

	// Prefer active/healthy instances for the top-level summary when present;
	// otherwise evaluate all configured instances.
	const activeInstances = instances.filter(
		(inst) =>
			inst.status === "healthy" ||
			inst.status === "starting" ||
			inst.pid !== undefined,
	);
	const relevantIds =
		activeInstances.length > 0
			? activeInstances.map((i) => i.id)
			: instances.map((i) => i.id);

	const relevant = relevantIds
		.map((id) => perInstance[id])
		.filter((p): p is InstanceSandboxPosture => p !== undefined);

	const allSandboxed =
		relevant.length > 0 && relevant.every((p) => p.sandboxed);
	const allNetworkIsolated =
		allSandboxed && relevant.every((p) => p.networkIsolated);
	const source: SandboxPostureSource = relevant.some(
		(p) => p.source === "process",
	)
		? "process"
		: "unknown";

	return {
		sandboxed: allSandboxed,
		sandboxMode: allSandboxed ? "bwrap" : "host",
		networkIsolated: allNetworkIsolated,
		source,
		instances: perInstance,
	};
}
