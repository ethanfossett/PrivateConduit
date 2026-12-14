import type {
	Base16Theme,
	ThemeDefinition,
	ThemeSurface,
} from "./theme-compute.js";
import {
	computeMermaidVars,
	computeTerminalTheme,
	computeVars,
} from "./theme-compute.js";

export { computeTerminalTheme, computeMermaidVars };
export type { Base16Theme, ThemeDefinition, ThemeSurface };

export const DEFAULT_THEME_ID = "private-conduit-dark-glass";
export const DEFAULT_LIGHT_THEME_ID = "private-conduit-light-glass";

const STORAGE_KEY_THEME = "conduit-theme";
const STORAGE_KEY_VARS = "conduit-theme-vars";
const STORAGE_KEY_VARIANT = "conduit-theme-variant";
const STORAGE_KEY_SURFACE = "conduit-theme-surface";
const STORAGE_KEY_REDUCED_TRANSPARENCY = "conduit-reduced-transparency";
const STORAGE_KEY_FOLLOW_SYSTEM = "conduit-follow-system-theme";

const LEGACY_THEME_MIGRATIONS: Record<string, string> = {
	default: DEFAULT_THEME_ID,
	conduit: DEFAULT_THEME_ID,
	"opencode-light": DEFAULT_LIGHT_THEME_ID,
};

/** All CSS variable keys that computeVars() can produce.
 *  Used when switching themes to remove stale vars from the previous theme
 *  or from the flash-prevention boot script. */
const ALL_CSS_VAR_KEYS = [
	"--color-bg",
	"--color-bg-alt",
	"--color-bg-surface",
	"--color-text",
	"--color-text-secondary",
	"--color-text-muted",
	"--color-text-dimmer",
	"--color-accent",
	"--color-accent-hover",
	"--color-accent-fg",
	"--color-accent-bg",
	"--color-brand-a",
	"--color-brand-b",
	"--color-code-bg",
	"--color-border",
	"--color-border-subtle",
	"--color-input-bg",
	"--color-user-bubble",
	"--color-error",
	"--color-success",
	"--color-thinking",
	"--color-thinking-bg",
	"--color-tool",
	"--color-tool-bg",
	"--color-sidebar-bg",
	"--color-sidebar-hover",
	"--color-sidebar-active",
	"--color-warning",
	"--color-warning-bg",
	"--overlay-rgb",
	"--shadow-rgb",
	"--glass-scrim",
	"--hl-comment",
	"--hl-keyword",
	"--hl-string",
	"--hl-number",
	"--hl-function",
	"--hl-variable",
	"--hl-type",
	"--hl-constant",
	"--hl-tag",
	"--hl-attr",
	"--hl-regexp",
	"--hl-meta",
	"--hl-builtin",
	"--hl-symbol",
	"--hl-addition",
	"--hl-deletion",
];

export const themeState = $state({
	currentThemeId: DEFAULT_THEME_ID,
	themes: {} as Record<string, ThemeDefinition>,
	customThemeIds: [] as string[],
	themesLoaded: false,
	computedVars: {} as Record<string, string>,
	variant: "dark" as "light" | "dark",
	surface: "glass" as ThemeSurface,
	reducedTransparency: false,
	followSystemTheme: false,
});

type ThemeChangeCallback = (
	themeId: string,
	vars: Record<string, string>,
) => void;
const changeCallbacks = new Set<ThemeChangeCallback>();

let systemMediaQuery: MediaQueryList | null = null;
let systemMediaListener: ((e: MediaQueryListEvent) => void) | null = null;

/** Register a theme-change listener. Returns an unsubscribe function. */
export function onThemeChange(cb: ThemeChangeCallback): () => void {
	changeCallbacks.add(cb);
	return () => {
		changeCallbacks.delete(cb);
	};
}

function resolveSystemThemeId(): string {
	const prefersLight =
		typeof window !== "undefined" &&
		typeof window.matchMedia === "function" &&
		window.matchMedia("(prefers-color-scheme: light)").matches;
	return prefersLight ? DEFAULT_LIGHT_THEME_ID : DEFAULT_THEME_ID;
}

function detachSystemListener(): void {
	if (systemMediaQuery && systemMediaListener) {
		systemMediaQuery.removeEventListener("change", systemMediaListener);
	}
	systemMediaQuery = null;
	systemMediaListener = null;
}

function attachSystemListener(): void {
	detachSystemListener();
	if (
		typeof window === "undefined" ||
		typeof window.matchMedia !== "function"
	) {
		return;
	}
	const mq = window.matchMedia("(prefers-color-scheme: dark)");
	const handler = (event: MediaQueryListEvent) => {
		if (!themeState.followSystemTheme) return;
		const target = event.matches ? DEFAULT_THEME_ID : DEFAULT_LIGHT_THEME_ID;
		if (themeState.themes[target]) {
			applyTheme(target, { fromSystem: true });
		}
	};
	mq.addEventListener("change", handler);
	systemMediaQuery = mq;
	systemMediaListener = handler;
}

/** Toggle opt-in reduced transparency (disables glass blur and ambient gradients). */
export function setReducedTransparency(enabled: boolean): void {
	themeState.reducedTransparency = enabled;
	if (typeof document !== "undefined") {
		document.documentElement.classList.toggle("reduced-transparency", enabled);
	}
	try {
		localStorage.setItem(STORAGE_KEY_REDUCED_TRANSPARENCY, enabled ? "1" : "0");
	} catch {
		// localStorage unavailable
	}
}

/** Toggle following OS prefers-color-scheme between Dark Glass and Light Glass. */
export function setFollowSystemTheme(enabled: boolean): void {
	themeState.followSystemTheme = enabled;
	try {
		localStorage.setItem(STORAGE_KEY_FOLLOW_SYSTEM, enabled ? "1" : "0");
	} catch {
		// localStorage unavailable
	}
	if (enabled) {
		attachSystemListener();
		const target = resolveSystemThemeId();
		if (themeState.themes[target]) {
			applyTheme(target, { fromSystem: true });
		}
	} else {
		detachSystemListener();
	}
}

export function applyTheme(
	themeId: string,
	options?: { fromSystem?: boolean },
): void {
	const theme = themeState.themes[themeId];
	if (!theme) return;

	if (!options?.fromSystem && themeState.followSystemTheme) {
		themeState.followSystemTheme = false;
		detachSystemListener();
		try {
			localStorage.setItem(STORAGE_KEY_FOLLOW_SYSTEM, "0");
		} catch {
			// localStorage unavailable
		}
	}

	const vars = computeVars(theme);
	const root = document.documentElement;

	// Remove any stale CSS vars from previous theme or flash-prevention script
	const staleKeys = new Set(Object.keys(themeState.computedVars));
	for (const key of ALL_CSS_VAR_KEYS) {
		staleKeys.add(key);
	}
	for (const key of staleKeys) {
		if (!(key in vars)) {
			root.style.removeProperty(key);
		}
	}

	for (const [key, value] of Object.entries(vars)) {
		root.style.setProperty(key, value);
	}

	const isLight = theme.variant === "light";
	const surface: ThemeSurface = theme.surface === "glass" ? "glass" : "solid";
	root.classList.toggle("light-theme", isLight);
	root.classList.toggle("dark-theme", !isLight);
	root.classList.toggle("theme-glass", surface === "glass");

	const meta = document.querySelector('meta[name="theme-color"]');
	if (meta) meta.setAttribute("content", vars["--color-bg"] ?? "");

	themeState.currentThemeId = themeId;
	themeState.computedVars = vars;
	themeState.variant = theme.variant;
	themeState.surface = surface;

	try {
		localStorage.setItem(STORAGE_KEY_THEME, themeId);
		localStorage.setItem(STORAGE_KEY_VARS, JSON.stringify(vars));
		localStorage.setItem(STORAGE_KEY_VARIANT, theme.variant);
		localStorage.setItem(STORAGE_KEY_SURFACE, surface);
	} catch {
		// localStorage may be full or unavailable (private browsing)
	}

	for (const cb of changeCallbacks) {
		try {
			cb(themeId, vars);
		} catch {
			// Ignore callback errors
		}
	}
}

export async function loadThemes(): Promise<void> {
	try {
		const ac = new AbortController();
		const timer = setTimeout(() => ac.abort(), 5_000);
		const res = await fetch("/api/themes", { signal: ac.signal });
		clearTimeout(timer);
		if (!res.ok) {
			themeState.themesLoaded = true;
			return;
		}
		const data = await res.json();
		const all: Record<string, ThemeDefinition> = {};
		const customIds: string[] = [];

		if (data.bundled) {
			for (const [id, theme] of Object.entries(data.bundled)) {
				all[id] = theme as ThemeDefinition;
			}
		}
		if (data.custom) {
			for (const [id, theme] of Object.entries(data.custom)) {
				all[id] = theme as ThemeDefinition;
				customIds.push(id);
			}
		}

		themeState.themes = all;
		themeState.customThemeIds = customIds;
		themeState.themesLoaded = true;
	} catch {
		// Failed to load themes — still mark as loaded so UI doesn't hang
		themeState.themesLoaded = true;
	}
}

export async function initTheme(): Promise<void> {
	await loadThemes();
	let saved: string | null = null;
	let reducedRaw: string | null = null;
	let followRaw: string | null = null;
	try {
		saved = localStorage.getItem(STORAGE_KEY_THEME);
		reducedRaw = localStorage.getItem(STORAGE_KEY_REDUCED_TRANSPARENCY);
		followRaw = localStorage.getItem(STORAGE_KEY_FOLLOW_SYSTEM);
	} catch {
		// localStorage unavailable (sandboxed iframe, disabled storage)
	}

	const reduced = reducedRaw === "1" || reducedRaw === "true";
	themeState.reducedTransparency = reduced;
	if (typeof document !== "undefined") {
		document.documentElement.classList.toggle("reduced-transparency", reduced);
	}

	const followSystem = followRaw === "1" || followRaw === "true";
	themeState.followSystemTheme = followSystem;

	if (followSystem) {
		attachSystemListener();
		const target = resolveSystemThemeId();
		if (themeState.themes[target]) {
			applyTheme(target, { fromSystem: true });
			return;
		}
		if (themeState.themes[DEFAULT_THEME_ID]) {
			applyTheme(DEFAULT_THEME_ID, { fromSystem: true });
			return;
		}
	}

	// Auto-migrate legacy default / conduit / opencode-light theme IDs
	if (saved && saved in LEGACY_THEME_MIGRATIONS) {
		saved = LEGACY_THEME_MIGRATIONS[saved] ?? DEFAULT_THEME_ID;
	}

	if (saved && themeState.themes[saved]) {
		applyTheme(saved);
	} else {
		// Saved theme not found — clear stale storage, apply default
		if (saved && !themeState.themes[saved]) {
			try {
				localStorage.removeItem(STORAGE_KEY_THEME);
				localStorage.removeItem(STORAGE_KEY_VARS);
				localStorage.removeItem(STORAGE_KEY_VARIANT);
				localStorage.removeItem(STORAGE_KEY_SURFACE);
			} catch {
				// ignore
			}
		}
		applyTheme(DEFAULT_THEME_ID);
	}
}

export function getCurrentTheme(): ThemeDefinition | undefined {
	return themeState.themes[themeState.currentThemeId];
}

export function getThemeLists(): {
	dark: Array<{ id: string; theme: ThemeDefinition }>;
	light: Array<{ id: string; theme: ThemeDefinition }>;
	custom: Array<{ id: string; theme: ThemeDefinition }>;
} {
	const dark: Array<{ id: string; theme: ThemeDefinition }> = [];
	const light: Array<{ id: string; theme: ThemeDefinition }> = [];
	const custom: Array<{ id: string; theme: ThemeDefinition }> = [];

	for (const [id, theme] of Object.entries(themeState.themes)) {
		const entry = { id, theme };
		if (themeState.customThemeIds.includes(id)) {
			custom.push(entry);
		} else if (theme.variant === "dark") {
			dark.push(entry);
		} else {
			light.push(entry);
		}
	}

	const pinFirst = (
		list: Array<{ id: string; theme: ThemeDefinition }>,
		pinnedId: string,
	) => {
		const idx = list.findIndex((e) => e.id === pinnedId);
		if (idx > 0) list.unshift(...list.splice(idx, 1));
	};
	pinFirst(dark, DEFAULT_THEME_ID);
	pinFirst(light, DEFAULT_LIGHT_THEME_ID);

	return { dark, light, custom };
}
