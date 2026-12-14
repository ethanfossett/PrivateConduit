import { afterEach, describe, expect, it, vi } from "vitest";
import {
	clearAcceptedDraft,
	clearAllLocalDrafts,
	deleteSessionDrafts,
	draftKey,
	loadDraft,
	saveDraft,
} from "../../../src/lib/frontend/utils/drafts.js";

function createMemoryStorage(initial: Record<string, string> = {}) {
	const map = new Map<string, string>(Object.entries(initial));
	return {
		map,
		get length() {
			return map.size;
		},
		key(index: number) {
			return Array.from(map.keys())[index] ?? null;
		},
		getItem(key: string) {
			return map.has(key) ? (map.get(key) ?? null) : null;
		},
		setItem(key: string, value: string) {
			map.set(key, value);
		},
		removeItem(key: string) {
			map.delete(key);
		},
		clear() {
			map.clear();
		},
	};
}

afterEach(() => vi.unstubAllGlobals());

describe("durable text drafts", () => {
	it("isolates project/session pairs including separators", () => {
		expect(draftKey("a:b", "c")).not.toBe(draftKey("a", "b:c"));
		expect(draftKey("a", "same")).not.toBe(draftKey("b", "same"));
	});

	it("reads saved text after a reload and clears sent drafts", () => {
		const storage = createMemoryStorage({
			[draftKey("p", "reload")]: "survives reload",
		});
		vi.stubGlobal("localStorage", storage);
		expect(loadDraft(draftKey("p", "reload"))).toBe("survives reload");
		expect(saveDraft(draftKey("p", "reload"), "")).toBe(true);
		expect(storage.map.size).toBe(0);
	});

	it("reads localStorage as source of truth across tabs (M7)", () => {
		const storage = createMemoryStorage();
		vi.stubGlobal("localStorage", storage);
		const key = draftKey("p", "multi-tab");
		saveDraft(key, "tab 1 draft");
		expect(loadDraft(key)).toBe("tab 1 draft");

		// Simulate another tab updating or clearing localStorage directly
		storage.setItem(key, "tab 2 draft");
		expect(loadDraft(key)).toBe("tab 2 draft");

		storage.removeItem(key);
		expect(loadDraft(key)).toBe("");
	});

	it("keeps edits in memory when browser storage is full", () => {
		vi.stubGlobal("localStorage", {
			getItem: () => {
				throw new Error("denied");
			},
			setItem: () => {
				throw new Error("quota");
			},
		});
		const key = draftKey("p", "quota");
		expect(saveDraft(key, "do not lose me")).toBe(false);
		expect(loadDraft(key)).toBe("do not lose me");
	});

	it("purges text, :pdfs, and :submitted keys via deleteSessionDrafts and clearAllLocalDrafts", () => {
		const storage = createMemoryStorage({
			"other-app-key": "keep-me",
		});
		vi.stubGlobal("localStorage", storage);

		const chatBase = draftKey("conversation", "chat-1");
		saveDraft(chatBase, "hello");
		saveDraft(`${chatBase}:pdfs`, '[{"id":"f1"}]');
		saveDraft(`${chatBase}:submitted`, '{"requestId":"r1"}');

		const codeKey = draftKey("my-proj", "ses-2");
		saveDraft(codeKey, "code prompt");

		deleteSessionDrafts("conversation", "chat-1");
		expect(loadDraft(chatBase)).toBe("");
		expect(loadDraft(`${chatBase}:pdfs`)).toBe("");
		expect(loadDraft(`${chatBase}:submitted`)).toBe("");
		expect(loadDraft(codeKey)).toBe("code prompt");

		const cleared = clearAllLocalDrafts();
		expect(cleared).toBeGreaterThanOrEqual(1);
		expect(loadDraft(codeKey)).toBe("");
		expect(storage.getItem("other-app-key")).toBe("keep-me");
	});
});

it("clears an accepted draft after leaving the chat while preserving newer edits", () => {
	const storage = createMemoryStorage();
	vi.stubGlobal("localStorage", storage);
	const key = draftKey("p", "late-acceptance");
	saveDraft(key, "sent snapshot");
	expect(clearAcceptedDraft(key, "sent snapshot")).toBe(true);
	expect(loadDraft(key)).toBe("");
	saveDraft(key, "a newer draft");
	expect(clearAcceptedDraft(key, "sent snapshot")).toBe(false);
	expect(loadDraft(key)).toBe("a newer draft");
});
