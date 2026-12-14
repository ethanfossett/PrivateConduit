<!-- ─── Permission Card ────────────────────────────────────────────────────── -->
<!-- Displays a permission request with Allow / Always Allow / Deny actions, -->
<!-- high-risk indicators, and inline DiffView previews for Edit/Write.      -->
<!-- Preserves .permission-card class and [data-request-id] for E2E.         -->

<script lang="ts">
	import { onDestroy } from "svelte";
	import { wsSend } from "../../stores/ws.svelte.js";
	import type { PermissionRequest } from "../../types.js";
	import {
		assessPermissionRisk,
		formatPermissionDetails,
	} from "../../utils/permission-risk.js";
	import DiffView from "../chat/DiffView.svelte";

	let {
		request,
		inline = false,
	}: { request: PermissionRequest; inline?: boolean } = $props();

	let resolved = $state<"allow" | "allow_always" | "deny" | null>(null);
	let showAlwaysOptions = $state(false);
	let expanded = $state(false);
	let delivery = $state("");
	let timer: ReturnType<typeof setTimeout> | undefined;
	onDestroy(() => clearTimeout(timer));

	function sendDecision(
		decision: "allow" | "allow_always" | "deny",
		scope?: "tool" | "pattern",
		pattern?: string,
	) {
		if (resolved) return;
		if (
			!wsSend({
				type: "permission_response",
				requestId: request.requestId,
				decision,
				...(scope && { persistScope: scope }),
				...(pattern && { persistPattern: pattern }),
			})
		) {
			delivery = "Reconnect to send this decision.";
			return;
		}
		resolved = decision;
		delivery = "Sending decision…";
		clearTimeout(timer);
		timer = setTimeout(() => {
			resolved = null;
			delivery =
				"Decision was not confirmed. Refresh the session before trying again.";
		}, 8000);
	}

	const alwaysPatterns = $derived(request.always ?? []);
	const hasPatterns = $derived(alwaysPatterns.length > 0);
	const details = $derived(
		formatPermissionDetails(request.toolName, request.toolInput),
	);
	const risk = $derived(
		assessPermissionRisk(request.toolName, request.toolInput, alwaysPatterns),
	);

	// Extract inline diff preview for Edit / Write or payloads carrying diff/patch
	const diffPreview = $derived.by<{
		patch?: string;
		oldText?: string;
		newText?: string;
		filename?: string;
	} | null>(() => {
		const inp = request.toolInput;
		if (!inp || typeof inp !== "object") return null;

		const meta =
			inp["metadata"] &&
			typeof inp["metadata"] === "object" &&
			!Array.isArray(inp["metadata"])
				? (inp["metadata"] as Record<string, unknown>)
				: undefined;

		const pickStr = (key: string): string | undefined => {
			const fromMeta = meta?.[key];
			if (typeof fromMeta === "string") return fromMeta;
			const fromInp = inp[key];
			if (typeof fromInp === "string") return fromInp;
			return undefined;
		};

		const filename =
			pickStr("filePath") ??
			pickStr("filepath") ??
			pickStr("file_path") ??
			pickStr("path") ??
			pickStr("file");

		const patch = pickStr("diff") ?? pickStr("patch");
		if (patch && patch.trim().length > 0) {
			return {
				patch,
				...(filename !== undefined && { filename }),
			};
		}

		const oldText = pickStr("oldString") ?? pickStr("old_string");
		const newText = pickStr("newString") ?? pickStr("new_string");
		if (oldText !== undefined && newText !== undefined) {
			return {
				oldText,
				newText,
				...(filename !== undefined && { filename }),
			};
		}

		const lowerTool = request.toolName.toLowerCase();
		const content = pickStr("content");
		if (
			(lowerTool === "write" || lowerTool === "edit") &&
			content !== undefined
		) {
			return {
				oldText: "",
				newText: content,
				...(filename !== undefined && { filename }),
			};
		}

		return null;
	});

	function handleAllow() {
		sendDecision("allow");
	}
	function handleAlwaysAllowTool() {
		sendDecision("allow_always", "tool");
	}
	function handleAlwaysAllowPattern(pattern: string) {
		sendDecision("allow_always", "pattern", pattern);
	}

	function handleAlwaysAllow() {
		if (resolved) return;
		showAlwaysOptions = !showAlwaysOptions;
	}

	function handleDeny() {
		sendDecision("deny");
	}
</script>

<div
	class={inline ? "" : "my-2 mx-auto max-w-[760px] px-5"}
	data-request-id={request.requestId}
>
	<div
		class="permission-card bg-bg-alt border rounded-xl p-3 {risk.level === 'high' ? 'border-amber-500/60' : 'border-border'}"
	>
		<div class="flex items-center justify-between gap-2 mb-2">
			<div class="text-base font-medium text-text">
				Permission Required
			</div>
			{#if risk.level === "high"}
				<span
					class="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold uppercase tracking-wide bg-error/15 border border-error/40 text-error"
					data-testid="permission-high-risk-badge"
				>
					High Risk
				</span>
			{/if}
		</div>

		{#if risk.level === "high"}
			<div
				role="alert"
				class="mb-2.5 flex flex-wrap items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-300"
				data-testid="permission-risk-reasons"
			>
				{#each risk.reasons as reason}
					<span class="rounded bg-amber-500/20 px-1.5 py-0.5 font-medium text-amber-200">
						{reason}
					</span>
				{/each}
			</div>
		{/if}

		<div class="font-mono text-xs text-accent mb-1 break-all">
			{request.toolName}
		</div>

		{#if diffPreview}
			<div
				class="mb-2.5 max-h-[260px] overflow-y-auto"
				data-testid="permission-diff-preview"
			>
				<DiffView
					{...(diffPreview.patch !== undefined ? { patch: diffPreview.patch } : {})}
					{...(diffPreview.oldText !== undefined ? { oldText: diffPreview.oldText } : {})}
					{...(diffPreview.newText !== undefined ? { newText: diffPreview.newText } : {})}
					{...(diffPreview.filename !== undefined ? { filename: diffPreview.filename } : {})}
					compact
				/>
			</div>
		{/if}

		{#if details.fullText && !diffPreview}
			<div class="mb-2.5">
				<div
					class="font-mono text-xs text-text-secondary bg-code-bg rounded-md p-2 whitespace-pre-wrap break-all {expanded ? 'max-h-[420px]' : 'max-h-[150px]'} overflow-y-auto"
				>
					{details.truncated && !expanded ? details.summary : details.fullText}
				</div>
				{#if details.truncated}
					<button
						type="button"
						class="mt-1 max-md:min-h-[44px] inline-flex items-center text-xs text-accent hover:underline cursor-pointer bg-transparent border-none p-0"
						onclick={() => { expanded = !expanded; }}
					>
						{expanded ? "Collapse" : "Show full details"}
					</button>
				{/if}
			</div>
		{:else if details.fullText && diffPreview}
			<details class="mb-2.5 text-xs">
				<summary class="cursor-pointer text-text-dimmer hover:text-text select-none">
					Raw request details
				</summary>
				<div
					class="mt-1 font-mono text-xs text-text-secondary bg-code-bg rounded-md p-2 whitespace-pre-wrap break-all max-h-[200px] overflow-y-auto"
				>
					{details.fullText}
				</div>
			</details>
		{/if}

		{#if !resolved}
			{#if delivery}<p role="status" class="mb-2 text-sm text-text-muted">{delivery}</p>{/if}
			<div class="perm-actions flex gap-2 max-sm:flex-col">
				<button
					type="button"
					class="min-h-[48px] flex-1 px-4 py-2 rounded-lg border cursor-pointer font-sans text-sm font-medium bg-success/10 border-success/20 text-success hover:bg-success/15"
					onclick={handleAllow}
				>
					Allow once
				</button>
				<button
					type="button"
					class="min-h-[48px] flex-1 px-4 py-2 rounded-lg border cursor-pointer font-sans text-sm font-medium bg-success/[0.08] border-success/15 text-success/70 hover:bg-success/15"
					onclick={handleAlwaysAllow}
				>
					Always Allow &#x25BE;
				</button>
				<button
					type="button"
					class="min-h-[48px] flex-1 px-4 py-2 rounded-lg border border-border cursor-pointer font-sans text-sm font-medium text-error hover:bg-error/[0.08]"
					onclick={handleDeny}
				>
					Deny
				</button>
			</div>

			{#if showAlwaysOptions}
				<div class="mt-2 flex flex-col gap-1.5">
					{#if hasPatterns}
						<div class="text-xs text-text-secondary mb-0.5">Always allow:</div>
						{#each alwaysPatterns as pattern}
							<button
								type="button"
								class="w-full text-left px-3 py-2 max-md:min-h-[44px] rounded-lg border border-border cursor-pointer font-mono text-xs text-text-secondary hover:bg-success/[0.06] hover:text-success/80 hover:border-success/15 break-all"
								onclick={() => handleAlwaysAllowPattern(pattern)}
							>
								{pattern}
							</button>
						{/each}
						<button
							type="button"
							class="w-full text-left px-3 py-2 max-md:min-h-[44px] rounded-lg border border-amber-500/30 cursor-pointer font-sans text-xs font-medium text-amber-300 hover:bg-amber-500/10"
							onclick={handleAlwaysAllowTool}
						>
							All <span class="font-mono">{request.toolName}</span> operations
						</button>
					{:else}
						<div
							role="alert"
							class="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
						>
							No narrow pattern was provided. Confirm allowing ALL <span class="font-mono font-semibold">{request.toolName}</span> operations (*)?
						</div>
						<button
							type="button"
							class="w-full text-left px-3 py-2 max-md:min-h-[44px] rounded-lg border border-amber-500/40 bg-amber-500/10 cursor-pointer font-sans text-xs font-medium text-amber-200 hover:bg-amber-500/20"
							onclick={handleAlwaysAllowTool}
						>
							All <span class="font-mono">{request.toolName}</span> operations
						</button>
					{/if}
				</div>
			{/if}
		{:else}
			<div class="perm-resolved text-sm py-2 opacity-60">
				<span role="status">{delivery}</span>
			</div>
		{/if}
	</div>
</div>
