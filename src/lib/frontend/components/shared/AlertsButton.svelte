<script lang="ts">
	import Icon from "./Icon.svelte";
</script>

<button
	type="button"
	aria-label="Open alerts"
	title="Open alerts"
	class="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-md text-text-muted hover:bg-bg-alt hover:text-text"
	onclick={() => window.dispatchEvent(new Event("conduit:alerts"))}
>
	<Icon name="bell" size={18} />
</button>
