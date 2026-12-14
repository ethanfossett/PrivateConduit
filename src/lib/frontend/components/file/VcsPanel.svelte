<!-- ─── VCS Panel ─────────────────────────────────────────────────────────────── -->
<!-- Shows authoritative git working-tree status (Unstaged / Staged / Session),  -->
<!-- branch switcher, stage/unstage/discard/commit actions, inline colorized     -->
<!-- DiffView with line-comment composer handoff, and worktree review tools.     -->

<script lang="ts">
	import type {
		VcsActionResultMessage,
		VcsBranchInfo,
		VcsDiffEntry,
		VcsDiffMessage,
		VcsDiffMode,
		VcsFileEntry,
		VcsInfoMessage,
		VcsOutboundMessage,
	} from "../../../vcs-types.js";
	import { chatState } from "../../stores/chat.svelte.js";
	import { isCurrentSessionReadOnly } from "../../stores/discovery.svelte.js";
	import {
		getLocalPermissions,
		permissionsState,
	} from "../../stores/permissions.svelte.js";
	import { getCurrentSlug } from "../../stores/router.svelte.js";
	import { sessionState } from "../../stores/session.svelte.js";
	import {
		confirm,
		openFileViewer,
		showToast,
		uiState,
	} from "../../stores/ui.svelte.js";
	import { onFileBrowser, wsSend } from "../../stores/ws.svelte.js";
	import type { RelayMessage } from "../../types.js";
	import DiffView, {
		type DiffLineCommentSelection,
	} from "../chat/DiffView.svelte";
	import Icon from "../shared/Icon.svelte";

	let {
		visible = false,
		onClose,
	}: {
		visible?: boolean;
		onClose?: () => void;
	} = $props();

	// ─── State ─────────────────────────────────────────────────────────────────

	type VcsTab = "unstaged" | "staged" | "session";

	let activeTab = $state<VcsTab>("unstaged");
	let provider = $state<string | undefined>(undefined);
	let branch = $state<string | undefined>(undefined);
	let branches = $state<VcsBranchInfo[]>([]);
	let ahead = $state<number | undefined>(undefined);
	let behind = $state<number | undefined>(undefined);
	let isGitRepo = $state<boolean | undefined>(undefined);

	let files = $state<VcsFileEntry[]>([]);
	let stagedFiles = $state<VcsFileEntry[]>([]);
	let unstagedFiles = $state<VcsFileEntry[]>([]);
	let serverSessionFiles = $state<string[]>([]);

	let diffsByMode = $state<Partial<Record<VcsDiffMode, VcsDiffEntry[]>>>({});
	let loading = $state(false);
	let diffLoading = $state(false);
	let showDiff = $state(false);
	let expandedFiles = $state<Record<string, boolean>>({});
	let expandedAllDiffFiles = $state<Record<string, boolean>>({});
	let actionBusy = $state<string | null>(null);
	let actionNotice = $state<{ ok: boolean; text: string } | null>(null);
	let commitMessage = $state("");

	type GitReview = {
		directory: string;
		branch: string;
		head: string;
		subject: string;
		upstream: string;
		ahead?: number;
		behind?: number;
		base?: string;
		changed: string;
	};
	let review = $state<GitReview>();
	let gitNotice = $state("");
	let confirmingWorktree = $state(false);
	let creatingWorktree = $state(false);
	let newWorktree = $state<{
		slug: string;
		branch: string;
		directory: string;
	}>();

	const pending = $derived(
		getLocalPermissions(sessionState.currentId).length +
			permissionsState.pendingQuestions.length,
	);
	const checkCommands = $derived(
		chatState.messages
			.flatMap((message) => {
				if (
					message.type !== "tool" ||
					!["bash", "shell", "command"].includes(message.name.toLowerCase())
				)
					return [];
				const input = message.input as { command?: unknown } | undefined;
				const command = input?.command;
				if (
					typeof command !== "string" ||
					!/(?:^|\s)(?:test|vitest|pytest|playwright|lint|typecheck|check)(?:\s|$|:)/i.test(
						command,
					)
				)
					return [];
				return [{ id: message.uuid, command, status: message.status }];
			})
			.slice(-8),
	);

	// ─── Derived Session Files & Active Tab View ───────────────────────────────

	function matchChangedPath(
		rawPath: string,
		changedPaths: Set<string>,
		repoDir?: string,
	): string | null {
		let candidate = rawPath.replace(/\\/g, "/").trim();
		if (!candidate) return null;
		if (repoDir) {
			const normRoot = repoDir.replace(/\\/g, "/").replace(/\/+$/, "");
			if (candidate.startsWith(`${normRoot}/`)) {
				candidate = candidate.slice(normRoot.length + 1);
			}
		}
		if (candidate.startsWith("./")) {
			candidate = candidate.slice(2);
		}
		if (changedPaths.has(candidate)) return candidate;
		// Suffix match for absolute paths when repoDir wasn't loaded yet
		for (const changed of changedPaths) {
			if (candidate.endsWith(`/${changed}`)) return changed;
		}
		return null;
	}

	const sessionFileEntries = $derived.by<VcsFileEntry[]>(() => {
		const byPath = new Map<string, VcsFileEntry>();
		for (const f of files) {
			byPath.set(f.path, f);
		}

		// 1. Prefer authoritative server sessionFiles when non-empty
		if (serverSessionFiles.length > 0) {
			return serverSessionFiles.map((p) => {
				const existing = byPath.get(p);
				return existing ?? { path: p, status: "modified" };
			});
		}

		// 2. Fallback: derive from completed Edit/Write tool inputs intersected with changed files
		const changedPaths = new Set(byPath.keys());
		if (changedPaths.size === 0) return [];
		const matched = new Set<string>();

		for (const message of chatState.messages) {
			if (message.type !== "tool" || message.status !== "completed") continue;
			const lower = message.name.toLowerCase();
			if (lower !== "edit" && lower !== "write") continue;
			const inp = message.input as Record<string, unknown> | undefined;
			if (!inp) continue;
			const raw =
				(typeof inp["filePath"] === "string" && inp["filePath"]) ||
				(typeof inp["file_path"] === "string" && inp["file_path"]) ||
				(typeof inp["path"] === "string" && inp["path"]) ||
				"";
			if (!raw) continue;
			const hit = matchChangedPath(raw, changedPaths, review?.directory);
			if (hit) matched.add(hit);
		}

		return Array.from(matched).map(
			(p) => byPath.get(p) ?? { path: p, status: "modified" },
		);
	});

	const activeFiles = $derived<VcsFileEntry[]>(
		activeTab === "staged"
			? stagedFiles
			: activeTab === "session"
				? sessionFileEntries
				: unstagedFiles,
	);

	const activeDiffMode = $derived<VcsDiffMode>(
		activeTab === "staged"
			? "staged"
			: activeTab === "session"
				? "session"
				: isGitRepo === false
					? "working"
					: "unstaged",
	);

	const activeDiffs = $derived<VcsDiffEntry[]>(
		diffsByMode[activeDiffMode] ?? [],
	);

	const diffByPath = $derived.by(() => {
		const map = new Map<string, VcsDiffEntry>();
		for (const d of activeDiffs) {
			map.set(d.path, d);
		}
		return map;
	});

	const stagedPathSet = $derived(new Set(stagedFiles.map((f) => f.path)));
	const unstagedPathSet = $derived(new Set(unstagedFiles.map((f) => f.path)));

	const effectiveAhead = $derived(ahead ?? review?.ahead);
	const effectiveBehind = $derived(behind ?? review?.behind);
	const canMutateGit = $derived(isGitRepo !== false);
	const canCommit = $derived(
		canMutateGit &&
			stagedFiles.length > 0 &&
			commitMessage.trim().length > 0 &&
			actionBusy === null,
	);

	// ─── Review / Worktree HTTP Helpers ────────────────────────────────────────

	async function loadReview() {
		const slug = getCurrentSlug();
		if (!slug) return;
		review = undefined;
		try {
			const response = await fetch(
				`/api/code/${encodeURIComponent(slug)}/review`,
			);
			if (!response.ok) throw new Error("Git review unavailable");
			const data = await response.json();
			if (getCurrentSlug() === slug) {
				review = data;
				gitNotice = "";
			}
		} catch {
			if (getCurrentSlug() === slug)
				gitNotice =
					"Commit and tracking information is unavailable for this checkout.";
		}
	}

	const readOnly = $derived(isCurrentSessionReadOnly());

	async function createWorktree() {
		const slug = getCurrentSlug();
		if (!slug || creatingWorktree || readOnly) return;
		creatingWorktree = true;
		try {
			const headers: Record<string, string> = {
				"X-Conduit-Workstation": "1",
			};
			if (sessionState.currentId) {
				headers["X-Conduit-Session-Id"] = sessionState.currentId;
			}
			const response = await fetch(
				`/api/code/${encodeURIComponent(slug)}/worktree`,
				{
					method: "POST",
					headers,
				},
			);
			if (!response.ok) throw new Error("Worktree creation failed");
			newWorktree = await response.json();
			confirmingWorktree = false;
			gitNotice = "";
		} catch {
			gitNotice =
				"Worktree creation could not be confirmed. Check the project list before retrying.";
		} finally {
			creatingWorktree = false;
		}
	}

	// ─── WS Subscription & Lifecycle ───────────────────────────────────────────

	function requestVcsStatus() {
		wsSend({
			type: "get_vcs",
			...(sessionState.currentId ? { sessionId: sessionState.currentId } : {}),
		});
	}

	function requestDiffForMode(mode: VcsDiffMode, path?: string) {
		diffLoading = true;
		wsSend({
			type: "get_vcs_diff",
			mode,
			...(path !== undefined ? { path } : {}),
			...(mode === "session" && sessionState.currentId
				? { sessionId: sessionState.currentId }
				: {}),
		});
	}

	$effect(() => {
		if (!visible) return;
		const unsub = onFileBrowser((rawMsg: RelayMessage) => {
			const msg = rawMsg as RelayMessage | VcsOutboundMessage;
			if (msg.type === "vcs_info") {
				const info = msg as VcsInfoMessage;
				provider = info.provider;
				branch = info.currentBranch ?? info.branch;
				branches = info.branches ?? [];
				ahead = info.ahead;
				behind = info.behind;
				isGitRepo = info.isGitRepo;
				files = info.files ?? [];
				stagedFiles = info.stagedFiles ?? [];
				unstagedFiles = info.unstagedFiles ?? info.files ?? [];
				serverSessionFiles = info.sessionFiles ?? [];
				loading = false;
			} else if (msg.type === "vcs_diff") {
				const diffMsg = msg as VcsDiffMessage;
				const modeKey: VcsDiffMode = diffMsg.mode ?? activeDiffMode;
				diffsByMode = {
					...diffsByMode,
					[modeKey]: diffMsg.diffs ?? [],
				};
				diffLoading = false;
			} else if (msg.type === "vcs_action_result") {
				const res = msg as VcsActionResultMessage;
				actionBusy = null;
				actionNotice = {
					ok: res.ok,
					text:
						res.message ??
						(res.ok ? "Git operation completed." : "Git operation failed."),
				};
				if (!res.ok) {
					showToast(actionNotice.text, { variant: "warn" });
				} else {
					if (res.action === "vcs_commit") {
						commitMessage = "";
					}
					if (res.action === "vcs_branch_switch") {
						void loadReview();
					}
					// Invalidate cached diffs and re-fetch if user is viewing diffs
					diffsByMode = {};
					if (
						showDiff ||
						Object.values(expandedFiles).some(Boolean)
					) {
						requestDiffForMode(activeDiffMode);
					}
				}
			} else if (rawMsg.type === "error") {
				loading = false;
				diffLoading = false;
				actionBusy = null;
			}
		});
		return unsub;
	});

	// Request status whenever the panel opens
	$effect(() => {
		if (visible) {
			loading = true;
			actionNotice = null;
			requestVcsStatus();
			void loadReview();
		}
	});

	// Close panel on Escape key (unless a confirm dialog is currently open)
	$effect(() => {
		if (!visible || typeof window === "undefined") return;
		const onKeydown = (e: KeyboardEvent) => {
			if (e.key === "Escape" && !e.defaultPrevented && !uiState.confirmDialog) {
				e.preventDefault();
				onClose?.();
			}
		};
		window.addEventListener("keydown", onKeydown);
		return () => window.removeEventListener("keydown", onKeydown);
	});

	// ─── UI & Git Action Handlers ──────────────────────────────────────────────

	function refresh() {
		loading = true;
		diffsByMode = {};
		actionNotice = null;
		requestVcsStatus();
		void loadReview();
		if (showDiff || Object.values(expandedFiles).some(Boolean)) {
			requestDiffForMode(activeDiffMode);
		}
	}

	function switchTab(next: VcsTab) {
		activeTab = next;
		const nextMode: VcsDiffMode =
			next === "staged"
				? "staged"
				: next === "session"
					? "session"
					: isGitRepo === false
						? "working"
						: "unstaged";
		if (showDiff && !diffsByMode[nextMode]) {
			requestDiffForMode(nextMode);
		}
	}

	function toggleShowDiff() {
		if (showDiff) {
			// Bugfix: simply collapse locally without calling refresh()
			showDiff = false;
			return;
		}
		showDiff = true;
		if (!diffsByMode[activeDiffMode]) {
			requestDiffForMode(activeDiffMode);
		}
	}

	function toggleFileInlineDiff(filePath: string) {
		const key = `${activeTab}:${filePath}`;
		const nextExpanded = !expandedFiles[key];
		expandedFiles = { ...expandedFiles, [key]: nextExpanded };
		if (nextExpanded && !diffsByMode[activeDiffMode]) {
			requestDiffForMode(activeDiffMode);
		}
	}

	function handleOpenFile(filePath: string, line?: number) {
		openFileViewer(filePath);
		wsSend({ type: "get_file_content", path: filePath });
		if (line !== undefined && typeof window !== "undefined") {
			window.dispatchEvent(
				new CustomEvent("fileviewer:scroll-to-line", {
					detail: { path: filePath, line },
				}),
			);
		}
		if (typeof window !== "undefined" && window.innerWidth < 1024) {
			onClose?.();
		}
	}

	function handleStage(filePath: string) {
		if (actionBusy) return;
		actionBusy = `stage:${filePath}`;
		actionNotice = null;
		wsSend({ type: "vcs_stage", path: filePath });
	}

	function handleStageAll() {
		if (actionBusy) return;
		actionBusy = "stage:all";
		actionNotice = null;
		wsSend({ type: "vcs_stage", all: true });
	}

	function handleUnstage(filePath: string) {
		if (actionBusy) return;
		actionBusy = `unstage:${filePath}`;
		actionNotice = null;
		wsSend({ type: "vcs_unstage", path: filePath });
	}

	function handleUnstageAll() {
		if (actionBusy) return;
		actionBusy = "unstage:all";
		actionNotice = null;
		wsSend({ type: "vcs_unstage", all: true });
	}

	async function handleDiscard(filePath: string, status: string) {
		if (actionBusy) return;
		const description =
			status === "untracked"
				? `Permanently delete untracked file "${filePath}"?`
				: `Discard uncommitted changes to "${filePath}"?`;
		const ok = await confirm(description, "Discard");
		if (!ok) return;
		actionBusy = `discard:${filePath}`;
		actionNotice = null;
		wsSend({ type: "vcs_discard", path: filePath });
	}

	function handleCommit() {
		if (!canCommit) return;
		actionBusy = "commit";
		actionNotice = null;
		wsSend({ type: "vcs_commit", message: commitMessage.trim() });
	}

	function handleBranchChange(e: Event) {
		const select = e.currentTarget as HTMLSelectElement;
		const nextBranch = select.value;
		if (!nextBranch || nextBranch === branch || actionBusy) return;
		actionBusy = `branch:${nextBranch}`;
		actionNotice = null;
		wsSend({ type: "vcs_branch_switch", branch: nextBranch });
	}

	function handleLineComment(selection: DiffLineCommentSelection) {
		const loc = selection.filename
			? selection.startLine === selection.endLine
				? `@${selection.filename}:L${selection.startLine}`
				: `@${selection.filename}:L${selection.startLine}-L${selection.endLine}`
			: selection.startLine === selection.endLine
				? `L${selection.startLine}`
				: `L${selection.startLine}-L${selection.endLine}`;
		const snippet =
			selection.lines.length > 0
				? `\n\`\`\`\n${selection.lines.join("\n")}\n\`\`\`\n`
				: "\n";
		const formattedCommentBlock = `${loc}${snippet}${selection.comment}\n`;

		window.dispatchEvent(
			new CustomEvent("conduit:composer-insert", {
				detail: {
					text: formattedCommentBlock,
					mode: selection.mode,
					source: "vcs",
					focus: true,
				},
			}),
		);

		showToast(
			selection.mode === "send"
				? `Sent comment on ${loc}`
				: `Staged comment on ${loc} in composer`,
		);

		if (typeof window !== "undefined" && window.innerWidth < 1024) {
			onClose?.();
		}
	}

	// ─── Status Badge Helpers ──────────────────────────────────────────────────

	function statusLabel(status: string): string {
		switch (status) {
			case "added":
				return "A";
			case "deleted":
				return "D";
			case "renamed":
				return "R";
			case "copied":
				return "C";
			case "untracked":
			case "?":
			case "??":
				return "U";
			case "unmerged":
				return "!";
			default:
				return "M";
		}
	}

	let dialogEl: HTMLDialogElement | undefined = $state();
	let previouslyFocused: HTMLElement | null = null;

	$effect(() => {
		const el = dialogEl;
		if (!el) return;
		if (visible) {
			if (!el.open) {
				previouslyFocused =
					document.activeElement instanceof HTMLElement
						? document.activeElement
						: null;
				if (typeof el.showModal === "function") {
					el.showModal();
				} else {
					el.setAttribute("open", "");
				}
			}
		} else if (el.open) {
			if (typeof el.close === "function") {
				el.close();
			} else {
				el.removeAttribute("open");
			}
			previouslyFocused?.focus();
			previouslyFocused = null;
		}
	});

	function handleDialogCancel(e: Event) {
		e.preventDefault();
		if (uiState.confirmDialog) return;
		onClose?.();
	}

	function handleBackdropClick(e: MouseEvent) {
		if (e.target === dialogEl && !uiState.confirmDialog) {
			onClose?.();
		}
	}

	function handleDialogKeydown(e: KeyboardEvent) {
		if (e.defaultPrevented || uiState.confirmDialog) return;
		if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			onClose?.();
		}
	}

	function statusColor(status: string): string {
		switch (status) {
			case "added":
				return "text-success";
			case "deleted":
			case "unmerged":
				return "text-error";
			case "untracked":
			case "?":
			case "??":
				return "text-text-muted";
			default:
				return "text-accent";
		}
	}
</script>

{#if visible}
	<!-- Native top-layer slide-over dialog -->
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
	<dialog
		bind:this={dialogEl}
		aria-modal="true"
		aria-label="Source Control"
		oncancel={handleDialogCancel}
		onkeydown={handleDialogKeydown}
		onclick={handleBackdropClick}
		class="glass-dialog fixed inset-y-0 right-0 left-auto m-0 h-dvh max-h-none w-full max-w-[640px] overflow-hidden rounded-none border-y-0 border-r-0 p-0"
		data-testid="vcs-panel"
	>
		<div class="flex h-full w-full flex-col">
		<!-- Header -->
		<div
			class="flex items-center gap-2 px-4 py-2.5 border-b border-border-subtle shrink-0 min-h-[44px]"
			style="padding-top: calc(env(safe-area-inset-top, 0px) + 0.625rem); padding-left: calc(env(safe-area-inset-left, 0px) + 1rem); padding-right: calc(env(safe-area-inset-right, 0px) + 1rem);"
		>
			<Icon name="git-fork" size={16} />
			<span class="flex-1 font-brand font-semibold text-text truncate">
				Source Control
				{#if branch}<span class="text-text-dimmer font-normal">· {branch}</span>{/if}
			</span>
			{#if effectiveAhead !== undefined || effectiveBehind !== undefined}
				<span class="font-mono text-[11px] text-text-muted shrink-0">
					{#if effectiveAhead}↑{effectiveAhead}{/if}{#if effectiveAhead && effectiveBehind}{" "}{/if}{#if effectiveBehind}↓{effectiveBehind}{/if}
				</span>
			{/if}
			<button
				type="button"
				class="flex items-center justify-center w-7 h-7 max-md:min-w-[44px] max-md:min-h-[44px] rounded-md border-none bg-transparent text-text-muted cursor-pointer transition-[background,color] duration-150 hover:bg-[rgba(var(--overlay-rgb),0.04)] hover:text-text"
				title="Refresh"
				aria-label="Refresh VCS"
				onclick={refresh}
			>
				<Icon name="refresh-cw" size={16} />
			</button>
			<button
				type="button"
				class="flex items-center justify-center w-7 h-7 max-md:min-w-[44px] max-md:min-h-[44px] rounded-md border-none bg-transparent text-text-muted cursor-pointer transition-[background,color] duration-150 hover:bg-[rgba(var(--overlay-rgb),0.04)] hover:text-text"
				title="Close"
				aria-label="Close VCS panel"
				onclick={onClose}
			>
				<Icon name="x" size={16} />
			</button>
		</div>

		<!-- Branch Switcher & Action Feedback -->
		{#if canMutateGit && (branches.length > 0 || actionNotice)}
			<div class="px-4 py-2 border-b border-border-subtle space-y-2 shrink-0">
				{#if branches.length > 0}
					<div class="flex items-center gap-2">
						<label for="vcs-branch-select" class="text-xs text-text-dimmer shrink-0">
							Branch
						</label>
						<select
							id="vcs-branch-select"
							class="flex-1 min-w-0 rounded-md border border-border bg-bg px-2 py-1 max-md:min-h-[44px] text-[16px] md:text-xs font-mono text-text focus:outline-none focus:border-accent disabled:opacity-50"
							value={branch ?? ""}
							disabled={actionBusy !== null}
							onchange={handleBranchChange}
							data-testid="vcs-branch-select"
						>
							{#each branches as b (b.name)}
								<option value={b.name}>
									{b.name}{b.upstream ? ` → ${b.upstream}` : ""}
								</option>
							{/each}
						</select>
					</div>
				{/if}

				{#if actionNotice}
					<div
						role="status"
						class={"text-xs px-2.5 py-1.5 rounded-md border " + (actionNotice.ok ? "bg-success/10 border-success/30 text-success" : "bg-error/10 border-error/30 text-error")}
						data-testid="vcs-action-notice"
					>
						{actionNotice.text}
					</div>
				{/if}
			</div>
		{/if}

		<!-- Tabs: Unstaged / Staged / Session -->
		<div
			class="flex items-center gap-1 px-3 pt-2 border-b border-border-subtle shrink-0"
			role="tablist"
			aria-label="VCS change views"
		>
			<button
				type="button"
				role="tab"
				aria-selected={activeTab === "unstaged"}
				data-testid="vcs-tab-unstaged"
				class={"inline-flex items-center gap-1.5 px-3 py-1.5 max-md:min-h-[44px] text-xs font-medium border-b-2 transition-colors cursor-pointer bg-transparent " + (activeTab === "unstaged" ? "border-accent text-text" : "border-transparent text-text-dimmer hover:text-text")}
				onclick={() => switchTab("unstaged")}
			>
				<span>Unstaged</span>
				<span class="px-1.5 py-0.5 rounded-full bg-[rgba(var(--overlay-rgb),0.06)] font-mono text-[11px]">
					{unstagedFiles.length}
				</span>
			</button>
			<button
				type="button"
				role="tab"
				aria-selected={activeTab === "staged"}
				data-testid="vcs-tab-staged"
				class={"inline-flex items-center gap-1.5 px-3 py-1.5 max-md:min-h-[44px] text-xs font-medium border-b-2 transition-colors cursor-pointer bg-transparent " + (activeTab === "staged" ? "border-accent text-text" : "border-transparent text-text-dimmer hover:text-text")}
				onclick={() => switchTab("staged")}
			>
				<span>Staged</span>
				<span class="px-1.5 py-0.5 rounded-full bg-[rgba(var(--overlay-rgb),0.06)] font-mono text-[11px]">
					{stagedFiles.length}
				</span>
			</button>
			<button
				type="button"
				role="tab"
				aria-selected={activeTab === "session"}
				data-testid="vcs-tab-session"
				class={"inline-flex items-center gap-1.5 px-3 py-1.5 max-md:min-h-[44px] text-xs font-medium border-b-2 transition-colors cursor-pointer bg-transparent " + (activeTab === "session" ? "border-accent text-text" : "border-transparent text-text-dimmer hover:text-text")}
				onclick={() => switchTab("session")}
			>
				<span>Session</span>
				<span class="px-1.5 py-0.5 rounded-full bg-[rgba(var(--overlay-rgb),0.06)] font-mono text-[11px]">
					{sessionFileEntries.length}
				</span>
			</button>
		</div>

		<!-- Scrollable Body -->
		<div
			class="flex-1 overflow-y-auto px-3 py-2 space-y-3"
			style="padding-bottom: calc(env(safe-area-inset-bottom, 0px) + 0.75rem); padding-left: calc(env(safe-area-inset-left, 0px) + 0.75rem); padding-right: calc(env(safe-area-inset-right, 0px) + 0.75rem);"
		>
			<!-- Commit Box (when git repo) -->
			{#if canMutateGit}
				<section class="rounded-lg border border-border-subtle bg-bg/50 p-2.5 space-y-2">
					<textarea
						class="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-[16px] md:text-xs text-text placeholder:text-text-dimmer resize-y min-h-[56px] focus:outline-none focus:border-accent"
						placeholder={stagedFiles.length > 0 ? `Commit message for ${stagedFiles.length} staged file${stagedFiles.length === 1 ? "" : "s"}…` : "Stage changes to commit…"}
						bind:value={commitMessage}
						data-testid="vcs-commit-input"
						onkeydown={(e) => {
							if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && canCommit) {
								e.preventDefault();
								handleCommit();
							}
						}}
					></textarea>
					<div class="flex items-center justify-between gap-2">
						<span class="text-[11px] text-text-dimmer">
							{stagedFiles.length} staged · {unstagedFiles.length} unstaged
						</span>
						<button
							type="button"
							class="inline-flex items-center gap-1.5 px-3 py-1.5 max-md:min-h-[44px] rounded-md border border-accent/40 bg-accent/15 text-xs font-medium text-accent hover:bg-accent/25 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
							disabled={!canCommit}
							data-testid="vcs-commit-btn"
							onclick={handleCommit}
						>
							<Icon name="check" size={13} />
							<span>{actionBusy === "commit" ? "Committing…" : "Commit"}</span>
						</button>
					</div>
				</section>
			{/if}

			<!-- File List Section -->
			{#if loading && files.length === 0}
				<div class="flex items-center justify-center py-10 text-text-dimmer text-sm">
					<Icon name="loader-circle" size={16} class="shrink-0 icon-spin-inline text-accent" />
					<span class="ml-2">Loading…</span>
				</div>
			{:else if activeFiles.length === 0}
				<div class="text-center py-8 text-text-dimmer text-sm">
					{#if activeTab === "staged"}
						No staged changes
					{:else if activeTab === "session"}
						No files changed in this session
					{:else if files.length === 0}
						Working tree clean
					{:else}
						No unstaged changes
					{/if}
				</div>
			{:else}
				<div class="flex items-center justify-between gap-2 px-1">
					<span class="text-xs text-text-dimmer">
						{activeFiles.length} file{activeFiles.length === 1 ? "" : "s"}
					</span>
					<div class="flex items-center gap-1.5">
						{#if canMutateGit && activeTab === "unstaged" && unstagedFiles.length > 0}
							<button
								type="button"
								class="inline-flex items-center gap-1 px-2 py-1 max-md:min-h-[44px] rounded border border-border-subtle bg-transparent text-xs text-text-secondary hover:text-text hover:bg-[rgba(var(--overlay-rgb),0.04)] cursor-pointer disabled:opacity-40"
								disabled={actionBusy !== null}
								data-testid="vcs-stage-all-btn"
								onclick={handleStageAll}
							>
								<Icon name="plus" size={12} />
								<span>Stage all</span>
							</button>
						{/if}
						{#if canMutateGit && activeTab === "staged" && stagedFiles.length > 0}
							<button
								type="button"
								class="inline-flex items-center gap-1 px-2 py-1 max-md:min-h-[44px] rounded border border-border-subtle bg-transparent text-xs text-text-secondary hover:text-text hover:bg-[rgba(var(--overlay-rgb),0.04)] cursor-pointer disabled:opacity-40"
								disabled={actionBusy !== null}
								data-testid="vcs-unstage-all-btn"
								onclick={handleUnstageAll}
							>
								<Icon name="minus" size={12} />
								<span>Unstage all</span>
							</button>
						{/if}
					</div>
				</div>

				<ul class="flex flex-col gap-1">
					{#each activeFiles as f (`${activeTab}:${f.path}`)}
						{@const rowKey = `${activeTab}:${f.path}`}
						{@const isExpanded = Boolean(expandedFiles[rowKey])}
						{@const fileDiff = diffByPath.get(f.path)}
						<li class="rounded-md border border-transparent hover:border-border-subtle/60">
							<div class="flex items-center gap-1 px-1.5 py-1 rounded-md hover:bg-[rgba(var(--overlay-rgb),0.04)]">
								<button
									type="button"
									class="flex-1 min-w-0 flex items-center gap-2 py-0.5 max-md:min-h-[44px] bg-transparent border-none text-left cursor-pointer"
									onclick={() => toggleFileInlineDiff(f.path)}
								>
									<span class="text-text-dimmer shrink-0">
										<Icon name={isExpanded ? "chevron-down" : "chevron-right"} size={13} />
									</span>
									<span class="w-4 text-center font-mono text-xs shrink-0 {statusColor(f.status)}">
										{statusLabel(f.status)}
									</span>
									<span class="flex-1 font-mono text-xs text-text-secondary truncate" title={f.path}>
										{f.path}
									</span>
									{#if f.additions != null || f.deletions != null}
										<span class="font-mono text-[11px] text-success shrink-0">+{f.additions ?? 0}</span>
										<span class="font-mono text-[11px] text-error shrink-0">-{f.deletions ?? 0}</span>
									{/if}
								</button>

								<!-- Row actions (sibling buttons — never nested) -->
								<div class="flex items-center gap-0.5 shrink-0">
									<button
										type="button"
										class="flex items-center justify-center w-7 h-7 max-md:min-w-[44px] max-md:min-h-[44px] rounded border-none bg-transparent text-text-dimmer hover:text-accent hover:bg-[rgba(var(--overlay-rgb),0.05)] cursor-pointer"
										title="Open file"
										aria-label="Open {f.path}"
										onclick={() => handleOpenFile(f.path)}
									>
										<Icon name="external-link" size={13} />
									</button>

									{#if canMutateGit && (activeTab === "unstaged" || (activeTab === "session" && unstagedPathSet.has(f.path)))}
										<button
											type="button"
											class="flex items-center justify-center w-7 h-7 max-md:min-w-[44px] max-md:min-h-[44px] rounded border-none bg-transparent text-text-dimmer hover:text-success hover:bg-success/10 cursor-pointer disabled:opacity-40"
											title="Stage file"
											aria-label="Stage {f.path}"
											disabled={actionBusy !== null}
											onclick={() => handleStage(f.path)}
										>
											<Icon name="plus" size={14} />
										</button>
										<button
											type="button"
											class="flex items-center justify-center w-7 h-7 max-md:min-w-[44px] max-md:min-h-[44px] rounded border-none bg-transparent text-text-dimmer hover:text-error hover:bg-error/10 cursor-pointer disabled:opacity-40"
											title={f.status === "untracked" ? "Delete untracked file" : "Discard changes"}
											aria-label="Discard {f.path}"
											disabled={actionBusy !== null}
											onclick={() => handleDiscard(f.path, f.status)}
										>
											<Icon name={f.status === "untracked" ? "trash-2" : "undo"} size={13} />
										</button>
									{/if}

									{#if canMutateGit && (activeTab === "staged" || (activeTab === "session" && stagedPathSet.has(f.path)))}
										<button
											type="button"
											class="flex items-center justify-center w-7 h-7 max-md:min-w-[44px] max-md:min-h-[44px] rounded border-none bg-transparent text-text-dimmer hover:text-amber-300 hover:bg-amber-500/10 cursor-pointer disabled:opacity-40"
											title="Unstage file"
											aria-label="Unstage {f.path}"
											disabled={actionBusy !== null}
											onclick={() => handleUnstage(f.path)}
										>
											<Icon name="minus" size={14} />
										</button>
									{/if}
								</div>
							</div>

							<!-- Inline file diff -->
							{#if isExpanded}
								<div class="px-1 pb-2 pt-1">
									{#if diffLoading && !fileDiff}
										<div class="flex items-center justify-center py-4 text-text-dimmer text-xs">
											<Icon name="loader-circle" size={14} class="shrink-0 icon-spin-inline text-accent" />
											<span class="ml-2">Loading diff…</span>
										</div>
									{:else if fileDiff}
										<DiffView
											patch={fileDiff.diff}
											filename={fileDiff.path}
											onOpenFile={handleOpenFile}
											onLineComment={handleLineComment}
										/>
									{:else}
										<div class="text-xs text-text-dimmer px-2 py-2 bg-code-bg rounded border border-border-subtle">
											No inline diff available for {f.path}.
										</div>
									{/if}
								</div>
							{/if}
						</li>
					{/each}
				</ul>

				<!-- Toggle all diffs for active tab -->
				<button
					type="button"
					class="w-full py-1.5 px-3 max-md:min-h-[44px] rounded-lg text-xs font-medium border cursor-pointer transition-colors duration-100 font-brand bg-transparent text-text-dimmer border-border-subtle hover:bg-[rgba(var(--overlay-rgb),0.04)] hover:text-text"
					data-testid="vcs-toggle-diff-btn"
					onclick={toggleShowDiff}
				>
					{showDiff ? "Hide diff" : "Show all diffs"}
				</button>

				{#if showDiff}
					{#if diffLoading}
						<div class="flex items-center justify-center py-6 text-text-dimmer text-sm">
							<Icon name="loader-circle" size={16} class="shrink-0 icon-spin-inline text-accent" />
							<span class="ml-2">Loading diff…</span>
						</div>
					{:else if activeDiffs.length === 0}
						<div class="text-center py-6 text-text-dimmer text-sm">No diff</div>
					{:else}
						{@const collapseByDefault = activeDiffs.length > 3}
						<div class="space-y-2">
							{#each activeDiffs as d (d.path)}
								{@const diffKey = `${activeDiffMode}:${d.path}`}
								{@const isOpen = collapseByDefault ? Boolean(expandedAllDiffFiles[diffKey]) : (expandedAllDiffFiles[diffKey] ?? true)}
								{#if collapseByDefault}
									<div class="rounded-lg border border-border-subtle bg-bg/50 overflow-hidden">
										<button
											type="button"
											class="w-full min-h-[44px] sm:min-h-[36px] px-3 py-1.5 flex items-center gap-2 text-left bg-transparent border-none text-text cursor-pointer hover:bg-[rgba(var(--overlay-rgb),0.04)]"
											aria-expanded={isOpen}
											onclick={() => {
												expandedAllDiffFiles = {
													...expandedAllDiffFiles,
													[diffKey]: !isOpen,
												};
											}}
										>
											<Icon name={isOpen ? "chevron-down" : "chevron-right"} size={14} class="text-text-dimmer shrink-0" />
											<span class="font-mono text-xs truncate flex-1">{d.path}</span>
											<span class="text-[11px] text-text-dimmer shrink-0">
												{isOpen ? "Hide" : "Show diff"}
											</span>
										</button>
										{#if isOpen}
											<div class="p-1 border-t border-border-subtle">
												<DiffView
													patch={d.diff}
													filename={d.path}
													onOpenFile={handleOpenFile}
													onLineComment={handleLineComment}
												/>
											</div>
										{/if}
									</div>
								{:else}
									<DiffView
										patch={d.diff}
										filename={d.path}
										onOpenFile={handleOpenFile}
										onLineComment={handleLineComment}
									/>
								{/if}
							{/each}
						</div>
					{/if}
				{/if}
			{/if}

			<!-- Review run / Worktree Details -->
			<details open class="rounded-lg border border-border-subtle bg-bg/40 px-3 py-2 text-xs">
				<summary class="cursor-pointer font-medium text-text-secondary select-none">
					Run &amp; Worktree Info
					{#if provider}<span class="text-text-dimmer font-normal">· {provider}</span>{/if}
				</summary>
				<div class="mt-2 space-y-2 text-sm">
					{#if review}
						<p class="break-words text-xs">
							<strong>{review.branch || "Detached HEAD"}</strong> · <code>{review.head.slice(0, 8)}</code> · {review.subject}
						</p>
						<p class="text-xs text-text-muted">
							{review.upstream && review.ahead !== undefined
								? `${review.ahead} ahead, ${review.behind} behind ${review.upstream} (last fetched)`
								: "No upstream comparison available."}
						</p>
						{#if review.base}
							<details>
								<summary class="text-xs cursor-pointer">Files changed since worktree creation</summary>
								<pre class="mt-1 max-h-24 overflow-auto whitespace-pre-wrap text-xs">{review.changed || "No tracked changes."}</pre>
							</details>
							<p class="text-xs text-text-muted">
								Base {review.base.slice(0, 8)}. Includes tracked changes by anyone using this worktree.
							</p>
						{:else}
							<p class="text-xs text-text-muted">
								Shared checkout. Git changes may come from other sessions or earlier work.
							</p>
						{/if}
					{/if}
					<p class="text-xs text-text-muted">
						{pending
							? `${pending} pending approvals or questions in this session`
							: "No pending approvals or questions in this session."}
					</p>
					<details>
						<summary class="text-xs cursor-pointer">Test and check commands in this session</summary>
						{#each checkCommands as check (check.id)}
							<p class="mt-1 break-words text-xs">
								<strong>{check.status}</strong> · <code>{check.command}</code>
							</p>
						{:else}
							<p class="mt-1 text-xs text-text-muted">
								No recognized test or check commands in the loaded messages.
							</p>
						{/each}
					</details>
					{#if gitNotice}<p role="status" class="text-xs text-text-muted">{gitNotice}</p>{/if}
					{#if newWorktree}
						<p class="break-all text-xs">{newWorktree.branch} · {newWorktree.directory}</p>
						<a
							class="inline-flex min-h-[44px] items-center underline text-xs"
							href={`/p/${encodeURIComponent(newWorktree.slug)}/`}
						>
							Open worktree and start a session
						</a>
					{:else if confirmingWorktree && !readOnly}
						<p class="text-xs text-text-muted">
							Create a new branch and worktree from the current commit. Existing checkout changes stay in place.
						</p>
						<button
							type="button"
							class="min-h-[44px] underline text-xs bg-transparent border-none text-text cursor-pointer disabled:opacity-50"
							disabled={creatingWorktree || readOnly}
							onclick={createWorktree}
						>
							{creatingWorktree ? "Creating…" : "Create worktree"}
						</button>
						<button
							type="button"
							class="ms-3 min-h-[44px] underline text-xs bg-transparent border-none text-text-muted cursor-pointer"
							disabled={creatingWorktree}
							onclick={() => { confirmingWorktree = false; }}
						>
							Cancel
						</button>
					{:else}
						<button
							type="button"
							class="min-h-[44px] underline text-xs bg-transparent border-none text-text cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed disabled:no-underline"
							disabled={readOnly}
							title={readOnly ? "Disable Read-Only mode to create a new worktree" : undefined}
							onclick={() => { confirmingWorktree = true; }}
						>
							Start in a new worktree
						</button>
						{#if readOnly}
							<p class="text-xs text-text-muted">
								Disabled while Read-Only mode is active.
							</p>
						{/if}
					{/if}
				</div>
			</details>
		</div>
		</div>
	</dialog>
{/if}
