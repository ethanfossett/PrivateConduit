// ─── Track 5 E2E: Coding Workflows ───────────────────────────────────────────
// Fast, deterministic replay-backed E2E coverage for core interactive coding flows:
// 1. Interactive Question Flow (ask_user -> QuestionCard -> ask_user_response -> ask_user_resolved)
// 2. File Browse -> Open -> Edit/Save (save_file -> file_saved) -> Line Quote (@path:L1-L2)
// 3. VCS Diff Review & Stage/Unstage Workflow (vcs_stage / vcs_unstage + tab counts)
// 4. Multi-Session Create & Switch Workflow (create, switch back & forth, composer responsiveness)

import type { WebSocketRoute } from "@playwright/test";
import { expect, test } from "../helpers/replay-fixture.js";
import { AppPage } from "../page-objects/app.page.js";
import { SidebarPage } from "../page-objects/sidebar.page.js";

test.use({ recording: "chat-simple" });

interface AskUserResponsePayload {
	type: "ask_user_response";
	toolId: string;
	answers: Record<string, string | string[]>;
}

interface SaveFilePayload {
	type: "save_file";
	path: string;
	content: string;
}

interface VcsMutationPayload {
	type: "vcs_stage" | "vcs_unstage";
	path?: string;
	all?: boolean;
}

test.describe("Coding Workflows", () => {
	test.describe.configure({ timeout: 35_000 });

	test("Interactive Question Flow: ask_user renders QuestionCard, submits ask_user_response, and resolves", async ({
		page,
		relayUrl,
	}) => {
		const wsRef: { socket: WebSocketRoute | null } = { socket: null };
		const responses: AskUserResponsePayload[] = [];

		await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
			wsRef.socket = socket;
			const server = socket.connectToServer();
			socket.onMessage((raw) => {
				try {
					const msg = JSON.parse(String(raw));
					if (msg.type === "ask_user_response") {
						responses.push(msg as AskUserResponsePayload);
						socket.send(
							JSON.stringify({
								type: "ask_user_resolved",
								toolId: msg.toolId,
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
		await expect(
			page.locator("#session-list .session-item").first(),
		).toBeVisible();
		expect(wsRef.socket).not.toBeNull();

		const toolId = "ask-user-workflow-1";
		wsRef.socket?.send(
			JSON.stringify({
				type: "ask_user",
				toolId,
				questions: [
					{
						header: "runner",
						question: "Which test runner should we run?",
						key: "runner",
						multiSelect: false,
						custom: false,
						options: [
							{ label: "Vitest", description: "Fast unit test runner" },
							{ label: "Playwright", description: "Browser E2E tests" },
						],
					},
					{
						header: "checks",
						question: "Select quality gates to include:",
						key: "gates",
						multiSelect: true,
						custom: false,
						options: [
							{ label: "Biome", description: "Lint and format" },
							{ label: "Typecheck", description: "Svelte and TS check" },
						],
					},
				],
			}),
		);

		const cardWrapper = page.locator(`[data-question-tool-id="${toolId}"]`);
		await expect(cardWrapper).toBeVisible();
		await expect(cardWrapper).toContainText("Input Required");

		// Submit starts disabled until all questions have selections
		const submitBtn = cardWrapper.locator(".question-submit-btn");
		await expect(submitBtn).toBeDisabled();

		// Select radio option in question 0 and both checkboxes in question 1
		await cardWrapper
			.locator("label.question-option", { hasText: "Vitest" })
			.click();
		await expect(submitBtn).toBeDisabled();

		await cardWrapper
			.locator("label.question-option", { hasText: "Biome" })
			.click();
		await cardWrapper
			.locator("label.question-option", { hasText: "Typecheck" })
			.click();
		await expect(submitBtn).toBeEnabled();

		await submitBtn.click();

		// Verify outbound ask_user_response payload
		await expect.poll(() => responses.length).toBe(1);
		expect(responses[0]).toEqual({
			type: "ask_user_response",
			toolId,
			answers: {
				runner: "Vitest",
				gates: ["Biome", "Typecheck"],
			},
		});

		// Card resolves and disappears upon ask_user_resolved
		await expect(cardWrapper).toHaveCount(0);
	});

	test("File Browse -> Open -> Edit/Save -> Line Quote to composer", async ({
		page,
		relayUrl,
	}) => {
		const savedPayloads: SaveFilePayload[] = [];
		const initialContent = [
			"export function computeTotal(a: number, b: number) {",
			"  return a + b;",
			"}",
		].join("\n");
		const updatedContent = [
			"export function computeTotal(a: number, b: number) {",
			"  const sum = a + b;",
			"  return sum;",
			"}",
		].join("\n");

		let currentContent = initialContent;

		await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
			const server = socket.connectToServer();
			socket.onMessage((raw) => {
				try {
					const msg = JSON.parse(String(raw));
					if (msg.type === "get_file_list" && msg.path === ".") {
						socket.send(
							JSON.stringify({
								type: "file_list",
								path: ".",
								entries: [
									{ name: "src", type: "directory" },
									{ name: "README.md", type: "file", size: 120 },
								],
							}),
						);
						return;
					}
					if (msg.type === "get_file_list" && msg.path === "src") {
						socket.send(
							JSON.stringify({
								type: "file_list",
								path: "src",
								entries: [{ name: "math.ts", type: "file", size: 84 }],
							}),
						);
						return;
					}
					if (msg.type === "get_file_content" && msg.path === "src/math.ts") {
						socket.send(
							JSON.stringify({
								type: "file_content",
								path: "src/math.ts",
								content: currentContent,
								binary: false,
							}),
						);
						return;
					}
					if (msg.type === "save_file" && msg.path === "src/math.ts") {
						savedPayloads.push(msg as SaveFilePayload);
						currentContent = msg.content;
						socket.send(
							JSON.stringify({
								type: "file_saved",
								path: msg.path,
							}),
						);
						return;
					}
					if (msg.type === "get_vcs") {
						socket.send(
							JSON.stringify({
								type: "vcs_info",
								provider: "git",
								branch: "testing",
								currentBranch: "testing",
								branches: [{ name: "testing", current: true }],
								isGitRepo: true,
								files: [],
								stagedFiles: [],
								unstagedFiles: [],
								sessionFiles: [],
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
		const sidebar = new SidebarPage(page);
		await app.goto(relayUrl);

		// Open Sidebar File Browser and expand src/ -> click math.ts
		await sidebar.openFilePanel();
		await expect(sidebar.filesPanel).toBeVisible();
		await sidebar.fileTree
			.locator("button.fb-entry", { hasText: "src" })
			.click();
		await sidebar.fileTree
			.locator("button.fb-entry", { hasText: "math.ts" })
			.click();

		// FileViewer opens with initial content
		const viewer = page.locator("#file-viewer");
		await expect(viewer).toBeVisible();
		await expect(viewer).toContainText("src/math.ts");
		await expect(viewer.locator('[data-line="2"]')).toContainText(
			"return a + b;",
		);

		// Enter edit mode, update content, and save
		await viewer.locator('button[title="Edit file"]').click();
		const editor = viewer.locator("textarea.fv-content");
		await expect(editor).toBeVisible();
		await editor.fill(updatedContent);
		await viewer.locator('button[title="Save (Ctrl/Cmd+S)"]').click();

		// Verify save_file WS payload and transition back to read mode with updated lines
		await expect.poll(() => savedPayloads.length).toBe(1);
		expect(savedPayloads[0]).toEqual({
			type: "save_file",
			path: "src/math.ts",
			content: updatedContent,
		});
		await expect(editor).toHaveCount(0);
		await expect(viewer.locator('[data-line="2"]')).toContainText(
			"const sum = a + b;",
		);

		// Select lines 1-2 via gutter click + Shift+click and quote to composer
		await viewer.locator('[data-line="1"] .fv-gutter').click();
		await viewer
			.locator('[data-line="2"] .fv-gutter')
			.click({ modifiers: ["Shift"] });

		const actionBar = page.getByTestId("fv-line-action-bar");
		await expect(actionBar).toBeVisible();
		await expect(actionBar).toContainText("@src/math.ts:L1-L2");

		await page.getByTestId("fv-quote-btn").click();
		await expect(app.input).toHaveValue(
			/@src\/math\.ts:L1-L2[\s\S]*const sum = a \+ b;/,
		);
	});

	test("VCS Diff Review & Stage/Unstage Workflow updates Staged/Unstaged tab counts", async ({
		page,
		relayUrl,
	}) => {
		const vcsMutations: VcsMutationPayload[] = [];
		const fileEntry = {
			path: "src/workflow.ts",
			status: "modified",
			additions: 2,
			deletions: 1,
		};
		const diffEntry = {
			...fileEntry,
			diff: [
				"diff --git a/src/workflow.ts b/src/workflow.ts",
				"--- a/src/workflow.ts",
				"+++ b/src/workflow.ts",
				"@@ -1,3 +1,4 @@",
				" export function run() {",
				'-  return "v1";',
				'+  const version = "v2";',
				"+  return version;",
				" }",
			].join("\n"),
		};

		let isStaged = false;

		const buildVcsInfo = () => ({
			type: "vcs_info",
			provider: "git",
			branch: "testing",
			currentBranch: "testing",
			branches: [
				{ name: "testing", current: true },
				{ name: "main", current: false },
			],
			isGitRepo: true,
			files: [fileEntry],
			stagedFiles: isStaged ? [fileEntry] : [],
			unstagedFiles: isStaged ? [] : [fileEntry],
			sessionFiles: [fileEntry.path],
		});

		await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
			const server = socket.connectToServer();
			socket.onMessage((raw) => {
				try {
					const msg = JSON.parse(String(raw));
					if (msg.type === "get_vcs") {
						socket.send(JSON.stringify(buildVcsInfo()));
						return;
					}
					if (msg.type === "get_vcs_diff") {
						const mode = msg.mode ?? "unstaged";
						const hasDiff =
							(mode === "unstaged" && !isStaged) ||
							(mode === "staged" && isStaged) ||
							mode === "session";
						socket.send(
							JSON.stringify({
								type: "vcs_diff",
								mode,
								diffs: hasDiff ? [diffEntry] : [],
							}),
						);
						return;
					}
					if (msg.type === "vcs_stage") {
						vcsMutations.push(msg as VcsMutationPayload);
						isStaged = true;
						socket.send(
							JSON.stringify({
								type: "vcs_action_result",
								action: "vcs_stage",
								ok: true,
								message: `Staged ${msg.path}`,
							}),
						);
						socket.send(JSON.stringify(buildVcsInfo()));
						return;
					}
					if (msg.type === "vcs_unstage") {
						vcsMutations.push(msg as VcsMutationPayload);
						isStaged = false;
						socket.send(
							JSON.stringify({
								type: "vcs_action_result",
								action: "vcs_unstage",
								ok: true,
								message: `Unstaged ${msg.path}`,
							}),
						);
						socket.send(JSON.stringify(buildVcsInfo()));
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

		// Open VCS panel
		await page.evaluate(() => {
			window.dispatchEvent(new CustomEvent("vcs:toggle"));
		});

		const vcsPanel = page.getByTestId("vcs-panel");
		await expect(vcsPanel).toBeVisible();

		const unstagedTab = page.getByTestId("vcs-tab-unstaged");
		const stagedTab = page.getByTestId("vcs-tab-staged");

		await expect(unstagedTab).toContainText("1");
		await expect(stagedTab).toContainText("0");

		// View colorized DiffView
		await page.getByTestId("vcs-toggle-diff-btn").click();
		await expect(vcsPanel.locator(".diff-container").first()).toBeVisible();
		await expect(vcsPanel.locator(".diff-container").first()).toContainText(
			'const version = "v2";',
		);

		// Stage src/workflow.ts -> verify vcs_stage WS message & updated counts
		await vcsPanel
			.getByRole("button", { name: "Stage src/workflow.ts" })
			.click();
		await expect.poll(() => vcsMutations.length).toBe(1);
		expect(vcsMutations[0]).toEqual({
			type: "vcs_stage",
			path: "src/workflow.ts",
		});
		await expect(unstagedTab).toContainText("0");
		await expect(stagedTab).toContainText("1");

		// Switch to Staged tab and unstage src/workflow.ts -> verify vcs_unstage & updated counts
		await stagedTab.click();
		await vcsPanel
			.getByRole("button", { name: "Unstage src/workflow.ts" })
			.click();
		await expect.poll(() => vcsMutations.length).toBe(2);
		expect(vcsMutations[1]).toEqual({
			type: "vcs_unstage",
			path: "src/workflow.ts",
		});
		await expect(stagedTab).toContainText("0");
		await expect(unstagedTab).toContainText("1");
	});

	test("Multi-Session Create & Switch Workflow preserves composer and header responsiveness", async ({
		page,
		relayUrl,
	}) => {
		const app = new AppPage(page);
		const sidebar = new SidebarPage(page);
		await app.goto(relayUrl);
		await sidebar.waitForSessions();

		const initialCount = await sidebar.getSessionCount();
		expect(initialCount).toBeGreaterThan(0);

		const initialActiveId = await page
			.locator("#session-list .session-item.active")
			.first()
			.getAttribute("data-session-id");
		expect(initialActiveId).toBeTruthy();

		// Create a new session
		await sidebar.createNewSession();
		await expect
			.poll(() => sidebar.getSessionCount(), { timeout: 10_000 })
			.toBeGreaterThan(initialCount);

		// Wait until active session changes to the newly created session
		await expect
			.poll(async () =>
				page
					.locator("#session-list .session-item.active")
					.first()
					.getAttribute("data-session-id"),
			)
			.not.toBe(initialActiveId);

		const newSessionId = await page
			.locator("#session-list .session-item.active")
			.first()
			.getAttribute("data-session-id");
		expect(newSessionId).toBeTruthy();

		// Switch back to the original session
		await sidebar.clickSession(initialActiveId as string);
		await expect(
			page.locator(
				`#session-list .session-item.active[data-session-id="${initialActiveId}"]`,
			),
		).toBeVisible();

		// Verify header and composer remain responsive after switching
		await expect(app.projectName).toBeVisible();
		await expect(app.input).toBeVisible();
		await app.input.fill("Draft check in original session");
		await expect(app.sendBtn).toBeEnabled();

		// Switch back to the newly created session
		await sidebar.clickSession(newSessionId as string);
		await expect(
			page.locator(
				`#session-list .session-item.active[data-session-id="${newSessionId}"]`,
			),
		).toBeVisible();

		// Composer remains responsive and editable
		await app.input.fill("Draft check in new session");
		await expect(app.input).toHaveValue("Draft check in new session");
		await expect(app.sendBtn).toBeEnabled();
	});
});
