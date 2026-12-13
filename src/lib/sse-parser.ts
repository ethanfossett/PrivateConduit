const DEFAULT_MAX_FRAME_BYTES = 256_000;
const RETRY_DIGITS_RE = /^\d+$/;

export interface SSEFrame {
	/** Event type from `event:` field ("" if omitted). */
	event: string;
	/** Joined `data:` lines separated by "\n". */
	data: string;
	/** Last `id:` field seen on this frame, if any (ignores values containing NUL "\0"). */
	id?: string;
	/** Parsed non-negative integer `retry:` value in ms, if present on this frame. */
	retry?: number;
}

export class SSEFrameTooLargeError extends Error {
	constructor(maxBytes: number) {
		super(`SSE frame exceeded maximum size of ${maxBytes} bytes`);
		this.name = "SSEFrameTooLargeError";
	}
}

export interface SSEParserOptions {
	/** Maximum bytes allowed for a single line, accumulated frame data, or unparsed buffer (default: 256_000). */
	maxFrameBytes?: number;
	/** Called for each complete SSE data frame (dispatched on blank line when at least one `data:` line was seen). */
	onFrame: (frame: SSEFrame) => void;
	/** Optional callback invoked when an SSE comment line (`:...`) is parsed (useful for heartbeat tracking). */
	onComment?: (comment: string) => void;
}

export interface SSEStreamParser {
	/** Feed a decoded text chunk. May throw SSEFrameTooLargeError. */
	feed(chunk: string): void;
	/** Flush trailing partial line / pending frame at end-of-stream. May throw SSEFrameTooLargeError. */
	end(): void;
	/** Reset internal parser state (buffer, eventName, dataLines, dataBytes, lastId, retry). */
	reset(): void;
}

function findLineEnd(text: string): number {
	const cr = text.indexOf("\r");
	const lf = text.indexOf("\n");
	if (cr === -1) return lf;
	if (lf === -1) return cr;
	return Math.min(cr, lf);
}

export function createSSEParser(options: SSEParserOptions): SSEStreamParser {
	const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;

	let buffer = "";
	let seenText = false;
	let eventName = "";
	let dataLines: string[] = [];
	let dataBytes = 0;
	let lastId: string | undefined;
	let retry: number | undefined;

	const resetFrame = (): void => {
		eventName = "";
		dataLines = [];
		dataBytes = 0;
		lastId = undefined;
		retry = undefined;
	};

	const reset = (): void => {
		buffer = "";
		seenText = false;
		resetFrame();
	};

	const failTooLarge = (): never => {
		buffer = "";
		resetFrame();
		throw new SSEFrameTooLargeError(maxFrameBytes);
	};

	const dispatchFrame = (): void => {
		if (dataLines.length === 0) {
			resetFrame();
			return;
		}
		const frame: SSEFrame = {
			event: eventName,
			data: dataLines.join("\n"),
			...(lastId !== undefined ? { id: lastId } : {}),
			...(retry !== undefined ? { retry } : {}),
		};
		resetFrame();
		options.onFrame(frame);
	};

	const processLine = (line: string): void => {
		if (Buffer.byteLength(line) > maxFrameBytes) {
			failTooLarge();
		}
		if (line === "") {
			dispatchFrame();
			return;
		}
		if (line.startsWith(":")) {
			options.onComment?.(line.slice(1));
			return;
		}
		const colon = line.indexOf(":");
		const field = colon === -1 ? line : line.slice(0, colon);
		const rawValue = colon === -1 ? "" : line.slice(colon + 1);
		const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;

		if (field === "data") {
			dataBytes += Buffer.byteLength(value) + (dataLines.length > 0 ? 1 : 0);
			if (dataBytes > maxFrameBytes) {
				failTooLarge();
			}
			dataLines.push(value);
		} else if (field === "event") {
			eventName = value;
		} else if (field === "id") {
			if (!value.includes("\0")) {
				lastId = value;
			}
		} else if (field === "retry") {
			if (RETRY_DIGITS_RE.test(value)) {
				retry = Number.parseInt(value, 10);
			}
		}
	};

	const drainLines = (flushTrailingCR: boolean): void => {
		let end = findLineEnd(buffer);
		while (end >= 0) {
			const ch = buffer[end];
			if (ch === "\r" && end === buffer.length - 1 && !flushTrailingCR) {
				break;
			}
			const line = buffer.slice(0, end);
			const advance =
				ch === "\r" && buffer[end + 1] === "\n" ? end + 2 : end + 1;
			buffer = buffer.slice(advance);
			processLine(line);
			end = findLineEnd(buffer);
		}
	};

	return {
		feed(chunk: string): void {
			if (chunk.length === 0) return;
			let text = chunk;
			if (!seenText) {
				seenText = true;
				if (text.startsWith("\uFEFF")) {
					text = text.slice(1);
				}
			}
			buffer += text;
			drainLines(false);
			if (Buffer.byteLength(buffer) > maxFrameBytes) {
				failTooLarge();
			}
		},

		end(): void {
			drainLines(true);
			if (buffer.length > 0) {
				const tail = buffer;
				buffer = "";
				processLine(tail);
			}
			dispatchFrame();
		},

		reset,
	};
}
