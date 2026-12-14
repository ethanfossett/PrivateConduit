<script lang="ts">
	import type { ChatSearchResult } from "../../../chat/types.js";

	let {
		researchExit,
		query = $bindable(""),
		result,
		includeSources = $bindable(false),
		busy,
		onQueryInput,
		onSearch,
		onReadSource,
		onClose,
	}: {
		researchExit: "checking" | "verified" | "unavailable";
		query: string;
		result: ChatSearchResult | null;
		includeSources: boolean;
		busy: boolean;
		onQueryInput: () => void;
		onSearch: (event: SubmitEvent) => void;
		onReadSource: (index: number) => void;
		onClose: () => void;
	} = $props();
	function safeHostname(url: string): string {
		try {
			return new URL(url).hostname || url;
		} catch {
			return url;
		}
	}
</script>

<section
	class="mx-auto max-h-[35dvh] w-full max-w-[760px] space-y-3 overflow-auto border-t border-border bg-bg-surface p-4 text-sm"
	aria-label="Private web search"
>
	<p role="status" class="text-xs text-text-muted">
		{researchExit === "verified"
			? "Mullvad exit verified"
			: researchExit === "checking"
				? "Checking Mullvad…"
				: "Mullvad unavailable. Search will only run if the tunnel verifies."}
	</p>
	<form class="space-y-2" onsubmit={onSearch}>
		<label class="block font-medium" for="search-query">
			Review your web query
		</label>
		<p class="text-xs text-text-muted">
			The search provider receives this query through Mullvad. Search starts when you select Run search.
		</p>
		<div class="flex flex-wrap gap-2">
			<input
				id="search-query"
				class="min-w-0 flex-1 rounded-xl border border-border bg-bg p-2.5 text-[16px] md:text-[14px]"
				bind:value={query}
				maxlength="400"
				disabled={busy}
				oninput={onQueryInput}
			/>
			<button
				type="submit"
				class="min-h-[44px] sm:min-h-[40px] rounded-xl bg-accent px-3 py-2 font-medium text-bg disabled:opacity-50"
				disabled={busy || !query.trim()}
			>
				Run search
			</button>
			<button
				type="button"
				disabled={busy}
				class="underline text-text-muted hover:text-text"
				onclick={onClose}
			>
				Close
			</button>
		</div>
	</form>
	{#if result}
		{#if result.sources.length === 0}
			<p class="text-text-muted">No sources found for this query.</p>
		{:else}
			<ol class="space-y-3">
				{#each result.sources as source, sourceIndex}
					<li>
						<p class="font-medium">
							[{sourceIndex + 1}]
							{source.title || safeHostname(source.url)}
						</p>
						<p class="text-xs text-text-muted">
							{safeHostname(source.url)}
						</p>
						<p class="break-words">{source.snippet}</p>
						{#if source.excerpt}
							<details>
								<summary class="cursor-pointer underline">
									Page excerpt
								</summary>
								<p class="break-words">{source.excerpt}</p>
							</details>
						{:else}
							<button
								type="button"
								class="text-xs underline"
								disabled={busy}
								onclick={() => onReadSource(sourceIndex)}
							>
								Read excerpt through Mullvad
							</button>
						{/if}
					</li>
				{/each}
			</ol>
			<label class="flex items-start gap-2">
				<input type="checkbox" bind:checked={includeSources} disabled={busy} />
				<span>
					Send these sources and excerpts to NodeCode with my next message
				</span>
			</label>
		{/if}
	{/if}
</section>
