// ─── Provider Locality Classifier ────────────────────────────────────────────
// Classifies whether an active LLM provider/model runs locally on the user's
// machine ("local"), routes through a local proxy to a cloud API
// ("proxy-hosted"), or talks directly to a hosted cloud API ("hosted").
//
// Fail-safe: unknown or ambiguous providers default to "hosted" (or
// "proxy-hosted" on loopback unless explicitly marked local) so privacy
// guardrails (such as outbound secret scanning) never silently disable.

export type ProviderLocality = "local" | "hosted" | "proxy-hosted";

export interface LocalityInput {
	providerId?: string;
	providerName?: string;
	location?: "loopback" | "network";
	endpointPort?: number;
	modelId?: string;
	detectedProxyPort?: number | null;
	/** Explicit user opt-in marking an unknown loopback provider as truly local. */
	explicitLocal?: boolean;
}

/** Default CLIProxyAPI / CCS loopback port. */
const DEFAULT_CCS_PROXY_PORT = 8317;

/** Known hosted cloud provider identifiers (normalized lowercase hyphenated). */
const KNOWN_CLOUD_PROVIDERS: ReadonlySet<string> = new Set([
	"anthropic",
	"openai",
	"google",
	"gemini",
	"vertex",
	"google-vertex",
	"bedrock",
	"amazon-bedrock",
	"azure",
	"azure-openai",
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
	"together-ai",
	"fireworks",
	"perplexity",
	"cohere",
	"cerebras",
	"sambanova",
]);

/** Known local inference runtime identifiers (normalized lowercase hyphenated). */
const KNOWN_LOCAL_RUNTIMES: ReadonlySet<string> = new Set([
	"ollama",
	"lmstudio",
	"lm-studio",
	"llamacpp",
	"llama.cpp",
	"llama-cpp",
	"vllm",
	"mlx",
	"localai",
	"koboldcpp",
	"jan",
	"tabby",
]);

function normalizeToken(value: string | undefined): string {
	return (value ?? "")
		.trim()
		.toLowerCase()
		.replace(/[\s_]+/g, "-");
}

function isProxyIdentifier(raw: string | undefined): boolean {
	const norm = normalizeToken(raw);
	if (!norm) return false;
	return (
		norm === "ccs" ||
		norm.startsWith("ccs-") ||
		norm.startsWith("cliproxy") ||
		norm.includes("cliproxy") ||
		norm.startsWith("litellm") ||
		norm.includes("litellm")
	);
}

function isKnownCloudProvider(raw: string | undefined): boolean {
	const norm = normalizeToken(raw);
	if (!norm) return false;
	return KNOWN_CLOUD_PROVIDERS.has(norm);
}

function isKnownLocalRuntime(raw: string | undefined): boolean {
	const norm = normalizeToken(raw);
	if (!norm) return false;
	return KNOWN_LOCAL_RUNTIMES.has(norm);
}

/**
 * Returns true if `modelId` matches a proprietary hosted cloud model family
 * (Claude, GPT-4/5, OpenAI o1/o3/o4, Gemini, Grok, Cyber) that cannot run
 * natively inside a local runtime.
 */
function isProprietaryCloudModel(modelId: string | undefined): boolean {
	const raw = (modelId ?? "").trim().toLowerCase();
	if (!raw) return false;
	// Strip optional "provider/" prefix (e.g. "anthropic/claude-sonnet-4")
	const bare = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
	return (
		bare === "claude" ||
		/^claude[-_.]/.test(bare) ||
		/^gpt-[45]/.test(bare) ||
		/^o[134](?:$|[-_.])/.test(bare) ||
		bare === "gemini" ||
		/^gemini[-_.]/.test(bare) ||
		bare === "grok" ||
		/^grok[-_.]/.test(bare) ||
		bare === "cyber" ||
		/^cyber[-_.]/.test(bare)
	);
}

/**
 * Classify whether a provider + model runs locally, via a local cloud proxy,
 * or on a hosted cloud endpoint.
 */
export function classifyProviderLocality(
	input: LocalityInput,
): ProviderLocality {
	const {
		providerId,
		providerName,
		location,
		endpointPort,
		modelId,
		detectedProxyPort,
		explicitLocal,
	} = input;

	// 1. Local cloud-forwarding proxies (CCS, CLIProxyAPI, LiteLLM, or loopback on proxy port)
	if (isProxyIdentifier(providerId) || isProxyIdentifier(providerName)) {
		return "proxy-hosted";
	}
	if (
		location === "loopback" &&
		endpointPort !== undefined &&
		(endpointPort === DEFAULT_CCS_PROXY_PORT ||
			(detectedProxyPort != null && endpointPort === detectedProxyPort))
	) {
		return "proxy-hosted";
	}

	// 2. Known cloud providers (loopback endpoint means forwarded through a local proxy)
	if (isKnownCloudProvider(providerId) || isKnownCloudProvider(providerName)) {
		return location === "loopback" ? "proxy-hosted" : "hosted";
	}

	// 3. Proprietary cloud model IDs — never misclassify a local proxy forwarding
	//    to Claude/GPT/Gemini/o-series/Grok/Cyber as local.
	if (isProprietaryCloudModel(modelId)) {
		if (location === "loopback") return "proxy-hosted";
		if (
			location !== "network" &&
			(isKnownLocalRuntime(providerId) || isKnownLocalRuntime(providerName))
		) {
			return "proxy-hosted";
		}
		return "hosted";
	}

	// 4. Known local runtimes (unless explicitly configured over a remote network URL)
	if (
		location !== "network" &&
		(isKnownLocalRuntime(providerId) || isKnownLocalRuntime(providerName))
	) {
		return "local";
	}

	// 5. Unknown loopback endpoints fail-safe to "proxy-hosted" unless the
	//    caller explicitly marked the provider local.
	if (location === "loopback") {
		return explicitLocal === true ? "local" : "proxy-hosted";
	}

	// 6. Fail-safe default for network, unknown, or unselected providers
	return "hosted";
}

/** Returns true when outbound prompts leave the local machine (directly or via proxy). */
export function isHostedLocality(locality: ProviderLocality): boolean {
	return locality !== "local";
}

/** Human-readable badge label for UI display. */
export function formatLocalityLabel(locality: ProviderLocality): string {
	switch (locality) {
		case "local":
			return "Local";
		case "hosted":
			return "Hosted";
		case "proxy-hosted":
			return "Hosted (Proxy)";
	}
}
