<!-- ─── Tool Generic Card ─────────────────────────────────────────────────── -->
<!-- Renders all non-question, non-subagent tool calls with expand/collapse, -->
<!-- inline DiffView for Edit/Write, clickable file links, result preview,   -->
<!-- and truncation handling.                                                -->

<script lang="ts">
	import { openFileViewer } from "../../stores/ui.svelte.js";
	import { wsSend } from "../../stores/ws.svelte.js";
	import type { ToolMessage } from "../../types.js";
	import { TOOL_CONTENT_LOAD_TIMEOUT_MS } from "../../ui-constants.js";
	import { extractToolSummary } from "../../utils/group-tools.js";
	import Icon from "../shared/Icon.svelte";
	import DiffView from "./DiffView.svelte";

	let {
		message,
		groupRadius,
	}: {
		message: ToolMessage;
		groupRadius: string;
	} = $props();

	// ─── Local state ────────────────────────────────────────────────────────

	let expanded = $state(false);
	let loadingFullContent = $state(false);
	let loadingTimeout: ReturnType<typeof setTimeout> | undefined;

	function formatKB(length: number): string {
		return `${(length / 1024).toFixed(1)} KB`;
	}

	function requestFullContent() {
		loadingFullContent = true;
		wsSend({ type: "get_tool_content", toolId: message.id });
		clearTimeout(loadingTimeout);
		loadingTimeout = setTimeout(() => {
			loadingFullContent = false;
		}, TOOL_CONTENT_LOAD_TIMEOUT_MS);
	}

	$effect(() => {
		if (!message.isTruncated) {
			loadingFullContent = false;
			clearTimeout(loadingTimeout);
		}
	});

	function handleToggle() {
		expanded = !expanded;
	}

	function openToolFile(filePath: string, line?: number) {
		openFileViewer(filePath);
		wsSend({ type: "get_file_content", path: filePath });
		if (line !== undefined && typeof window !== "undefined") {
			window.dispatchEvent(
				new CustomEvent("fileviewer:scroll-to-line", {
					detail: { path: filePath, line },
				}),
			);
		}
	}

	// ─── Status display ─────────────────────────────────────────────────────

	const statusIconName = $derived.by(() => {
		switch (message.status) {
			case "running":
			case "pending":
				return "loader";
			case "completed":
				return "check";
			case "error":
				return "circle-alert";
			default:
				return "loader";
		}
	});

	const statusIconClass = $derived.by(() => {
		if (message.status === "running" || message.status === "pending")
			return "text-accent";
		if (message.status === "error") return "text-error";
		if (message.status === "completed") return "text-success";
		return "text-text-dimmer";
	});

	const leftHairlineClass = $derived.by(() => {
		if (message.status === "error") return "border-l-2 border-l-error";
		if (message.status === "running" || message.status === "pending")
			return "border-l-2 border-l-warning";
		if (message.status === "completed") return "border-l-2 border-l-success/75";
		return "";
	});

	const subtitleText = $derived.by(() => {
		switch (message.status) {
			case "pending":
				return "Pending…";
			case "running":
				return "Running…";
			case "completed":
				return "Done";
			case "error":
				return "Error";
			default:
				return "";
		}
	});

	const resultErrorClass = $derived(
		message.isError ? "border-error/30 text-error" : "",
	);

	// Tool input summary (subtitle + tags)
	const toolSummary = $derived(
		extractToolSummary(
			message.name,
			message.input as Record<string, unknown> | undefined,
		),
	);

	const lowerName = $derived(message.name.toLowerCase());

	// Extract clickable file path for Read / Edit / Write
	const toolFilePath = $derived.by<string | null>(() => {
		if (lowerName !== "read" && lowerName !== "edit" && lowerName !== "write") {
			return null;
		}
		const inp = message.input as Record<string, unknown> | null | undefined;
		if (!inp) return null;
		const candidate = inp["filePath"] ?? inp["file_path"] ?? inp["path"];
		return typeof candidate === "string" && candidate.length > 0
			? candidate
			: null;
	});

	// Extract inline diff preview for Edit and Write tools
	const toolDiff = $derived.by<{
		oldText: string;
		newText: string;
		filename?: string;
	} | null>(() => {
		const inp = message.input as Record<string, unknown> | null | undefined;
		if (!inp) return null;
		if (lowerName === "edit") {
			const oldStr = inp["oldString"] ?? inp["old_string"];
			const newStr = inp["newString"] ?? inp["new_string"];
			if (typeof oldStr === "string" && typeof newStr === "string") {
				return {
					oldText: oldStr,
					newText: newStr,
					...(toolFilePath !== null && { filename: toolFilePath }),
				};
			}
		} else if (lowerName === "write") {
			const content = inp["content"];
			if (typeof content === "string") {
				return {
					oldText: "",
					newText: content,
					...(toolFilePath !== null && { filename: toolFilePath }),
				};
			}
		}
		return null;
	});

	// For Bash/Shell tools, extract the raw command for display in expanded view
	const bashCommand = $derived.by(() => {
		if (message.name !== "Bash") return null;
		const inp = message.input as Record<string, unknown> | null | undefined;
		if (!inp) return null;
		const cmd = inp["command"] as string | undefined;
		return cmd ?? null;
	});

	// Description preview (prefer input subtitle, then first line of result, then status)
	const descText = $derived.by(() => {
		if (toolSummary.subtitle) return toolSummary.subtitle;
		if (message.result) {
			const firstLine = message.result.split("\n")[0] ?? "";
			return firstLine.length > 60
				? `${firstLine.slice(0, 60)}…`
				: firstLine;
		}
		if (message.status === "running") return "Running…";
		return "";
	});
</script>

<div
	class="bg-bg-surface border border-border-subtle {leftHairlineClass} {groupRadius} relative overflow-hidden"
>
	{#if message.status === 'running'}
		<div
			class="absolute inset-0 pointer-events-none"
			style="background: linear-gradient(90deg, transparent 0%, color-mix(in srgb, var(--color-warning) 5%, transparent) 50%, transparent 100%); animation: tool-shimmer-slide 2s ease-in-out infinite;"
		></div>
	{/if}

	<div class="flex items-center hover:bg-bg-alt/50 transition-colors duration-150">
		<button
			type="button"
			class="tool-header flex items-center gap-2.5 flex-1 min-w-0 py-2 px-3 cursor-pointer select-none text-xs text-text-dimmer bg-transparent border-none text-left"
			onclick={handleToggle}
		>
			<span
				class="tool-chevron text-text-dimmer transition-transform duration-200 [&_.lucide]:w-3.5 [&_.lucide]:h-3.5"
				class:rotate-90={expanded}
			>
				<Icon name="chevron-right" size={14} />
			</span>

			{#if message.status === 'running'}
				<span class="tool-status-icon shrink-0 text-accent [&_.lucide]:w-3.5 [&_.lucide]:h-3.5">
					<Icon name="loader-circle" size={14} class="icon-spin-inline" />
				</span>
			{:else}
				<span class="tool-status-icon shrink-0 [&_.lucide]:w-3.5 [&_.lucide]:h-3.5 {statusIconClass}">
					<Icon name={statusIconName} size={14} />
				</span>
			{/if}

			<span class="tool-name font-medium text-text-dimmer">
				{message.name}
			</span>

			<span
				class="tool-desc flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-xs text-text-dimmer"
			>
				{descText}
			</span>

			{#if toolSummary.tags}
				{#each toolSummary.tags as tag}
					<span class="px-1.5 py-0.5 rounded bg-[rgba(var(--overlay-rgb),0.05)] font-mono text-sm text-text-dimmer shrink-0">
						{tag}
					</span>
				{/each}
			{/if}
		</button>

		{#if toolFilePath}
			<button
				type="button"
				class="shrink-0 flex items-center justify-center w-7 h-7 mr-1.5 max-md:min-w-[44px] max-md:min-h-[44px] rounded border-none bg-transparent text-text-dimmer hover:text-accent hover:bg-[rgba(var(--overlay-rgb),0.05)] cursor-pointer transition-colors duration-150"
				title="Open {toolFilePath}"
				aria-label="Open {toolFilePath}"
				onclick={() => openToolFile(toolFilePath)}
			>
				<Icon name="external-link" size={13} />
			</button>
		{/if}
	</div>

	{#if message.status !== 'completed'}
		<div
			class="tool-subtitle flex items-center gap-1.5 py-0.5 px-3 pl-4 text-xs italic text-text-dimmer"
		>
			<span class="tool-connector font-mono not-italic text-border">└</span>
			<span class="tool-subtitle-text">{subtitleText}</span>
		</div>
	{/if}

	{#if expanded && (toolDiff || message.result || bashCommand)}
		{#if toolDiff}
			<div class="my-1 mx-2.5 max-h-[320px] overflow-y-auto" data-testid="tool-diff-preview">
				<DiffView
					oldText={toolDiff.oldText}
					newText={toolDiff.newText}
					{...(toolDiff.filename !== undefined ? { filename: toolDiff.filename } : {})}
					compact
					onOpenFile={openToolFile}
				/>
			</div>
		{/if}

		{#if message.result || bashCommand}
			<div
				class="tool-result font-mono text-xs whitespace-pre-wrap break-all my-0.5 mx-2.5 py-3 px-4 bg-code-bg border border-border-subtle rounded-lg text-text-secondary max-h-[200px] overflow-y-auto {resultErrorClass}"
				class:is-error={message.isError}
			>
				{#if bashCommand}<span class="text-text-muted">$ {bashCommand}</span>{#if message.result}{"\n\n"}{/if}{/if}{#if message.result}{message.result}{/if}
			</div>

			{#if message.isTruncated && message.result}
				<div class="flex items-center gap-2 mx-2.5 mt-1 mb-1 text-xs text-text-dimmer">
					<span class="font-mono">
						Showing {formatKB(message.result.length)} of {formatKB(message.fullContentLength ?? message.result.length)}
					</span>
					<button
						type="button"
						class="px-2 py-0.5 max-md:min-h-[44px] rounded bg-accent/10 text-accent hover:bg-accent/20 transition-colors duration-150 text-xs font-medium disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer border-none"
						onclick={requestFullContent}
						disabled={loadingFullContent}
					>
						{#if loadingFullContent}
							Loading…
						{:else}
							Show full output
						{/if}
					</button>
				</div>
			{/if}
		{/if}
	{/if}
</div>
