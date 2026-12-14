import { describe, expect, it } from "vitest";
import { classifyProviderLocality } from "../../../src/lib/privacy/provider-locality.js";

describe("privacy/provider-locality (M4)", () => {
	it("defaults unknown loopback providers to proxy-hosted unless explicitLocal is true", () => {
		expect(
			classifyProviderLocality({
				providerId: "one-api",
				location: "loopback",
				endpointPort: 4000,
				modelId: "deepseek-chat",
			}),
		).toBe("proxy-hosted");

		expect(
			classifyProviderLocality({
				providerId: "my-local-llama-server",
				location: "loopback",
				endpointPort: 8080,
				modelId: "qwen2.5-coder-32b",
				explicitLocal: true,
			}),
		).toBe("local");
	});

	it("never lets explicitLocal override known cloud proxies or proprietary cloud models", () => {
		expect(
			classifyProviderLocality({
				providerId: "litellm-proxy",
				location: "loopback",
				endpointPort: 4000,
				explicitLocal: true,
			}),
		).toBe("proxy-hosted");

		expect(
			classifyProviderLocality({
				providerId: "custom-gateway",
				location: "loopback",
				endpointPort: 4000,
				modelId: "claude-sonnet-4",
				explicitLocal: true,
			}),
		).toBe("proxy-hosted");
	});

	it("keeps known local runtimes classified as local without explicitLocal", () => {
		for (const providerId of [
			"ollama",
			"lmstudio",
			"llamacpp",
			"vllm",
			"mlx",
		]) {
			expect(
				classifyProviderLocality({
					providerId,
					location: "loopback",
					modelId: "qwen3-32b",
				}),
			).toBe("local");
		}
	});
});
