import { describe, expect, it } from "vitest";
import {
	classifyProviderLocality,
	formatLocalityLabel,
	isHostedLocality,
} from "../../../src/lib/frontend/utils/provider-locality.js";

describe("classifyProviderLocality", () => {
	describe("local cloud-forwarding proxies -> proxy-hosted", () => {
		it("classifies CCS on 127.0.0.1:8317 as proxy-hosted", () => {
			expect(
				classifyProviderLocality({
					providerId: "ccs",
					providerName: "CCS",
					location: "loopback",
					endpointPort: 8317,
				}),
			).toBe("proxy-hosted");
		});

		it("classifies ccs-*, cliproxy*, and litellm* providers as proxy-hosted", () => {
			expect(
				classifyProviderLocality({
					providerId: "ccs-anthropic",
					location: "loopback",
				}),
			).toBe("proxy-hosted");
			expect(
				classifyProviderLocality({
					providerId: "cliproxyapi",
					location: "loopback",
				}),
			).toBe("proxy-hosted");
			expect(
				classifyProviderLocality({
					providerName: "LiteLLM Local Proxy",
					location: "loopback",
				}),
			).toBe("proxy-hosted");
		});

		it("classifies unknown loopback provider on port 8317 as proxy-hosted", () => {
			expect(
				classifyProviderLocality({
					providerId: "custom-local",
					location: "loopback",
					endpointPort: 8317,
				}),
			).toBe("proxy-hosted");
		});

		it("classifies unknown loopback provider matching detectedProxyPort as proxy-hosted", () => {
			expect(
				classifyProviderLocality({
					providerId: "custom-gateway",
					location: "loopback",
					endpointPort: 9400,
					detectedProxyPort: 9400,
				}),
			).toBe("proxy-hosted");
		});
	});

	describe("known cloud providers", () => {
		it.each([
			"anthropic",
			"openai",
			"google",
			"gemini",
			"vertex",
			"google-vertex",
			"bedrock",
			"amazon-bedrock",
			"azure",
			"mistral",
			"groq",
			"deepseek",
			"xai",
			"openrouter",
			"nodecode",
			"opencode",
			"opencode-go",
			"github-copilot",
			"copilot",
			"together",
			"togetherai",
			"fireworks",
			"perplexity",
			"cohere",
			"cerebras",
			"sambanova",
		])("classifies %s on network as hosted", (providerId) => {
			expect(
				classifyProviderLocality({
					providerId,
					location: "network",
				}),
			).toBe("hosted");
		});

		it("classifies known cloud provider on loopback as proxy-hosted", () => {
			expect(
				classifyProviderLocality({
					providerId: "anthropic",
					location: "loopback",
					endpointPort: 4000,
				}),
			).toBe("proxy-hosted");
			expect(
				classifyProviderLocality({
					providerName: "Amazon Bedrock",
					location: "loopback",
				}),
			).toBe("proxy-hosted");
		});
	});

	describe("proprietary cloud models behind loopback proxies", () => {
		it.each([
			"claude-sonnet-4-20250514",
			"anthropic/claude-3-7-sonnet",
			"gpt-4o",
			"gpt-5-preview",
			"o1-mini",
			"o3-pro",
			"o4-mini",
			"gemini-2.5-pro",
			"grok-3",
			"cyber-1",
		])("classifies loopback provider serving proprietary model %s as proxy-hosted", (modelId) => {
			expect(
				classifyProviderLocality({
					providerId: "my-local-gateway",
					location: "loopback",
					endpointPort: 11434,
					modelId,
				}),
			).toBe("proxy-hosted");
		});

		it("never misclassifies ollama forwarding claude-* as local", () => {
			expect(
				classifyProviderLocality({
					providerId: "ollama",
					location: "loopback",
					modelId: "claude-sonnet-4",
				}),
			).toBe("proxy-hosted");
		});
	});

	describe("known local runtimes -> local", () => {
		it.each([
			{ providerId: "ollama", modelId: "qwen2.5-coder:32b" },
			{ providerId: "lmstudio", modelId: "deepseek-r1-distill-qwen-14b" },
			{ providerName: "LM Studio", modelId: "llama-3.3-70b" },
			{ providerId: "llamacpp", modelId: "codestral-22b" },
			{ providerId: "llama.cpp", modelId: "mistral-nemo" },
			{ providerId: "llama-cpp", modelId: "qwen3-32b" },
			{ providerId: "vllm", modelId: "qwen2.5-72b-instruct" },
			{ providerId: "mlx", modelId: "mlx-community/Qwen2.5-Coder-32B" },
			{ providerId: "localai", modelId: "phi-4" },
			{ providerId: "koboldcpp", modelId: "gemma-3-27b" },
			{ providerId: "jan", modelId: "llama-3.2-3b" },
			{ providerId: "tabby", modelId: "starcoder2-7b" },
		])("classifies $providerId / $providerName as local", (input) => {
			expect(classifyProviderLocality(input)).toBe("local");
			expect(classifyProviderLocality({ ...input, location: "loopback" })).toBe(
				"local",
			);
		});

		it("classifies unknown loopback provider as proxy-hosted unless explicitLocal is true", () => {
			expect(
				classifyProviderLocality({
					providerId: "my-workstation-llm",
					location: "loopback",
					endpointPort: 8080,
					modelId: "qwen2.5-coder-32b",
				}),
			).toBe("proxy-hosted");
			expect(
				classifyProviderLocality({
					providerId: "my-workstation-llm",
					location: "loopback",
					endpointPort: 8080,
					modelId: "qwen2.5-coder-32b",
					explicitLocal: true,
				}),
			).toBe("local");
		});

		it("classifies local runtime configured over a remote network endpoint as hosted", () => {
			expect(
				classifyProviderLocality({
					providerId: "ollama",
					location: "network",
					modelId: "qwen2.5-coder:32b",
				}),
			).toBe("hosted");
		});
	});

	describe("fail-safe hosted default & helpers", () => {
		it("defaults unknown or empty inputs safely to hosted", () => {
			expect(classifyProviderLocality({})).toBe("hosted");
			expect(classifyProviderLocality({ providerId: "acme-ai" })).toBe(
				"hosted",
			);
			expect(
				classifyProviderLocality({
					providerId: "custom-endpoint",
					location: "network",
				}),
			).toBe("hosted");
		});

		it("isHostedLocality returns false only for local", () => {
			expect(isHostedLocality("local")).toBe(false);
			expect(isHostedLocality("hosted")).toBe(true);
			expect(isHostedLocality("proxy-hosted")).toBe(true);
		});

		it("formatLocalityLabel returns expected human-readable labels", () => {
			expect(formatLocalityLabel("local")).toBe("Local");
			expect(formatLocalityLabel("hosted")).toBe("Hosted");
			expect(formatLocalityLabel("proxy-hosted")).toBe("Hosted (Proxy)");
		});
	});
});
