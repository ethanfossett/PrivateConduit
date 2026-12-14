import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatError } from "../../../src/lib/chat/errors.js";
import { ChatTurnStreamBroker } from "../../../src/lib/chat/turn-stream.js";
import type { ChatConversation } from "../../../src/lib/chat/types.js";

const { offerVoiceMock, voiceWorkerPortMock } = vi.hoisted(() => ({
	offerVoiceMock: vi.fn(),
	voiceWorkerPortMock: vi.fn<() => number | undefined>(),
}));

vi.mock("../../../src/lib/chat/voice-worker.js", () => ({
	offerVoice: offerVoiceMock,
	voiceWorkerPort: voiceWorkerPortMock,
}));

import { handleChatApi } from "../../../src/lib/chat/http.js";
import type { ChatService } from "../../../src/lib/chat/service.js";

const CHAT_ID = "11111111-1111-4111-8111-111111111111";
const FILE_ID = "22222222-2222-4222-8222-222222222222";
const FILE_ID_2 = "33333333-3333-4333-8333-333333333333";
const REVIEW_ID = "44444444-4444-4444-8444-444444444444";
const REQ_ID = "55555555-5555-4555-8555-555555555555";

const JSON_HEADERS = {
	"X-Conduit-Chat": "1",
	"Content-Type": "application/json",
};

function createMockService() {
	const broker = new ChatTurnStreamBroker({
		coalesceMs: 10,
		heartbeatMs: 5000,
	});
	const sampleChat: ChatConversation = {
		id: CHAT_ID,
		title: "Sample",
		updatedAt: 1000,
		temporary: false,
		messages: [],
	};
	const sampleFile = {
		id: FILE_ID,
		name: 'report\'s "v1".pdf',
		pages: 2,
		size: 512,
		uploadedAt: 1000,
		saved: true,
		temporary: false,
	};

	const service = {
		searchEnabled: true,
		reasoningEnabled: true,
		models: [{ id: "qwen3", label: "Qwen 3", reasoning: true }],
		files: {
			enabled: true,
			ocrEnabled: true,
			list: vi.fn(async () => [sampleFile]),
			details: vi.fn(async () => sampleFile),
			content: vi.fn(async () => ({
				file: sampleFile,
				bytes: Buffer.from("%PDF-1.7 body"),
			})),
			page: vi.fn(async () => Buffer.from("PNGDATA")),
		},
		verifyResearchExit: vi.fn(async () => true),
		list: vi.fn(async () => []),
		create: vi.fn(async () => sampleChat),
		get: vi.fn(async (_id: string) => sampleChat),
		remove: vi.fn(async () => undefined),
		lookup: vi.fn(async () => ({ id: "s1", query: "q", sources: [] })),
		readSource: vi.fn(async () => ({ id: "s1", query: "q", sources: [] })),
		reviewDocuments: vi.fn(async () => ({ id: REVIEW_ID, documents: [] })),
		interruptVoice: vi.fn(async () => sampleChat),
		startTurn: vi.fn(async () => sampleChat),
		turnProgress: vi.fn(() => ({ id: REQ_ID, reply: "partial" })),
		stopTurn: vi.fn(async () => sampleChat),
		previewContext: vi.fn(async () => []),
		updateContext: vi.fn(async () => sampleChat),
		editMetadata: vi.fn(async () => sampleChat),
		uploadFile: vi.fn(async () => sampleFile),
		readPdfText: vi.fn(async () => ({
			file: sampleFile,
			page: 1,
			text: "ocr",
		})),
		updateFile: vi.fn(async () => sampleFile),
		deleteFile: vi.fn(async () => undefined),
		fileUses: vi.fn(async () => [{ id: CHAT_ID, title: "Sample" }]),
		streamTurn: vi.fn(async (id, req, res) => {
			const chat = await service.get(id);
			broker.attach(chat, req, res);
		}),
		streamSubscriberCount: (id?: string) => broker.subscriberCount(id),
	};
	return { service, broker, sampleChat, sampleFile };
}

async function startServer(getService: () => ChatService | undefined) {
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		void handleChatApi(getService(), url.pathname, req, res);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return { server, base: `http://127.0.0.1:${port}` };
}

async function stopServer(server: Server | undefined) {
	if (!server) return;
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe("handleChatApi & handleChatFiles HTTP contract", () => {
	let server: Server | undefined;
	let base = "";
	let currentService: ChatService | undefined;
	let mockBundle: ReturnType<typeof createMockService>;

	beforeEach(async () => {
		offerVoiceMock.mockReset();
		voiceWorkerPortMock.mockReset();
		voiceWorkerPortMock.mockReturnValue(8766);
		mockBundle = createMockService();
		currentService = mockBundle.service as unknown as ChatService;
		const started = await startServer(() => currentService);
		server = started.server;
		base = started.base;
	});

	afterEach(async () => {
		mockBundle.broker.closeAll();
		await stopServer(server);
		server = undefined;
	});

	it("handles GET /api/chat, research/status, unconfigured service (503 vs 404), and sanitizes unhandled errors", async () => {
		// Configured GET /api/chat slices ?q= to 240 chars & sets Cache-Control: no-store
		const longQ = "q".repeat(300);
		const res = await fetch(`${base}/api/chat?q=${longQ}`);
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("no-store");
		const data = (await res.json()) as Record<string, unknown>;
		expect(data).toMatchObject({
			enabled: true,
			searchEnabled: true,
			filesEnabled: true,
			contextEnabled: true,
			voiceEnabled: true,
			reasoningEnabled: true,
			ocrEnabled: true,
		});
		expect(mockBundle.service.list).toHaveBeenCalledWith("q".repeat(240));

		// Research status (backwards-compatible alias returning { mullvad, status, configured, checkedAt })
		const rStatus = await fetch(`${base}/api/chat/research/status`);
		expect(rStatus.status).toBe(200);
		expect(await rStatus.json()).toMatchObject({
			mullvad: true,
			status: "verified",
			configured: true,
			checkedAt: expect.any(Number),
		});
		expect(
			(await fetch(`${base}/api/chat/research/status`, { method: "POST" }))
				.status,
		).toBe(404);

		// Unhandled error -> 500 sanitized
		mockBundle.service.get.mockRejectedValueOnce(
			new Error("secret stack /etc/shadow"),
		);
		const errRes = await fetch(`${base}/api/chat/${CHAT_ID}`);
		expect(errRes.status).toBe(500);
		expect(await errRes.json()).toEqual({
			message: "Chat could not complete this request.",
		});

		// Unconfigured service
		currentService = undefined;
		voiceWorkerPortMock.mockReturnValue(undefined);
		const unconf = await fetch(`${base}/api/chat`);
		expect(unconf.status).toBe(200);
		expect(await unconf.json()).toEqual({
			enabled: false,
			searchEnabled: false,
			filesEnabled: false,
			contextEnabled: false,
			voiceEnabled: false,
			models: [],
			reasoningEnabled: false,
			ocrEnabled: false,
			conversations: [],
		});
		expect(
			await fetch(`${base}/api/chat/research/status`).then((r) => r.json()),
		).toMatchObject({
			mullvad: false,
			status: "unconfigured",
			configured: false,
			checkedAt: expect.any(Number),
		});
		expect((await fetch(`${base}/api/chat`, { method: "POST" })).status).toBe(
			503,
		);
		expect((await fetch(`${base}/api/chat/${CHAT_ID}`)).status).toBe(503);
		expect((await fetch(`${base}/api/chat/unknown-path`)).status).toBe(404);
		expect((await fetch(`${base}/api/chat/files`)).status).toBe(404);
	});

	it("enforces header guards (403), legacy POST /api/chat/:id (404), invalid IDs (404), and 405 methods", async () => {
		// Missing X-Conduit-Chat or non-JSON Content-Type -> 403
		expect(
			(
				await fetch(`${base}/api/chat`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: "{}",
				})
			).status,
		).toBe(403);
		expect(
			(
				await fetch(`${base}/api/chat`, {
					method: "POST",
					headers: { "X-Conduit-Chat": "1", "Content-Type": "text/plain" },
					body: "{}",
				})
			).status,
		).toBe(403);
		expect(
			(await fetch(`${base}/api/chat/${CHAT_ID}`, { method: "DELETE" })).status,
		).toBe(403);

		// application/json; charset=utf-8 accepted
		const created = await fetch(`${base}/api/chat`, {
			method: "POST",
			headers: {
				"X-Conduit-Chat": "1",
				"Content-Type": "application/json; charset=utf-8",
			},
			body: "{}",
		});
		expect(created.status).toBe(201);

		// Legacy POST /api/chat/:id -> explicit 404 (not 405)
		const legacy = await fetch(`${base}/api/chat/${CHAT_ID}`, {
			method: "POST",
			headers: JSON_HEADERS,
			body: JSON.stringify({ text: "hi" }),
		});
		expect(legacy.status).toBe(404);

		// Invalid UUID or encoded slash -> 404
		expect((await fetch(`${base}/api/chat/not-a-uuid`)).status).toBe(404);
		expect((await fetch(`${base}/api/chat/${CHAT_ID}%2Fextra`)).status).toBe(
			404,
		);

		// 405 Method Not Allowed on registered routes
		const wrongMethods: Array<[string, string]> = [
			["DELETE", "/api/chat"],
			["PUT", `/api/chat/${CHAT_ID}`],
			["DELETE", `/api/chat/${CHAT_ID}/turns`],
			["GET", `/api/chat/${CHAT_ID}/turns/stop`],
			["POST", `/api/chat/${CHAT_ID}/turns/stream`],
			["GET", `/api/chat/${CHAT_ID}/search`],
			["GET", `/api/chat/${CHAT_ID}/search/read`],
			["GET", `/api/chat/${CHAT_ID}/file-review`],
			["GET", `/api/chat/${CHAT_ID}/voice/offer`],
			["GET", `/api/chat/${CHAT_ID}/voice/interrupt`],
			["GET", `/api/chat/${CHAT_ID}/context/preview`],
			["GET", `/api/chat/${CHAT_ID}/context`],
			["GET", `/api/chat/${CHAT_ID}/metadata`],
		];
		for (const [method, path] of wrongMethods) {
			const r = await fetch(`${base}${path}`, { method });
			expect(r.status, `${method} ${path}`).toBe(405);
		}
	});

	it("validates JSON schemas, unknown/prototype keys, body limits, and nested turn payloads", async () => {
		// Malformed JSON, array JSON, prototype keys, unknown keys -> 400
		for (const badBody of [
			"{bad",
			"[]",
			'{"__proto__":{}}',
			'{"constructor":{}}',
			'{"prototype":{}}',
			'{"extra":true}',
		]) {
			const r = await fetch(`${base}/api/chat`, {
				method: "POST",
				headers: JSON_HEADERS,
				body: badBody,
			});
			expect(r.status, `body=${badBody}`).toBe(400);
		}

		// POST /api/chat: branch + temporary mixed -> 400; valid branch -> 201
		expect(
			(
				await fetch(`${base}/api/chat`, {
					method: "POST",
					headers: JSON_HEADERS,
					body: JSON.stringify({
						branch: { id: CHAT_ID, through: 2 },
						temporary: true,
					}),
				})
			).status,
		).toBe(400);
		expect(
			(
				await fetch(`${base}/api/chat`, {
					method: "POST",
					headers: JSON_HEADERS,
					body: JSON.stringify({ branch: { id: "bad", through: 2 } }),
				})
			).status,
		).toBe(400);
		expect(
			(
				await fetch(`${base}/api/chat`, {
					method: "POST",
					headers: JSON_HEADERS,
					body: JSON.stringify({ branch: { id: CHAT_ID, through: 2 } }),
				})
			).status,
		).toBe(201);

		// POST /api/chat/:id/turns validation cases
		const invalidTurns: unknown[] = [
			{ requestId: "not-uuid", text: "hi" },
			{ requestId: REQ_ID }, // missing text
			{ requestId: REQ_ID, text: "hi", voice: false },
			{ requestId: REQ_ID, text: "hi", model: ".leading-dot" },
			{ requestId: REQ_ID, text: "hi", model: "has space" },
			{ requestId: REQ_ID, text: "hi", model: "a".repeat(97) },
			{ requestId: REQ_ID, retry: true, text: "extra" },
			{ requestId: REQ_ID, regenerate: true, model: "qwen3" },
			// Attachments bounds
			{
				requestId: REQ_ID,
				text: "hi",
				attachments: Array.from({ length: 5 }, (_, i) => ({
					name: `f${i}.txt`,
					text: "x",
				})),
			},
			{
				requestId: REQ_ID,
				text: "hi",
				attachments: [{ name: "bad\nname.txt", text: "x" }],
			},
			{
				requestId: REQ_ID,
				text: "hi",
				attachments: [{ name: "a.txt", text: "null\0byte" }],
			},
			{
				requestId: REQ_ID,
				text: "hi",
				attachments: [{ name: "big.txt", text: "é".repeat(8001) }],
			},
			// Files bounds
			{
				requestId: REQ_ID,
				text: "hi",
				files: [{ id: FILE_ID }, { id: FILE_ID }],
			},
			{
				requestId: REQ_ID,
				text: "hi",
				files: [{ id: FILE_ID, pages: [] }],
			},
			{
				requestId: REQ_ID,
				text: "hi",
				files: [{ id: FILE_ID, pages: [0] }],
			},
			{
				requestId: REQ_ID,
				text: "hi",
				files: [{ id: FILE_ID, pages: [201] }],
			},
			// documentApproval bounds
			{
				requestId: REQ_ID,
				text: "hi",
				documentApproval: {
					reviewId: REVIEW_ID,
					documents: [
						{
							id: FILE_ID,
							pages: [
								{ page: 1, excerpt: "a" },
								{ page: 1, excerpt: "dup" },
							],
						},
					],
				},
			},
			{
				requestId: REQ_ID,
				text: "hi",
				documentApproval: {
					reviewId: REVIEW_ID,
					documents: [{ id: FILE_ID, pages: [{ page: 1, excerpt: "   " }] }],
				},
			},
		];
		for (const payload of invalidTurns) {
			const r = await fetch(`${base}/api/chat/${CHAT_ID}/turns`, {
				method: "POST",
				headers: JSON_HEADERS,
				body: JSON.stringify(payload),
			});
			expect(r.status, JSON.stringify(payload)).toBe(400);
		}

		// Oversized turn JSON body (> 256 KB) is rejected before reaching service.startTurn
		mockBundle.service.startTurn.mockClear();
		const tooBigResult = await fetch(`${base}/api/chat/${CHAT_ID}/turns`, {
			method: "POST",
			headers: JSON_HEADERS,
			body: JSON.stringify({ requestId: REQ_ID, text: "x".repeat(270_000) }),
		})
			.then((r) => r.status)
			.catch(() => "aborted");
		expect([400, "aborted"]).toContain(tooBigResult);
		expect(mockBundle.service.startTurn).not.toHaveBeenCalled();

		// Valid turn with model pattern & documentApproval -> 202
		const okTurn = await fetch(`${base}/api/chat/${CHAT_ID}/turns`, {
			method: "POST",
			headers: JSON_HEADERS,
			body: JSON.stringify({
				requestId: REQ_ID,
				text: "hello",
				model: "qwen3/4b._-1",
				documentApproval: {
					reviewId: REVIEW_ID,
					documents: [
						{ id: FILE_ID, pages: [{ page: 1, excerpt: "ok" }] },
						{ id: FILE_ID_2, pages: [{ page: 2, excerpt: "ok2" }] },
					],
				},
			}),
		});
		expect(okTurn.status).toBe(202);

		// Other route validations: search/read, voice/offer, voice/interrupt, metadata, context
		expect(
			(
				await fetch(`${base}/api/chat/${CHAT_ID}/search/read`, {
					method: "POST",
					headers: JSON_HEADERS,
					body: JSON.stringify({ searchId: "s1", index: 5 }),
				})
			).status,
		).toBe(400);
		expect(
			(
				await fetch(`${base}/api/chat/${CHAT_ID}/voice/offer`, {
					method: "POST",
					headers: JSON_HEADERS,
					body: JSON.stringify({ sdp: "not-sdp" }),
				})
			).status,
		).toBe(400);
		offerVoiceMock.mockResolvedValueOnce({ sdp: "v=0\r\n", type: "answer" });
		const voiceOk = await fetch(`${base}/api/chat/${CHAT_ID}/voice/offer`, {
			method: "POST",
			headers: JSON_HEADERS,
			body: JSON.stringify({ sdp: "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n" }),
		});
		expect(voiceOk.status).toBe(200);

		offerVoiceMock.mockRejectedValueOnce(new ChatError(503, "Voice down"));
		expect(
			(
				await fetch(`${base}/api/chat/${CHAT_ID}/voice/offer`, {
					method: "POST",
					headers: JSON_HEADERS,
					body: JSON.stringify({ sdp: "v=0\r\n" }),
				})
			).status,
		).toBe(503);

		expect(
			(
				await fetch(`${base}/api/chat/${CHAT_ID}/voice/interrupt`, {
					method: "POST",
					headers: JSON_HEADERS,
					body: JSON.stringify({ requestId: REQ_ID, played: 64_001 }),
				})
			).status,
		).toBe(400);
		expect(
			(
				await fetch(`${base}/api/chat/${CHAT_ID}/metadata`, {
					method: "POST",
					headers: JSON_HEADERS,
					body: "{}",
				})
			).status,
		).toBe(400);
		expect(
			(
				await fetch(`${base}/api/chat/${CHAT_ID}/context`, {
					method: "POST",
					headers: JSON_HEADERS,
					body: JSON.stringify({ index: 0, change: "bogus", revision: 1 }),
				})
			).status,
		).toBe(400);
	});

	it("handles all file-http routes, headers, RFC 5987 Content-Disposition, 413/415, and mutations", async () => {
		// GET /api/chat/files
		const listRes = await fetch(
			`${base}/api/chat/files?q=${"a".repeat(200)}&scope=all`,
		);
		expect(listRes.status).toBe(200);
		expect(mockBundle.service.files.list).toHaveBeenCalledWith(
			"a".repeat(160),
			undefined,
			true,
		);

		// GET /api/chat/:chatId/files -> 403 on temporary chat, 200 on saved chat
		mockBundle.service.get.mockResolvedValueOnce({
			...mockBundle.sampleChat,
			temporary: true,
		});
		expect((await fetch(`${base}/api/chat/${CHAT_ID}/files`)).status).toBe(403);
		expect((await fetch(`${base}/api/chat/${CHAT_ID}/files`)).status).toBe(200);

		// GET /api/chat/files/:id
		const det = await fetch(`${base}/api/chat/files/${FILE_ID}`);
		expect(det.status).toBe(200);
		expect(await det.json()).toEqual({
			file: mockBundle.sampleFile,
			uses: [{ id: CHAT_ID, title: "Sample" }],
		});

		// Download headers & RFC 5987 encoding (' -> %27)
		const dl = await fetch(`${base}/api/chat/files/${FILE_ID}/download`);
		expect(dl.status).toBe(200);
		expect(dl.headers.get("content-type")).toBe("application/pdf");
		expect(dl.headers.get("cache-control")).toBe("no-store");
		expect(dl.headers.get("x-content-type-options")).toBe("nosniff");
		const cd = dl.headers.get("content-disposition") ?? "";
		const prefix = "attachment; filename=\"document.pdf\"; filename*=UTF-8''";
		expect(cd.startsWith(prefix)).toBe(true);
		const encodedName = cd.slice(prefix.length);
		expect(encodedName).toContain("%27");
		expect(encodedName).not.toContain("'");

		// Page PNG headers
		const pg = await fetch(`${base}/api/chat/files/${FILE_ID}/page/1`);
		expect(pg.status).toBe(200);
		expect(pg.headers.get("content-type")).toBe("image/png");
		expect(pg.headers.get("cache-control")).toBe("no-store");
		expect(pg.headers.get("x-content-type-options")).toBe("nosniff");

		// Unknown GET file subpath -> 404
		expect(
			(await fetch(`${base}/api/chat/files/${FILE_ID}/unknown`)).status,
		).toBe(404);

		// Mutation without header -> 403; unsupported file verb -> 405
		expect(
			(await fetch(`${base}/api/chat/files/${FILE_ID}`, { method: "DELETE" }))
				.status,
		).toBe(403);
		expect(
			(
				await fetch(`${base}/api/chat/files/${FILE_ID}`, {
					method: "PUT",
					headers: { "X-Conduit-Chat": "1" },
				})
			).status,
		).toBe(405);

		// Upload PDF: 415 non-PDF, 413 Content-Length > 10MB, 201 valid
		expect(
			(
				await fetch(`${base}/api/chat/${CHAT_ID}/files`, {
					method: "POST",
					headers: { "X-Conduit-Chat": "1", "Content-Type": "text/plain" },
					body: "hi",
				})
			).status,
		).toBe(415);

		// Send raw HTTP request with spoofed Content-Length > 10MB for 413 check
		const tooLargeStatus = await new Promise<number>((resolve, reject) => {
			import("node:http").then(({ request }) => {
				const req = request(
					`${base}/api/chat/${CHAT_ID}/files`,
					{
						method: "POST",
						headers: {
							"X-Conduit-Chat": "1",
							"Content-Type": "application/pdf",
							"Content-Length": String(10 * 1024 * 1024 + 1),
						},
					},
					(res) => {
						res.resume();
						resolve(res.statusCode ?? 0);
					},
				);
				req.on("error", reject);
				req.end();
			});
		});
		expect(tooLargeStatus).toBe(413);

		const up = await fetch(
			`${base}/api/chat/${CHAT_ID}/files?name=budget.pdf`,
			{
				method: "POST",
				headers: {
					"X-Conduit-Chat": "1",
					"Content-Type": "application/pdf; charset=binary",
				},
				body: "%PDF-1.7",
			},
		);
		expect(up.status).toBe(201);
		expect(mockBundle.service.uploadFile).toHaveBeenCalledWith(
			CHAT_ID,
			"budget.pdf",
			expect.any(Buffer),
		);

		// POST /api/chat/files/:id: 415, 400 (blank/too-long/extra), 200
		expect(
			(
				await fetch(`${base}/api/chat/files/${FILE_ID}`, {
					method: "POST",
					headers: { "X-Conduit-Chat": "1", "Content-Type": "text/plain" },
					body: "{}",
				})
			).status,
		).toBe(415);
		expect(
			(
				await fetch(`${base}/api/chat/files/${FILE_ID}`, {
					method: "POST",
					headers: JSON_HEADERS,
					body: JSON.stringify({ name: "   " }),
				})
			).status,
		).toBe(400);
		expect(
			(
				await fetch(`${base}/api/chat/files/${FILE_ID}`, {
					method: "POST",
					headers: JSON_HEADERS,
					body: JSON.stringify({ name: "ok.pdf", extra: 1 }),
				})
			).status,
		).toBe(400);
		expect(
			(
				await fetch(`${base}/api/chat/files/${FILE_ID}`, {
					method: "POST",
					headers: JSON_HEADERS,
					body: JSON.stringify({ name: "ok.pdf", saved: true }),
				})
			).status,
		).toBe(200);

		// POST /api/chat/files/:id/page/:page/text
		expect(
			(
				await fetch(
					`${base}/api/chat/files/${FILE_ID}/page/1/text?chat=bad-uuid`,
					{ method: "POST", headers: { "X-Conduit-Chat": "1" } },
				)
			).status,
		).toBe(400);
		expect(
			(
				await fetch(
					`${base}/api/chat/files/${FILE_ID}/page/2/text?chat=${CHAT_ID}`,
					{ method: "POST", headers: { "X-Conduit-Chat": "1" } },
				)
			).status,
		).toBe(200);
		expect(mockBundle.service.readPdfText).toHaveBeenCalledWith(
			FILE_ID,
			2,
			CHAT_ID,
		);

		// DELETE /api/chat/files/:id forwards removeExcerpts
		expect(
			(
				await fetch(`${base}/api/chat/files/${FILE_ID}?removeExcerpts=1`, {
					method: "DELETE",
					headers: { "X-Conduit-Chat": "1" },
				})
			).status,
		).toBe(200);
		expect(mockBundle.service.deleteFile).toHaveBeenLastCalledWith(
			FILE_ID,
			true,
		);
		expect(
			(
				await fetch(`${base}/api/chat/files/${FILE_ID}`, {
					method: "DELETE",
					headers: { "X-Conduit-Chat": "1" },
				})
			).status,
		).toBe(200);
		expect(mockBundle.service.deleteFile).toHaveBeenLastCalledWith(
			FILE_ID,
			false,
		);
	});

	it("streams SSE headers, reconnects mid-turn without duplicating text, emits terminal on late connect, and cleans up on abort", async () => {
		const activeChat: ChatConversation = {
			...mockBundle.sampleChat,
			turn: {
				id: REQ_ID,
				status: "running",
				prompt: { role: "user", text: "hi" },
				reply: "He",
			},
		};
		mockBundle.service.get.mockResolvedValue(activeChat);

		// Client A connects mid-turn, verifies headers & snapshot, then aborts
		const ac1 = new AbortController();
		const res1 = await fetch(`${base}/api/chat/${CHAT_ID}/turns/stream`, {
			signal: ac1.signal,
		});
		expect(res1.status).toBe(200);
		expect(res1.headers.get("content-type")).toBe(
			"text/event-stream; charset=utf-8",
		);
		expect(res1.headers.get("cache-control")).toBe(
			"no-cache, no-store, no-transform",
		);
		expect(res1.headers.get("x-accel-buffering")).toBe("no");
		expect(res1.headers.get("x-content-type-options")).toBe("nosniff");

		const reader1 = res1.body?.getReader();
		if (!reader1) throw new Error("expected body reader");
		const firstChunk = new TextDecoder().decode((await reader1.read()).value);
		expect(firstChunk).toContain("event: snapshot");
		expect(firstChunk).toContain('"reply":"He"');
		expect(mockBundle.service.streamSubscriberCount(CHAT_ID)).toBe(1);
		ac1.abort();
		await reader1.cancel().catch(() => undefined);

		// Wait for clean subscriber teardown
		for (let i = 0; i < 40; i++) {
			if (mockBundle.service.streamSubscriberCount(CHAT_ID) === 0) break;
			await new Promise((r) => setTimeout(r, 10));
		}
		expect(mockBundle.service.streamSubscriberCount(CHAT_ID)).toBe(0);

		// Progress advances before Client B reconnects
		if (activeChat.turn) activeChat.turn.reply = "Hello";
		const res2 = await fetch(`${base}/api/chat/${CHAT_ID}/turns/stream`);
		const reader2 = res2.body?.getReader();
		if (!reader2) throw new Error("expected body reader");
		const decoder = new TextDecoder();
		let buf = "";

		const snap = decoder.decode((await reader2.read()).value);
		buf += snap;
		expect(buf).toContain('"reply":"Hello"');

		// Emit delta & terminal
		mockBundle.broker.publishProgress(CHAT_ID, REQ_ID, "Hello world");
		const terminalChat: ChatConversation = {
			...mockBundle.sampleChat,
			messages: [
				{ role: "user", text: "hi" },
				{ role: "assistant", text: "Hello world" },
			],
		};
		mockBundle.broker.publishTerminal(CHAT_ID, REQ_ID, terminalChat);

		while (true) {
			const { done, value } = await reader2.read();
			if (done) break;
			buf += decoder.decode(value);
		}
		expect(buf).toContain("event: delta");
		expect(buf).toContain('"offset":5');
		expect(buf).toContain('"delta":" world"');
		expect(buf).toContain("event: done");
		expect(mockBundle.service.streamSubscriberCount(CHAT_ID)).toBe(0);

		// Late connect after completion immediately emits terminal done and closes
		mockBundle.service.get.mockResolvedValue(terminalChat);
		const late = await fetch(`${base}/api/chat/${CHAT_ID}/turns/stream`);
		const lateBody = await late.text();
		expect(lateBody).toContain("event: done");
		expect(mockBundle.service.streamSubscriberCount(CHAT_ID)).toBe(0);
	});

	it("accepts allowSecretsOnce & deleteFilesOnEnd on turns and returns 413 + Connection: close on oversized chunked PDF uploads (C4, H13, M11)", async () => {
		const turnRes = await fetch(`${base}/api/chat/${CHAT_ID}/turns`, {
			method: "POST",
			headers: JSON_HEADERS,
			body: JSON.stringify({
				requestId: REQ_ID,
				text: "Send once",
				allowSecretsOnce: true,
				deleteFilesOnEnd: true,
			}),
		});
		expect(turnRes.status).toBe(202);
		expect(mockBundle.service.startTurn).toHaveBeenCalledWith(
			CHAT_ID,
			expect.objectContaining({
				allowSecretsOnce: true,
				deleteFilesOnEnd: true,
			}),
		);

		// Retry with allowSecretsOnce is accepted
		const retryRes = await fetch(`${base}/api/chat/${CHAT_ID}/turns`, {
			method: "POST",
			headers: JSON_HEADERS,
			body: JSON.stringify({
				requestId: REQ_ID,
				retry: true,
				allowSecretsOnce: true,
			}),
		});
		expect(retryRes.status).toBe(202);

		// Oversized declared Content-Length returns 413 with Connection: close
		const tooLarge = await new Promise<{
			status: number;
			connection: string | undefined;
		}>((resolve, reject) => {
			const req = httpRequest(
				`${base}/api/chat/${CHAT_ID}/files`,
				{
					method: "POST",
					headers: {
						"X-Conduit-Chat": "1",
						"Content-Type": "application/pdf",
						"Content-Length": String(10 * 1024 * 1024 + 1),
					},
				},
				(res) => {
					res.resume();
					res.on("end", () =>
						resolve({
							status: res.statusCode ?? 0,
							connection: res.headers.connection,
						}),
					);
				},
			);
			req.on("error", reject);
			req.end();
		});
		expect(tooLarge.status).toBe(413);
		expect(tooLarge.connection?.toLowerCase()).toBe("close");

		// File autoDelete flag accepted by POST /api/chat/files/:id
		const updateRes = await fetch(`${base}/api/chat/files/${FILE_ID}`, {
			method: "POST",
			headers: JSON_HEADERS,
			body: JSON.stringify({ autoDelete: true }),
		});
		expect(updateRes.status).toBe(200);
		expect(mockBundle.service.updateFile).toHaveBeenCalledWith(FILE_ID, {
			autoDelete: true,
		});
	});
});
