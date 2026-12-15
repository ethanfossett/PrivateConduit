// ─── Relay Settings Persistence ──────────────────────────────────────────────
// Load/save relay-specific settings from ~/.conduit/settings.jsonc.
// Separate from OpenCode's own config — the relay has its own settings file.

import {
	chmodSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONFIG_DIR } from "../env.js";
import type { ModelOverride } from "../session/session-overrides.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export const MULLVAD_CODE_MAX_CHARS_MIN = 2400;
export const MULLVAD_CODE_MAX_CHARS_MAX = 6000;
export const MULLVAD_MAX_RESULTS_MIN = 1;
export const MULLVAD_MAX_RESULTS_MAX = 5;

export interface MullvadRuntimeSettings {
	interactiveChatEnabled: boolean;
	interactiveCodeEnabled: boolean;
	agentMcpEnabled: boolean;
	codeMaxChars: number;
	maxResults: number;
}

export const DEFAULT_MULLVAD_RUNTIME_SETTINGS: Readonly<MullvadRuntimeSettings> =
	Object.freeze({
		interactiveChatEnabled: true,
		interactiveCodeEnabled: true,
		agentMcpEnabled: true,
		codeMaxChars: MULLVAD_CODE_MAX_CHARS_MIN,
		maxResults: MULLVAD_MAX_RESULTS_MAX,
	});

function clampInt(
	raw: unknown,
	min: number,
	max: number,
	fallback: number,
): number {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
	return Math.max(min, Math.min(max, Math.trunc(raw)));
}

/**
 * Validate and clamp Mullvad runtime settings strictly against safe bounds.
 */
export function normalizeMullvadSettings(
	input: Partial<Record<keyof MullvadRuntimeSettings, unknown>> | undefined,
	base: MullvadRuntimeSettings = DEFAULT_MULLVAD_RUNTIME_SETTINGS,
): MullvadRuntimeSettings {
	if (!input || typeof input !== "object") {
		return {
			interactiveChatEnabled: Boolean(base.interactiveChatEnabled),
			interactiveCodeEnabled: Boolean(base.interactiveCodeEnabled),
			agentMcpEnabled: Boolean(base.agentMcpEnabled),
			codeMaxChars: clampInt(
				base.codeMaxChars,
				MULLVAD_CODE_MAX_CHARS_MIN,
				MULLVAD_CODE_MAX_CHARS_MAX,
				DEFAULT_MULLVAD_RUNTIME_SETTINGS.codeMaxChars,
			),
			maxResults: clampInt(
				base.maxResults,
				MULLVAD_MAX_RESULTS_MIN,
				MULLVAD_MAX_RESULTS_MAX,
				DEFAULT_MULLVAD_RUNTIME_SETTINGS.maxResults,
			),
		};
	}

	return {
		interactiveChatEnabled:
			typeof input.interactiveChatEnabled === "boolean"
				? input.interactiveChatEnabled
				: base.interactiveChatEnabled,
		interactiveCodeEnabled:
			typeof input.interactiveCodeEnabled === "boolean"
				? input.interactiveCodeEnabled
				: base.interactiveCodeEnabled,
		agentMcpEnabled:
			typeof input.agentMcpEnabled === "boolean"
				? input.agentMcpEnabled
				: base.agentMcpEnabled,
		codeMaxChars: clampInt(
			input.codeMaxChars,
			MULLVAD_CODE_MAX_CHARS_MIN,
			MULLVAD_CODE_MAX_CHARS_MAX,
			base.codeMaxChars,
		),
		maxResults: clampInt(
			input.maxResults,
			MULLVAD_MAX_RESULTS_MIN,
			MULLVAD_MAX_RESULTS_MAX,
			base.maxResults,
		),
	};
}

export interface RelaySettings {
	defaultModel?: string;
	defaultVariants?: Record<string, string>;
	/** Per-session agent selection, persisted so it survives daemon restarts. */
	sessionAgents?: Record<string, string>;
	/** Explicit model choice for the next prompt in each coding session. */
	sessionModels?: Record<string, ModelOverride>;
	/** Per-session thinking level, persisted so it survives daemon restarts. */
	sessionVariants?: Record<string, string>;
	/** Per-session custom system prompt (appended to OpenCode's system prompt). */
	sessionSystemPrompts?: Record<string, string>;
	/** Per-session Read-Only / Plan safety mode, persisted across restarts. */
	sessionReadOnly?: Record<string, boolean>;
	/** Persisted runtime Mullvad privacy & research controls. */
	mullvad?: Partial<MullvadRuntimeSettings>;
}

// ─── Constants ──────────────────────────────────────────────────────────────

const SETTINGS_FILE = "settings.jsonc";

// ─── Helpers ────────────────────────────────────────────────────────────────

function resolveDir(configDir?: string): string {
	return configDir ?? DEFAULT_CONFIG_DIR;
}

/** Strip single-line (//) and multi-line (/* *​/) comments from JSONC text. */
function stripComments(text: string): string {
	return text.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Load relay settings from the config directory.
 * Returns empty object if file doesn't exist or is corrupt.
 */
export function loadRelaySettings(configDir?: string): RelaySettings {
	try {
		const dir = resolveDir(configDir);
		const raw = readFileSync(join(dir, SETTINGS_FILE), "utf-8");
		const parsed = JSON.parse(stripComments(raw)) as RelaySettings;
		if (parsed && typeof parsed === "object" && parsed.mullvad !== undefined) {
			if (
				parsed.mullvad &&
				typeof parsed.mullvad === "object" &&
				!Array.isArray(parsed.mullvad)
			) {
				parsed.mullvad = normalizeMullvadSettings(parsed.mullvad);
			} else {
				delete parsed.mullvad;
			}
		}
		return parsed;
	} catch {
		return {};
	}
}

/**
 * Save relay settings to the config directory.
 * Uses load-merge-save to preserve existing fields not present in the update.
 * Creates the directory if it doesn't exist. Uses atomic write (tmp + rename).
 */
export function saveRelaySettings(
	settings: RelaySettings,
	configDir?: string,
): void {
	const dir = resolveDir(configDir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });

	// Load-merge-save: preserve existing fields not present in the new settings
	const existing = loadRelaySettings(configDir);
	const merged: RelaySettings = { ...existing };

	if (settings.defaultModel !== undefined) {
		merged.defaultModel = settings.defaultModel;
	}

	// Merge defaultVariants map (shallow merge of entries)
	if (settings.defaultVariants) {
		merged.defaultVariants = {
			...existing.defaultVariants,
			...settings.defaultVariants,
		};
	}

	if (settings.sessionAgents) {
		merged.sessionAgents = {
			...existing.sessionAgents,
			...settings.sessionAgents,
		};
	}

	if (settings.sessionModels) {
		merged.sessionModels = {
			...existing.sessionModels,
			...settings.sessionModels,
		};
	}

	if (settings.sessionVariants) {
		merged.sessionVariants = {
			...existing.sessionVariants,
			...settings.sessionVariants,
		};
	}

	if (settings.sessionSystemPrompts) {
		merged.sessionSystemPrompts = {
			...existing.sessionSystemPrompts,
			...settings.sessionSystemPrompts,
		};
	}

	if (settings.sessionReadOnly) {
		merged.sessionReadOnly = {
			...existing.sessionReadOnly,
			...settings.sessionReadOnly,
		};
	}

	if (settings.mullvad) {
		const existingMullvad = normalizeMullvadSettings(existing.mullvad);
		merged.mullvad = normalizeMullvadSettings(
			settings.mullvad,
			existingMullvad,
		);
	}

	const tmpPath = join(dir, `.${SETTINGS_FILE}.tmp`);
	const finalPath = join(dir, SETTINGS_FILE);
	writeFileSync(tmpPath, JSON.stringify(merged, null, 2), {
		encoding: "utf-8",
		mode: 0o600,
	});
	chmodSync(tmpPath, 0o600);
	renameSync(tmpPath, finalPath);
}

/** Remove all per-session settings for a deleted session. */
export function pruneSessionSettings(
	configDir: string | undefined,
	sessionId: string,
): void {
	const dir = resolveDir(configDir);
	let settings: RelaySettings;
	try {
		const raw = readFileSync(join(dir, SETTINGS_FILE), "utf-8");
		settings = JSON.parse(stripComments(raw)) as RelaySettings;
	} catch {
		return;
	}
	let changed = false;
	for (const map of [
		settings.sessionAgents,
		settings.sessionModels,
		settings.sessionVariants,
		settings.sessionSystemPrompts,
		settings.sessionReadOnly,
	]) {
		if (map && sessionId in map) {
			delete map[sessionId];
			changed = true;
		}
	}
	if (!changed) return;
	try {
		const tmpPath = join(dir, `.${SETTINGS_FILE}.tmp`);
		writeFileSync(tmpPath, JSON.stringify(settings, null, 2), {
			encoding: "utf-8",
			mode: 0o600,
		});
		chmodSync(tmpPath, 0o600);
		renameSync(tmpPath, join(dir, SETTINGS_FILE));
	} catch {
		// Best-effort cleanup.
	}
}

/**
 * Parse a "provider/model" string into a ModelOverride.
 * Returns undefined for empty or missing input.
 */
export function parseDefaultModel(
	value: string | undefined,
): ModelOverride | undefined {
	if (!value) return undefined;
	const slashIdx = value.indexOf("/");
	if (slashIdx <= 0) return undefined;
	return {
		providerID: value.slice(0, slashIdx),
		modelID: value.slice(slashIdx + 1),
	};
}
