<script lang="ts">
	import { onMount } from "svelte";
	import { registerPushSubscription, saveAlertDetails, showAlertDetails } from "../../utils/notifications.js";
	import { coverWhenAway, setCoverWhenAway } from "../../utils/workspace-cover.js";
	import { replaceRoute } from "../../stores/router.svelte.js";

	interface Alert {
		id: string;
		createdAt: number;
		title: string;
		body: string;
		href: string;
	}

	let dialog: HTMLDialogElement;
	let entries = $state<Alert[]>([]);
	let loading = $state(false);
	let historyError = $state("");
	let privacyStatus = $state("");
	let detailed = $state(false);
	let saving = $state(false);
	let coverAutomatically = $state(false);
	let clearing = $state(false);
	let confirmClear = $state(false);

	async function refresh() {
		if (loading) return;
		loading = true;
		historyError = "";
		try {
			const response = await fetch("/api/push/history");
			if (response.status === 401) {
				dialog.close();
				const next = window.location.pathname + window.location.search;
				replaceRoute(`/auth?${new URLSearchParams({ next })}`);
				return;
			}
			if (!response.ok) throw new Error("Alert history unavailable");
			entries = (await response.json()).entries;
		} catch {
			historyError = "Could not load alerts. Try refreshing.";
		} finally {
			loading = false;
		}
	}

	onMount(() => {
		const open = () => {
			if (dialog.open) return;
			entries = [];
			confirmClear = false;
			detailed = showAlertDetails();
			coverAutomatically = coverWhenAway();
			privacyStatus = "";
			dialog.showModal();
			void refresh();
		};
		window.addEventListener("conduit:alerts", open);
		return () => window.removeEventListener("conduit:alerts", open);
	});

	async function clearHistory() {
		clearing = true;
		historyError = "";
		try {
			const response = await fetch("/api/push/history", {
				method: "DELETE",
				headers: { "X-Conduit-Request": "1" },
			});
			if (!response.ok) throw new Error("Could not clear alerts");
			entries = [];
			confirmClear = false;
		} catch {
			historyError = "Could not clear alerts. Try again when connected.";
		} finally {
			clearing = false;
		}
	}

	function updateCover(enabled: boolean) {
		try {
			setCoverWhenAway(enabled);
			coverAutomatically = enabled;
			privacyStatus = "";
		} catch {
			privacyStatus = "This browser could not save the cover preference.";
		}
	}

	async function updatePrivacy(show: boolean) {
		saving = true;
		privacyStatus = "";
		try {
			saveAlertDetails(show);
			detailed = show;
			const registration = await navigator.serviceWorker?.getRegistration();
			const subscription = await registration?.pushManager?.getSubscription();
			if (subscription && !(await registerPushSubscription(subscription, show))) {
				throw new Error("Push preference unavailable");
			}
			privacyStatus = "Saved for this device.";
		} catch {
			privacyStatus = "Could not confirm the setting with the relay. Try again when connected.";
		} finally {
			saving = false;
		}
	}
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<dialog
	bind:this={dialog}
	aria-labelledby="alerts-title"
	onclick={(e) => {
		if (e.target === dialog) dialog.close();
	}}
	class="glass-dialog m-auto max-h-[85dvh] w-[calc(100%-1.5rem)] max-w-lg overflow-hidden rounded-2xl p-0"
>
	<div class="flex max-h-[85dvh] flex-col">
		<header class="flex items-center justify-between gap-4 border-b border-border px-4 py-2">
			<h2 id="alerts-title" class="text-lg font-semibold">Alerts</h2>
			<button type="button" class="min-h-[44px] px-3 text-sm text-text-muted" onclick={() => dialog.close()}>Close</button>
		</header>
		<div class="overflow-y-auto overscroll-contain px-4 pb-4">
			<label class="flex min-h-[54px] items-center justify-between gap-4 border-b border-border py-3 text-sm">
				<span>
					<span class="block font-medium">Show details in system notifications</span>
					<span class="block text-xs text-text-muted">Allow project names and session titles on this device’s lock screen.</span>
				</span>
				<input type="checkbox" checked={detailed} disabled={saving} onchange={(event) => void updatePrivacy(event.currentTarget.checked)} class="size-5 shrink-0" />
			</label>
			<label class="flex min-h-[54px] items-center justify-between gap-4 border-b border-border py-3 text-sm">
				<span>
					<span class="block font-medium">Cover workspace when switching apps</span>
					<span class="block text-xs text-text-muted">Hide the workspace until you choose to reveal it.</span>
				</span>
				<input type="checkbox" checked={coverAutomatically} onchange={(event) => updateCover(event.currentTarget.checked)} class="size-5 shrink-0" />
			</label>
			<button type="button" class="min-h-[44px] text-sm underline" onclick={() => {
				dialog.close();
				window.dispatchEvent(new Event("conduit:cover"));
			}}>Cover workspace now</button>
			{#if privacyStatus}<p class="mt-2 text-xs text-text-muted" role="status">{privacyStatus}</p>{/if}
			<div class="flex items-center justify-between gap-3 pt-3">
				<h3 class="text-sm font-medium">Recent alerts</h3>
				<button type="button" class="min-h-[44px] px-2 text-sm underline" disabled={loading || clearing} onclick={refresh}>Refresh</button>
			</div>
			{#if historyError}
				<p class="py-2 text-sm text-error" role="status">{historyError}</p>
			{:else if !loading && !entries.length}
				<p class="py-2 text-sm text-text-muted">No recent alerts.</p>
			{/if}
			{#if confirmClear}
				<div class="rounded-lg border border-border p-3 text-sm">
					<p>Clear recent alerts for every device connected to this relay?</p>
					<div class="flex gap-3">
						<button type="button" class="min-h-[44px] text-error underline" disabled={clearing} onclick={clearHistory}>Clear alerts</button>
						<button type="button" class="min-h-[44px] underline" disabled={clearing} onclick={() => confirmClear = false}>Cancel</button>
					</div>
				</div>
			{:else if entries.length}
				<button type="button" class="min-h-[44px] text-sm text-text-muted underline" disabled={loading} onclick={() => confirmClear = true}>Clear alert history</button>
			{/if}
			<ul class="divide-y divide-border">
				{#each entries as alert (alert.id)}
					<li>
						<a href={alert.href} class="block rounded-md py-3 hover:bg-bg-alt">
							<span class="block break-words text-sm font-medium">{alert.title}</span>
							<span class="block whitespace-pre-line break-words text-sm text-text-muted">{alert.body}</span>
							<time datetime={new Date(alert.createdAt).toISOString()} class="text-xs text-text-muted">{new Date(alert.createdAt).toLocaleString()}</time>
						</a>
					</li>
				{/each}
			</ul>
		</div>
	</div>
</dialog>
