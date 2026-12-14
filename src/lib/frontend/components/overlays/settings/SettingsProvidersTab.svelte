<!-- ─── Settings: Provider Credentials Tab ────────────────────────────────── -->
<!-- Stored provider API keys list, activate/delete controls, and add form. -->

<script lang="ts">
	import {
		activateCredential,
		createApiKeyCredential,
		credentialState,
		credentialValueSummary,
		deleteCredential,
	} from "../../../stores/credentials.svelte.js";
	import { confirm, showToast } from "../../../stores/ui.svelte.js";
	import { wsSend } from "../../../stores/ws.svelte.js";

	let credIntegrationID = $state("");
	let credKey = $state("");
	let credLabel = $state("");
	let credActivate = $state(true);

	const credentials = $derived(credentialState.credentials);

	function submitCredential() {
		if (!credIntegrationID.trim() || !credKey.trim()) {
			showToast("Integration and key are required", { variant: "warn" });
			return;
		}
		createApiKeyCredential(wsSend, {
			integrationID: credIntegrationID,
			key: credKey,
			label: credLabel,
			activate: credActivate,
		});
		credIntegrationID = "";
		credKey = "";
		credLabel = "";
	}
	function handleActivateCredential(id: string) {
		activateCredential(wsSend, id);
	}
	async function handleDeleteCredential(id: string, label: string) {
		const confirmed = await confirm(
			`Remove credential "${label || id}"? This cannot be undone.`,
		);
		if (confirmed) deleteCredential(wsSend, id);
	}
</script>

{#if credentials.length > 0}
	<div id="credential-list" class="space-y-1 font-brand mb-4">
		{#each credentials as cred (cred.id)}
			<div class="flex items-center gap-2 border border-border rounded-lg px-3 py-2.5" data-testid="credential-row">
				<div class="min-w-0 flex-1">
					<div class="flex items-center gap-2 min-w-0">
						<span class="font-medium text-text truncate">{cred.label || cred.integrationID}</span>
						{#if cred.active}
							<span class="text-[10px] uppercase tracking-wide text-success border border-success/40 rounded px-1 py-0.5 shrink-0">Active</span>
						{/if}
					</div>
					<div class="text-xs text-text-muted truncate">{cred.integrationID} · {credentialValueSummary(cred)}</div>
				</div>
				{#if !cred.active}
					<button
						class="px-2.5 min-h-[44px] md:min-h-[36px] text-xs rounded border border-border text-text hover:bg-white/[0.05] cursor-pointer bg-transparent shrink-0"
						data-testid="credential-activate-btn"
						onclick={() => handleActivateCredential(cred.id)}
					>Activate</button>
				{/if}
				<button
					class="px-2.5 min-h-[44px] md:min-h-[36px] text-xs rounded border border-red-700 text-red-500 hover:bg-red-500/10 cursor-pointer bg-transparent shrink-0"
					data-testid="credential-delete-btn"
					onclick={() => handleDeleteCredential(cred.id, cred.label || cred.integrationID)}
				>Delete</button>
			</div>
		{/each}
	</div>
{:else}
	<div class="text-sm text-text-muted font-brand mb-4">
		No provider credentials stored.
	</div>
{/if}

<div class="border border-border rounded-lg p-3 space-y-2 font-brand">
	<div class="text-xs font-semibold uppercase tracking-widest text-text-muted">Add API key</div>
	<input
		type="text"
		placeholder="Integration (e.g. anthropic)"
		class="w-full px-2.5 min-h-[44px] md:min-h-[40px] text-[16px] md:text-sm border border-border rounded bg-bg text-text placeholder:text-text-muted"
		data-testid="credential-integration-input"
		bind:value={credIntegrationID}
	/>
	<input
		type="password"
		placeholder="API key"
		autocomplete="off"
		class="w-full px-2.5 min-h-[44px] md:min-h-[40px] text-[16px] md:text-sm border border-border rounded bg-bg text-text placeholder:text-text-muted"
		data-testid="credential-key-input"
		bind:value={credKey}
	/>
	<input
		type="text"
		placeholder="Label (optional)"
		class="w-full px-2.5 min-h-[44px] md:min-h-[40px] text-[16px] md:text-sm border border-border rounded bg-bg text-text placeholder:text-text-muted"
		data-testid="credential-label-input"
		bind:value={credLabel}
	/>
	<label class="flex items-center gap-2 text-sm text-text-secondary cursor-pointer">
		<input type="checkbox" class="accent-[var(--color-brand-a)]" bind:checked={credActivate} />
		Make active
	</label>
	<button
		type="button"
		class="w-full min-h-[44px] text-sm rounded border border-border text-text hover:bg-white/[0.05] cursor-pointer bg-transparent disabled:opacity-50 disabled:cursor-not-allowed"
		data-testid="credential-add-btn"
		disabled={!credIntegrationID.trim() || !credKey.trim()}
		onclick={submitCredential}
	>Add credential</button>
</div>
