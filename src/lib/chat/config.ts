import { OpenCodeClient } from "../instance/opencode-client.js";
import { NODECODE_MODEL_ID, nodecodeModel } from "../nodecode.js";
import type { MullvadSearchService } from "../privacy/mullvad-search.js";
import {
	ChatStreamError,
	type CompletionMessage,
	streamNodeCode,
} from "./nodecode-stream.js";
import { type ChatSearch, createConfiguredSearch } from "./search.js";
import type { ChatModel, ChatReasoning, ChatUsage } from "./types.js";
import { loopbackPort, voiceWorkerPort } from "./voice-worker.js";

export interface ChatGenerateResult {
	text: string;
	truncated?: boolean;
	usage?: ChatUsage;
}

export type ChatGenerateFn = (
	input: string,
	signal: AbortSignal,
	onText: (text: string) => void,
	reasoning?: ChatReasoning,
	model?: string,
	...structured: [CompletionMessage[]?]
) => Promise<string | ChatGenerateResult>;

const DEFAULT_LOCAL_MAX_TOKENS = 4096;
const MIN_LOCAL_MAX_TOKENS = 128;
const MAX_LOCAL_MAX_TOKENS = 32_768;

export const DEFAULT_HOSTED_CONTEXT_BYTES = 96_000;
export const DEFAULT_LOCAL_CONTEXT_BYTES = 24_000;
export const DEFAULT_VOICE_CONTEXT_BYTES = 18_000;
const MIN_LOCAL_CONTEXT_BYTES = 4_000;
const MAX_LOCAL_CONTEXT_BYTES = 128_000;

export function resolveLocalContextBytes(): number {
	const raw = process.env["CONDUIT_CHAT_LOCAL_CONTEXT_BYTES"]?.trim();
	if (!raw) return DEFAULT_LOCAL_CONTEXT_BYTES;
	if (!/^\d+$/.test(raw)) {
		throw new Error(
			`CONDUIT_CHAT_LOCAL_CONTEXT_BYTES must be an integer between ${MIN_LOCAL_CONTEXT_BYTES} and ${MAX_LOCAL_CONTEXT_BYTES}.`,
		);
	}
	const parsed = Number.parseInt(raw, 10);
	if (parsed < MIN_LOCAL_CONTEXT_BYTES || parsed > MAX_LOCAL_CONTEXT_BYTES) {
		throw new Error(
			`CONDUIT_CHAT_LOCAL_CONTEXT_BYTES must be an integer between ${MIN_LOCAL_CONTEXT_BYTES} and ${MAX_LOCAL_CONTEXT_BYTES}.`,
		);
	}
	return parsed;
}

function resolveLocalMaxTokens(): number {
	const raw = process.env["CONDUIT_CHAT_LOCAL_MAX_TOKENS"]?.trim();
	if (!raw) return DEFAULT_LOCAL_MAX_TOKENS;
	if (!/^\d+$/.test(raw)) {
		throw new Error(
			`CONDUIT_CHAT_LOCAL_MAX_TOKENS must be an integer between ${MIN_LOCAL_MAX_TOKENS} and ${MAX_LOCAL_MAX_TOKENS}.`,
		);
	}
	const parsed = Number.parseInt(raw, 10);
	if (parsed < MIN_LOCAL_MAX_TOKENS || parsed > MAX_LOCAL_MAX_TOKENS) {
		throw new Error(
			`CONDUIT_CHAT_LOCAL_MAX_TOKENS must be an integer between ${MIN_LOCAL_MAX_TOKENS} and ${MAX_LOCAL_MAX_TOKENS}.`,
		);
	}
	return parsed;
}

export interface ConfiguredChatOptions {
	generate: ChatGenerateFn;
	searchWorker: ChatSearch | undefined;
	reasoningEnabled: boolean;
	models: ChatModel[];
	localContextBytes: number;
}

export function parseChatOpenCodeUrl(configured: string): URL | undefined {
	const endpoint = URL.parse(configured);
	if (
		endpoint?.protocol !== "http:" ||
		endpoint.hostname !== "127.0.0.1" ||
		endpoint.pathname !== "/" ||
		endpoint.search ||
		endpoint.hash ||
		endpoint.username ||
		endpoint.password ||
		loopbackPort(endpoint.port) === undefined
	)
		return undefined;
	return endpoint;
}

export function resolveConfiguredChatOptions(
	codePorts: () => number[],
	mullvadService?: MullvadSearchService,
): ConfiguredChatOptions | undefined {
	const streamKey =
		process.env["CONDUIT_CHAT_NODECODE_API_KEY"]?.trim() || undefined;

	const rawUrl = process.env["CONDUIT_CHAT_OPENCODE_URL"]?.trim() || undefined;
	const rawPassword =
		process.env["CONDUIT_CHAT_OPENCODE_PASSWORD"] || undefined;
	if ((rawUrl && !rawPassword) || (!rawUrl && rawPassword)) {
		throw new Error(
			"Chat OpenCode backend requires both CONDUIT_CHAT_OPENCODE_URL and CONDUIT_CHAT_OPENCODE_PASSWORD.",
		);
	}
	let endpoint: URL | undefined;
	if (rawUrl && rawPassword) {
		endpoint = parseChatOpenCodeUrl(rawUrl);
		if (!endpoint) {
			throw new Error(
				"CONDUIT_CHAT_OPENCODE_URL must be an http://127.0.0.1:<port> URL (port 1024-65535).",
			);
		}
		// Dedicated loopback port and its own credentials are required. The relay
		// never falls back to a Code instance for generation.
		if (codePorts().includes(Number(endpoint.port))) {
			throw new Error("Chat requires its own OpenCode loopback port.");
		}
	}

	const rawLocalPort =
		process.env["CONDUIT_CHAT_LOCAL_MODEL_PORT"]?.trim() || undefined;
	const rawLocalModel =
		process.env["CONDUIT_CHAT_LOCAL_MODEL_ID"]?.trim() || undefined;
	if ((rawLocalPort && !rawLocalModel) || (!rawLocalPort && rawLocalModel)) {
		throw new Error(
			"Local Chat model requires both CONDUIT_CHAT_LOCAL_MODEL_PORT and CONDUIT_CHAT_LOCAL_MODEL_ID.",
		);
	}
	let localPort: number | undefined;
	let localModel: string | undefined;
	let localMaxTokens = DEFAULT_LOCAL_MAX_TOKENS;
	let localContextBytes = DEFAULT_LOCAL_CONTEXT_BYTES;
	if (rawLocalPort && rawLocalModel) {
		localPort = loopbackPort(rawLocalPort);
		if (localPort === undefined) {
			throw new Error(
				"CONDUIT_CHAT_LOCAL_MODEL_PORT must be a port from 1024 to 65535.",
			);
		}
		if (
			!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,95}$/.test(rawLocalModel) ||
			rawLocalModel === NODECODE_MODEL_ID
		) {
			throw new Error("CONDUIT_CHAT_LOCAL_MODEL_ID is invalid.");
		}
		if (codePorts().includes(localPort)) {
			throw new Error("The local Chat port is assigned to Code.");
		}
		if (endpoint && localPort === Number(endpoint.port)) {
			throw new Error(
				"Local Chat model port must differ from Chat OpenCode port.",
			);
		}
		localModel = rawLocalModel;
		localMaxTokens = resolveLocalMaxTokens();
		localContextBytes = resolveLocalContextBytes();
	}

	const models: ChatModel[] = [];
	if (streamKey || endpoint) {
		models.push({
			id: NODECODE_MODEL_ID,
			label: "Cyber v1",
			reasoning: !!streamKey,
		});
	}
	if (localPort !== undefined && localModel) {
		models.push({
			id: localModel,
			label:
				process.env["CONDUIT_CHAT_LOCAL_MODEL_LABEL"]?.trim().slice(0, 80) ||
				localModel,
			reasoning: false,
			local: true,
		});
	}
	if (models.length === 0) return undefined;

	const client =
		!streamKey && endpoint && rawPassword
			? new OpenCodeClient({
					baseUrl: endpoint.origin,
					auth: { username: "opencode", password: rawPassword },
					timeout: 60_000,
					retries: 0,
				})
			: undefined;

	const generate: ChatGenerateFn = async (
		input,
		signal,
		onText,
		reasoning,
		model,
		structured,
	) => {
		if (
			localPort !== undefined &&
			localModel &&
			model === localModel &&
			model !== NODECODE_MODEL_ID
		) {
			if (codePorts().includes(localPort))
				throw new ChatStreamError("The local Chat port is assigned to Code.");
			let metaResult: { truncated: boolean; usage?: ChatUsage } = {
				truncated: false,
			};
			const text = await streamNodeCode(
				"",
				input,
				signal,
				onText,
				undefined,
				model,
				`http://127.0.0.1:${localPort}/v1/chat/completions`,
				localMaxTokens,
				structured,
				(meta) => {
					metaResult = meta;
				},
			);
			if (!metaResult.truncated && !metaResult.usage) return text;
			return {
				text,
				...(metaResult.truncated && { truncated: true }),
				...(metaResult.usage && { usage: metaResult.usage }),
			};
		}
		if (streamKey) {
			let metaResult: { truncated: boolean; usage?: ChatUsage } = {
				truncated: false,
			};
			const text = await streamNodeCode(
				streamKey,
				input,
				signal,
				onText,
				reasoning,
				model,
				undefined,
				undefined,
				structured,
				(meta) => {
					metaResult = meta;
				},
			);
			if (!metaResult.truncated && !metaResult.usage) return text;
			return {
				text,
				...(metaResult.truncated && { truncated: true }),
				...(metaResult.usage && { usage: metaResult.usage }),
			};
		}
		if (client && endpoint) {
			if (codePorts().includes(Number(endpoint.port)))
				throw new ChatStreamError("The Chat port is assigned to Code.");
			return client.generateText(nodecodeModel, input, signal);
		}
		throw new ChatStreamError(
			"No Chat model backend is configured for this model.",
		);
	};

	return {
		generate,
		searchWorker: createConfiguredSearch(mullvadService),
		reasoningEnabled: !!streamKey,
		models,
		localContextBytes,
	};
}

export function configuredChatEndpoint(): URL | undefined {
	const configured = process.env["CONDUIT_CHAT_OPENCODE_URL"]?.trim();
	if (!configured || !process.env["CONDUIT_CHAT_OPENCODE_PASSWORD"])
		return undefined;
	return parseChatOpenCodeUrl(configured);
}

export function configuredChatPorts(): number[] {
	const ports = new Set<number>();
	const endpoint = configuredChatEndpoint();
	if (endpoint) {
		const port = loopbackPort(endpoint.port);
		if (port !== undefined) ports.add(port);
	}
	const localPort = loopbackPort(
		process.env["CONDUIT_CHAT_LOCAL_MODEL_PORT"]?.trim(),
	);
	if (localPort !== undefined) ports.add(localPort);
	const voicePort = voiceWorkerPort();
	if (voicePort !== undefined) ports.add(voicePort);
	return [...ports];
}
