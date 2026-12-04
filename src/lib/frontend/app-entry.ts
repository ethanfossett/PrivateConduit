import { mount } from "svelte";
import App from "./App.svelte";
import { initTheme } from "./stores/theme.svelte.js";
import {
	initSWNavigationListener,
	setPushActive,
} from "./stores/ws-notifications.js";
import { recordDisplayError } from "./utils/display-error.js";
import { getNotifSettings } from "./utils/notif-settings.js";

const target = document.getElementById("app");
if (!target) throw new Error("Missing #app mount point");

// Initialize theme before mount to avoid flash of unstyled content.
// The inline script in index.html applies cached vars instantly; this
// loads the full theme list from the server and reconciles state.
// Cached theme variables are already applied by index.html. Network theme
// loading must not block mounting the composer and connection controls.
mount(App, { target });
document.getElementById("boot-screen")?.remove();
void initTheme().catch(recordDisplayError);
window.addEventListener("error", (event) => {
	if (event.error) recordDisplayError(event.error);
});
window.addEventListener("unhandledrejection", (event) =>
	recordDisplayError(event.reason),
);
initSWNavigationListener();

// Offline navigation works independently of notification permission. Never
// request push permission or reload the current page during worker updates.
if (
	"serviceWorker" in navigator &&
	window.isSecureContext &&
	!import.meta.env.DEV
) {
	void navigator.serviceWorker
		.register("/sw.js", { scope: "/", updateViaCache: "none" })
		.then(async (registration) => {
			if (!getNotifSettings().push || !registration.pushManager) return;
			const subscription = await registration.pushManager.getSubscription();
			if (!subscription) return;
			const response = await fetch("/api/push/subscribe", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ subscription: subscription.toJSON() }),
			});
			if (response.ok && getNotifSettings().push) setPushActive(true);
		})
		.catch((error: unknown) => {
			console.warn("[pwa] Service worker registration failed:", error);
		});
}
