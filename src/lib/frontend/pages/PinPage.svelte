<!-- ─── PinPage ──────────────────────────────────────────────────────────────── -->
<!-- PIN entry page for authentication. Centered card on dark background with -->
<!-- 6-digit input, auto-submit, and lockout handling. -->

<!-- svelte-ignore state_referenced_locally -->
<script lang="ts">
	import { onMount } from "svelte";
	import BrandMark from "../components/shared/BrandMark.svelte";
	import { replaceRoute } from "../stores/router.svelte.js";
	import { restorePushSubscription } from "../stores/ws-notifications.js";

	// ─── Props ──────────────────────────────────────────────────────────────────

	let {
		initialError = "",
		initialDisabled = false,
	}: {
		/** Initial error message (for Storybook). */
		initialError?: string;
		/** Initial disabled state (for Storybook). */
		initialDisabled?: boolean;
	} = $props();

	// ─── State ──────────────────────────────────────────────────────────────────
	// Props are used as seed values only; the component owns the mutable state.

	let pin = $state("");
	let error = $state(initialError);
	let disabled = $state(initialDisabled);
	let inputEl: HTMLInputElement | undefined = $state(undefined);

	// ─── Focus on mount ─────────────────────────────────────────────────────────

	onMount(() => {
		inputEl?.focus();
	});

	// ─── Submit logic ───────────────────────────────────────────────────────────

	async function submitPin() {
		if (pin.length < 4) {
			error = "PIN must be 4-8 digits";
			return;
		}
		try {
			const res = await fetch("/auth", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Conduit-Request": "1",
				},
				body: JSON.stringify({ pin }),
			});
			const data = await res.json();
			if (data.ok) {
				// Use client-side navigation instead of window.location.href
				// to avoid the server's single-project 302 redirect, which
				// would dump the user into ChatLayout's ConnectOverlay with
				// no way to navigate back to the dashboard.
				const next = new URLSearchParams(window.location.search).get("next");
				let destination = "/";
				try {
					const target = next?.startsWith("/") ? new URL(next, window.location.origin) : null;
					if (target?.origin === window.location.origin &&
						(target.pathname === "/chat" || target.pathname === "/chat/" ||
							/^\/p\/[^/]+(?:\/s\/[^/]+)?\/?$/.test(target.pathname))) {
						destination = target.pathname + target.search;
					}
				} catch {
					// A malformed target falls back to the dashboard.
				}
				replaceRoute(destination);
				void restorePushSubscription();
				return;
			}
			if (data.locked) {
				disabled = true;
				error = `Too many attempts. Try again in ${Math.ceil(data.retryAfter / 60)} min`;
				setTimeout(() => {
					disabled = false;
					error = "";
					inputEl?.focus();
				}, data.retryAfter * 1000);
				return;
			}
			let msg = "Wrong PIN";
			if (typeof data.attemptsLeft === "number" && data.attemptsLeft <= 3) {
				msg += ` (${data.attemptsLeft} left)`;
			}
			error = msg;
			pin = "";
			inputEl?.focus();
		} catch {
			error = "Connection error";
		}
	}

	// ─── Derived ───────────────────────────────────────────────────────────────

	let showButton = $derived(pin.length >= 4);

	// ─── Handlers ───────────────────────────────────────────────────────────────

	function handleKeydown(e: KeyboardEvent) {
		if (e.key === "Enter") {
			e.preventDefault();
			submitPin();
		}
	}

	function handleInput() {
		if (pin.length === 8) {
			submitPin();
		}
	}
</script>

<div
	class="glass-canvas min-h-dvh flex items-center justify-center pt-[calc(env(safe-area-inset-top,0px)+1.25rem)] pb-[calc(env(safe-area-inset-bottom,0px)+1.25rem)] pl-[calc(env(safe-area-inset-left,0px)+1.25rem)] pr-[calc(env(safe-area-inset-right,0px)+1.25rem)] font-sans"
>
	<div class="glass-modal max-w-[360px] w-full rounded-2xl p-6 sm:p-7 text-center">
		<div class="flex flex-col items-center gap-3 mb-2">
			<BrandMark size={44} />
			<h1 class="text-text text-2xl font-semibold font-brand tracking-[-0.015em]">
				Private Conduit
			</h1>
		</div>
		<div class="text-text-muted text-sm mb-7">Enter PIN to continue</div>
		<input
			bind:this={inputEl}
			bind:value={pin}
			type="tel"
			maxlength="8"
			placeholder="PIN (4-8 digits)"
			autocomplete="off"
			inputmode="numeric"
			aria-label="PIN"
			{disabled}
			onkeydown={handleKeydown}
			oninput={handleInput}
			class="w-full min-h-[48px] bg-bg-surface/80 border border-border rounded-xl text-text text-2xl tracking-[12px] text-center py-3 outline-none font-sans focus:border-accent placeholder:tracking-normal placeholder:text-[16px] placeholder:text-text-dimmer transition-colors"
			style="-webkit-text-security: disc"
		/>
		<div class="mt-4 grid transition-all duration-200 ease-out" style="grid-template-rows: {showButton ? '1fr' : '0fr'}; opacity: {showButton ? 1 : 0}">
			<div class="overflow-hidden">
				<button
					type="button"
					{disabled}
					onclick={submitPin}
					class="w-full min-h-[44px] bg-accent text-accent-fg px-6 py-3 rounded-xl font-semibold text-sm border-none cursor-pointer font-sans hover:bg-accent-hover transition-colors disabled:opacity-40 disabled:cursor-default"
				>
					Continue
				</button>
			</div>
		</div>
		<div class="text-error text-sm mt-3 min-h-[1.3em]" role="alert">
			{error}
		</div>
	</div>
</div>
