import { NODECODE_MODEL_ID } from "../nodecode.js";
import {
	createSSEParser,
	type SSEFrame,
	SSEFrameTooLargeError,
} from "../sse-parser.js";

import type { ChatReasoning } from "./types.js";

const MAX_REPLY = 64_000;
const MAX_FRAME_BYTES = 256_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export interface CompletionMessage {
	role: "system" | "user" | "assistant";
	content: string;
}

export class ChatStreamError extends Error {}

export interface StreamNodeCodeMeta {
	truncated: boolean;
}

export async function streamNodeCode(
	key: string,
	prompt: string,
	signal: AbortSignal,
	onText: (text: string) => void,
	reasoning?: ChatReasoning,
	model = NODECODE_MODEL_ID,
	endpoint = "https://api.nodecode.ai/v1/chat/completions",
	outputLimit?: number,
	structured?: CompletionMessage[],
	onMeta?: (meta: StreamNodeCodeMeta) => void,
): Promise<string> {
	const stall = new AbortController();
	let watchdog: ReturnType<typeof setTimeout> | undefined;
	function deadline(ms: number, message: string) {
		clearTimeout(watchdog);
		watchdog = setTimeout(() => stall.abort(new ChatStreamError(message)), ms);
		watchdog.unref?.();
	}

	const limit = AbortSignal.timeout(120_000);
	const started = Date.now();
	let headersAt = 0;
	let textAt = 0;
	const backend = key ? "NodeCode" : "Local model";
	let result = "completed";
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	try {
		const largeRequest =
			Buffer.byteLength(prompt) > 24_000 || reasoning === "high";
		deadline(
			largeRequest ? 50_000 : 25_000,
			`${backend} did not open a response. Try again.`,
		);
		const response = await fetch(endpoint, {
			method: "POST",
			headers: {
				...(key && { Authorization: `Bearer ${key}` }),
				"Content-Type": "application/json",
				Accept: "text/event-stream",
			},
			body: JSON.stringify({
				model,
				stream: true,
				...(outputLimit && { max_tokens: outputLimit }),
				...(reasoning && { reasoning_effort: reasoning }),
				messages: structured ?? [{ role: "user", content: prompt }],
				...(structured && { temperature: 0.35 }),
			}),
			redirect: "error",
			signal: AbortSignal.any([signal, stall.signal, limit]),
		});
		headersAt = Date.now();
		if (
			!response.ok ||
			!response.body ||
			!response.headers.get("content-type")?.includes("text/event-stream")
		) {
			await response.body?.cancel().catch(() => undefined);
			throw new ChatStreamError(
				response.status === 429
					? `${backend} is rate limiting requests. Try again shortly.`
					: response.status === 401 || response.status === 403
						? `${backend} rejected authentication. Check the configured model access.`
						: `${backend} could not start the reply (HTTP ${response.status}).`,
			);
		}
		reader = response.body.getReader();
		const decoder = new TextDecoder();
		let reply = "";
		let completedReply: string | undefined;
		let truncated = false;

		const unreadableError = () =>
			new ChatStreamError(
				reply.trim()
					? `${backend} sent an unreadable update. Any text received is shown below.`
					: `${backend} sent an unreadable response.`,
			);

		const streamError = () =>
			new ChatStreamError(
				reply.trim()
					? `${backend} reported a stream error. Any text received is shown below.`
					: `${backend} reported a stream error.`,
			);

		const handleFrame = (frame: SSEFrame): string | undefined => {
			if (frame.event === "error") throw streamError();
			if (!frame.data) return undefined;
			if (frame.data === "[DONE]") {
				if (!reply.trim())
					throw new ChatStreamError(`${backend} returned no answer text.`);
				return reply;
			}

			let parsed: unknown;
			try {
				parsed = JSON.parse(frame.data);
			} catch {
				throw unreadableError();
			}
			if (!isPlainObject(parsed)) throw unreadableError();
			if (parsed["error"]) throw streamError();

			const choices = parsed["choices"];
			if (choices === undefined) return undefined;
			if (!Array.isArray(choices)) throw unreadableError();
			if (choices.length === 0) return undefined;

			const choice = choices[0];
			if (!isPlainObject(choice)) throw unreadableError();

			const delta = choice["delta"];
			if (delta !== undefined && delta !== null) {
				if (!isPlainObject(delta)) throw unreadableError();
				const content = delta["content"];
				if (content !== undefined && content !== null) {
					if (typeof content !== "string") throw unreadableError();
					if (content) {
						if (!textAt && content.trim()) textAt = Date.now();
						reply = (reply + content).slice(0, MAX_REPLY);
						onText(reply);
					}
				}
			}

			if (reply.length === MAX_REPLY) {
				if (!reply.trim())
					throw new ChatStreamError(`${backend} returned no answer text.`);
				truncated = true;
				return reply;
			}

			const finishReason = choice["finish_reason"];
			if (finishReason !== undefined && finishReason !== null) {
				if (typeof finishReason !== "string") throw unreadableError();
				if (finishReason === "stop" || finishReason === "length") {
					if (!reply.trim())
						throw new ChatStreamError(`${backend} returned no answer text.`);
					if (finishReason === "length") truncated = true;
					return reply;
				}
				if (finishReason === "content_filter") {
					throw new ChatStreamError(
						reply.trim()
							? `${backend} stopped this reply under content filtering. Any partial text is shown below.`
							: `${backend} filtered this reply.`,
					);
				}
				if (finishReason !== "") {
					throw new ChatStreamError(
						`${backend} stopped the reply unexpectedly.`,
					);
				}
			}
			return undefined;
		};

		const parser = createSSEParser({
			maxFrameBytes: MAX_FRAME_BYTES,
			onFrame(frame) {
				if (completedReply !== undefined) return;
				const finished = handleFrame(frame);
				if (finished !== undefined) {
					completedReply = finished;
					parser.reset();
				}
			},
		});

		for (;;) {
			// Retain the 50s pre-first-token deadline when reasoning === "high"
			// so deep reasoning pauses before the first answer token do not abort at 25s.
			const preFirstTokenHighReasoning = reasoning === "high" && textAt === 0;
			deadline(
				preFirstTokenHighReasoning ? 50_000 : 25_000,
				`${backend} stopped sending updates. Any text received is shown below.`,
			);
			const chunk = await reader.read();
			const decoded = chunk.done
				? decoder.decode()
				: decoder.decode(chunk.value, { stream: true });
			if (decoded.length > 0) {
				parser.feed(decoded);
				if (completedReply !== undefined) {
					onMeta?.({ truncated });
					return completedReply;
				}
			}
			if (chunk.done) {
				parser.end();
				if (completedReply !== undefined) {
					onMeta?.({ truncated });
					return completedReply;
				}
				throw new ChatStreamError(
					`${backend} disconnected before finishing. Any text received is shown below.`,
				);
			}
		}
	} catch (error) {
		result = signal.aborted ? "stopped" : "failed";
		if (signal.aborted) throw error;
		if (stall.signal.aborted) throw stall.signal.reason;
		if (limit.aborted)
			throw new ChatStreamError(
				`${backend} did not finish in time. Any text received is shown below.`,
			);
		if (error instanceof SSEFrameTooLargeError) {
			throw new ChatStreamError(`${backend} sent an oversized response frame.`);
		}
		if (error instanceof ChatStreamError) throw error;
		throw new ChatStreamError(
			`Could not read the ${backend} response. Any text received is shown below.`,
		);
	} finally {
		clearTimeout(watchdog);
		await reader?.cancel().catch(() => undefined);
		reader?.releaseLock();
		const elapsed = Date.now() - started;
		if (
			key &&
			(result === "failed" || (result === "completed" && elapsed > 8_000))
		) {
			console.warn("NodeCode Chat timing", {
				result,
				elapsed,
				headersMs: headersAt ? headersAt - started : null,
				firstTextMs: textAt ? textAt - started : null,
			});
		}
	}
}
