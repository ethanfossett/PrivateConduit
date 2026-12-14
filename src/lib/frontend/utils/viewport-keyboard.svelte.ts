// ─── Visual Viewport Keyboard-Height Tracker ─────────────────────────────────
// Shared across ChatLayout (Code) and ConversationPage (Chat).
// Tracks `window.visualViewport.height` independently of `window.innerWidth`
// so soft-keyboard avoidance works in portrait AND iPhone/iPad landscape
// (>= 768px) whenever the visual viewport shrinks below `window.innerHeight`.

export function observeVisualViewportHeight(
	onChange: (height: number | null) => void,
): () => void {
	if (typeof window === "undefined") {
		onChange(null);
		return () => {};
	}

	function sync(): void {
		const vv = window.visualViewport;
		if (!vv) {
			onChange(null);
			return;
		}
		const nextHeight = Math.round(vv.height);
		onChange(
			nextHeight > 0 && nextHeight < window.innerHeight ? nextHeight : null,
		);
	}

	sync();
	window.addEventListener("resize", sync);
	window.addEventListener("orientationchange", sync);
	const vv = window.visualViewport;
	vv?.addEventListener("resize", sync);
	vv?.addEventListener("scroll", sync);

	return () => {
		window.removeEventListener("resize", sync);
		window.removeEventListener("orientationchange", sync);
		vv?.removeEventListener("resize", sync);
		vv?.removeEventListener("scroll", sync);
	};
}
