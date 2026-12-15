import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	configuredChatEndpoint,
	configuredChatPorts,
	createConfiguredChat,
} from "../../../src/lib/chat/service.js";
import { NODECODE_MODEL_ID } from "../../../src/lib/nodecode.js";

describe("createConfiguredChat", () => {
	let directory: string;

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "conduit-chat-cfg-"));
		vi.stubEnv("CONDUIT_CHAT_NODECODE_API_KEY", "");
		vi.stubEnv("CONDUIT_CHAT_OPENCODE_URL", "");
		vi.stubEnv("CONDUIT_CHAT_OPENCODE_PASSWORD", "");
		vi.stubEnv("CONDUIT_CHAT_LOCAL_MODEL_PORT", "");
		vi.stubEnv("CONDUIT_CHAT_LOCAL_MODEL_ID", "");
		vi.stubEnv("CONDUIT_CHAT_LOCAL_MODEL_LABEL", "");
		vi.stubEnv("CONDUIT_CHAT_VOICE_PORT", "");
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(directory, { recursive: true, force: true });
	});

	it("returns undefined when no Chat model backend is configured", () => {
		expect(createConfiguredChat(directory, () => [])).toBeUndefined();
		expect(configuredChatEndpoint()).toBeUndefined();
		expect(configuredChatPorts()).toEqual([]);
	});

	it("enables Chat with CONDUIT_CHAT_NODECODE_API_KEY alone (no OpenCode required)", () => {
		vi.stubEnv("CONDUIT_CHAT_NODECODE_API_KEY", "nc_test_key");
		const service = createConfiguredChat(directory, () => [4096]);
		expect(service).toBeDefined();
		expect(service?.reasoningEnabled).toBe(true);
		expect(service?.models).toEqual([
			{ id: NODECODE_MODEL_ID, label: "Cyber v1", reasoning: true },
		]);
	});

	it("enables Chat with local model alone (no OpenCode or NodeCode key required)", () => {
		vi.stubEnv("CONDUIT_CHAT_LOCAL_MODEL_PORT", "8085");
		vi.stubEnv("CONDUIT_CHAT_LOCAL_MODEL_ID", "qwen3-4b");
		vi.stubEnv("CONDUIT_CHAT_LOCAL_MODEL_LABEL", "Qwen3 4B · Local");
		const service = createConfiguredChat(directory, () => [4096]);
		expect(service).toBeDefined();
		expect(service?.reasoningEnabled).toBe(false);
		expect(service?.models).toEqual([
			{
				id: "qwen3-4b",
				label: "Qwen3 4B · Local",
				reasoning: false,
				local: true,
			},
		]);
		expect(configuredChatPorts()).toEqual([8085]);
	});

	it("enables Chat with NodeCode key plus local model without OpenCode", () => {
		vi.stubEnv("CONDUIT_CHAT_NODECODE_API_KEY", "nc_test_key");
		vi.stubEnv("CONDUIT_CHAT_LOCAL_MODEL_PORT", "8085");
		vi.stubEnv("CONDUIT_CHAT_LOCAL_MODEL_ID", "qwen3-4b");
		const service = createConfiguredChat(directory, () => [4096]);
		expect(service?.models).toEqual([
			{ id: NODECODE_MODEL_ID, label: "Cyber v1", reasoning: true },
			{ id: "qwen3-4b", label: "qwen3-4b", reasoning: false, local: true },
		]);
	});

	it("enables Chat with dedicated OpenCode backend alone", () => {
		vi.stubEnv("CONDUIT_CHAT_OPENCODE_URL", "http://127.0.0.1:4197");
		vi.stubEnv("CONDUIT_CHAT_OPENCODE_PASSWORD", "secret");
		const service = createConfiguredChat(directory, () => [4096]);
		expect(service).toBeDefined();
		expect(service?.reasoningEnabled).toBe(false);
		expect(service?.models).toEqual([
			{ id: NODECODE_MODEL_ID, label: "Cyber v1", reasoning: false },
		]);
		expect(configuredChatPorts()).toEqual([4197]);
	});

	it("fails closed on partial or invalid OpenCode config", () => {
		vi.stubEnv("CONDUIT_CHAT_OPENCODE_URL", "http://127.0.0.1:4197");
		expect(() => createConfiguredChat(directory, () => [])).toThrow(
			/requires both/,
		);

		vi.stubEnv("CONDUIT_CHAT_OPENCODE_PASSWORD", "secret");
		vi.stubEnv("CONDUIT_CHAT_OPENCODE_URL", "http://192.0.2.1:4197");
		expect(() => createConfiguredChat(directory, () => [])).toThrow(
			/127\.0\.0\.1/,
		);

		vi.stubEnv("CONDUIT_CHAT_OPENCODE_URL", "http://127.0.0.1:4096");
		expect(() => createConfiguredChat(directory, () => [4096])).toThrow(
			/own OpenCode loopback port/,
		);
	});

	it("fails closed on partial, invalid, or colliding local model config", () => {
		vi.stubEnv("CONDUIT_CHAT_LOCAL_MODEL_PORT", "8085");
		expect(() => createConfiguredChat(directory, () => [])).toThrow(
			/requires both/,
		);

		vi.stubEnv("CONDUIT_CHAT_LOCAL_MODEL_ID", "qwen3-4b");
		expect(() => createConfiguredChat(directory, () => [8085])).toThrow(
			/assigned to Code/,
		);

		vi.stubEnv("CONDUIT_CHAT_OPENCODE_URL", "http://127.0.0.1:8085");
		vi.stubEnv("CONDUIT_CHAT_OPENCODE_PASSWORD", "secret");
		expect(() => createConfiguredChat(directory, () => [])).toThrow(
			/must differ from Chat OpenCode port/,
		);
	});

	it("collects OpenCode, local model, and voice ports in configuredChatPorts()", () => {
		vi.stubEnv("CONDUIT_CHAT_OPENCODE_URL", "http://127.0.0.1:4197");
		vi.stubEnv("CONDUIT_CHAT_OPENCODE_PASSWORD", "secret");
		vi.stubEnv("CONDUIT_CHAT_LOCAL_MODEL_PORT", "8085");
		vi.stubEnv("CONDUIT_CHAT_VOICE_PORT", "8971");
		expect(configuredChatPorts().sort((a, b) => a - b)).toEqual([
			4197, 8085, 8971,
		]);
	});

	it("supports configurable CONDUIT_CHAT_LOCAL_MAX_TOKENS with >1024 default and fails closed on invalid values (M12)", async () => {
		vi.stubEnv("CONDUIT_CHAT_LOCAL_MODEL_PORT", "8085");
		vi.stubEnv("CONDUIT_CHAT_LOCAL_MODEL_ID", "qwen3-4b");

		const fetchMock = vi.fn(
			async () =>
				new Response(
					'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
					{ headers: { "Content-Type": "text/event-stream" } },
				),
		);
		vi.stubGlobal("fetch", fetchMock);
		try {
			const { resolveConfiguredChatOptions } = await import(
				"../../../src/lib/chat/config.js"
			);
			// Default > 1024
			const defaultOpts = resolveConfiguredChatOptions(() => []);
			await defaultOpts?.generate(
				"hi",
				new AbortController().signal,
				() => undefined,
				undefined,
				"qwen3-4b",
			);
			const defaultBody = JSON.parse(
				String(
					(fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body,
				),
			) as { max_tokens?: number };
			expect(defaultBody.max_tokens).toBeGreaterThan(1024);

			// Custom env value
			vi.stubEnv("CONDUIT_CHAT_LOCAL_MAX_TOKENS", "2048");
			const customOpts = resolveConfiguredChatOptions(() => []);
			await customOpts?.generate(
				"hi",
				new AbortController().signal,
				() => undefined,
				undefined,
				"qwen3-4b",
			);
			const customBody = JSON.parse(
				String(
					(fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body,
				),
			) as { max_tokens?: number };
			expect(customBody.max_tokens).toBe(2048);

			// Invalid env value fails closed
			vi.stubEnv("CONDUIT_CHAT_LOCAL_MAX_TOKENS", "not-a-number");
			expect(() => resolveConfiguredChatOptions(() => [])).toThrow(
				/CONDUIT_CHAT_LOCAL_MAX_TOKENS/,
			);
			vi.stubEnv("CONDUIT_CHAT_LOCAL_MAX_TOKENS", "");

			// CONDUIT_CHAT_LOCAL_CONTEXT_BYTES defaults to 24_000 and validates integer bounds
			expect(resolveConfiguredChatOptions(() => [])?.localContextBytes).toBe(
				24_000,
			);
			vi.stubEnv("CONDUIT_CHAT_LOCAL_CONTEXT_BYTES", "16000");
			expect(resolveConfiguredChatOptions(() => [])?.localContextBytes).toBe(
				16_000,
			);
			vi.stubEnv("CONDUIT_CHAT_LOCAL_CONTEXT_BYTES", "500");
			expect(() => resolveConfiguredChatOptions(() => [])).toThrow(
				/CONDUIT_CHAT_LOCAL_CONTEXT_BYTES/,
			);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});
