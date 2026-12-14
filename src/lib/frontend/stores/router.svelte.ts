// ─── Router Store ────────────────────────────────────────────────────────────
// Simple client-side routing for 5 routes. No library needed.
// Routes: /auth, /setup, /, /p/:slug/, /p/:slug/s/:sessionId

// ─── Route types ────────────────────────────────────────────────────────────

export type Route =
	| { page: "auth" }
	| { page: "setup" }
	| { page: "dashboard" }
	| { page: "conversation" }
	| { page: "chat"; slug: string; sessionId?: string };

export interface RouteTransition {
	from: string;
	to: string;
	timestamp: number;
}

const MAX_TRANSITION_LOG = 50;

export const LAST_CODE_ROUTE_KEY = "conduit.lastCodeRoute";

const CODE_PROJECT_ROUTE_RE = /^\/p\/[^/?#]+(\/s\/[^/?#]+)?\/?$/;

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Check whether a path is a valid Code project or session route (/p/:slug[/s/:sessionId]). */
export function isValidCodeProjectRoute(path: string): boolean {
	return CODE_PROJECT_ROUTE_RE.test(path);
}

/** Persist the last visited Code project/session route in localStorage. */
export function setLastCodeRoute(path: string): void {
	if (!isValidCodeProjectRoute(path)) return;
	try {
		localStorage.setItem(LAST_CODE_ROUTE_KEY, path);
	} catch {
		// localStorage may be unavailable (private browsing / SSR / sandboxed iframe)
	}
}

/** Retrieve the last visited Code project/session route, falling back to "/". */
export function getLastCodeRoute(): string {
	try {
		const stored = localStorage.getItem(LAST_CODE_ROUTE_KEY);
		if (stored && isValidCodeProjectRoute(stored)) {
			return stored;
		}
	} catch {
		// localStorage unavailable
	}
	return "/";
}

/** Clear any persisted last Code route from localStorage. */
export function clearLastCodeRoute(): void {
	try {
		localStorage.removeItem(LAST_CODE_ROUTE_KEY);
	} catch {
		// localStorage unavailable
	}
}

/** Split a URL path into pathname and query string (excluding any `#hash`). */
function splitPathAndSearch(path: string): {
	pathname: string;
	search: string;
} {
	const hIdx = path.indexOf("#");
	const withoutHash = hIdx === -1 ? path : path.slice(0, hIdx);
	const qIdx = withoutHash.indexOf("?");
	if (qIdx === -1) return { pathname: withoutHash, search: "" };
	return {
		pathname: withoutHash.slice(0, qIdx),
		search: withoutHash.slice(qIdx),
	};
}

/** Extract slug from a pathname (e.g. "/p/my-project/s/abc" → "my-project"). */
function extractSlug(path: string): string | null {
	const match = path.match(/^\/p\/([^/]+)/);
	// biome-ignore lint/style/noNonNullAssertion: safe — regex match guarantees capture group
	return match ? match[1]! : null;
}

/**
 * Update slugState.current if the slug extracted from the path differs,
 * and synchronize the dynamic document `<title>`.
 * Call this whenever routerState.path is written.
 * Exported for test use when setting routerState.path directly.
 */
export function syncSlugState(path: string): void {
	const slug = extractSlug(path);
	if (slug !== slugState.current) {
		slugState.current = slug;
	}
	syncDocumentTitle(parseRoutePath(path));
}

/**
 * Format the dynamic document `<title>` per Private Conduit v2 Section 1.3:
 * - Dashboard / Auth / Setup: `Private Conduit`
 * - Chat: `Private Conduit · Chat`
 * - Code: `<project> · Private Conduit` (fallback `Private Conduit · Code`)
 */
export function formatDocumentTitle(
	route: Route,
	projectTitle?: string | null,
): string {
	switch (route.page) {
		case "conversation":
			return "Private Conduit · Chat";
		case "chat": {
			const rawLabel = (projectTitle ?? route.slug ?? "").trim();
			let label = rawLabel;
			if (rawLabel && projectTitle === undefined) {
				try {
					label = decodeURIComponent(rawLabel).trim();
				} catch {
					label = rawLabel;
				}
			}
			return label ? `${label} · Private Conduit` : "Private Conduit · Code";
		}
		case "dashboard":
		case "auth":
		case "setup":
			return "Private Conduit";
	}
}

/** Sync `document.title` to the given (or current) route. Safe in SSR/Node. */
export function syncDocumentTitle(
	route?: Route,
	projectTitle?: string | null,
): string {
	const title = formatDocumentTitle(route ?? getCurrentRoute(), projectTitle);
	if (typeof document !== "undefined") {
		document.title = title;
	}
	return title;
}

// ─── Transition log (dev-mode route debugging) ─────────────────────────────
// Records {from, to, timestamp} for each route change so developers can
// trace "how did I end up on this page?" in the browser console.

const transitionLog: RouteTransition[] = [];

function recordTransition(from: string, to: string): void {
	transitionLog.push({ from, to, timestamp: Date.now() });
	if (transitionLog.length > MAX_TRANSITION_LOG) {
		transitionLog.shift();
	}
}

/** Return a copy of the transition log. */
export function getTransitionLog(): RouteTransition[] {
	return transitionLog.slice();
}

/** Clear all recorded transitions. */
export function clearTransitionLog(): void {
	transitionLog.length = 0;
}

// ─── State ──────────────────────────────────────────────────────────────────

export const routerState = $state({
	path: typeof window !== "undefined" ? window.location.pathname : "/",
	search: typeof window !== "undefined" ? window.location.search : "",
});

/**
 * Stable slug state — only changes when the project slug actually changes.
 *
 * Unlike `getCurrentSlug()` (which reads `routerState.path` and creates a
 * reactive dependency on the full path), `slugState.current` is a separate
 * `$state` that is updated on every `routerState.path` write but only
 * triggers dependents when the slug itself changes.
 *
 * **Use this in `$effect` blocks** where you need to react to project changes
 * (e.g., WebSocket connect/disconnect) without re-firing on session changes.
 */
export const slugState = $state({
	current: extractSlug(
		typeof window !== "undefined" ? window.location.pathname : "/",
	),
});

// ─── Derived getters ────────────────────────────────────────────────────────
// These compute from routerState.path on each call.
// Components should wrap in $derived() for reactive caching:
//   const route = $derived(getCurrentRoute());

function parseRoutePath(path: string): Route {
	if (path === "/auth" || path === "/auth/") {
		return { page: "auth" };
	}
	if (path === "/chat" || path === "/chat/") return { page: "conversation" };
	if (path === "/setup" || path === "/setup/") {
		return { page: "setup" };
	}

	// Match /p/:slug/s/:sessionId (before the plain /p/:slug/ match)
	const sessionMatch = path.match(/^\/p\/([^/]+)\/s\/([^/]+)\/?$/);
	if (sessionMatch) {
		return {
			page: "chat",
			// biome-ignore lint/style/noNonNullAssertion: safe — regex match guarantees capture group
			slug: sessionMatch[1]!,
			// biome-ignore lint/style/noNonNullAssertion: safe — regex match guarantees capture group
			sessionId: sessionMatch[2]!,
		};
	}

	// Match /p/:slug/ or /p/:slug
	const slugMatch = path.match(/^\/p\/([^/]+)\/?$/);
	if (slugMatch) {
		// biome-ignore lint/style/noNonNullAssertion: safe — regex match guarantees capture group
		return { page: "chat", slug: slugMatch[1]! };
	}

	// Root or fallback = dashboard
	return { page: "dashboard" };
}

/** Parse current pathname into a typed Route. */
export function getCurrentRoute(): Route {
	return parseRoutePath(routerState.path);
}

/** Get the current project slug (null if not on a chat page). */
export function getCurrentSlug(): string | null {
	const route = getCurrentRoute();
	return route.page === "chat" ? route.slug : null;
}

/** Get the current session ID from the URL (null if not present). */
export function getCurrentSessionId(): string | null {
	const route = getCurrentRoute();
	return route.page === "chat" ? (route.sessionId ?? null) : null;
}

/**
 * Get the href for a session link (for use in `<a>` elements).
 * Returns `/p/:slug/s/:sessionId` or null if not on a chat route.
 */
export function getSessionHref(sessionId: string): string | null {
	const slug = getCurrentSlug();
	if (!slug) return null;
	return `/p/${slug}/s/${sessionId}`;
}

// ─── Actions ────────────────────────────────────────────────────────────────

/** Shared transition logic for navigate/replaceRoute. */
function applyRoute(
	path: string,
	historyMethod: "pushState" | "replaceState",
): void {
	const { pathname, search } = splitPathAndSearch(path);
	if (pathname === routerState.path && search === routerState.search) return;
	const from = `${routerState.path}${routerState.search}`;
	const to = `${pathname}${search}`;
	window.history[historyMethod](null, "", path);
	routerState.path = pathname;
	routerState.search = search;
	syncSlugState(pathname);
	setLastCodeRoute(pathname);
	recordTransition(from, to);
}

/** Navigate to a new path using pushState. */
export function navigate(path: string): void {
	applyRoute(path, "pushState");
}

/** Replace current path without adding to history. */
export function replaceRoute(path: string): void {
	applyRoute(path, "replaceState");
}

// ─── Browser history listener ───────────────────────────────────────────────

if (typeof window !== "undefined") {
	setLastCodeRoute(window.location.pathname);
	syncDocumentTitle(parseRoutePath(window.location.pathname));
	window.addEventListener("popstate", () => {
		routerState.path = window.location.pathname;
		routerState.search = window.location.search;
		syncSlugState(window.location.pathname);
		setLastCodeRoute(window.location.pathname);
	});
}
