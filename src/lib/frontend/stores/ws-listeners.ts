// ─── WebSocket Listener Registries ───────────────────────────────────────────
// Extracted from ws.svelte.ts — component-level message subscriptions.
// Some messages are best handled by the component that renders them,
// rather than stored globally. Components subscribe via these registries.

import type { RelayMessage } from "../types.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export type MessageListener = (msg: RelayMessage) => void;

// ─── Listener sets ──────────────────────────────────────────────────────────

export const fileBrowserListeners = new Set<MessageListener>();
export const fileHistoryListeners = new Set<MessageListener>();
export const projectListeners = new Set<MessageListener>();
export const directoryListeners = new Set<MessageListener>();

// Cache the latest `file_content` message so a lazy-loaded FileViewer chunk
// never misses the response that arrived while the component was importing.
let lastFileContentMsg: Extract<RelayMessage, { type: "file_content" }> | null =
	null;

export function setLastFileContent(
	msg: Extract<RelayMessage, { type: "file_content" }>,
): void {
	lastFileContentMsg = msg;
}

export function getLastFileContent(): Extract<
	RelayMessage,
	{ type: "file_content" }
> | null {
	return lastFileContentMsg;
}

export function clearLastFileContent(): void {
	lastFileContentMsg = null;
}

// ─── Subscription functions ─────────────────────────────────────────────────

/** Subscribe to file browser messages. Returns unsubscribe function. */
export function onFileBrowser(fn: MessageListener): () => void {
	fileBrowserListeners.add(fn);
	return () => fileBrowserListeners.delete(fn);
}

/** Subscribe to file history messages. Returns unsubscribe function. */
export function onFileHistory(fn: MessageListener): () => void {
	fileHistoryListeners.add(fn);
	return () => fileHistoryListeners.delete(fn);
}

/** Subscribe to project messages. Returns unsubscribe function. */
export function onProject(fn: MessageListener): () => void {
	projectListeners.add(fn);
	return () => projectListeners.delete(fn);
}

/** Subscribe to directory listing messages. Returns unsubscribe function. */
export function onDirectoryList(fn: MessageListener): () => void {
	directoryListeners.add(fn);
	return () => directoryListeners.delete(fn);
}
