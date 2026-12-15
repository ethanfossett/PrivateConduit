// ─── E2E: Terminal Panel ─────────────────────────────────────────────────────
// Tests the terminal panel UI with real xterm.js rendering.
// Uses the replay fixture — the mock's echo-mode PTY WebSocket echoes input
// back as output, so no PTY recording is needed.

import { expect, test } from "../helpers/replay-fixture.js";
import { AppPage } from "../page-objects/app.page.js";

test.use({ recording: "chat-simple" });

test.describe("Terminal Panel", () => {
	test("clicking terminal toggle opens the panel and creates a tab", async ({
		page,
		relayUrl,
	}) => {
		const app = new AppPage(page);
		await app.goto(relayUrl);

		// Terminal panel should not be visible initially
		await expect(page.locator("#terminal-panel")).toBeHidden();

		// Click the terminal toggle button
		await app.terminalToggleBtn.click();

		// Panel should appear
		await expect(page.locator("#terminal-panel")).toBeVisible();

		// A tab should be auto-created (togglePanel auto-creates when no tabs exist)
		const tab = page.locator(".term-tab").first();
		await expect(tab).toBeVisible({ timeout: 10_000 });
		await expect(tab).toContainText("Terminal 1");
	});

	test("terminal tab renders xterm and shows initial prompt", async ({
		page,
		relayUrl,
	}) => {
		const app = new AppPage(page);
		await app.goto(relayUrl);

		// Open terminal panel
		await app.terminalToggleBtn.click();
		await expect(page.locator("#terminal-panel")).toBeVisible();

		// Wait for tab creation
		await expect(page.locator(".term-tab").first()).toBeVisible({
			timeout: 10_000,
		});

		// xterm should render inside the terminal body
		// xterm.js creates a .xterm container with a .xterm-screen inside
		const xtermScreen = page.locator("#terminal-panel .xterm-screen");
		await expect(xtermScreen).toBeVisible({ timeout: 10_000 });

		// The mock sends "$ " as an initial prompt — wait for it to render
		// xterm renders text into rows; check the terminal has content
		const xtermRows = page.locator("#terminal-panel .xterm-rows");
		await expect(xtermRows).toBeVisible();
	});

	test("typing in terminal produces echoed output", async ({
		page,
		relayUrl,
	}) => {
		const app = new AppPage(page);
		await app.goto(relayUrl);

		// Open terminal
		await app.terminalToggleBtn.click();
		await expect(page.locator(".term-tab").first()).toBeVisible({
			timeout: 10_000,
		});

		// Wait for xterm to render
		const xtermScreen = page.locator("#terminal-panel .xterm-screen");
		await expect(xtermScreen).toBeVisible({ timeout: 10_000 });

		// Type into the terminal (xterm captures keyboard input when focused)
		await page.keyboard.type("hello", { delay: 50 });

		// The echo-mode mock sends input back as output
		await page.waitForFunction(
			() =>
				document
					.querySelector("#terminal-panel .xterm-rows")
					?.textContent?.includes("hello"),
			null,
			{ timeout: 5_000 },
		);

		// Confirm text is present
		const terminalText = await page
			.locator("#terminal-panel .xterm-rows")
			.textContent();
		expect(terminalText).toContain("hello");
	});

	test("rapid typing and Enter preserve every character in order", async ({
		page,
		relayUrl,
	}) => {
		const app = new AppPage(page);
		await app.goto(relayUrl);
		await app.terminalToggleBtn.click();
		await expect(
			page.locator(".term-tab-content:not(.hidden) .xterm-screen"),
		).toBeVisible();
		await page.keyboard.type("FAST_TYPING_0123456789", { delay: 0 });
		await page.keyboard.press("Enter");
		await expect(
			page.locator(".term-tab-content:not(.hidden) .xterm-rows"),
		).toContainText("FAST_TYPING_0123456789");
	});

	test("creating a second terminal tab works", async ({ page, relayUrl }) => {
		const app = new AppPage(page);
		await app.goto(relayUrl);

		// Open terminal (auto-creates first tab)
		await app.terminalToggleBtn.click();
		await expect(page.locator(".term-tab").first()).toBeVisible({
			timeout: 10_000,
		});

		// Click the "+ Terminal" button to create a second tab
		const newTabBtn = page.locator(".term-new-btn");
		await expect(newTabBtn).toBeVisible();
		await newTabBtn.click();

		// Should now have 2 tabs
		const tabs = page.locator(".term-tab");
		await expect(tabs).toHaveCount(2, { timeout: 10_000 });

		// Second tab should be "Terminal 2"
		await expect(tabs.nth(1)).toContainText("Terminal 2");

		// Second tab should be active (auto-switched)
		await expect(tabs.nth(1)).toHaveClass(/term-tab-active/);
	});

	test("font changes resize only the active PTY", async ({
		page,
		relayUrl,
	}) => {
		const resizes: { ptyId: string; cols: number; rows: number }[] = [];
		await page.routeWebSocket(/\/ws(?:\?|$)/, (route) => {
			const server = route.connectToServer();
			route.onMessage((raw) => {
				const msg = JSON.parse(String(raw));
				if (msg.type === "pty_resize") resizes.push(msg);
				server.send(raw);
			});
		});
		const app = new AppPage(page);
		await app.goto(relayUrl);
		await app.terminalToggleBtn.click();
		await expect(page.locator(".term-tab")).toHaveCount(1);
		await page.locator(".term-new-btn").click();
		await expect(page.locator(".term-tab")).toHaveCount(2);
		await expect(
			page.locator(".term-tab-content:not(.hidden) .xterm-screen"),
		).toBeVisible();
		const activeId = await page
			.locator(".term-tab-active")
			.getAttribute("data-pty-id");
		// Let initial fits settle before measuring this font change.
		await page.waitForTimeout(150);
		resizes.length = 0;
		await page.getByTitle("Increase font size", { exact: true }).click();
		await expect.poll(() => resizes.length).toBeGreaterThan(0);
		expect(
			resizes.every(
				(size) => size.ptyId === activeId && size.cols > 2 && size.rows > 1,
			),
		).toBe(true);
	});

	test("closing a terminal tab removes it", async ({ page, relayUrl }) => {
		const app = new AppPage(page);
		await app.goto(relayUrl);

		// Open terminal (auto-creates first tab)
		await app.terminalToggleBtn.click();
		const tab = page.locator(".term-tab").first();
		await expect(tab).toBeVisible({ timeout: 10_000 });

		// Close the tab
		const closeBtn = tab.locator(".term-tab-close");
		await closeBtn.click();

		// Tab should be gone, panel should close (no tabs left)
		await expect(page.locator(".term-tab")).toHaveCount(0);
		await expect(page.locator("#terminal-panel")).toBeHidden();
	});

	test("close panel button hides the panel", async ({ page, relayUrl }) => {
		const app = new AppPage(page);
		await app.goto(relayUrl);

		// Open terminal
		await app.terminalToggleBtn.click();
		await expect(page.locator("#terminal-panel")).toBeVisible();
		await expect(page.locator(".term-tab").first()).toBeVisible({
			timeout: 10_000,
		});

		// Click the close panel button
		const closePanelBtn = page.locator(".term-close-panel-btn");
		await closePanelBtn.click();

		// Panel should be hidden
		await expect(page.locator("#terminal-panel")).toBeHidden();

		// Re-open — tab should still exist (panel close doesn't destroy tabs)
		await app.terminalToggleBtn.click();
		await expect(page.locator("#terminal-panel")).toBeVisible();
		await expect(page.locator(".term-tab")).toHaveCount(1);
	});

	test("switching between tabs shows different terminal content", async ({
		page,
		relayUrl,
	}) => {
		const app = new AppPage(page);
		await app.goto(relayUrl);

		// Open terminal (creates tab 1)
		await app.terminalToggleBtn.click();
		const tabs = page.locator(".term-tab");
		await expect(tabs.first()).toBeVisible({ timeout: 10_000 });

		// Wait for xterm to render in tab 1
		await expect(page.locator("#terminal-panel .xterm-screen")).toBeVisible({
			timeout: 10_000,
		});

		// Type in tab 1
		await page.keyboard.type("tab1data", { delay: 30 });
		await page.waitForFunction(
			() =>
				document
					.querySelector("#terminal-panel .xterm-rows")
					?.textContent?.includes("tab1data"),
			null,
			{ timeout: 5_000 },
		);

		// Create tab 2
		await page.locator(".term-new-btn").click();
		await expect(tabs).toHaveCount(2, { timeout: 10_000 });

		// Tab 2 should be active and have its own xterm instance
		await expect(tabs.nth(1)).toHaveClass(/term-tab-active/);

		// Switch back to tab 1
		await tabs.first().click();
		await expect(tabs.first()).toHaveClass(/term-tab-active/);

		// Tab 1's content should still have our typed text.
		// Scope to the visible tab — inactive tabs use class:hidden but
		// remain in the DOM with their own .xterm-rows.
		const activeRows =
			"#terminal-panel .term-tab-content:not(.hidden) .xterm-rows";
		await page.waitForFunction(
			(selector) =>
				document.querySelector(selector)?.textContent?.includes("tab1data"),
			activeRows,
			{ timeout: 5_000 },
		);
		const terminalText = await page.locator(activeRows).textContent();
		expect(terminalText).toContain("tab1data");
	});

	test("title_changed control frames update tab title without leaking JSON while binary stdout JSON renders verbatim", async ({
		page,
		relayUrl,
		mockServer,
	}) => {
		const app = new AppPage(page);
		await app.goto(relayUrl);

		await app.terminalToggleBtn.click();
		const tab = page.locator(".term-tab").first();
		await expect(tab).toBeVisible({ timeout: 10_000 });
		await expect(
			page.locator(".term-tab-content:not(.hidden) .xterm-screen"),
		).toBeVisible({ timeout: 10_000 });

		const ptyId = await tab.getAttribute("data-pty-id");
		if (!ptyId) throw new Error("Missing data-pty-id on terminal tab");

		// Send real upstream TEXT control frames (title_changed + foreground_process_changed + unknown)
		const fullTitle =
			"ethan@devbox: /home/ethan/Projects/PrivateConduit-Testing";
		expect(
			mockServer.sendPtyFrame(
				ptyId,
				JSON.stringify({ type: "title_changed", title: fullTitle }),
				{ binary: false },
			),
		).toBe(true);
		expect(
			mockServer.sendPtyFrame(
				ptyId,
				JSON.stringify({ type: "foreground_process_changed", process: "bash" }),
				{ binary: false },
			),
		).toBe(true);
		expect(
			mockServer.sendPtyFrame(
				ptyId,
				JSON.stringify({ type: "future_unknown_control", seq: 42 }),
				{ binary: false },
			),
		).toBe(true);

		// Tab label compacts verbose user@host:/path while exposing full title in tooltip
		const label = tab.locator(".term-tab-label");
		await expect(label).toHaveText("PrivateConduit-Testing");
		await expect(label).toHaveAttribute("title", fullTitle);

		// Send real upstream BINARY stdout frames containing JSON control-like payloads
		const stdoutTitleJson = '{"type":"title_changed","title":"spoofed-stdout"}';
		const stdoutExitJson = '{"type":"exited","exitCode":99}';
		expect(
			mockServer.sendPtyFrame(
				ptyId,
				`${stdoutTitleJson}\r\n${stdoutExitJson}\r\n`,
				{ binary: true },
			),
		).toBe(true);

		// Binary stdout JSON MUST render verbatim inside xterm
		const rows = page.locator(".term-tab-content:not(.hidden) .xterm-rows");
		await expect(rows).toContainText("spoofed-stdout");
		await expect(rows).toContainText('"exitCode":99');

		// Control frames from TEXT channel MUST NEVER leak into xterm
		const rendered = (await rows.textContent()) ?? "";
		expect(rendered).not.toContain("foreground_process_changed");
		expect(rendered).not.toContain("future_unknown_control");
		expect(rendered).not.toContain("PrivateConduit-Testing");

		// Binary stdout MUST NOT hijack tab title or mark tab as exited
		await expect(label).toHaveText("PrivateConduit-Testing");
		await expect(tab).not.toHaveClass(/term-tab-exited/);

		// Manual rename locks customTitle so future title_changed frames do not overwrite it
		await tab.locator(".term-tab-rename").click();
		const renameInput = tab.locator(".term-rename-input");
		await expect(renameInput).toBeVisible();
		await renameInput.fill("Pinned Shell");
		await renameInput.press("Enter");
		await expect(label).toHaveText("Pinned Shell");

		mockServer.sendPtyFrame(
			ptyId,
			JSON.stringify({ type: "title_changed", title: "ethan@devbox: /tmp" }),
			{ binary: false },
		);
		await page.waitForTimeout(150);
		await expect(label).toHaveText("Pinned Shell");
	});

	test("touch-native Copy popover and TerminalSelectModal work cleanly on iPhone portrait (390x844) and landscape (844x390)", async ({
		page,
		relayUrl,
		mockServer,
	}) => {
		// Capture clipboard writes deterministically in headless Chromium
		await page.addInitScript(() => {
			const copied: string[] = [];
			(window as unknown as { __copiedTexts: string[] }).__copiedTexts = copied;
			Object.defineProperty(navigator, "clipboard", {
				value: {
					writeText: async (text: string) => {
						copied.push(text);
					},
					readText: async () => copied.at(-1) ?? "",
				},
				configurable: true,
			});
		});

		// Test iPhone Portrait 390x844 first
		await page.setViewportSize({ width: 390, height: 844 });

		const app = new AppPage(page);
		await app.goto(relayUrl);

		await app.terminalToggleBtn.click();
		const tab = page.locator(".term-tab").first();
		await expect(tab).toBeVisible({ timeout: 10_000 });
		await expect(
			page.locator(".term-tab-content:not(.hidden) .xterm-screen"),
		).toBeVisible({ timeout: 10_000 });

		const ptyId = await tab.getAttribute("data-pty-id");
		if (!ptyId) throw new Error("Missing data-pty-id on terminal tab");

		// Stream ANSI-colored multi-command output via binary WS frame
		mockServer.sendPtyFrame(
			ptyId,
			"echo old-cmd\r\nold-output\r\n$ \x1b[32mecho target-cmd\x1b[0m\r\nSELECT_ME_ALPHA\r\nSELECT_ME_BETA\r\n$ ",
			{ binary: true },
		);
		await expect(
			page.locator(".term-tab-content:not(.hidden) .xterm-rows"),
		).toContainText("SELECT_ME_BETA");

		// Copy button meets >= 44x44 touch target on 390x844 portrait
		const copyBtn = page.getByTestId("term-copy-btn");
		await expect(copyBtn).toBeVisible();
		const copyBox = await copyBtn.boundingBox();
		expect(copyBox?.width ?? 0).toBeGreaterThanOrEqual(44);
		expect(copyBox?.height ?? 0).toBeGreaterThanOrEqual(44);

		// Clicking Copy with no xterm selection opens inline Copy Action Strip
		await copyBtn.click();
		const popover = page.getByTestId("term-copy-popover");
		await expect(popover).toBeVisible();

		// Verify all popover pills meet >= 44px touch height on 390x844
		for (const testId of [
			"term-copy-last-cmd",
			"term-copy-25",
			"term-copy-50",
			"term-copy-100",
			"term-copy-select-btn",
		]) {
			const box = await page.getByTestId(testId).boundingBox();
			expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
		}

		// Copy Last Command extracts ANSI-stripped last command + output
		await page.getByTestId("term-copy-last-cmd").click();
		await expect(popover).toBeHidden();
		await expect(page.locator(".term-status")).toContainText(
			"Copied last command",
		);
		const lastCopied = await page.evaluate(
			() =>
				(window as unknown as { __copiedTexts: string[] }).__copiedTexts.at(
					-1,
				) ?? "",
		);
		expect(lastCopied).toContain("echo target-cmd");
		expect(lastCopied).toContain("SELECT_ME_ALPHA");
		expect(lastCopied).toContain("SELECT_ME_BETA");
		expect(lastCopied).not.toContain("\x1b[");

		// Open TerminalSelectModal via Copy -> Select text…
		await copyBtn.click();
		await page.getByTestId("term-copy-select-btn").click();
		const modal = page.getByTestId("term-select-modal");
		await expect(modal).toBeVisible();

		// Confirm native <dialog>.showModal() top-layer state, user-select: text, and zero backdrop-filter on <pre>
		const preStyles = await page
			.getByTestId("term-select-pre")
			.evaluate((el) => {
				const cs = window.getComputedStyle(el);
				const dlg = el.closest("dialog");
				return {
					isModal: Boolean(dlg?.matches(":modal")),
					userSelect: cs.userSelect,
					backdropFilter: cs.backdropFilter,
					text: el.textContent ?? "",
				};
			});
		expect(preStyles.isModal).toBe(true);
		expect(preStyles.userSelect).toBe("text");
		expect(preStyles.backdropFilter).toBe("none");
		expect(preStyles.text).toContain("SELECT_ME_ALPHA");
		expect(preStyles.text).not.toContain("\x1b[");

		// Select substring inside <pre>, trigger selectionchange, then simulate iOS tap collapse before Copy Selection click
		await page.getByTestId("term-select-pre").evaluate((el) => {
			const node = el.firstChild;
			if (!node || node.nodeType !== Node.TEXT_NODE) {
				throw new Error("Expected text node inside term-select-pre");
			}
			const text = node.textContent ?? "";
			const start = text.indexOf("SELECT_ME_ALPHA");
			if (start < 0) throw new Error("Target substring not found");
			const range = document.createRange();
			range.setStart(node, start);
			range.setEnd(node, start + "SELECT_ME_ALPHA".length);
			const sel = window.getSelection();
			sel?.removeAllRanges();
			sel?.addRange(range);
			document.dispatchEvent(new Event("selectionchange"));
		});

		await page.getByTestId("term-select-copy-selection").click();
		await expect(page.getByTestId("term-select-feedback")).toContainText(
			"Copied selection",
		);
		const selectedCopied = await page.evaluate(
			() =>
				(window as unknown as { __copiedTexts: string[] }).__copiedTexts.at(
					-1,
				) ?? "",
		);
		expect(selectedCopied).toBe("SELECT_ME_ALPHA");

		// Test landscape 844x390 layout — modal remains within viewport with accessible controls
		await page.setViewportSize({ width: 844, height: 390 });
		const modalBox = await modal.boundingBox();
		expect(modalBox).not.toBeNull();
		expect(modalBox?.height ?? 999).toBeLessThanOrEqual(390);
		await expect(page.getByTestId("term-select-copy-all")).toBeVisible();
		await page.getByTestId("term-select-copy-all").click();
		await expect(page.getByTestId("term-select-feedback")).toContainText(
			"Copied",
		);

		await page.getByTestId("term-select-close").click();
		await expect(modal).toBeHidden();
	});
});
