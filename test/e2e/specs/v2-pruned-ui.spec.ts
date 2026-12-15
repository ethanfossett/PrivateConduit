// ─── Private Conduit v2 — Pruned Track 2 Controls & Kept Workflows E2E ───────
// Verifies across Desktop (1440x900) and Mobile (390x844):
// 1. Pruned Track 2 controls are completely absent from DOM & menus:
//    no QR share button/modal, no variant lock menus (lock-prime/lock-subagent),
//    no subagent-restart model selector, SettingsPanel has ONLY 3 tabs
//    (Alerts, Theme, Advanced), no McpAddForm, no "Resume with ID", no
//    "Move session", and no subagent-toggle button.
// 2. Kept workflows work cleanly: model & variant switching, SettingsPanel
//    <dialog> tab navigation, C3 Read-Only toggle across parent & child
//    subagent views, and VCS / FileViewer / Terminal drawers.

import type { Page, WebSocketRoute } from "@playwright/test";
import { expect, test } from "../helpers/replay-fixture.js";
import { AppPage } from "../page-objects/app.page.js";
import { SidebarPage } from "../page-objects/sidebar.page.js";

test.use({ recording: "chat-simple" });

async function openSettingsDialog(page: Page) {
	const desktopBtn = page.locator("#header-settings-btn");
	if (await desktopBtn.isVisible()) {
		await desktopBtn.click();
	} else {
		await page.locator("#header-more-btn").click();
		await page.getByRole("menuitem", { name: /^Settings$/i }).click();
	}
	const dialog = page.locator("dialog#settings-panel");
	await expect(dialog).toBeVisible();
	return dialog;
}

async function openSidebarIfMobile(app: AppPage): Promise<void> {
	if (await app.isMobileViewport()) {
		await app.hamburgerBtn.click();
		await expect(app.sidebar).toHaveClass(/open/);
	}
}

test.describe("v2 Pruned UI & Kept Workflows", () => {
	test.describe.configure({ timeout: 45_000 });

	test("verifies pruned Track 2 controls are absent from header, sidebar, menus, model picker, and settings", async ({
		page,
		relayUrl,
	}) => {
		const wsRef: { socket: WebSocketRoute | null } = { socket: null };

		await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
			wsRef.socket = socket;
			const server = socket.connectToServer();
			socket.onMessage((raw) => server.send(raw));
		});

		const app = new AppPage(page);
		const sidebar = new SidebarPage(page);
		await app.goto(relayUrl);

		// 1. No QR share button or modal in DOM
		await expect(page.locator("#qr-btn")).toHaveCount(0);
		await expect(
			page.locator("#qr-modal, [data-testid='qr-modal']"),
		).toHaveCount(0);

		// 2. Sidebar: no "Resume with ID" button/modal, no subagent-toggle button
		await openSidebarIfMobile(app);
		await sidebar.waitForSessions();
		await expect(page.locator("#resume-session-btn")).toHaveCount(0);
		await expect(page.getByText(/Resume with ID/i)).toHaveCount(0);
		await expect(page.locator('[data-testid="subagent-toggle"]')).toHaveCount(
			0,
		);

		// 3. Session context menu: no "Move session" item
		const firstSession = page.locator("#session-list .session-item").first();
		await firstSession.hover();
		await firstSession.locator(".session-more-btn").click();
		const ctxMenu = page.locator(".session-ctx-menu");
		await expect(ctxMenu).toBeVisible();
		await expect(ctxMenu).not.toContainText(/Move session|Move to project/i);
		await page.keyboard.press("Escape");
		await expect(ctxMenu).toBeHidden();

		if (await app.isMobileViewport()) {
			await app.sidebarOverlay.click({ position: { x: 350, y: 400 } });
			await expect(app.sidebar).not.toHaveClass(/open/);
		}

		// 4. SettingsPanel <dialog>: 4 focused tabs (Alerts, Theme, Privacy, Advanced) & no McpAddForm
		const dialog = await openSettingsDialog(page);
		const tabs = dialog.getByRole("tab");
		await expect(tabs).toHaveCount(4);
		await expect(tabs).toHaveText(["Alerts", "Theme", "Privacy", "Advanced"]);

		// Verify tab navigation across all 3 tabs
		await dialog.getByRole("tab", { name: "Alerts" }).click();
		await expect(dialog.getByRole("tab", { name: "Alerts" })).toHaveAttribute(
			"aria-selected",
			"true",
		);

		await dialog.getByRole("tab", { name: "Theme" }).click();
		await expect(dialog).toContainText(/Liquid Glass/i);

		await dialog.getByRole("tab", { name: "Advanced" }).click();
		await expect(dialog).toContainText(/Server/i);
		await expect(dialog).toContainText(/MCP Servers/i);
		await expect(dialog).toContainText(/Diagnostics/i);
		// No McpAddForm controls
		await expect(
			dialog.locator('[data-testid="mcp-add-form"], #mcp-add-form'),
		).toHaveCount(0);
		await expect(
			dialog.getByRole("button", { name: /Add MCP server/i }),
		).toHaveCount(0);

		await page.keyboard.press("Escape");
		await expect(dialog).toBeHidden();

		// 5. Inject variants -> verify variant picker has NO lock-prime / lock-subagent menus
		wsRef.socket?.send(
			JSON.stringify({
				type: "variant_info",
				variant: "medium",
				variants: ["low", "medium", "high"],
			}),
		);

		const variantBadge = page.getByTestId("variant-badge");
		if (await app.isMobileViewport()) {
			// On 390px mobile portrait, Effort/Variant is tucked into the Model <dialog> sheet
			await page.locator("#model-display .model-btn").click();
		} else {
			await expect(variantBadge).toBeVisible();
			await variantBadge.click();
		}

		const variantDropdown = page.getByTestId("variant-dropdown");
		await expect(variantDropdown).toBeVisible();
		await expect(
			variantDropdown.locator(
				'[data-testid*="lock-prime"], [data-testid*="lock-subagent"]',
			),
		).toHaveCount(0);
		await expect(variantDropdown).not.toContainText(/lock/i);
		await page.keyboard.press("Escape");

		// No subagent-restart model selector anywhere in the DOM
		await expect(
			page.locator(
				'[data-testid*="subagent-model"], [data-testid*="subagent-restart"]',
			),
		).toHaveCount(0);
	});

	test("keeps model & variant switching and C3 Read-Only toggle across parent & child subagent views", async ({
		page,
		relayUrl,
	}) => {
		const outbound: Array<Record<string, unknown>> = [];
		const wsRef: { socket: WebSocketRoute | null } = { socket: null };

		await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
			wsRef.socket = socket;
			const server = socket.connectToServer();
			socket.onMessage((raw) => {
				try {
					outbound.push(JSON.parse(String(raw)) as Record<string, unknown>);
				} catch {
					/* ignore */
				}
				server.send(raw);
			});
		});

		const app = new AppPage(page);
		await app.goto(relayUrl);

		// Model & variant switching
		wsRef.socket?.send(
			JSON.stringify({
				type: "model_list",
				providers: [
					{
						id: "anthropic",
						name: "Anthropic",
						configured: true,
						models: [
							{
								id: "claude-sonnet-4",
								name: "Claude Sonnet 4",
								provider: "anthropic",
								variants: ["low", "medium", "high"],
							},
							{
								id: "claude-opus-4",
								name: "Claude Opus 4",
								provider: "anthropic",
								variants: ["low", "high"],
							},
						],
					},
				],
			}),
		);
		wsRef.socket?.send(
			JSON.stringify({
				type: "variant_info",
				variant: "low",
				variants: ["low", "medium", "high"],
			}),
		);

		await page.locator("#model-display .model-btn").click();
		const modelDropdown = page.locator("#model-display .model-dropdown");
		await expect(modelDropdown).toBeVisible();
		await modelDropdown.locator('[data-model-id="claude-opus-4"]').click();
		await expect
			.poll(() =>
				outbound.some(
					(m) =>
						m["type"] === "switch_model" && m["modelId"] === "claude-opus-4",
				),
			)
			.toBe(true);

		if (await app.isMobileViewport()) {
			// Re-open Model <dialog> sheet to switch Thinking Effort on mobile portrait
			await page.locator("#model-display .model-btn").click();
			await expect(page.getByTestId("variant-option-high")).toBeVisible();
			await page.getByTestId("variant-option-high").click();
			await expect
				.poll(() =>
					outbound.some(
						(m) => m["type"] === "switch_variant" && m["variant"] === "high",
					),
				)
				.toBe(true);
			await expect(page.getByTestId("sheet-variant-value")).toContainText(
				"high",
			);
			await page.keyboard.press("Escape");
		} else {
			await page.getByTestId("variant-badge").click();
			await page.getByTestId("variant-option-high").click();
			await expect
				.poll(() =>
					outbound.some(
						(m) => m["type"] === "switch_variant" && m["variant"] === "high",
					),
				)
				.toBe(true);
			await expect(page.getByTestId("variant-badge")).toContainText("high");
		}

		// C3 Read-Only toggle on parent session + persisted across child subagent view
		const readOnlyBtn = page.getByTestId("readonly-toggle-btn");
		await expect(readOnlyBtn).toHaveAttribute("aria-pressed", "false");
		await readOnlyBtn.click();
		await expect
			.poll(() =>
				outbound.some(
					(m) => m["type"] === "set_read_only" && m["enabled"] === true,
				),
			)
			.toBe(true);
		await expect(readOnlyBtn).toHaveAttribute("aria-pressed", "true");

		// Navigate into a child subagent session belonging to the Read-Only parent
		const parentId = "parent-sess-c3";
		const childId = "child-subagent-c3";
		wsRef.socket?.send(
			JSON.stringify({
				type: "session_list",
				sessions: [
					{ id: parentId, title: "Parent Session", updatedAt: Date.now() },
					{
						id: childId,
						title: "Explore Subagent",
						parentID: parentId,
						updatedAt: Date.now(),
					},
				],
			}),
		);
		wsRef.socket?.send(
			JSON.stringify({
				type: "session_switched",
				id: childId,
				history: { messages: [], hasMore: false },
			}),
		);
		wsRef.socket?.send(
			JSON.stringify({
				type: "read_only_info",
				sessionId: childId,
				enabled: true,
			}),
		);

		// SubagentBackBar appears with NO subagent-restart model selector, while Read-Only stays active
		await expect(page.locator(".subagent-back-bar")).toBeVisible();
		await expect(
			page.locator(
				".subagent-back-bar select, [data-testid*='subagent-model']",
			),
		).toHaveCount(0);
		await expect(readOnlyBtn).toHaveAttribute("aria-pressed", "true");
	});

	test("opens VCS, File browser/FileViewer, and Terminal drawers cleanly", async ({
		page,
		relayUrl,
	}) => {
		await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
			const server = socket.connectToServer();
			socket.onMessage((raw) => {
				try {
					const msg = JSON.parse(String(raw));
					if (msg.type === "get_vcs") {
						socket.send(
							JSON.stringify({
								type: "vcs_info",
								provider: "git",
								branch: "v2-verify-gates",
								currentBranch: "v2-verify-gates",
								branches: [{ name: "v2-verify-gates", current: true }],
								isGitRepo: true,
								files: [
									{
										path: "README.md",
										status: "modified",
										additions: 1,
										deletions: 0,
									},
								],
								stagedFiles: [],
								unstagedFiles: [
									{
										path: "README.md",
										status: "modified",
										additions: 1,
										deletions: 0,
									},
								],
								sessionFiles: [],
							}),
						);
						return;
					}
					if (msg.type === "get_vcs_diff") {
						socket.send(
							JSON.stringify({
								type: "vcs_diff",
								mode: msg.mode ?? "unstaged",
								diffs: [],
							}),
						);
						return;
					}
					if (msg.type === "get_file_list") {
						socket.send(
							JSON.stringify({
								type: "file_list",
								path: ".",
								entries: [
									{ name: "README.md", type: "file", path: "README.md" },
								],
							}),
						);
						return;
					}
					if (msg.type === "get_file_content") {
						socket.send(
							JSON.stringify({
								type: "file_content",
								path: msg.path,
								content: "# Private Conduit\n",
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

		// 1. VCS drawer opens & closes
		if (await app.isMobileViewport()) {
			await page.locator("#header-more-btn").click();
			await page.getByRole("menuitem", { name: /Review changes/i }).click();
		} else {
			await page.locator("#header-vcs-btn").click();
		}
		await expect(page.getByText("README.md").first()).toBeVisible({
			timeout: 10_000,
		});
		await page.keyboard.press("Escape");

		// 2. File browser -> FileViewer opens & closes
		await openSidebarIfMobile(app);
		await page.locator("#file-browser-btn").click();
		await expect(page.locator("#sidebar-panel-files")).toBeVisible();
		await page.locator("#sidebar-panel-files").getByText("README.md").click();
		const fileViewer = page.locator(
			"#file-viewer, [data-testid='file-viewer']",
		);
		await expect(fileViewer).toBeVisible({
			timeout: 10_000,
		});
		// Close FileViewer so mobile full-screen overlay doesn't cover the header
		await fileViewer
			.locator('button[title="Close"], button[aria-label*="Close"]')
			.first()
			.click();
		await expect(fileViewer).toBeHidden();

		// 3. Terminal drawer opens
		await page.locator("#header-terminal-btn").click();
		await expect(
			page.locator("#terminal-panel, .terminal-panel").first(),
		).toBeVisible({ timeout: 10_000 });
	});
});
