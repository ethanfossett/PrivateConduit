// ─── Project Store ──────────────────────────────────────────────────────────
// Manages the list of registered projects and the current project slug.

import type { ProjectInfo, RelayMessage } from "../types.js";
import { getCurrentRoute, navigate } from "./router.svelte.js";

// ─── State ──────────────────────────────────────────────────────────────────

export const projectState = $state({
	projects: [] as ProjectInfo[],
	currentSlug: null as string | null,
});

// ─── Message handlers ───────────────────────────────────────────────────────

export function handleProjectList(
	msg: Extract<RelayMessage, { type: "project_list" }>,
): void {
	const { projects, current, addedSlug } = msg;
	if (Array.isArray(projects)) {
		projectState.projects = projects;
	}
	if (typeof current === "string") {
		projectState.currentSlug = current;
	}

	// When the server confirms a newly added project, navigate to it.
	// This triggers ChatLayout's $effect which disconnects the old WS,
	// clears stale sessions/files, and connects to the new project's relay.
	if (typeof addedSlug === "string" && typeof window !== "undefined") {
		navigate(`/p/${addedSlug}/`);
	}

	// If the current route's project was removed, escape to the dashboard.
	// Without this, deleting the active project from the project picker
	// leaves the user on a stale /p/<slug>/ route with a connect overlay
	// that never connects.
	if (Array.isArray(projects) && typeof window !== "undefined") {
		const route = getCurrentRoute();
		if (route.page === "chat" && !projects.some((p) => p.slug === route.slug)) {
			navigate("/");
		}
	}
}
