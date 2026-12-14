<!-- ─── Tool Group Item ──────────────────────────────────────────────────────── -->
<!-- Compact row within a ToolGroupCard. Shows tree connector, tool name,       -->
<!-- subtitle, tags, open-file link, and inline DiffView for Edit/Write.        -->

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
		isLast = false,
	}: { message: ToolMessage; isLast?: boolean } = $props();
	let expanded = $state(false);
	let loadingFullContent = $state(false);

	const summary = $derived(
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

	function formatKB(length: number): string {
		return `${(length / 1024).toFixed(1)} KB`;
	}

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

	let loadingTimeout: ReturnType<typeof setTimeout> | undefined;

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

	// Error styling for result (Tailwind classes with / can't use class: directive)
	const resultErrorClass = $derived(
		message.isError ? "border-error/30 text-error" : "",
	);
</script>

<div class="tool-group-item" data-tool-id={message.id}>
	<!-- Compact row (sibling buttons — never nested) -->
	<div class="flex items-center hover:bg-bg-surface transition-colors duration-150">
		<button
			type="button"
			class="flex items-center gap-2 flex-1 min-w-0 py-1 px-3 cursor-pointer select-none text-xs text-text-dimmer bg-transparent border-none text-left"
			onclick={handleToggle}
		>
			<!-- Tree connector -->
			<span class="font-mono text-border text-xs shrink-0 w-3 text-center">
				{isLast ? "└" : "├"}
			</span>

			<!-- Tool name -->
			<span class="text-text-dimmer font-medium shrink-0">
				{message.name}
			</span>

			<!-- Subtitle -->
			{#if summary.subtitle}
				<span class="flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-xs text-text-dimmer">
					{summary.subtitle}
				</span>
			{:else}
				<span class="flex-1"></span>
			{/if}

			<!-- Tags -->
			{#if summary.tags}
				{#each summary.tags as tag}
					<span class="px-1.5 py-0.5 rounded bg-[rgba(var(--overlay-rgb),0.05)] font-mono text-sm text-text-dimmer shrink-0">
						{tag}
					</span>
				{/each}
			{/if}
		</button>

		{#if toolFilePath}
			<button
				type="button"
				class="shrink-0 flex items-center justify-center w-6 h-6 mr-1.5 max-md:min-w-[44px] max-md:min-h-[44px] rounded border-none bg-transparent text-text-dimmer hover:text-accent hover:bg-[rgba(var(--overlay-rgb),0.05)] cursor-pointer transition-colors duration-150"
				title="Open {toolFilePath}"
				aria-label="Open {toolFilePath}"
				onclick={() => openToolFile(toolFilePath)}
			>
				<Icon name="external-link" size={12} />
			</button>
		{/if}
	</div>

	<!-- Expanded result / diff -->
	{#if expanded && (toolDiff || message.result || bashCommand)}
		<div class="ml-8 mr-2.5 space-y-1.5">
			{#if toolDiff}
				<div class="my-0.5 max-h-[300px] overflow-y-auto" data-testid="tool-group-diff-preview">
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
					class="tool-result font-mono text-xs whitespace-pre-wrap break-all my-0.5 py-2 px-2.5 bg-code-bg border border-border-subtle rounded-lg text-text-secondary max-h-[300px] overflow-y-auto {resultErrorClass}"
					class:is-error={message.isError}
				>
					{#if bashCommand}<span class="text-text-muted">$ {bashCommand}</span>{#if message.result}{"\n\n"}{/if}{/if}{#if message.result}{message.result}{/if}
				</div>

				{#if message.isTruncated && message.result}
					<div class="flex items-center gap-2 mt-1 mb-1 text-xs text-text-dimmer">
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
		</div>
	{/if}
</div>
