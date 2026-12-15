<!--
  TerminalPanel — Collapsible bottom panel with tabbed terminal interface.
  Contains a tab bar (with new/close buttons) and a body area where
  TerminalTab instances render XTerm.js terminals.
  Each TerminalTab handles its own resize via ResizeObserver.
-->
<script lang="ts">
	import { tick } from "svelte";
	import {
		terminalState,
		getTabList,
		getCanCreateTab,
		requestCreateTab,
		requestCloseTab,
		switchTab,
		renameTab,
		closePanel,
		pasteToTerminal,
		toggleStickyCtrl,
		consumeStickyCtrl,
		clearActiveTerminal,
		focusTerminal,
		hasTerminalSelection,
		getTerminalSelectionText,
		getTerminalBufferText,
		getTerminalLastCommandOutput,
		setTerminalStatusMessage,
		formatTerminalTabTitle,
		extractTerminalOutput,
		searchTerminalBuffer,
	} from "../../stores/terminal.svelte.js";
	import { getIsConnected, wsSend } from "../../stores/ws.svelte.js";
	import { copyToClipboard } from "../../utils/clipboard.js";
	import { applyStickyCtrl } from "../../utils/xterm-adapter.js";
	import Icon from "../shared/Icon.svelte";
	import TerminalSelectModal from "./TerminalSelectModal.svelte";
	import TerminalTab from "./TerminalTab.svelte";

	// ─── Props ────────────────────────────────────────────────────────────────

	let {
		onTabBarTouchStart,
		maximized: maximizedProp,
	}: {
		onTabBarTouchStart?: (e: TouchEvent) => void;
		maximized?: boolean;
	} = $props();

	// ─── Reactive derived state ────────────────────────────────────────────────

	const tabs = $derived(getTabList());
	const canCreate = $derived(getCanCreateTab());
	const activeTabId = $derived(terminalState.activeTabId);
	const statusMessage = $derived(terminalState.statusMessage);
	const panelOpen = $derived(terminalState.panelOpen);
	const ctrlArmed = $derived(terminalState.ctrlArmed);
	const isMaximized = $derived(maximizedProp ?? terminalState.maximized);

	// ─── Rename state ──────────────────────────────────────────────────────────

	let renamingPtyId: string | null = $state(null);
	let renameValue: string = $state("");
	let renameInputEl: HTMLInputElement | null = $state(null);

	// ─── Search state ──────────────────────────────────────────────────────────

	let searchOpen: boolean = $state(false);
	let searchQuery: string = $state("");
	let searchInputEl: HTMLInputElement | null = $state(null);
	let searchMatchStatus: string = $state("");

	// ─── Send-to-agent state ───────────────────────────────────────────────────

	type SendScope = "selection" | 25 | 50 | 100;
	let sendMenuOpen: boolean = $state(false);
	let sendScope: SendScope = $state(50);
	let selectionAvailable: boolean = $state(false);

	// ─── Copy / Select Text state ──────────────────────────────────────────────

	let copyMenuOpen: boolean = $state(false);
	let selectModalOpen: boolean = $state(false);
	const activeTabTitle = $derived(
		tabs.find((t) => t.ptyId === activeTabId)?.title ?? "Terminal",
	);

	// ─── Font size state ──────────────────────────────────────────────────────

	const FONT_SIZE_MIN = 6;
	const FONT_SIZE_MAX = 24;
	const FONT_SIZE_DEFAULT = 13;
	const FONT_SIZE_STEP = 1;
	const FONT_SIZE_STORAGE_KEY = "terminal-font-size";

	let termFontSize = $state(
		Number(
			typeof localStorage !== "undefined" &&
				localStorage.getItem(FONT_SIZE_STORAGE_KEY),
		) || FONT_SIZE_DEFAULT,
	);

	function decreaseFontSize() {
		const next = Math.max(FONT_SIZE_MIN, termFontSize - FONT_SIZE_STEP);
		if (next !== termFontSize) {
			termFontSize = next;
			persistFontSize();
		}
	}

	function increaseFontSize() {
		const next = Math.min(FONT_SIZE_MAX, termFontSize + FONT_SIZE_STEP);
		if (next !== termFontSize) {
			termFontSize = next;
			persistFontSize();
		}
	}

	function persistFontSize() {
		try {
			localStorage.setItem(FONT_SIZE_STORAGE_KEY, String(termFontSize));
		} catch {
			/* ignore */
		}
	}

	// ─── Actions ───────────────────────────────────────────────────────────────

	function preventFocusSteal(e: MouseEvent | PointerEvent) {
		e.preventDefault();
	}

	function handleNewTab() {
		requestCreateTab(wsSend);
	}

	function handleCloseTab(e: MouseEvent, ptyId: string) {
		e.stopPropagation();
		requestCloseTab(ptyId, wsSend);
	}

	function handleSwitchTab(ptyId: string) {
		switchTab(ptyId);
		searchMatchStatus = "";
		copyMenuOpen = false;
	}

	function handleClosePanel() {
		searchOpen = false;
		sendMenuOpen = false;
		copyMenuOpen = false;
		selectModalOpen = false;
		closePanel();
	}

	function handleToggleMaximize() {
		const next = !isMaximized;
		terminalState.maximized = next;
		if (typeof window !== "undefined") {
			window.dispatchEvent(
				new CustomEvent("terminal:set-maximized", {
					detail: { maximized: next },
				}),
			);
		}
	}

	function handleClearTerminal() {
		if (!activeTabId) return;
		if (clearActiveTerminal(activeTabId)) {
			searchMatchStatus = "";
			terminalState.statusMessage = "Terminal cleared";
		}
		focusTerminal(activeTabId);
	}

	function handleToggleSearch() {
		searchOpen = !searchOpen;
		if (searchOpen) {
			sendMenuOpen = false;
			copyMenuOpen = false;
			tick().then(() => {
				searchInputEl?.focus();
				searchInputEl?.select();
			});
		} else {
			searchMatchStatus = "";
			focusTerminal(activeTabId);
		}
	}

	function closeSearch() {
		searchOpen = false;
		searchMatchStatus = "";
		focusTerminal(activeTabId);
	}

	function runSearch(direction: "next" | "prev" = "next") {
		if (!searchQuery) {
			searchMatchStatus = "";
			return;
		}
		const result = searchTerminalBuffer(activeTabId, searchQuery, direction);
		if (!result.found) {
			searchMatchStatus = "No matches";
		} else {
			searchMatchStatus = `${result.totalMatches} match${result.totalMatches === 1 ? "" : "es"}`;
		}
	}

	function handleSearchKeydown(e: KeyboardEvent) {
		if (e.key === "Escape") {
			e.preventDefault();
			closeSearch();
		} else if (e.key === "Enter") {
			e.preventDefault();
			runSearch(e.shiftKey ? "prev" : "next");
		}
	}

	function handleToggleSendMenu() {
		sendMenuOpen = !sendMenuOpen;
		if (sendMenuOpen) {
			searchOpen = false;
			copyMenuOpen = false;
			selectionAvailable = hasTerminalSelection(activeTabId);
			sendScope = selectionAvailable ? "selection" : 50;
		}
	}

	function handleCopyButtonClick() {
		if (!activeTabId) {
			setTerminalStatusMessage("No active terminal");
			return;
		}
		// Extract selection synchronously inside user-gesture onclick for iOS Safari.
		const selected = getTerminalSelectionText(activeTabId);
		if (selected.length > 0) {
			copyMenuOpen = false;
			void copyToClipboard(selected).then((ok) => {
				setTerminalStatusMessage(
					ok ? "Copied selection" : "Unable to copy to clipboard",
				);
			});
			return;
		}
		copyMenuOpen = !copyMenuOpen;
		if (copyMenuOpen) {
			sendMenuOpen = false;
			searchOpen = false;
		}
	}

	function copyTerminalScope(scope: "last-cmd" | 25 | 50 | 100) {
		if (!activeTabId) {
			setTerminalStatusMessage("No active terminal");
			return;
		}
		// Extract text synchronously inside user-gesture onclick before clipboard API call.
		const text =
			scope === "last-cmd"
				? getTerminalLastCommandOutput(activeTabId)
				: getTerminalBufferText(activeTabId, scope);
		if (!text.trim()) {
			setTerminalStatusMessage("No terminal output to copy");
			return;
		}
		copyMenuOpen = false;
		const label =
			scope === "last-cmd" ? "Copied last command" : `Copied last ${scope} lines`;
		void copyToClipboard(text).then((ok) => {
			setTerminalStatusMessage(ok ? label : "Unable to copy to clipboard");
		});
	}

	function openSelectModal() {
		if (!activeTabId) return;
		copyMenuOpen = false;
		sendMenuOpen = false;
		searchOpen = false;
		selectModalOpen = true;
	}

	function closeSelectModal() {
		selectModalOpen = false;
	}

	function dispatchToComposer(mode: "append" | "send") {
		if (!activeTabId) {
			terminalState.statusMessage = "No active terminal";
			return;
		}

		let result: ReturnType<typeof extractTerminalOutput>;
		if (sendScope === "selection") {
			if (!hasTerminalSelection(activeTabId)) {
				selectionAvailable = false;
				terminalState.statusMessage = "Select text in the terminal first";
				return;
			}
			result = extractTerminalOutput(activeTabId, { preferSelection: true });
		} else {
			result = extractTerminalOutput(activeTabId, {
				preferSelection: false,
				maxLines: sendScope,
			});
		}

		if (!result.text.trim()) {
			terminalState.statusMessage = "No terminal output to send";
			return;
		}

		const activeTab = tabs.find((t) => t.ptyId === activeTabId);
		const tabTitle = activeTab?.title ?? "Terminal";
		const scopeLabel =
			result.source === "selection"
				? "selection"
				: `last ${result.lineCount} lines`;
		const formatted = `Terminal output (${tabTitle}, ${scopeLabel}):\n\`\`\`console\n${result.text}\n\`\`\`\n`;

		if (typeof window !== "undefined") {
			window.dispatchEvent(
				new CustomEvent("conduit:composer-insert", {
					detail: {
						text: formatted,
						mode,
						source: "terminal",
						focus: true,
					},
				}),
			);
		}

		sendMenuOpen = false;
		const actionLabel =
			mode === "send"
				? "Sent terminal output to agent"
				: "Staged terminal output in composer";
		terminalState.statusMessage = result.truncated
			? `${actionLabel} (truncated to 16 KB)`
			: actionLabel;
	}

	/**
	 * Paste clipboard text into the active terminal.
	 * iOS Safari never shows its long-press paste callout on xterm's hidden
	 * textarea, so the toolbar exposes an explicit button that reads the
	 * clipboard on tap (a user gesture) and routes through xterm so bracketed
	 * paste mode and onData→pty_input behave exactly like typing.
	 */
	async function handlePaste() {
		const target = activeTabId;
		if (!target || !getIsConnected()) {
			terminalState.statusMessage = "Reconnect before pasting into the terminal.";
			return;
		}
		try {
			if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
				terminalState.statusMessage =
					"Clipboard paste is unavailable — type the command instead";
				return;
			}
			const text = await navigator.clipboard.readText();
			if (!text) {
				terminalState.statusMessage = "Clipboard is empty";
				return;
			}
			if (activeTabId !== target || !getIsConnected()) {
				terminalState.statusMessage = "Terminal changed while reading the clipboard. Paste again.";
				return;
			}
			if (!pasteToTerminal(target, text)) {
				terminalState.statusMessage = "Terminal is not ready yet";
				return;
			}
			terminalState.statusMessage = "Pasted from clipboard";
		} catch {
			terminalState.statusMessage =
				"Allow paste access for this site, then try again";
		}
	}

	type MobileKeyItem =
		| { kind: "key"; label: string; value: string; ariaLabel?: string }
		| { kind: "ctrl"; label: string };

	const mobileKeys: MobileKeyItem[] = [
		{ kind: "key", label: "Esc", value: "\x1b" },
		{ kind: "key", label: "Tab", value: "\t" },
		{ kind: "ctrl", label: "Ctrl" },
		{ kind: "key", label: "←", value: "\x1b[D", ariaLabel: "Left arrow" },
		{ kind: "key", label: "↑", value: "\x1b[A", ariaLabel: "Up arrow" },
		{ kind: "key", label: "↓", value: "\x1b[B", ariaLabel: "Down arrow" },
		{ kind: "key", label: "→", value: "\x1b[C", ariaLabel: "Right arrow" },
		{ kind: "key", label: "Ctrl+C", value: "\x03" },
		{ kind: "key", label: "Ctrl+D", value: "\x04" },
		{ kind: "key", label: "Ctrl+L", value: "\x0c" },
		{ kind: "key", label: "/", value: "/" },
		{ kind: "key", label: "|", value: "|" },
		{ kind: "key", label: "-", value: "-" },
	];

	function handleToggleStickyCtrl() {
		toggleStickyCtrl();
		focusTerminal(activeTabId);
	}

	function sendTerminalKey(data: string) {
		const payload = consumeStickyCtrl() ? applyStickyCtrl(data) : data;
		if (!activeTabId || !getIsConnected() || !wsSend({ type: "pty_input", ptyId: activeTabId, data: payload })) {
			terminalState.statusMessage = "Reconnect before sending terminal input.";
		}
		focusTerminal(activeTabId);
	}

	// ─── Double-click rename ───────────────────────────────────────────────────

	function startRename(e: MouseEvent, ptyId: string, currentTitle: string) {
		e.stopPropagation();
		renamingPtyId = ptyId;
		renameValue = currentTitle;
		// Focus the input after Svelte renders it
		tick().then(() => {
			renameInputEl?.focus();
			renameInputEl?.select();
		});
	}

	function commitRename() {
		if (renamingPtyId) {
			const newTitle = renameValue.trim() || "Terminal";
			renameTab(renamingPtyId, newTitle);
		}
		renamingPtyId = null;
		renameValue = "";
	}

	function cancelRename() {
		renamingPtyId = null;
		renameValue = "";
	}

	function handleRenameKeydown(e: KeyboardEvent) {
		if (e.key === "Enter") {
			e.preventDefault();
			commitRename();
		} else if (e.key === "Escape") {
			e.preventDefault();
			cancelRename();
		}
	}
</script>

{#if panelOpen}
	<div
		id="terminal-panel"
		class="term-panel flex flex-col h-full bg-bg-surface border border-border rounded-lg overflow-hidden"
		style="padding-bottom: calc(env(safe-area-inset-bottom, 0px) + 0.25rem);"
	>
		<!-- Tab bar -->
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div
			class="term-tab-bar flex max-sm:flex-wrap items-center gap-0 px-1 bg-bg border-b border-border shrink-0 min-h-9"
			style="padding-left: calc(env(safe-area-inset-left, 0px) + 0.25rem); padding-right: calc(env(safe-area-inset-right, 0px) + 0.25rem);"
			ontouchstart={onTabBarTouchStart}
		>
			<!-- Scrollable tab strip (gets full top row alongside Maximize/Close on mobile) -->
			<div class="order-1 flex items-center gap-0 flex-1 min-w-0 max-sm:basis-[calc(100%-92px)] overflow-x-auto">
			<!-- Tab buttons -->
			{#each tabs as tab (tab.ptyId)}
				<div
					class="term-tab group flex items-center gap-1 py-1.5 px-2.5 text-xs font-sans cursor-pointer whitespace-nowrap border-b-2 transition-[color,background,border-color] duration-100 shrink-0 max-[480px]:py-[5px] max-[480px]:px-2 max-[480px]:text-sm
						{tab.ptyId === activeTabId
						? 'term-tab-active text-text border-b-accent bg-bg-surface'
						: 'text-text-muted border-transparent hover:text-text-secondary hover:bg-bg-alt'}
						{tab.exited ? 'term-tab-exited opacity-55 italic' : ''}"
					data-pty-id={tab.ptyId}
					role="tab"
					tabindex="0"
					aria-selected={tab.ptyId === activeTabId}
					onclick={() => handleSwitchTab(tab.ptyId)}
					onkeydown={(e) => {
						if (e.key === "Enter" || e.key === " ") handleSwitchTab(tab.ptyId);
					}}
				>
					<!-- Label (editable on double-click) -->
					{#if renamingPtyId === tab.ptyId}
						<input
							bind:this={renameInputEl}
							bind:value={renameValue}
							class="term-rename-input bg-transparent border-none outline-none text-[16px] md:text-xs text-text font-sans w-[100px] p-0"
							type="text"
							onblur={commitRename}
							onkeydown={handleRenameKeydown}
							onclick={(e) => e.stopPropagation()}
						/>
					{:else}
						<span
							class="term-tab-label overflow-hidden text-ellipsis max-w-[120px] max-[480px]:max-w-[80px]"
							title={tab.title}
							role="button"
							tabindex="-1"
							ondblclick={(e) => startRename(e, tab.ptyId, tab.title)}
						>
							{tab.customTitle ? tab.title : formatTerminalTabTitle(tab.title)}
						</span>
						{#if tab.ptyId === activeTabId}
							<button
								type="button"
								class="term-tab-rename shrink-0 w-[18px] h-[18px] border-none rounded bg-transparent text-text-dimmer cursor-pointer flex items-center justify-center transition-[color] duration-100 hover:text-text hover:bg-bg-alt"
								title="Rename terminal"
								aria-label="Rename terminal"
								onclick={(e) => startRename(e, tab.ptyId, tab.title)}
							>
								<Icon name="pencil" size={11} />
							</button>
						{/if}
					{/if}

					<!-- Close button -->
					<button
						type="button"
						class="term-tab-close shrink-0 w-[18px] h-[18px] border-none rounded bg-transparent text-text-muted text-sm leading-none cursor-pointer flex items-center justify-center transition-[color] duration-100 hover:text-error hover:bg-error/[0.08]"
						title="Close terminal"
						onclick={(e) => handleCloseTab(e, tab.ptyId)}
					>
						&times;
					</button>
				</div>
			{/each}

			<!-- New Terminal button -->
			{#if canCreate}
				<button
					type="button"
					class="term-new-btn shrink-0 py-1 px-2.5 max-md:min-h-[44px] ml-0.5 border-none rounded bg-transparent text-accent font-sans text-xs font-medium cursor-pointer whitespace-nowrap transition-[background,color] duration-100 hover:bg-accent-bg hover:text-accent-hover max-[480px]:py-[3px] max-[480px]:px-2 max-[480px]:text-sm"
					title="New terminal"
					onclick={handleNewTab}
				>
					+ Terminal
				</button>
			{/if}
			</div>

			<!-- Agentic + terminal utility controls (second row on <640px mobile, inline right on desktop) -->
			<div class="order-3 sm:order-2 flex items-center gap-0 shrink-0 max-sm:w-full max-sm:justify-between max-sm:overflow-x-auto max-sm:border-t max-sm:border-border-subtle">
				{#if activeTabId}
					<button
						type="button"
						data-testid="term-send-to-agent-btn"
						class="term-toolbar-btn shrink-0 inline-flex items-center gap-1 py-0.5 px-1.5 max-md:min-h-[44px] max-md:min-w-[44px] max-md:justify-center border-none rounded font-sans text-xs font-medium cursor-pointer transition-[color,background] duration-100 {sendMenuOpen
							? 'bg-accent-bg text-accent'
							: 'bg-transparent text-text-dimmer hover:text-text hover:bg-bg-alt'}"
						title="Send terminal output to agent"
						aria-label="Send terminal output to agent"
						aria-expanded={sendMenuOpen}
						onmousedown={preventFocusSteal}
						onclick={handleToggleSendMenu}
					>
						<Icon name="send" size={14} />
						<span class="hidden sm:inline">Agent</span>
					</button>
					<button
						type="button"
						data-testid="term-search-btn"
						class="term-toolbar-btn shrink-0 inline-flex items-center justify-center py-0.5 px-1.5 max-md:min-h-[44px] max-md:min-w-[44px] border-none rounded cursor-pointer transition-[color,background] duration-100 {searchOpen
							? 'bg-accent-bg text-accent'
							: 'bg-transparent text-text-dimmer hover:text-text hover:bg-bg-alt'}"
						title="Search terminal output"
						aria-label="Search terminal output"
						aria-pressed={searchOpen}
						onclick={handleToggleSearch}
					>
						<Icon name="search" size={14} />
					</button>
					<button
						type="button"
						data-testid="term-clear-btn"
						class="term-toolbar-btn shrink-0 inline-flex items-center justify-center py-0.5 px-1.5 max-md:min-h-[44px] max-md:min-w-[44px] border-none rounded bg-transparent text-text-dimmer cursor-pointer transition-[color,background] duration-100 hover:text-text hover:bg-bg-alt"
						title="Clear terminal"
						aria-label="Clear terminal"
						onmousedown={preventFocusSteal}
						onclick={handleClearTerminal}
					>
						<Icon name="trash-2" size={14} />
					</button>
					<button
						type="button"
						data-testid="term-copy-btn"
						class="term-copy-btn term-toolbar-btn shrink-0 inline-flex items-center justify-center gap-1 py-0.5 px-1.5 max-md:min-h-[44px] max-md:min-w-[44px] border-none rounded font-sans text-xs font-medium cursor-pointer transition-[color,background] duration-100 {copyMenuOpen
							? 'bg-accent-bg text-accent'
							: 'bg-transparent text-text-dimmer hover:text-text hover:bg-bg-alt'}"
						title="Copy terminal output"
						aria-label="Copy terminal output"
						aria-expanded={copyMenuOpen}
						onmousedown={preventFocusSteal}
						onclick={handleCopyButtonClick}
					>
						<Icon name="copy" size={14} />
						<span class="hidden sm:inline">Copy</span>
					</button>
				{/if}
				<button
					type="button"
					class="term-paste-btn term-toolbar-btn shrink-0 py-0.5 px-1.5 max-md:min-h-[44px] max-md:min-w-[44px] border-none rounded bg-transparent text-text-dimmer font-sans text-xs font-medium cursor-pointer transition-[color,background] duration-100 hover:text-text hover:bg-bg-alt max-[480px]:px-2 max-[480px]:text-sm"
					title="Paste from clipboard into the terminal"
					onclick={handlePaste}
				>
					Paste
				</button>
				<div class="inline-flex items-center gap-0 shrink-0">
					<button
						type="button"
						class="term-font-btn inline-flex items-center justify-center shrink-0 py-0.5 px-1.5 max-md:min-h-[44px] max-md:min-w-[36px] border-none rounded bg-transparent text-text-dimmer font-mono text-sm cursor-pointer transition-[color,background] duration-100 hover:text-text hover:bg-bg-alt disabled:opacity-30 disabled:cursor-default"
						title="Decrease font size"
						disabled={termFontSize <= FONT_SIZE_MIN}
						onclick={decreaseFontSize}
					>
						&#8722;
					</button>
					<span class="text-xs text-text-dimmer font-mono tabular-nums min-w-[2ch] text-center select-none">{termFontSize}</span>
					<button
						type="button"
						class="term-font-btn inline-flex items-center justify-center shrink-0 py-0.5 px-1.5 max-md:min-h-[44px] max-md:min-w-[36px] border-none rounded bg-transparent text-text-dimmer font-mono text-sm cursor-pointer transition-[color,background] duration-100 hover:text-text hover:bg-bg-alt disabled:opacity-30 disabled:cursor-default"
						title="Increase font size"
						disabled={termFontSize >= FONT_SIZE_MAX}
						onclick={increaseFontSize}
					>
						+
					</button>
				</div>
			</div>

			<!-- Maximize/Restore + Close panel buttons (top-right on both mobile and desktop) -->
			<div class="order-2 sm:order-3 flex items-center gap-0 shrink-0">
				<button
					type="button"
					data-testid="term-maximize-btn"
					class="shrink-0 inline-flex items-center justify-center py-0.5 px-1.5 max-md:min-h-[44px] max-md:min-w-[44px] border-none rounded bg-transparent text-text-dimmer cursor-pointer transition-[color,background] duration-100 hover:text-text hover:bg-bg-alt"
					title={isMaximized ? "Restore terminal panel" : "Maximize terminal panel"}
					aria-label={isMaximized ? "Restore terminal panel" : "Maximize terminal panel"}
					aria-pressed={isMaximized}
					onclick={handleToggleMaximize}
				>
					<Icon name={isMaximized ? "minimize" : "maximize"} size={14} />
				</button>
				<button
					type="button"
					class="term-close-panel-btn shrink-0 py-1 px-2 max-md:min-h-[44px] max-md:min-w-[44px] flex items-center justify-center border-none rounded bg-transparent text-text-dimmer text-sm cursor-pointer transition-[color] duration-100 hover:text-text"
					title="Close terminal panel"
					onclick={handleClosePanel}
				>
					&#215;
				</button>
			</div>
		</div>

		<!-- Copy action strip (mutually exclusive with send-to-agent & search) -->
		{#if copyMenuOpen && activeTabId}
			<div
				data-testid="term-copy-popover"
				role="region"
				aria-label="Copy terminal output options"
				class="flex flex-wrap items-center justify-between gap-1.5 px-2 py-1.5 bg-bg-alt border-b border-border shrink-0 text-xs"
				style="padding-left: calc(env(safe-area-inset-left, 0px) + 0.5rem); padding-right: calc(env(safe-area-inset-right, 0px) + 0.5rem);"
			>
				<div class="flex items-center gap-1 flex-wrap">
					<button
						type="button"
						data-testid="term-copy-last-cmd"
						class="term-copy-pill px-2.5 py-1 rounded border border-border bg-bg text-text text-xs font-medium cursor-pointer transition-[color,background,border-color] duration-100 hover:border-accent hover:text-accent"
						onmousedown={preventFocusSteal}
						onclick={() => copyTerminalScope("last-cmd")}
					>
						Last command
					</button>
					{#each [25, 50, 100] as count (count)}
						<button
							type="button"
							data-testid={`term-copy-${count}`}
							class="term-copy-pill px-2.5 py-1 rounded border border-border bg-bg text-text-muted text-xs cursor-pointer transition-[color,background,border-color] duration-100 hover:text-text hover:border-accent"
							onmousedown={preventFocusSteal}
							onclick={() => copyTerminalScope(count as 25 | 50 | 100)}
						>
							Last {count}
						</button>
					{/each}
					<button
						type="button"
						data-testid="term-copy-select-btn"
						class="term-copy-pill px-2.5 py-1 rounded border border-accent bg-accent-bg text-accent font-medium text-xs cursor-pointer transition-[opacity] duration-100 hover:opacity-90"
						onmousedown={preventFocusSteal}
						onclick={openSelectModal}
					>
						Select text&hellip;
					</button>
				</div>
				<button
					type="button"
					class="term-copy-pill inline-flex items-center justify-center p-1 border-none rounded bg-transparent text-text-dimmer cursor-pointer hover:text-text"
					title="Close copy options"
					aria-label="Close copy options"
					onclick={() => {
						copyMenuOpen = false;
						focusTerminal(activeTabId);
					}}
				>
					<Icon name="x" size={14} />
				</button>
			</div>
		{/if}

		<!-- Send-to-agent popover strip -->
		{#if sendMenuOpen && activeTabId}
			<div
				data-testid="term-send-to-agent-popover"
				role="region"
				aria-label="Send terminal output to agent"
				class="flex flex-wrap items-center justify-between gap-2 px-2 py-1.5 bg-bg-alt border-b border-border shrink-0 text-xs"
				style="padding-left: calc(env(safe-area-inset-left, 0px) + 0.5rem); padding-right: calc(env(safe-area-inset-right, 0px) + 0.5rem);"
			>
				<div class="flex items-center gap-1 flex-wrap">
					<span class="text-text-dimmer font-medium mr-1">Capture:</span>
					<button
						type="button"
						data-testid="term-send-scope-selection"
						class="px-2 py-1 max-md:min-h-[44px] rounded border text-xs cursor-pointer transition-[color,background,border-color] duration-100 {sendScope === 'selection'
							? 'bg-accent-bg text-accent border-accent'
							: 'bg-bg text-text-muted border-border hover:text-text'} {!selectionAvailable ? 'opacity-60' : ''}"
						onmousedown={preventFocusSteal}
						onclick={() => {
							selectionAvailable = hasTerminalSelection(activeTabId);
							sendScope = "selection";
						}}
					>
						Selection
					</button>
					{#each [25, 50, 100] as count (count)}
						<button
							type="button"
							data-testid={`term-send-scope-${count}`}
							class="px-2 py-1 max-md:min-h-[44px] rounded border text-xs cursor-pointer transition-[color,background,border-color] duration-100 {sendScope === count
								? 'bg-accent-bg text-accent border-accent'
								: 'bg-bg text-text-muted border-border hover:text-text'}"
							onmousedown={preventFocusSteal}
							onclick={() => {
								sendScope = count as SendScope;
							}}
						>
							Last {count}
						</button>
					{/each}
				</div>
				<div class="flex items-center gap-1.5">
					<button
						type="button"
						data-testid="term-stage-composer-btn"
						class="px-2.5 py-1 max-md:min-h-[44px] rounded border border-border bg-bg text-text font-medium text-xs cursor-pointer transition-[color,background] duration-100 hover:bg-bg-surface"
						onmousedown={preventFocusSteal}
						onclick={() => dispatchToComposer("append")}
					>
						Stage in composer
					</button>
					<button
						type="button"
						data-testid="term-send-now-btn"
						class="inline-flex items-center gap-1 px-2.5 py-1 max-md:min-h-[44px] rounded border-none bg-accent text-bg font-medium text-xs cursor-pointer transition-[opacity] duration-100 hover:opacity-90"
						onmousedown={preventFocusSteal}
						onclick={() => dispatchToComposer("send")}
					>
						<Icon name="send" size={12} />
						Send now
					</button>
					<button
						type="button"
						class="inline-flex items-center justify-center p-1 max-md:min-h-[44px] max-md:min-w-[44px] border-none rounded bg-transparent text-text-dimmer cursor-pointer hover:text-text"
						title="Close send options"
						aria-label="Close send options"
						onclick={() => {
							sendMenuOpen = false;
							focusTerminal(activeTabId);
						}}
					>
						<Icon name="x" size={14} />
					</button>
				</div>
			</div>
		{/if}

		<!-- Inline search bar -->
		{#if searchOpen && activeTabId}
			<div
				data-testid="term-search-bar"
				class="flex items-center gap-1.5 px-2 py-1 bg-bg-alt border-b border-border shrink-0"
				style="padding-left: calc(env(safe-area-inset-left, 0px) + 0.5rem); padding-right: calc(env(safe-area-inset-right, 0px) + 0.5rem);"
			>
				<Icon name="search" size={14} class="text-text-dimmer shrink-0" />
				<input
					bind:this={searchInputEl}
					bind:value={searchQuery}
					data-testid="term-search-input"
					type="search"
					placeholder="Search terminal..."
					aria-label="Search terminal output"
					class="flex-1 min-w-0 bg-bg border border-border rounded px-2 py-1 text-[16px] md:text-xs text-text outline-none focus:border-accent"
					oninput={() => runSearch("next")}
					onkeydown={handleSearchKeydown}
				/>
				{#if searchMatchStatus}
					<span class="text-xs text-text-dimmer whitespace-nowrap select-none">{searchMatchStatus}</span>
				{/if}
				<button
					type="button"
					data-testid="term-search-prev-btn"
					class="inline-flex items-center justify-center p-1 max-md:min-h-[44px] max-md:min-w-[44px] border-none rounded bg-transparent text-text-muted cursor-pointer hover:text-text hover:bg-bg"
					title="Previous match"
					aria-label="Previous match"
					onclick={() => runSearch("prev")}
				>
					<Icon name="chevron-up" size={14} />
				</button>
				<button
					type="button"
					data-testid="term-search-next-btn"
					class="inline-flex items-center justify-center p-1 max-md:min-h-[44px] max-md:min-w-[44px] border-none rounded bg-transparent text-text-muted cursor-pointer hover:text-text hover:bg-bg"
					title="Next match"
					aria-label="Next match"
					onclick={() => runSearch("next")}
				>
					<Icon name="chevron-down" size={14} />
				</button>
				<button
					type="button"
					data-testid="term-search-close-btn"
					class="inline-flex items-center justify-center p-1 max-md:min-h-[44px] max-md:min-w-[44px] border-none rounded bg-transparent text-text-muted cursor-pointer hover:text-text hover:bg-bg"
					title="Close search"
					aria-label="Close search"
					onclick={closeSearch}
				>
					<Icon name="x" size={14} />
				</button>
			</div>
		{/if}

		<!-- Mobile / touch shortcut keybar (shown under max-width: 767px OR pointer: coarse, H18) -->
		{#if activeTabId}
			<div
				role="group"
				aria-label="Terminal shortcuts"
				class="term-shortcut-keybar shrink-0 gap-1 overflow-x-auto border-b border-border px-2 py-0.5"
				style="padding-left: calc(env(safe-area-inset-left, 0px) + 0.5rem); padding-right: calc(env(safe-area-inset-right, 0px) + 0.5rem);"
			>
				{#each mobileKeys as key (key.label)}
					{#if key.kind === "ctrl"}
						<button
							type="button"
							aria-pressed={ctrlArmed}
							class="min-h-[44px] min-w-[44px] shrink-0 rounded-md px-2 text-xs font-mono cursor-pointer transition-[color,background] duration-100 {ctrlArmed
								? 'bg-accent text-bg font-semibold'
								: 'bg-transparent text-text-muted hover:bg-bg-alt'}"
							onmousedown={preventFocusSteal}
							onclick={handleToggleStickyCtrl}
						>
							{key.label}
						</button>
					{:else}
						<button
							type="button"
							aria-label={key.ariaLabel ?? key.label}
							class="min-h-[44px] min-w-[44px] shrink-0 rounded-md px-2 text-xs font-mono bg-transparent text-text-muted cursor-pointer hover:bg-bg-alt"
							onmousedown={preventFocusSteal}
							onclick={() => sendTerminalKey(key.value)}
						>
							{key.label}
						</button>
					{/if}
				{/each}
			</div>
		{/if}

		<!-- Terminal body area -->
		<div class="term-body flex-1 relative overflow-hidden bg-code-bg">
			{#each tabs as tab (tab.ptyId)}
				<TerminalTab
					ptyId={tab.ptyId}
					active={tab.ptyId === activeTabId}
					fontSize={termFontSize}
				/>
			{/each}
		</div>

		<!-- Status message -->
		{#if statusMessage}
			<div
				class="term-status py-1.5 px-3 text-xs text-accent bg-accent-bg text-center shrink-0"
			>
				{statusMessage}
			</div>
		{/if}
	</div>

	{#if activeTabId}
		<TerminalSelectModal
			open={selectModalOpen}
			ptyId={activeTabId}
			tabTitle={activeTabTitle}
			onClose={closeSelectModal}
			onCopied={(msg) => setTerminalStatusMessage(msg)}
		/>
	{/if}
{/if}

<style>
	@media (max-width: 768px), (pointer: coarse) {
		.term-toolbar-btn,
		.term-copy-pill {
			min-height: 44px;
			min-width: 44px;
		}
	}
</style>
