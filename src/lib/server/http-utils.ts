// ─── Shared HTTP Utilities ───────────────────────────────────────────────────
// Pure helper functions used by both RelayServer (server.ts) and Daemon (daemon.ts).

import type { IncomingMessage } from "node:http";
import {
	firstHeaderValue,
	isProxyTrusted,
	type OriginTrustOptions,
} from "./origin.js";

/** Error thrown when an incoming HTTP request body exceeds the allowed byte limit. */
export class BodyTooLargeError extends Error {
	readonly code = "BODY_TOO_LARGE";
	readonly statusCode = 413;
	readonly maxBytes: number;

	constructor(maxBytes: number) {
		super(`Request body exceeds maximum size of ${maxBytes} bytes`);
		this.name = "BodyTooLargeError";
		this.maxBytes = maxBytes;
	}
}

/** Read a request body as a Buffer, enforcing `maxBytes` cleanly with `BodyTooLargeError`. */
export function readRawBody(
	req: IncomingMessage,
	maxBytes = 25 * 1024 * 1024,
): Promise<Buffer> {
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
			resolve(Buffer.concat(chunks));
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

/** Read the full body of an incoming HTTP request as a UTF-8 string, enforcing `maxBytes`. */
export async function readBody(
	req: IncomingMessage,
	maxBytes = 64 * 1024,
): Promise<string> {
	const buf = await readRawBody(req, maxBytes);
	return buf.toString("utf-8");
}

/**
 * Extract client IP, trusting `X-Forwarded-For` ONLY when the TCP peer is
 * loopback AND explicit reverse-proxy trust is enabled (`CONDUIT_TRUST_PROXY=1`
 * or `options.trustProxy === true`).
 */
export function getClientIp(
	req: IncomingMessage,
	options?: OriginTrustOptions,
): string {
	const remote = req.socket?.remoteAddress;
	if (isProxyTrusted(req, options)) {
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
