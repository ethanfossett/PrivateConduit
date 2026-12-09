// ─── Shared HTTP Utilities ───────────────────────────────────────────────────
// Pure helper functions used by both RelayServer (server.ts) and Daemon (daemon.ts).

import type { IncomingMessage } from "node:http";
import { firstHeaderValue, isLoopbackAddress } from "./origin.js";

/** Read the full body of an incoming HTTP request as a UTF-8 string. */
export function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
		req.on("error", reject);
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
