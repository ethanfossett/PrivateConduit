// ─── Unit Tests: MockOpenCodeServer v2 Parity (C7 & H22) ────────────────────
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { OpenCodeClient } from "../../../src/lib/instance/opencode-client.js";
import type { OpenCodeRecording } from "../../e2e/fixtures/recorded/types.js";
import { MockOpenCodeServer } from "../../helpers/mock-opencode-server.js";

function makeRecording(): OpenCodeRecording {
	return {
		name: "parity-fixture",
		recordedAt: "2026-12-14T00:00:00Z",
		opencodeVersion: "2.0.24",
		interactions: [
			{
				kind: "rest",
				method: "GET",
				path: "/session",
				status: 200,
				responseBody: [
					{
						id: "ses_root_1",
						title: "Alpha Root",
						directory: "/repo/a",
						time: { created: 100, updated: 300 },
					},
					{
						id: "ses_child_1",
						parentID: "ses_root_1",
						title: "Child Session",
						directory: "/repo/a",
						time: { created: 150, updated: 250 },
					},
					{
						id: "ses_root_2",
						title: "Beta Root",
						directory: "/repo/b",
						time: { created: 200, updated: 400 },
					},
				],
			},
			{
				kind: "rest",
				method: "GET",
				path: "/session/ses_root_1/message",
				status: 200,
				// Recorded v1 fixtures store messages oldest-first
				responseBody: [
					{
						info: {
							id: "msg_001",
							sessionID: "ses_root_1",
							role: "user",
							time: { created: 1000 },
						},
						parts: [{ id: "prt_1", type: "text", text: "First message" }],
					},
					{
						info: {
							id: "msg_002",
							sessionID: "ses_root_1",
							role: "assistant",
							time: { created: 2000 },
						},
						parts: [{ id: "prt_2", type: "text", text: "Second message" }],
					},
					{
						info: {
							id: "msg_003",
							sessionID: "ses_root_1",
							role: "user",
							time: { created: 3000 },
						},
						parts: [{ id: "prt_3", type: "text", text: "Third message" }],
					},
					{
						info: {
							id: "msg_004",
							sessionID: "ses_root_1",
							role: "assistant",
							time: { created: 4000 },
						},
						parts: [{ id: "prt_4", type: "text", text: "Fourth message" }],
					},
				],
			},
		],
	};
}

describe("MockOpenCodeServer v2 Contract Parity (C7 & H22)", () => {
	let server: MockOpenCodeServer | null = null;

	afterEach(async () => {
		if (server) {
			await server.stop();
			server = null;
		}
	});

	it("C7: returns /session/:id/message newest-first by default and oldest-first for ?order=asc", async () => {
		server = new MockOpenCodeServer(makeRecording());
		await server.start();

		// Wire default (order=desc) is newest-first
		const descRes = await fetch(`${server.url}/api/session/ses_root_1/message`);
		expect(descRes.status).toBe(200);
		const descJson = (await descRes.json()) as {
			data: Array<{ id: string }>;
		};
		expect(descJson.data.map((m) => m.id)).toEqual([
			"msg_004",
			"msg_003",
			"msg_002",
			"msg_001",
		]);

		// Explicit ?order=asc returns oldest-first
		const ascRes = await fetch(
			`${server.url}/api/session/ses_root_1/message?order=asc`,
		);
		const ascJson = (await ascRes.json()) as {
			data: Array<{ id: string }>;
		};
		expect(ascJson.data.map((m) => m.id)).toEqual([
			"msg_001",
			"msg_002",
			"msg_003",
			"msg_004",
		]);

		// OpenCodeClient.getMessages() reverses v2 desc back to chronological oldest-first
		const client = new OpenCodeClient({ baseUrl: server.url });
		const messages = await client.getMessages("ses_root_1");
		expect(messages.map((m) => m.id)).toEqual([
			"msg_001",
			"msg_002",
			"msg_003",
			"msg_004",
		]);
	});

	it("H22: supports opaque cursor pagination and message-ID cursor on /session/:id/message", async () => {
		server = new MockOpenCodeServer(makeRecording());
		await server.start();

		const page1Res = await fetch(
			`${server.url}/api/session/ses_root_1/message?limit=2`,
		);
		const page1 = (await page1Res.json()) as {
			data: Array<{ id: string }>;
			cursor: { previous: string | null; next: string | null };
		};
		expect(page1.data.map((m) => m.id)).toEqual(["msg_004", "msg_003"]);
		expect(page1.cursor.previous).toBeNull();
		expect(typeof page1.cursor.next).toBe("string");

		const page2Res = await fetch(
			`${server.url}/api/session/ses_root_1/message?limit=2&cursor=${encodeURIComponent(page1.cursor.next ?? "")}`,
		);
		const page2 = (await page2Res.json()) as {
			data: Array<{ id: string }>;
			cursor: { previous: string | null; next: string | null };
		};
		expect(page2.data.map((m) => m.id)).toEqual(["msg_002", "msg_001"]);
		expect(page2.cursor.next).toBeNull();
		expect(typeof page2.cursor.previous).toBe("string");

		// OpenCodeClient.getMessagesPage({ limit, before }) with message ID cursor
		const client = new OpenCodeClient({ baseUrl: server.url });
		const firstPage = await client.getMessagesPage("ses_root_1", { limit: 2 });
		expect(firstPage.map((m) => m.id)).toEqual(["msg_003", "msg_004"]);
		const olderPage = await client.getMessagesPage("ses_root_1", {
			limit: 2,
			...(firstPage[0]?.id !== undefined && { before: firstPage[0].id }),
		});
		expect(olderPage.map((m) => m.id)).toEqual(["msg_001", "msg_002"]);
	});

	it("H22: filters and paginates /session by parentID, directory, order, limit, and cursor", async () => {
		server = new MockOpenCodeServer(makeRecording());
		await server.start();

		const rootsRes = await fetch(
			`${server.url}/api/session?parentID=null&order=updated_desc&limit=1`,
		);
		const rootsPage1 = (await rootsRes.json()) as {
			data: Array<{ id: string }>;
			cursor: { previous: string | null; next: string | null };
		};
		expect(rootsPage1.data.map((s) => s.id)).toEqual(["ses_root_2"]);
		expect(rootsPage1.cursor.next).toBeTruthy();

		const rootsPage2Res = await fetch(
			`${server.url}/api/session?parentID=null&order=updated_desc&limit=1&cursor=${encodeURIComponent(rootsPage1.cursor.next ?? "")}`,
		);
		const rootsPage2 = (await rootsPage2Res.json()) as {
			data: Array<{ id: string }>;
			cursor: { previous: string | null; next: string | null };
		};
		expect(rootsPage2.data.map((s) => s.id)).toEqual(["ses_root_1"]);
		expect(rootsPage2.cursor.next).toBeNull();

		const dirRes = await fetch(
			`${server.url}/api/session?directory=${encodeURIComponent("/repo/a")}`,
		);
		const dirJson = (await dirRes.json()) as { data: Array<{ id: string }> };
		expect(dirJson.data.map((s) => s.id)).toEqual([
			"ses_root_1",
			"ses_child_1",
		]);
	});

	it("H22: enforces optional Basic Auth with 401 tagged UnauthorizedError on HTTP and PTY WS", async () => {
		server = new MockOpenCodeServer(makeRecording(), {
			authPassword: "s3cret-password",
		});
		await server.start();

		// Unauthenticated HTTP -> 401 tagged error
		const unauthRes = await fetch(`${server.url}/api/info`);
		expect(unauthRes.status).toBe(401);
		const unauthBody = (await unauthRes.json()) as {
			_tag: string;
			message: string;
		};
		expect(unauthBody).toEqual({
			_tag: "UnauthorizedError",
			message: "Unauthorized",
		});

		// Valid Basic Auth -> 200
		const authHeader = `Basic ${Buffer.from("opencode:s3cret-password").toString("base64")}`;
		const authedRes = await fetch(`${server.url}/api/info`, {
			headers: { Authorization: authHeader },
		});
		expect(authedRes.status).toBe(200);

		// Unauthenticated PTY WS upgrade -> 401
		const wsUrl = `${server.url.replace("http://", "ws://")}/api/pty/pty_mock001/connect`;
		const unexpectedStatus = await new Promise<number>((resolve, reject) => {
			const ws = new WebSocket(wsUrl);
			ws.on("unexpected-response", (_req, res) => {
				resolve(res.statusCode ?? 0);
				ws.terminate();
			});
			ws.on("error", () => {
				// Expected after unexpected-response termination
			});
			ws.on("open", () => {
				ws.close();
				reject(new Error("Expected 401 rejection"));
			});
		});
		expect(unexpectedStatus).toBe(401);

		// Authenticated PTY WS upgrade succeeds
		const opened = await new Promise<boolean>((resolve, reject) => {
			const ws = new WebSocket(wsUrl, {
				headers: { Authorization: authHeader },
			});
			ws.on("open", () => {
				ws.close();
				resolve(true);
			});
			ws.on("error", reject);
		});
		expect(opened).toBe(true);
	});

	it("H22: aligns connect-token, octet-stream, 204 responses, tagged 404, and synthetic v2 routes", async () => {
		server = new MockOpenCodeServer(makeRecording());
		await server.start();

		// POST /pty/:id/connect-token -> { location, data: { ticket, expires_in } }; GET -> 405
		const getToken = await fetch(`${server.url}/api/pty/pty_1/connect-token`);
		expect(getToken.status).toBe(405);
		const postToken = await fetch(`${server.url}/api/pty/pty_1/connect-token`, {
			method: "POST",
		});
		expect(postToken.status).toBe(200);
		const tokenJson = (await postToken.json()) as {
			location: { directory: string };
			data: { ticket: string; expires_in: number };
		};
		expect(typeof tokenJson.location.directory).toBe("string");
		expect(tokenJson.data.ticket).toBe("mock-ticket");
		expect(tokenJson.data.expires_in).toBeGreaterThan(0);

		// GET /fs/read/* -> application/octet-stream
		const fsRead = await fetch(`${server.url}/api/fs/read/package.json`);
		expect(fsRead.status).toBe(200);
		expect(fsRead.headers.get("content-type")).toContain(
			"application/octet-stream",
		);

		// PATCH /session/:id and POST /permission/:id/reply -> 204
		const patchRes = await fetch(`${server.url}/api/session/ses_root_1`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Renamed" }),
		});
		expect(patchRes.status).toBe(204);

		const permReply = await fetch(`${server.url}/api/permission/perm_1/reply`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ decision: "once" }),
		});
		expect(permReply.status).toBe(204);

		// Synthetic v2 routes: /vcs*, /fs/find, /experimental/fs/write, revert/*, move, permission/saved
		for (const path of [
			"/api/vcs",
			"/api/vcs/base",
			"/api/vcs/status",
			"/api/vcs/branch",
			"/api/vcs/diff",
			"/api/fs/find?query=package",
			"/api/permission/saved",
		]) {
			const res = await fetch(`${server.url}${path}`);
			expect(res.status, `GET ${path}`).toBe(200);
		}

		expect(
			(await fetch(`${server.url}/api/vcs/init`, { method: "POST" })).status,
		).toBe(204);
		expect(
			(
				await fetch(`${server.url}/api/experimental/fs/write`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ path: "foo.txt", content: "hi" }),
				})
			).status,
		).toBe(200);
		expect(
			(
				await fetch(`${server.url}/api/session/ses_root_1/revert/stage`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ messageID: "msg_001" }),
				})
			).status,
		).toBe(200);
		expect(
			(
				await fetch(`${server.url}/api/session/ses_root_1/revert`, {
					method: "DELETE",
				})
			).status,
		).toBe(204);
		expect(
			(
				await fetch(`${server.url}/api/session/ses_root_1/revert/commit`, {
					method: "POST",
				})
			).status,
		).toBe(204);
		expect(
			(
				await fetch(`${server.url}/api/session/ses_root_1/move`, {
					method: "POST",
				})
			).status,
		).toBe(204);

		// Unmatched route -> tagged 404 NotFoundError
		const missing = await fetch(`${server.url}/api/does-not-exist`);
		expect(missing.status).toBe(404);
		const missingBody = (await missing.json()) as {
			_tag: string;
			message: string;
		};
		expect(missingBody._tag).toBe("NotFoundError");
		expect(typeof missingBody.message).toBe("string");
	});
});
