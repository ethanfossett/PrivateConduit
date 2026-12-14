// ─── Instance Store ─────────────────────────────────────────────────────────
// Manages the list of OpenCode instances and their statuses.
//
// Two layers of state:
// - `instanceState.instances` — live data, cleared on WS disconnect
// - `cachedInstances` — last-known data, survives WS disconnect
//
// Components that need data while disconnected (SettingsPanel, ConnectOverlay)
// should use `getCachedInstances()` or `getCachedInstanceById()`.

import type {
	InstanceStatus,
	OpenCodeInstance,
	RelayMessage,
} from "../types.js";

// ─── State ──────────────────────────────────────────────────────────────────

export const instanceState = $state({
	instances: [] as OpenCodeInstance[],
});

/**
 * Cached copy of the last-known instance list. Survives WS disconnect
 * so the SettingsPanel and ConnectOverlay can still show instance data.
 * Updated whenever a fresh instance_list arrives.
 *
 * Must be $state() so that $derived(getCachedInstances()) in SettingsPanel
 * and ConnectOverlay re-renders when the cache is updated.
 */
let cachedInstances: OpenCodeInstance[] = $state([]);

// ─── Message handlers ───────────────────────────────────────────────────────

export function handleInstanceList(
	msg: Extract<RelayMessage, { type: "instance_list" }>,
): void {
	if (Array.isArray(msg.instances)) {
		instanceState.instances = msg.instances;
		// Keep a cached copy that survives disconnect
		cachedInstances = [...msg.instances];
	}
}

export function handleInstanceStatus(
	msg: Extract<RelayMessage, { type: "instance_status" }>,
): void {
	const idx = instanceState.instances.findIndex((i) => i.id === msg.instanceId);
	if (idx !== -1) {
		instanceState.instances[idx] = {
			// biome-ignore lint/style/noNonNullAssertion: safe — guarded by prior null check
			...instanceState.instances[idx]!,
			status: msg.status,
		};
	}
	// Also update the cache
	const cacheIdx = cachedInstances.findIndex((i) => i.id === msg.instanceId);
	if (cacheIdx !== -1) {
		cachedInstances[cacheIdx] = {
			// biome-ignore lint/style/noNonNullAssertion: safe — guarded by prior null check
			...cachedInstances[cacheIdx]!,
			status: msg.status,
		};
	}
}

// ─── Getters ────────────────────────────────────────────────────────────────

export function getInstanceById(id: string): OpenCodeInstance | undefined {
	return instanceState.instances.find((i) => i.id === id);
}

/** Returns only healthy instances. Used by InstanceSelector UI (deferred). */
export function getHealthyInstances(): OpenCodeInstance[] {
	return instanceState.instances.filter((i) => i.status === "healthy");
}

/**
 * Returns the cached instance list (survives WS disconnect).
 * Use this in UI that must show instance data while disconnected
 * (e.g. SettingsPanel opened from ConnectOverlay).
 */
export function getCachedInstances(): OpenCodeInstance[] {
	return cachedInstances;
}

/**
 * Look up an instance by ID from the cache (survives WS disconnect).
 */
export function getCachedInstanceById(
	id: string,
): OpenCodeInstance | undefined {
	return cachedInstances.find((i) => i.id === id);
}

/** Returns a Tailwind bg color class for the given instance status. */
export function instanceStatusColor(
	status: InstanceStatus | undefined,
): string {
	switch (status) {
		case "healthy":
			return "bg-green-500";
		case "starting":
			return "bg-yellow-500";
		case "unhealthy":
			return "bg-red-500";
		case "stopped":
		case undefined:
			return "bg-zinc-500";
	}
}

// ─── Reset ──────────────────────────────────────────────────────────────────

export function clearInstanceState(): void {
	instanceState.instances = [];
	// NOTE: cachedInstances is intentionally NOT cleared here.
	// It preserves the last-known instance data so disconnected UI
	// (ConnectOverlay) can still show instance info.
}
