import { describe, expect, it, vi } from "vitest";
import {
	ChatApiError,
	chatRequest,
	openChatTurnStream,
} from "../../../src/lib/frontend/utils/chat-api.js";

describe("chatRequest", () => {
	it("sets X-Conduit-Chat header and omits Content-Type on GET", async () => {
		const fetchImpl = vi.fn(
			async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
		) as unknown as typeof fetch;

		const res = await chatRequest<{ ok: boolean }>("/test", { fetchImpl });
		expect(res).toEqual({ ok: true });
		expect(fetchImpl).toHaveBeenCalledWith(
			"/api/chat/test",
			expect.objectContaining({
				method: "GET",
				headers: { "X-Conduit-Chat": "1" },
			}),
		);
	});

	it("includes Content-Type: application/json when body is supplied", async () => {
		const fetchImpl = vi.fn(
			async () => new Response(JSON.stringify({ id: "1" }), { status: 201 }),
		) as unknown as typeof fetch;

		await chatRequest("", {
			method: "POST",
			body: { temporary: true },
			fetchImpl,
		});
		expect(fetchImpl).toHaveBeenCalledWith(
			"/api/chat",
			expect.objectContaining({
				method: "POST",
				headers: {
					"X-Conduit-Chat": "1",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ temporary: true }),
			}),
		);
	});

	it("invokes onUnauthorized and throws ChatApiError(401) on 401", async () => {
		const onUnauthorized = vi.fn();
		const fetchImpl = vi.fn(
			async () =>
				new Response(JSON.stringify({ error: { code: "AUTH_REQUIRED" } }), {
					status: 401,
				}),
		) as unknown as typeof fetch;

		await expect(
			chatRequest("/abc", { fetchImpl, onUnauthorized }),
		).rejects.toMatchObject({
			status: 401,
			code: "AUTH_REQUIRED",
		});
		expect(onUnauthorized).toHaveBeenCalledTimes(1);
	});

	it("extracts messages from both chat { message } and router { error: { code, message } } payloads", async () => {
		const fetchChatErr = vi.fn(
			async () =>
				new Response(JSON.stringify({ message: "Chat busy" }), { status: 429 }),
		) as unknown as typeof fetch;
		await expect(chatRequest("", { fetchImpl: fetchChatErr })).rejects.toThrow(
			new ChatApiError(429, "Chat busy"),
		);

		const fetchRouterErr = vi.fn(
			async () =>
				new Response(
					JSON.stringify({
						error: { code: "FORBIDDEN", message: "No origin" },
					}),
					{ status: 403 },
				),
		) as unknown as typeof fetch;
		await expect(
			chatRequest("", { fetchImpl: fetchRouterErr }),
		).rejects.toMatchObject({
			status: 403,
			code: "FORBIDDEN",
			message: "No origin",
		});
	});
});

describe("openChatTurnStream", () => {
	class FakeEventSource extends EventTarget {
		static instances: FakeEventSource[] = [];
		url: string;
		closed = false;
		onerror: ((ev: Event) => void) | null = null;
		constructor(url: string) {
			super();
			this.url = url;
			FakeEventSource.instances.push(this);
		}
		close() {
			this.closed = true;
		}
	}

	it("dispatches snapshot, delta, terminal events and closes idempotently", () => {
		FakeEventSource.instances = [];
		const onSnapshot = vi.fn();
		const onDelta = vi.fn();
		const onTerminal = vi.fn();
		const onMalformed = vi.fn();
		const onError = vi.fn();

		const handle = openChatTurnStream(
			"chat-1",
			{ onSnapshot, onDelta, onTerminal, onMalformed, onError },
			FakeEventSource as unknown as typeof EventSource,
		);
		expect(handle).not.toBeNull();
		const es = FakeEventSource.instances[0];
		expect(es?.url).toBe("/api/chat/chat-1/turns/stream");

		es?.dispatchEvent(
			new MessageEvent("snapshot", {
				data: JSON.stringify({
					turn: { id: "t1", status: "running", reply: "Hi" },
				}),
			}),
		);
		expect(onSnapshot).toHaveBeenCalledWith({
			turn: { id: "t1", status: "running", reply: "Hi" },
		});

		es?.dispatchEvent(
			new MessageEvent("delta", {
				data: JSON.stringify({ id: "t1", offset: 2, delta: "!" }),
			}),
		);
		expect(onDelta).toHaveBeenCalledWith({ id: "t1", offset: 2, delta: "!" });

		es?.dispatchEvent(
			new MessageEvent("done", {
				data: JSON.stringify({ chat: { id: "chat-1" } }),
			}),
		);
		expect(es?.closed).toBe(true);
		expect(onTerminal).toHaveBeenCalledWith("done", { chat: { id: "chat-1" } });

		// Subsequent error after close is ignored
		es?.onerror?.(new Event("error"));
		expect(onError).not.toHaveBeenCalled();
	});

	it("closes and reports onMalformed on invalid JSON", () => {
		FakeEventSource.instances = [];
		const onMalformed = vi.fn();
		openChatTurnStream(
			"chat-2",
			{
				onSnapshot: vi.fn(),
				onDelta: vi.fn(),
				onTerminal: vi.fn(),
				onMalformed,
				onError: vi.fn(),
			},
			FakeEventSource as unknown as typeof EventSource,
		);
		const es = FakeEventSource.instances[0];
		es?.dispatchEvent(new MessageEvent("delta", { data: "{broken" }));
		expect(es?.closed).toBe(true);
		expect(onMalformed).toHaveBeenCalledTimes(1);
	});
});
