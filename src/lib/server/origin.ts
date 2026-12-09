// ─── Origin & Reverse-Proxy Trust Helpers ────────────────────────────────────
// Shared same-origin and HTTPS detection for HTTP CSRF/CORS defense and
// WebSocket CSWSH protection across direct TLS, localhost HTTP, and Tailscale
// Serve loopback reverse-proxy modes.

import type { IncomingMessage } from "node:http";

const VALID_HOST_HEADER =
	/^[a-z0-9.-]+(?::\d{1,5})?$|^\[[0-9a-f:]+\](?::\d{1,5})?$/i;

/** Returns true when the TCP peer is local loopback (trusted proxy boundary). */
export function isLoopbackAddress(addr: string | undefined): boolean {
	return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

/** Extract the first comma-separated header token, trimmed. */
export function firstHeaderValue(
	value: string | string[] | undefined,
): string | undefined {
	if (typeof value !== "string") return undefined;
	const first = value.split(",")[0]?.trim();
	return first || undefined;
}

/**
 * Returns true when the client-facing connection is HTTPS — either directly via
 * TLS or through a loopback reverse proxy (e.g. Tailscale Serve) sending
 * `X-Forwarded-Proto: https`.
 */
export function isHttpsRequest(req: IncomingMessage, isTls: boolean): boolean {
	if (isTls) return true;
	if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;
	return (
		firstHeaderValue(req.headers["x-forwarded-proto"])?.toLowerCase() ===
		"https"
	);
}

/**
 * Derive the expected client-facing origin (`scheme://host[:port]`) for a
 * request. Trusts `X-Forwarded-Host` and `X-Forwarded-Proto` only when the TCP
 * peer is loopback.
 */
export function expectedRequestOrigin(
	req: IncomingMessage,
	isTls: boolean,
): string | null {
	const proto = isHttpsRequest(req, isTls) ? "https:" : "http:";
	const rawHost =
		(isLoopbackAddress(req.socket?.remoteAddress)
			? firstHeaderValue(req.headers["x-forwarded-host"])
			: undefined) ?? firstHeaderValue(req.headers.host);
	if (!rawHost || !VALID_HOST_HEADER.test(rawHost)) return null;
	const expected = URL.parse(`${proto}//${rawHost}`);
	if (
		!expected ||
		expected.username ||
		expected.password ||
		expected.pathname !== "/"
	) {
		return null;
	}
	return expected.origin;
}

/**
 * Validate that a request's `Origin` header is a valid http(s) origin matching
 * the expected client-facing origin (exact scheme + host + port).
 */
export function isSameOriginHeader(
	req: IncomingMessage,
	isTls: boolean,
): boolean {
	const originRaw = req.headers.origin;
	if (typeof originRaw !== "string" || originRaw === "null") return false;
	const parsed = URL.parse(originRaw);
	if (
		!parsed ||
		(parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
		parsed.username ||
		parsed.password
	) {
		return false;
	}
	const expected = expectedRequestOrigin(req, isTls);
	return expected !== null && parsed.origin === expected;
}

/**
 * Validate WebSocket upgrade origin against Cross-Site WebSocket Hijacking
 * (CSWSH). Requires an exact same-origin `Origin` header and rejects cross-site
 * or same-site (cross-port) `Sec-Fetch-Site` values when present.
 */
export function isAllowedWsOrigin(
	req: IncomingMessage,
	isTls: boolean,
): boolean {
	if (!isSameOriginHeader(req, isTls)) return false;
	const secFetchSite = firstHeaderValue(
		req.headers["sec-fetch-site"],
	)?.toLowerCase();
	if (secFetchSite !== undefined && secFetchSite !== "same-origin") {
		return false;
	}
	return true;
}
