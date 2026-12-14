<!-- ─── DiffView ────────────────────────────────────────────────────────────── -->
<!-- Renders a colorized unified or desktop split diff from either             -->
<!-- { oldText, newText } (Myers diff) or { patch } (unified git/OpenCode      -->
<!-- diff), with collapsible unchanged context, copy-hunk/diff, open-file,     -->
<!-- and optional inline line-comment composer actions.                        -->

<script lang="ts">
	import type { DiffOp, SplitRow } from "../../types.js";
	import {
		buildSplitRows,
		type CollapsedDiffSegment,
		collapseUnchangedContext,
		computeDiffWithMeta,
		type DiffHunk,
		formatDiffOpsAsText,
		parseUnifiedDiff,
	} from "../../utils/diff.js";
	import { escapeHtml } from "../../utils/format.js";
	import Icon from "../shared/Icon.svelte";

	export interface DiffLineCommentSelection {
		filename?: string;
		startLine: number;
		endLine: number;
		side: "old" | "new";
		lines: string[];
		comment: string;
		mode: "append" | "send";
	}

	// ─── Props ──────────────────────────────────────────────────────────────────

	let {
		oldText,
		newText,
		patch,
		filename,
		compact = false,
		defaultCollapsedContext = true,
		onOpenFile,
		onLineComment,
	}: {
		oldText?: string;
		newText?: string;
		patch?: string;
		filename?: string;
		compact?: boolean;
		defaultCollapsedContext?: boolean;
		onOpenFile?: (path: string, line?: number) => void;
		onLineComment?: (selection: DiffLineCommentSelection) => void;
	} = $props();

	// ─── Local state ────────────────────────────────────────────────────────────

	let viewMode = $state<"unified" | "split">("unified");
	let isNarrowViewport = $state(false);
	let expandedSegments = $state<Record<string, boolean>>({});
	let copiedKey = $state<string | null>(null);
	let copyTimer: ReturnType<typeof setTimeout> | undefined;

	// Inline line comment state
	interface CommentTarget {
		key: string;
		side: "old" | "new";
		startLine: number;
		endLine: number;
		ops: DiffOp[];
		anchorIndex: number;
	}
	let commentTarget = $state<CommentTarget | null>(null);
	let commentDraft = $state("");

	// Track narrow viewport (<768px) so split view automatically falls back to unified
	$effect(() => {
		if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
			return;
		}
		const mq = window.matchMedia("(max-width: 767px)");
		const sync = () => {
			isNarrowViewport = mq.matches;
		};
		sync();
		mq.addEventListener("change", sync);
		return () => mq.removeEventListener("change", sync);
	});

	// ─── Derived Diff Data ──────────────────────────────────────────────────────

	const isPatchMode = $derived(patch !== undefined);

	const parsedPatch = $derived(
		patch !== undefined ? parseUnifiedDiff(patch) : null,
	);

	const computedResult = $derived(
		patch === undefined
			? computeDiffWithMeta(
					(oldText ?? "").split("\n"),
					(newText ?? "").split("\n"),
				)
			: null,
	);

	const ops = $derived<DiffOp[]>(
		parsedPatch ? parsedPatch.ops : (computedResult?.ops ?? []),
	);

	const hunks = $derived<DiffHunk[]>(parsedPatch ? parsedPatch.hunks : []);

	const stats = $derived({
		additions: parsedPatch
			? parsedPatch.additions
			: (computedResult?.additions ?? 0),
		deletions: parsedPatch
			? parsedPatch.deletions
			: (computedResult?.deletions ?? 0),
	});

	const truncatedReason = $derived(
		computedResult?.truncated ? computedResult.reason : undefined,
	);

	const patchNotice = $derived(
		parsedPatch?.notice ??
			(parsedPatch?.isBinary ? "Binary file changed" : undefined),
	);

	const segments = $derived<CollapsedDiffSegment[]>(
		defaultCollapsedContext ? collapseUnchangedContext(ops, 3) : [{ type: "lines", ops }],
	);

	const effectiveViewMode = $derived<"unified" | "split">(
		compact || isNarrowViewport ? "unified" : viewMode,
	);

	const splitRows = $derived<SplitRow[]>(
		effectiveViewMode === "split" ? buildSplitRows(ops) : [],
	);

	const canToggleSplit = $derived(!compact && !isNarrowViewport);

	// ─── Actions ────────────────────────────────────────────────────────────────

	async function copyText(text: string, key: string) {
		try {
			if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
				await navigator.clipboard.writeText(text);
			}
			copiedKey = key;
			clearTimeout(copyTimer);
			copyTimer = setTimeout(() => {
				copiedKey = null;
			}, 1800);
		} catch {
			// Clipboard unavailable
		}
	}

	function handleCopyAll() {
		const raw =
			patch !== undefined ? patch : formatDiffOpsAsText(ops, filename);
		void copyText(raw, "all");
	}

	function handleCopyHunk(hunk: DiffHunk, idx: number) {
		const text = [hunk.header, formatDiffOpsAsText(hunk.ops)].join("\n");
		void copyText(text, `hunk-${idx}`);
	}

	function expandSegment(id: string) {
		expandedSegments = { ...expandedSegments, [id]: true };
	}

	function opLineNo(op: DiffOp): { side: "old" | "new"; lineNo: number } {
		if (op.type === "remove") {
			return { side: "old", lineNo: op.oldLineNo ?? 1 };
		}
		return { side: "new", lineNo: op.newLineNo ?? op.oldLineNo ?? 1 };
	}

	function openCommentForOp(
		list: DiffOp[],
		idx: number,
		key: string,
		shiftKey: boolean,
	) {
		const op = list[idx];
		if (!op) return;
		const { side, lineNo } = opLineNo(op);

		// Shift-click extends active comment range within the same side
		if (shiftKey && commentTarget && commentTarget.side === side) {
			const startLine = Math.min(commentTarget.startLine, lineNo);
			const endLine = Math.max(commentTarget.endLine, lineNo);
			const rangeOps = list.filter((item) => {
				const n = side === "old" ? item.oldLineNo : item.newLineNo;
				return n !== undefined && n >= startLine && n <= endLine;
			});
			commentTarget = {
				key,
				side,
				startLine,
				endLine,
				ops: rangeOps.length > 0 ? rangeOps : [op],
				anchorIndex: idx,
			};
			return;
		}

		if (commentTarget?.key === key) {
			commentTarget = null;
			commentDraft = "";
			return;
		}

		commentTarget = {
			key,
			side,
			startLine: lineNo,
			endLine: lineNo,
			ops: [op],
			anchorIndex: idx,
		};
		commentDraft = "";
	}

	function adjustCommentRange(list: DiffOp[], delta: number) {
		if (!commentTarget) return;
		const startLine = commentTarget.startLine;
		const nextEnd = Math.max(startLine, commentTarget.endLine + delta);
		const side = commentTarget.side;
		const rangeOps = list.filter((item) => {
			const n = side === "old" ? item.oldLineNo : item.newLineNo;
			return n !== undefined && n >= startLine && n <= nextEnd;
		});
		if (rangeOps.length === 0) return;
		const lastOp = rangeOps[rangeOps.length - 1];
		const actualEnd =
			(side === "old" ? lastOp?.oldLineNo : lastOp?.newLineNo) ?? nextEnd;
		commentTarget = {
			...commentTarget,
			endLine: Math.max(startLine, actualEnd),
			ops: rangeOps,
		};
	}

	function submitComment(mode: "append" | "send") {
		if (!commentTarget || !onLineComment) return;
		const trimmed = commentDraft.trim();
		if (!trimmed) return;
		onLineComment({
			...(filename !== undefined && { filename }),
			startLine: commentTarget.startLine,
			endLine: commentTarget.endLine,
			side: commentTarget.side,
			lines: commentTarget.ops.map((o) => o.line),
			comment: trimmed,
			mode,
		});
		commentTarget = null;
		commentDraft = "";
	}

	// ─── Style Helpers ──────────────────────────────────────────────────────────

	function lineClass(type: DiffOp["type"]): string {
		switch (type) {
			case "add":
				return "diff-line diff-add group flex min-h-[20px] whitespace-pre bg-success/[0.08]";
			case "remove":
				return "diff-line diff-remove group flex min-h-[20px] whitespace-pre bg-error/[0.08]";
			default:
				return "diff-line diff-equal group flex min-h-[20px] whitespace-pre";
		}
	}

	function markerChar(type: DiffOp["type"]): string {
		if (type === "add") return "+";
		if (type === "remove") return "-";
		return "\u00a0";
	}

	function markerClass(type: DiffOp["type"]): string {
		const base =
			"diff-marker min-w-[20px] text-center shrink-0 font-semibold select-none";
		if (type === "add") return `${base} text-success`;
		if (type === "remove") return `${base} text-error`;
		return base;
	}

	function textClass(type: DiffOp["type"]): string {
		const base = "diff-text flex-1 pr-3";
		if (type === "add") return `${base} text-success`;
		if (type === "remove") return `${base} text-error`;
		return `${base} text-text-secondary`;
	}

	function splitRowClass(type: SplitRow["type"]): string {
		switch (type) {
			case "add":
				return "diff-row diff-add";
			case "remove":
				return "diff-row diff-remove";
			case "change":
				return "diff-row diff-change";
			default:
				return "diff-row diff-equal";
		}
	}
</script>

{#snippet renderOpRow(op: DiffOp, list: DiffOp[], idx: number, rowKey: string)}
	<div class={lineClass(op.type)}>
		{#if onLineComment}
			<button
				type="button"
				class="diff-comment-trigger shrink-0 w-6 flex items-center justify-center border-none bg-transparent text-text-dimmer opacity-60 group-hover:opacity-100 hover:text-accent cursor-pointer transition-opacity duration-100"
				title="Comment on line (Shift+click another line for range)"
				aria-label="Comment on line"
				onclick={(e) => openCommentForOp(list, idx, rowKey, e.shiftKey)}
			>
				<Icon name="message-square" size={11} />
			</button>
		{/if}
		{#if filename && onOpenFile && op.type !== "add" && op.oldLineNo !== undefined}
			<button
				type="button"
				class="diff-gutter diff-gutter-old min-w-[36px] px-1.5 text-right text-text-dimmer hover:text-accent select-none shrink-0 text-[11px] border-r border-border-subtle bg-transparent border-y-0 border-l-0 cursor-pointer"
				title="Open file at line {op.oldLineNo}"
				onclick={() => onOpenFile(filename, op.oldLineNo)}
			>
				{op.oldLineNo}
			</button>
		{:else}
			<span
				class="diff-gutter diff-gutter-old min-w-[36px] px-1.5 text-right text-text-dimmer select-none shrink-0 text-[11px] border-r border-border-subtle"
			>
				{op.type !== "add" ? (op.oldLineNo ?? "") : ""}
			</span>
		{/if}
		{#if filename && onOpenFile && op.type !== "remove" && op.newLineNo !== undefined}
			<button
				type="button"
				class="diff-gutter diff-gutter-new min-w-[36px] px-1.5 text-right text-text-dimmer hover:text-accent select-none shrink-0 text-[11px] bg-transparent border-none cursor-pointer"
				title="Open file at line {op.newLineNo}"
				onclick={() => onOpenFile(filename, op.newLineNo)}
			>
				{op.newLineNo}
			</button>
		{:else}
			<span
				class="diff-gutter diff-gutter-new min-w-[36px] px-1.5 text-right text-text-dimmer select-none shrink-0 text-[11px]"
			>
				{op.type !== "remove" ? (op.newLineNo ?? "") : ""}
			</span>
		{/if}
		<span class={markerClass(op.type)}>{markerChar(op.type)}</span>
		<span class={textClass(op.type)}>{@html escapeHtml(op.line || "")}</span>
	</div>

	{#if commentTarget?.key === rowKey}
		<div
			class="diff-inline-comment whitespace-normal font-sans border-y border-accent/30 bg-bg-alt px-3 py-2 space-y-2"
			data-testid="diff-inline-comment"
		>
			<div class="flex items-center justify-between gap-2 text-xs text-text-muted">
				<span class="font-mono truncate">
					{filename ? `${filename}:` : ""}L{commentTarget.startLine}{commentTarget.endLine > commentTarget.startLine ? `-L${commentTarget.endLine}` : ""}
					<span class="text-text-dimmer">({commentTarget.ops.length} line{commentTarget.ops.length === 1 ? "" : "s"})</span>
				</span>
				<div class="flex items-center gap-1 shrink-0">
					<button
						type="button"
						class="px-1.5 py-0.5 max-md:min-h-[44px] max-md:min-w-[44px] rounded border border-border-subtle bg-transparent text-text-muted hover:text-text cursor-pointer text-[11px]"
						title="Extend range by 1 line"
						onclick={() => adjustCommentRange(list, 1)}
					>
						+1 line
					</button>
					{#if commentTarget.endLine > commentTarget.startLine}
						<button
							type="button"
							class="px-1.5 py-0.5 max-md:min-h-[44px] max-md:min-w-[44px] rounded border border-border-subtle bg-transparent text-text-muted hover:text-text cursor-pointer text-[11px]"
							title="Shrink range by 1 line"
							onclick={() => adjustCommentRange(list, -1)}
						>
							-1
						</button>
					{/if}
					<button
						type="button"
						class="p-1 max-md:min-h-[44px] max-md:min-w-[44px] rounded border-none bg-transparent text-text-dimmer hover:text-text cursor-pointer flex items-center justify-center"
						title="Cancel comment"
						aria-label="Cancel comment"
						onclick={() => { commentTarget = null; commentDraft = ""; }}
					>
						<Icon name="x" size={13} />
					</button>
				</div>
			</div>
			<textarea
				class="w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-[16px] md:text-xs text-text placeholder:text-text-dimmer resize-y min-h-[60px] focus:outline-none focus:border-accent"
				placeholder="Add a comment or instruction about these lines…"
				bind:value={commentDraft}
				onkeydown={(e) => {
					if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
						e.preventDefault();
						submitComment("append");
					} else if (e.key === "Escape") {
						e.stopPropagation();
						commentTarget = null;
						commentDraft = "";
					}
				}}
			></textarea>
			<div class="flex flex-wrap items-center justify-end gap-2">
				<button
					type="button"
					class="px-2.5 py-1 max-md:min-h-[44px] rounded-md border border-border bg-transparent text-xs text-text-secondary hover:bg-[rgba(var(--overlay-rgb),0.04)] hover:text-text cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
					disabled={commentDraft.trim().length === 0}
					onclick={() => submitComment("append")}
				>
					Stage in composer
				</button>
				<button
					type="button"
					class="inline-flex items-center gap-1.5 px-2.5 py-1 max-md:min-h-[44px] rounded-md border border-accent/40 bg-accent/15 text-xs font-medium text-accent hover:bg-accent/25 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
					disabled={commentDraft.trim().length === 0}
					onclick={() => submitComment("send")}
				>
					<Icon name="send" size={12} />
					Send to agent
				</button>
			</div>
		</div>
	{/if}
{/snippet}

<div class="diff-container">
	<!-- Header / Toolbar -->
	{#if filename || !compact}
		<div
			class="diff-header flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 bg-code-bg border border-border-subtle border-b-0 rounded-t-lg"
		>
			<div class="flex items-center gap-2 min-w-0 flex-1">
				{#if filename}
					{#if onOpenFile}
						<button
							type="button"
							class="diff-filename inline-flex items-center gap-1.5 text-xs font-mono text-text-secondary hover:text-accent bg-transparent border-none p-0 cursor-pointer truncate text-left"
							title="Open {filename}"
							onclick={() => onOpenFile(filename)}
						>
							<span class="truncate">{filename}</span>
							<Icon name="external-link" size={12} class="shrink-0 opacity-70" />
						</button>
					{:else}
						<span class="diff-filename text-xs font-mono text-text-dimmer truncate">
							{filename}
						</span>
					{/if}
				{/if}

				<!-- Diff stats -->
				<div class="diff-stats flex items-center gap-1.5 text-xs shrink-0">
					{#if stats.additions > 0}
						<span class="text-success font-medium">+{stats.additions}</span>
					{/if}
					{#if stats.deletions > 0}
						<span class="text-error font-medium">-{stats.deletions}</span>
					{/if}
					{#if stats.additions === 0 && stats.deletions === 0 && !patchNotice}
						<span class="text-text-dimmer">No changes</span>
					{/if}
				</div>
			</div>

			<div class="diff-toggle-bar flex items-center gap-1 shrink-0">
				{#if canToggleSplit}
					<button
						type="button"
						class={"diff-toggle-btn text-xs px-2 py-0.5 rounded border cursor-pointer font-sans transition-colors duration-100 " + (effectiveViewMode === "unified" ? "bg-accent/20 border-accent/40 text-accent font-medium" : "bg-transparent border-border text-text-dimmer hover:text-text hover:border-border-subtle")}
						onclick={() => (viewMode = "unified")}
					>
						Unified
					</button>
					<button
						type="button"
						class={"diff-toggle-btn text-xs px-2 py-0.5 rounded border cursor-pointer font-sans transition-colors duration-100 " + (effectiveViewMode === "split" ? "bg-accent/20 border-accent/40 text-accent font-medium" : "bg-transparent border-border text-text-dimmer hover:text-text hover:border-border-subtle")}
						onclick={() => (viewMode = "split")}
					>
						Split
					</button>
				{/if}
				{#if ops.length > 0 || (patch && patch.length > 0)}
					<button
						type="button"
						class="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded border border-border bg-transparent text-text-dimmer hover:text-text cursor-pointer transition-colors duration-100"
						title="Copy diff"
						onclick={handleCopyAll}
					>
						<Icon name={copiedKey === "all" ? "check" : "copy"} size={12} />
						{#if !compact}
							<span>{copiedKey === "all" ? "Copied" : "Copy"}</span>
						{/if}
					</button>
				{/if}
			</div>
		</div>
	{:else}
		<!-- Compact stats bar when no filename -->
		<div
			class="diff-stats flex items-center justify-between gap-2 px-2.5 py-1 text-xs bg-code-bg border border-border-subtle border-b-0 rounded-t-lg"
		>
			<div class="flex items-center gap-2">
				{#if stats.additions > 0}
					<span class="text-success font-medium">+{stats.additions}</span>
				{/if}
				{#if stats.deletions > 0}
					<span class="text-error font-medium">-{stats.deletions}</span>
				{/if}
				{#if stats.additions === 0 && stats.deletions === 0 && !patchNotice}
					<span class="text-text-dimmer">No changes</span>
				{/if}
			</div>
			{#if ops.length > 0}
				<button
					type="button"
					class="inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded border border-border-subtle bg-transparent text-text-dimmer hover:text-text cursor-pointer"
					title="Copy diff"
					onclick={handleCopyAll}
				>
					<Icon name={copiedKey === "all" ? "check" : "copy"} size={11} />
				</button>
			{/if}
		</div>
	{/if}

	{#if truncatedReason}
		<div
			class="px-3 py-1.5 text-xs text-amber-300 bg-amber-500/10 border-x border-border-subtle"
			data-testid="diff-truncated-banner"
		>
			{truncatedReason}
		</div>
	{/if}

	{#if patchNotice && ops.length === 0}
		<div
			class="px-3 py-3 text-xs font-mono text-text-muted bg-code-bg border border-border-subtle rounded-b-lg"
			data-testid="diff-notice"
		>
			{patchNotice}
		</div>
	{:else if effectiveViewMode === "unified"}
		<!-- Unified view -->
		<div
			class="diff-viewer font-mono text-xs leading-normal overflow-x-auto bg-code-bg border border-border-subtle rounded-b-lg"
		>
			{#if isPatchMode && hunks.length > 0}
				{#each hunks as hunk, hIdx (hIdx + ":" + hunk.header)}
					<div
						class="diff-hunk-header flex items-center justify-between gap-2 px-2.5 py-1 bg-accent/[0.06] border-y border-border-subtle/70 text-[11px] text-text-muted select-none first:border-t-0"
					>
						<span class="truncate">{hunk.header}</span>
						<button
							type="button"
							class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border-none bg-transparent text-text-dimmer hover:text-text cursor-pointer shrink-0"
							title="Copy hunk"
							onclick={() => handleCopyHunk(hunk, hIdx)}
						>
							<Icon name={copiedKey === `hunk-${hIdx}` ? "check" : "copy"} size={11} />
						</button>
					</div>
					{#each hunk.ops as op, oIdx (hIdx + "-" + oIdx)}
						{@render renderOpRow(op, hunk.ops, oIdx, `h${hIdx}-${oIdx}`)}
					{/each}
				{/each}
				{#if patchNotice}
					<div class="px-3 py-1.5 text-[11px] text-amber-300 bg-amber-500/10 border-t border-border-subtle">
						{patchNotice}
					</div>
				{/if}
			{:else}
				{#each segments as seg, sIdx (seg.type === "collapsed" ? seg.id : `lines-${sIdx}`)}
					{#if seg.type === "collapsed" && !expandedSegments[seg.id]}
						<button
							type="button"
							class="diff-collapsed-toggle w-full flex items-center justify-center gap-1.5 py-1 px-3 max-md:min-h-[44px] bg-bg-alt/60 hover:bg-bg-alt border-y border-border-subtle/70 text-[11px] font-sans text-text-dimmer hover:text-text cursor-pointer"
							data-testid="diff-expand-context"
							onclick={() => expandSegment(seg.id)}
						>
							<Icon name="chevron-down" size={12} />
							<span>Show {seg.count} unchanged line{seg.count === 1 ? "" : "s"}</span>
						</button>
					{:else}
						{#each seg.ops as op, oIdx (sIdx + "-" + oIdx)}
							{@render renderOpRow(op, seg.ops, oIdx, `s${sIdx}-${oIdx}`)}
						{/each}
					{/if}
				{/each}
			{/if}
		</div>
	{:else}
		<!-- Split (side-by-side) view (desktop only) -->
		<div
			class="diff-split-view overflow-x-auto bg-code-bg border border-border-subtle rounded-b-lg"
		>
			<table class="diff-table w-full font-mono text-xs leading-normal border-collapse">
				<tbody>
					{#each splitRows as row, idx (row.type + "-" + idx)}
						<tr class={splitRowClass(row.type)}>
							<!-- Old side -->
							<td
								class="diff-ln text-right text-text-dimmer select-none px-2 text-[11px] w-[40px]"
							>
								{row.oldLineNo ?? ""}
							</td>
							<td
								class={"diff-marker text-center select-none font-semibold w-[20px]" + (row.type === "remove" || row.type === "change" ? " text-error" : "")}
							>
								{row.type === "remove" || row.type === "change" ? "-" : "\u00a0"}
							</td>
							<td
								class={"diff-code whitespace-pre pr-2 w-1/2 border-r border-border-subtle" + (row.type === "remove" || row.type === "change" ? " bg-error/[0.08] text-error" : " text-text-secondary")}
							>
								{#if row.oldLine !== null}
									{@html escapeHtml(row.oldLine)}
								{:else}
									&nbsp;
								{/if}
							</td>

							<!-- New side -->
							<td
								class="diff-ln text-right text-text-dimmer select-none px-2 text-[11px] w-[40px]"
							>
								{row.newLineNo ?? ""}
							</td>
							<td
								class={"diff-marker text-center select-none font-semibold w-[20px]" + (row.type === "add" || row.type === "change" ? " text-success" : "")}
							>
								{row.type === "add" || row.type === "change" ? "+" : "\u00a0"}
							</td>
							<td
								class={"diff-code whitespace-pre pr-2 w-1/2" + (row.type === "add" || row.type === "change" ? " bg-success/[0.08] text-success" : " text-text-secondary")}
							>
								{#if row.newLine !== null}
									{@html escapeHtml(row.newLine)}
								{:else}
									&nbsp;
								{/if}
							</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{/if}
</div>
