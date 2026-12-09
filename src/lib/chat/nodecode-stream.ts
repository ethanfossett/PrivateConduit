import { NODECODE_MODEL_ID } from "../nodecode.js";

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
		let buffer = "";
		let reply = "";
		let seenText = false;
		let eventName = "";
		let dataLines: string[] = [];
		let dataBytes = 0;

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

		const dispatchEvent = (): string | undefined => {
			const currentEvent = eventName;
			eventName = "";
			if (dataLines.length === 0) return undefined;
			const data = dataLines.join("\n");
			dataLines = [];
			dataBytes = 0;

			if (currentEvent === "error") throw streamError();
			if (!data) return undefined;
			if (data === "[DONE]") {
				if (!reply.trim())
					throw new ChatStreamError(`${backend} returned no answer text.`);
				return reply;
			}

			let parsed: unknown;
			try {
				parsed = JSON.parse(data);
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
				return reply;
			}

			const finishReason = choice["finish_reason"];
			if (finishReason !== undefined && finishReason !== null) {
				if (typeof finishReason !== "string") throw unreadableError();
				if (finishReason === "stop" || finishReason === "length") {
					if (!reply.trim())
						throw new ChatStreamError(`${backend} returned no answer text.`);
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

		const processLine = (line: string): string | undefined => {
			if (Buffer.byteLength(line) > MAX_FRAME_BYTES) {
				throw new ChatStreamError(
					`${backend} sent an oversized response frame.`,
				);
			}
			if (line === "") return dispatchEvent();
			if (line.startsWith(":")) return undefined;
			const colon = line.indexOf(":");
			const field = colon === -1 ? line : line.slice(0, colon);
			const rawValue = colon === -1 ? "" : line.slice(colon + 1);
			const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
			if (field === "data") {
				dataBytes += Buffer.byteLength(value) + (dataLines.length > 0 ? 1 : 0);
				if (dataBytes > MAX_FRAME_BYTES) {
					throw new ChatStreamError(
						`${backend} sent an oversized response frame.`,
					);
				}
				dataLines.push(value);
			} else if (field === "event") {
				eventName = value;
			}
			return undefined;
		};

		const findLineEnd = (text: string): number => {
			const cr = text.indexOf("\r");
			const lf = text.indexOf("\n");
			if (cr === -1) return lf;
			if (lf === -1) return cr;
			return Math.min(cr, lf);
		};

		for (;;) {
			deadline(
				25_000,
				`${backend} stopped sending updates. Any text received is shown below.`,
			);
			const chunk = await reader.read();
			let decoded = chunk.done
				? decoder.decode()
				: decoder.decode(chunk.value, { stream: true });
			if (!seenText && decoded.length > 0) {
				seenText = true;
				if (decoded.startsWith("\uFEFF")) decoded = decoded.slice(1);
			}
			buffer += decoded;

			let end = findLineEnd(buffer);
			while (end >= 0) {
				const ch = buffer[end];
				if (ch === "\r" && end === buffer.length - 1 && !chunk.done) {
					break;
				}
				const line = buffer.slice(0, end);
				const advance =
					ch === "\r" && buffer[end + 1] === "\n" ? end + 2 : end + 1;
				buffer = buffer.slice(advance);
				const finished = processLine(line);
				if (finished !== undefined) return finished;
				end = findLineEnd(buffer);
			}

			if (chunk.done) {
				if (buffer.length > 0) {
					const tail = buffer;
					buffer = "";
					const finished = processLine(tail);
					if (finished !== undefined) return finished;
				}
				const finished = dispatchEvent();
				if (finished !== undefined) return finished;
				throw new ChatStreamError(
					`${backend} disconnected before finishing. Any text received is shown below.`,
				);
			}
			if (Buffer.byteLength(buffer) > MAX_FRAME_BYTES) {
				throw new ChatStreamError(
					`${backend} sent an oversized response frame.`,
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
