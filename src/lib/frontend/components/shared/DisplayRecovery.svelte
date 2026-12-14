<script lang="ts">
	let { conversation = false, retry }: { conversation?: boolean; retry?: () => void } = $props();
</script>

<section class="display-recovery flex-1 min-h-0 overflow-auto p-6 text-text bg-bg" role="alert">
	<div class="max-w-lg mx-auto py-8">
		<h1 class="text-xl font-semibold mb-3 font-brand tracking-[-0.015em]">{conversation ? "Conversation display paused" : "Private Conduit hit a display error"}</h1>
		<p class="text-text-muted mb-4">{conversation ? "Your composer and terminal are still available. Try displaying the conversation again, or switch sessions." : "Reload Private Conduit to reconnect to your session. Saved drafts remain on this device."}</p>
		<p class="text-text-muted mb-4">Reloading does not submit your prompt again.</p>
		<div class="flex flex-wrap gap-3">
			{#if retry}<button class="px-4 py-2 rounded-lg bg-accent text-[var(--color-accent-fg)] font-medium cursor-pointer" onclick={retry}>Try displaying again</button>{/if}
			<button class="px-4 py-2 rounded-lg border border-border bg-bg-surface text-text cursor-pointer" onclick={() => window.location.reload()}>Reload Private Conduit</button>
			<a class="px-4 py-2 underline text-accent" href="/">Open projects</a>
		</div>
	</div>
</section>
