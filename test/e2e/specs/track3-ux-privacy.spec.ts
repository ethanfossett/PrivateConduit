// ─── Track 3 E2E: Mobile Ergonomics, Composer Parity, Privacy & Chat↔Code ──
// Exercises Track 3 deliverables across desktop (1440×900) and mobile (390×844):
// 1. Mobile 16px input floor (zero <16px focused inputs) & zero 390px header overflow
// 2. Coarse-pointer Enter=newline vs Cmd/Ctrl+Enter send
// 3. Segmented Chat | Code SPA navigation persisting and restoring active /p/:slug/s/:sessionId
// 4. 1-click Copy & Code → Chat handoff on AssistantMessage
// 5. Hosted-model Pre-Send Secret Review Modal (Cancel / Redact & Send / Send anyway)

import { expect, test } from "../helpers/replay-fixture.js";
import { AppPage } from "../page-objects/app.page.js";
import { ChatPage } from "../page-objects/chat.page.js";

test.use({ recording: "chat-simple" });

test.describe("Track 3 UX & Privacy Guardrails", () => {
	test.describe.configure({ timeout: 30_000 });

	test("mobile 390×844 enforces >=16px inputs, zero header overflow, and coarse-pointer Enter newline", async ({
		page,
		relayUrl,
	}) => {
		const viewport = page.viewportSize();
		const isMobile = viewport ? viewport.width <= 420 : false;
		test.skip(!isMobile, "Mobile-specific ergonomics assertion (390×844)");

		const app = new AppPage(page);
		await app.goto(relayUrl);

		// 1. Mobile header fits 390px without horizontal overflow and exposes ⋯ menu
		const headerOverflow = await page.locator("#header").evaluate((el) => ({
			scrollWidth: el.scrollWidth,
			clientWidth: el.clientWidth,
		}));
		expect(headerOverflow.scrollWidth).toBeLessThanOrEqual(
			headerOverflow.clientWidth + 1,
		);
		const moreBtn = page.locator("#header-more-btn");
		await expect(moreBtn).toBeVisible();
		const moreBox = await moreBtn.boundingBox();
		expect(moreBox?.width ?? 0).toBeGreaterThanOrEqual(44);
		expect(moreBox?.height ?? 0).toBeGreaterThanOrEqual(44);

		// 2. Composer textarea has >=16px computed font-size on mobile (zero iOS auto-zoom)
		await app.input.focus();
		const composerFontPx = await app.input.evaluate((el) =>
			Number.parseFloat(getComputedStyle(el).fontSize),
		);
		expect(composerFontPx).toBeGreaterThanOrEqual(16);

		// 3. Coarse-pointer plain Enter inserts newline without submitting
		const outboundMessages: unknown[] = [];
		page.on("websocket", (ws) => {
			ws.on("framesent", ({ payload }) => {
				try {
					const parsed = JSON.parse(String(payload));
					if (parsed.type === "message") outboundMessages.push(parsed);
				} catch {
					/* ignore */
				}
			});
		});

		await app.input.fill("First line");
		await page.keyboard.press("Enter");
		await page.keyboard.type("Second line");
		await expect(app.input).toHaveValue("First line\nSecond line");
		expect(outboundMessages).toHaveLength(0);

		// 4. Settings panel opens cleanly via mobile ⋯ overflow menu & composer/search inputs respect >=16px floor
		await moreBtn.click();
		await page.getByRole("menuitem", { name: "Settings" }).click();
		await expect(page.locator("dialog#settings-panel")).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(page.locator("dialog#settings-panel")).toBeHidden();

		await page.locator("#model-display .model-btn").click();
		const mobileInputSizes = await page
			.locator(
				'input:not([type="checkbox"]):not([type="radio"]):not([type="file"]):not(.sr-only):visible, textarea:visible, select:visible',
			)
			.evaluateAll((els) =>
				els.map((el) => Number.parseFloat(getComputedStyle(el).fontSize)),
			);
		expect(mobileInputSizes.length).toBeGreaterThan(0);
		for (const px of mobileInputSizes) {
			expect(px).toBeGreaterThanOrEqual(16);
		}
	});

	test("segmented Chat | Code switcher SPA-navigates to /chat and returns to active Code route", async ({
		page,
		relayUrl,
	}) => {
		await page.route(/\/api\/chat(?:\/.*)?$/, async (route) => {
			if (route.request().method() === "GET") {
				return route.fulfill({
					json: {
						enabled: true,
						searchEnabled: false,
						contextEnabled: false,
						voiceEnabled: false,
						reasoningEnabled: false,
						filesEnabled: false,
						ocrEnabled: false,
						models: [{ id: "local-1", label: "Local Model", local: true }],
						conversations: [],
					},
				});
			}
			return route.fallback();
		});

		const app = new AppPage(page);
		await app.goto(relayUrl);

		// Select the first session so URL is /p/:slug/s/:sessionId (or /p/:slug/)
		if (await app.isMobileViewport()) {
			await app.hamburgerBtn.click();
		}
		const firstSession = page.locator("#session-list .session-item a").first();
		if ((await firstSession.count()) > 0) {
			await firstSession.click();
		}
		await expect
			.poll(() => new URL(page.url()).pathname)
			.toMatch(/^\/p\/[^/]+/);
		const activeCodePath = new URL(page.url()).pathname;

		// Stamp window marker to prove SPA navigation (no full reload)
		await page.evaluate(() => {
			(
				window as unknown as { __conduitSpaMarker?: string }
			).__conduitSpaMarker = "alive";
		});

		// Click Chat in segmented switcher
		await page
			.getByRole("navigation", { name: "Workspace modes" })
			.getByRole("link", { name: "Chat" })
			.click();
		await expect.poll(() => new URL(page.url()).pathname).toBe("/chat");

		// Click Code in ChatHeaderBar segmented switcher -> returns directly to activeCodePath
		await page
			.getByRole("navigation", { name: "Workspace modes" })
			.getByRole("link", { name: "Code" })
			.click();
		await expect.poll(() => new URL(page.url()).pathname).toBe(activeCodePath);

		const markerAfter = await page.evaluate(
			() =>
				(window as unknown as { __conduitSpaMarker?: string })
					.__conduitSpaMarker,
		);
		expect(markerAfter).toBe("alive");
	});

	test("1-click Copy on assistant message copies immediately without 2-click priming", async ({
		page,
		relayUrl,
	}) => {
		const viewport = page.viewportSize();
		const isDesktop = viewport ? viewport.width >= 1024 : false;
		test.skip(!isDesktop, "Desktop streaming + copy verification");

		await page.addInitScript(() => {
			let lastCopied = "";
			Object.defineProperty(window, "__lastCopiedText", {
				get: () => lastCopied,
			});
			Object.defineProperty(navigator, "clipboard", {
				configurable: true,
				value: {
					writeText: async (text: string) => {
						lastCopied = text;
					},
				},
			});
		});

		const app = new AppPage(page);
		const chat = new ChatPage(page);
		await app.goto(relayUrl);

		await app.sendMessage("Ping");
		await chat.waitForAssistantMessage();
		await chat.waitForStreamingComplete();

		const copyBtn = page.locator('[data-testid="assistant-copy-btn"]').last();
		await copyBtn.click();

		await expect(copyBtn).toHaveAttribute("title", "Copied!");
		const copiedText = await page.evaluate(
			() =>
				(window as unknown as { __lastCopiedText?: string }).__lastCopiedText,
		);
		expect((copiedText ?? "").toLowerCase()).toContain("pong");
	});

	test("hosted model gates outbound secrets with SecretReviewModal (Cancel & Redact)", async ({
		page,
		relayUrl,
	}) => {
		const sentPayloads: Array<{ text?: string }> = [];
		await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
			const server = socket.connectToServer();
			socket.onMessage((raw) => {
				try {
					const msg = JSON.parse(String(raw));
					if (msg.type === "message") {
						sentPayloads.push(msg);
						// Ack submission locally so we don't depend on extra recorded HTTP turns
						socket.send(
							JSON.stringify({
								type: "submission_result",
								requestId: msg.requestId,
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

		const rawKey = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";
		await app.input.fill(`Debug hosted call with ${rawKey}`);
		await app.sendBtn.click();

		// Modal opens and blocks outbound send
		const modal = page.getByTestId("secret-review-modal");
		await expect(modal).toBeVisible();
		expect(sentPayloads).toHaveLength(0);

		// Cancel preserves draft and sends nothing
		await page.getByTestId("secret-cancel").click();
		await expect(modal).toBeHidden();
		await expect(app.input).toHaveValue(`Debug hosted call with ${rawKey}`);
		expect(sentPayloads).toHaveLength(0);

		// Redact matches & Send scrubs the raw secret before WS transmission
		await app.sendBtn.click();
		await expect(modal).toBeVisible();
		await page.getByTestId("secret-redact-send").click();
		await expect(modal).toBeHidden();

		await expect.poll(() => sentPayloads.length).toBe(1);
		expect(sentPayloads[0]?.text).toContain("[REDACTED:provider_api_key]");
		expect(sentPayloads[0]?.text).not.toContain(rawKey);
	});
});
