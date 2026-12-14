// ─── Private Conduit v2 — Liquid Glass, Rebrand, CSP & Mobile Ergonomics E2E ─
// Verifies across Desktop (1440x900), Mobile Portrait (390x844), and
// Mobile Landscape (844x390, coarse pointer):
// 1. Rebrand ("Private Conduit"), zero external network requests, strict CSP
//    and security headers on HTML responses
// 2. Dark Glass & Light Glass switching via native <dialog> Settings -> Theme,
//    live <meta name="theme-color"> updates (#0B0F17 <-> #EEF2F7), computed
//    backdrop-filter on glass chrome, and ZERO backdrop-filter in scroll items
// 3. Accessibility: Reduce transparency toggle (html.reduced-transparency ->
//    backdrop-filter: none) and prefers-reduced-motion: reduce
// 4. iPhone Portrait (390x844) & Landscape (844x390): >=16px inputs on Code &
//    Chat composers, >=44px touch targets on key chrome controls, zero
//    horizontal overflow, and native <dialog> top-layer behavior

import type { Page } from "@playwright/test";
import type { ChatConversation } from "../../../src/lib/chat/types.js";
import { expect, test } from "../helpers/replay-fixture.js";
import { AppPage } from "../page-objects/app.page.js";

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

async function openPrivacySheet(page: Page) {
	const pill = page
		.locator(
			'[data-testid="privacy-status-pill"]:visible, [data-testid="composer-privacy-pill"]:visible',
		)
		.first();
	if (await pill.isVisible()) {
		await pill.click();
	} else {
		await page.locator("#header-more-btn").click();
		await page.getByRole("menuitem", { name: /Privacy & Safety/i }).click();
	}
	const sheet = page.locator('dialog[data-testid="privacy-sheet"]');
	await expect(sheet).toBeVisible();
	return sheet;
}

async function mockChatRoute(page: Page): Promise<void> {
	const chats = new Map<string, ChatConversation>();
	await page.route(/\/api\/chat(?:\/.*)?$/, async (route) => {
		const req = route.request();
		const pathname = new URL(req.url()).pathname;
		const id = pathname.split("/")[3];

		if (!id && req.method() === "GET") {
			return route.fulfill({
				json: {
					enabled: true,
					searchEnabled: true,
					contextEnabled: false,
					voiceEnabled: false,
					reasoningEnabled: false,
					filesEnabled: false,
					ocrEnabled: false,
					models: [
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
				title: "New chat",
				updatedAt: Date.now(),
				temporary: false,
				messages: [],
			};
			chats.set(chat.id, chat);
			return route.fulfill({ json: chat });
		}

		const chat = id ? chats.get(id) : undefined;
		return route.fulfill({ status: chat ? 200 : 404, json: chat ?? {} });
	});
}

test.describe("v2 Liquid Glass, Rebrand & Security Headers", () => {
	test.describe.configure({ timeout: 45_000 });

	test("rebrands to Private Conduit, makes zero external requests, and serves strict CSP + security headers", async ({
		page,
		relayUrl,
	}) => {
		const relayOrigin = new URL(relayUrl).origin;
		const externalRequests: string[] = [];

		page.on("request", (req) => {
			const url = req.url();
			if (
				(url.startsWith("http://") || url.startsWith("https://")) &&
				new URL(url).origin !== relayOrigin
			) {
				externalRequests.push(url);
			}
		});

		const response = await page.goto(relayUrl);
		expect(
			response,
			"Expected an HTTP response for the main document",
		).not.toBeNull();
		const headers = response?.headers() ?? {};

		const csp = headers["content-security-policy"] ?? "";
		expect(csp).toContain("script-src 'self'");
		expect(csp).toContain("font-src 'self'");
		expect(headers["x-content-type-options"]).toBe("nosniff");
		expect(headers["referrer-policy"]).toBe("no-referrer");
		expect(headers["x-frame-options"]).toBe("DENY");

		const app = new AppPage(page);
		await app.layout.waitFor({ state: "attached", timeout: 30_000 });
		await app.connectOverlay.waitFor({ state: "hidden", timeout: 30_000 });

		await expect(page).toHaveTitle(/Private Conduit/);
		expect(
			externalRequests,
			`Unexpected external requests: ${externalRequests.join(", ")}`,
		).toEqual([]);
	});

	test("switches Dark Glass <-> Light Glass in Settings <dialog>, updates theme-color, applies chrome blur, and keeps ZERO backdrop-filter in scroll items", async ({
		page,
		relayUrl,
	}) => {
		const app = new AppPage(page);
		await app.goto(relayUrl);

		// Ensure at least one rendered turn exists in #messages so we verify real scroll items
		await app.sendMessage("Reply with a short greeting.");
		await expect(
			page.locator("#messages .msg-assistant, #messages .msg-user").first(),
		).toBeVisible({ timeout: 15_000 });

		// Verify ZERO backdrop-filter on ANY element inside #messages (iOS Safari GPU guardrail)
		const blurredScrollItems = await page.evaluate(() => {
			const messages = document.getElementById("messages");
			if (!messages) return ["missing #messages"];
			const offenders: string[] = [];
			for (const el of messages.querySelectorAll("*")) {
				const style = getComputedStyle(el);
				const bf = style.backdropFilter;
				const wbf = (
					style as CSSStyleDeclaration & { webkitBackdropFilter?: string }
				).webkitBackdropFilter;
				if ((bf && bf !== "none") || (wbf && wbf !== "none")) {
					offenders.push(`${el.tagName}.${el.className}: ${bf || wbf}`);
				}
			}
			return offenders;
		});
		expect(
			blurredScrollItems,
			`Scroll items must have zero backdrop-filter: ${blurredScrollItems.join("; ")}`,
		).toEqual([]);

		// Open Settings -> Theme inside native <dialog>
		const dialog = await openSettingsDialog(page);
		const isNativeOpen = await dialog.evaluate(
			(el) =>
				el instanceof HTMLDialogElement && el.open && el.matches(":modal"),
		);
		expect(isNativeOpen).toBe(true);

		await dialog.getByRole("tab", { name: /^Theme$/i }).click();

		// Dark Glass default state
		await expect
			.poll(() =>
				page.evaluate(() =>
					document
						.querySelector('meta[name="theme-color"]')
						?.getAttribute("content")
						?.toUpperCase(),
				),
			)
			.toBe("#0B0F17");

		// Chrome surfaces have active backdrop-filter blur
		const chromeBlurs = await page.evaluate(() => {
			const getBlur = (selector: string) => {
				const el = document.querySelector(selector);
				if (!el) return null;
				const s = getComputedStyle(el);
				return (
					s.backdropFilter ||
					(s as CSSStyleDeclaration & { webkitBackdropFilter?: string })
						.webkitBackdropFilter ||
					""
				);
			};
			return {
				header: getBlur("#header"),
				composer: getBlur("#input-row"),
				dialog: getBlur("#settings-panel"),
			};
		});
		expect(chromeBlurs.header).toContain("blur(");
		expect(chromeBlurs.composer).toContain("blur(");
		expect(chromeBlurs.dialog).toContain("blur(");

		// Switch to Light Glass -> meta theme-color updates live to #EEF2F7
		await dialog
			.getByTestId("featured-theme-private-conduit-light-glass")
			.click();
		await expect
			.poll(() =>
				page.evaluate(() => ({
					themeColor: document
						.querySelector('meta[name="theme-color"]')
						?.getAttribute("content")
						?.toUpperCase(),
					isLight: document.documentElement.classList.contains("light-theme"),
					isGlass: document.documentElement.classList.contains("theme-glass"),
				})),
			)
			.toEqual({ themeColor: "#EEF2F7", isLight: true, isGlass: true });

		// Switch back to Dark Glass -> meta theme-color updates live to #0B0F17
		await dialog
			.getByTestId("featured-theme-private-conduit-dark-glass")
			.click();
		await expect
			.poll(() =>
				page.evaluate(() => ({
					themeColor: document
						.querySelector('meta[name="theme-color"]')
						?.getAttribute("content")
						?.toUpperCase(),
					isDark: document.documentElement.classList.contains("dark-theme"),
					isGlass: document.documentElement.classList.contains("theme-glass"),
				})),
			)
			.toEqual({ themeColor: "#0B0F17", isDark: true, isGlass: true });

		await page.keyboard.press("Escape");
		await expect(dialog).toBeHidden();
	});

	test("Reduce transparency toggle disables backdrop-filter and prefers-reduced-motion renders cleanly", async ({
		page,
		relayUrl,
	}) => {
		await page.emulateMedia({ reducedMotion: "reduce" });

		const app = new AppPage(page);
		await app.goto(relayUrl);

		const motionReduced = await page.evaluate(
			() => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
		);
		expect(motionReduced).toBe(true);

		const dialog = await openSettingsDialog(page);
		await dialog.getByRole("tab", { name: /^Theme$/i }).click();

		const reduceToggle = dialog.getByRole("switch", {
			name: /reduce transparency/i,
		});
		await expect(reduceToggle).toBeVisible();
		await expect(reduceToggle).toHaveAttribute("aria-checked", "false");

		await reduceToggle.click();
		await expect(reduceToggle).toHaveAttribute("aria-checked", "true");

		await expect
			.poll(() =>
				page.evaluate(() => {
					const getBlur = (selector: string) => {
						const el = document.querySelector(selector);
						if (!el) return null;
						return getComputedStyle(el).backdropFilter;
					};
					return {
						hasClass: document.documentElement.classList.contains(
							"reduced-transparency",
						),
						header: getBlur("#header"),
						composer: getBlur("#input-row"),
						dialog: getBlur("#settings-panel"),
					};
				}),
			)
			.toEqual({
				hasClass: true,
				header: "none",
				composer: "none",
				dialog: "none",
			});

		// Turn off again and confirm glass blur returns
		await reduceToggle.click();
		await expect(reduceToggle).toHaveAttribute("aria-checked", "false");
		await expect
			.poll(() =>
				page.evaluate(() =>
					document.documentElement.classList.contains("reduced-transparency"),
				),
			)
			.toBe(false);
	});
});

for (const profile of [
	{ name: "iPhone Portrait (390x844)", width: 390, height: 844 },
	{ name: "iPhone Landscape (844x390)", width: 844, height: 390 },
]) {
	test.describe(`v2 Liquid Glass Mobile Ergonomics — ${profile.name}`, () => {
		test.use({
			recording: "chat-simple",
			viewport: { width: profile.width, height: profile.height },
			isMobile: true,
			hasTouch: true,
		});

		test("enforces >=16px inputs, >=44px touch targets, zero horizontal overflow, and native <dialog> top-layer sheets", async ({
			page,
			relayUrl,
		}) => {
			await mockChatRoute(page);

			const app = new AppPage(page);
			await app.goto(relayUrl);

			// Code composer >=16px font size
			const codeInputFontPx = await app.input.evaluate((el) =>
				Number.parseFloat(getComputedStyle(el).fontSize),
			);
			expect(codeInputFontPx).toBeGreaterThanOrEqual(16);

			// Zero horizontal overflow on Code
			const codeOverflow = await page.evaluate(() => ({
				scrollWidth: document.documentElement.scrollWidth,
				clientWidth: document.documentElement.clientWidth,
			}));
			expect(codeOverflow.scrollWidth).toBeLessThanOrEqual(
				codeOverflow.clientWidth,
			);

			// >=44px touch targets on key visible chrome controls
			for (const selector of [
				"#header-terminal-btn",
				"#send",
				"#code-research-btn",
				"#readonly-toggle-btn",
			]) {
				const loc = page.locator(selector);
				await expect(loc).toBeVisible();
				const box = await loc.boundingBox();
				expect(box, `Missing bounding box for ${selector}`).not.toBeNull();
				expect(
					box?.height ?? 0,
					`${selector} height ${box?.height}px < 44px`,
				).toBeGreaterThanOrEqual(44);
			}

			// Native <dialog> top-layer behavior for SettingsPanel
			const settingsDialog = await openSettingsDialog(page);
			expect(
				await settingsDialog.evaluate(
					(el) =>
						el instanceof HTMLDialogElement && el.open && el.matches(":modal"),
				),
			).toBe(true);
			await page.keyboard.press("Escape");
			await expect(settingsDialog).toBeHidden();

			// Native <dialog> top-layer behavior for PrivacySheet
			const privacyDialog = await openPrivacySheet(page);
			expect(
				await privacyDialog.evaluate(
					(el) =>
						el instanceof HTMLDialogElement && el.open && el.matches(":modal"),
				),
			).toBe(true);
			await page.keyboard.press("Escape");
			await expect(privacyDialog).toBeHidden();

			// Navigate to Chat (/chat) and verify >=16px Chat composer & zero horizontal overflow
			await page.goto(new URL("/chat", relayUrl).href);
			await page.getByRole("button", { name: "New chat", exact: true }).click();
			const chatInput = page.locator("#chat-message");
			await expect(chatInput).toBeVisible();
			const chatInputFontPx = await chatInput.evaluate((el) =>
				Number.parseFloat(getComputedStyle(el).fontSize),
			);
			expect(chatInputFontPx).toBeGreaterThanOrEqual(16);

			const chatOverflow = await page.evaluate(() => ({
				scrollWidth: document.documentElement.scrollWidth,
				clientWidth: document.documentElement.clientWidth,
			}));
			expect(chatOverflow.scrollWidth).toBeLessThanOrEqual(
				chatOverflow.clientWidth,
			);
		});
	});
}
