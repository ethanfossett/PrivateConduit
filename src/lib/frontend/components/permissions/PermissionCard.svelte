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
		getMullvadPermissionMeta,
	} from "../../utils/permission-risk.js";
	import DiffView from "../chat/DiffView.svelte";
	import Icon from "../shared/Icon.svelte";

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
	const mullvadMeta = $derived(getMullvadPermissionMeta(request.toolName));

	const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
	const NUMERIC_OR_HEX_LABEL_RE = /^(?:0x[0-9a-f]+|\d+)$/i;
	const BLOCKED_MULLVAD_HOST_SUFFIXES = [
		".local",
		".internal",
		".localhost",
		".home",
		".test",
		".invalid",
		".onion",
		".ts.net",
		".home.arpa",
		".lan",
		".arpa",
	] as const;

	function isSinglePublicHostname(candidate: string): boolean {
		const normalized = candidate.trim().toLowerCase();
		if (normalized.length < 3 || normalized.length > 253) return false;
		if (/[\s*?/:@\\[\]]/.test(normalized)) return false;
		if (
			normalized.startsWith(".") ||
			normalized.endsWith(".") ||
			normalized.includes("..")
		) {
			return false;
		}
		const labels = normalized.split(".");
		if (labels.length < 2) return false;
		if (labels.every((label) => NUMERIC_OR_HEX_LABEL_RE.test(label))) {
			return false;
		}
		for (const label of labels) {
			if (!DNS_LABEL_RE.test(label)) return false;
		}
		const tld = labels[labels.length - 1] ?? "";
		if (/^\d+$/.test(tld)) return false;
		if (
			normalized === "localhost" ||
			BLOCKED_MULLVAD_HOST_SUFFIXES.some((suffix) =>
				normalized.endsWith(suffix),
			)
		) {
			return false;
		}
		return true;
	}

	function extractMullvadCandidateHost(raw: string): string | null {
		const trimmed = raw.trim();
		if (!trimmed || trimmed.includes("*")) return null;
		if (isSinglePublicHostname(trimmed)) return trimmed.toLowerCase();
		try {
			const parsed = new URL(trimmed);
			if (parsed.protocol === "https:" && isSinglePublicHostname(parsed.hostname)) {
				return parsed.hostname.toLowerCase();
			}
		} catch {
			// Not a URL
		}
		return null;
	}

	const singleMullvadHost = $derived.by<string | null>(() => {
		if (!mullvadMeta.allowSingleHostPersist) return null;

		for (const pattern of alwaysPatterns) {
			const host = extractMullvadCandidateHost(pattern);
			if (host) return host;
		}

		const inp = request.toolInput;
		if (!inp || typeof inp !== "object") return null;

		const containers: Record<string, unknown>[] = [];
		const meta =
			inp["metadata"] &&
			typeof inp["metadata"] === "object" &&
			!Array.isArray(inp["metadata"])
				? (inp["metadata"] as Record<string, unknown>)
				: undefined;
		if (meta) {
			containers.push(meta);
			for (const nestedKey of ["input", "arguments", "args"]) {
				const nested = meta[nestedKey];
				if (nested && typeof nested === "object" && !Array.isArray(nested)) {
					containers.push(nested as Record<string, unknown>);
				}
			}
		}
		containers.push(inp);
		for (const nestedKey of ["input", "arguments", "args"]) {
			const nested = inp[nestedKey];
			if (nested && typeof nested === "object" && !Array.isArray(nested)) {
				containers.push(nested as Record<string, unknown>);
			}
		}

		for (const container of containers) {
			for (const key of ["url", "href", "uri", "host", "hostname"]) {
				const val = container[key];
				if (typeof val === "string") {
					const host = extractMullvadCandidateHost(val);
					if (host) return host;
				}
			}
		}

		if (Array.isArray(inp["patterns"])) {
			for (const pattern of inp["patterns"]) {
				if (typeof pattern === "string") {
					const host = extractMullvadCandidateHost(pattern);
					if (host) return host;
				}
			}
		}

		return null;
	});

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
		class="permission-card bg-bg-alt border rounded-xl p-3 {risk.level === 'high' ? 'border-warning/60' : 'border-border'}"
	>
		<div class="flex items-center justify-between gap-2 flex-wrap mb-2">
			<div class="text-base font-medium text-text">
				Permission Required
			</div>
			<div class="flex items-center gap-1.5 flex-wrap">
				{#if mullvadMeta.viaMullvadVpn && mullvadMeta.badge}
					<span
						class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-success/12 border border-success/35 text-success"
						data-testid="permission-mullvad-badge"
					>
						<Icon name="shield-check" size={12} class="shrink-0" />
						{mullvadMeta.badge}
					</span>
				{/if}
				{#if risk.level === "high"}
					<span
						class="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold uppercase tracking-wide bg-error/15 border border-error/40 text-error"
						data-testid="permission-high-risk-badge"
					>
						High Risk
					</span>
				{/if}
			</div>
		</div>

		{#if risk.level === "high"}
			<div
				role="alert"
				class="mb-2.5 flex flex-wrap items-center gap-1.5 rounded-lg border border-warning/45 bg-warning-bg px-2.5 py-1.5 text-xs text-warning"
				data-testid="permission-risk-reasons"
			>
				{#each risk.reasons as reason}
					<span class="rounded bg-warning/15 px-1.5 py-0.5 font-medium text-warning">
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
			{#if mullvadMeta.viaMullvadVpn}
				<div class="perm-actions flex gap-2 max-sm:flex-col">
					<button
						type="button"
						class="min-h-[48px] flex-1 px-4 py-2 rounded-lg border cursor-pointer font-sans text-sm font-medium bg-success/12 border-success/25 text-success hover:bg-success/18"
						onclick={handleAllow}
					>
						Allow Once
					</button>
					{#if mullvadMeta.allowSingleHostPersist && singleMullvadHost}
						<button
							type="button"
							data-testid="permission-allow-mullvad-host"
							class="min-h-[48px] flex-1 px-4 py-2 rounded-lg border cursor-pointer font-sans text-sm font-medium bg-accent/10 border-accent/25 text-accent hover:bg-accent/15 truncate"
							title={`Always allow ${singleMullvadHost} for this session`}
							onclick={() => handleAlwaysAllowPattern(singleMullvadHost)}
						>
							Always allow <span class="font-mono">{singleMullvadHost}</span>
						</button>
					{/if}
					<button
						type="button"
						class="min-h-[48px] flex-1 px-4 py-2 rounded-lg border border-border cursor-pointer font-sans text-sm font-medium text-error hover:bg-error/[0.08]"
						onclick={handleDeny}
					>
						Deny
					</button>
				</div>
			{:else}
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
								class="w-full text-left px-3 py-2 max-md:min-h-[44px] rounded-lg border border-warning/35 cursor-pointer font-sans text-xs font-medium text-warning hover:bg-warning-bg"
								onclick={handleAlwaysAllowTool}
							>
								All <span class="font-mono">{request.toolName}</span> operations
							</button>
						{:else}
							<div
								role="alert"
								class="rounded-lg border border-warning/40 bg-warning-bg px-3 py-2 text-xs text-warning"
							>
								No narrow pattern was provided. Confirm allowing ALL <span class="font-mono font-semibold">{request.toolName}</span> operations (*)?
							</div>
							<button
								type="button"
								class="w-full text-left px-3 py-2 max-md:min-h-[44px] rounded-lg border border-warning/40 bg-warning-bg cursor-pointer font-sans text-xs font-medium text-warning hover:opacity-90"
								onclick={handleAlwaysAllowTool}
							>
								All <span class="font-mono">{request.toolName}</span> operations
							</button>
						{/if}
					</div>
				{/if}
			{/if}
		{:else}
			<div class="perm-resolved text-sm py-2 opacity-60">
				<span role="status">{delivery}</span>
			</div>
		{/if}
	</div>
</div>
