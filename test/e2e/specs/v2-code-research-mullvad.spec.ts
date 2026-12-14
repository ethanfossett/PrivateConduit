// ─── Private Conduit v2 — Code Private Research, Mullvad Posture & MCP Approval E2E
// Verifies across Desktop (1440x900), Mobile Portrait (390x844), and
// Mobile Landscape (844x390, coarse pointer):
// 1. Code Private Research flow: lazy PrivateResearchPanel via code-research-btn,
//    >=16px query input on mobile portrait & landscape, SecretReviewModal blocks
//    and masks secrets BEFORE any POST /api/code/:slug/research/search, mocked
//    Mullvad search + excerpt read + attach to next Code turn (verifying chip
//    and outgoing WS `message` payload with researchId & researchSourceIndices).
// 2. Mullvad Fail-Closed Posture Matrix: all 4 WebEgressMode states
//    (mullvad_verified, offline, mullvad_blocked, direct_host) in pill &
//    PrivacySheet, 1-tap "Re-verify Mullvad" calling ?fresh=1, and fail-closed
//    research-blocked-banner under mullvad_blocked.
// 3. Agent Web Access Approval UX: private_mullvad__private_web_search and
//    private_mullvad__private_web_fetch permission cards showing "Via Mullvad VPN"
//    badge, exact query/hostname, and ZERO wildcard `*` Always Allow.

import type { Page, WebSocketRoute } from "@playwright/test";
import { expect, test } from "../helpers/replay-fixture.js";
import { AppPage } from "../page-objects/app.page.js";

test.use({ recording: "chat-simple" });

const SYNTHETIC_SECRET = [
	"sk-ant-api03-",
	"AbCdEfGhIjKlMnOpQrStUvWxYz123456",
].join("");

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
	const sheet = page.getByTestId("privacy-sheet");
	await expect(sheet).toBeVisible();
	return sheet;
}

test.describe("v2 Code Private Research, Mullvad Posture Matrix & Agent Web Approval", () => {
	test.describe.configure({ timeout: 45_000 });

	test("Code Private Research blocks secrets pre-send, runs mocked Mullvad search + read, and attaches researchId & source indices to WS message", async ({
		page,
		relayUrl,
	}) => {
		const searchRequests: Array<Record<string, unknown>> = [];
		const readRequests: Array<Record<string, unknown>> = [];
		const outboundWsMessages: Array<Record<string, unknown>> = [];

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

		await page.route(/\/api\/code\/[^/]+\/research\/search$/, (route) => {
			const body = (route.request().postDataJSON() ?? {}) as Record<
				string,
				unknown
			>;
			searchRequests.push(body);
			return route.fulfill({
				json: {
					id: "res-mullvad-42",
					query: String(body["query"] ?? ""),
					searchedAt: Date.now(),
					sources: [
						{
							title: "Svelte 5 Runes Documentation",
							url: "https://svelte.dev/docs/svelte/what-are-runes",
							snippet: "Runes are symbols that control the Svelte compiler.",
						},
						{
							title: "Bubblewrap Security Guide",
							url: "https://github.com/containers/bubblewrap",
							snippet: "Unprivileged sandboxing tool for Linux.",
						},
					],
				},
			});
		});

		await page.route(/\/api\/code\/[^/]+\/research\/read$/, (route) => {
			const body = (route.request().postDataJSON() ?? {}) as Record<
				string,
				unknown
			>;
			readRequests.push(body);
			return route.fulfill({
				json: {
					id: "res-mullvad-42",
					query: "svelte runes",
					searchedAt: Date.now(),
					sources: [
						{
							title: "Svelte 5 Runes Documentation",
							url: "https://svelte.dev/docs/svelte/what-are-runes",
							snippet: "Runes are symbols that control the Svelte compiler.",
							excerpt:
								"Runes such as $state and $derived replace legacy reactive statements.",
						},
						{
							title: "Bubblewrap Security Guide",
							url: "https://github.com/containers/bubblewrap",
							snippet: "Unprivileged sandboxing tool for Linux.",
						},
					],
				},
			});
		});

		await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
			const server = socket.connectToServer();
			socket.onMessage((raw) => {
				try {
					const parsed = JSON.parse(String(raw)) as Record<string, unknown>;
					if (parsed["type"] === "message") {
						outboundWsMessages.push(parsed);
					}
				} catch {
					/* ignore */
				}
				server.send(raw);
			});
		});

		const app = new AppPage(page);
		await app.goto(relayUrl);

		// Open lazy-loaded PrivateResearchPanel
		await page.getByTestId("code-research-btn").click();
		const panel = page.getByTestId("private-research-panel");
		await expect(panel).toBeVisible();
		await expect(panel).toContainText("Mullvad exit verified");

		const queryInput = panel.getByTestId("research-query-input");
		const runBtn = panel.getByTestId("research-run-btn");

		// Enter a query with a synthetic secret -> SecretReviewModal must block BEFORE any HTTP request
		await queryInput.fill(`svelte runes ${SYNTHETIC_SECRET}`);
		await runBtn.click();

		const secretModal = page.getByTestId("secret-review-modal");
		await expect(secretModal).toBeVisible();
		expect(searchRequests).toHaveLength(0);

		// Mask secrets & send -> redacted query hits /api/code/:slug/research/search
		await secretModal
			.getByRole("button", { name: /Mask secrets & send/i })
			.click();
		await expect(secretModal).toBeHidden();

		await expect.poll(() => searchRequests.length).toBe(1);
		const sentQuery = String(searchRequests[0]?.["query"] ?? "");
		expect(sentQuery).not.toContain(SYNTHETIC_SECRET);
		expect(sentQuery).toContain("[REDACTED");

		// Results render; read excerpt through Mullvad
		await expect(panel).toContainText("Svelte 5 Runes Documentation");
		await panel.getByTestId("research-read-btn").first().click();

		await expect.poll(() => readRequests.length).toBe(1);
		expect(readRequests[0]).toMatchObject({
			searchId: "res-mullvad-42",
			index: 0,
		});
		await expect(panel).toContainText("Reviewed page excerpt");
		await expect(panel).toContainText("$state and $derived");

		// Uncheck second source so only source index 0 is attached
		await panel.getByRole("checkbox", { name: /Select source 2/i }).uncheck();

		// Attach reviewed source to next Code turn
		await panel.getByTestId("research-attach-btn").click();
		await expect(panel).toBeHidden();

		const chip = page.getByTestId("attached-research-chip");
		await expect(chip).toBeVisible();
		await expect(chip).toContainText("Research (1 source)");

		// Send next Code turn -> outgoing WS message contains researchId & researchSourceIndices
		await app.sendMessage("Summarize the attached Svelte runes docs.");
		await expect.poll(() => outboundWsMessages.length).toBe(1);
		expect(outboundWsMessages[0]?.["researchId"]).toBe("res-mullvad-42");
		expect(outboundWsMessages[0]?.["researchSourceIndices"]).toEqual([0]);
	});

	for (const scenario of [
		{
			mode: "mullvad_verified" as const,
			sandbox: {
				sandboxed: true,
				sandboxMode: "bwrap",
				networkIsolated: true,
				webBridge: "mullvad-mcp",
				egressMode: "mullvad_verified",
			},
			mullvad: {
				configured: true,
				status: "verified",
				checkedAt: Date.now() - 5_000,
			},
			expectedBadge: "Mullvad VPN",
			expectedTitle: "Mullvad VPN Only (Kill-Switch Verified)",
		},
		{
			mode: "offline" as const,
			sandbox: {
				sandboxed: true,
				sandboxMode: "bwrap",
				networkIsolated: true,
				webBridge: "none",
				egressMode: "offline",
			},
			mullvad: {
				configured: false,
				status: "unconfigured",
			},
			expectedBadge: "Offline Sandbox",
			expectedTitle: "Offline / No Network",
		},
		{
			mode: "mullvad_blocked" as const,
			sandbox: {
				sandboxed: true,
				sandboxMode: "bwrap",
				networkIsolated: true,
				webBridge: "mullvad-mcp",
				egressMode: "mullvad_blocked",
			},
			mullvad: {
				configured: true,
				status: "blocked",
				checkedAt: Date.now() - 5_000,
				errorCode: "MULLVAD_UNAVAILABLE",
			},
			expectedBadge: "Mullvad Blocked",
			expectedTitle: "Mullvad Blocked (Fail-Closed)",
		},
		{
			mode: "direct_host" as const,
			sandbox: {
				sandboxed: false,
				sandboxMode: "host",
				networkIsolated: false,
				webBridge: "none",
				egressMode: "direct_host",
			},
			mullvad: {
				configured: false,
				status: "unconfigured",
			},
			expectedBadge: "Direct Network",
			expectedTitle: "Direct Host Network",
		},
	]) {
		test(`Mullvad fail-closed posture matrix: renders exact ${scenario.mode} pill & PrivacySheet labels`, async ({
			page,
			relayUrl,
		}) => {
			let freshChecks = 0;

			await page.route(/\/api\/status(?:\?.*)?$/, (route) =>
				route.fulfill({
					json: {
						ok: true,
						projects: [],
						sandbox: scenario.sandbox,
						mullvad: scenario.mullvad,
					},
				}),
			);

			await page.route(
				/\/api\/privacy\/research\/status(?:\?.*)?$/,
				(route) => {
					const url = new URL(route.request().url());
					if (url.searchParams.get("fresh") === "1") {
						freshChecks++;
					}
					if (scenario.mode === "mullvad_blocked" && freshChecks === 1) {
						return route.fulfill({
							json: {
								ok: true,
								configured: true,
								status: "blocked",
								mullvad: false,
								checkedAt: Date.now(),
							},
						});
					}
					return route.fulfill({
						json: {
							ok: true,
							configured: true,
							status: "verified",
							mullvad: true,
							checkedAt: Date.now(),
						},
					});
				},
			);

			const app = new AppPage(page);
			await app.goto(relayUrl);

			// Verify pill reflects exact egress mode
			const pill = page
				.locator(
					'[data-testid="privacy-status-pill"]:visible, [data-testid="composer-privacy-pill"]:visible',
				)
				.first();
			await expect(pill).toBeVisible();
			await expect(pill).toHaveAttribute("data-egress-mode", scenario.mode);
			await expect(pill).toHaveAttribute(
				"aria-label",
				new RegExp(scenario.expectedBadge, "i"),
			);

			// Under mullvad_blocked, opening PrivateResearchPanel must fail closed
			if (scenario.mode === "mullvad_blocked") {
				await page.getByTestId("code-research-btn").click();
				const panel = page.getByTestId("private-research-panel");
				await expect(panel).toBeVisible();
				await expect(
					panel.getByTestId("research-blocked-banner"),
				).toBeVisible();
				await expect(panel.getByTestId("research-query-input")).toBeDisabled();
				await expect(panel.getByTestId("research-run-btn")).toBeDisabled();
				await panel
					.getByRole("button", { name: /Close private research/i })
					.click();
				await expect(panel).toBeHidden();
			}

			// Open PrivacySheet and verify exact plain-English badge & title
			const sheet = await openPrivacySheet(page);
			await expect(sheet.getByTestId("privacy-egress-card")).toHaveAttribute(
				"data-egress-mode",
				scenario.mode,
			);
			await expect(sheet.getByTestId("privacy-egress-badge")).toContainText(
				scenario.expectedBadge,
			);
			await expect(sheet.getByTestId("privacy-egress-card")).toContainText(
				scenario.expectedTitle,
			);

			// 1-tap "Re-verify Mullvad" calls /api/privacy/research/status?fresh=1
			const beforeFresh = freshChecks;
			await sheet.getByTestId("privacy-reverify-mullvad").click();
			await expect.poll(() => freshChecks).toBeGreaterThan(beforeFresh);

			if (scenario.mode === "mullvad_blocked") {
				// Second fresh probe returned verified -> badge upgrades live to Mullvad VPN
				await expect(sheet.getByTestId("privacy-egress-badge")).toContainText(
					"Mullvad VPN",
				);
			}
		});
	}

	test("Agent Web Access Approval UX: Mullvad badge, exact query/hostname, and ZERO wildcard * Always Allow", async ({
		page,
		relayUrl,
	}) => {
		const wsRef: { socket: WebSocketRoute | null } = { socket: null };
		const responses: Array<Record<string, unknown>> = [];

		await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
			wsRef.socket = socket;
			const server = socket.connectToServer();
			socket.onMessage((raw) => {
				try {
					const msg = JSON.parse(String(raw)) as Record<string, unknown>;
					if (msg["type"] === "permission_response") {
						responses.push(msg);
						socket.send(
							JSON.stringify({
								type: "permission_resolved",
								requestId: msg["requestId"],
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
		expect(wsRef.socket).not.toBeNull();

		// 1. private_mullvad__private_web_search -> Allow Once + Deny ONLY (no Always Allow / wildcard)
		const searchReqId = "perm-mullvad-search-1";
		wsRef.socket?.send(
			JSON.stringify({
				type: "permission_request",
				requestId: searchReqId,
				sessionId: "",
				toolName: "private_mullvad__private_web_search",
				toolInput: { query: "svelte 5 runes migration guide" },
				always: ["*"],
			}),
		);

		const searchCard = page.locator(`[data-request-id="${searchReqId}"]`);
		await expect(searchCard).toBeVisible();
		await expect(searchCard.getByTestId("permission-mullvad-badge")).toHaveText(
			/Via Mullvad VPN/i,
		);
		await expect(searchCard).toContainText("svelte 5 runes migration guide");
		await expect(
			searchCard.getByTestId("permission-allow-mullvad-host"),
		).toHaveCount(0);
		await expect(
			searchCard.locator("button", { hasText: /Always Allow|\*/i }),
		).toHaveCount(0);

		await searchCard.getByRole("button", { name: /^Allow Once$/ }).click();
		await expect.poll(() => responses.length).toBe(1);
		expect(responses[0]).toEqual({
			type: "permission_response",
			requestId: searchReqId,
			decision: "allow",
		});
		await expect(searchCard).toHaveCount(0);

		// 2. private_mullvad__private_web_fetch -> single hostname persist ONLY, ZERO wildcard *
		const fetchReqId = "perm-mullvad-fetch-1";
		wsRef.socket?.send(
			JSON.stringify({
				type: "permission_request",
				requestId: fetchReqId,
				sessionId: "",
				toolName: "private_mullvad__private_web_fetch",
				toolInput: { url: "https://docs.svelte.dev/svelte/what-are-runes" },
				always: ["*"],
			}),
		);

		const fetchCard = page.locator(`[data-request-id="${fetchReqId}"]`);
		await expect(fetchCard).toBeVisible();
		await expect(fetchCard.getByTestId("permission-mullvad-badge")).toHaveText(
			/Via Mullvad VPN/i,
		);
		await expect(fetchCard).toContainText("docs.svelte.dev");
		// No wildcard `*` Always Allow button
		await expect(
			fetchCard.locator("button", { hasText: /All .* operations|\*/i }),
		).toHaveCount(0);

		const hostBtn = fetchCard.getByTestId("permission-allow-mullvad-host");
		await expect(hostBtn).toBeVisible();
		await expect(hostBtn).toContainText("Always allow docs.svelte.dev");

		await hostBtn.click();
		await expect.poll(() => responses.length).toBe(2);
		expect(responses[1]).toEqual({
			type: "permission_response",
			requestId: fetchReqId,
			decision: "allow_always",
			persistScope: "pattern",
			persistPattern: "docs.svelte.dev",
		});
		await expect(fetchCard).toHaveCount(0);
	});
});

for (const profile of [
	{ name: "iPhone Portrait (390x844)", width: 390, height: 844 },
	{ name: "iPhone Landscape (844x390)", width: 844, height: 390 },
]) {
	test.describe(`v2 Code Private Research Mobile Ergonomics — ${profile.name}`, () => {
		test.use({
			recording: "chat-simple",
			viewport: { width: profile.width, height: profile.height },
			isMobile: true,
			hasTouch: true,
		});

		test("keeps PrivateResearchPanel query input >=16px inside native <dialog> bottom sheet", async ({
			page,
			relayUrl,
		}) => {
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

			const app = new AppPage(page);
			await app.goto(relayUrl);

			await page.getByTestId("code-research-btn").click();
			const panel = page.locator(
				'dialog[data-testid="private-research-panel"]',
			);
			await expect(panel).toBeVisible();
			expect(
				await panel.evaluate(
					(el) =>
						el instanceof HTMLDialogElement && el.open && el.matches(":modal"),
				),
			).toBe(true);

			const inputFontPx = await panel
				.getByTestId("research-query-input")
				.evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize));
			expect(inputFontPx).toBeGreaterThanOrEqual(16);
		});
	});
}
