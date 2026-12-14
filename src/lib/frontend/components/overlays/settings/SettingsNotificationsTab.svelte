<!-- ─── Settings: Notifications Tab ───────────────────────────────────────── -->
<!-- Push notifications, browser alerts, sound toggles, and push test trigger. -->

<script lang="ts">
	import { setPushActive } from "../../../stores/ws.svelte.js";
	import { createFrontendLogger } from "../../../utils/logger.js";
	import {
		getNotifSettings,
		type NotifSettings,
		saveNotifSettings,
	} from "../../../utils/notif-settings.js";
	import ToggleSetting from "../../shared/ToggleSetting.svelte";

	const log = createFrontendLogger("push");

	let notifSettings: NotifSettings = $state(getNotifSettings());
	let pushBlocked = $state(
		typeof Notification !== "undefined" && Notification.permission === "denied",
	);
	let browserBlocked = $state(
		typeof Notification !== "undefined" && Notification.permission === "denied",
	);
	let pushBusy = $state(false);
	let pushError = $state("");
	let pushTestStatus = $state("");
	let pushTestBusy = $state(false);

	const pushUnavailable =
		typeof Notification === "undefined" ||
		!("serviceWorker" in navigator) ||
		(typeof window !== "undefined" && !window.isSecureContext);

	async function testPush() {
		pushTestBusy = true;
		pushTestStatus = "";
		try {
			const registration = await navigator.serviceWorker.getRegistration();
			const subscription = await registration?.pushManager.getSubscription();
			if (!subscription) {
				pushTestStatus =
					"Enable push notifications again to register this device.";
				return;
			}
			const response = await fetch("/api/push/test", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Conduit-Request": "1",
				},
				body: JSON.stringify({ endpoint: subscription.endpoint }),
			});
			pushTestStatus = response.ok
				? "The push service accepted the test. Check Notification Center."
				: "The push service did not accept this test. Try enabling push again.";
		} catch {
			pushTestStatus = "The server could not be reached to send the test.";
		} finally {
			pushTestBusy = false;
		}
	}

	async function togglePush(): Promise<void> {
		if (pushBusy) return;
		pushBusy = true;
		pushError = "";
		try {
			if (!notifSettings.push) {
				if (pushUnavailable) {
					pushError = "Push notifications require a secure connection (HTTPS).";
					return;
				}
				const permission = await Notification.requestPermission();
				pushBlocked = permission === "denied";
				if (permission !== "granted") return;
				const { enablePushSubscription } = await import(
					"../../../utils/notifications.js"
				);
				await enablePushSubscription();
				notifSettings.push = true;
				saveNotifSettings(notifSettings);
				setPushActive(true);
				try {
					const swReg = await navigator.serviceWorker.getRegistration();
					if (swReg?.active) {
						await swReg.showNotification("Push Enabled", {
							body: "Push notifications are now active.",
							tag: "opencode-push-enabled",
						});
					}
				} catch {
					/* non-fatal */
				}
			} else {
				notifSettings.push = false;
				saveNotifSettings(notifSettings);
				setPushActive(false);
				// Use getRegistration() — never hangs, unlike .ready which
				// blocks forever if the SW was evicted by the OS.
				const swReg = await navigator.serviceWorker.getRegistration();
				if (swReg?.active) {
					try {
						await swReg.showNotification("Push Disabled", {
							body: "Browser alerts will be used instead.",
							tag: "opencode-push-disabled",
						});
					} catch {
						/* non-fatal */
					}
					const sub = await swReg.pushManager.getSubscription();
					if (sub) {
						const endpoint = sub.endpoint;
						await sub.unsubscribe();
						await fetch("/api/push/unsubscribe", {
							method: "POST",
							headers: {
								"Content-Type": "application/json",
								"X-Conduit-Request": "1",
							},
							body: JSON.stringify({ endpoint }),
						});
					}
				}
			}
		} catch (err) {
			log.warn("Toggle failed:", err);
			notifSettings.push = false;
			setPushActive(false);
			pushError =
				err instanceof Error
					? err.message
					: "Push notification setup failed.";
		} finally {
			saveNotifSettings(notifSettings);
			pushBusy = false;
		}
	}

	async function toggleBrowser(): Promise<void> {
		const newValue = !notifSettings.browser;
		if (newValue && typeof Notification !== "undefined") {
			if (Notification.permission === "denied") {
				browserBlocked = true;
				return;
			}
			if (Notification.permission !== "granted") {
				const perm = await Notification.requestPermission();
				browserBlocked = perm === "denied";
				if (perm !== "granted") return;
			}
			try {
				const n = new Notification("Browser Alerts Enabled", {
					body: "You will be notified when tasks complete.",
					tag: "opencode-browser-test",
				});
				setTimeout(() => n.close(), 5000);
			} catch {
				/* */
			}
		}
		notifSettings.browser = newValue;
		saveNotifSettings(notifSettings);
	}

	function toggleSound(): void {
		notifSettings.sound = !notifSettings.sound;
		saveNotifSettings(notifSettings);
	}
</script>

<div class="space-y-2">
	<ToggleSetting
		icon="smartphone"
		label="Push notifications"
		description="Receive push notifications even when the tab is closed"
		checked={notifSettings.push}
		onchange={togglePush}
		disabled={pushBusy || pushUnavailable}
		dimmed={pushUnavailable}
		class="bg-bg-surface border border-border rounded-xl px-4 py-3.5 gap-4 font-brand {pushBusy || pushUnavailable ? 'opacity-60' : ''}"
	/>
	{#if notifSettings.push && !pushUnavailable}
		<div class="px-2 py-1.5 text-xs">
			<button type="button" class="text-accent hover:text-accent-hover underline max-md:min-h-[44px] inline-flex items-center cursor-pointer bg-transparent border-none" disabled={pushTestBusy} onclick={testPush}>Send test notification</button>
			{#if pushTestStatus}<p class="mt-1 text-text-muted" role="status">{pushTestStatus}</p>{/if}
		</div>
	{/if}
	<ToggleSetting
		icon="bell"
		label="Browser alerts"
		description="Show desktop notifications when tasks complete"
		checked={notifSettings.browser}
		onchange={toggleBrowser}
		class="bg-bg-surface border border-border rounded-xl px-4 py-3.5 gap-4 font-brand"
	/>
	<ToggleSetting
		icon="volume-2"
		label="Sound"
		description="Play a sound when notifications are triggered"
		checked={notifSettings.sound}
		onchange={toggleSound}
		class="bg-bg-surface border border-border rounded-xl px-4 py-3.5 gap-4 font-brand"
	/>
	{#if pushUnavailable}
		<div class="px-2 py-1.5 text-xs text-text-muted">Push notifications require HTTPS. Enable a certificate in the CLI settings.</div>
	{:else if pushError}
		<div class="px-2 py-1.5 text-xs text-error">{pushError}</div>
	{:else if pushBlocked}
		<div class="px-2 py-1.5 text-xs text-error">Push notifications are blocked by your browser. Update site settings to allow notifications.</div>
	{:else if browserBlocked}
		<div class="px-2 py-1.5 text-xs text-error">Browser alerts are blocked. Update site settings to allow notifications.</div>
	{/if}
	<button type="button" class="min-h-[44px] px-2 text-sm text-accent hover:text-accent-hover underline cursor-pointer bg-transparent border-none" onclick={() => window.dispatchEvent(new Event("conduit:alerts"))}>Open alert history and privacy controls</button>
</div>
