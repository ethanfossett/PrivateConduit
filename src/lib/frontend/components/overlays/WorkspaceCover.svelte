<script lang="ts">
	import { onMount } from "svelte";
	import { coverWhenAway } from "../../utils/workspace-cover.js";

	let dialog: HTMLDialogElement;

	onMount(() => {
		const cover = () => {
			if (!dialog.open) dialog.showModal();
		};
		const onVisibility = () => {
			if (document.hidden && coverWhenAway()) cover();
		};
		window.addEventListener("conduit:cover", cover);
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			window.removeEventListener("conduit:cover", cover);
			document.removeEventListener("visibilitychange", onVisibility);
		};
	});
</script>

<dialog
	bind:this={dialog}
	aria-labelledby="workspace-cover-title"
	class="fixed inset-0 m-0 h-[100dvh] max-h-none w-full max-w-none border-0 bg-bg p-0 text-text backdrop:bg-bg"
>
	<div class="flex h-full flex-col items-center justify-center gap-5 p-6 text-center">
		<h2 id="workspace-cover-title" class="text-xl font-semibold">Workspace covered</h2>
		<button type="button" class="min-h-[44px] rounded-lg bg-accent px-5 font-medium text-bg" onclick={() => dialog.close()}>Reveal workspace</button>
	</div>
</dialog>
