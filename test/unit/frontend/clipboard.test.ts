// @vitest-environment jsdom
// ─── Clipboard Utility Tests ─────────────────────────────────────────────────
// Verifies modern navigator.clipboard.writeText path and the iOS Safari +
// top-layer <dialog[open]>-safe fallback mounting a readonly 16px <textarea>.

import { afterEach, describe, expect, it, vi } from "vitest";
import { copyToClipboard } from "../../../src/lib/frontend/utils/clipboard.js";

const originalClipboard = navigator.clipboard;
const originalExecCommand = document.execCommand;

afterEach(() => {
	document.body.innerHTML = "";
	Object.defineProperty(navigator, "clipboard", {
		value: originalClipboard,
		configurable: true,
		writable: true,
	});
	document.execCommand = originalExecCommand;
	vi.restoreAllMocks();
});

describe("copyToClipboard", () => {
	it("uses navigator.clipboard.writeText when available and succeeds", async () => {
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", {
			value: { writeText },
			configurable: true,
			writable: true,
		});

		const ok = await copyToClipboard("hello clipboard");
		expect(ok).toBe(true);
		expect(writeText).toHaveBeenCalledWith("hello clipboard");
	});

	it("falls back to readonly 16px fixed textarea in document.body when Clipboard API rejects", async () => {
		Object.defineProperty(navigator, "clipboard", {
			value: {
				writeText: vi.fn().mockRejectedValue(new Error("NotAllowedError")),
			},
			configurable: true,
			writable: true,
		});

		let observedTextarea: HTMLTextAreaElement | null = null;
		let observedParent: Node | null = null;
		const setSelectionSpy = vi.spyOn(
			HTMLTextAreaElement.prototype,
			"setSelectionRange",
		);
		const focusSpy = vi.spyOn(HTMLTextAreaElement.prototype, "focus");
		const selectSpy = vi.spyOn(HTMLTextAreaElement.prototype, "select");

		document.execCommand = vi.fn((cmd: string) => {
			if (cmd === "copy") {
				observedTextarea = document.querySelector("textarea");
				observedParent = observedTextarea?.parentNode ?? null;
				return true;
			}
			return false;
		});

		const text = "line 1\nline 2";
		const ok = await copyToClipboard(text);
		expect(ok).toBe(true);
		expect(observedParent).toBe(document.body);
		expect(observedTextarea).not.toBeNull();
		// biome-ignore lint/style/noNonNullAssertion: asserted non-null above
		const ta = observedTextarea!;
		expect(ta.readOnly).toBe(true);
		expect(ta.style.fontSize).toBe("16px");
		expect(ta.style.position).toBe("fixed");
		expect(ta.style.opacity).toBe("0");
		expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
		expect(selectSpy).toHaveBeenCalledTimes(1);
		expect(setSelectionSpy).toHaveBeenCalledWith(0, text.length);
		// Cleaned up after copy
		expect(document.querySelector("textarea")).toBeNull();
	});

	it("mounts fallback textarea inside an open <dialog[open]> so top-layer modal inertness does not block copy", async () => {
		Object.defineProperty(navigator, "clipboard", {
			value: undefined,
			configurable: true,
			writable: true,
		});

		const dialog = document.createElement("dialog");
		dialog.setAttribute("open", "");
		document.body.appendChild(dialog);

		let observedParent: Node | null = null;
		document.execCommand = vi.fn(() => {
			const ta = dialog.querySelector("textarea");
			observedParent = ta?.parentNode ?? null;
			return true;
		});

		const ok = await copyToClipboard("modal selection");
		expect(ok).toBe(true);
		expect(observedParent).toBe(dialog);
		expect(dialog.querySelector("textarea")).toBeNull();
	});

	it("returns false and cleans up textarea when execCommand fails or throws", async () => {
		Object.defineProperty(navigator, "clipboard", {
			value: undefined,
			configurable: true,
			writable: true,
		});

		document.execCommand = vi.fn(() => {
			throw new Error("execCommand unsupported");
		});

		const ok = await copyToClipboard("will fail");
		expect(ok).toBe(false);
		expect(document.querySelector("textarea")).toBeNull();
	});
});
