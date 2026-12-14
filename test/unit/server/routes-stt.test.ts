import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleSttRoute } from "../../../src/lib/server/routes/stt.js";

function makeReq(
	method: string,
	options?: {
		headers?: Record<string, string>;
		chunks?: Buffer[];
	},
): IncomingMessage {
	const emitter = new EventEmitter() as IncomingMessage;
	emitter.method = method;
	emitter.headers = options?.headers ?? {};
	emitter.destroy = vi.fn().mockReturnValue(emitter);

	if (options?.chunks !== undefined) {
		queueMicrotask(() => {
			for (const chunk of options.chunks ?? []) {
				emitter.emit("data", chunk);
			}
			emitter.emit("end");
		});
	}
	return emitter;
}

interface CapturedRes {
	res: ServerResponse;
	status: number;
	headers: Record<string, string>;
	body: string;
	json: () => Record<string, unknown>;
}

function makeRes(): CapturedRes {
	const emitter = new EventEmitter();
	const state: CapturedRes = {
		res: null as unknown as ServerResponse,
		status: 0,
		headers: {},
		body: "",
		json: () => JSON.parse(state.body) as Record<string, unknown>,
	};
	const res = Object.assign(emitter, {
		destroyed: false,
		setHeader: vi.fn((k: string, v: string) => {
			state.headers[k] = v;
			return res;
		}),
		writeHead: vi.fn((code: number, hdrs?: Record<string, string>) => {
			state.status = code;
			if (hdrs) Object.assign(state.headers, hdrs);
			return res;
		}),
		end: vi.fn((chunk?: string | Buffer) => {
			if (chunk !== undefined) {
				state.body += Buffer.isBuffer(chunk) ? chunk.toString("utf-8") : chunk;
			}
			return res;
		}),
	}) as unknown as ServerResponse;
	state.res = res;
	return state;
}

describe("server/routes/stt", () => {
	const origSttUrl = process.env["CONDUIT_STT_URL"];
	const fetchMock = vi.fn();

	beforeEach(() => {
		delete process.env["CONDUIT_STT_URL"];
		fetchMock.mockReset();
		vi.stubGlobal("fetch", fetchMock);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		if (origSttUrl === undefined) {
			delete process.env["CONDUIT_STT_URL"];
		} else {
			process.env["CONDUIT_STT_URL"] = origSttUrl;
		}
	});

	it("returns false for non-matching paths and non-POST methods", async () => {
		const cap = makeRes();

		expect(await handleSttRoute("/api/other", makeReq("POST"), cap.res)).toBe(
			false,
		);
		expect(await handleSttRoute("/api/stt", makeReq("GET"), cap.res)).toBe(
			false,
		);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	const VALID_HEADERS = {
		"x-conduit-local-dictation": "1",
		"content-type": "audio/webm",
	};

	it("returns 403 when x-conduit-local-dictation header is missing and 415 for non-audio Content-Type", async () => {
		const capNoHdr = makeRes();
		await handleSttRoute(
			"/api/stt",
			makeReq("POST", {
				headers: { "content-type": "audio/webm" },
				chunks: [Buffer.from("audio-bytes")],
			}),
			capNoHdr.res,
		);
		expect(capNoHdr.status).toBe(403);
		expect(capNoHdr.json()).toEqual({
			error: expect.objectContaining({ code: "FORBIDDEN" }),
		});

		const capWrongMime = makeRes();
		await handleSttRoute(
			"/api/stt",
			makeReq("POST", {
				headers: {
					"x-conduit-local-dictation": "1",
					"content-type": "application/json",
				},
				chunks: [Buffer.from("{}")],
			}),
			capWrongMime.res,
		);
		expect(capWrongMime.status).toBe(415);
		expect(capWrongMime.json()).toEqual({
			error: expect.objectContaining({ code: "UNSUPPORTED_MEDIA_TYPE" }),
		});
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("rejects non-loopback, credentialed, and non-HTTP upstream URLs (SSRF guard)", async () => {
		const blockedUrls = [
			"http://169.254.169.254/latest/meta-data",
			"https://evil.example.com/inference",
			"http://user:pass@127.0.0.1:8178/inference",
			"file:///etc/passwd",
		];

		for (const url of blockedUrls) {
			process.env["CONDUIT_STT_URL"] = url;
			const cap = makeRes();
			const handled = await handleSttRoute(
				"/api/stt",
				makeReq("POST", {
					headers: VALID_HEADERS,
					chunks: [Buffer.from("audio-bytes")],
				}),
				cap.res,
			);
			expect(handled).toBe(true);
			expect(cap.status).toBe(503);
			expect(cap.json()).toEqual({
				error: {
					code: "STT_UNAVAILABLE",
					message: "Local dictation is unavailable.",
				},
			});
		}
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("returns 400 BAD_REQUEST for an empty audio body", async () => {
		const cap = makeRes();

		await handleSttRoute(
			"/api/stt",
			makeReq("POST", { headers: VALID_HEADERS, chunks: [] }),
			cap.res,
		);

		expect(cap.status).toBe(400);
		expect(cap.json()).toEqual({
			error: { code: "BAD_REQUEST", message: "Empty audio body" },
		});
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("returns 413 with Connection: close for payloads exceeding 8 MiB without forwarding to upstream", async () => {
		const cap = makeRes();
		const bigChunk = Buffer.alloc(8 * 1024 * 1024 + 1, 0x41);

		await handleSttRoute(
			"/api/stt",
			makeReq("POST", { headers: VALID_HEADERS, chunks: [bigChunk] }),
			cap.res,
		);

		expect(cap.status).toBe(413);
		expect(cap.headers["Connection"]).toBe("close");
		expect(cap.json()).toEqual({
			error: expect.objectContaining({ code: "PAYLOAD_TOO_LARGE" }),
		});

		const capDeclared = makeRes();
		await handleSttRoute(
			"/api/stt",
			makeReq("POST", {
				headers: {
					...VALID_HEADERS,
					"content-length": String(8 * 1024 * 1024 + 1),
				},
			}),
			capDeclared.res,
		);
		expect(capDeclared.status).toBe(413);
		expect(capDeclared.headers["Connection"]).toBe("close");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("enforces redirect: 'error' and maps upstream redirects or HTTP errors to 503", async () => {
		fetchMock.mockRejectedValueOnce(new TypeError("redirect mode is error"));
		const capRedirect = makeRes();
		await handleSttRoute(
			"/api/stt",
			makeReq("POST", {
				headers: VALID_HEADERS,
				chunks: [Buffer.from("wav-data")],
			}),
			capRedirect.res,
		);
		expect(capRedirect.status).toBe(503);
		expect(fetchMock).toHaveBeenCalledWith(
			expect.any(URL),
			expect.objectContaining({ redirect: "error", method: "POST" }),
		);

		fetchMock.mockResolvedValueOnce({
			ok: false,
			status: 500,
			json: vi.fn(),
		});
		const cap500 = makeRes();
		await handleSttRoute(
			"/api/stt",
			makeReq("POST", {
				headers: VALID_HEADERS,
				chunks: [Buffer.from("wav-data")],
			}),
			cap500.res,
		);
		expect(cap500.status).toBe(503);
	});

	it("normalizes localhost to 127.0.0.1 and returns trimmed transcription JSON on success", async () => {
		process.env["CONDUIT_STT_URL"] = "http://localhost:8178/inference";
		fetchMock.mockResolvedValueOnce({
			ok: true,
			status: 200,
			json: vi.fn().mockResolvedValue({ text: "  hello world  " }),
		});
		const cap = makeRes();

		const handled = await handleSttRoute(
			"/api/stt",
			makeReq("POST", {
				headers: {
					"x-conduit-local-dictation": "1",
					"content-type": "audio/mp4; codecs=mp4a",
				},
				chunks: [Buffer.from("m4a-bytes")],
			}),
			cap.res,
		);

		expect(handled).toBe(true);
		expect(cap.status).toBe(200);
		expect(cap.headers["Cache-Control"]).toBe("no-store");
		expect(cap.json()).toEqual({ text: "hello world" });

		const [calledUrl, calledInit] = fetchMock.mock.calls[0] as [
			URL,
			RequestInit,
		];
		expect(calledUrl.href).toBe("http://127.0.0.1:8178/inference");
		expect(calledInit.redirect).toBe("error");
		const form = calledInit.body as FormData;
		const file = form.get("file") as File;
		expect(file.name).toBe("audio.m4a");
		expect(form.get("response_format")).toBe("json");
	});
});
