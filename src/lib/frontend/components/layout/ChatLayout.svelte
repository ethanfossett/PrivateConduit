<!-- ─── Chat Layout ─────────────────────────────────────────────────────────── -->
<!-- Main layout for the /p/:slug/ route: Sidebar + Header + Messages + Input. -->
<!-- Lazy-loads heavy workspace drawers/modals (Terminal/xterm, FileViewer,    -->
<!-- VCS, Settings, Debug, QR) on demand to keep initial load fast.            -->

<script lang="ts">
	import { type Component, onDestroy, untrack } from "svelte";
	import Header from "./Header.svelte";
	import Sidebar from "./Sidebar.svelte";
	import InputArea from "../input/InputArea.svelte";
	import DisplayRecovery from "../shared/DisplayRecovery.svelte";
	import { recordDisplayError } from "../../utils/display-error.js";
	import { observeVisualViewportHeight } from "../../utils/viewport-keyboard.svelte.js";
	import MessageList from "../chat/MessageList.svelte";
	import ConnectOverlay from "../overlays/ConnectOverlay.svelte";
	import Banners from "../overlays/Banners.svelte";
	import ImageLightbox from "../overlays/ImageLightbox.svelte";
	import SystemPromptModal from "../overlays/SystemPromptModal.svelte";
	import TodoOverlay from "../todo/TodoOverlay.svelte";
	import FuzzyFileFinder from "../file/FuzzyFileFinder.svelte";
	import {
		uiState,
		closeFileViewer,
		resetProjectUI,
		setSidebarWidth,
		setFileViewerWidth,
		SIDEBAR_MIN_WIDTH,
		SIDEBAR_MAX_WIDTH,
		FILE_VIEWER_MIN_WIDTH,
		FILE_VIEWER_MAX_WIDTH,
	} from "../../stores/ui.svelte.js";
	import {
		connect,
		disconnect,
		onConnect,
		onNavigateToSession,
		clearNavigateToSession,
		initSWNavigationListener,
		wsSend,
		getIsConnected,
	} from "../../stores/ws.svelte.js";
	import { chatHandoff, clearChatHandoff, recordChatHandoffRequest } from "../../stores/chat-handoff.svelte.js";
	import { getCurrentSessionId, slugState } from "../../stores/router.svelte.js";
	import { clearMessages } from "../../stores/chat.svelte.js";
	import { terminalState, destroyAll } from "../../stores/terminal.svelte.js";
	import {
		sessionState,
		clearSessionState,
		switchToSession,
		sessionCreation,
		sendNewSession,
		resetSessionCreation,
	} from "../../stores/session.svelte.js";
	import { clearAllPermissions } from "../../stores/permissions.svelte.js";
	import { clearDiscoveryState } from "../../stores/discovery.svelte.js";
	import { todoState, clearTodoState } from "../../stores/todo.svelte.js";
	import { requestFileTree, clearFileTreeState } from "../../stores/file-tree.svelte.js";
	import { clearReferenceState, requestReferences } from "../../stores/reference.svelte.js";
	import { clearMcpState } from "../../stores/mcp.svelte.js";
	import { clearPluginState } from "../../stores/plugin.svelte.js";
	import { clearIntegrationState } from "../../stores/integration.svelte.js";
	import { clearCredentialState } from "../../stores/credentials.svelte.js";
	import { clearServerInfoState } from "../../stores/server-info.svelte.js";
	import { clearInboxState } from "../../stores/inbox.svelte.js";
	import { featureFlags, initFeatureFlags, toggleFeature } from "../../stores/feature-flags.svelte.js";
	import { fetchCurrentVersion } from "../../stores/version.svelte.js";

	// ─── Lazy-loaded heavy drawers & modals (C5 bundle splitting) ─────────────

	let TerminalPanelComp = $state.raw<Component<{
		onTabBarTouchStart?: (e: TouchEvent) => void;
		maximized?: boolean;
	}> | null>(null);
	let FileViewerComp = $state.raw<Component<{
		visible?: boolean;
		onClose?: () => void;
	}> | null>(null);
	let VcsPanelComp = $state.raw<Component<{
		visible?: boolean;
		onClose?: () => void;
	}> | null>(null);
	let SettingsPanelComp = $state.raw<Component<{
		visible: boolean;
		initialTab?: string;
		onClose?: () => void;
	}> | null>(null);
	let DebugPanelComp = $state.raw<Component<{
		visible: boolean;
		onClose?: () => void;
	}> | null>(null);
	let QrModalComp = $state.raw<Component<{
		visible: boolean;
		onClose?: () => void;
	}> | null>(null);

	// ─── Layout classes ────────────────────────────────────────────────────────

	const layoutClass = $derived.by(() => {
		let cls = "flex h-dvh";
		if (uiState.sidebarCollapsed) cls += " sidebar-collapsed";
		return cls;
	});

	// ─── Local state ──────────────────────────────────────────────────────────

	let qrVisible = $state(false);
	let systemPromptVisible = $state(false);
	let settingsVisible = $state(false);
	let settingsInitialTab = $state("notifications");
	let debugPanelVisible = $state(false);
	let vcsPanelVisible = $state(false);
	let fuzzyFinderVisible = $state(false);
	const handoff = $derived(chatHandoff.pending?.project === slugState.current ? chatHandoff.pending : null);

	// Trigger dynamic imports on first open
	$effect(() => {
		if (terminalState.panelOpen && !TerminalPanelComp) {
			void import("../terminal/TerminalPanel.svelte").then((m) => {
				TerminalPanelComp = m.default;
			});
		}
	});
	$effect(() => {
		if (uiState.fileViewerOpen && !FileViewerComp) {
			void import("../file/FileViewer.svelte").then((m) => {
				FileViewerComp = m.default;
			});
		}
	});
	$effect(() => {
		if (vcsPanelVisible && !VcsPanelComp) {
			void import("../file/VcsPanel.svelte").then((m) => {
				VcsPanelComp = m.default;
			});
		}
	});
	$effect(() => {
		if (settingsVisible && !SettingsPanelComp) {
			void import("../overlays/SettingsPanel.svelte").then((m) => {
				SettingsPanelComp = m.default;
			});
		}
	});
	$effect(() => {
		if (featureFlags.debug && !DebugPanelComp) {
			void import("../debug/DebugPanel.svelte").then((m) => {
				DebugPanelComp = m.default;
			});
		}
	});
	$effect(() => {
		if (qrVisible && !QrModalComp) {
			void import("../overlays/QrModal.svelte").then((m) => {
				QrModalComp = m.default;
			});
		}
	});

	function createHandoffSession() {
		if (!handoff || !getIsConnected()) return;
		if (sessionCreation.value.phase === "error") {
			resetSessionCreation();
		}
		const requestId = sendNewSession(wsSend);
		if (requestId) recordChatHandoffRequest(handoff.project, requestId);
	}

	// ─── Resize & drag cleanup registry (H19: no stuck select-none or leaks) ──

	let activeDragCleanup: (() => void) | null = null;

	function registerActiveDrag(cleanup: () => void): void {
		activeDragCleanup?.();
		activeDragCleanup = cleanup;
	}

	onDestroy(() => {
		activeDragCleanup?.();
		activeDragCleanup = null;
	});

	// ─── Terminal resize state ─────────────────────────────────────────────

	const TERMINAL_MIN_HEIGHT = 100;
	const TERMINAL_MAX_RATIO = 0.7; // 70% of parent height
	const TERMINAL_DEFAULT_HEIGHT = 300;
	const TERMINAL_STORAGE_KEY = "terminal-panel-height";

	let terminalHeight = $state(
		Number(
			typeof localStorage !== "undefined" &&
				localStorage.getItem(TERMINAL_STORAGE_KEY),
		) || TERMINAL_DEFAULT_HEIGHT,
	);
	let isResizing = $state(false);
	let mobileMaximized = $state(false);
	/** Visual viewport height — tracks keyboard show/hide on mobile portrait & landscape. */
	let vvHeight = $state<number | null>(null);
	let appEl: HTMLDivElement | undefined = $state(undefined);

	// ─── Sidebar resize state ─────────────────────────────────────────────

	let isSidebarResizing = $state(false);

	// ─── File viewer resize state ─────────────────────────────────────────

	let isFileViewerResizing = $state(false);
	let layoutEl: HTMLDivElement | undefined = $state(undefined);

	function handleFileViewerResizeStart(e: PointerEvent) {
		e.preventDefault();
		const target = e.currentTarget as HTMLElement | null;
		const pointerId = e.pointerId;
		target?.setPointerCapture?.(pointerId);
		isFileViewerResizing = true;
		const layoutWidth = layoutEl?.clientWidth ?? window.innerWidth;

		function onMove(ev: PointerEvent) {
			if (ev.pointerId !== pointerId) return;
			const viewerWidth = layoutWidth - ev.clientX;
			const percent = (viewerWidth / layoutWidth) * 100;
			setFileViewerWidth(
				Math.max(
					FILE_VIEWER_MIN_WIDTH,
					Math.min(FILE_VIEWER_MAX_WIDTH, percent),
				),
			);
		}

		function cleanup() {
			isFileViewerResizing = false;
			target?.releasePointerCapture?.(pointerId);
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onEnd);
			window.removeEventListener("pointercancel", onEnd);
			if (activeDragCleanup === cleanup) activeDragCleanup = null;
		}

		function onEnd(ev: PointerEvent) {
			if (ev.pointerId !== pointerId) return;
			cleanup();
		}

		registerActiveDrag(cleanup);
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onEnd);
		window.addEventListener("pointercancel", onEnd);
	}

	function handleSidebarResizeStart(e: PointerEvent) {
		if (uiState.sidebarCollapsed) return;
		e.preventDefault();
		const target = e.currentTarget as HTMLElement | null;
		const pointerId = e.pointerId;
		target?.setPointerCapture?.(pointerId);
		isSidebarResizing = true;
		const startX = e.clientX;
		const startW = uiState.sidebarWidth;

		function onMove(ev: PointerEvent) {
			if (ev.pointerId !== pointerId) return;
			const delta = ev.clientX - startX;
			const newW = Math.max(
				SIDEBAR_MIN_WIDTH,
				Math.min(SIDEBAR_MAX_WIDTH, startW + delta),
			);
			setSidebarWidth(newW);
		}

		function cleanup() {
			isSidebarResizing = false;
			target?.releasePointerCapture?.(pointerId);
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onEnd);
			window.removeEventListener("pointercancel", onEnd);
			if (activeDragCleanup === cleanup) activeDragCleanup = null;
		}

		function onEnd(ev: PointerEvent) {
			if (ev.pointerId !== pointerId) return;
			cleanup();
		}

		registerActiveDrag(cleanup);
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onEnd);
		window.addEventListener("pointercancel", onEnd);
	}

	function handleResizeStart(e: PointerEvent) {
		e.preventDefault();
		const target = e.currentTarget as HTMLElement | null;
		const pointerId = e.pointerId;
		target?.setPointerCapture?.(pointerId);
		isResizing = true;
		const startY = e.clientY;
		const startH = terminalHeight;
		const maxH = appEl
			? appEl.clientHeight * TERMINAL_MAX_RATIO
			: window.innerHeight * TERMINAL_MAX_RATIO;

		function onMove(ev: PointerEvent) {
			if (ev.pointerId !== pointerId) return;
			const delta = startY - ev.clientY;
			const newH = Math.max(
				TERMINAL_MIN_HEIGHT,
				Math.min(maxH, startH + delta),
			);
			terminalHeight = newH;
		}

		function cleanup() {
			isResizing = false;
			target?.releasePointerCapture?.(pointerId);
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onEnd);
			window.removeEventListener("pointercancel", onEnd);
			if (activeDragCleanup === cleanup) activeDragCleanup = null;
			try {
				localStorage.setItem(
					TERMINAL_STORAGE_KEY,
					String(Math.round(terminalHeight)),
				);
			} catch {
				/* ignore */
			}
		}

		function onEnd(ev: PointerEvent) {
			if (ev.pointerId !== pointerId) return;
			cleanup();
		}

		registerActiveDrag(cleanup);
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onEnd);
		window.addEventListener("pointercancel", onEnd);
	}

	/**
	 * Touch-drag handler for the terminal tab bar (bottom-sheet pattern).
	 * Uses a movement threshold so taps on tabs/buttons still fire normally.
	 * Always cleans up on touchend, touchcancel, and component destroy.
	 */
	function handleTabBarTouchStart(e: TouchEvent) {
		const startY = e.touches[0]?.clientY ?? 0;
		const startH = terminalHeight;
		const threshold = 8; // px before treating as a drag
		let isDragging = false;
		const maxH = appEl
			? appEl.clientHeight * TERMINAL_MAX_RATIO
			: window.innerHeight * TERMINAL_MAX_RATIO;

		function onMove(ev: TouchEvent) {
			const clientY = ev.touches[0]?.clientY ?? 0;
			const delta = startY - clientY;

			if (!isDragging && Math.abs(delta) < threshold) return;

			if (!isDragging) {
				isDragging = true;
				isResizing = true;
			}

			ev.preventDefault(); // prevent scroll once dragging

			if (mobileMaximized) {
				if (delta < -threshold) {
					mobileMaximized = false;
					terminalHeight = TERMINAL_DEFAULT_HEIGHT;
				}
			} else {
				const newH = Math.max(
					TERMINAL_MIN_HEIGHT,
					Math.min(maxH, startH + delta),
				);
				terminalHeight = newH;
			}
		}

		function cleanup() {
			document.removeEventListener("touchmove", onMove);
			document.removeEventListener("touchend", cleanup);
			document.removeEventListener("touchcancel", cleanup);
			if (activeDragCleanup === cleanup) activeDragCleanup = null;
			if (isDragging) {
				isResizing = false;
				if (!mobileMaximized) {
					try {
						localStorage.setItem(
							TERMINAL_STORAGE_KEY,
							String(Math.round(terminalHeight)),
						);
					} catch {
						/* ignore */
					}
				}
			}
		}

		registerActiveDrag(cleanup);
		document.addEventListener("touchmove", onMove, { passive: false });
		document.addEventListener("touchend", cleanup);
		document.addEventListener("touchcancel", cleanup);
	}

	// ─── Todo items (from reactive todo store, updated by SSE + tool results) ──

	const todoItems = $derived(todoState.items);

	// ─── Handlers ──────────────────────────────────────────────────────────────

	function handleQrClose() {
		qrVisible = false;
	}

	// ─── Lifecycle: WebSocket connection ───────────────────────────────────────

	$effect(() => {
		// Read slug from slugState — this ONLY changes when the project slug changes,
		// not on session-within-project changes.
		const slug = slugState.current;
		if (!slug) return;

		untrack(() => {
			clearMessages();
			clearSessionState();
			clearAllPermissions();
			destroyAll();
			clearDiscoveryState();
			clearTodoState();
			clearFileTreeState();
			clearReferenceState();
			// Reset all 6 auxiliary project stores on project switch (H17)
			clearMcpState();
			clearPluginState();
			clearIntegrationState();
			clearCredentialState();
			clearServerInfoState();
			clearInboxState();
			resetProjectUI();

			onNavigateToSession((sessionId) => {
				switchToSession(sessionId, wsSend);
			});

			initSWNavigationListener();

			onConnect(() => {
				fetchCurrentVersion();
				wsSend({ type: "list_sessions" });
				wsSend({ type: "get_agents" });
				wsSend({ type: "get_models" });
				wsSend({ type: "get_commands" });
				wsSend({ type: "get_skills" });
				wsSend({ type: "get_projects" });
				requestFileTree();
				wsSend({ type: "get_file_tree" });
				requestReferences(wsSend);
				wsSend({ type: "terminal_command", action: "list" });
			});

			initFeatureFlags();
			connect(slug);
		});

		return () => {
			clearNavigateToSession();
			disconnect();
		};
	});

	// ─── Browser Back/Forward (popstate) session synchronization (H17) ────────
	// When the user swipes Back/Forward between /p/proj/s/B and /p/proj/s/A,
	// routerState.path updates and getCurrentSessionId() changes; reconcile
	// sessionState.currentId so prompts never target the old session.
	$effect(() => {
		const urlSessionId = getCurrentSessionId();
		if (!urlSessionId) return;
		untrack(() => {
			if (
				getIsConnected() &&
				sessionState.currentId &&
				sessionState.currentId !== urlSessionId
			) {
				switchToSession(urlSessionId, wsSend);
			}
		});
	});

	// ─── Terminal maximize event bridges (Sidebar + TerminalPanel button) ─────

	$effect(() => {
		function onTerminalMobileMaximize() {
			mobileMaximized = true;
			terminalState.maximized = true;
			window.dispatchEvent(new CustomEvent("todo:collapse"));
		}
		function onTerminalSetMaximized(e: Event) {
			const next = Boolean(
				(e as CustomEvent<{ maximized?: boolean }>).detail?.maximized,
			);
			mobileMaximized = next;
			terminalState.maximized = next;
			if (next) {
				window.dispatchEvent(new CustomEvent("todo:collapse"));
			}
		}
		function onComposerInsertFromMaximized() {
			if (mobileMaximized) {
				mobileMaximized = false;
				terminalState.maximized = false;
			}
		}
		window.addEventListener("terminal:mobile-maximize", onTerminalMobileMaximize);
		window.addEventListener("terminal:set-maximized", onTerminalSetMaximized);
		window.addEventListener("conduit:composer-insert", onComposerInsertFromMaximized, true);
		return () => {
			window.removeEventListener("terminal:mobile-maximize", onTerminalMobileMaximize);
			window.removeEventListener("terminal:set-maximized", onTerminalSetMaximized);
			window.removeEventListener("conduit:composer-insert", onComposerInsertFromMaximized, true);
		};
	});

	// Clear mobileMaximized when terminal panel closes
	$effect(() => {
		if (!terminalState.panelOpen) {
			mobileMaximized = false;
			terminalState.maximized = false;
		}
	});

	// ─── Universal visual viewport tracking (portrait + iPhone landscape, H18) ─
	$effect(() => {
		return observeVisualViewportHeight((next) => {
			vvHeight = next;
		});
	});

	// ─── QR modal event bridge (Header dispatches "qr:show") ─────────────────

	$effect(() => {
		function onQrShow() {
			qrVisible = true;
		}
		window.addEventListener("qr:show", onQrShow);
		return () => window.removeEventListener("qr:show", onQrShow);
	});

	// ─── Settings panel event bridge (Header dispatches "settings:open") ──────

	$effect(() => {
		function onSettingsOpen(e: Event) {
			const detail = (e as CustomEvent).detail;
			if (detail?.tab) settingsInitialTab = detail.tab;
			settingsVisible = true;
		}
		window.addEventListener("settings:open", onSettingsOpen);
		return () => window.removeEventListener("settings:open", onSettingsOpen);
	});

	// ─── System prompt modal event bridge (composer dispatches) ───────────────

	$effect(() => {
		function onSystemPromptOpen() {
			systemPromptVisible = true;
		}
		window.addEventListener("systemprompt:open", onSystemPromptOpen);
		return () =>
			window.removeEventListener("systemprompt:open", onSystemPromptOpen);
	});

	// ─── Feature flag initialization ────────────────────────────────────────────
	$effect(() => {
		initFeatureFlags();
	});

	// ─── Debug keyboard shortcut (Ctrl/Cmd+Shift+D) ────────────────────────────
	$effect(() => {
		function handleDebugShortcut(e: KeyboardEvent) {
			if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === "D") {
				e.preventDefault();
				toggleFeature("debug");
			}
		}
		window.addEventListener("keydown", handleDebugShortcut);
		return () => window.removeEventListener("keydown", handleDebugShortcut);
	});

	// ─── Show debug panel when feature flag enabled ────────────────────────────
	$effect(() => {
		if (featureFlags.debug) {
			debugPanelVisible = true;
		}
	});

	// ─── Debug panel toggle event (from Header bug icon) ───────────────────────
	$effect(() => {
		function onDebugToggle() {
			debugPanelVisible = !debugPanelVisible;
		}
		window.addEventListener("debug:toggle", onDebugToggle);
		return () => window.removeEventListener("debug:toggle", onDebugToggle);
	});

	// ─── VCS panel toggle event (from Header changes icon) ─────────────────────
	$effect(() => {
		function onVcsToggle() {
			vcsPanelVisible = !vcsPanelVisible;
		}
		window.addEventListener("vcs:toggle", onVcsToggle);
		return () => window.removeEventListener("vcs:toggle", onVcsToggle);
	});

	// ─── Fuzzy file finder (Cmd/Ctrl+P shortcut + sidebar trigger) ────────────
	$effect(() => {
		function onFuzzyOpen() {
			fuzzyFinderVisible = true;
		}
		function onGlobalFuzzyShortcut(e: KeyboardEvent) {
			if (
				(e.metaKey || e.ctrlKey) &&
				!e.shiftKey &&
				!e.altKey &&
				e.key.toLowerCase() === "p"
			) {
				e.preventDefault();
				fuzzyFinderVisible = !fuzzyFinderVisible;
			}
		}
		window.addEventListener("fuzzyfinder:open", onFuzzyOpen);
		window.addEventListener("keydown", onGlobalFuzzyShortcut);
		return () => {
			window.removeEventListener("fuzzyfinder:open", onFuzzyOpen);
			window.removeEventListener("keydown", onGlobalFuzzyShortcut);
		};
	});
</script>

<div bind:this={layoutEl} id="layout" class={layoutClass}>
	<!-- Sidebar (includes overlay backdrop) -->
	<Sidebar />

	<!-- Sidebar resize handle (desktop only) -->
	{#if !uiState.sidebarCollapsed}
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div
			class="sidebar-resize-handle w-1 shrink-0 cursor-col-resize hidden md:flex items-center justify-center group hover:bg-accent/10 transition-colors relative touch-none"
			onpointerdown={handleSidebarResizeStart}
		>
			<div class="absolute inset-y-0 -left-0.5 -right-0.5"></div>
		</div>
	{/if}

	<!-- Main app area -->
	<div
		bind:this={appEl}
		id="app"
		class="flex-1 flex flex-col min-w-0 relative"
		class:h-full={!vvHeight}
		class:select-none={isResizing || isSidebarResizing || isFileViewerResizing}
		style={vvHeight ? `height: ${vvHeight}px;` : ""}
	>
		<!-- Header -->
		<Header />
		{#if handoff}
			<section class="flex flex-wrap items-center gap-3 border-b border-border bg-bg-surface px-4 py-3 text-sm" aria-label="Draft from Chat">
				<div class="min-w-0 flex-1">
					<p>
						Create a Code session with the selected draft.
						{#if handoff.truncated}
							<span class="text-warning text-xs">(Truncated to 12,000 characters)</span>
						{/if}
					</p>
					<details class="mt-1"><summary class="cursor-pointer text-text-muted">Review draft text</summary>
						<pre class="mt-2 max-h-36 overflow-auto whitespace-pre-wrap break-words text-xs">{handoff.text}</pre>
					</details>
				</div>
				{#if sessionCreation.value.phase === "error"}
					<span role="alert" class="text-error">{sessionCreation.value.message}</span>
				{/if}
				<button
					type="button"
					class="min-h-[44px] sm:min-h-[36px] rounded bg-accent px-3 py-2 text-bg disabled:opacity-50"
					disabled={!getIsConnected() || sessionCreation.value.phase === "creating"}
					onclick={createHandoffSession}
				>
					{sessionCreation.value.phase === "error" ? "Retry creating session" : "Create session with draft"}
				</button>
				<button type="button" class="underline" disabled={sessionCreation.value.phase === "creating"} onclick={clearChatHandoff}>Discard draft</button>
			</section>
		{/if}

		<!-- Connection Overlay -->
		<ConnectOverlay />

		<!-- Banners (update available, skip permissions, etc.) -->
		<Banners />

		<!-- Todo Sticky Overlay -->
		<TodoOverlay items={todoItems} />

		<!-- Messages + Input area (visually hidden when terminal is maximized, kept mounted so scroll & composer listeners stay alive) -->
		<div class="flex flex-col flex-1 min-h-0" class:hidden={mobileMaximized}>
			{#key sessionState.currentId}
			<svelte:boundary onerror={recordDisplayError}>
				<MessageList />
				{#snippet failed(_error, reset)}
					<DisplayRecovery conversation retry={reset} />
				{/snippet}
			</svelte:boundary>
			{/key}
			<InputArea />
		</div>

		<!-- Terminal Panel (resizable bottom panel, lazy-loaded) -->
		{#if terminalState.panelOpen}
			{#if !mobileMaximized}
				<!-- svelte-ignore a11y_no_static_element_interactions -->
				<div
					class="terminal-resize-handle h-1.5 shrink-0 cursor-ns-resize flex items-center justify-center group hover:bg-accent/10 transition-colors touch-none"
					onpointerdown={handleResizeStart}
				>
					<div class="w-8 h-0.5 rounded-full bg-border group-hover:bg-accent/50 transition-colors"></div>
				</div>
			{/if}
			<div class={mobileMaximized ? "flex-1 min-h-0 bg-bg-surface" : "shrink-0 min-h-0"} style={mobileMaximized ? "" : `height: ${terminalHeight}px;`}>
				{#if TerminalPanelComp}
					<TerminalPanelComp onTabBarTouchStart={handleTabBarTouchStart} maximized={mobileMaximized} />
				{:else}
					<div class="flex h-full items-center justify-center text-xs text-text-muted">Loading terminal…</div>
				{/if}
			</div>
		{/if}
	</div>
	<!-- /#app -->

	<!-- File viewer resize handle (desktop only, visible when file viewer is open) -->
	{#if uiState.fileViewerOpen}
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div
			class="file-viewer-resize-handle w-1 shrink-0 cursor-col-resize hidden lg:flex items-center justify-center group hover:bg-accent/10 transition-colors relative touch-none"
			onpointerdown={handleFileViewerResizeStart}
		>
			<div class="absolute inset-y-0 -left-0.5 -right-0.5"></div>
		</div>
	{/if}

	<!-- File Viewer: split pane on desktop, full overlay on mobile (lazy-loaded) -->
	{#if FileViewerComp}
		<FileViewerComp visible={uiState.fileViewerOpen} onClose={closeFileViewer} />
	{/if}
</div>
<!-- /#layout -->

<!-- Global overlays (NotificationStack is mounted once in App.svelte) -->
<ImageLightbox />
{#if QrModalComp}
	<QrModalComp visible={qrVisible} onClose={handleQrClose} />
{/if}
<SystemPromptModal
	visible={systemPromptVisible}
	onClose={() => (systemPromptVisible = false)}
/>
{#if SettingsPanelComp}
	<SettingsPanelComp visible={settingsVisible} initialTab={settingsInitialTab} onClose={() => (settingsVisible = false)} />
{/if}
{#if featureFlags.debug && DebugPanelComp}
	<DebugPanelComp visible={debugPanelVisible} onClose={() => (debugPanelVisible = false)} />
{/if}
{#if VcsPanelComp}
	<VcsPanelComp visible={vcsPanelVisible} onClose={() => (vcsPanelVisible = false)} />
{/if}
{#if fuzzyFinderVisible}
	<FuzzyFileFinder visible={fuzzyFinderVisible} onClose={() => (fuzzyFinderVisible = false)} />
{/if}
