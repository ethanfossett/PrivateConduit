/** Text drafts survive reloads, service restarts and project changes. Storage
 * failures fall back to memory so unavailable browser storage never blocks chat.
 *
 * `localStorage` is the source of truth when available so multi-tab edits and
 * deletions never diverge; `storage` events keep the fallback cache aligned. */

export const DRAFT_KEY_PREFIX = "conduit.draft.v1:";

const memory = new Map<string, string>();
let storageListenerInstalled = false;

function ensureStorageSyncListener(): void {
	if (storageListenerInstalled || typeof window === "undefined") return;
	storageListenerInstalled = true;
	window.addEventListener("storage", (event: StorageEvent) => {
		if (event.key === null) {
			memory.clear();
			return;
		}
		if (!event.key.startsWith(DRAFT_KEY_PREFIX)) return;
		if (event.newValue === null || event.newValue === "") {
			memory.delete(event.key);
		} else {
			memory.set(event.key, event.newValue);
		}
	});
}

export function draftKey(project: string, sessionId: string): string {
	return `${DRAFT_KEY_PREFIX}${encodeURIComponent(project)}:${encodeURIComponent(sessionId)}`;
}

export function loadDraft(key: string): string {
	ensureStorageSyncListener();
	try {
		const stored = localStorage.getItem(key);
		if (stored !== null) {
			memory.set(key, stored);
			return stored;
		}
		// Authoritative absence in localStorage clears any stale in-memory copy
		memory.delete(key);
		return "";
	} catch {
		return memory.get(key) ?? "";
	}
}

/** Returns false when this draft could only be retained in memory. */
export function saveDraft(key: string, text: string): boolean {
	ensureStorageSyncListener();
	if (text) memory.set(key, text);
	else memory.delete(key);
	try {
		if (text) localStorage.setItem(key, text);
		else localStorage.removeItem(key);
		return true;
	} catch {
		return false;
	}
}

/** Acceptance can arrive after navigation. Clear the accepted snapshot without
 * erasing newer text authored while the request was in flight. Returns true when
 * the stored draft still matched the submitted snapshot and was cleared. */
export function clearAcceptedDraft(
	key: string,
	submittedText: string,
): boolean {
	if (loadDraft(key) !== submittedText) return false;
	saveDraft(key, "");
	return true;
}

/** Purge text draft, PDF draft, and pending submission receipt for a session/chat. */
export function deleteSessionDrafts(project: string, sessionId: string): void {
	const base = draftKey(project, sessionId);
	saveDraft(base, "");
	saveDraft(`${base}:pdfs`, "");
	saveDraft(`${base}:submitted`, "");
}

/** Clear ALL Conduit drafts, `:pdfs`, and `:submitted` keys from localStorage & memory. */
export function clearAllLocalDrafts(): number {
	ensureStorageSyncListener();
	let cleared = 0;
	const removedKeys = new Set<string>();
	for (const key of memory.keys()) {
		if (key.startsWith(DRAFT_KEY_PREFIX)) {
			removedKeys.add(key);
		}
	}
	memory.clear();
	try {
		const keysToRemove: string[] = [];
		for (let i = 0; i < localStorage.length; i++) {
			const k = localStorage.key(i);
			if (k?.startsWith(DRAFT_KEY_PREFIX)) {
				keysToRemove.push(k);
			}
		}
		for (const k of keysToRemove) {
			localStorage.removeItem(k);
			removedKeys.add(k);
		}
	} catch {
		// localStorage unavailable; memory already cleared
	}
	cleared = removedKeys.size;
	return cleared;
}
