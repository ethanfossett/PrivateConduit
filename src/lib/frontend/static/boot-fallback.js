(() => {
	const screen = document.getElementById("boot-screen");
	const button = document.getElementById("boot-reload");
	if (!screen || !button) return;

	function failed() {
		if (!screen || !screen.isConnected) return;
		const heading = screen.querySelector("h1");
		if (heading) heading.textContent = "Private Conduit could not open";
		const detail = document.getElementById("boot-detail");
		if (detail) {
			detail.textContent =
				"Check your connection, then reload. Saved drafts remain on this device.";
		}
		if (button) button.hidden = false;
	}

	button.addEventListener("click", () => location.reload());
	window.addEventListener("error", failed, true);
	window.addEventListener("unhandledrejection", failed);
	setTimeout(failed, 12000);
})();
