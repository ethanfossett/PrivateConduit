<!-- ─── Chat Private Research Adapter ─────────────────────────────────────── -->
<!-- Thin adapter around the shared PrivateResearchPanel for Private Conduit   -->
<!-- Chat, passing the dynamic active model/provider label (no hardcoded copy). -->

<script lang="ts">
	import type { ChatSearchResult } from "../../../chat/types.js";
	import type { SecretMatch } from "../../utils/secret-scanner.js";
	import PrivateResearchPanel from "../privacy/PrivateResearchPanel.svelte";

	let {
		researchExit,
		query = $bindable(""),
		result,
		includeSources = $bindable(false),
		busy,
		readingIndex = null,
		error = "",
		providerLabel = "your active model",
		onQueryInput,
		onSearch,
		onReadSource,
		onSecretDetected,
		onClose,
	}: {
		researchExit: "checking" | "verified" | "unavailable";
		query: string;
		result: ChatSearchResult | null;
		includeSources: boolean;
		busy: boolean;
		readingIndex?: number | null;
		error?: string;
		providerLabel?: string;
		onQueryInput: () => void;
		onSearch: (
			queryOrEvent: string | SubmitEvent,
			options?: { allowSecretsOnce?: boolean },
		) => void;
		onReadSource: (index: number) => void;
		onSecretDetected?: (matches: SecretMatch[], query: string) => void;
		onClose: () => void;
	} = $props();

	const targetLabel = $derived(
		`Send reviewed excerpts to ${providerLabel} with my next message`,
	);
</script>

<PrivateResearchPanel
	mode="chat"
	{targetLabel}
	bind:query
	searchResult={result}
	{busy}
	{readingIndex}
	{error}
	mullvadChecking={researchExit === "checking"}
	mullvadAvailable={researchExit === "verified"}
	mullvadBlocked={researchExit === "unavailable"}
	bind:includeInTurn={includeSources}
	{onQueryInput}
	onSearch={(nextQuery, opts) => onSearch(nextQuery, opts)}
	{onReadSource}
	{onSecretDetected}
	{onClose}
/>
