<!-- ─── Assistant Message ────────────────────────────────────────────────────── -->
<!-- Renders assistant markdown with streaming support, code blocks with -->
<!-- language headers + copy buttons, mermaid diagrams, and copy-on-click. -->
<!-- Preserves .msg-assistant class for E2E. -->

<script module lang="ts">
	// Module-level: shared across all AssistantMessage instances.
	// Avoids O(n) mermaid re-init when theme changes with many visible messages.
	let mermaidTheme: string | null = null;
	let mermaidModule: Promise<typeof import("mermaid")> | undefined;
</script>

<script lang="ts">
	import { tick, onDestroy } from "svelte";
	import type { AssistantMessage } from "../../types.js";
	import { copyToClipboard } from "../../utils/clipboard.js";
	import { isLoading } from "../../stores/chat.svelte.js";
	import { stageCodeToChatHandoff } from "../../stores/chat-handoff.svelte.js";
	import {
		discoveryState,
		formatModelName,
		getActiveModel,
	} from "../../stores/discovery.svelte.js";
	import {
		getCurrentSessionId,
		getCurrentSlug,
		navigate,
	} from "../../stores/router.svelte.js";
	import { wsSend } from "../../stores/ws.svelte.js";
	import Icon from "../shared/Icon.svelte";
	import { initTableScrollShadows } from "../../utils/table-scroll.js";
	import {
		loadHighlighter,
		loadHighlighterForLanguage,
	} from "../../utils/highlighter.js";
	import {
		type SecretMatch,
		scanOutboundPayload,
	} from "../../utils/secret-scanner.js";
	import type { SecretReviewDecision } from "../input/composer-commands.js";
	import SecretReviewModal from "../input/SecretReviewModal.svelte";
	import {
		themeState,
		getCurrentTheme,
	} from "../../stores/theme.svelte.js";
	import { computeMermaidVars } from "../../stores/theme-compute.js";

	let { message }: { message: AssistantMessage } = $props();
	let containerEl: HTMLDivElement | undefined = $state();

	// ─── 1-click copy state ────────────────────────────────────────────────────
	type CopyState = "idle" | "done";
	let copyState: CopyState = $state("idle");
	let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

	let handoffSecretReview = $state<{
		matches: SecretMatch[];
		resolve: (decision: SecretReviewDecision) => void;
	} | null>(null);

	function requestHandoffSecretReview(
		matches: SecretMatch[],
	): Promise<SecretReviewDecision> {
		if (handoffSecretReview) {
			handoffSecretReview.resolve("cancel");
			handoffSecretReview = null;
		}
		return new Promise((resolve) => {
			handoffSecretReview = { matches, resolve };
		});
	}

	function resolveHandoffSecretReview(decision: SecretReviewDecision): void {
		if (!handoffSecretReview) return;
		const current = handoffSecretReview;
		handoffSecretReview = null;
		current.resolve(decision);
	}

	// ─── Model label ───────────────────────────────────────────────────────────
	function cleanModelLabel(raw: string): string {
		return raw.trim().replace(/-\d{8}$/, "");
	}

	const modelLabel = $derived.by(() => {
		const msgModel = (message as { model?: string }).model;
		if (msgModel?.trim()) return cleanModelLabel(msgModel);
		const activeModel = getActiveModel();
		if (activeModel) {
			const formatted = formatModelName(activeModel);
			if (formatted.trim()) return cleanModelLabel(formatted);
		}
		if (discoveryState.currentModelId.trim()) {
			return cleanModelLabel(discoveryState.currentModelId);
		}
		return "";
	});

	// ─── Mermaid init (once globally) ──────────────────────────────────────────

	function initializeMermaid(mermaid: (typeof import("mermaid"))["default"]): void {
		const theme = getCurrentTheme();
		let vars: ReturnType<typeof computeMermaidVars>;
		if (theme) {
			vars = computeMermaidVars(theme);
		} else {
			// Read fallback values from the active CSS custom properties
			const s = getComputedStyle(document.documentElement);
			const get = (name: string, fallback: string) => s.getPropertyValue(name).trim() || fallback;
			vars = {
				darkMode: false,
				background: get("--color-code-bg", "#f5f4f3"),
				primaryColor: get("--color-accent", "#1d1b1b"),
				primaryTextColor: get("--color-text", "#1d1b1b"),
				primaryBorderColor: get("--color-border", "#e0dfde"),
				lineColor: get("--color-text-muted", "#999999"),
				secondaryColor: get("--color-bg-alt", "#f7f6f5"),
				tertiaryColor: get("--color-bg", "#fdfdfc"),
				fontFamily:
					"'Berkeley Mono', 'IBM Plex Mono', ui-monospace, monospace",
			};
		}

		mermaid.initialize({
			startOnLoad: false,
			theme: vars.darkMode ? "dark" : "default",
			themeVariables: vars,
		});
	}

	async function ensureMermaidInit() {
		mermaidModule ??= import("mermaid").catch((error: unknown) => {
			mermaidModule = undefined;
			throw error;
		});
		const { default: mermaid } = await mermaidModule;
		if (mermaidTheme !== themeState.currentThemeId) {
			initializeMermaid(mermaid);
			mermaidTheme = themeState.currentThemeId;
		}
		return mermaid;
	}

	// Re-initialize mermaid when theme changes and re-render existing diagrams
	$effect(() => {
		const _themeId = themeState.currentThemeId;
		let cancelled = false;
		// Re-render already-rendered mermaid diagrams with the new theme
		if (containerEl) {
			const diagrams = containerEl.querySelectorAll(".mermaid-diagram");
			for (const wrapper of diagrams) {
				const svgEl = wrapper.querySelector("svg");
				if (!svgEl) continue;
				// Mermaid stores the original source in a data attribute
				const source =
					svgEl.getAttribute("data-mermaid-source") ??
					wrapper.getAttribute("data-mermaid-source");
				if (!source) continue;
				const id = `mermaid-${Math.random().toString(36).slice(2, 8)}`;
				ensureMermaidInit()
					.then((mermaid) => mermaid.render(id, source))
					.then(({ svg }) => {
						if (cancelled || !wrapper.isConnected) return;
						wrapper.innerHTML = svg;
						// Preserve source for future re-renders
						const newSvg = wrapper.querySelector("svg");
						if (newSvg)
							newSvg.setAttribute("data-mermaid-source", source);
					})
					.catch(() => {
						// Diagram failed to re-render with new theme — keep old SVG
					});
			}
		}
		return () => { cancelled = true; };
	});

	// ─── Post-render: code block headers + syntax highlighting ─────────────────

	// Track table scroll shadow cleanup so we can tear down listeners/observers
	// before re-attaching on the next render, and on component destroy.
	let tableScrollCleanup: (() => void) | null = null;

	async function postRender() {
		if (!containerEl) return;
		await tick();
		// Re-check after async yield — component may have unmounted during tick
		if (!containerEl) return;

		const contentEl = containerEl.querySelector(".md-content");
		if (!contentEl) return;

		// Tear down previous scroll shadow listeners before re-attaching
		tableScrollCleanup?.();
		tableScrollCleanup = initTableScrollShadows(contentEl as HTMLElement).destroy;

		// Add code block headers
		addCodeBlockHeaders(contentEl as HTMLElement);

		// Defer syntax highlighting & mermaid until finalized so streaming ticks
		// never block the main thread with repeated highlighting passes (H21).
		if (message.finalized) {
			void highlightCodeBlocks(contentEl as HTMLElement).catch(() => {
				// Plain code remains readable if the optional renderer cannot load.
			});

			void renderMermaidBlocks(contentEl as HTMLElement).catch(() => {
				// Keep the source block when diagram assets are unavailable.
			});
		}
	}

	// Re-render when HTML changes
	$effect(() => {
		// Track both html content and replaying flag.
		// During replay: skip all post-render work (hljs, code headers, mermaid)
		//   — these are wasted CPU for off-screen blocks rendered during event replay.
		// When replay ends: replaying becomes false, effect re-fires, postRender runs.
		// All mounted AssistantMessage instances will run postRender when replay ends.
		// requestIdleCallback spreads the work across idle frames to avoid a single jank spike.
		const _html = message.html;
		const _finalized = message.finalized;
		const replaying = isLoading();
		// @perf-guard C1 — removing this guard causes 50-300ms of wasted hljs/mermaid CPU during session switch replay
		if (!_html || replaying) return;

		// Use requestIdleCallback to avoid a jank spike when replay ends
		// and all AssistantMessage effects re-fire on the same frame.
		// During normal streaming (not post-replay), requestIdleCallback
		// fires almost immediately since the main thread is idle between
		// each streamed message.
		if (typeof requestIdleCallback === "function") {
			const handle = requestIdleCallback(() => postRender());
			return () => cancelIdleCallback(handle);
		}
		// Fallback for environments without requestIdleCallback (SSR, old browsers)
		postRender();
	});

	// ─── Code block headers ────────────────────────────────────────────────────

	function addCodeBlockHeaders(container: HTMLElement): void {
		const pres = container.querySelectorAll("pre");
		for (const pre of pres) {
			if (pre.querySelector(".code-header")) continue;

			const code = pre.querySelector("code");
			let lang = "";
			if (code) {
				const cls = Array.from(code.classList).find((c) =>
					c.startsWith("language-"),
				);
				if (cls) lang = cls.replace("language-", "");
			}
			if (lang === "mermaid") continue;

			const header = document.createElement("div");
			header.className =
				"code-header flex justify-between items-center text-sm py-1 px-3 border-b border-border-subtle text-text-dimmer";

			const langSpan = document.createElement("span");
			langSpan.textContent = lang || "code";

			const copyBtn = document.createElement("button");
			copyBtn.className =
				"code-copy-btn text-sm cursor-pointer bg-transparent border border-border rounded px-2 py-0.5 text-text-muted hover:text-text hover:bg-bg-alt transition-colors duration-150";
			copyBtn.textContent = "Copy";
			copyBtn.addEventListener("click", (e) => {
				e.stopPropagation();
				const codeEl = pre.querySelector("code");
				if (codeEl) {
					copyToClipboard(codeEl.textContent ?? "");
					copyBtn.textContent = "Copied!";
					copyBtn.classList.add("text-success", "border-success");
					setTimeout(() => {
						if (!copyBtn.isConnected) return;
						copyBtn.textContent = "Copy";
						copyBtn.classList.remove("text-success", "border-success");
					}, 1500);
				}
			});

			header.appendChild(langSpan);
			header.appendChild(copyBtn);
			pre.insertBefore(header, pre.firstChild);
		}
	}

	// ─── Syntax highlighting ───────────────────────────────────────────────────

	async function highlightCodeBlocks(container: HTMLElement): Promise<void> {
		const blocks = container.querySelectorAll(
			"pre code:not(.hljs):not(.language-mermaid)",
		);
		if (blocks.length === 0) return;

		// Only highlight blocks with an explicit language-* class so we NEVER run
		// expensive 192-language hljs.highlightAuto() detection on untagged blocks.
		const tagged: Array<{ block: HTMLElement; lang: string }> = [];
		for (const block of blocks) {
			if (!container.isConnected || !block.isConnected) continue;
			if (block.closest(".tool-result")) continue;
			const cls = Array.from(block.classList).find((c) =>
				c.startsWith("language-"),
			);
			const lang = cls ? cls.slice("language-".length).trim().toLowerCase() : "";
			if (!lang || lang === "text" || lang === "plain" || lang === "plaintext") {
				block.classList.add("hljs");
				continue;
			}
			tagged.push({ block: block as HTMLElement, lang });
		}
		if (tagged.length === 0) return;

		let hljs = await loadHighlighter();
		for (const { block, lang } of tagged) {
			if (!container.isConnected || !block.isConnected) continue;
			if (!hljs.getLanguage(lang)) {
				hljs = await loadHighlighterForLanguage(lang);
			}
			if (!hljs.getLanguage(lang)) {
				block.classList.add("hljs");
				continue;
			}
			if (!container.isConnected || !block.isConnected) continue;
			const result = hljs.highlight(block.textContent ?? "", {
				language: lang,
				ignoreIllegals: true,
			});
			block.innerHTML = result.value;
			block.classList.add("hljs");
		}
	}

	// ─── Mermaid diagrams ──────────────────────────────────────────────────────

	async function renderMermaidBlocks(container: HTMLElement): Promise<void> {
		const blocks = container.querySelectorAll("code.language-mermaid");
		if (blocks.length === 0) return;
		const mermaid = await ensureMermaidInit();
		for (const code of blocks) {
			if (!container.isConnected || !code.isConnected) continue;
			const pre = code.parentElement;
			if (!pre || pre.tagName !== "PRE") continue;
			if (pre.classList.contains("mermaid-rendered")) continue;

			const text = code.textContent ?? "";
			const id = `mermaid-${Math.random().toString(36).slice(2, 8)}`;

			try {
				const { svg } = await mermaid.render(id, text);
				if (!pre.isConnected) continue;
				const wrapper = document.createElement("div");
				wrapper.className =
					"mermaid-diagram my-2 p-4 bg-code-bg border border-border-subtle rounded-lg overflow-x-auto cursor-pointer text-center hover:border-border [&_svg]:max-w-full [&_svg]:h-auto";
				wrapper.setAttribute("data-mermaid-source", text);
				wrapper.innerHTML = svg;
				// Also store source on the SVG for theme re-renders
				const svgEl = wrapper.querySelector("svg");
				if (svgEl) svgEl.setAttribute("data-mermaid-source", text);
				pre.replaceWith(wrapper);
			} catch {
				pre.classList.add("mermaid-rendered", "border-error/30");
				const hint = document.createElement("div");
				hint.className = "text-xs text-error py-1 px-3 italic";
				hint.textContent = "Diagram syntax error";
				pre.appendChild(hint);
			}
		}
	}

	// ─── Action handlers ───────────────────────────────────────────────────────

	function handleCopy(e: MouseEvent) {
		e.stopPropagation();
		copyToClipboard(message.rawText);
		copyState = "done";
		if (copyResetTimer) clearTimeout(copyResetTimer);
		copyResetTimer = setTimeout(() => {
			copyState = "idle";
		}, 1500);
	}

	function getSelectedExcerptWithinCard(): string {
		if (typeof window === "undefined" || !containerEl) return "";
		const selection = window.getSelection();
		if (!selection || selection.isCollapsed) return "";
		const selectedText = selection.toString().trim();
		if (!selectedText) return "";
		const anchorInCard =
			selection.anchorNode != null && containerEl.contains(selection.anchorNode);
		const focusInCard =
			selection.focusNode != null && containerEl.contains(selection.focusNode);
		return anchorInCard || focusInCard ? selectedText : "";
	}

	async function handleHandoffToChat(e: MouseEvent) {
		e.stopPropagation();
		const excerpt = getSelectedExcerptWithinCard() || message.rawText.trim();
		if (!excerpt) return;
		const slug = getCurrentSlug();
		const sessionId = getCurrentSessionId();
		let payload = slug ? `From Code (${slug}):\n\n${excerpt}` : excerpt;

		// Scan Code → Chat handoffs BEFORE staging or navigating to Chat (C4)
		const scan = scanOutboundPayload({ promptText: payload });
		if (scan.hasSecrets) {
			const decision = await requestHandoffSecretReview(scan.matches);
			if (decision === "cancel") return;
			if (decision === "redact") {
				payload = scan.redactAll().promptText;
			}
		}

		stageCodeToChatHandoff(payload, {
			sourceProject: slug,
			...(sessionId ? { sourceSessionId: sessionId } : {}),
		});
		navigate("/chat");
	}

	function handleFork(e: MouseEvent) {
		e.stopPropagation();
		if (message.messageId) {
			wsSend({
				type: "fork_session",
				messageId: message.messageId,
			});
		}
	}

	const containerCopyClass = $derived(
		copyState === "done" ? "bg-success/[0.06]" : "",
	);

	// ─── Cleanup ───────────────────────────────────────────────────────────────

	onDestroy(() => {
		if (copyResetTimer) clearTimeout(copyResetTimer);
		if (handoffSecretReview) {
			handoffSecretReview.resolve("cancel");
			handoffSecretReview = null;
		}
		tableScrollCleanup?.();
	});
</script>

<div
	bind:this={containerEl}
	class="msg-assistant group max-w-[760px] mx-auto mb-3 px-5"
	data-uuid={message.uuid}
	role="article"
>
	<div class="bg-bg-surface border border-border-subtle border-l-2 border-l-brand-b/60 rounded-xl py-4 px-5 relative transition-colors duration-150 {containerCopyClass}">
		<!-- Action buttons — always visible on touch/mobile, hover-revealed on desktop -->
		{#if message.finalized}
			<div
				class="msg-actions absolute top-2 right-2 flex gap-1 opacity-100 md:opacity-0 md:group-hover:opacity-100 [@media(pointer:coarse)]:opacity-100 transition-opacity duration-150 z-10"
				class:md:opacity-100={copyState === "done"}
			>
				<button
					type="button"
					class="flex items-center justify-center w-7 h-7 max-md:w-9 max-md:h-9 rounded-md border cursor-pointer transition-colors duration-150 {copyState === 'done' ? 'border-success/35 bg-success/10 text-success' : 'border-border-subtle bg-bg-surface text-text-muted hover:text-text hover:border-border'}"
					title={copyState === "done" ? "Copied!" : "Copy message"}
					aria-label="Copy message"
					data-testid="assistant-copy-btn"
					onclick={handleCopy}
				>
					{#if copyState === "done"}
						<Icon name="check" size={14} />
					{:else}
						<Icon name="copy" size={14} />
					{/if}
				</button>
				<button
					type="button"
					class="flex items-center justify-center w-7 h-7 max-md:w-9 max-md:h-9 rounded-md border border-border-subtle bg-bg-surface text-text-muted hover:text-text hover:border-border cursor-pointer transition-colors duration-150"
					title="Continue in Chat"
					aria-label="Continue in Chat"
					data-testid="assistant-handoff-chat-btn"
					onclick={handleHandoffToChat}
				>
					<Icon name="message-square" size={14} />
				</button>
				{#if message.messageId}
					<button
						type="button"
						class="flex items-center justify-center w-7 h-7 max-md:w-9 max-md:h-9 rounded-md border border-border-subtle bg-bg-surface text-text-muted hover:text-text hover:border-border cursor-pointer transition-colors duration-150"
						title="Fork from here"
						aria-label="Fork from here"
						onclick={handleFork}
					>
						<Icon name="git-fork" size={14} />
					</button>
				{/if}
			</div>
		{/if}

		<div class="flex items-center gap-1.5 mb-2 pr-28 md:pr-24 min-w-0">
			<span class="text-sm font-mono font-semibold uppercase tracking-[1.5px] text-brand-b shrink-0">Assistant</span>
			{#if modelLabel}
				<span
					class="text-xs font-mono text-text-muted truncate"
					data-testid="assistant-model-label"
				>
					· {modelLabel}
				</span>
			{/if}
		</div>
		<div class="md-content text-base leading-[1.7]">
			{#if message.needsRender}
				<p class="whitespace-pre-wrap">{message.rawText}</p>
			{:else}
				{@html message.html}
			{/if}
		</div>
	</div>
</div>

<SecretReviewModal
	open={handoffSecretReview !== null}
	providerLabel="Private Conduit · Chat"
	localityLabel="Code → Chat Handoff"
	matches={handoffSecretReview?.matches ?? []}
	onRedactAndSend={() => resolveHandoffSecretReview("redact")}
	onSendAnyway={() => resolveHandoffSecretReview("send_anyway")}
	onCancel={() => resolveHandoffSecretReview("cancel")}
/>
