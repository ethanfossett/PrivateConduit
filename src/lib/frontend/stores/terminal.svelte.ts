// ─── Terminal Store ──────────────────────────────────────────────────────────
// Terminal tabs, PTY state, scrollback buffers.
// Uses callback pattern for high-throughput PTY output (not reactive).

import type { RelayMessage, TabEntry } from "../types.js";
import { STATUS_MESSAGE_MS } from "../ui-constants.js";
import {
	capTerminalOutput,
	countExtractedLines,
	extractLastCommandFromLines,
	formatTerminalTabTitle,
	MAX_AGENT_TERMINAL_BYTES,
	sanitizeTabTitle,
	stripAnsi,
	type TerminalExtractOptions,
	type TerminalExtractResult,
	type TerminalSearchResult,
} from "../utils/terminal-text.js";

export { formatTerminalTabTitle };

// ─── Constants ──────────────────────────────────────────────────────────────

const SCROLLBACK_MAX_BYTES = 50 * 1024; // 50 KB per tab
const DEFAULT_MAX_TABS = 10;
const PENDING_CREATE_TIMEOUT_MS = 15_000;

// ─── State ──────────────────────────────────────────────────────────────────

export const terminalState = $state({
	tabs: new Map<string, TabEntry>(),
	activeTabId: null as string | null,
	panelOpen: false,
	pendingCreate: false,
	statusMessage: null as string | null,
	maxTabs: DEFAULT_MAX_TABS,
	ctrlArmed: false,
	maximized: false,
});

// ─── Non-reactive state (high-throughput PTY data) ──────────────────────────

const scrollbackBuffers = new Map<string, string[]>();
const scrollbackSizes = new WeakMap<string[], number>();
const outputListeners = new Map<string, Set<(data: string) => void>>();
let pendingCreateTimer: ReturnType<typeof setTimeout> | null = null;
let statusMessageTimer: ReturnType<typeof setTimeout> | null = null;

function clearStatusMessageTimer(): void {
	if (statusMessageTimer !== null) {
		clearTimeout(statusMessageTimer);
		statusMessageTimer = null;
	}
}

function setTemporaryStatusMessage(message: string): void {
	clearStatusMessageTimer();
	terminalState.statusMessage = message;
	statusMessageTimer = setTimeout(() => {
		statusMessageTimer = null;
		terminalState.statusMessage = null;
	}, STATUS_MESSAGE_MS);
}

/** Display a temporary terminal status banner that clears automatically. */
export function setTerminalStatusMessage(message: string): void {
	setTemporaryStatusMessage(message);
}

// ─── Terminal adapter registry ──────────────────────────────────────────────
// The xterm adapter lives inside TerminalTab; toolbar actions (Paste) need a
// handle to the active terminal. Non-reactive — adapters are imperative.

export interface RegisteredTerminalAdapter {
	paste(text: string): void;
	extractForAgent?(options?: TerminalExtractOptions): TerminalExtractResult;
	clear?(): void;
	focus?(): void;
	findInBuffer?(
		query: string,
		direction?: "next" | "prev",
	): TerminalSearchResult;
	hasSelection?(): boolean;
	getSelectionText?(): string;
	getBufferText?(maxLines?: number): string;
	getLastCommandOutput?(fallbackLines?: number): string;
}

const terminalAdapters = new Map<string, RegisteredTerminalAdapter>();

/** Register the xterm adapter for a PTY (TerminalTab on mount). */
export function registerTerminalAdapter(
	ptyId: string,
	adapter: RegisteredTerminalAdapter,
): void {
	terminalAdapters.set(ptyId, adapter);
}

/** Unregister the adapter (TerminalTab on destroy). */
export function unregisterTerminalAdapter(ptyId: string): void {
	terminalAdapters.delete(ptyId);
}

/**
 * Paste text into a terminal via xterm (bracketed-paste aware).
 * Returns false when no adapter is mounted for that PTY.
 */
export function pasteToTerminal(ptyId: string | null, text: string): boolean {
	if (!ptyId || !text) return false;
	const adapter = terminalAdapters.get(ptyId);
	if (!adapter) return false;
	adapter.paste(text);
	return true;
}

/** Toggle the mobile sticky Ctrl modifier and return the new armed state. */
export function toggleStickyCtrl(): boolean {
	terminalState.ctrlArmed = !terminalState.ctrlArmed;
	return terminalState.ctrlArmed;
}

/**
 * Consume the sticky Ctrl modifier if armed.
 * Returns true if it was armed (and disarms it); false otherwise.
 */
export function consumeStickyCtrl(): boolean {
	if (!terminalState.ctrlArmed) return false;
	terminalState.ctrlArmed = false;
	return true;
}

/** Clear the active terminal screen and local scrollback replay buffer. */
export function clearActiveTerminal(ptyId: string | null): boolean {
	if (!ptyId) return false;
	const adapter = terminalAdapters.get(ptyId);
	if (!adapter?.clear) return false;
	adapter.clear();
	const buffer = scrollbackBuffers.get(ptyId);
	if (buffer) {
		buffer.length = 0;
		scrollbackSizes.set(buffer, 0);
	}
	return true;
}

/** Focus the xterm instance for the given PTY without stealing mobile keyboard. */
export function focusTerminal(ptyId: string | null): boolean {
	if (!ptyId) return false;
	const adapter = terminalAdapters.get(ptyId);
	if (!adapter?.focus) return false;
	adapter.focus();
	return true;
}

/** Whether the registered terminal adapter currently has a non-empty selection. */
export function hasTerminalSelection(ptyId: string | null): boolean {
	if (!ptyId) return false;
	const adapter = terminalAdapters.get(ptyId);
	return adapter?.hasSelection?.() ?? false;
}

/** Return the active xterm text selection (ANSI-stripped), or empty string. */
export function getTerminalSelectionText(ptyId: string | null): string {
	if (!ptyId) return "";
	const adapter = terminalAdapters.get(ptyId);
	return adapter?.getSelectionText?.() ?? "";
}

/**
 * Return the last `maxLines` logical lines from the active terminal buffer
 * (ANSI-stripped, wrap-safe, with NO 16 KiB agent truncation banner).
 * Falls back to the in-memory scrollback buffer when no full adapter is mounted.
 */
export function getTerminalBufferText(
	ptyId: string | null,
	maxLines = 50,
): string {
	if (!ptyId || maxLines <= 0) return "";
	const adapter = terminalAdapters.get(ptyId);
	if (adapter?.getBufferText) {
		return adapter.getBufferText(maxLines);
	}
	const raw = stripAnsi(getScrollback(ptyId).join(""));
	const lines = raw.split("\n");
	while (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() === "") {
		lines.pop();
	}
	const slice = Number.isFinite(maxLines) ? lines.slice(-maxLines) : lines;
	return slice.join("\n");
}

/**
 * Return the most recent command and its output from the active terminal,
 * using xterm command markers when mounted and falling back to prompt
 * detection + last `fallbackLines` lines on scrollback.
 */
export function getTerminalLastCommandOutput(
	ptyId: string | null,
	fallbackLines = 25,
): string {
	if (!ptyId) return "";
	const adapter = terminalAdapters.get(ptyId);
	if (adapter?.getLastCommandOutput) {
		return adapter.getLastCommandOutput(fallbackLines);
	}
	const raw = stripAnsi(getScrollback(ptyId).join(""));
	const lines = raw.split("\n");
	return extractLastCommandFromLines(lines, fallbackLines);
}

/**
 * Extract ANSI-stripped terminal output capped to `maxBytes` (default 16 KiB).
 * Uses the registered xterm adapter when available, falling back cleanly to
 * the in-memory scrollback buffer when the adapter does not expose
 * `extractForAgent`.
 */
export function extractTerminalOutput(
	ptyId: string | null,
	options?: TerminalExtractOptions,
): TerminalExtractResult {
	if (!ptyId) {
		return { text: "", source: "recent", lineCount: 0, truncated: false };
	}

	const adapter = terminalAdapters.get(ptyId);
	if (adapter?.extractForAgent) {
		return adapter.extractForAgent(options);
	}

	const maxLines = options?.maxLines ?? 50;
	const maxBytes = options?.maxBytes ?? MAX_AGENT_TERMINAL_BYTES;
	if (maxLines <= 0) {
		return { text: "", source: "recent", lineCount: 0, truncated: false };
	}

	const raw = stripAnsi(getScrollback(ptyId).join(""));
	const lines = raw.split("\n");
	while (lines.length > 0 && (lines[lines.length - 1] ?? "").trim() === "") {
		lines.pop();
	}
	const recentText = lines.slice(-maxLines).join("\n");
	const capped = capTerminalOutput(recentText, maxBytes);

	return {
		text: capped.text,
		source: "recent",
		lineCount: countExtractedLines(capped.text, capped.truncated),
		truncated: capped.truncated,
	};
}

/** Search the active terminal buffer case-insensitively and scroll to the match. */
export function searchTerminalBuffer(
	ptyId: string | null,
	query: string,
	direction: "next" | "prev" = "next",
): TerminalSearchResult {
	if (!ptyId) {
		return { found: false, lineIndex: -1, totalMatches: 0 };
	}
	const adapter = terminalAdapters.get(ptyId);
	if (!adapter?.findInBuffer) {
		return { found: false, lineIndex: -1, totalMatches: 0 };
	}
	return adapter.findInBuffer(query, direction);
}

/**
 * Find the lowest available tab number by scanning tab titles.
 * Derives directly from tabs — no separate tracking needed.
 * Accepts an optional Map to scan (for use during batch updates like pty_list
 * where terminalState.tabs hasn't been committed yet).
 * E.g., if tabs "Terminal 1" and "Terminal 3" exist, returns 2.
 */
function nextAvailableTabNumber(
	tabs: Map<string, TabEntry> = terminalState.tabs,
): number {
	const used = new Set<number>();
	for (const tab of tabs.values()) {
		const match = /^Terminal (\d+)$/.exec(tab.title);
		if (match) used.add(Number(match[1]));
	}
	let n = 1;
	while (used.has(n)) n++;
	return n;
}

// ─── Derived getters ────────────────────────────────────────────────────────
// Components should wrap in $derived() for reactive caching.

/** Get the number of open terminal tabs. */
export function getTabCount(): number {
	return terminalState.tabs.size;
}

/** Get whether we can create more tabs. */
export function getCanCreateTab(): boolean {
	return (
		!terminalState.pendingCreate &&
		terminalState.tabs.size < terminalState.maxTabs
	);
}

/** Get the ordered list of tabs for rendering. */
export function getTabList(): TabEntry[] {
	return Array.from(terminalState.tabs.values());
}

// ─── Output subscription (callback pattern) ─────────────────────────────────

/**
 * Subscribe to output for a specific PTY. Returns an unsubscribe function.
 * This bypasses Svelte reactivity for performance — terminal output can be
 * very high-throughput and shouldn't trigger re-renders on every chunk.
 */
export function onOutput(
	ptyId: string,
	cb: (data: string) => void,
): () => void {
	let listeners = outputListeners.get(ptyId);
	if (!listeners) {
		listeners = new Set();
		outputListeners.set(ptyId, listeners);
	}
	listeners.add(cb);

	return () => {
		// biome-ignore lint/style/noNonNullAssertion: safe — initialized before this code path
		listeners!.delete(cb);
		// biome-ignore lint/style/noNonNullAssertion: safe — initialized before this code path
		if (listeners!.size === 0) {
			outputListeners.delete(ptyId);
		}
	};
}

/** Get scrollback buffer for replay on mount. */
export function getScrollback(ptyId: string): string[] {
	return scrollbackBuffers.get(ptyId) ?? [];
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Generate a sequential tab title, reusing numbers from closed tabs. */
function generateTabTitle(
	tabs: Map<string, TabEntry> = terminalState.tabs,
): string {
	return `Terminal ${nextAvailableTabNumber(tabs)}`;
}

// ─── Message handlers ───────────────────────────────────────────────────────

/** Handle pty_list — sync frontend tabs with server's existing PTYs. */
export function handlePtyList(
	msg: Extract<RelayMessage, { type: "pty_list" }>,
): void {
	const ptys = msg.ptys ?? [];

	const newTabs = new Map(terminalState.tabs);
	const serverIds = new Set<string>();

	for (const pty of ptys) {
		const ptyId = pty.id;
		if (!ptyId) continue;
		serverIds.add(ptyId);

		// Only add tabs we don't already have
		if (!newTabs.has(ptyId)) {
			const title = generateTabTitle(newTabs);
			const exited = pty.status === "exited";
			newTabs.set(ptyId, { ptyId, title, exited });
			// Initialize scrollback for this tab
			if (!scrollbackBuffers.has(ptyId)) {
				scrollbackBuffers.set(ptyId, []);
			}
		}
	}

	// Remove tabs no longer on server
	for (const [id] of newTabs) {
		if (!serverIds.has(id)) {
			newTabs.delete(id);
			scrollbackBuffers.delete(id);
			outputListeners.delete(id);
			terminalAdapters.delete(id);
		}
	}

	terminalState.tabs = newTabs;

	// Set active tab if none set
	if (!terminalState.activeTabId || !newTabs.has(terminalState.activeTabId)) {
		const firstId = newTabs.keys().next().value;
		terminalState.activeTabId = firstId ?? null;
	}
}

export function handlePtyCreated(
	msg: Extract<RelayMessage, { type: "pty_created" }>,
): void {
	const { pty } = msg;
	const ptyId = pty?.id;

	if (!ptyId) return;

	// Dedup: the relay broadcasts pty_created directly AND OpenCode fires a
	// pty.created SSE event that also gets translated + broadcast. Without this
	// guard the second arrival regenerates the title (e.g. "Terminal 1" → "Terminal 2")
	// because generateTabTitle() sees the first title as already taken.
	if (terminalState.tabs.has(ptyId)) return;

	// Clear pending state
	terminalState.pendingCreate = false;
	if (pendingCreateTimer !== null) {
		clearTimeout(pendingCreateTimer);
		pendingCreateTimer = null;
	}
	clearStatusMessageTimer();
	terminalState.statusMessage = null;

	// Generate sequential tab title
	const title = generateTabTitle();

	// Add tab
	const newTabs = new Map(terminalState.tabs);
	newTabs.set(ptyId, { ptyId, title, exited: false });
	terminalState.tabs = newTabs;
	terminalState.activeTabId = ptyId;
	terminalState.panelOpen = true;

	// Initialize scrollback (don't overwrite if output arrived before pty_created)
	if (!scrollbackBuffers.has(ptyId)) {
		scrollbackBuffers.set(ptyId, []);
	}
}

export function handlePtyOutput(
	msg: Extract<RelayMessage, { type: "pty_output" }>,
): void {
	const { ptyId, data } = msg;
	if (!ptyId || typeof data !== "string") return;

	// Append to scrollback buffer (trim if over limit)
	let buffer = scrollbackBuffers.get(ptyId);
	if (!buffer) {
		buffer = [];
		scrollbackBuffers.set(ptyId, buffer);
	}
	buffer.push(data);

	// Trim buffer if over max bytes
	let totalBytes = (scrollbackSizes.get(buffer) ?? 0) + data.length;
	while (totalBytes > SCROLLBACK_MAX_BYTES && buffer.length > 1) {
		// biome-ignore lint/style/noNonNullAssertion: safe — guarded by length check
		const removed = buffer.shift()!;
		totalBytes -= removed.length;
	}

	// A single large frame must also respect the cap. Compact tiny chunks so
	// trimming and replay remain bounded during long-running, chatty commands.
	if (totalBytes > SCROLLBACK_MAX_BYTES) {
		buffer[0] = (buffer[0] ?? "").slice(-SCROLLBACK_MAX_BYTES);
		totalBytes = SCROLLBACK_MAX_BYTES;
	}
	if (buffer.length > 256) buffer.splice(0, buffer.length, buffer.join(""));
	scrollbackSizes.set(buffer, totalBytes);

	// Emit to listeners (bypasses Svelte reactivity)
	const listeners = outputListeners.get(ptyId);
	if (listeners) {
		for (const cb of listeners) {
			cb(data);
		}
	}
}

export function handlePtyTitle(
	msg: Extract<RelayMessage, { type: "pty_title" }>,
): void {
	const { ptyId } = msg;
	if (!ptyId || typeof msg.title !== "string") return;
	const title = sanitizeTabTitle(msg.title);
	if (!title) return;

	const newTabs = new Map(terminalState.tabs);
	const tab = newTabs.get(ptyId);
	if (!tab || tab.customTitle) return;
	if (tab.title === title) return;

	newTabs.set(ptyId, { ...tab, title });
	terminalState.tabs = newTabs;
}

export function handlePtyExited(
	msg: Extract<RelayMessage, { type: "pty_exited" }>,
): void {
	const { ptyId } = msg;
	if (!ptyId) return;

	const newTabs = new Map(terminalState.tabs);
	const tab = newTabs.get(ptyId);
	if (tab) {
		newTabs.set(ptyId, { ...tab, exited: true });
		terminalState.tabs = newTabs;
	}
}

export function handlePtyDeleted(
	msg: Extract<RelayMessage, { type: "pty_deleted" }>,
): void {
	const { ptyId } = msg;
	if (!ptyId) return;

	const newTabs = new Map(terminalState.tabs);
	newTabs.delete(ptyId);
	terminalState.tabs = newTabs;

	// Clean up scrollback, listeners, and xterm adapter
	scrollbackBuffers.delete(ptyId);
	outputListeners.delete(ptyId);
	terminalAdapters.delete(ptyId);

	// Switch to another tab if the deleted one was active
	if (terminalState.activeTabId === ptyId) {
		const remaining = Array.from(newTabs.keys());
		terminalState.activeTabId =
			// biome-ignore lint/style/noNonNullAssertion: safe — guarded by length check
			remaining.length > 0 ? remaining[remaining.length - 1]! : null;
	}

	// Close panel if no tabs left
	if (newTabs.size === 0) {
		terminalState.panelOpen = false;
		terminalState.ctrlArmed = false;
		terminalState.maximized = false;
	}
}

export function handlePtyError(
	msg: Extract<RelayMessage, { type: "error" }>,
): void {
	terminalState.pendingCreate = false;
	if (pendingCreateTimer !== null) {
		clearTimeout(pendingCreateTimer);
		pendingCreateTimer = null;
	}
	const errorText = msg.message || "Terminal creation failed";
	setTemporaryStatusMessage(errorText);
}

// ─── Actions ────────────────────────────────────────────────────────────────

/** Request a new terminal tab (sends pty_create). */
export function requestCreateTab(
	sendFn: (data: Record<string, unknown>) => unknown,
): void {
	if (terminalState.pendingCreate) return;
	if (terminalState.tabs.size >= terminalState.maxTabs) return;

	terminalState.pendingCreate = true;
	clearStatusMessageTimer();
	terminalState.statusMessage = "Creating terminal...";
	if (sendFn({ type: "pty_create" }) === false) {
		terminalState.pendingCreate = false;
		clearStatusMessageTimer();
		terminalState.statusMessage = "Reconnect before creating a terminal.";
		return;
	}

	// Timeout for creation
	pendingCreateTimer = setTimeout(() => {
		pendingCreateTimer = null;
		if (terminalState.pendingCreate) {
			terminalState.pendingCreate = false;
			setTemporaryStatusMessage("Terminal creation timed out");
		}
	}, PENDING_CREATE_TIMEOUT_MS);
}

/** Close a terminal tab (sends pty_close). */
export function requestCloseTab(
	ptyId: string,
	sendFn: (data: Record<string, unknown>) => unknown,
): void {
	if (sendFn({ type: "pty_close", ptyId }) === false) {
		clearStatusMessageTimer();
		terminalState.statusMessage = "Reconnect before closing this terminal.";
	}
}

/** Switch to a different tab. */
export function switchTab(ptyId: string): void {
	if (terminalState.tabs.has(ptyId)) {
		terminalState.activeTabId = ptyId;
	}
}

/** Rename a tab and lock it against automatic shell `pty_title` updates. */
export function renameTab(ptyId: string, title: string): void {
	const newTabs = new Map(terminalState.tabs);
	const tab = newTabs.get(ptyId);
	if (tab) {
		newTabs.set(ptyId, { ...tab, title, customTitle: true });
		terminalState.tabs = newTabs;
	}
}

/**
 * Toggle terminal panel open/closed.
 * When opening with no tabs, auto-creates a terminal (like claude-relay).
 * Requires a sendFn to send pty_create if needed.
 */
export function togglePanel(
	sendFn?: (data: Record<string, unknown>) => void,
): void {
	if (terminalState.panelOpen) {
		closePanel();
	} else {
		terminalState.panelOpen = true;
		// Auto-create a terminal if no tabs exist
		if (terminalState.tabs.size === 0 && sendFn) {
			requestCreateTab(sendFn);
		}
	}
}

/** Open the terminal panel. */
export function openPanel(): void {
	terminalState.panelOpen = true;
}

/** Close the terminal panel. */
export function closePanel(): void {
	terminalState.panelOpen = false;
	terminalState.ctrlArmed = false;
	terminalState.maximized = false;
}

/**
 * Get the total scrollback size in bytes for a given PTY.
 * Useful for monitoring buffer usage.
 */
export function getScrollbackSize(ptyId: string): number {
	const buffer = scrollbackBuffers.get(ptyId);
	if (!buffer) return 0;
	let total = 0;
	for (const chunk of buffer) total += chunk.length;
	return total;
}

/** Clean up all terminal state (on disconnect or destroy). */
export function destroyAll(): void {
	terminalState.tabs = new Map();
	terminalState.activeTabId = null;
	terminalState.panelOpen = false;
	terminalState.pendingCreate = false;
	terminalState.statusMessage = null;
	terminalState.ctrlArmed = false;
	terminalState.maximized = false;
	scrollbackBuffers.clear();
	outputListeners.clear();
	terminalAdapters.clear();
	if (pendingCreateTimer !== null) {
		clearTimeout(pendingCreateTimer);
		pendingCreateTimer = null;
	}
	clearStatusMessageTimer();
}
