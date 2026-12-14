// ─── E2E Permission Tests ────────────────────────────────────────────────────
// Tests the permission approval flow: permission cards appear when the agent
// needs to use tools, and the user can interactively resolve them via
// Allow once, Always Allow (pattern & tool scopes), and Deny.
// Uses the advanced-diff recording which triggers external_directory permissions.

import type { WebSocketRoute } from "@playwright/test";
import { expect, test } from "../helpers/replay-fixture.js";
import { AppPage } from "../page-objects/app.page.js";
import { PermissionPage } from "../page-objects/permission.page.js";

test.use({ recording: "advanced-diff" });

interface PermissionResponsePayload {
	type: "permission_response";
	requestId: string;
	decision: "allow" | "allow_always" | "deny";
	persistScope?: "tool" | "pattern";
	persistPattern?: string;
}

test.describe("Permissions", () => {
	test.describe.configure({ timeout: 60_000 });

	test("permission card appears when agent uses a tool", async ({
		page,
		relayUrl,
	}) => {
		const app = new AppPage(page);
		const perm = new PermissionPage(page);
		await app.goto(relayUrl);

		// Send a prompt that triggers an external_directory permission
		await app.sendMessage(
			"Create a file called /tmp/e2e-test-diff.txt with the text 'hello world'",
		);

		// Wait for the permission card to appear
		await perm.waitForCard(30_000);

		// Permission card should be visible
		const cardCount = await perm.getCardCount();
		expect(cardCount).toBeGreaterThan(0);
	});

	test("permission card structure has expected elements", async ({
		page,
		relayUrl,
	}) => {
		const app = new AppPage(page);
		const perm = new PermissionPage(page);
		await app.goto(relayUrl);

		// Trigger a permission request
		await app.sendMessage(
			"Create a file called /tmp/e2e-test-diff.txt with the text 'hello world'",
		);

		// Wait for the permission card
		const card = await perm.waitForCard(30_000);

		// Card should have Allow once, Always Allow, and Deny buttons
		await expect(
			card.locator("button", { hasText: /^Allow once$/ }),
		).toBeVisible();
		await expect(
			card.locator("button", { hasText: /^Always Allow/ }),
		).toBeVisible();
		await expect(card.locator("button", { hasText: /^Deny$/ })).toBeVisible();
	});

	test("Allow once sends permission_response (decision: allow) and resolves card", async ({
		page,
		relayUrl,
	}) => {
		const wsRef: { socket: WebSocketRoute | null } = { socket: null };
		const responses: PermissionResponsePayload[] = [];

		await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
			wsRef.socket = socket;
			const server = socket.connectToServer();
			socket.onMessage((raw) => {
				try {
					const msg = JSON.parse(String(raw));
					if (msg.type === "permission_response") {
						responses.push(msg as PermissionResponsePayload);
						socket.send(
							JSON.stringify({
								type: "permission_resolved",
								requestId: msg.requestId,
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

		const requestId = "perm-allow-once-1";
		wsRef.socket?.send(
			JSON.stringify({
				type: "permission_request",
				requestId,
				sessionId: "",
				toolName: "bash",
				toolInput: { command: "echo hello" },
				always: ["echo *"],
			}),
		);

		const cardWrapper = page.locator(`[data-request-id="${requestId}"]`);
		await expect(cardWrapper).toBeVisible();

		await cardWrapper.locator("button", { hasText: /^Allow once$/ }).click();

		await expect.poll(() => responses.length).toBe(1);
		expect(responses[0]).toEqual({
			type: "permission_response",
			requestId,
			decision: "allow",
		});
		await expect(cardWrapper).toHaveCount(0);
	});

	test("Always Allow sends allow_always for both pattern and tool scopes and resolves cards", async ({
		page,
		relayUrl,
	}) => {
		const wsRef: { socket: WebSocketRoute | null } = { socket: null };
		const responses: PermissionResponsePayload[] = [];

		await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
			wsRef.socket = socket;
			const server = socket.connectToServer();
			socket.onMessage((raw) => {
				try {
					const msg = JSON.parse(String(raw));
					if (msg.type === "permission_response") {
						responses.push(msg as PermissionResponsePayload);
						socket.send(
							JSON.stringify({
								type: "permission_resolved",
								requestId: msg.requestId,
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

		// 1) Pattern-scoped Always Allow
		const patternReqId = "perm-always-pattern-1";
		const pattern = "/tmp/e2e-test/*";
		wsRef.socket?.send(
			JSON.stringify({
				type: "permission_request",
				requestId: patternReqId,
				sessionId: "",
				toolName: "external_directory",
				toolInput: { path: "/tmp/e2e-test/demo.txt" },
				always: [pattern],
			}),
		);

		const patternCard = page.locator(`[data-request-id="${patternReqId}"]`);
		await expect(patternCard).toBeVisible();
		await patternCard.locator("button", { hasText: /^Always Allow/ }).click();
		await patternCard.locator("button", { hasText: pattern }).click();

		await expect.poll(() => responses.length).toBe(1);
		expect(responses[0]).toEqual({
			type: "permission_response",
			requestId: patternReqId,
			decision: "allow_always",
			persistScope: "pattern",
			persistPattern: pattern,
		});
		await expect(patternCard).toHaveCount(0);

		// 2) Tool-scoped Always Allow
		const toolReqId = "perm-always-tool-1";
		wsRef.socket?.send(
			JSON.stringify({
				type: "permission_request",
				requestId: toolReqId,
				sessionId: "",
				toolName: "write",
				toolInput: {
					filePath: "src/example.ts",
					content: "export const x = 1;",
				},
				always: ["src/*"],
			}),
		);

		const toolCard = page.locator(`[data-request-id="${toolReqId}"]`);
		await expect(toolCard).toBeVisible();
		await toolCard.locator("button", { hasText: /^Always Allow/ }).click();
		await toolCard
			.locator("button", { hasText: /^All write operations$/ })
			.click();

		await expect.poll(() => responses.length).toBe(2);
		expect(responses[1]).toEqual({
			type: "permission_response",
			requestId: toolReqId,
			decision: "allow_always",
			persistScope: "tool",
		});
		await expect(toolCard).toHaveCount(0);
	});

	test("Deny sends permission_response (decision: deny) and resolves card", async ({
		page,
		relayUrl,
	}) => {
		const wsRef: { socket: WebSocketRoute | null } = { socket: null };
		const responses: PermissionResponsePayload[] = [];

		await page.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
			wsRef.socket = socket;
			const server = socket.connectToServer();
			socket.onMessage((raw) => {
				try {
					const msg = JSON.parse(String(raw));
					if (msg.type === "permission_response") {
						responses.push(msg as PermissionResponsePayload);
						socket.send(
							JSON.stringify({
								type: "permission_resolved",
								requestId: msg.requestId,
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

		const requestId = "perm-deny-1";
		wsRef.socket?.send(
			JSON.stringify({
				type: "permission_request",
				requestId,
				sessionId: "",
				toolName: "bash",
				toolInput: { command: "rm -rf /tmp/nonexistent" },
			}),
		);

		const cardWrapper = page.locator(`[data-request-id="${requestId}"]`);
		await expect(cardWrapper).toBeVisible();
		await cardWrapper.locator("button", { hasText: /^Deny$/ }).click();

		await expect.poll(() => responses.length).toBe(1);
		expect(responses[0]).toEqual({
			type: "permission_response",
			requestId,
			decision: "deny",
		});
		await expect(cardWrapper).toHaveCount(0);
	});
});
