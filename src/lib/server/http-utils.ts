// ─── Shared HTTP Utilities ───────────────────────────────────────────────────
// Pure helper functions used by both RelayServer (server.ts) and Daemon (daemon.ts).

import type { IncomingMessage } from "node:http";
import { firstHeaderValue, isLoopbackAddress } from "./origin.js";

/** Error thrown when an incoming HTTP request body exceeds the allowed byte limit. */
export class BodyTooLargeError extends Error {
	readonly code = "BODY_TOO_LARGE";
	readonly maxBytes: number;

	constructor(maxBytes: number) {
		super(`Request body exceeds maximum size of ${maxBytes} bytes`);
		this.name = "BodyTooLargeError";
		this.maxBytes = maxBytes;
	}
}

/** Read the full body of an incoming HTTP request as a UTF-8 string, enforcing `maxBytes`. */
export function readBody(
	req: IncomingMessage,
	maxBytes = 64 * 1024,
): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		let settled = false;
		let attached = false;

		const cleanup = () => {
			if (!attached) return;
			attached = false;
			req.off("data", onData);
			req.off("end", onEnd);
			req.off("error", onError);
		};

		const rejectTooLarge = () => {
			if (settled) return;
			settled = true;
			cleanup();
			if (typeof req.pause === "function") {
				req.pause();
			}
			reject(new BodyTooLargeError(maxBytes));
			if (req.socket) {
				setImmediate(() => {
					if (!req.destroyed && typeof req.destroy === "function") {
						req.destroy();
					}
				});
			} else if (typeof req.destroy === "function") {
				req.destroy();
			}
		};

		const onData = (chunk: Buffer | string) => {
			if (settled) return;
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			size += buf.length;
			if (size > maxBytes) {
				rejectTooLarge();
				return;
			}
			chunks.push(buf);
		};

		const onEnd = () => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(Buffer.concat(chunks).toString("utf-8"));
		};

		const onError = (err: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err);
		};

		const contentLengthHeader = firstHeaderValue(
			req.headers?.["content-length"],
		);
		if (contentLengthHeader !== undefined) {
			const declaredLength = Number.parseInt(contentLengthHeader, 10);
			if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
				rejectTooLarge();
				return;
			}
		}

		attached = true;
		req.on("data", onData);
		req.on("end", onEnd);
		req.on("error", onError);
	});
}

/** Read a request body as a Buffer, rejecting payloads above `maxBytes`. */
export function readRawBody(
	req: IncomingMessage,
	maxBytes = 25 * 1024 * 1024,
): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		req.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > maxBytes) {
				reject(new Error("request body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}

/** Extract client IP, trusting X-Forwarded-For only from a loopback reverse proxy. */
export function getClientIp(req: IncomingMessage): string {
	const remote = req.socket?.remoteAddress;
	if (isLoopbackAddress(remote)) {
		const forwarded = firstHeaderValue(req.headers["x-forwarded-for"]);
		if (forwarded) return forwarded;
	}
	return remote ?? "unknown";
}

/** Parse a Cookie header string into key-value pairs. */
export function parseCookies(header: string): Record<string, string> {
	const result: Record<string, string> = {};
	for (const pair of header.split(";")) {
		const [key, ...rest] = pair.split("=");
		if (key) {
			result[key.trim()] = rest.join("=").trim();
		}
	}
	return result;
}
