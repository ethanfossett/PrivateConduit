<!-- ─── App Root ────────────────────────────────────────────────────────────── -->
<!-- Root component with client-side routing. Lazy-loads top-level pages via -->
<!-- dynamic import() so opening /chat or /auth never pulls workspace code. -->

<script lang="ts">
	import type { Component } from "svelte";
	import DisplayRecovery from "./components/shared/DisplayRecovery.svelte";
	import { recordDisplayError } from "./utils/display-error.js";
	import { getCurrentRoute, type Route } from "./stores/router.svelte.js";
	import WorkspaceCover from "./components/overlays/WorkspaceCover.svelte";
	import AlertsPanel from "./components/overlays/AlertsPanel.svelte";
	import ConfirmModal from "./components/overlays/ConfirmModal.svelte";
	import NotificationStack from "./components/overlays/NotificationStack.svelte";

	const route = $derived(getCurrentRoute());

	type PageKey = Route["page"];

	const pageCache = new Map<PageKey, Promise<Component>>();

	function loadPage(page: PageKey): Promise<Component> {
		const cached = pageCache.get(page);
		if (cached) return cached;
		let loader: Promise<{ default: Component }>;
		switch (page) {
			case "chat":
				loader = import("./components/layout/ChatLayout.svelte");
				break;
			case "conversation":
				loader = import("./pages/ConversationPage.svelte");
				break;
			case "dashboard":
				loader = import("./pages/DashboardPage.svelte");
				break;
			case "auth":
				loader = import("./pages/PinPage.svelte");
				break;
			case "setup":
				loader = import("./pages/SetupPage.svelte");
				break;
		}
		const promise = loader
			.then((mod) => mod.default)
			.catch((err: unknown) => {
				pageCache.delete(page);
				throw err;
			});
		pageCache.set(page, promise);
		return promise;
	}

	const pagePromise = $derived(loadPage(route.page));
</script>

<svelte:boundary onerror={recordDisplayError}>
{#await pagePromise}
	<div class="grid h-dvh place-content-center bg-bg text-sm text-text-muted" role="status">
		Loading…
	</div>
{:then PageComponent}
	<PageComponent />
{:catch _error}
	<DisplayRecovery retry={() => {
		pageCache.delete(route.page);
		window.location.reload();
	}} />
{/await}

<NotificationStack />
<ConfirmModal />
<AlertsPanel />
<WorkspaceCover />

{#snippet failed(_error, reset)}
	<DisplayRecovery retry={reset} />
{/snippet}
</svelte:boundary>
