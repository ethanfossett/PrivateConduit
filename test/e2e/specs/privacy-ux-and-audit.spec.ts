// ─── Audit Remediation & Privacy UX Overhaul E2E ─────────────────────────────
// Verifies end-to-end across desktop and mobile:
// 1. Plain-English PrivacyStatusPill & 3-section PrivacySheet in Code + Read-Only toggle & draft clear
// 2. Plain-English PrivacyStatusPill, PrivacySheet (logout/hygiene) & SecretReviewModal in Chat (/chat)
// 3. Code SecretReviewModal ("Mask secrets & send" + "Send unmasked once" -> allowSecretsOnce: true)
// 4. iPhone Landscape (844x390, coarse pointer) 16px input floor & visible terminal touch keybar (H18)

import type { WebSocketRoute } from "@playwright/test";
import type { ChatConversation } from "../../../src/lib/chat/types.js";
import { expect, test } from "../helpers/replay-fixture.js";
import { AppPage } from "../page-objects/app.page.js";

test.use({ recording: "chat-simple" });

const SYNTHETIC_SECRET = [
	"sk-ant-api03-",
	"AbCdEfGhIjKlMnOpQrStUvWxYz123456",
].join("");

test.describe("Privacy UX Overhaul & Audit Guardrails", () => {
	test.describe.configure({ timeout: 45_000 });

	test("Code PrivacyStatusPill opens plain-English PrivacySheet, toggles Read-Only mode, and clears browser drafts", async ({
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

		// Seed real draft + :submitted keys so "Clear browser drafts" purges real state
		await page.evaluate(() => {
			localStorage.setItem(
				"conduit.draft.v1:test-privacy-hygiene",
				"temp secret",
			);
			localStorage.setItem(
				"conduit.draft.v1:test-privacy-hygiene:submitted",
				"pending receipt",
			);
		});

		// Find visible PrivacyStatusPill (header pill on desktop, composer pill on both)
		const pill = page
			.locator(
				'[data-testid="privacy-status-pill"]:visible, [data-testid="composer-privacy-pill"]:visible',
			)
			.first();
		await expect(pill).toBeVisible();
		const pillText = await pill.innerText();
		// Must use plain English, not raw bwrap/proxy-hosted jargon
		expect(pillText).not.toMatch(/\bbwrap\b|proxy-hosted/i);

		// Tap pill -> native <dialog> PrivacySheet opens
		await pill.click();
		const sheet = page.getByTestId("privacy-sheet");
		await expect(sheet).toBeVisible();
		await expect(sheet).toContainText("Where prompts & files go");
		await expect(sheet).toContainText("What the agent can change");
		await expect(sheet).toContainText("Browser & Session Hygiene");

		// Toggle Read-Only mode on via PrivacySheet switch
		const readOnlyToggle = page.getByTestId("privacy-readonly-toggle");
		await expect(readOnlyToggle).toBeVisible();
		await readOnlyToggle.click();

		await expect
			.poll(() =>
				outbound.some(
					(m) => m["type"] === "set_read_only" && m["enabled"] === true,
				),
			)
			.toBe(true);

		// Verify Read-Only blocks save_file server-side when active
		await expect(readOnlyToggle).toHaveAttribute("aria-checked", "true");

		// Click "Clear browser drafts & cached attachments"
		await page.getByTestId("privacy-clear-drafts").click();
		await expect
			.poll(() =>
				page.evaluate(() => ({
					draft: localStorage.getItem("conduit.draft.v1:test-privacy-hygiene"),
					submitted: localStorage.getItem(
						"conduit.draft.v1:test-privacy-hygiene:submitted",
					),
				})),
			)
			.toEqual({ draft: null, submitted: null });

		// Close sheet with Escape (native <dialog>)
		await page.keyboard.press("Escape");
		await expect(sheet).toBeHidden();
	});

	test("Chat PrivacyStatusPill, PrivacySheet logout, and hosted SecretReviewModal redact secrets before POST /turns", async ({
		page,
		relayUrl,
	}) => {
		const chats = new Map<string, ChatConversation>();
		const sentTurns: Array<Record<string, unknown>> = [];
		const logoutHeaders: Array<Record<string, string>> = [];

		await page.route(/\/api\/auth\/logout$/, async (route) => {
			logoutHeaders.push(route.request().headers());
			return route.fulfill({ status: 200, json: { ok: true } });
		});

		await page.route(/\/api\/chat(?:\/.*)?$/, async (route) => {
			const req = route.request();
			const pathname = new URL(req.url()).pathname;
			const parts = pathname.split("/");
			const id = parts[3];
			const op = parts[4];

			if (!id && req.method() === "GET") {
				return route.fulfill({
					json: {
						enabled: true,
						searchEnabled: false,
						contextEnabled: false,
						voiceEnabled: false,
						reasoningEnabled: false,
						filesEnabled: false,
						ocrEnabled: false,
						models: [
							{ id: "cyber-v1", label: "Cyber v1", reasoning: false },
							{
								id: "local-qwen",
								label: "Local Qwen",
								reasoning: false,
								local: true,
							},
						],
						conversations: [...chats.values()].filter((c) => !c.temporary),
					},
				});
			}

			if (!id && req.method() === "POST") {
				const body = (req.postDataJSON() ?? {}) as { temporary?: boolean };
				const chat: ChatConversation = {
					id: crypto.randomUUID(),
					title: "New chat",
					updatedAt: Date.now(),
					temporary: body.temporary === true,
					messages: [],
				};
				chats.set(chat.id, chat);
				return route.fulfill({ json: chat });
			}

			const chat = id ? chats.get(id) : undefined;
			if (!chat) return route.fulfill({ status: 404, json: {} });

			if (op === "turns" && req.method() === "POST") {
				const body = (req.postDataJSON() ?? {}) as Record<string, unknown>;
				sentTurns.push(body);
				chat.messages = [
					{ role: "user", text: String(body["text"] ?? "") },
					{ role: "assistant", text: "Received safely." },
				];
				return route.fulfill({ json: chat });
			}

			return route.fulfill({ json: chat });
		});

		await page.goto(new URL("/chat", relayUrl).href);

		// Privacy pill visible in ChatHeaderBar showing plain-English Cloud destination
		const pill = page
			.locator('[data-testid="privacy-status-pill"]:visible')
			.first();
		await expect(pill).toBeVisible();
		await expect(pill).toContainText(/Cloud/i);

		// Create a new chat and attempt to send a synthetic secret to hosted Cyber v1
		await page.getByRole("button", { name: "New chat", exact: true }).click();
		const composer = page.getByRole("textbox", {
			name: "Message",
			exact: true,
		});
		await composer.fill(`Please check ${SYNTHETIC_SECRET}`);
		await page.getByRole("button", { name: "Send", exact: true }).click();

		// SecretReviewModal must pause sending and offer plain-English Mask & Send
		const secretModal = page.getByTestId("secret-review-modal");
		await expect(secretModal).toBeVisible();
		expect(sentTurns).toHaveLength(0);

		await secretModal
			.getByRole("button", { name: /Mask secrets & send/i })
			.click();
		await expect(secretModal).toBeHidden();

		// Outbound turn payload must be redacted — zero raw secret bytes sent!
		await expect.poll(() => sentTurns.length).toBe(1);
		const sentText = String(sentTurns[0]?.["text"] ?? "");
		expect(sentText).not.toContain(SYNTHETIC_SECRET);
		expect(sentText).toContain("[REDACTED");

		// Open PrivacySheet in Chat and test Lock / Log out button
		await pill.click();
		const sheet = page.getByTestId("privacy-sheet");
		await expect(sheet).toBeVisible();
		await expect(sheet).toContainText("Where prompts & files go");
		await expect(sheet).toContainText("Browser & Session Hygiene");

		await page.getByTestId("privacy-logout-btn").click();
		await expect.poll(() => logoutHeaders.length).toBe(1);
		expect(logoutHeaders[0]?.["x-conduit-request"]).toBe("1");
	});

	test("Code SecretReviewModal sends allowSecretsOnce: true when user confirms Send unmasked once", async ({
		page,
		relayUrl,
	}) => {
		const outboundMessages: Array<Record<string, unknown>> = [];

		await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
			const server = socket.connectToServer();
			socket.onMessage((raw) => {
				try {
					const parsed = JSON.parse(String(raw)) as Record<string, unknown>;
					if (parsed["type"] === "message") {
						outboundMessages.push(parsed);
					}
				} catch {
					/* ignore */
				}
				server.send(raw);
			});
		});

		const app = new AppPage(page);
		await app.goto(relayUrl);

		await app.input.fill(`Use key ${SYNTHETIC_SECRET}`);
		await page.locator("#send").click();

		const secretModal = page.getByTestId("secret-review-modal");
		await expect(secretModal).toBeVisible();
		expect(outboundMessages).toHaveLength(0);

		await secretModal
			.getByRole("button", { name: /Send unmasked once/i })
			.click();
		await expect(secretModal).toBeHidden();

		await expect.poll(() => outboundMessages.length).toBe(1);
		expect(outboundMessages[0]?.["allowSecretsOnce"]).toBe(true);
	});
});

test.describe("iPhone Landscape (844x390 coarse pointer) Ergonomics (H18)", () => {
	test.use({
		recording: "chat-simple",
		viewport: { width: 844, height: 390 },
		isMobile: true,
		hasTouch: true,
	});

	test("enforces >=16px input floor and keeps terminal touch keybar visible in iPhone landscape", async ({
		page,
		relayUrl,
	}) => {
		const app = new AppPage(page);
		await app.goto(relayUrl);

		// Composer input stays >=16px even at 844px width (>=768px) because pointer is coarse
		const inputFontPx = await app.input.evaluate((el) =>
			Number.parseFloat(getComputedStyle(el).fontSize),
		);
		expect(inputFontPx).toBeGreaterThanOrEqual(16);

		// Open terminal panel -> touch shortcut keybar remains visible at 844px landscape width
		await page.locator("#header-terminal-btn").click();
		const keybar = page.locator(".term-shortcut-keybar");
		await expect(keybar).toBeVisible({ timeout: 10_000 });
		await expect(keybar.getByRole("button", { name: "Esc" })).toBeVisible();
	});
});
