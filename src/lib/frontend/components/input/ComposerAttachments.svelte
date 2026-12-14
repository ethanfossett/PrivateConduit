<!-- ─── Composer Attachments & Status Banners ──────────────────────────────── -->
<!-- Renders pending attachment previews, review disclosure, draft loading/saving
     status, and unconfirmed-send warning inside the composer. -->

<script lang="ts">
	import type { PendingAttachment } from "../../types.js";
	import PastePreview from "../chat/PastePreview.svelte";

	let {
		attachments,
		attachmentsLoading,
		attachmentsSaving,
		unconfirmedSend,
		preparingSend,
		onRemove,
	}: {
		attachments: PendingAttachment[];
		attachmentsLoading: boolean;
		attachmentsSaving: boolean;
		unconfirmedSend: boolean;
		preparingSend: boolean;
		onRemove: (id: string) => void;
	} = $props();
</script>

<!-- Pending attachment previews -->
{#if attachments.length > 0}
	<PastePreview {attachments} {onRemove} />
	<details class="mx-4 mb-2 text-xs text-text-muted">
		<summary class="min-h-[32px] cursor-pointer">Review files sent with this prompt</summary>
		<ul class="list-disc ps-4">{#each attachments as attachment}<li class="break-all">{attachment.name}</li>{/each}</ul>
		<p class="mt-1">These attachments go to the model selected below when you send.</p>
	</details>
{/if}
{#if attachmentsLoading || attachmentsSaving}
	<p class="text-xs text-text-muted px-4 py-1" role="status">{attachmentsLoading ? "Restoring attachments…" : "Saving attachment draft…"}</p>
{/if}

{#if unconfirmedSend && !preparingSend}
	<p class="text-xs text-text-muted px-4 py-1" role="status">A previous send is unconfirmed. Check chat history before retrying. Nothing resends automatically.</p>
{/if}
