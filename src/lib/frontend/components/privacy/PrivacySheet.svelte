<!-- ─── Privacy & Safety Sheet ────────────────────────────────────────────── -->
<!-- Interactive native <dialog>.showModal() privacy & safety control sheet    -->
<!-- shared across Chat and Code with 3 plain-English sections:                -->
<!--   1. Where prompts & files go (+ PDF auto-delete toggle in Chat)          -->
<!--   2. What the agent can change (Read-Only switch + sandbox posture, Code) -->
<!--   3. Browser & Session Hygiene (Clear drafts + Lock / Log out)            -->

<script lang="ts">
	import type { Component } from "svelte";
	import {
		discoveryState,
		type MullvadHealthPosture,
		refreshMullvadStatus,
		type SandboxPosture,
		type WebEgressMode,
	} from "../../stores/discovery.svelte.js";
	import { copyToClipboard } from "../../utils/clipboard.js";
	import type { ProviderLocality } from "../../utils/provider-locality.js";
	import Icon from "../shared/Icon.svelte";
	import {
		buildPrivacyViewModel,
		clearBrowserPrivacyData,
		deriveChatEgressMode,
		deriveCodeEgressMode,
		describeWebEgressMode,
		formatMullvadCheckedAge,
		lockAndLogout,
	} from "./privacy-model.js";

	let {
		open = false,
		surface,
		locality,
		providerName,
		modelLabel,
		readOnly = false,
		sandboxPosture,
		mullvad,
		egressMode,
		temporary = false,
		filesEnabled = false,
		hasPdfs = false,
		liveEnabled = false,
		deleteFilesOnEnd = false,
		onToggleReadOnly,
		onToggleDeleteFilesOnEnd,
		onReverifyMullvad,
		onDraftsCleared,
		onClose,
	}: {
		open: boolean;
		surface: "chat" | "code";
		locality: ProviderLocality;
		providerName?: string | undefined;
		modelLabel?: string | undefined;
		readOnly?: boolean | undefined;
		sandboxPosture?: SandboxPosture | null | undefined;
		mullvad?: MullvadHealthPosture | null | undefined;
		egressMode?: WebEgressMode | null | undefined;
		temporary?: boolean | undefined;
		filesEnabled?: boolean | undefined;
		hasPdfs?: boolean | undefined;
		liveEnabled?: boolean | undefined;
		deleteFilesOnEnd?: boolean | undefined;
		onToggleReadOnly?: (() => void) | undefined;
		onToggleDeleteFilesOnEnd?: ((next: boolean) => void) | undefined;
		onReverifyMullvad?: (() => Promise<void> | void) | undefined;
		onDraftsCleared?: ((count: number) => void) | undefined;
		onClose: () => void;
	} = $props();

	let dialogEl: HTMLDialogElement | undefined = $state();
	let previouslyFocused: HTMLElement | null = null;
	let clearingDrafts = $state(false);
	let loggingOut = $state(false);
	let reverifyingMullvad = $state(false);
	let mullvadControlsOpen = $state(false);
	let MullvadControlCenterComp = $state.raw<Component<{
		surface?: "chat" | "code" | "settings";
		compact?: boolean;
	}> | null>(null);
	let hygieneStatus = $state("");
	let copiedHint = $state(false);
	let nowMs = $state(Date.now());

	const SANDBOX_SETUP_CMD = "deploy/code/run-opencode.sh";

	const effectiveSandboxPosture = $derived(
		sandboxPosture !== undefined ? sandboxPosture : discoveryState.sandboxPosture,
	);
	const effectiveMullvad = $derived(
		mullvad !== undefined ? mullvad : discoveryState.mullvadPosture,
	);
	const effectiveEgressMode = $derived(
		egressMode !== undefined
			? egressMode
			: surface === "code"
				? sandboxPosture !== undefined
					? (sandboxPosture?.egressMode ?? null)
					: (discoveryState.webEgressMode ??
						effectiveSandboxPosture?.egressMode ??
						null)
				: undefined,
	);

	const vm = $derived(
		buildPrivacyViewModel({
			surface,
			locality,
			providerName,
			modelLabel,
			readOnly,
			sandboxed: effectiveSandboxPosture
				? effectiveSandboxPosture.sandboxed
				: null,
			networkIsolated: effectiveSandboxPosture?.networkIsolated,
			webBridge: effectiveSandboxPosture?.webBridge,
			egressMode: effectiveEgressMode,
			mullvad: effectiveMullvad,
			temporary,
		}),
	);

	const sheetEgressMode = $derived<WebEgressMode>(
		vm.egressMode ??
			(surface === "chat"
				? deriveChatEgressMode(effectiveMullvad)
				: effectiveSandboxPosture
					? deriveCodeEgressMode(
							{
								sandboxed: effectiveSandboxPosture.sandboxed,
								networkIsolated: effectiveSandboxPosture.networkIsolated,
								webBridge: effectiveSandboxPosture.webBridge,
							},
							effectiveMullvad,
						)
					: "direct_host"),
	);

	const egressDescriptor = $derived(describeWebEgressMode(sheetEgressMode));
	const mullvadAgeLabel = $derived(
		formatMullvadCheckedAge(effectiveMullvad, nowMs),
	);

	function toggleMullvadControls() {
		mullvadControlsOpen = !mullvadControlsOpen;
		if (mullvadControlsOpen && !MullvadControlCenterComp) {
			void import("./MullvadControlCenter.svelte").then((m) => {
				MullvadControlCenterComp = m.default;
			});
		}
	}

	$effect(() => {
		if (!open) {
			mullvadControlsOpen = false;
			return;
		}
		nowMs = Date.now();
		const id = setInterval(() => {
			nowMs = Date.now();
		}, 5_000);
		return () => clearInterval(id);
	});

	async function handleReverifyMullvad() {
		if (reverifyingMullvad) return;
		reverifyingMullvad = true;
		try {
			if (onReverifyMullvad) {
				await onReverifyMullvad();
			} else {
				await refreshMullvadStatus(true);
			}
			nowMs = Date.now();
		} finally {
			reverifyingMullvad = false;
		}
	}

	$effect(() => {
		const el = dialogEl;
		if (!el) return;
		if (open) {
			hygieneStatus = "";
			copiedHint = false;
			if (!el.open) {
				previouslyFocused =
					document.activeElement instanceof HTMLElement
						? document.activeElement
						: null;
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
			previouslyFocused?.focus();
			previouslyFocused = null;
		}
	});

	function handleCancel(e: Event) {
		e.preventDefault();
		onClose();
	}

	function handleDialogClick(e: MouseEvent) {
		if (e.target === dialogEl) {
			onClose();
		}
	}

	function handleKeydown(e: KeyboardEvent) {
		if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			onClose();
		}
	}

	async function handleCopySandboxHint() {
		copyToClipboard(SANDBOX_SETUP_CMD);
		copiedHint = true;
		setTimeout(() => {
			copiedHint = false;
		}, 1500);
	}

	async function handleClearDrafts() {
		if (clearingDrafts) return;
		clearingDrafts = true;
		hygieneStatus = "";
		try {
			const { draftsCleared } = await clearBrowserPrivacyData();
			onDraftsCleared?.(draftsCleared);
			hygieneStatus =
				draftsCleared > 0
					? `Cleared ${draftsCleared} saved ${draftsCleared === 1 ? "draft" : "drafts"} and cached attachments.`
					: "Browser drafts and cached attachments cleared.";
		} finally {
			clearingDrafts = false;
		}
	}

	async function handleLockAndLogout() {
		if (loggingOut) return;
		loggingOut = true;
		hygieneStatus = "";
		try {
			const result = await lockAndLogout();
			onDraftsCleared?.(result.draftsCleared);
			if (result.navigatedToAuth) {
				onClose();
			} else {
				hygieneStatus =
					"Session locked and local browser drafts cleared. Re-open or refresh to continue.";
			}
		} finally {
			loggingOut = false;
		}
	}
</script>

{#if open}
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
	<dialog
		bind:this={dialogEl}
		data-testid="privacy-sheet"
		aria-modal="true"
		aria-labelledby="privacy-sheet-title"
		oncancel={handleCancel}
		onkeydown={handleKeydown}
		onclick={handleDialogClick}
		class="glass-dialog fixed m-auto max-h-[90dvh] w-[calc(100%-1.5rem)] max-w-lg overflow-hidden rounded-2xl p-0 text-text"
	>
		<div class="flex max-h-[90dvh] flex-col">
			<!-- Header -->
			<header class="flex items-center justify-between gap-3 border-b border-border-subtle px-5 py-3.5 shrink-0">
				<div class="flex items-center gap-2 min-w-0">
					<Icon
						name={vm.overallTone === "safe" ? "shield-check" : "shield"}
						size={18}
						class={vm.overallTone === "safe" ? "text-success shrink-0" : "text-warning shrink-0"}
					/>
					<h2 id="privacy-sheet-title" class="text-base font-semibold text-text truncate">
						Privacy &amp; Safety
					</h2>
				</div>
				<button
					type="button"
					aria-label="Close Privacy and Safety"
					class="inline-flex min-h-[44px] min-w-[44px] sm:min-h-[34px] sm:min-w-[34px] items-center justify-center rounded-lg border border-transparent bg-transparent text-text-muted hover:bg-bg-surface hover:text-text cursor-pointer"
					onclick={onClose}
				>
					<Icon name="x" size={16} />
				</button>
			</header>

			<!-- Body -->
			<div class="flex-1 overflow-y-auto px-5 py-4 space-y-4 text-sm">
				{#snippet egressCard()}
					<div
						data-testid="privacy-egress-card"
						data-egress-mode={sheetEgressMode}
						class="rounded-lg border px-3 py-2.5 text-xs space-y-2 {sheetEgressMode === 'mullvad_blocked'
							? 'border-error/40 bg-error/10'
							: egressDescriptor.tone === 'caution'
								? 'border-warning/35 bg-warning-bg/70'
								: 'border-border-subtle bg-bg-surface/75'}"
					>
						<div class="flex items-center justify-between gap-2 flex-wrap">
							<span class="font-semibold text-text">Web &amp; Network Egress</span>
							<span
								data-testid="privacy-egress-badge"
								class="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium {sheetEgressMode === 'mullvad_blocked'
									? 'border-error/40 bg-error/15 text-error'
									: egressDescriptor.tone === 'safe'
										? 'border-success/35 bg-success/12 text-success'
										: 'border-warning/40 bg-warning-bg text-warning'}"
							>
								<Icon
									name={sheetEgressMode === "mullvad_blocked"
										? "shield-alert"
										: egressDescriptor.tone === "safe"
											? "shield-check"
											: "triangle-alert"}
									size={12}
								/>
								{egressDescriptor.label}
							</span>
						</div>

						<div class="space-y-1">
							<p class="font-medium text-text">{egressDescriptor.title}</p>
							<p class="text-text-secondary leading-relaxed">
								{egressDescriptor.explanation}
							</p>
							{#if surface === "code" && sheetEgressMode === "direct_host"}
								<p class="text-text-muted">
									Enable <code class="font-mono text-[11px] text-text">CONDUIT_SANDBOX_NO_NET=1</code> in Bubblewrap to isolate network egress.
								</p>
							{/if}
						</div>

						<div class="flex items-center justify-between gap-2 flex-wrap pt-0.5">
							<span
								data-testid="privacy-mullvad-age"
								class="text-[11px] text-text-muted"
							>
								{mullvadAgeLabel}
							</span>
							<div class="flex items-center gap-2 flex-wrap">
								<button
									type="button"
									data-testid="privacy-reverify-mullvad"
									disabled={reverifyingMullvad}
									class="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-border bg-bg-surface px-3 py-1.5 text-xs font-medium text-text hover:bg-bg-alt cursor-pointer disabled:opacity-50"
									onclick={handleReverifyMullvad}
								>
									<Icon
										name="refresh-cw"
										size={13}
										class={reverifyingMullvad ? "icon-spin-inline text-accent" : "text-text-muted"}
									/>
									<span>{reverifyingMullvad ? "Verifying…" : "Re-verify Mullvad"}</span>
								</button>
								<button
									type="button"
									data-testid="privacy-mullvad-controls-toggle"
									aria-expanded={mullvadControlsOpen}
									class="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-border bg-bg-surface px-3 py-1.5 text-xs font-medium text-text hover:bg-bg-alt cursor-pointer"
									onclick={toggleMullvadControls}
								>
									<Icon name="sliders-horizontal" size={13} class="text-text-muted" />
									<span>{mullvadControlsOpen ? "Hide Controls" : "Mullvad Controls"}</span>
								</button>
							</div>
						</div>

						{#if mullvadControlsOpen}
							<div
								data-testid="privacy-mullvad-controls-drawer"
								class="border-t border-border-subtle pt-3 mt-2"
							>
								{#if MullvadControlCenterComp}
									<MullvadControlCenterComp surface={surface} compact={true} />
								{:else}
									<p class="py-3 text-center text-xs text-text-muted">
										Loading Mullvad controls…
									</p>
								{/if}
							</div>
						{/if}
					</div>
				{/snippet}

				<!-- Section 1: Where prompts & files go -->
				<section class="rounded-xl border border-border-subtle bg-bg-surface/65 p-3.5 space-y-2.5" aria-labelledby="privacy-sec-destination">
					<div class="flex items-center justify-between gap-2 flex-wrap">
						<h3 id="privacy-sec-destination" class="text-xs font-semibold uppercase tracking-wide text-text-muted">
							1. Where prompts &amp; files go
						</h3>
						<span
							class="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium {vm.destinationTone === 'safe'
								? 'border-success/35 bg-success/12 text-success'
								: 'border-warning/40 bg-warning-bg text-warning'}"
						>
							<Icon name={vm.destinationTone === "safe" ? "laptop" : "cloud"} size={12} />
							{vm.destinationLabel}
						</span>
					</div>

					<p class="text-xs leading-relaxed text-text-secondary">
						{#if modelLabel}
							<span class="font-medium text-text">{modelLabel}:</span>
						{/if}
						{vm.destinationExplanation}
					</p>

					<!-- Live Secret Protection status -->
					<div class="flex items-start gap-2 rounded-lg border border-border-subtle bg-bg/55 px-3 py-2 text-xs">
						<Icon
							name="shield-check"
							size={15}
							class={vm.secretScanActive ? "text-success shrink-0 mt-0.5" : "text-text-muted shrink-0 mt-0.5"}
						/>
						<div class="min-w-0">
							<p class="font-medium text-text">
								Secret Protection {vm.secretScanActive ? "Active" : "On Standby"}
							</p>
							<p class="text-text-muted leading-relaxed mt-0.5">
								{vm.secretScanSummary}
							</p>
						</div>
					</div>

					{#if surface === "chat"}
						{@render egressCard()}

						<div class="flex items-center justify-between gap-2 rounded-lg border border-border-subtle bg-bg/45 px-3 py-2 text-xs">
							<span class="text-text-muted">Conversation retention</span>
							<span class="font-medium {temporary ? 'text-success' : 'text-text'}">
								{vm.retentionLabel}
							</span>
						</div>

						{#if filesEnabled || hasPdfs}
							<div class="rounded-lg border border-border-subtle bg-bg/45 px-3 py-2.5 space-y-2 text-xs">
								<p class="text-text-secondary leading-relaxed">
									PDFs are stored on Private Conduit. Sending includes text excerpts from the selected pages. Redactions apply to the model excerpt; original PDFs stay on your workstation until deleted.
								</p>
								{#if onToggleDeleteFilesOnEnd}
									<label class="flex min-h-[44px] sm:min-h-[32px] items-center justify-between gap-3 cursor-pointer select-none">
										<span class="font-medium text-text">Auto-delete PDF when chat ends</span>
										<input
											type="checkbox"
											data-testid="privacy-auto-delete-pdf"
											checked={deleteFilesOnEnd}
											onchange={(e) => onToggleDeleteFilesOnEnd(e.currentTarget.checked)}
											class="h-4 w-4 accent-accent cursor-pointer"
										/>
									</label>
								{/if}
							</div>
						{/if}

						{#if liveEnabled && locality !== "local"}
							<div
								data-testid="privacy-live-voice-note"
								class="rounded-lg border border-border-subtle bg-bg/45 px-3 py-2 text-xs text-text-secondary leading-relaxed"
							>
								Talk to Chat sends finalized speech text to {modelLabel ?? providerName ?? "the selected provider"}. Audio stays on your devices.
							</div>
						{/if}
					{/if}
				</section>

				<!-- Section 2: What the agent can change (Code only) -->
				{#if surface === "code"}
					<section class="rounded-xl border border-border-subtle bg-bg-surface/65 p-3.5 space-y-3" aria-labelledby="privacy-sec-access">
						<div class="flex items-center justify-between gap-2 flex-wrap">
							<h3 id="privacy-sec-access" class="text-xs font-semibold uppercase tracking-wide text-text-muted">
								2. What the agent can change
							</h3>
							{#if vm.accessLabel}
								<span
									class="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium {readOnly
										? 'border-brand-b/35 bg-brand-b/12 text-brand-b'
										: effectiveSandboxPosture?.sandboxed
											? 'border-success/35 bg-success/12 text-success'
											: 'border-warning/40 bg-warning-bg text-warning'}"
								>
									{vm.accessLabel}
								</span>
							{/if}
						</div>

						<!-- 1-tap Read-Only / Plan Mode switch -->
						{#if onToggleReadOnly}
							<button
								type="button"
								role="switch"
								aria-checked={readOnly}
								data-testid="privacy-readonly-toggle"
								class="flex min-h-[48px] w-full items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-colors cursor-pointer {readOnly
									? 'border-brand-b/50 bg-brand-b/12'
									: 'border-border-subtle bg-bg/55 hover:bg-bg-alt/70'}"
								onclick={onToggleReadOnly}
							>
								<div class="min-w-0">
									<div class="text-sm font-medium text-text">
										Read-Only / Plan Mode
									</div>
									<div class="text-xs text-text-muted leading-snug mt-0.5">
										Blocks file edits, git changes, terminal commands &amp; subagent writes
									</div>
								</div>
								<span
									class="inline-flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 transition-colors {readOnly
										? 'bg-brand-b justify-end'
										: 'bg-border justify-start'}"
									aria-hidden="true"
								>
									<span class="h-5 w-5 rounded-full bg-bg shadow"></span>
								</span>
							</button>
						{/if}

						<!-- Honest sandbox posture explanation -->
						<div class="rounded-lg border border-border-subtle bg-bg/55 px-3 py-2.5 text-xs space-y-2">
							{#if effectiveSandboxPosture?.sandboxed}
								<div class="flex items-start gap-2">
									<Icon name="shield-check" size={15} class="text-success shrink-0 mt-0.5" />
									<div>
										<p class="font-medium text-text">Isolated to this project via Bubblewrap</p>
										<p class="text-text-muted mt-0.5">
											{effectiveSandboxPosture.networkIsolated
												? "Filesystem and network access are isolated inside the Bubblewrap sandbox."
												: "Filesystem access is confined to this project folder inside Bubblewrap."}
										</p>
									</div>
								</div>
							{:else}
								<div class="flex items-start gap-2">
									<Icon name="triangle-alert" size={15} class="text-warning shrink-0 mt-0.5" />
									<div class="min-w-0 flex-1 space-y-1.5">
										<p class="font-medium text-text">Running directly on host</p>
										<p class="text-text-muted leading-relaxed">
											OpenCode is running with your host user permissions. Wrap it with Bubblewrap for folder isolation:
										</p>
										<div class="flex items-center gap-1.5 rounded-md border border-border-subtle bg-bg-surface px-2.5 py-1.5">
											<code class="font-mono text-[11px] text-text truncate flex-1 select-all">
												{SANDBOX_SETUP_CMD}
											</code>
											<button
												type="button"
												class="min-h-[36px] sm:min-h-[28px] shrink-0 rounded border border-border bg-bg px-2 py-0.5 text-[11px] font-medium text-text-muted hover:text-text cursor-pointer"
												onclick={handleCopySandboxHint}
											>
												{copiedHint ? "Copied" : "Copy"}
											</button>
										</div>
									</div>
								</div>
							{/if}
						</div>

						{@render egressCard()}
					</section>
				{/if}

				<!-- Section 3: Browser & Session Hygiene -->
				<section class="rounded-xl border border-border-subtle bg-bg-surface/65 p-3.5 space-y-2.5" aria-labelledby="privacy-sec-hygiene">
					<h3 id="privacy-sec-hygiene" class="text-xs font-semibold uppercase tracking-wide text-text-muted">
						{surface === "code" ? "3" : "2"}. Browser &amp; Session Hygiene
					</h3>
					<p class="text-xs text-text-muted leading-relaxed">
						Unsent text drafts and attached files stay in this browser so they survive refreshes. Clear them anytime or lock your session.
					</p>

					<div class="flex flex-col gap-2 pt-1">
						<button
							type="button"
							data-testid="privacy-clear-drafts"
							disabled={clearingDrafts || loggingOut}
							class="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-border bg-bg-surface px-4 py-2 text-sm font-medium text-text hover:bg-bg-alt cursor-pointer disabled:opacity-50"
							onclick={handleClearDrafts}
						>
							<Icon name="eraser" size={16} class="text-text-muted shrink-0" />
							<span>{clearingDrafts ? "Clearing…" : "Clear browser drafts & cached attachments"}</span>
						</button>

						<button
							type="button"
							data-testid="privacy-logout-btn"
							disabled={loggingOut}
							class="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-error/35 bg-error/12 px-4 py-2 text-sm font-medium text-error hover:bg-error/18 cursor-pointer disabled:opacity-50"
							onclick={handleLockAndLogout}
						>
							<Icon name="log-out" size={16} class="shrink-0" />
							<span>{loggingOut ? "Locking…" : "Lock / Log out"}</span>
						</button>
					</div>

					{#if hygieneStatus}
						<p role="status" class="rounded-lg border border-success/30 bg-success/12 px-3 py-2 text-xs text-success">
							{hygieneStatus}
						</p>
					{/if}
				</section>
			</div>
		</div>
	</dialog>
{/if}
