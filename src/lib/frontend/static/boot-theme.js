(() => {
	try {
		const root = document.documentElement;
		const v = localStorage.getItem("conduit-theme-vars");
		let bg = "";
		if (v) {
			const o = JSON.parse(v);
			const keys = Object.keys(o);
			for (let i = 0; i < keys.length; i++) {
				const k = keys[i];
				root.style.setProperty(k, o[k]);
			}
			if (o["--color-bg"]) bg = o["--color-bg"];
		}
		const vt = localStorage.getItem("conduit-theme-variant");
		if (vt === "light") root.classList.add("light-theme");
		else if (vt === "dark") root.classList.add("dark-theme");
		else root.classList.add("dark-theme");

		const surface = localStorage.getItem("conduit-theme-surface");
		const savedTheme = localStorage.getItem("conduit-theme");
		if (
			surface === "glass" ||
			(!surface &&
				(!savedTheme ||
					savedTheme === "default" ||
					savedTheme === "conduit" ||
					savedTheme === "opencode-light" ||
					savedTheme === "private-conduit-dark-glass" ||
					savedTheme === "private-conduit-light-glass"))
		) {
			root.classList.add("theme-glass");
		}

		const rt = localStorage.getItem("conduit-reduced-transparency");
		if (rt === "1" || rt === "true") {
			root.classList.add("reduced-transparency");
		}

		const meta = document.querySelector('meta[name="theme-color"]');
		if (meta && bg) meta.setAttribute("content", bg);
	} catch {
		// Ignore storage or JSON errors before hydration
	}
})();
