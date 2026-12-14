<!-- ─── DashboardPage ────────────────────────────────────────────────────────── -->
<!-- Project dashboard page. Displays project cards in a list, each linking to -->
<!-- /p/{slug}/. Fetches from /api/projects on mount. Supports optional initial -->
<!-- data props for Storybook. -->

<!-- svelte-ignore state_referenced_locally -->
<script lang="ts">
	import AlertsButton from "../components/shared/AlertsButton.svelte";
	import BrandMark from "../components/shared/BrandMark.svelte";
	import { onMount } from "svelte";
	import { navigate } from "../stores/router.svelte.js";
	import type { DashboardProject } from "./dashboard-types.js";
	import ProjectContextMenu from "../components/project/ProjectContextMenu.svelte";
	import Icon from "../components/shared/Icon.svelte";
	import { confirm } from "../stores/ui.svelte.js";

	export type { DashboardProject };

	// ─── Props ──────────────────────────────────────────────────────────────────

	let {
		initialProjects,
		initialVersion = "",
		initialLoading,
	}: {
		/** Pre-loaded projects (bypasses fetch; for Storybook). */
		initialProjects?: DashboardProject[];
		/** Pre-loaded version string (for Storybook). */
		initialVersion?: string;
		/** Override loading state (for Storybook). */
		initialLoading?: boolean;
	} = $props();

	// ─── State ──────────────────────────────────────────────────────────────────
	// Props are used as seed values only; the component owns the mutable state.

	let projects: DashboardProject[] = $state(initialProjects ?? []);
	let loading = $state(initialLoading ?? !initialProjects);
	let version = $state(initialVersion);
	let showAddForm = $state(false);
	let addDirectory = $state("");
	let addError = $state("");
	let addSubmitting = $state(false);

	// ─── Derived ────────────────────────────────────────────────────────────────

	const isEmpty = $derived(!loading && projects.length === 0);

	// ─── Scroll state ─────────────────────────────────────────────────────────
	let scrollEl: HTMLElement | undefined = $state();
	let showBottomFade = $state(false);

	function handleScroll() {
		if (!scrollEl) return;
		const { scrollTop, scrollHeight, clientHeight } = scrollEl;
		showBottomFade = scrollHeight - scrollTop - clientHeight > 10;
	}

	// Recompute fade when projects change or component mounts
	$effect(() => {
		// Track projects.length to re-run when list changes
		void projects.length;
		// Use requestAnimationFrame to ensure DOM has updated
		requestAnimationFrame(() => handleScroll());
	});

	// ─── Context menu state ───────────────────────────────────────────────────
	let ctxMenuProject: DashboardProject | null = $state(null);
	let ctxMenuAnchor: HTMLElement | null = $state(null);

	function handleProjectContextMenu(
		project: DashboardProject,
		anchor: HTMLElement,
	) {
		ctxMenuProject = project;
		ctxMenuAnchor = anchor;
	}

	function handleCloseContextMenu() {
		ctxMenuProject = null;
		ctxMenuAnchor = null;
	}

	async function handleCtxDelete(slug: string, title: string) {
		const confirmed = await confirm(
			`Remove project '${title}' from Private Conduit?`,
			"Remove",
		);
		if (!confirmed) return;
		try {
			const res = await fetch(
				`/api/projects/${encodeURIComponent(slug)}`,
				{ method: "DELETE", headers: { "X-Conduit-Request": "1" } },
			);
			if (res.ok) {
				await fetchProjects();
			} else {
				// Optimistic removal failed — project will reappear on next poll
				projects = projects.filter((p) => p.slug !== slug);
			}
		} catch {
			// Network error — project list will refresh on next poll
		}
	}

	// ─── Fetch projects on mount ────────────────────────────────────────────────

	onMount(() => {
		// Standalone PWA check: redirect to setup if not done
		const isStandalone =
			window.matchMedia("(display-mode:standalone)").matches ||
			navigator.standalone;
		if (isStandalone && !localStorage.getItem("setup-done")) {
			const isTailscale = /^100\./.test(location.hostname);
			navigate(`/setup${isTailscale ? "" : "?mode=lan"}`);
			return;
		}

		// Skip fetch if initial data was provided (Storybook)
		if (initialProjects) return;

		fetchProjects();
	});

	// ─── Poll for project updates while visible ────────────────────────────────

	const POLL_INTERVAL_MS = 5_000;

	$effect(() => {
		// Skip polling when initial data was provided (Storybook)
		if (initialProjects) return;

		let timer: ReturnType<typeof setInterval> | undefined;

		function startPolling() {
			if (timer != null) return;
			timer = setInterval(() => fetchProjects(), POLL_INTERVAL_MS);
		}

		function stopPolling() {
			if (timer != null) {
				clearInterval(timer);
				timer = undefined;
			}
		}

		function onVisibilityChange() {
			if (document.visibilityState === "visible") {
				fetchProjects();
				startPolling();
			} else {
				stopPolling();
			}
		}

		// Start polling only when the page is visible
		if (document.visibilityState === "visible") {
			startPolling();
		}
		document.addEventListener("visibilitychange", onVisibilityChange);

		return () => {
			stopPolling();
			document.removeEventListener("visibilitychange", onVisibilityChange);
		};
	});

	async function fetchProjects() {
		try {
			const ac = new AbortController();
			const timer = setTimeout(() => ac.abort(), 8_000);
			const res = await fetch("/api/projects", { signal: ac.signal });
			clearTimeout(timer);

			// Auth required — redirect to PIN page
			if (res.status === 401) {
				navigate("/auth");
				return;
			}

			const data = await res.json();
			projects = data.projects ?? [];
			version = data.version ?? "";
		} catch {
			// Failed to load or timed out — leave empty
		} finally {
			loading = false;
		}
	}

	// ─── Helpers ────────────────────────────────────────────────────────────────

	interface ProjectStatusMeta {
		label: string;
		dotClass: string;
		badgeClass: string;
	}

	function statusMeta(project: DashboardProject): ProjectStatusMeta {
		if (project.status === "registering") {
			return {
				label: "Starting",
				dotClass: "bg-warning animate-pulse-dot",
				badgeClass: "text-warning bg-warning/10 border-warning/25",
			};
		}
		if (project.status === "error") {
			return {
				label: "Error",
				dotClass: "bg-error",
				badgeClass: "text-error bg-error/10 border-error/25",
			};
		}
		if (project.isProcessing) {
			return {
				label: "Working",
				dotClass: "bg-brand-b animate-pulse-dot",
				badgeClass: "text-brand-b bg-brand-b/10 border-brand-b/25",
			};
		}
		if (project.clients > 0) {
			return {
				label: "Active",
				dotClass: "bg-success",
				badgeClass: "text-success bg-success/10 border-success/25",
			};
		}
		return {
			label: "Idle",
			dotClass: "bg-text-dimmer",
			badgeClass: "text-text-muted bg-bg-alt/60 border-border-subtle",
		};
	}

	function displayName(project: DashboardProject): string {
		return project.title || project.slug;
	}

	function sessionLabel(count: number): string {
		return count === 1 ? "1 session" : `${count} sessions`;
	}

	function clientLabel(count: number): string {
		return count === 1 ? "1 client" : `${count} clients`;
	}

	function handleCardClick(e: MouseEvent, slug: string) {
		e.preventDefault();
		navigate(`/p/${slug}/`);
	}

	function handleChatNav(e: MouseEvent) {
		if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0) {
			e.preventDefault();
			navigate("/chat");
		}
	}

	function toggleAddForm() {
		showAddForm = !showAddForm;
		addError = "";
		if (!showAddForm) {
			addDirectory = "";
		}
	}

	async function handleAddProject(e: SubmitEvent) {
		e.preventDefault();
		const directory = addDirectory.trim();
		if (!directory || addSubmitting) return;
		addSubmitting = true;
		addError = "";
		try {
			const res = await fetch("/api/projects", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Conduit-Request": "1",
				},
				body: JSON.stringify({ directory }),
			});
			if (res.status === 401) {
				navigate("/auth");
				return;
			}
			const data = (await res.json().catch(() => ({}))) as {
				project?: DashboardProject;
				error?: { message?: string };
			};
			if (!res.ok) {
				addError = data.error?.message || "Could not add project.";
				return;
			}
			showAddForm = false;
			addDirectory = "";
			addError = "";
			await fetchProjects();
			if (data.project?.slug) {
				navigate(`/p/${encodeURIComponent(data.project.slug)}/`);
			}
		} catch {
			addError = "Network error while adding project.";
		} finally {
			addSubmitting = false;
		}
	}
</script>

<div
	class="glass-canvas h-dvh flex flex-col items-center pt-[calc(env(safe-area-inset-top,0px)+1.5rem)] md:pt-[calc(env(safe-area-inset-top,0px)+2.5rem)] pl-[env(safe-area-inset-left,0px)] pr-[env(safe-area-inset-right,0px)] pb-[env(safe-area-inset-bottom,0px)] text-text font-sans"
>
	<!-- Pinned header -->
	<div class="w-full max-w-[480px] px-5 mb-4 shrink-0 space-y-3">
		<div class="flex items-center justify-between gap-2">
			<h1 class="flex items-center gap-2.5 text-xl sm:text-2xl font-semibold font-brand tracking-[-0.015em] shrink-0">
				<BrandMark size={28} />
				<span>Private Conduit</span>
			</h1>
			<div class="flex items-center gap-1.5 shrink-0">
				<nav
					aria-label="Workspace modes"
					class="glass-pill flex shrink-0 items-center gap-0.5 p-0.5 text-xs md:text-sm"
				>
					<a
						href="/chat"
						onclick={handleChatNav}
						class="rounded-full px-2.5 py-1 text-text-muted no-underline transition-colors hover:text-text"
					>
						Chat
					</a>
					<span
						aria-current="page"
						class="rounded-full bg-accent/15 border border-accent/25 px-2.5 py-1 font-semibold text-accent"
					>
						Code
					</span>
				</nav>
				<AlertsButton />
			</div>
		</div>

		<div class="flex items-center justify-between gap-2">
			<div class="text-sm text-text-muted">Select a project</div>
			<button
				type="button"
				data-testid="add-project-toggle"
				class="glass-surface inline-flex min-h-[44px] md:min-h-[36px] items-center gap-1.5 rounded-xl px-3 text-xs font-medium text-text hover:border-accent/50 transition-colors cursor-pointer"
				onclick={toggleAddForm}
			>
				<Icon name="plus" size={14} />
				<span>Add project</span>
			</button>
		</div>

		{#if showAddForm}
			<form
				class="glass-surface rounded-2xl p-3.5 space-y-2.5"
				data-testid="add-project-form"
				onsubmit={handleAddProject}
			>
				<label class="block text-xs font-medium text-text-muted" for="dashboard-add-project-path">
					Project directory path
				</label>
				<input
					id="dashboard-add-project-path"
					type="text"
					class="w-full rounded-xl border border-border bg-bg-surface/80 px-3 py-2 text-[16px] md:text-sm text-text placeholder:text-text-dimmer focus:outline-none focus:border-accent"
					placeholder="~/Projects/my-repo"
					aria-label="Project directory path"
					data-testid="add-project-input"
					bind:value={addDirectory}
					disabled={addSubmitting}
				/>
				{#if addError}
					<p class="text-xs text-error" role="alert" data-testid="add-project-error">
						{addError}
					</p>
				{/if}
				<div class="flex items-center justify-end gap-2">
					<button
						type="button"
						class="min-h-[44px] md:min-h-[36px] rounded-xl border border-border px-3 text-xs font-medium text-text-muted hover:bg-bg-alt hover:text-text cursor-pointer"
						onclick={toggleAddForm}
						disabled={addSubmitting}
					>
						Cancel
					</button>
					<button
						type="submit"
						data-testid="add-project-submit"
						class="min-h-[44px] md:min-h-[36px] rounded-xl bg-accent px-3.5 text-xs font-semibold text-accent-fg hover:bg-accent-hover disabled:opacity-50 cursor-pointer"
						disabled={addSubmitting || !addDirectory.trim()}
					>
						{addSubmitting ? "Adding..." : "Add project"}
					</button>
				</div>
			</form>
		{/if}
	</div>

	<!-- Scrollable project list area -->
	<div class="relative flex-1 min-h-0 w-full max-w-[480px] px-5" data-testid="project-list-scroll-area">
		<div
			bind:this={scrollEl}
			onscroll={handleScroll}
			class="h-full overflow-y-auto flex flex-col gap-3 pb-4"
			data-testid="project-list"
		>
			{#if loading}
				<div class="text-center text-text-dimmer text-sm py-10">Loading...</div>
			{:else if isEmpty}
				<div class="glass-surface rounded-2xl text-center text-text-dimmer text-sm py-10 px-5 space-y-4">
					<div>
						No projects registered. Add a directory below or run
						<code
							class="bg-bg-alt px-1.5 py-0.5 rounded text-base text-text font-mono"
							>conduit</code
						> in a project directory.
					</div>
					<button
						type="button"
						data-testid="empty-add-project-btn"
						class="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-accent px-4 text-sm font-semibold text-accent-fg hover:bg-accent-hover transition-colors cursor-pointer"
						onclick={() => {
							showAddForm = true;
							addError = "";
						}}
					>
						<Icon name="plus" size={16} />
						<span>Add project</span>
					</button>
				</div>
			{:else}
				{#each projects as project (project.slug)}
					{@const status = statusMeta(project)}
					<div
						class="glass-surface group relative shrink-0 rounded-2xl transition-[border-color,background] hover:border-accent/50 flex items-start"
					>
						<a
							href="/p/{project.slug}/"
							data-testid="project-card"
							data-slug={project.slug}
							class="block min-w-0 flex-1 py-4 pl-5 pr-2 no-underline text-text"
							onclick={(e) => handleCardClick(e, project.slug)}
						>
							<div
								class="text-lg font-semibold flex items-center gap-2 min-w-0"
							>
								<span class="truncate">{displayName(project)}</span>
								<span
									class="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium shrink-0 {status.badgeClass}"
									aria-label="Status: {status.label}"
								>
									<span class="w-1.5 h-1.5 rounded-full shrink-0 {status.dotClass}" aria-hidden="true"></span>
									<span>{status.label}</span>
								</span>
							</div>
							<div
								class="text-xs text-text-muted mt-1 font-mono overflow-hidden text-ellipsis whitespace-nowrap"
							>
								{project.path}
							</div>
							{#if project.status === "error" && project.error}
								<span class="block text-xs text-error truncate mt-0.5" title={project.error}>
									{project.error}
								</span>
							{/if}
							<div class="text-xs text-text-dimmer mt-2">
								{sessionLabel(project.sessions)} &middot; {clientLabel(project.clients)}
							</div>
						</a>
						<button
							type="button"
							class="dash-more-btn shrink-0 mt-3 mr-3 w-8 h-8 border-none rounded-lg p-0 bg-transparent cursor-pointer flex items-center justify-center text-text-dimmer hover:text-text hover:bg-bg-alt/60 transition-colors duration-100"
							title="More options"
							aria-label="More options"
							onclick={(e) => {
								e.stopPropagation();
								handleProjectContextMenu(project, e.currentTarget as HTMLElement);
							}}
						>
							<Icon name="ellipsis" size={16} />
						</button>
					</div>
				{/each}
			{/if}
		</div>

		<!-- Bottom fade gradient (visible when more content below) -->
		{#if showBottomFade}
			<div
				class="pointer-events-none absolute bottom-0 left-0 right-0 h-12"
				style="background: linear-gradient(to top, var(--color-bg), transparent)"
				data-testid="scroll-fade"
			></div>
		{/if}
	</div>

	<!-- Pinned footer -->
	{#if version}
		<div class="shrink-0 py-4 text-sm text-text-dimmer">v{version}</div>
	{/if}
</div>

{#if ctxMenuProject && ctxMenuAnchor}
	<ProjectContextMenu
		project={{ slug: ctxMenuProject.slug, title: ctxMenuProject.title, directory: ctxMenuProject.path }}
		anchor={ctxMenuAnchor}
		ondelete={handleCtxDelete}
		onclose={handleCloseContextMenu}
	/>
{/if}
