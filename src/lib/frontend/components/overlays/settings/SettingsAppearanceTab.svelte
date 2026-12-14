<!-- ─── Settings: Appearance / Theme Tab ──────────────────────────────────── -->
<!-- Base16 dark, light, and custom theme selector with color swatches. -->

<script lang="ts">
	import {
		applyTheme,
		getThemeLists,
		themeState,
	} from "../../../stores/theme.svelte.js";
	import Icon from "../../shared/Icon.svelte";

	const SWATCH_KEYS = [
		"base00",
		"base01",
		"base09",
		"base0B",
		"base0D",
	] as const;

	const themeLists = $derived(getThemeLists());
</script>

<div class="space-y-4">
	{#each [
		{ key: "dark", label: "Dark", items: themeLists.dark },
		{ key: "light", label: "Light", items: themeLists.light },
		{ key: "custom", label: "Custom", items: themeLists.custom },
	] as section}
		{#if section.items.length > 0}
			<div>
				<div class="text-xs font-semibold uppercase tracking-widest text-text-muted px-1 mb-2 font-brand">{section.label}</div>
				<div class="space-y-1">
					{#each section.items as { id, theme }}
						<button
							class="w-full flex items-center gap-3 px-3 py-2.5 rounded-lg border transition-colors cursor-pointer bg-transparent {themeState.currentThemeId === id ? 'border-brand-a bg-brand-a/5' : 'border-transparent hover:bg-bg-surface'}"
							onclick={() => applyTheme(id)}
						>
							<div class="flex gap-[2px] shrink-0">
								{#each SWATCH_KEYS as key}
									<span class="w-3 h-3 rounded-sm border border-white/10" style="background: #{theme[key]};"></span>
								{/each}
							</div>
							<span class="flex-1 text-left text-base font-brand {themeState.currentThemeId === id ? 'text-text font-medium' : 'text-text-secondary'}">
								{theme.name}
							</span>
							{#if themeState.currentThemeId === id}
								<Icon name="check" size={14} class="text-success shrink-0" />
							{/if}
						</button>
					{/each}
				</div>
			</div>
		{/if}
	{/each}
</div>
