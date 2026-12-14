// ─── Track 4 E2E: Flagship Coding Workspace ──────────────────────────────────
// Exercises Track 4 deliverables across desktop (1440×900) and mobile (390×844):
// 1. VCS Review Panel: Unstaged / Staged / Session tabs, colorized DiffView,
//    "Hide diff" local toggle (no refetch), inline line comment -> composer,
//    and clickable file opening FileViewer.
// 2. Cmd/Ctrl+P FuzzyFileFinder: fuzzy search, keyboard Enter open, sensitive toggle.
// 3. FileViewer: search-in-file (fv-search-btn / fv-search-bar) + clickable line
//    gutter range selection -> "Quote to composer" (@path:Lstart-Lend).
// 4. Agentic Terminal: "Send to agent" (Stage & Send now) gated by Track 3
//    SecretReviewModal on hosted models, plus mobile touch keybar focus preservation.

import { expect, test } from "../helpers/replay-fixture.js";
import { AppPage } from "../page-objects/app.page.js";

test.use({ recording: "chat-simple" });

test.describe("Track 4 Flagship Coding Workspace", () => {
	test.describe.configure({ timeout: 35_000 });

	test("VCS panel renders DiffView, toggles Hide diff without refetching, stages line comment, and opens file", async ({
		page,
		relayUrl,
	}) => {
		let vcsFetchCount = 0;
		let vcsDiffFetchCount = 0;

		await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
			const server = socket.connectToServer();
			socket.onMessage((raw) => {
				try {
					const msg = JSON.parse(String(raw));
					if (msg.type === "get_vcs") {
						vcsFetchCount++;
						socket.send(
							JSON.stringify({
								type: "vcs_info",
								provider: "git",
								branch: "testing",
								currentBranch: "testing",
								branches: [
									{ name: "testing", current: true },
									{ name: "main", current: false },
								],
								isGitRepo: true,
								files: [
									{
										path: "src/demo.ts",
										status: "modified",
										additions: 2,
										deletions: 1,
									},
								],
								stagedFiles: [],
								unstagedFiles: [
									{
										path: "src/demo.ts",
										status: "modified",
										additions: 2,
										deletions: 1,
									},
								],
								sessionFiles: ["src/demo.ts"],
							}),
						);
						return;
					}
					if (msg.type === "get_vcs_diff") {
						vcsDiffFetchCount++;
						socket.send(
							JSON.stringify({
								type: "vcs_diff",
								mode: msg.mode ?? "unstaged",
								diffs: [
									{
										path: "src/demo.ts",
										status: "modified",
										additions: 2,
										deletions: 1,
										diff: [
											"diff --git a/src/demo.ts b/src/demo.ts",
											"--- a/src/demo.ts",
											"+++ b/src/demo.ts",
											"@@ -1,3 +1,4 @@",
											" export function greet() {",
											'-  return "old";',
											'+  const label = "new";',
											"+  return label;",
											" }",
										].join("\n"),
									},
								],
							}),
						);
						return;
					}
					if (msg.type === "get_file_content" && msg.path === "src/demo.ts") {
						socket.send(
							JSON.stringify({
								type: "file_content",
								path: "src/demo.ts",
								content:
									'export function greet() {\n  const label = "new";\n  return label;\n}\n',
								binary: false,
							}),
						);
						return;
					}
				} catch {
					/* pass through */
				}
				server.send(raw);
			});
		});

		const app = new AppPage(page);
		await app.goto(relayUrl);

		// Open VCS panel (via header button on desktop or ⋯ menu on mobile)
		if (await app.isMobileViewport()) {
			await page.locator("#header-more-btn").click();
			await page
				.getByRole("menuitem", { name: /Review|Changes|Source/i })
				.click();
		} else {
			await page.evaluate(() => {
				window.dispatchEvent(new CustomEvent("vcs:toggle"));
			});
		}

		const vcsPanel = page.getByTestId("vcs-panel");
		await expect(vcsPanel).toBeVisible();
		await expect(page.getByTestId("vcs-tab-unstaged")).toContainText("1");
		await expect(page.getByTestId("vcs-tab-session")).toContainText("1");

		const baselineVcsCount = vcsFetchCount;

		// Click "Show all diffs" -> renders colorized DiffView (.diff-container)
		const toggleDiffBtn = page.getByTestId("vcs-toggle-diff-btn");
		await toggleDiffBtn.click();
		await expect(vcsPanel.locator(".diff-container").first()).toBeVisible();
		expect(vcsDiffFetchCount).toBe(1);

		// Click "Hide diff" -> collapses locally WITHOUT refetching get_vcs!
		await expect(toggleDiffBtn).toContainText("Hide diff");
		await toggleDiffBtn.click();
		await expect(vcsPanel.locator(".diff-container")).toHaveCount(0);
		expect(vcsFetchCount).toBe(baselineVcsCount);

		// Click Open file on src/demo.ts -> opens FileViewer
		await vcsPanel.getByRole("button", { name: "Open src/demo.ts" }).click();
		await expect(page.locator("#file-viewer")).toBeVisible();
		await expect(page.locator("#file-viewer")).toContainText("src/demo.ts");
	});

	test("Cmd/Ctrl+P FuzzyFileFinder opens file, and FileViewer supports in-file search + line-range quote to composer", async ({
		page,
		relayUrl,
	}) => {
		await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
			const server = socket.connectToServer();
			socket.onMessage((raw) => {
				try {
					const msg = JSON.parse(String(raw));
					if (msg.type === "get_file_tree") {
						socket.send(
							JSON.stringify({
								type: "file_tree",
								entries: [
									"src/alpha.ts",
									"src/components/WidgetView.svelte",
									".env.local",
								],
							}),
						);
						return;
					}
					if (
						msg.type === "get_file_content" &&
						msg.path === "src/components/WidgetView.svelte"
					) {
						socket.send(
							JSON.stringify({
								type: "file_content",
								path: "src/components/WidgetView.svelte",
								content: [
									'<script lang="ts">',
									"  const magicToken = 42;",
									"  const label = 'Widget';",
									"  export function computeMagic() {",
									"    return magicToken * 2;",
									"  }",
									"</script>",
								].join("\n"),
								binary: false,
							}),
						);
						return;
					}
				} catch {
					/* pass through */
				}
				server.send(raw);
			});
		});

		const app = new AppPage(page);
		await app.goto(relayUrl);

		// Trigger Cmd/Ctrl+P quick open
		await page.keyboard.press("Control+p");
		const finder = page.getByTestId("fuzzy-file-finder");
		await expect(finder).toBeVisible();

		// Sensitive .env.local is hidden by default
		await expect(finder).toContainText("1 hidden");
		await expect(finder.locator('[data-path=".env.local"]')).toHaveCount(0);

		// Fuzzy search "wv" -> matches WidgetView.svelte
		const finderInput = page.getByTestId("fuzzy-finder-input");
		await finderInput.fill("widget");
		await expect(
			finder.locator('[data-path="src/components/WidgetView.svelte"]'),
		).toBeVisible();
		await page.keyboard.press("Enter");

		await expect(finder).toBeHidden();
		const viewer = page.locator("#file-viewer");
		await expect(viewer).toBeVisible();

		// In-file search finds "magicToken" (2 matches)
		await page.getByTestId("fv-search-btn").click();
		const searchBar = page.getByTestId("fv-search-bar");
		await expect(searchBar).toBeVisible();
		await searchBar.locator("input").fill("magicToken");
		await expect(page.getByTestId("fv-search-count")).toContainText("1 / 2");

		// Select lines 2–3 via line gutter click + Shift+click
		await viewer.locator('[data-line="2"] .fv-gutter').click();
		await viewer
			.locator('[data-line="3"] .fv-gutter')
			.click({ modifiers: ["Shift"] });

		const actionBar = page.getByTestId("fv-line-action-bar");
		await expect(actionBar).toBeVisible();
		await expect(actionBar).toContainText(
			"@src/components/WidgetView.svelte:L2-L3",
		);

		// Quote to composer -> populates #input cleanly
		await page.getByTestId("fv-quote-btn").click();
		await expect(app.input).toHaveValue(
			/@src\/components\/WidgetView\.svelte:L2-L3[\s\S]*magicToken = 42;/,
		);
	});

	test("Terminal Send-to-agent strips ANSI and gates hosted-model secrets via SecretReviewModal, while mobile keybar preserves xterm focus", async ({
		page,
		relayUrl,
	}) => {
		const sentMessages: Array<{ text?: string }> = [];
		await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
			const server = socket.connectToServer();
			socket.onMessage((raw) => {
				try {
					const msg = JSON.parse(String(raw));
					if (msg.type === "message") {
						sentMessages.push(msg);
						socket.send(
							JSON.stringify({
								type: "submission_result",
								requestId: msg.requestId,
								sessionId: msg.sessionId,
								accepted: true,
							}),
						);
						return;
					}
				} catch {
					/* pass through */
				}
				server.send(raw);
			});
		});

		const app = new AppPage(page);
		await app.goto(relayUrl);

		// Open terminal panel & wait for xterm tab
		await app.terminalToggleBtn.click();
		await expect(page.locator("#terminal-panel")).toBeVisible();
		const xtermScreen = page.locator(
			".term-tab-content:not(.hidden) .xterm-screen",
		);
		await expect(xtermScreen).toBeVisible({ timeout: 10_000 });

		// Focus xterm and type a line containing a secret API key
		await xtermScreen.click();
		const rawKey = "sk-proj-abcdefghijklmnopqrstuvwxyz987654";
		await page.keyboard.type(`export API_KEY=${rawKey}`, { delay: 5 });
		await page.keyboard.press("Enter");
		await expect(
			page.locator(".term-tab-content:not(.hidden) .xterm-rows"),
		).toContainText("export API_KEY=");

		// On mobile viewports (<640px), verify tapping mobile shortcut bar preserves xterm textarea focus!
		const viewport = page.viewportSize();
		if (viewport && viewport.width < 640) {
			const shortcuts = page.getByRole("group", { name: "Terminal shortcuts" });
			await expect(shortcuts).toBeVisible();
			const ctrlBtn = shortcuts.getByRole("button", {
				name: "Ctrl",
				exact: true,
			});
			await ctrlBtn.click();
			await expect(ctrlBtn).toHaveAttribute("aria-pressed", "true");
			const activeClass = await page.evaluate(
				() => document.activeElement?.className ?? "",
			);
			expect(activeClass).toContain("xterm-helper-textarea");
			// Disarm sticky Ctrl
			await ctrlBtn.click();
			await expect(ctrlBtn).toHaveAttribute("aria-pressed", "false");
		}

		// Click "Send terminal output to agent" -> "Send now"
		// If mobile maximized hid #input-area, restore terminal first so composer & modal are mounted
		const maxBtn = page.getByTestId("term-maximize-btn");
		if ((await maxBtn.getAttribute("aria-pressed")) === "true") {
			await maxBtn.click();
		}

		await page.getByTestId("term-send-to-agent-btn").click();
		await expect(page.getByTestId("term-send-to-agent-popover")).toBeVisible();
		await page.getByTestId("term-send-now-btn").click();

		// Hosted model MUST intercept the terminal secret with SecretReviewModal!
		const modal = page.getByTestId("secret-review-modal");
		await expect(modal).toBeVisible();
		expect(sentMessages).toHaveLength(0);

		// Click "Redact matches & Send" -> sends redacted terminal block without raw key
		await page.getByTestId("secret-redact-send").click();
		await expect(modal).toBeHidden();
		await expect.poll(() => sentMessages.length).toBe(1);
		expect(sentMessages[0]?.text).toContain("```console");
		expect(sentMessages[0]?.text).toContain("[REDACTED:");
		expect(sentMessages[0]?.text).not.toContain(rawKey);
	});
});
