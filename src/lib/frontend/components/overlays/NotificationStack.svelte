<!--
  NotificationStack — Unified notification container, fixed top-right.
  Renders AttentionBanner items above Toast items in a vertical stack.
-->
<script lang="ts">
	import AttentionBanner from "../permissions/AttentionBanner.svelte";
	import Toast from "./Toast.svelte";
</script>

<div class="fixed top-[calc(env(safe-area-inset-top,0px)+4rem)] right-[calc(env(safe-area-inset-right,0px)+1rem)] z-[400] max-w-[320px] flex flex-col gap-2 pointer-events-none">
	<AttentionBanner />
	<Toast />
</div>
