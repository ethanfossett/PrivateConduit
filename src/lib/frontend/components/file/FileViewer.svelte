<!-- ─── File Viewer ───────────────────────────────────────────────────────────── -->
<!-- Split-pane file content viewer with syntax highlighting, interactive line -->
<!-- numbers, search-in-file, line-range quoting, and safe editing. -->
<!-- Sits beside #app on desktop, full overlay on mobile. -->

<script lang="ts">
	import { tick } from "svelte";
	import { chatState } from "../../stores/chat.svelte.js";
	import {
		confirm,
		openMobileSidebar,
		setSidebarPanel,
		showToast,
		uiState,
	} from "../../stores/ui.svelte.js";
	import { onFileBrowser, wsSend } from "../../stores/ws.svelte.js";
	import { getLastFileContent } from "../../stores/ws-listeners.js";
	import type { RelayMessage } from "../../types.js";
	import { COPY_FEEDBACK_MS } from "../../ui-constants.js";
	import { copyToClipboard } from "../../utils/clipboard.js";
	import {
		extractLineRangeText,
		findInFileMatches,
		formatLineQuote,
		formatLineReference,
		getMatchedLineSet,
		type LineRange,
		mapExtToLanguage,
		normalizeLineRange,
		splitHighlightedLines,
	} from "../../utils/fuzzy-file-search.js";
	import { loadHighlighterForLanguage } from "../../utils/highlighter.js";
	import BlockGrid from "../shared/BlockGrid.svelte";
	import Icon from "../shared/Icon.svelte";

	let {
		visible = false,
		onClose,
	}: {
		visible?: boolean;
		onClose?: () => void;
	} = $props();

	// ─── Font size state ──────────────────────────────────────────────────────

	const FONT_SIZE_MIN = 6;
	const FONT_SIZE_MAX = 24;
	const FONT_SIZE_DEFAULT = 13;
	const FONT_SIZE_STEP = 1;
	const FONT_SIZE_STORAGE_KEY = "file-viewer-font-size";
	const SAVE_TIMEOUT_MS = 10_000;
	const MOBILE_OVERLAY_BREAKPOINT = 1024;

	const SAVE_ERROR_CODES = new Set([
		"FORBIDDEN_PATH",
		"SENSITIVE_FILE_BLOCKED",
		"FILE_WRITE_FAILED",
		"FILE_NOT_FOUND",
		"INVALID_PAYLOAD",
	]);

	let fontSize = $state(
		Number(
			typeof localStorage !== "undefined" &&
				localStorage.getItem(FONT_SIZE_STORAGE_KEY),
		) || FONT_SIZE_DEFAULT,
	);

	function decreaseFontSize() {
		const next = Math.max(FONT_SIZE_MIN, fontSize - FONT_SIZE_STEP);
		if (next !== fontSize) {
			fontSize = next;
			persistFontSize();
		}
	}

	function increaseFontSize() {
		const next = Math.min(FONT_SIZE_MAX, fontSize + FONT_SIZE_STEP);
		if (next !== fontSize) {
			fontSize = next;
			persistFontSize();
		}
	}

	function persistFontSize() {
		try {
			localStorage.setItem(FONT_SIZE_STORAGE_KEY, String(fontSize));
		} catch {
			/* ignore */
		}
	}

	// ─── Core file state ──────────────────────────────────────────────────────

	let filePath = $state<string | null>(null);
	let content = $state<string | null>(null);
	let binary = $state(false);
	let truncated = $state(false);
	let loading = $state(false);
	let copyIcon = $state<"copy" | "check">("copy");

	// ─── Editing state ────────────────────────────────────────────────────────

	let editing = $state(false);
	let draft = $state("");
	let saving = $state(false);
	let saveBaselineMsgCount = $state(0);
	let saveTimer: ReturnType<typeof setTimeout> | null = null;

	// ─── Search-in-file state ─────────────────────────────────────────────────

	let searchOpen = $state(false);
	let searchQuery = $state("");
	let activeMatchIndex = $state(0);
	let searchInputEl: HTMLInputElement | undefined = $state();

	// ─── Line-range selection & Ask agent state ───────────────────────────────

	let selectedRange = $state<LineRange | null>(null);
	let selectionAnchor = $state<number | null>(null);
	let extendMode = $state(false);
	let askAgentOpen = $state(false);
	let askAgentPrompt = $state("");
	let askAgentInputEl: HTMLInputElement | undefined = $state();

	// ─── Pending scroll-to-line request (from window event) ───────────────────

	let pendingScrollRequest = $state<{
		path?: string;
		line: number;
		endLine?: number;
	} | null>(null);

	// ─── DOM refs & syntax highlighting ───────────────────────────────────────

	let bodyScrollEl: HTMLDivElement | undefined = $state();
	let highlightedLines = $state<string[] | null>(null);

	// ─── Derived ──────────────────────────────────────────────────────────────

	const fileExt = $derived(filePath?.split(".").pop()?.toLowerCase() ?? "");
	const fileLanguage = $derived(
		filePath ? mapExtToLanguage(filePath) : mapExtToLanguage(fileExt),
	);

	/** Editing is only offered for complete, non-binary text files. */
	const canEdit = $derived(content !== null && !binary && !truncated);

	/** True when the user has unsaved edits in the textarea. */
	const hasUnsavedChanges = $derived(
		editing && content !== null && draft !== content,
	);

	const contentLines = $derived(content !== null ? content.split("\n") : []);
	const totalLines = $derived(contentLines.length);
	const INITIAL_VISIBLE_LINES = 400;
	let visibleLineCap = $state(INITIAL_VISIBLE_LINES);
	const renderedLines = $derived(
		contentLines.length > visibleLineCap
			? contentLines.slice(0, visibleLineCap)
			: contentLines,
	);
	const hiddenLineCount = $derived(
		Math.max(0, totalLines - renderedLines.length),
	);

	const draftLineNumbers = $derived.by(() => {
		const count = draft.split("\n").length;
		const nums: number[] = [];
		for (let i = 1; i <= count; i++) nums.push(i);
		return nums.join("\n");
	});

	const gutterWidthCh = $derived(Math.max(3, String(totalLines).length) + 2);

	const searchableText = $derived(editing ? draft : (content ?? ""));

	const searchMatches = $derived(
		searchOpen && searchQuery
			? findInFileMatches(searchableText, searchQuery)
			: [],
	);

	const matchedLineSet = $derived(getMatchedLineSet(searchMatches));

	const activeMatch = $derived(
		searchMatches.length > 0
			? searchMatches[
					((activeMatchIndex % searchMatches.length) + searchMatches.length) %
						searchMatches.length
				]
			: undefined,
	);

	const selectedRangeLabel = $derived(
		filePath && selectedRange
			? formatLineReference(filePath, selectedRange.start, selectedRange.end)
			: "",
	);

	// ─── Save timer helper ────────────────────────────────────────────────────

	function clearSaveTimer() {
		if (saveTimer !== null) {
			clearTimeout(saveTimer);
			saveTimer = null;
		}
	}

	// ─── Syntax highlighting effect (per-line balanced HTML) ──────────────────

	$effect(() => {
		const text = content;
		const lang = fileLanguage;
		let cancelled = false;
		highlightedLines = null;

		if (text !== null && !binary && lang) {
			void loadHighlighterForLanguage(lang)
				.then((hljs) => {
					if (cancelled) return;
					if (!hljs.getLanguage(lang)) return;
					const result = hljs.highlight(text, {
						language: lang,
						ignoreIllegals: true,
					});
					if (!cancelled) {
						highlightedLines = splitHighlightedLines(result.value);
					}
				})
				.catch(() => {
					/* Plain text lines are already visible. */
				});
		}

		return () => {
			cancelled = true;
		};
	});

	// ─── Watch for server error messages while saving ─────────────────────────
	// Server save_file errors (FORBIDDEN_PATH, SENSITIVE_FILE_BLOCKED,
	// FILE_WRITE_FAILED, etc.) arrive as system error messages in chatState.

	$effect(() => {
		if (!saving) return;
		const msgs = chatState.messages;
		if (msgs.length <= saveBaselineMsgCount) return;

		for (let i = saveBaselineMsgCount; i < msgs.length; i++) {
			const m = msgs[i];
			if (m?.type === "system" && m.variant === "error") {
				const isKnownSaveError =
					!m.errorCode || SAVE_ERROR_CODES.has(m.errorCode);
				if (isKnownSaveError) {
					clearSaveTimer();
					saving = false;
					showToast(m.text || "Failed to save file", { variant: "warn" });
					break;
				}
			}
		}
	});

	// Cleanup save timer on unmount
	$effect(() => {
		return () => {
			clearSaveTimer();
		};
	});

	// ─── WS subscription ──────────────────────────────────────────────────────

	async function applyIncomingFileContent(
		msg: Extract<RelayMessage, { type: "file_content" }>,
	) {
		if (hasUnsavedChanges && msg.path !== filePath) {
			const ok = await confirm(
				"Discard unsaved changes to this file?",
				"Discard",
			);
			if (!ok) return;
		}
		clearSaveTimer();
		saving = false;
		const rawContent = msg.content ?? "";
		filePath = msg.path;
		binary = msg.binary ?? false;
		const isTruncated = rawContent.length > 50_000;
		truncated = isTruncated;
		content = isTruncated ? rawContent.slice(0, 50_000) : rawContent;
		visibleLineCap = INITIAL_VISIBLE_LINES;
		loading = false;
		editing = false;
		draft = "";
		selectedRange = null;
		selectionAnchor = null;
		extendMode = false;
		askAgentOpen = false;
		askAgentPrompt = "";

		if (
			pendingScrollRequest &&
			(!pendingScrollRequest.path || pendingScrollRequest.path === msg.path)
		) {
			const req = pendingScrollRequest;
			pendingScrollRequest = null;
			const lineCount = (content ?? "").split("\n").length;
			const range = normalizeLineRange(
				req.line,
				req.endLine ?? req.line,
				lineCount,
			);
			selectedRange = range;
			selectionAnchor = range.start;
			void tick().then(() => {
				scrollLineIntoView(range.start);
			});
		}
	}

	$effect(() => {
		if (!visible) return;
		const cached = getLastFileContent();
		if (
			cached &&
			(!uiState.fileViewerPath || cached.path === uiState.fileViewerPath) &&
			filePath !== cached.path
		) {
			void applyIncomingFileContent(cached);
		}
		const unsub = onFileBrowser((msg: RelayMessage) => {
			if (msg.type === "file_content") {
				void applyIncomingFileContent(msg);
			} else if (msg.type === "file_saved") {
				if (msg.path === filePath) {
					clearSaveTimer();
					content = draft;
					editing = false;
					saving = false;
					showToast("File saved");
				}
			} else if (msg.type === "error" && saving) {
				clearSaveTimer();
				saving = false;
				showToast(msg.message || "Failed to save file", { variant: "warn" });
			}
		});
		return unsub;
	});

	// ─── Window event: fileviewer:scroll-to-line ──────────────────────────────

	$effect(() => {
		if (typeof window === "undefined") return;

		function onScrollToLine(e: Event) {
			const detail = (
				e as CustomEvent<{ path?: string; line: number; endLine?: number }>
			).detail;
			if (!detail || typeof detail.line !== "number") return;

			if (
				content !== null &&
				!binary &&
				(!detail.path || detail.path === filePath)
			) {
				const range = normalizeLineRange(
					detail.line,
					detail.endLine ?? detail.line,
					totalLines,
				);
				selectedRange = range;
				selectionAnchor = range.start;
				extendMode = false;
				void tick().then(() => {
					scrollLineIntoView(range.start);
				});
			} else {
				pendingScrollRequest = {
					...(detail.path !== undefined ? { path: detail.path } : {}),
					line: detail.line,
					...(detail.endLine !== undefined ? { endLine: detail.endLine } : {}),
				};
			}
		}

		window.addEventListener("fileviewer:scroll-to-line", onScrollToLine);
		return () =>
			window.removeEventListener("fileviewer:scroll-to-line", onScrollToLine);
	});

	// ─── Search match scroll & index maintenance ──────────────────────────────

	$effect(() => {
		void searchQuery;
		activeMatchIndex = 0;
	});

	$effect(() => {
		if (searchMatches.length === 0) {
			activeMatchIndex = 0;
		} else if (activeMatchIndex >= searchMatches.length) {
			activeMatchIndex = 0;
		}
	});

	$effect(() => {
		if (!searchOpen || !activeMatch || editing) return;
		scrollLineIntoView(activeMatch.line);
	});

	// ─── Keyboard shortcuts (Cmd/Ctrl+S, Cmd/Ctrl+F, Escape) ──────────────────

	$effect(() => {
		if (!visible) return;

		function onKey(e: KeyboardEvent) {
			// Let top-layer dialogs / ConfirmModal own Escape while open
			if (
				e.defaultPrevented ||
				uiState.confirmDialog ||
				document.querySelector("dialog[open]")
			) {
				return;
			}

			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
				e.preventDefault();
				if (editing && !saving) saveFile();
				return;
			}

			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
				if (content === null || binary) return;
				const activeEl = document.activeElement;
				const inFileViewer = Boolean(activeEl?.closest?.("#file-viewer"));
				const inComposerInput =
					activeEl?.id === "input" ||
					Boolean(activeEl?.closest?.("#input-area"));
				if (inFileViewer || !inComposerInput) {
					e.preventDefault();
					openSearchBar();
				}
				return;
			}

			if (e.key === "Escape") {
				e.preventDefault();
				if (askAgentOpen) {
					askAgentOpen = false;
				} else if (searchOpen) {
					closeSearchBar();
				} else if (editing) {
					void cancelEditing();
				} else {
					void handleClose();
				}
			}
		}

		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	});

	// ─── Scrolling helper ─────────────────────────────────────────────────────

	function scrollLineIntoView(lineNum: number) {
		if (!bodyScrollEl) return;
		if (lineNum > visibleLineCap) {
			visibleLineCap = Math.min(totalLines, lineNum + 100);
			void tick().then(() => {
				const row = bodyScrollEl?.querySelector<HTMLElement>(
					`[data-line="${lineNum}"]`,
				);
				row?.scrollIntoView({ block: "center" });
			});
			return;
		}
		const row = bodyScrollEl.querySelector<HTMLElement>(
			`[data-line="${lineNum}"]`,
		);
		row?.scrollIntoView({ block: "center" });
	}

	// ─── Composer dispatch helper ─────────────────────────────────────────────

	function dispatchComposerInsert(text: string, mode: "append" | "send"): void {
		if (typeof window === "undefined") return;
		window.dispatchEvent(
			new CustomEvent("conduit:composer-insert", {
				detail: {
					text,
					mode,
					source: "file-viewer",
					focus: true,
				},
			}),
		);
	}

	function isMobileOverlay(): boolean {
		return (
			typeof window !== "undefined" &&
			window.innerWidth < MOBILE_OVERLAY_BREAKPOINT
		);
	}

	function finishComposerAction(desktopToast: string) {
		if (isMobileOverlay()) {
			void handleClose();
		} else {
			showToast(desktopToast);
		}
	}

	// ─── Search handlers ──────────────────────────────────────────────────────

	function openSearchBar() {
		searchOpen = true;
		void tick().then(() => {
			searchInputEl?.focus();
			searchInputEl?.select();
		});
	}

	function toggleSearchBar() {
		if (searchOpen) {
			closeSearchBar();
		} else {
			openSearchBar();
		}
	}

	function closeSearchBar() {
		searchOpen = false;
		searchQuery = "";
		activeMatchIndex = 0;
	}

	function nextMatch() {
		if (searchMatches.length === 0) return;
		activeMatchIndex = (activeMatchIndex + 1) % searchMatches.length;
	}

	function prevMatch() {
		if (searchMatches.length === 0) return;
		activeMatchIndex =
			(activeMatchIndex - 1 + searchMatches.length) % searchMatches.length;
	}

	function handleSearchKeydown(e: KeyboardEvent) {
		if (e.key === "Enter") {
			e.preventDefault();
			if (e.shiftKey) {
				prevMatch();
			} else {
				nextMatch();
			}
		} else if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			closeSearchBar();
		}
	}

	// ─── Line selection & composer handlers ───────────────────────────────────

	function handleLineClick(lineNum: number, e: MouseEvent) {
		if ((e.shiftKey || extendMode) && selectionAnchor !== null) {
			selectedRange = normalizeLineRange(selectionAnchor, lineNum, totalLines);
			extendMode = false;
			return;
		}
		if (
			selectedRange &&
			selectedRange.start === lineNum &&
			selectedRange.end === lineNum
		) {
			selectedRange = null;
			selectionAnchor = null;
			extendMode = false;
			askAgentOpen = false;
			return;
		}
		selectionAnchor = lineNum;
		selectedRange = { start: lineNum, end: lineNum };
	}

	function updateRangeStart(rawValue: string) {
		if (!selectedRange) return;
		const parsed = Number.parseInt(rawValue, 10);
		if (!Number.isFinite(parsed)) return;
		selectedRange = normalizeLineRange(parsed, selectedRange.end, totalLines);
		selectionAnchor = selectedRange.start;
	}

	function updateRangeEnd(rawValue: string) {
		if (!selectedRange) return;
		const parsed = Number.parseInt(rawValue, 10);
		if (!Number.isFinite(parsed)) return;
		selectedRange = normalizeLineRange(selectedRange.start, parsed, totalLines);
	}

	function clearLineSelection() {
		selectedRange = null;
		selectionAnchor = null;
		extendMode = false;
		askAgentOpen = false;
		askAgentPrompt = "";
	}

	function handleMentionFile() {
		if (!filePath) return;
		dispatchComposerInsert(`@${filePath} `, "append");
		finishComposerAction(`Mentioned @${filePath} in composer`);
	}

	function buildSelectedQuote(): string | null {
		if (!filePath || !selectedRange || content === null) return null;
		const code = extractLineRangeText(
			content,
			selectedRange.start,
			selectedRange.end,
		);
		return formatLineQuote(
			filePath,
			selectedRange.start,
			selectedRange.end,
			code,
			fileLanguage,
		);
	}

	function handleQuoteSelection() {
		const quote = buildSelectedQuote();
		if (!quote) return;
		dispatchComposerInsert(quote, "append");
		finishComposerAction(`Quoted ${selectedRangeLabel} to composer`);
	}

	function toggleAskAgent() {
		askAgentOpen = !askAgentOpen;
		if (askAgentOpen) {
			void tick().then(() => {
				askAgentInputEl?.focus();
			});
		}
	}

	function submitAskAgent(mode: "append" | "send") {
		const quote = buildSelectedQuote();
		if (!quote) return;
		const question = askAgentPrompt.trim();
		const text = question
			? `${question}\n\n${quote}`
			: `Explain / help with ${selectedRangeLabel}:\n\n${quote}`;
		const effectiveMode = mode === "send" && question.length > 0 ? "send" : "append";
		dispatchComposerInsert(text, effectiveMode);
		askAgentOpen = false;
		askAgentPrompt = "";
		finishComposerAction(
			effectiveMode === "send"
				? `Sent ${selectedRangeLabel} to agent`
				: `Staged ${selectedRangeLabel} in composer`,
		);
	}

	function handleAskAgentKeydown(e: KeyboardEvent) {
		if (e.key === "Enter") {
			e.preventDefault();
			submitAskAgent(askAgentPrompt.trim() ? "send" : "append");
		} else if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			askAgentOpen = false;
		}
	}

	// ─── File action handlers ─────────────────────────────────────────────────

	async function handleCopy() {
		if (!content) return;
		const ok = await copyToClipboard(content);
		if (ok) {
			copyIcon = "check";
			showToast("Copied to clipboard");
			setTimeout(() => {
				copyIcon = "copy";
			}, COPY_FEEDBACK_MS);
		} else {
			showToast("Failed to copy", { variant: "warn" });
		}
	}

	function startEditing() {
		if (content === null) return;
		draft = content;
		editing = true;
		selectedRange = null;
		selectionAnchor = null;
		extendMode = false;
		askAgentOpen = false;
	}

	async function cancelEditing(): Promise<boolean> {
		if (hasUnsavedChanges) {
			const ok = await confirm(
				"Discard unsaved changes to this file?",
				"Discard",
			);
			if (!ok) return false;
		}
		clearSaveTimer();
		saving = false;
		editing = false;
		draft = "";
		return true;
	}

	function saveFile() {
		if (!filePath || saving) return;
		clearSaveTimer();
		saveBaselineMsgCount = chatState.messages.length;
		saving = true;

		const sent = wsSend({ type: "save_file", path: filePath, content: draft });
		if (!sent) {
			saving = false;
			showToast("Not connected — failed to save file", { variant: "warn" });
			return;
		}

		saveTimer = setTimeout(() => {
			saveTimer = null;
			if (saving) {
				saving = false;
				showToast("Save timed out — please try again", { variant: "warn" });
			}
		}, SAVE_TIMEOUT_MS);
	}

	async function handleClose(): Promise<boolean> {
		if (hasUnsavedChanges) {
			const ok = await confirm(
				"Discard unsaved changes to this file?",
				"Discard",
			);
			if (!ok) return false;
		}
		clearSaveTimer();
		saving = false;
		filePath = null;
		content = null;
		binary = false;
		truncated = false;
		editing = false;
		draft = "";
		searchOpen = false;
		searchQuery = "";
		activeMatchIndex = 0;
		selectedRange = null;
		selectionAnchor = null;
		extendMode = false;
		askAgentOpen = false;
		askAgentPrompt = "";
		onClose?.();
		return true;
	}

	function handleOpenFileBrowser() {
		setSidebarPanel("files");
		openMobileSidebar();
	}
</script>

{#if visible && (filePath || loading)}
	<div id="file-viewer" class="file-viewer-pane" style="--file-viewer-w: {uiState.fileViewerWidth}%">
		<!-- Header -->
		<div
			class="flex items-center gap-1.5 px-4 py-2.5 border-b border-border-subtle shrink-0 min-h-[44px]"
			style="padding-top: calc(env(safe-area-inset-top, 0px) + 0.625rem); padding-left: calc(env(safe-area-inset-left, 0px) + 1rem); padding-right: calc(env(safe-area-inset-right, 0px) + 1rem);"
		>
			<!-- Mobile: file browser button (opens sidebar to files panel) -->
			<button
				type="button"
				class="fv-btn flex lg:hidden items-center justify-center w-7 h-7 max-md:min-w-[44px] max-md:min-h-[44px] rounded-md border-none bg-transparent text-text-muted cursor-pointer shrink-0 transition-[background,color] duration-150 hover:bg-[rgba(var(--overlay-rgb),0.04)] hover:text-text"
				onclick={handleOpenFileBrowser}
				title="File browser"
			>
				<Icon name="folder-tree" size={16} />
			</button>
			<span class="flex-1 font-mono text-base text-text-secondary truncate" dir="rtl">
				{filePath ?? ""}
			</span>
			<!-- Font size controls -->
			<div class="hidden sm:flex items-center gap-0 shrink-0">
				<button
					type="button"
					class="shrink-0 flex items-center justify-center w-7 h-7 max-md:min-w-[44px] max-md:min-h-[44px] border-none rounded bg-transparent text-text-dimmer font-mono text-base cursor-pointer transition-[color,background] duration-100 hover:text-text hover:bg-bg-alt disabled:opacity-30 disabled:cursor-default"
					title="Decrease font size"
					disabled={fontSize <= FONT_SIZE_MIN}
					onclick={decreaseFontSize}
				>
					&#8722;
				</button>
				<span class="text-sm text-text-dimmer font-mono tabular-nums min-w-[2ch] text-center select-none">{fontSize}</span>
				<button
					type="button"
					class="shrink-0 flex items-center justify-center w-7 h-7 max-md:min-w-[44px] max-md:min-h-[44px] border-none rounded bg-transparent text-text-dimmer font-mono text-base cursor-pointer transition-[color,background] duration-100 hover:text-text hover:bg-bg-alt disabled:opacity-30 disabled:cursor-default"
					title="Increase font size"
					disabled={fontSize >= FONT_SIZE_MAX}
					onclick={increaseFontSize}
				>
					+
				</button>
			</div>

			{#if content !== null && !binary}
				<button
					type="button"
					data-testid="fv-search-btn"
					class="fv-btn flex items-center justify-center w-7 h-7 max-md:min-w-[44px] max-md:min-h-[44px] rounded-md border-none cursor-pointer shrink-0 transition-[background,color] duration-150 {searchOpen
						? 'bg-accent/15 text-accent'
						: 'bg-transparent text-text-muted hover:bg-[rgba(var(--overlay-rgb),0.04)] hover:text-text'}"
					onclick={toggleSearchBar}
					title="Search in file (Ctrl/Cmd+F)"
					aria-pressed={searchOpen}
				>
					<Icon name="search" size={16} />
				</button>
			{/if}

			{#if filePath}
				<button
					type="button"
					data-testid="fv-mention-btn"
					class="fv-btn flex items-center justify-center w-7 h-7 max-md:min-w-[44px] max-md:min-h-[44px] rounded-md border-none bg-transparent text-text-muted cursor-pointer shrink-0 transition-[background,color] duration-150 hover:bg-[rgba(var(--overlay-rgb),0.04)] hover:text-text font-mono text-sm font-semibold"
					onclick={handleMentionFile}
					title="Mention @{filePath} in composer"
				>
					@
				</button>
			{/if}

			{#if canEdit && !editing}
				<button
					type="button"
					class="fv-btn flex items-center justify-center w-7 h-7 max-md:min-w-[44px] max-md:min-h-[44px] rounded-md border-none bg-transparent text-text-muted cursor-pointer shrink-0 transition-[background,color] duration-150 hover:bg-[rgba(var(--overlay-rgb),0.04)] hover:text-text"
					onclick={startEditing}
					title="Edit file"
				>
					<Icon name="pencil" size={16} />
				</button>
			{/if}
			{#if editing}
				<button
					type="button"
					class="fv-btn flex items-center justify-center w-7 h-7 max-md:min-w-[44px] max-md:min-h-[44px] rounded-md border-none bg-transparent text-accent cursor-pointer shrink-0 transition-[background,color] duration-150 hover:bg-[rgba(var(--overlay-rgb),0.04)] disabled:opacity-40 disabled:cursor-default"
					onclick={saveFile}
					disabled={saving}
					title={saving ? "Saving…" : "Save (Ctrl/Cmd+S)"}
				>
					<Icon name="save" size={16} />
				</button>
			{/if}
			<button
				type="button"
				data-testid={editing ? "fv-discard-btn" : "fv-copy-btn"}
				class="fv-btn flex items-center justify-center w-7 h-7 max-md:min-w-[44px] max-md:min-h-[44px] rounded-md border-none bg-transparent text-text-muted cursor-pointer shrink-0 transition-[background,color] duration-150 hover:bg-[rgba(var(--overlay-rgb),0.04)] hover:text-text"
				onclick={editing ? () => void cancelEditing() : handleCopy}
				title={editing ? "Discard changes" : "Copy contents"}
			>
				<Icon name={editing ? "undo" : copyIcon} size={16} />
			</button>
			<button
				type="button"
				class="fv-btn flex items-center justify-center w-7 h-7 max-md:min-w-[44px] max-md:min-h-[44px] rounded-md border-none bg-transparent text-text-muted cursor-pointer shrink-0 transition-[background,color] duration-150 hover:bg-[rgba(var(--overlay-rgb),0.04)] hover:text-text"
				onclick={() => void handleClose()}
				title="Close"
			>
				<Icon name="x" size={16} />
			</button>
		</div>

		<!-- Inline Search Bar -->
		{#if searchOpen && content !== null && !binary}
			<div
				data-testid="fv-search-bar"
				class="flex items-center gap-1.5 px-3 py-1.5 border-b border-border-subtle bg-bg-alt shrink-0"
			>
				<Icon name="search" size={14} class="text-text-dimmer shrink-0" />
				<input
					bind:this={searchInputEl}
					type="text"
					bind:value={searchQuery}
					onkeydown={handleSearchKeydown}
					placeholder="Find in file…"
					spellcheck="false"
					autocomplete="off"
					autocapitalize="off"
					autocorrect="off"
					class="flex-1 min-w-0 bg-bg border border-border-subtle rounded px-2 py-1 text-[16px] md:text-xs font-mono text-text outline-none focus:border-accent placeholder:text-text-dimmer"
				/>
				<span
					data-testid="fv-search-count"
					class="text-xs font-mono tabular-nums text-text-dimmer shrink-0 min-w-[5.5ch] text-right"
				>
					{#if searchMatches.length > 0}
						{activeMatchIndex + 1} / {searchMatches.length}
					{:else if searchQuery}
						No matches
					{/if}
				</span>
				<button
					type="button"
					class="flex items-center justify-center w-7 h-7 max-md:min-w-[44px] max-md:min-h-[44px] rounded border-none bg-transparent text-text-muted hover:text-text hover:bg-[rgba(var(--overlay-rgb),0.05)] cursor-pointer disabled:opacity-30 disabled:cursor-default shrink-0"
					disabled={searchMatches.length === 0}
					onclick={prevMatch}
					title="Previous match (Shift+Enter)"
				>
					<Icon name="chevron-up" size={14} />
				</button>
				<button
					type="button"
					class="flex items-center justify-center w-7 h-7 max-md:min-w-[44px] max-md:min-h-[44px] rounded border-none bg-transparent text-text-muted hover:text-text hover:bg-[rgba(var(--overlay-rgb),0.05)] cursor-pointer disabled:opacity-30 disabled:cursor-default shrink-0"
					disabled={searchMatches.length === 0}
					onclick={nextMatch}
					title="Next match (Enter)"
				>
					<Icon name="chevron-down" size={14} />
				</button>
				<button
					type="button"
					class="flex items-center justify-center w-7 h-7 max-md:min-w-[44px] max-md:min-h-[44px] rounded border-none bg-transparent text-text-muted hover:text-text hover:bg-[rgba(var(--overlay-rgb),0.05)] cursor-pointer shrink-0"
					onclick={closeSearchBar}
					title="Close search (Esc)"
				>
					<Icon name="x" size={14} />
				</button>
			</div>
		{/if}

		<!-- Line-Range Selection Action Bar -->
		{#if !editing && !binary && filePath && selectedRange}
			<div
				data-testid="fv-line-action-bar"
				class="flex flex-col gap-2 px-3 py-2 border-b border-border-subtle bg-bg-alt/90 shrink-0"
			>
				<div class="flex flex-wrap items-center gap-2">
					<span class="font-mono text-xs text-accent font-medium truncate max-w-full">
						{selectedRangeLabel}
					</span>

					<!-- Mobile & desktop explicit range controls -->
					<div class="flex items-center gap-1 text-xs text-text-dimmer">
						<label class="inline-flex items-center gap-1">
							<span class="sr-only">Start line</span>
							<span class="font-mono">L</span>
							<input
								type="number"
								aria-label="Start line"
								min={1}
								max={totalLines}
								value={selectedRange.start}
								onchange={(e) => updateRangeStart(e.currentTarget.value)}
								class="w-16 bg-bg border border-border-subtle rounded px-1.5 py-0.5 text-[16px] md:text-xs font-mono text-text tabular-nums outline-none focus:border-accent"
							/>
						</label>
						<span>–</span>
						<label class="inline-flex items-center gap-1">
							<span class="sr-only">End line</span>
							<input
								type="number"
								aria-label="End line"
								min={1}
								max={totalLines}
								value={selectedRange.end}
								onchange={(e) => updateRangeEnd(e.currentTarget.value)}
								class="w-16 bg-bg border border-border-subtle rounded px-1.5 py-0.5 text-[16px] md:text-xs font-mono text-text tabular-nums outline-none focus:border-accent"
							/>
						</label>
						<button
							type="button"
							class="px-2 py-1 max-md:min-h-[44px] rounded border text-xs cursor-pointer transition-colors {extendMode
								? 'bg-accent/15 border-accent text-accent'
								: 'bg-transparent border-border-subtle text-text-muted hover:text-text'}"
							onclick={() => {
								extendMode = !extendMode;
							}}
							title="Tap another line number to set range end"
							aria-pressed={extendMode}
						>
							{extendMode ? "Tap end line…" : "Extend"}
						</button>
					</div>

					<div class="flex items-center gap-1.5 ml-auto">
						<button
							type="button"
							data-testid="fv-quote-btn"
							class="inline-flex items-center gap-1.5 px-2.5 py-1 max-md:min-h-[44px] rounded-md border border-border bg-bg text-text text-xs font-medium cursor-pointer hover:border-accent hover:text-accent transition-colors"
							onclick={handleQuoteSelection}
						>
							<Icon name="code" size={13} />
							<span>Quote to composer</span>
						</button>
						<button
							type="button"
							data-testid="fv-ask-agent-btn"
							class="inline-flex items-center gap-1.5 px-2.5 py-1 max-md:min-h-[44px] rounded-md border-none bg-accent text-bg text-xs font-medium cursor-pointer hover:bg-accent-hover transition-colors"
							onclick={toggleAskAgent}
							aria-expanded={askAgentOpen}
						>
							<Icon name="message-square" size={13} />
							<span>Ask agent</span>
						</button>
						<button
							type="button"
							class="flex items-center justify-center w-7 h-7 max-md:min-w-[44px] max-md:min-h-[44px] rounded-md border-none bg-transparent text-text-muted hover:text-text hover:bg-[rgba(var(--overlay-rgb),0.05)] cursor-pointer shrink-0"
							onclick={clearLineSelection}
							title="Clear selection"
						>
							<Icon name="x" size={14} />
						</button>
					</div>
				</div>

				{#if askAgentOpen}
					<div class="flex flex-wrap items-center gap-1.5 pt-1 border-t border-border-subtle">
						<input
							bind:this={askAgentInputEl}
							type="text"
							data-testid="fv-ask-agent-input"
							bind:value={askAgentPrompt}
							onkeydown={handleAskAgentKeydown}
							placeholder="Ask about {selectedRangeLabel} (or leave blank to explain)…"
							class="flex-1 min-w-[180px] bg-bg border border-border-subtle rounded-md px-2.5 py-1.5 text-[16px] md:text-xs text-text outline-none focus:border-accent placeholder:text-text-dimmer"
						/>
						<button
							type="button"
							data-testid="fv-ask-agent-stage"
							class="inline-flex items-center gap-1 px-2.5 py-1.5 max-md:min-h-[44px] rounded-md border border-border bg-transparent text-text-muted text-xs cursor-pointer hover:text-text hover:bg-[rgba(var(--overlay-rgb),0.04)]"
							onclick={() => submitAskAgent("append")}
						>
							Stage
						</button>
						<button
							type="button"
							data-testid="fv-ask-agent-send"
							class="inline-flex items-center gap-1 px-2.5 py-1.5 max-md:min-h-[44px] rounded-md border-none bg-accent text-bg text-xs font-medium cursor-pointer hover:bg-accent-hover"
							onclick={() => submitAskAgent("send")}
						>
							<Icon name="send" size={12} />
							<span>Send</span>
						</button>
					</div>
				{/if}
			</div>
		{/if}

		<!-- Body -->
		<div
			bind:this={bodyScrollEl}
			class="flex-1 overflow-auto"
			style="padding-bottom: calc(env(safe-area-inset-bottom, 0px) + 0.75rem); padding-left: calc(env(safe-area-inset-left, 0px) + 0px); padding-right: calc(env(safe-area-inset-right, 0px) + 0px);"
		>
			{#if loading}
				<div class="flex items-center justify-center py-12 text-text-dimmer text-sm">
					<BlockGrid cols={5} mode="fast" blockSize={1.5} gap={0.5} class="shrink-0" />
					<span class="ml-2">Loading…</span>
				</div>
			{:else if binary}
				<div class="flex items-center justify-center h-full text-text-dimmer text-sm py-12">
					Binary file — cannot preview
				</div>
			{:else if editing}
				<!-- Editor (mobile-friendly textarea with line-number gutter) -->
				<div class="fv-code flex min-h-0">
					<pre
						class="fv-gutter shrink-0 py-3 pr-2 pl-3.5 text-right select-none border-r border-border-subtle min-w-[44px] sticky left-0 bg-bg z-[1] font-mono leading-[1.55] text-text-dimmer/50"
						style="font-size: max(var(--fv-min-input-font, 0px), {fontSize}px)"
					>{draftLineNumbers}</pre>
					<textarea
						class="fv-content flex-1 py-3 px-3.5 min-w-0 font-mono text-[16px] md:text-[14px] leading-[1.55] text-text-secondary bg-transparent border-none outline-none resize-none"
						style="font-size: max(var(--fv-min-input-font, 0px), {fontSize}px)"
						rows={Math.max(20, draft.split("\n").length + 1)}
						spellcheck="false"
						autocapitalize="off"
						autocorrect="off"
						bind:value={draft}
					></textarea>
				</div>
			{:else if content !== null}
				<!-- Interactive per-line code view with clickable gutter & highlighting -->
				<div
					class="fv-code hljs flex flex-col min-w-full w-max py-3 font-mono leading-[1.55] text-text-secondary"
					style="font-size: {fontSize}px"
				>
					{#each renderedLines as rawLine, idx (idx)}
						{@const lineNum = idx + 1}
						{@const isSelected =
							selectedRange !== null &&
							lineNum >= selectedRange.start &&
							lineNum <= selectedRange.end}
						{@const isActiveMatch = activeMatch?.line === lineNum}
						{@const isSearchMatch = matchedLineSet.has(lineNum)}
						{@const htmlLine = highlightedLines?.[idx]}
						<div
							class="fv-line-row flex items-stretch min-h-[1.55em] {isSelected
								? 'bg-accent/15'
								: isActiveMatch
									? 'bg-warning/30'
									: isSearchMatch
										? 'bg-warning/15'
										: ''}"
							data-line={lineNum}
							data-selected={isSelected ? "true" : undefined}
							data-search-match={isSearchMatch ? "true" : undefined}
						>
							<button
								type="button"
								class="fv-gutter shrink-0 pr-2.5 pl-3 text-right select-none border-none border-r border-border-subtle sticky left-0 z-[1] font-mono leading-[1.55] cursor-pointer transition-colors {isSelected
									? 'bg-bg-alt text-accent font-semibold'
									: isActiveMatch
										? 'bg-bg-alt text-warning font-semibold'
										: 'bg-bg text-text-dimmer/50 hover:text-text-secondary'}"
								style="min-width: {gutterWidthCh}ch; font-size: inherit;"
								title="Click to select line {lineNum} (Shift+click for range)"
								onclick={(e) => handleLineClick(lineNum, e)}
							>{lineNum}</button>
							<code class="fv-content flex-1 px-3.5 whitespace-pre select-text leading-[1.55]" style="font-size: inherit;">{#if htmlLine !== undefined}{@html htmlLine || " "}{:else}{rawLine || " "}{/if}</code>
						</div>
					{/each}
				</div>
				{#if hiddenLineCount > 0}
					<div class="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-t border-border-subtle bg-bg-alt/50 text-xs text-text-muted">
						<span>Showing {renderedLines.length.toLocaleString()} of {totalLines.toLocaleString()} lines</span>
						<div class="flex items-center gap-2">
							<button
								type="button"
								class="min-h-[36px] max-md:min-h-[44px] px-3 py-1 rounded-md border border-border bg-bg text-text cursor-pointer hover:bg-bg-surface"
								onclick={() => {
									visibleLineCap = Math.min(totalLines, visibleLineCap + INITIAL_VISIBLE_LINES);
								}}
							>
								Show {Math.min(INITIAL_VISIBLE_LINES, hiddenLineCount)} more
							</button>
							<button
								type="button"
								class="min-h-[36px] max-md:min-h-[44px] px-3 py-1 rounded-md border border-border bg-transparent text-text-muted cursor-pointer hover:text-text"
								onclick={() => {
									visibleLineCap = totalLines;
								}}
							>
								Show all ({totalLines.toLocaleString()})
							</button>
						</div>
					</div>
				{/if}
				{#if truncated}
					<div class="text-xs text-text-dimmer italic px-4 py-2 border-t border-border-subtle">
						File truncated — showing first 50 KB
					</div>
				{/if}
			{/if}
		</div>
	</div>
{/if}
