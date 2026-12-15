// ─── Private Conduit v2 — Unified Liquid Glass Composer Dock Overhaul E2E ────
// Verifies across Desktop (1440x900), iPhone Portrait (390x844, coarse), and
// iPhone Landscape (844x390, coarse):
// 1. Single-row zero-wrap (ΔcenterY <= 4px) on ALL viewports for both Code & Chat
// 2. >= 44x44px touch targets on EVERY visible composer control on 390x844 & 844x390
// 3. >= 16px input font on touch viewports & zero horizontal overflow
// 4. Zero backdrop-filter inside scroll lists (#messages, [role="log"]) &
//    backdrop-filter: none under html.reduced-transparency
// 5. Native <dialog>:modal sheets on touch/short-landscape (Attach, Model/Effort/Agent,
//    Chat Tools, Chat Model/Effort) and .glass-modal popovers on desktop
// 6. Removed composer-privacy-footer & Chat disclaimer wall; compact mobile Code
//    header PrivacyStatusPill & relocated PDF/Voice disclosures in PrivacySheet Sec 1

import type { Page, WebSocketRoute } from "@playwright/test";
import type { ChatConversation } from "../../../src/lib/chat/types.js";
import { expect, test } from "../helpers/replay-fixture.js";
import { AppPage } from "../page-objects/app.page.js";

test.use({ recording: "chat-simple" });

async function mockFullChatRoute(page: Page): Promise<void> {
	const chats = new Map<string, ChatConversation>();
	await page.route(/\/api\/privacy\/research\/status(?:\?.*)?$/, (route) =>
		route.fulfill({
			json: {
				ok: true,
				configured: true,
				status: "verified",
				mullvad: true,
				checkedAt: Date.now(),
			},
		}),
	);
	await page.route(/\/api\/chat(?:\/.*)?$/, async (route) => {
		const req = route.request();
		const pathname = new URL(req.url()).pathname;
		const id = pathname.split("/")[3];

		if (!id && req.method() === "GET") {
			return route.fulfill({
				json: {
					enabled: true,
					searchEnabled: true,
					contextEnabled: true,
					voiceEnabled: true,
					liveEnabled: true,
					reasoningEnabled: true,
					filesEnabled: true,
					ocrEnabled: false,
					models: [
						{
							id: "cyber-v1",
							label: "Cyber v1",
							reasoning: true,
							local: false,
						},
						{
							id: "local-qwen",
							label: "Local Qwen",
							reasoning: false,
							local: true,
						},
					],
					conversations: [...chats.values()],
				},
			});
		}

		if (!id && req.method() === "POST") {
			const chat: ChatConversation = {
				id: crypto.randomUUID(),
				title: "Composer overhaul test",
				updatedAt: Date.now(),
				temporary: false,
				messages: [
					{ role: "user", text: "Hello from Chat" },
					{ role: "assistant", text: "Ready to verify composer geometry." },
				],
			};
			chats.set(chat.id, chat);
			return route.fulfill({ json: chat });
		}

		const chat = id ? chats.get(id) : undefined;
		return route.fulfill({ status: chat ? 200 : 404, json: chat ?? {} });
	});
}

async function assertSingleRowToolbar(
	page: Page,
	toolbarSelector: string,
	requireTouchTargets: boolean,
): Promise<void> {
	const metrics = await page.evaluate((sel) => {
		const toolbar = document.querySelector(sel);
		if (!toolbar) return { missing: true, items: [] };
		const buttons = [...toolbar.querySelectorAll("button")].filter((btn) => {
			const rect = btn.getBoundingClientRect();
			const style = getComputedStyle(btn);
			return (
				style.display !== "none" &&
				style.visibility !== "hidden" &&
				rect.width > 0 &&
				rect.height > 0
			);
		});
		return {
			missing: false,
			items: buttons.map((btn) => {
				const r = btn.getBoundingClientRect();
				return {
					id:
						btn.id ||
						btn.getAttribute("data-testid") ||
						btn.getAttribute("aria-label") ||
						btn.textContent?.trim() ||
						"button",
					width: Math.round(r.width * 10) / 10,
					height: Math.round(r.height * 10) / 10,
					centerY: r.top + r.height / 2,
					left: r.left,
					right: r.right,
				};
			}),
		};
	}, toolbarSelector);

	expect(metrics.missing, `Toolbar ${toolbarSelector} missing`).toBe(false);
	expect(
		metrics.items.length,
		`No visible buttons in ${toolbarSelector}`,
	).toBeGreaterThanOrEqual(3);

	const centers = metrics.items.map((i) => i.centerY);
	const spread = Math.max(...centers) - Math.min(...centers);
	expect(
		spread,
		`Toolbar ${toolbarSelector} wrapped (ΔcenterY=${spread.toFixed(1)}px): ${JSON.stringify(metrics.items)}`,
	).toBeLessThanOrEqual(4);

	if (requireTouchTargets) {
		for (const item of metrics.items) {
			expect(
				item.width,
				`Control "${item.id}" width ${item.width}px < 44px`,
			).toBeGreaterThanOrEqual(44);
			expect(
				item.height,
				`Control "${item.id}" height ${item.height}px < 44px`,
			).toBeGreaterThanOrEqual(44);
		}
	}
}

async function assertZeroScrollListBlur(
	page: Page,
	selector: string,
): Promise<void> {
	const offenders = await page.evaluate((sel) => {
		const container = document.querySelector(sel);
		if (!container) return [];
		const found: string[] = [];
		for (const el of container.querySelectorAll("*")) {
			const style = getComputedStyle(el);
			const bf = style.backdropFilter;
			const wbf = (
				style as CSSStyleDeclaration & { webkitBackdropFilter?: string }
			).webkitBackdropFilter;
			if ((bf && bf !== "none") || (wbf && wbf !== "none")) {
				found.push(`${el.tagName}.${el.className}: ${bf || wbf}`);
			}
		}
		return found;
	}, selector);
	expect(offenders, `backdrop-filter found inside ${selector}`).toEqual([]);
}

const PROFILES = [
	{
		name: "Desktop (1440x900)",
		width: 1440,
		height: 900,
		isMobile: false,
		hasTouch: false,
		isSheet: false,
	},
	{
		name: "iPhone Portrait (390x844)",
		width: 390,
		height: 844,
		isMobile: true,
		hasTouch: true,
		isSheet: true,
	},
	{
		name: "iPhone Landscape (844x390)",
		width: 844,
		height: 390,
		isMobile: true,
		hasTouch: true,
		isSheet: true,
	},
] as const;

for (const profile of PROFILES) {
	test.describe(`v2 Composer Overhaul — ${profile.name}`, () => {
		test.describe.configure({ timeout: 45_000 });
		test.use({
			recording: "chat-simple",
			viewport: { width: profile.width, height: profile.height },
			isMobile: profile.isMobile,
			hasTouch: profile.hasTouch,
		});

		test("enforces single-row zero-wrap, touch targets, native sheets, reduced transparency, and clean footers across Code & Chat", async ({
			page,
			relayUrl,
		}) => {
			const wsRef: { socket: WebSocketRoute | null } = { socket: null };
			await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
				wsRef.socket = socket;
				const server = socket.connectToServer();
				socket.onMessage((raw) => server.send(raw));
			});
			await mockFullChatRoute(page);

			const app = new AppPage(page);
			await app.goto(relayUrl);

			// Seed agents, models, and variants so every Code composer control is active
			wsRef.socket?.send(
				JSON.stringify({
					type: "agent_list",
					agents: [
						{ id: "code", name: "Code", description: "Default coding agent" },
						{ id: "plan", name: "Plan", description: "Read-only planner" },
					],
				}),
			);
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
							],
						},
					],
				}),
			);
			wsRef.socket?.send(
				JSON.stringify({
					type: "variant_info",
					variant: "high",
					variants: ["low", "medium", "high"],
				}),
			);

			// ── CODE COMPOSER CHECKS ──────────────────────────────────────────
			await expect(page.locator("#input-row")).toBeVisible();
			await expect(page.getByTestId("composer-privacy-footer")).toHaveCount(0);

			// PrivacyStatusPill is visible in Header on ALL viewports (including 390x844)
			const codePill = page.getByTestId("privacy-status-pill").first();
			await expect(codePill).toBeVisible();
			if (profile.isSheet) {
				const pillBox = await codePill.boundingBox();
				expect(pillBox?.width ?? 0).toBeGreaterThanOrEqual(44);
				expect(pillBox?.height ?? 0).toBeGreaterThanOrEqual(44);
			}

			// Single-row zero-wrap & >=44x44px touch targets on Code toolbar
			await assertSingleRowToolbar(page, "#input-bottom", profile.isSheet);

			// Input font >= 16px on touch viewports & zero horizontal overflow
			if (profile.isSheet) {
				const fontPx = await app.input.evaluate((el) =>
					Number.parseFloat(getComputedStyle(el).fontSize),
				);
				expect(fontPx).toBeGreaterThanOrEqual(16);
			}
			const codeOverflow = await page.evaluate(() => ({
				scrollWidth: document.documentElement.scrollWidth,
				clientWidth: document.documentElement.clientWidth,
			}));
			expect(codeOverflow.scrollWidth).toBeLessThanOrEqual(
				codeOverflow.clientWidth,
			);

			// Zero backdrop-filter inside #messages
			await assertZeroScrollListBlur(page, "#messages");

			// Reduced transparency disables backdrop-filter on #input-row
			await page.evaluate(() =>
				document.documentElement.classList.add("reduced-transparency"),
			);
			const codeReducedBlur = await page
				.locator("#input-row")
				.evaluate((el) => getComputedStyle(el).backdropFilter);
			expect(codeReducedBlur).toBe("none");
			await page.evaluate(() =>
				document.documentElement.classList.remove("reduced-transparency"),
			);

			// Code Attach & Model pickers: native <dialog>:modal on touch/landscape, .glass-modal on desktop
			await page.locator("#attach-btn").click();
			if (profile.isSheet) {
				const attachDialog = page.locator("dialog#attach-menu");
				await expect(attachDialog).toBeVisible();
				expect(
					await attachDialog.evaluate(
						(el) => el instanceof HTMLDialogElement && el.matches(":modal"),
					),
				).toBe(true);
				await page.keyboard.press("Escape");
				await expect(attachDialog).toBeHidden();
			} else {
				await expect(page.locator("#attach-menu")).toBeVisible();
				await page.keyboard.press("Escape");
			}

			await page.locator("#model-display .model-btn").click();
			if (profile.isSheet) {
				const modelDialog = page.locator(
					"#model-display dialog.model-dropdown",
				);
				await expect(modelDialog).toBeVisible();
				expect(
					await modelDialog.evaluate(
						(el) => el instanceof HTMLDialogElement && el.matches(":modal"),
					),
				).toBe(true);
				await expect(
					modelDialog.getByTestId("sheet-variant-section"),
				).toBeVisible();
				await expect(
					modelDialog.getByTestId("sheet-agent-section"),
				).toBeVisible();
				await page.keyboard.press("Escape");
				await expect(modelDialog).toBeHidden();
			} else {
				await expect(
					page.locator("#model-display .model-dropdown"),
				).toBeVisible();
				await page.keyboard.press("Escape");
			}

			// ── CHAT COMPOSER CHECKS ──────────────────────────────────────────
			await page.goto(new URL("/chat", relayUrl).href);
			await page.getByRole("button", { name: "New chat", exact: true }).click();
			const chatInput = page.locator("#chat-message");
			await expect(chatInput).toBeVisible();

			// Static disclaimer wall removed from Chat composer; native <select> replaced
			await expect(
				page.getByText(/The selected provider receives the message/i),
			).toHaveCount(0);
			await expect(page.locator("#chat-model")).toHaveCount(0);
			await expect(page.locator("#chat-reasoning")).toHaveCount(0);

			// Single-row zero-wrap & >=44x44px touch targets on Chat toolbar
			await assertSingleRowToolbar(
				page,
				'[data-testid="chat-composer-toolbar"]',
				profile.isSheet,
			);

			// Input font >= 16px on touch viewports & zero horizontal overflow
			if (profile.isSheet) {
				const chatFontPx = await chatInput.evaluate((el) =>
					Number.parseFloat(getComputedStyle(el).fontSize),
				);
				expect(chatFontPx).toBeGreaterThanOrEqual(16);
			}
			const chatOverflow = await page.evaluate(() => ({
				scrollWidth: document.documentElement.scrollWidth,
				clientWidth: document.documentElement.clientWidth,
			}));
			expect(chatOverflow.scrollWidth).toBeLessThanOrEqual(
				chatOverflow.clientWidth,
			);

			// Zero backdrop-filter inside Chat scroll log & reduced-transparency support
			await assertZeroScrollListBlur(page, '[role="log"]');
			await page.evaluate(() =>
				document.documentElement.classList.add("reduced-transparency"),
			);
			const chatReducedBlur = await page
				.locator("#chat-composer-capsule")
				.evaluate((el) => getComputedStyle(el).backdropFilter);
			expect(chatReducedBlur).toBe("none");
			await page.evaluate(() =>
				document.documentElement.classList.remove("reduced-transparency"),
			);

			// Chat Tools & Unified Model/Effort picker: native <dialog>:modal on touch/landscape
			await page
				.getByRole("button", { name: "Tools and attachments", exact: true })
				.click();
			if (profile.isSheet) {
				const toolsSheet = page.locator(
					'dialog[data-testid="chat-tools-sheet"]',
				);
				await expect(toolsSheet).toBeVisible();
				expect(
					await toolsSheet.evaluate(
						(el) => el instanceof HTMLDialogElement && el.matches(":modal"),
					),
				).toBe(true);
				await page.keyboard.press("Escape");
				await expect(toolsSheet).toBeHidden();
			} else {
				await expect(
					page.getByRole("button", { name: "Private research" }),
				).toBeVisible();
				await page.keyboard.press("Escape");
			}

			await page.getByTestId("chat-model-picker-btn").click();
			if (profile.isSheet) {
				const modelSheet = page.locator(
					'dialog[data-testid="chat-model-sheet"]',
				);
				await expect(modelSheet).toBeVisible();
				expect(
					await modelSheet.evaluate(
						(el) => el instanceof HTMLDialogElement && el.matches(":modal"),
					),
				).toBe(true);
				await modelSheet.getByTestId("chat-reasoning-option-high").click();
				await expect(modelSheet).toBeHidden();
			} else {
				const popover = page.getByTestId("chat-model-popover");
				await expect(popover).toBeVisible();
				await popover.getByTestId("chat-reasoning-option-high").click();
				await expect(popover).toBeHidden();
				await expect(
					page.getByTestId("chat-reasoning-picker-btn"),
				).toContainText("Think deeper");
			}

			// Verify relocated PDF & Live Voice disclosures inside Chat PrivacySheet Section 1
			await page.getByTestId("privacy-status-pill").first().click();
			const privacySheet = page.getByTestId("privacy-sheet");
			await expect(privacySheet).toBeVisible();
			await expect(privacySheet).toContainText(
				/PDFs are stored on Private Conduit/i,
			);
			await expect(
				privacySheet.getByTestId("privacy-live-voice-note"),
			).toContainText(/Audio stays on your devices/i);
			await page.keyboard.press("Escape");
			await expect(privacySheet).toBeHidden();
		});
	});
}
