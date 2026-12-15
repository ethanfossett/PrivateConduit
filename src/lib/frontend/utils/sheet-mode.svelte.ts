// ─── Shared Sheet Mode Media Query Helper ───────────────────────────────────
// Determines whether composer popovers should render as native
// <dialog>.showModal() bottom sheets (.glass-dialog) instead of anchored
// .glass-modal popovers: true on touch/coarse pointers or short viewports
// (<= 500px height, e.g. iPhone landscape 844x390) so nothing ever clips.

const SHEET_MEDIA_QUERY = "(pointer: coarse), (max-height: 500px)";

export function isSheetViewport(): boolean {
	if (
		typeof window === "undefined" ||
		typeof window.matchMedia !== "function"
	) {
		return false;
	}
	return window.matchMedia(SHEET_MEDIA_QUERY).matches;
}

export function observeSheetViewport(
	onChange: (isSheet: boolean) => void,
): () => void {
	if (
		typeof window === "undefined" ||
		typeof window.matchMedia !== "function"
	) {
		onChange(false);
		return () => {};
	}
	const mq = window.matchMedia(SHEET_MEDIA_QUERY);
	onChange(mq.matches);
	const handleChange = (event: MediaQueryListEvent) => {
		onChange(event.matches);
	};
	mq.addEventListener("change", handleChange);
	return () => {
		mq.removeEventListener("change", handleChange);
	};
}

export function syncModalDialog(
	el: HTMLDialogElement | undefined,
	open: boolean,
): void {
	if (!el) return;
	if (open) {
		if (!el.open) {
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
	}
}
