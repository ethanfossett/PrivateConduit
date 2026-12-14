// ─── Origin & Reverse-Proxy Trust Helpers ────────────────────────────────────
// Shared same-origin and HTTPS detection for HTTP CSRF/CORS defense and
// WebSocket CSWSH protection across direct TLS, localhost HTTP, and Tailscale
// Serve loopback reverse-proxy modes.

import type { IncomingMessage } from "node:http";
import { networkInterfaces } from "node:os";

const VALID_HOST_HEADER =
	/^[a-z0-9.-]+(?::\d{1,5})?$|^\[[0-9a-f:]+\](?::\d{1,5})?$/i;

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1"]);

export interface OriginTrustOptions {
	/**
	 * Explicitly trust `X-Forwarded-Host`, `X-Forwarded-Proto`, and
	 * `X-Forwarded-For` from loopback TCP peers (e.g. Tailscale Serve or a
	 * local reverse proxy). Defaults to `env["CONDUIT_TRUST_PROXY"] === "1"`.
	 */
	trustProxy?: boolean;
	/**
	 * Additional allowed Host / X-Forwarded-Host hostnames (e.g. Tailnet DNS
	 * names or LAN hostnames) beyond loopback and local interface IPs.
	 */
	allowedHosts?: Iterable<string>;
	/** Optional env map for testing. Defaults to `process.env`. */
	env?: NodeJS.ProcessEnv;
}

/** Returns true when the TCP peer is local loopback. */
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
 * Returns true when reverse-proxy `X-Forwarded-*` headers should be trusted
 * for this request: requires BOTH a loopback TCP peer AND explicit proxy trust
 * (`options.trustProxy === true` or `CONDUIT_TRUST_PROXY=1`).
 */
export function isProxyTrusted(
	req: IncomingMessage,
	options?: OriginTrustOptions,
): boolean {
	if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;
	if (options?.trustProxy !== undefined) {
		return options.trustProxy;
	}
	const env = options?.env ?? process.env;
	return env["CONDUIT_TRUST_PROXY"] === "1";
}

function normalizeHostname(raw: string): string {
	const trimmed = raw.trim().toLowerCase();
	if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
		return trimmed.slice(1, -1);
	}
	// Strip optional :port on non-IPv6 host[:port] values
	const colonIdx = trimmed.indexOf(":");
	if (colonIdx !== -1 && trimmed.indexOf(":", colonIdx + 1) === -1) {
		return trimmed.slice(0, colonIdx);
	}
	return trimmed;
}

function getLocalInterfaceIps(): Set<string> {
	const ips = new Set<string>();
	try {
		const ifaces = networkInterfaces();
		for (const entries of Object.values(ifaces)) {
			if (!entries) continue;
			for (const entry of entries) {
				if (entry.address) {
					ips.add(entry.address.toLowerCase());
				}
			}
		}
	} catch {
		// Best-effort only
	}
	return ips;
}

function getConfiguredHostRules(options?: OriginTrustOptions): {
	exact: Set<string>;
	wildcardSuffixes: string[];
} {
	const exact = new Set<string>();
	const wildcardSuffixes: string[] = [];
	const env = options?.env ?? process.env;

	const addEntry = (raw: string) => {
		const cleaned = normalizeHostname(raw);
		if (
			!cleaned ||
			cleaned === "*" ||
			cleaned === "0.0.0.0" ||
			cleaned === "::"
		)
			return;
		if (cleaned.startsWith("*.")) {
			const suffix = cleaned.slice(1); // includes leading "."
			if (suffix.length > 2 && !suffix.includes("*")) {
				wildcardSuffixes.push(suffix);
			}
			return;
		}
		exact.add(cleaned);
	};

	if (options?.allowedHosts) {
		for (const host of options.allowedHosts) {
			if (typeof host === "string") addEntry(host);
		}
	}

	const envList = env["CONDUIT_ALLOWED_HOSTS"];
	if (typeof envList === "string" && envList.trim().length > 0) {
		for (const part of envList.split(/[,\s]+/)) {
			if (part) addEntry(part);
		}
	}

	for (const key of [
		"CONDUIT_TAILNET_HOST",
		"CONDUIT_LAN_HOST",
		"CONDUIT_PUBLIC_HOST",
		"CONDUIT_HOST",
	]) {
		const val = env[key];
		if (typeof val === "string" && val.trim().length > 0) {
			addEntry(val);
		}
	}

	return { exact, wildcardSuffixes };
}

/**
 * Returns true if `hostname` (without port) is permitted by the strict `Host`
 * allowlist (loopback, this host's own network interface IPs, or explicitly
 * configured Tailnet/LAN hostnames). Rejects arbitrary external domain names
 * to prevent DNS-rebinding attacks against loopback/Tailnet deployments.
 */
export function isAllowedHostHeader(
	hostname: string,
	options?: OriginTrustOptions,
): boolean {
	const host = normalizeHostname(hostname);
	if (!host) return false;

	if (LOOPBACK_HOSTNAMES.has(host)) return true;

	const { exact, wildcardSuffixes } = getConfiguredHostRules(options);
	if (exact.has(host)) return true;
	for (const suffix of wildcardSuffixes) {
		if (host.endsWith(suffix) && host.length > suffix.length) {
			return true;
		}
	}

	// Allow direct requests targeting this machine's own bound LAN/Tailscale IP
	// literals (immune to DNS rebinding since they are not attacker domains).
	if (getLocalInterfaceIps().has(host)) return true;

	return false;
}

/**
 * Returns true when the client-facing connection is HTTPS — either directly via
 * TLS or through an explicitly trusted loopback reverse proxy
 * (`CONDUIT_TRUST_PROXY=1` / `options.trustProxy`) sending
 * `X-Forwarded-Proto: https`.
 */
export function isHttpsRequest(
	req: IncomingMessage,
	isTls: boolean,
	options?: OriginTrustOptions,
): boolean {
	if (isTls) return true;
	if (!isProxyTrusted(req, options)) return false;
	return (
		firstHeaderValue(req.headers["x-forwarded-proto"])?.toLowerCase() ===
		"https"
	);
}

/**
 * Derive the expected client-facing origin (`scheme://host[:port]`) for a
 * request. Trusts `X-Forwarded-Host` and `X-Forwarded-Proto` ONLY when the TCP
 * peer is loopback AND explicit proxy trust is enabled (`CONDUIT_TRUST_PROXY=1`
 * or `options.trustProxy`). Enforces the strict `Host` allowlist to prevent
 * DNS rebinding.
 */
export function expectedRequestOrigin(
	req: IncomingMessage,
	isTls: boolean,
	options?: OriginTrustOptions,
): string | null {
	const proto = isHttpsRequest(req, isTls, options) ? "https:" : "http:";
	const rawHost =
		(isProxyTrusted(req, options)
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
	if (!isAllowedHostHeader(expected.hostname, options)) {
		return null;
	}
	return expected.origin;
}

/**
 * Validate that a request's `Origin` header is a valid http(s) origin matching
 * the expected client-facing origin (exact scheme + host + port) and passes the
 * `Host` allowlist.
 */
export function isSameOriginHeader(
	req: IncomingMessage,
	isTls: boolean,
	options?: OriginTrustOptions,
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
	const expected = expectedRequestOrigin(req, isTls, options);
	return expected !== null && parsed.origin === expected;
}

/**
 * Validate WebSocket upgrade origin against Cross-Site WebSocket Hijacking
 * (CSWSH). Requires an exact same-origin `Origin` header against an allowlisted
 * host and rejects cross-site or same-site (cross-port) `Sec-Fetch-Site` values
 * when present.
 */
export function isAllowedWsOrigin(
	req: IncomingMessage,
	isTls: boolean,
	options?: OriginTrustOptions,
): boolean {
	if (!isSameOriginHeader(req, isTls, options)) return false;
	const secFetchSite = firstHeaderValue(
		req.headers["sec-fetch-site"],
	)?.toLowerCase();
	if (secFetchSite !== undefined && secFetchSite !== "same-origin") {
		return false;
	}
	return true;
}
