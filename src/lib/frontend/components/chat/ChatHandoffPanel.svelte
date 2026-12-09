<script lang="ts">
	let {
		text = $bindable(""),
		project = $bindable(""),
		projects,
		onSubmit,
		onCancel,
	}: {
		text: string;
		project: string;
		projects: { slug: string; title: string }[];
		onSubmit: (event: SubmitEvent) => void;
		onCancel: () => void;
	} = $props();
</script>

<form
	class="mx-auto max-h-[40dvh] w-full max-w-[760px] space-y-2 overflow-auto border-t border-border bg-bg-surface p-4 text-sm"
	aria-label="Continue in Code"
	onsubmit={onSubmit}
>
	<label class="block font-medium" for="handoff-excerpt">
		Review text for Code
	</label>
	<p class="text-xs text-text-muted">
		Only the text below becomes a saved Code draft. You decide when to send it.
	</p>
	<textarea
		id="handoff-excerpt"
		rows="3"
		maxlength="12000"
		bind:value={text}
		class="w-full rounded-xl border border-border bg-bg p-2.5 text-[16px] md:text-[14px] leading-[1.45]"
	></textarea>
	<div class="flex flex-wrap items-center gap-2">
		<label for="handoff-project" class="sr-only">Code project</label>
		<select
			id="handoff-project"
			bind:value={project}
			class="min-h-[44px] sm:min-h-[40px] min-w-0 rounded-xl border border-border bg-bg px-2.5 py-2 text-[16px] md:text-[14px]"
		>
			<option value="">
				{projects.length ? "Choose Code project" : "No ready Code projects"}
			</option>
			{#each projects as item (item.slug)}
				<option value={item.slug}>
					{item.title || item.slug}
				</option>
			{/each}
		</select>
		<button
			type="submit"
			class="min-h-[44px] sm:min-h-[40px] rounded-xl bg-accent px-3 py-2 font-medium text-bg disabled:opacity-50"
			disabled={!text.trim() || !project}
		>
			Open Code project
		</button>
		<button
			type="button"
			class="underline text-text-muted hover:text-text"
			onclick={onCancel}
		>
			Cancel
		</button>
	</div>
</form>
