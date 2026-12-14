<!-- ─── Settings: Appearance / Theme Tab ──────────────────────────────────── -->
<!-- Featured Liquid Glass preview cards, system appearance & reduced         -->
<!-- transparency toggles, plus collapsible Classic Solid & Custom themes.    -->

<script lang="ts">
	import {
		DEFAULT_LIGHT_THEME_ID,
		DEFAULT_THEME_ID,
		type ThemeDefinition,
		applyTheme,
		getThemeLists,
		setFollowSystemTheme,
		setReducedTransparency,
		themeState,
	} from "../../../stores/theme.svelte.js";
	import Icon from "../../shared/Icon.svelte";
	import ToggleSetting from "../../shared/ToggleSetting.svelte";

	const SWATCH_KEYS = [
		"base00",
		"base01",
		"base09",
		"base0B",
		"base0D",
	] as const;

	const themeLists = $derived(getThemeLists());

	const featuredGlass = $derived.by(() => {
		const cards: Array<{ id: string; shortLabel: string; theme: ThemeDefinition }> = [];
		const darkGlass = themeState.themes[DEFAULT_THEME_ID];
		if (darkGlass) {
			cards.push({ id: DEFAULT_THEME_ID, shortLabel: "Dark Glass", theme: darkGlass });
		}
		const lightGlass = themeState.themes[DEFAULT_LIGHT_THEME_ID];
		if (lightGlass) {
			cards.push({ id: DEFAULT_LIGHT_THEME_ID, shortLabel: "Light Glass", theme: lightGlass });
		}
		return cards;
	});

	const classicDark = $derived(
		themeLists.dark.filter((entry) => entry.id !== DEFAULT_THEME_ID),
	);
	const classicLight = $derived(
		themeLists.light.filter((entry) => entry.id !== DEFAULT_LIGHT_THEME_ID),
	);
	const classicCount = $derived(classicDark.length + classicLight.length);

	const isClassicSelected = $derived(
		classicDark.some((e) => e.id === themeState.currentThemeId) ||
			classicLight.some((e) => e.id === themeState.currentThemeId),
	);

	let classicExpanded = $state(false);
	const showClassic = $derived(classicExpanded || isClassicSelected);
</script>

<div class="space-y-5 font-brand">
	<!-- Featured Liquid Glass Themes -->
	{#if featuredGlass.length > 0}
		<section class="space-y-2.5">
			<div class="text-xs font-semibold uppercase tracking-wider text-text-muted px-0.5">
				Liquid Glass
			</div>
			<div class="grid grid-cols-2 gap-3">
				{#each featuredGlass as { id, shortLabel, theme } (id)}
					{@const active = themeState.currentThemeId === id}
					{@const isLight = theme.variant === "light"}
					<button
						type="button"
						data-testid="featured-theme-{id}"
						aria-pressed={active}
						class="group flex flex-col text-left rounded-xl border p-2.5 transition-all cursor-pointer min-h-[44px] {active
							? 'border-accent bg-accent/10 ring-1 ring-accent/35'
							: 'border-border bg-bg-surface/70 hover:border-text-dimmer'}"
						onclick={() => applyTheme(id)}
					>
						<!-- Mini frosted window preview -->
						<div
							class="w-full h-20 rounded-lg overflow-hidden border mb-2.5 flex flex-col p-1.5 gap-1.5 relative"
							style="background: radial-gradient(70% 60% at 18% 8%, {isLight ? 'rgba(37,99,235,0.16)' : 'rgba(56,139,253,0.22)'}, transparent 72%), #{theme.base00}; border-color: {isLight ? 'rgba(15,23,42,0.12)' : 'rgba(255,255,255,0.12)'};"
						>
							<!-- Mini glass header bar -->
							<div
								class="h-3.5 rounded flex items-center justify-between px-1.5 border"
								style="background: {isLight ? 'rgba(255,255,255,0.78)' : 'rgba(22,29,44,0.78)'}; border-color: {isLight ? 'rgba(15,23,42,0.08)' : 'rgba(255,255,255,0.1)'};"
							>
								<span class="w-6 h-1 rounded-full" style="background: #{theme.base0D};"></span>
								<span class="flex gap-0.5">
									<span class="w-1.5 h-1.5 rounded-full" style="background: #{theme.base0B};"></span>
									<span class="w-1.5 h-1.5 rounded-full" style="background: #{theme.base0C};"></span>
								</span>
							</div>
							<!-- Mini message rows -->
							<div class="flex-1 flex flex-col justify-center gap-1 px-0.5">
								<div
									class="h-2.5 w-3/4 rounded-md self-end"
									style="background: #{theme.base02};"
								></div>
								<div
									class="h-4 w-4/5 rounded-md border px-1.5 flex items-center"
									style="background: #{theme.base01}; border-color: {isLight ? 'rgba(15,23,42,0.08)' : 'rgba(255,255,255,0.08)'};"
								>
									<span class="w-10 h-1 rounded-full opacity-75" style="background: #{theme.base05};"></span>
								</div>
							</div>
						</div>

						<!-- Card footer -->
						<div class="flex items-center justify-between gap-1.5 px-0.5">
							<div class="min-w-0">
								<div class="text-sm font-semibold text-text truncate">
									{shortLabel}
								</div>
								<div class="text-[11px] text-text-muted truncate">
									{theme.name}
								</div>
							</div>
							{#if active}
								<span class="inline-flex items-center justify-center w-5 h-5 rounded-full bg-accent/15 text-accent shrink-0">
									<Icon name="check" size={12} />
								</span>
							{/if}
						</div>
					</button>
				{/each}
			</div>
		</section>
	{/if}

	<!-- Appearance Preferences -->
	<section class="space-y-2">
		<ToggleSetting
			label="Follow system appearance"
			description="Switch between Dark Glass and Light Glass automatically with your device"
			checked={themeState.followSystemTheme}
			onchange={() => setFollowSystemTheme(!themeState.followSystemTheme)}
			class="bg-bg-surface border border-border rounded-xl px-4 py-3.5 gap-4 font-brand"
		/>
		<ToggleSetting
			label="Reduce transparency"
			description="Use crisp opaque surfaces without glass blur effects"
			checked={themeState.reducedTransparency}
			onchange={() => setReducedTransparency(!themeState.reducedTransparency)}
			class="bg-bg-surface border border-border rounded-xl px-4 py-3.5 gap-4 font-brand"
		/>
	</section>

	<!-- Collapsible Classic Solid Themes -->
	{#if classicCount > 0}
		<section class="border-t border-border-subtle pt-4">
			<button
				type="button"
				data-testid="classic-themes-toggle"
				aria-expanded={showClassic}
				class="w-full min-h-[44px] flex items-center justify-between gap-2 px-1 py-1 text-left bg-transparent border-none cursor-pointer text-text-secondary hover:text-text transition-colors"
				onclick={() => (classicExpanded = !showClassic)}
			>
				<span class="text-xs font-semibold uppercase tracking-wider text-text-muted">
					Classic Solid Themes ({classicCount})
				</span>
				<Icon
					name="chevron-down"
					size={15}
					class="text-text-dimmer transition-transform duration-150 {showClassic ? 'rotate-180' : ''}"
				/>
			</button>

			{#if showClassic}
				<div class="mt-2.5 space-y-4">
					{#each [
						{ key: "dark", label: "Dark", items: classicDark },
						{ key: "light", label: "Light", items: classicLight },
					] as group (group.key)}
						{#if group.items.length > 0}
							<div>
								<div class="text-[11px] font-semibold uppercase tracking-wider text-text-dimmer px-1 mb-1.5">
									{group.label}
								</div>
								<div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
									{#each group.items as { id, theme } (id)}
										{@const active = themeState.currentThemeId === id}
										<button
											type="button"
											class="w-full min-h-[44px] flex items-center gap-2.5 px-3 py-2 rounded-lg border transition-colors cursor-pointer {active
												? 'border-accent bg-accent/12 text-text font-medium'
												: 'border-border-subtle bg-bg-surface/50 text-text-secondary hover:bg-bg-surface hover:text-text'}"
											onclick={() => applyTheme(id)}
										>
											<div class="flex gap-[2px] shrink-0">
												{#each SWATCH_KEYS as key}
													<span
														class="w-2.5 h-2.5 rounded-sm border border-white/10"
														style="background: #{theme[key]};"
													></span>
												{/each}
											</div>
											<span class="flex-1 text-left text-sm truncate">
												{theme.name}
											</span>
											{#if active}
												<Icon name="check" size={14} class="text-accent shrink-0" />
											{/if}
										</button>
									{/each}
								</div>
							</div>
						{/if}
					{/each}
				</div>
			{/if}
		</section>
	{/if}

	<!-- Custom Themes (if present) -->
	{#if themeLists.custom.length > 0}
		<section class="border-t border-border-subtle pt-4 space-y-2">
			<div class="text-xs font-semibold uppercase tracking-wider text-text-muted px-1">
				Custom
			</div>
			<div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
				{#each themeLists.custom as { id, theme } (id)}
					{@const active = themeState.currentThemeId === id}
					<button
						type="button"
						class="w-full min-h-[44px] flex items-center gap-2.5 px-3 py-2 rounded-lg border transition-colors cursor-pointer {active
							? 'border-accent bg-accent/12 text-text font-medium'
							: 'border-border-subtle bg-bg-surface/50 text-text-secondary hover:bg-bg-surface hover:text-text'}"
						onclick={() => applyTheme(id)}
					>
						<div class="flex gap-[2px] shrink-0">
							{#each SWATCH_KEYS as key}
								<span
									class="w-2.5 h-2.5 rounded-sm border border-white/10"
									style="background: #{theme[key]};"
								></span>
							{/each}
						</div>
						<span class="flex-1 text-left text-sm truncate">
							{theme.name}
						</span>
						{#if active}
							<Icon name="check" size={14} class="text-accent shrink-0" />
						{/if}
					</button>
				{/each}
			</div>
		</section>
	{/if}
</div>
