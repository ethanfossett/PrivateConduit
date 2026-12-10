// ─── PID & Socket File Management ───────────────────────────────────────────
// Manages PID and Unix socket files for daemon lifecycle tracking.
// Extracted from daemon.ts for isolated testability.

import {
	chmodSync,
	existsSync,
	mkdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";

export function writePidFile(configDir: string, pidPath: string): void {
	if (!existsSync(configDir)) {
		mkdirSync(configDir, { recursive: true, mode: 0o700 });
	}
	writeFileSync(pidPath, String(process.pid), {
		encoding: "utf-8",
		mode: 0o600,
	});
	try {
		chmodSync(pidPath, 0o600);
	} catch {
		// Ignore chmod errors on unsupported filesystems
	}
}

export function removePidFile(pidPath: string): void {
	try {
		unlinkSync(pidPath);
	} catch {
		// ignore — file might not exist
	}
}

export function removeSocketFile(socketPath: string): void {
	try {
		unlinkSync(socketPath);
	} catch {
		// ignore — file might not exist
	}
}

/** Remove stale PID and socket files if no process is running. */
export function cleanupStalePidFiles(
	pidPath: string,
	socketPath: string,
): void {
	try {
		unlinkSync(pidPath);
	} catch {
		// ignore
	}
	try {
		unlinkSync(socketPath);
	} catch {
		// ignore
	}
}
