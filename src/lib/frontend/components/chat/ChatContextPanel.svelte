<script lang="ts">
	import type {
		ChatAttachment,
		ChatContextChange,
		ChatContextEntry,
		ChatContextStats,
		ChatConversation,
		ChatDocumentReview,
		ChatModel,
		ChatSearchResult,
	} from "../../../chat/types.js";
	import type { DraftPdf } from "../../utils/chat-file-drafts.js";

	let {
		chat,
		draftText,
		contextPreview,
		modelChoice,
		attachments = [],
		pdfDraft = [],
		pdfReview = null,
		searchResult = null,
		includeSources = false,
		busy,
		sending,
		onPreview,
		onJumpToMessage,
		onChangeContext,
		onResetContext,
		onRestoreContext,
		onPinDocument,
		onUnpinDocument,
	}: {
		chat: ChatConversation;
		draftText: string;
		contextPreview: {
			draft: string;
			entries: ChatContextEntry[];
			stats?: ChatContextStats;
		} | null;
		modelChoice?: ChatModel | undefined;
		attachments?: ChatAttachment[];
		pdfDraft?: DraftPdf[];
		pdfReview?: ChatDocumentReview | null;
		searchResult?: ChatSearchResult | null;
		includeSources?: boolean;
		busy: boolean;
		sending: boolean;
		onPreview: () => void;
		onJumpToMessage: (index: number) => void;
		onChangeContext: (index: number, change: ChatContextChange) => void;
		onResetContext?: () => void;
		onRestoreContext?: () => void;
		onPinDocument?: (documentId: string) => void;
		onUnpinDocument?: (documentId: string) => void;
	} = $props();

	function formatKB(bytes: number): string {
		if (bytes < 1000) return `${bytes} B`;
		return `${(bytes / 1000).toFixed(1)} KB`;
	}

	const activePreview = $derived(
		contextPreview?.draft === draftText.trim() ? contextPreview : null,
	);

	const fallbackBudgetBytes = $derived(modelChoice?.local ? 24_000 : 96_000);

	const estimatedStagedBytes = $derived.by(() => {
		let total = new TextEncoder().encode(draftText).length;
		for (const att of attachments) {
			total += new TextEncoder().encode(att.text).length;
		}
		if (pdfReview) {
			for (const doc of pdfReview.documents) {
				for (const page of doc.pages) {
					total += new TextEncoder().encode(page.excerpt).length;
				}
			}
		} else if (pdfDraft.length > 0) {
			total += pdfDraft.length * 4_400;
		}
		if (includeSources && searchResult) {
			total += new TextEncoder().encode(
				JSON.stringify(searchResult.sources),
			).length;
		}
		return total;
	});

	const stats = $derived.by((): ChatContextStats => {
		if (activePreview?.stats) return activePreview.stats;
		const floor = chat.contextStart ?? 0;
		const excluded = new Set(chat.excludedContext ?? []);
		const eligibleCount = chat.messages.filter(
			(_m, i) =>
				i >= floor &&
				!excluded.has(i) &&
				!(chat.messages[i]?.role === "assistant" && excluded.has(i - 1)),
		).length;
		const lastEntries = chat.lastContext?.entries ?? [];
		const usedEstimate = lastEntries.reduce((acc, item) => {
			const msg = chat.messages[item.index];
			return acc + (msg ? new TextEncoder().encode(msg.text).length : 0);
		}, 0);
		const pinnedDocsBytes = (chat.pinnedDocuments ?? []).reduce(
			(acc, doc) =>
				acc +
				doc.pages.reduce(
					(pAcc, p) => pAcc + new TextEncoder().encode(p.excerpt).length,
					0,
				),
			0,
		);
		return {
			usedBytes: usedEstimate + pinnedDocsBytes,
			budgetBytes: fallbackBudgetBytes,
			draftBytes: estimatedStagedBytes,
			pinnedCount: chat.pinnedContext?.length ?? 0,
			recalledCount: lastEntries.filter(
				(e) => e.kind !== "Recent" && e.kind !== "Pinned",
			).length,
			omittedCount: Math.max(0, eligibleCount - lastEntries.length),
			truncatedIndices: [],
			totalEligible: eligibleCount,
			...(pinnedDocsBytes > 0 && { pinnedDocsBytes }),
		};
	});

	const totalUsedBytes = $derived(stats.usedBytes + stats.draftBytes);
	const budgetPercent = $derived(
		stats.budgetBytes > 0
			? Math.min(100, Math.round((totalUsedBytes / stats.budgetBytes) * 100))
			: 0,
	);
	const recentCount = $derived(
		activePreview
			? activePreview.entries.filter((e) => e.kind === "Recent").length
			: (chat.lastContext?.entries.filter((e) => e.kind === "Recent").length ??
					0),
	);

	const cacheHitPercent = $derived.by(() => {
		const u = chat.lastUsage;
		if (!u?.cachedTokens || !u?.promptTokens || u.promptTokens <= 0) return null;
		return Math.min(100, Math.round((u.cachedTokens / u.promptTokens) * 100));
	});

	const canResetContext = $derived(
		chat.messages.length > 0 && (chat.contextStart ?? 0) < chat.messages.length,
	);
	const canRestoreContext = $derived(
		(chat.contextStart ?? 0) > (chat.scrubFloor ?? 0),
	);

	// Recently reviewed PDFs in this chat that have non-empty excerpts and aren't pinned yet
	const pinnableDocs = $derived.by(() => {
		const pinnedIds = new Set((chat.pinnedDocuments ?? []).map((d) => d.id));
		if (pinnedIds.size >= 2) return [];
		const seen = new Set<string>();
		const list: { id: string; name: string; pages: number[] }[] = [];
		for (let i = chat.messages.length - 1; i >= (chat.contextStart ?? 0); i--) {
			const msg = chat.messages[i];
			for (const doc of msg?.documents ?? []) {
				if (pinnedIds.has(doc.id) || seen.has(doc.id)) continue;
				const nonEmpty = doc.pages.filter((p) => p.excerpt.trim().length > 0);
				if (nonEmpty.length === 0) continue;
				seen.add(doc.id);
				list.push({
					id: doc.id,
					name: doc.name,
					pages: nonEmpty.map((p) => p.page),
				});
			}
		}
		return list;
	});

	const hasStagedSources = $derived(
		attachments.length > 0 ||
			pdfDraft.length > 0 ||
			Boolean(pdfReview?.documents.length) ||
			(includeSources && Boolean(searchResult?.sources.length)),
	);
</script>

<section
	aria-label="Conversation context"
	data-testid="chat-context-panel"
	class="max-h-[42dvh] space-y-3 overflow-auto border-b border-border bg-bg-surface px-4 py-3 text-xs"
>
	<div class="space-y-1.5">
		<div class="flex flex-wrap items-center justify-between gap-2">
			<span class="font-medium text-text">
				Context budget · {formatKB(totalUsedBytes)} / {formatKB(stats.budgetBytes)} ({budgetPercent}%)
			</span>
			{#if chat.lastUsage}
				<span
					data-testid="context-usage-telemetry"
					class="text-[11px] text-text-muted"
				>
					Last turn:
					{#if chat.lastUsage.promptTokens !== undefined}
						{chat.lastUsage.promptTokens.toLocaleString()} in
					{/if}
					{#if chat.lastUsage.completionTokens !== undefined}
						· {chat.lastUsage.completionTokens.toLocaleString()} out
					{/if}
					{#if cacheHitPercent !== null}
						· <strong class="text-text">Cache {cacheHitPercent}%</strong>
					{/if}
				</span>
			{/if}
		</div>
		<div
			role="progressbar"
			aria-label="Context budget used"
			aria-valuemin={0}
			aria-valuemax={100}
			aria-valuenow={budgetPercent}
			class="h-2 w-full overflow-hidden rounded-full bg-bg-alt"
		>
			<div
				class="h-full rounded-full transition-all"
				class:bg-accent={budgetPercent < 80}
				class:bg-warning={budgetPercent >= 80 && budgetPercent < 95}
				class:bg-error={budgetPercent >= 95}
				style={`width: ${budgetPercent}%;`}
			></div>
		</div>
		<div class="flex flex-wrap gap-1.5 text-[11px] text-text-muted">
			<span class="rounded-full border border-border bg-bg px-2 py-0.5">
				Pinned: {stats.pinnedCount}
			</span>
			<span class="rounded-full border border-border bg-bg px-2 py-0.5">
				Recent: {recentCount}
			</span>
			<span class="rounded-full border border-border bg-bg px-2 py-0.5">
				Recalled: {stats.recalledCount}
			</span>
			{#if stats.omittedCount > 0}
				<span class="rounded-full border border-border bg-bg px-2 py-0.5">
					Omitted: {stats.omittedCount}
				</span>
			{/if}
			{#if stats.truncatedIndices.length > 0}
				<span class="rounded-full border border-warning/40 bg-warning-bg px-2 py-0.5 text-warning">
					Truncated: {stats.truncatedIndices.length}
				</span>
			{/if}
		</div>
	</div>

	{#if hasStagedSources}
		<div class="space-y-1">
			<h2 class="font-medium text-text">Staged for next message</h2>
			<div class="flex flex-wrap gap-1.5 text-[11px]">
				{#each attachments as att}
					<span class="rounded-full border border-border bg-bg-alt px-2 py-0.5">
						File · {att.name} ({formatKB(new TextEncoder().encode(att.text).length)})
					</span>
				{/each}
				{#each pdfDraft as pdf (pdf.file.id)}
					<span class="rounded-full border border-border bg-bg-alt px-2 py-0.5">
						PDF · {pdf.file.name}{pdfReview?.documents.some((d) => d.id === pdf.file.id) ? " (reviewed)" : ""}
					</span>
				{/each}
				{#if includeSources && searchResult?.sources.length}
					<span class="rounded-full border border-border bg-bg-alt px-2 py-0.5">
						Web · {searchResult.sources.length} source{searchResult.sources.length === 1 ? "" : "s"}
					</span>
				{/if}
			</div>
		</div>
	{/if}

	<div class="flex flex-wrap items-center gap-2">
		<button
			type="button"
			data-testid="context-preview-btn"
			class="inline-flex min-h-[44px] items-center rounded-lg border border-border bg-bg px-3 py-1.5 font-medium hover:bg-bg-alt disabled:opacity-50"
			disabled={busy || sending}
			onclick={onPreview}
		>
			Preview context for draft
		</button>
		{#if onResetContext}
			<button
				type="button"
				data-testid="context-reset-btn"
				class="inline-flex min-h-[44px] items-center rounded-lg border border-border bg-bg px-3 py-1.5 hover:bg-bg-alt disabled:opacity-50"
				disabled={busy || sending || !canResetContext}
				onclick={onResetContext}
			>
				Reset context from here
			</button>
		{/if}
		{#if onRestoreContext && canRestoreContext}
			<button
				type="button"
				data-testid="context-restore-reset-btn"
				class="inline-flex min-h-[44px] items-center rounded-lg border border-accent/40 bg-bg px-3 py-1.5 text-accent hover:bg-bg-alt disabled:opacity-50"
				disabled={busy || sending}
				onclick={onRestoreContext}
			>
				Restore earlier context
			</button>
		{/if}
	</div>

	{#if (chat.contextStart ?? 0) > 0}
		<p class="text-text-muted">
			Model context currently starts after message #{chat.contextStart}.
		</p>
	{/if}

	{#if activePreview}
		<div class="space-y-1.5 rounded-xl border border-border bg-bg p-2.5">
			<p class="text-text-muted">
				Draft &amp; staged sources: {formatKB(activePreview.stats?.draftBytes ?? estimatedStagedBytes)} ·
				History selected: {activePreview.entries.length} of {activePreview.stats?.totalEligible ?? activePreview.entries.length} eligible messages.
			</p>
			{#if activePreview.entries.length}
				<ul class="space-y-1">
					{#each activePreview.entries as entry (entry.index)}
						<li class="flex flex-wrap items-center justify-between gap-2">
							<button
								type="button"
								class="inline-flex min-h-[44px] min-w-0 flex-1 items-center text-left underline"
								onclick={() => onJumpToMessage(entry.index)}
							>
								<span class="truncate">
									{entry.kind} · {entry.text.slice(0, 160)}
									{#if activePreview.stats?.truncatedIndices.includes(entry.index)}
										(truncated)
									{/if}
								</span>
							</button>
							<button
								type="button"
								class="inline-flex min-h-[44px] shrink-0 items-center px-2 underline text-text-muted hover:text-text disabled:opacity-50"
								disabled={busy || sending}
								onclick={() => onChangeContext(entry.index, "exclude")}
							>
								Exclude
							</button>
						</li>
					{/each}
				</ul>
			{:else}
				<p>No earlier messages selected.</p>
			{/if}
		</div>
	{/if}

	{#if chat.pinnedDocuments?.length || pinnableDocs.length}
		<div class="space-y-1.5">
			<h2 class="font-medium text-text">Pinned PDFs (active every turn, max 2 / 8 KB)</h2>
			{#if chat.pinnedDocuments?.length}
				<ul class="space-y-1">
					{#each chat.pinnedDocuments as doc (doc.id)}
						<li class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-bg px-2.5 py-1">
							<span class="min-w-0 flex-1 truncate">
								{doc.name} · p. {doc.pages.map((p) => p.page).join(", ")}
								({formatKB(doc.pages.reduce((sum, p) => sum + new TextEncoder().encode(p.excerpt).length, 0))})
							</span>
							{#if onUnpinDocument}
								<button
									type="button"
									data-testid="unpin-doc-btn"
									class="inline-flex min-h-[44px] shrink-0 items-center px-2 text-error underline disabled:opacity-50"
									disabled={busy || sending}
									onclick={() => onUnpinDocument(doc.id)}
								>
									Remove
								</button>
							{/if}
						</li>
					{/each}
				</ul>
			{/if}
			{#if onPinDocument && pinnableDocs.length}
				<div class="flex flex-wrap gap-2">
					{#each pinnableDocs as doc (doc.id)}
						<button
							type="button"
							data-testid="pin-doc-btn"
							class="inline-flex min-h-[44px] items-center rounded-lg border border-border bg-bg px-2.5 py-1 underline hover:bg-bg-alt disabled:opacity-50"
							disabled={busy || sending}
							onclick={() => onPinDocument(doc.id)}
						>
							Keep {doc.name} (p. {doc.pages.join(", ")}) active
						</button>
					{/each}
				</div>
			{/if}
		</div>
	{/if}

	{#if chat.pinnedContext?.length}
		<div class="space-y-1">
			<h2 class="font-medium text-text">Pinned for future replies</h2>
			<ul class="space-y-1">
				{#each chat.pinnedContext as index (index)}
					<li class="flex flex-wrap items-center justify-between gap-2">
						<button
							type="button"
							class="inline-flex min-h-[44px] min-w-0 flex-1 items-center text-left underline"
							onclick={() => onJumpToMessage(index)}
						>
							<span class="truncate">{chat.messages[index]?.text.slice(0, 100)}</span>
						</button>
						<button
							type="button"
							data-testid="context-inline-unpin-btn"
							class="inline-flex min-h-[44px] shrink-0 items-center px-2 underline text-text-muted hover:text-text disabled:opacity-50"
							disabled={busy || sending}
							onclick={() => onChangeContext(index, "unpin")}
						>
							Unpin
						</button>
					</li>
				{/each}
			</ul>
		</div>
	{/if}

	{#if chat.lastContext?.entries.length}
		<div class="space-y-1">
			<h2 class="font-medium text-text">Used for the last reply</h2>
			<ul class="space-y-1">
				{#each chat.lastContext.entries as { index, kind } (index)}
					<li class="flex flex-wrap items-center justify-between gap-2">
						<button
							type="button"
							class="inline-flex min-h-[44px] min-w-0 flex-1 items-center text-left underline"
							onclick={() => onJumpToMessage(index)}
						>
							<span class="truncate">{kind} · {chat.messages[index]?.text.slice(0, 100)}</span>
						</button>
						{#if index >= (chat.contextStart ?? 0) && !chat.excludedContext?.includes(index)}
							<button
								type="button"
								class="inline-flex min-h-[44px] shrink-0 items-center px-2 underline text-text-muted hover:text-text disabled:opacity-50"
								disabled={busy || sending}
								onclick={() => onChangeContext(index, "exclude")}
							>
								Exclude
							</button>
						{/if}
					</li>
				{/each}
			</ul>
		</div>
	{:else}
		<p class="text-text-muted">
			No earlier messages were used for the last reply.
		</p>
	{/if}

	{#if chat.excludedContext?.length}
		<div class="space-y-1">
			<h2 class="font-medium text-text">Excluded from future replies</h2>
			<ul class="space-y-1">
				{#each chat.excludedContext as index (index)}
					<li class="flex flex-wrap items-center justify-between gap-2">
						<button
							type="button"
							class="inline-flex min-h-[44px] min-w-0 flex-1 items-center text-left underline"
							onclick={() => onJumpToMessage(index)}
						>
							<span class="truncate">{chat.messages[index]?.text.slice(0, 100)}</span>
						</button>
						<button
							type="button"
							class="inline-flex min-h-[44px] shrink-0 items-center px-2 underline disabled:opacity-50"
							disabled={busy || sending}
							onclick={() => onChangeContext(index, "restore")}
						>
							Restore to context
						</button>
					</li>
				{/each}
			</ul>
		</div>
	{/if}
</section>
