import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ChatStreamError,
	streamNodeCode,
} from "../../../src/lib/chat/nodecode-stream.js";

afterEach(() => vi.unstubAllGlobals());

function provideStream(body: string) {
	vi.stubGlobal(
		"fetch",
		vi.fn(
			async () =>
				new Response(body, {
					headers: { "Content-Type": "text/event-stream" },
				}),
		),
	);
}

function provideChunks(chunks: string[]) {
	const encoder = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(encoder.encode(chunk));
			}
			controller.close();
		},
	});
	vi.stubGlobal(
		"fetch",
		vi.fn(
			async () =>
				new Response(stream, {
					headers: { "Content-Type": "text/event-stream" },
				}),
		),
	);
}

describe("streamNodeCode SSE frame parsing", () => {
	it("keeps a completed answer when the provider closes without a DONE sentinel", async () => {
		provideStream(
			[
				'data: {"choices":[{"delta":{"reasoning_content":"internal"}}]}',
				'data: {"choices":[{"delta":{"content":"One sentence."}}]}',
				'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
			].join("\n\n"),
		);
		const progress = vi.fn();
		await expect(
			streamNodeCode(
				"test-token",
				"synthetic",
				new AbortController().signal,
				progress,
			),
		).resolves.toBe("One sentence.");
		expect(progress.mock.calls).toEqual([["One sentence."]]);
	});

	it("distinguishes an interrupted provider stream from a complete answer and shows partial text", async () => {
		provideStream(
			'data: {"choices":[{"delta":{"content":"A partial answer."}}]}\n\n',
		);
		const progress = vi.fn();
		await expect(
			streamNodeCode("", "synthetic", new AbortController().signal, progress),
		).rejects.toThrow("disconnected before finishing");
		expect(progress).toHaveBeenCalledWith("A partial answer.");
	});

	it("handles CRLF, bare CR, LF, and CRLF split across chunk boundaries without spurious blank lines", async () => {
		provideChunks([
			'data: {"choices":[{"delta":\r',
			'\ndata: {"content":"Alpha"}}]}\r\n\r\n',
			'data: {"choices":[{"delta":{"content":" Beta"}}]}\r\r',
			"data: [DONE]\n\n",
		]);
		const progress = vi.fn();
		await expect(
			streamNodeCode(
				"test-token",
				"synthetic",
				new AbortController().signal,
				progress,
			),
		).resolves.toBe("Alpha Beta");
		expect(progress.mock.calls).toEqual([["Alpha"], ["Alpha Beta"]]);
	});

	it("joins multi-line data blocks with newline and strips at most one leading space after colon", async () => {
		provideStream(
			[
				'data: {"choices":[{"delta":{"content":',
				'data:   "  preserved"}}]}',
				"",
				"data: [DONE]",
				"",
			].join("\n"),
		);
		const progress = vi.fn();
		await expect(
			streamNodeCode(
				"test-token",
				"synthetic",
				new AbortController().signal,
				progress,
			),
		).resolves.toBe("  preserved");
		expect(progress).toHaveBeenCalledWith("  preserved");
	});

	it("strips a leading UTF-8 BOM and ignores comments, id, retry, event: message, and unknown fields", async () => {
		provideStream(
			[
				"\uFEFF: keepalive comment",
				"id: evt-1",
				"retry: 3000",
				"event: message",
				"custom-field: ignored",
				'data: {"choices":[{"delta":{"content":"Clean"}}]}',
				"",
				": another ping",
				"data: [DONE]",
				"",
			].join("\n"),
		);
		const progress = vi.fn();
		await expect(
			streamNodeCode(
				"test-token",
				"synthetic",
				new AbortController().signal,
				progress,
			),
		).resolves.toBe("Clean");
	});

	it("flushes a final [DONE] or finish_reason frame on EOF without trailing blank line", async () => {
		provideStream(
			'data: {"choices":[{"delta":{"content":"Final"}}]}\n\ndata: [DONE]',
		);
		await expect(
			streamNodeCode(
				"test-token",
				"synthetic",
				new AbortController().signal,
				vi.fn(),
			),
		).resolves.toBe("Final");
	});

	it("fails closed on event: error and JSON error frames without leaking upstream details while preserving partial text", async () => {
		provideStream(
			[
				'data: {"choices":[{"delta":{"content":"Partial"}}]}',
				"",
				"event: error",
				'data: {"message":"secret internal upstream stack"}',
				"",
			].join("\n"),
		);
		const progress = vi.fn();
		const err = await streamNodeCode(
			"test-token",
			"synthetic",
			new AbortController().signal,
			progress,
		).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(ChatStreamError);
		expect((err as Error).message).toContain("reported a stream error");
		expect((err as Error).message).not.toContain("secret internal");
		expect(progress).toHaveBeenCalledWith("Partial");

		provideStream(
			[
				'data: {"choices":[{"delta":{"content":"Before error"}}]}',
				"",
				'data: {"error":{"message":"top-secret-provider-error"}}',
				"",
			].join("\n"),
		);
		const progress2 = vi.fn();
		const err2 = await streamNodeCode(
			"test-token",
			"synthetic",
			new AbortController().signal,
			progress2,
		).catch((e: unknown) => e);
		expect(err2).toBeInstanceOf(ChatStreamError);
		expect((err2 as Error).message).toContain("reported a stream error");
		expect((err2 as Error).message).not.toContain("top-secret-provider-error");
		expect(progress2).toHaveBeenCalledWith("Before error");
	});

	it("fails closed on malformed JSON and invalid frame shapes while keeping partial text", async () => {
		const malformedCases = [
			"data: {bad json",
			"data: null",
			"data: 42",
			"data: []",
			'data: {"choices":"not-an-array"}',
			'data: {"choices":[123]}',
			'data: {"choices":[{"delta":"not-an-object"}]}',
			'data: {"choices":[{"delta":{"content":123}}]}',
		];

		for (const badFrame of malformedCases) {
			provideStream(
				[
					'data: {"choices":[{"delta":{"content":"So far"}}]}',
					"",
					badFrame,
					"",
				].join("\n"),
			);
			const progress = vi.fn();
			const err = await streamNodeCode(
				"test-token",
				"synthetic",
				new AbortController().signal,
				progress,
			).catch((e: unknown) => e);
			expect(err, `expected failure for ${badFrame}`).toBeInstanceOf(
				ChatStreamError,
			);
			expect((err as Error).message).toContain("unreadable update");
			expect(progress).toHaveBeenCalledWith("So far");
		}
	});

	it("accepts empty choices usage-only frames before DONE", async () => {
		provideStream(
			[
				'data: {"choices":[{"delta":{"content":"Answer"}}]}',
				'data: {"choices":[],"usage":{"total_tokens":10}}',
				"data: [DONE]",
			].join("\n\n"),
		);
		await expect(
			streamNodeCode(
				"test-token",
				"synthetic",
				new AbortController().signal,
				vi.fn(),
			),
		).resolves.toBe("Answer");
	});

	it("handles finish_reason length, content_filter, unexpected reasons, and empty stop", async () => {
		provideStream(
			'data: {"choices":[{"delta":{"content":"Cut off"},"finish_reason":"length"}]}\n\n',
		);
		await expect(
			streamNodeCode(
				"test-token",
				"synthetic",
				new AbortController().signal,
				vi.fn(),
			),
		).resolves.toBe("Cut off");

		provideStream(
			[
				'data: {"choices":[{"delta":{"content":"Start"}}]}',
				'data: {"choices":[{"delta":{},"finish_reason":"content_filter"}]}',
			].join("\n\n"),
		);
		await expect(
			streamNodeCode(
				"test-token",
				"synthetic",
				new AbortController().signal,
				vi.fn(),
			),
		).rejects.toThrow("content filtering");

		provideStream(
			'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
		);
		await expect(
			streamNodeCode(
				"test-token",
				"synthetic",
				new AbortController().signal,
				vi.fn(),
			),
		).rejects.toThrow("stopped the reply unexpectedly");

		provideStream(
			'data: {"choices":[{"delta":{"content":"   "},"finish_reason":"stop"}]}\n\n',
		);
		await expect(
			streamNodeCode(
				"test-token",
				"synthetic",
				new AbortController().signal,
				vi.fn(),
			),
		).rejects.toThrow("returned no answer text");
	});

	it("enforces the 256 KB per-frame cap while allowing >256 KB of small events in one chunk", async () => {
		provideStream(`data: ${"a".repeat(260_000)}\n\n`);
		await expect(
			streamNodeCode(
				"test-token",
				"synthetic",
				new AbortController().signal,
				vi.fn(),
			),
		).rejects.toThrow("oversized response frame");

		const manyDataLines = Array.from(
			{ length: 260 },
			() => `data: ${"x".repeat(1024)}`,
		).join("\n");
		provideStream(`${manyDataLines}\n\n`);
		await expect(
			streamNodeCode(
				"test-token",
				"synthetic",
				new AbortController().signal,
				vi.fn(),
			),
		).rejects.toThrow("oversized response frame");

		// Multiple small valid events totaling > 256 KB in a single chunk succeed.
		const singleEvent = `data: {"choices":[{"delta":{"content":"${"z".repeat(200)}"}}]}\n\n`;
		const bulkChunk = `${singleEvent.repeat(1_300)}data: [DONE]\n\n`;
		expect(Buffer.byteLength(bulkChunk)).toBeGreaterThan(256_000);
		provideChunks([bulkChunk]);
		const reply = await streamNodeCode(
			"test-token",
			"synthetic",
			new AbortController().signal,
			vi.fn(),
		);
		expect(reply.length).toBe(64_000);
	});

	it("reports truncated metadata on finish_reason=length and MAX_REPLY cap (M12)", async () => {
		provideStream(
			'data: {"choices":[{"delta":{"content":"Cut off"},"finish_reason":"length"}]}\n\n',
		);
		const lengthMeta = vi.fn();
		await streamNodeCode(
			"test-token",
			"synthetic",
			new AbortController().signal,
			vi.fn(),
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			lengthMeta,
		);
		expect(lengthMeta).toHaveBeenCalledWith({ truncated: true });

		provideStream(
			'data: {"choices":[{"delta":{"content":"Complete"},"finish_reason":"stop"}]}\n\n',
		);
		const stopMeta = vi.fn();
		await streamNodeCode(
			"test-token",
			"synthetic",
			new AbortController().signal,
			vi.fn(),
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			stopMeta,
		);
		expect(stopMeta).toHaveBeenCalledWith({ truncated: false });

		const singleEvent = `data: {"choices":[{"delta":{"content":"${"z".repeat(200)}"}}]}\n\n`;
		provideChunks([`${singleEvent.repeat(400)}data: [DONE]\n\n`]);
		const capMeta = vi.fn();
		await streamNodeCode(
			"test-token",
			"synthetic",
			new AbortController().signal,
			vi.fn(),
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			capMeta,
		);
		expect(capMeta).toHaveBeenCalledWith({ truncated: true });
	});

	it("retains the 50s pre-first-token deadline when reasoning === 'high' (M12)", async () => {
		vi.useFakeTimers();
		try {
			const encoder = new TextEncoder();
			let push!: (chunk: string) => void;
			let finish!: () => void;
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					push = (chunk) => controller.enqueue(encoder.encode(chunk));
					finish = () => controller.close();
				},
			});
			vi.stubGlobal(
				"fetch",
				vi.fn(
					async () =>
						new Response(stream, {
							headers: { "Content-Type": "text/event-stream" },
						}),
				),
			);

			const promise = streamNodeCode(
				"test-token",
				"complex question",
				new AbortController().signal,
				vi.fn(),
				"high",
			);

			// Advance 35 seconds (> 25s normal stall timeout, < 50s high-reasoning deadline)
			await vi.advanceTimersByTimeAsync(35_000);
			push(
				'data: {"choices":[{"delta":{"content":"Thoughtful answer"},"finish_reason":"stop"}]}\n\n',
			);
			finish();

			await expect(promise).resolves.toBe("Thoughtful answer");
		} finally {
			vi.useRealTimers();
		}
	});

	it("sends stream_options.include_usage, parses cached_tokens usage, and falls back when a local server rejects stream_options", async () => {
		// 1. Hosted stream returns trailing usage chunk with prompt_tokens_details.cached_tokens
		const fetchHosted = vi.fn(
			async () =>
				new Response(
					[
						'data: {"choices":[{"delta":{"content":"Cached answer"}}]}',
						'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
						'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":40,"total_tokens":1040,"prompt_tokens_details":{"cached_tokens":850}}}',
						"data: [DONE]",
					].join("\n\n"),
					{ headers: { "Content-Type": "text/event-stream" } },
				),
		);
		vi.stubGlobal("fetch", fetchHosted);
		const onMeta = vi.fn();
		const reply = await streamNodeCode(
			"test-token",
			"synthetic",
			new AbortController().signal,
			vi.fn(),
			undefined,
			undefined,
			undefined,
			undefined,
			[{ role: "user", content: "hi" }],
			onMeta,
		);
		expect(reply).toBe("Cached answer");
		const sentBody = JSON.parse(
			String(
				(fetchHosted.mock.calls[0] as unknown as [string, RequestInit])[1].body,
			),
		) as Record<string, unknown>;
		expect(sentBody["stream_options"]).toEqual({ include_usage: true });
		expect(sentBody["temperature"]).toBeUndefined();
		expect(onMeta).toHaveBeenCalledWith({
			truncated: false,
			usage: {
				promptTokens: 1000,
				completionTokens: 40,
				cachedTokens: 850,
				totalTokens: 1040,
			},
		});

		// 2. Local server rejecting stream_options with 400 triggers single clean retry without stream_options
		const fetchLocal = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({ error: "unknown field stream_options" }),
					{
						status: 400,
						headers: { "Content-Type": "application/json" },
					},
				),
			)
			.mockResolvedValueOnce(
				new Response(
					'data: {"choices":[{"delta":{"content":"Local OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
					{ headers: { "Content-Type": "text/event-stream" } },
				),
			);
		vi.stubGlobal("fetch", fetchLocal);
		const localReply = await streamNodeCode(
			"",
			"hi",
			new AbortController().signal,
			vi.fn(),
			undefined,
			"qwen3-local",
			"http://127.0.0.1:8085/v1/chat/completions",
			4096,
			[{ role: "user", content: "hi" }],
		);
		expect(localReply).toBe("Local OK");
		expect(fetchLocal).toHaveBeenCalledTimes(2);
		const retryBody = JSON.parse(
			String(
				(fetchLocal.mock.calls[1] as unknown as [string, RequestInit])[1].body,
			),
		) as Record<string, unknown>;
		expect(retryBody["stream_options"]).toBeUndefined();
		expect(retryBody["temperature"]).toBe(0.35);
	});

	it("retains the 50s pre-first-token watchdog for largeRequest > 24 KB even without high reasoning", async () => {
		vi.useFakeTimers();
		try {
			const encoder = new TextEncoder();
			let push!: (chunk: string) => void;
			let finish!: () => void;
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					push = (chunk) => controller.enqueue(encoder.encode(chunk));
					finish = () => controller.close();
				},
			});
			vi.stubGlobal(
				"fetch",
				vi.fn(
					async () =>
						new Response(stream, {
							headers: { "Content-Type": "text/event-stream" },
						}),
				),
			);

			const largeMessages = [
				{ role: "user" as const, content: "x".repeat(26_000) },
			];
			const promise = streamNodeCode(
				"",
				"ignored",
				new AbortController().signal,
				vi.fn(),
				undefined,
				"qwen3-local",
				"http://127.0.0.1:8085/v1/chat/completions",
				4096,
				largeMessages,
			);

			// Advance 35 seconds (> 25s standard stall, < 50s largeRequest pre-first-token deadline)
			await vi.advanceTimersByTimeAsync(35_000);
			push(
				'data: {"choices":[{"delta":{"content":"Prefill done"},"finish_reason":"stop"}]}\n\n',
			);
			finish();

			await expect(promise).resolves.toBe("Prefill done");
		} finally {
			vi.useRealTimers();
		}
	});
});
