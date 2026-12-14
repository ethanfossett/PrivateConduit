// ─── OpenCode v2 HTTP Transport ──────────────────────────────────────────────
// Low-level HTTP transport, retry/timeout handling, Basic auth loopback guard,
// URL encoding, binary detection, and shared constants for OpenCodeClient.

import { ENV } from "../env.js";
import { OpenCodeApiError, OpenCodeConnectionError } from "../errors.js";
import { isLoopbackUrl } from "./instance-manager.js";

/** Every v2 endpoint lives under this prefix. */
export const API_PREFIX = "/api";

/** Maximum file size returned by getFileContent (1 MiB). */
export const MAX_FILE_READ_BYTES = 1024 * 1024;

/** Maximum cached per-session synthetic system prompts (LRU cap). */
export const MAX_INJECTED_SYSTEM_PROMPTS = 500;

/** Encode a single URL path segment safely. */
export function enc(segment: string): string {
	return encodeURIComponent(segment);
}

/** Detect binary content via NUL bytes or non-printable control-byte density. */
export function isBinaryBuffer(buf: Uint8Array): boolean {
	if (buf.length === 0) return false;
	const sampleLen = Math.min(buf.length, 8192);
	let suspicious = 0;
	for (let i = 0; i < sampleLen; i++) {
		const b = buf[i];
		if (b === 0) return true;
		// Allow tab (9), LF (10), CR (13), ESC (27); flag other C0 controls
		if (
			b !== undefined &&
			b < 32 &&
			b !== 9 &&
			b !== 10 &&
			b !== 13 &&
			b !== 27
		) {
			suspicious++;
		}
	}
	return suspicious / sampleLen > 0.1;
}

/**
 * Build default HTTP headers for OpenCodeClient.
 *
 * HTTP Basic Auth: explicit `auth` is always honoured; host env password
 * (`OPENCODE_SERVER_PASSWORD`) is ONLY sent to loopback targets so a
 * remote/untrusted instance URL can never exfiltrate host credentials.
 */
export function buildClientHeaders(
	baseUrl: string,
	options: {
		auth?: { username: string; password: string };
		directory?: string;
	},
): Record<string, string> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json",
	};

	const password =
		options.auth?.password ??
		(isLoopbackUrl(baseUrl) ? ENV.opencodePassword : undefined);
	const username = options.auth?.username ?? ENV.opencodeUsername;
	if (password) {
		const encoded = Buffer.from(`${username}:${password}`).toString("base64");
		headers["Authorization"] = `Basic ${encoded}`;
	}

	// Per-project directory scoping (v2 honours x-opencode-directory)
	if (options.directory) {
		headers["x-opencode-directory"] = options.directory;
	}

	return headers;
}

/** V2 location-aware provider routes accept an explicit directory query. */
export function atLocationPath(
	headers: Record<string, string>,
	path: string,
): string {
	const directory = headers["x-opencode-directory"];
	return directory
		? `${path}?location[directory]=${encodeURIComponent(directory)}`
		: path;
}

/** Extract auth + directory headers for SSE/PTY/raw-upload requests. */
export function extractAuthHeaders(
	headers: Record<string, string>,
): Record<string, string> {
	const result: Record<string, string> = {};
	if (headers["Authorization"]) {
		result["Authorization"] = headers["Authorization"];
	}
	if (headers["x-opencode-directory"]) {
		result["x-opencode-directory"] = headers["x-opencode-directory"];
	}
	return result;
}

/** Transport configuration used by `executeRequest`. */
export interface TransportConfig {
	readonly baseUrl: string;
	readonly headers: Record<string, string>;
	readonly timeout: number;
	readonly retries: number;
	readonly retryDelay: number;
}

/** Context passed from `OpenCodeClient` to decomposed domain sub-modules. */
export interface OpenCodeTransportContext extends TransportConfig {
	request(
		method: string,
		path: string,
		body?: unknown,
		signal?: AbortSignal,
		retries?: number,
	): Promise<unknown>;
	get(path: string, signal?: AbortSignal): Promise<unknown>;
	post(path: string, body: unknown): Promise<unknown>;
	put(path: string, body: unknown): Promise<unknown>;
	patch(path: string, body: unknown): Promise<unknown>;
	delete(path: string): Promise<unknown>;
	atLocation(path: string): string;
	getAuthHeaders(): Record<string, string>;
}

/**
 * Execute an HTTP request against the OpenCode v2 API with per-attempt
 * timeout, caller AbortSignal propagation, 4xx fast-fail, and retry backoff
 * on 5xx / network errors.
 */
export async function executeRequest(
	config: TransportConfig,
	method: string,
	path: string,
	body?: unknown,
	signal?: AbortSignal,
	retries = config.retries,
): Promise<unknown> {
	const url = `${config.baseUrl}${API_PREFIX}${path}`;

	// Abort before we even start if the caller already cancelled.
	if (signal?.aborted) {
		throw new DOMException("The operation was aborted.", "AbortError");
	}

	let lastError: Error | undefined;
	for (let attempt = 0; attempt <= retries; attempt++) {
		try {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), config.timeout);
			// Link the caller's signal so an abort cancels the in-flight fetch.
			const onAbort = () => controller.abort();
			signal?.addEventListener("abort", onAbort, { once: true });

			const init: RequestInit = {
				method,
				headers: config.headers,
				signal: controller.signal,
			};

			if (body !== undefined && method !== "GET" && method !== "DELETE") {
				init.body = JSON.stringify(body);
			}

			const res = await fetch(url, init);
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);

			if (!res.ok) {
				let responseBody: unknown;
				try {
					responseBody = await res.json();
				} catch {
					responseBody = await res.text().catch(() => "[body unreadable]");
				}
				throw new OpenCodeApiError(
					`${method} ${path} failed with ${res.status}`,
					{
						endpoint: path,
						responseStatus: res.status,
						responseBody,
					},
				);
			}

			// 204 No Content
			if (res.status === 204) return undefined;

			const contentType = res.headers.get("content-type") ?? "";
			if (contentType.includes("application/json")) {
				return await res.json();
			}
			return await res.text();
		} catch (err) {
			lastError = err instanceof Error ? err : new Error(String(err));

			// Caller cancelled (superseded search) — surface immediately,
			// never retry a request the caller no longer wants.
			if (signal?.aborted) {
				throw new DOMException("The operation was aborted.", "AbortError");
			}

			// Don't retry on 4xx client errors
			if (err instanceof OpenCodeApiError && err.responseStatus < 500) {
				throw err;
			}

			// Retry on network/5xx errors
			if (attempt < retries) {
				await new Promise((r) =>
					setTimeout(r, config.retryDelay * (attempt + 1)),
				);
			}
		}
	}

	throw new OpenCodeConnectionError(
		`Failed to reach OpenCode at ${url} after ${retries + 1} attempts`,
		{ ...(lastError != null && { cause: lastError }) },
	);
}
