// ─── Clipboard Utility ───────────────────────────────────────────────────────
// Copy text to clipboard with iOS Safari & top-layer <dialog>-safe fallback.

/**
 * Copy text to the system clipboard.
 * Uses the modern Clipboard API with an iOS- & `<dialog>.showModal()`-safe
 * temporary `<textarea readonly>` fallback mounted inside any active modal
 * dialog (because `document.body` is inert while a modal `<dialog>` is open).
 * Call synchronously inside a user-gesture handler so iOS Safari preserves
 * clipboard activation.
 * Returns true on success, false on failure.
 */
export async function copyToClipboard(text: string): Promise<boolean> {
	// Modern Clipboard API
	if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
		try {
			await navigator.clipboard.writeText(text);
			return true;
		} catch {
			// Fall through to legacy method
		}
	}

	// Legacy fallback: temporary readonly textarea mounted inside top-layer
	// <dialog[open]> when present so it is not blocked by modal inertness.
	if (typeof document === "undefined") return false;
	let textarea: HTMLTextAreaElement | null = null;
	try {
		const activeEl = document.activeElement as HTMLElement | null;
		textarea = document.createElement("textarea");
		textarea.value = text;
		textarea.readOnly = true;
		textarea.setAttribute("readonly", "");
		textarea.setAttribute("aria-hidden", "true");
		textarea.style.position = "fixed";
		textarea.style.top = "0";
		textarea.style.left = "0";
		textarea.style.width = "1px";
		textarea.style.height = "1px";
		textarea.style.padding = "0";
		textarea.style.border = "0";
		textarea.style.outline = "none";
		textarea.style.opacity = "0";
		textarea.style.fontSize = "16px";

		const openDialogs = document.querySelectorAll("dialog[open]");
		const container =
			openDialogs.length > 0
				? (openDialogs[openDialogs.length - 1] ?? document.body)
				: document.body;
		if (!container) return false;

		container.appendChild(textarea);
		textarea.focus({ preventScroll: true });
		textarea.select();
		textarea.setSelectionRange(0, text.length);
		const success = document.execCommand("copy");

		if (
			activeEl &&
			activeEl !== textarea &&
			typeof activeEl.focus === "function"
		) {
			try {
				activeEl.focus({ preventScroll: true });
			} catch {
				/* ignore focus restoration failures */
			}
		}
		return success;
	} catch {
		return false;
	} finally {
		if (textarea?.parentNode) {
			textarea.parentNode.removeChild(textarea);
		}
	}
}
