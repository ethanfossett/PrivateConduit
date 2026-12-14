import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import {
	expectedRequestOrigin,
	isAllowedHostHeader,
	isAllowedWsOrigin,
	isHttpsRequest,
	isLoopbackAddress,
	isProxyTrusted,
	isSameOriginHeader,
} from "../../../src/lib/server/origin.js";

function fakeReq(
	headers: Record<string, string | undefined>,
	remoteAddress = "127.0.0.1",
): IncomingMessage {
	return {
		headers,
		socket: { remoteAddress },
	} as unknown as IncomingMessage;
}

describe("origin & proxy-trust helpers", () => {
	it("recognizes IPv4, IPv6, and IPv4-mapped loopback addresses only", () => {
		expect(isLoopbackAddress("127.0.0.1")).toBe(true);
		expect(isLoopbackAddress("::1")).toBe(true);
		expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true);
		expect(isLoopbackAddress("100.64.0.1")).toBe(false);
		expect(isLoopbackAddress("192.168.1.5")).toBe(false);
		expect(isLoopbackAddress(undefined)).toBe(false);
	});

	it("ignores X-Forwarded-Proto and X-Forwarded-Host from loopback unless trustProxy / CONDUIT_TRUST_PROXY=1 is enabled", () => {
		const proxied = fakeReq(
			{
				host: "127.0.0.1:2646",
				"x-forwarded-proto": "https",
				"x-forwarded-host": "node.tailnet.ts.net:8457",
			},
			"127.0.0.1",
		);

		// Default (no proxy trust): X-Forwarded-* headers are ignored even from loopback
		expect(isProxyTrusted(proxied, { env: {} })).toBe(false);
		expect(isHttpsRequest(proxied, false, { env: {} })).toBe(false);
		expect(
			expectedRequestOrigin(proxied, false, {
				env: {},
				allowedHosts: ["node.tailnet.ts.net"],
			}),
		).toBe("http://127.0.0.1:2646");

		// Explicit trustProxy + allowlisted Tailnet host: trusted
		const trustedOpts = {
			trustProxy: true,
			allowedHosts: ["node.tailnet.ts.net"],
			env: {},
		};
		expect(isProxyTrusted(proxied, trustedOpts)).toBe(true);
		expect(isHttpsRequest(proxied, false, trustedOpts)).toBe(true);
		expect(expectedRequestOrigin(proxied, false, trustedOpts)).toBe(
			"https://node.tailnet.ts.net:8457",
		);

		// Env-based CONDUIT_TRUST_PROXY=1 + CONDUIT_ALLOWED_HOSTS works identically
		const envOpts = {
			env: {
				CONDUIT_TRUST_PROXY: "1",
				CONDUIT_ALLOWED_HOSTS: "node.tailnet.ts.net",
			},
		};
		expect(isHttpsRequest(proxied, false, envOpts)).toBe(true);
		expect(expectedRequestOrigin(proxied, false, envOpts)).toBe(
			"https://node.tailnet.ts.net:8457",
		);

		// Non-loopback peer spoofing forwarded headers must be ignored even when trustProxy=true
		const spoofed = fakeReq(
			{
				host: "192.168.1.10:2646",
				"x-forwarded-proto": "https",
				"x-forwarded-host": "evil.example",
			},
			"192.168.1.99",
		);
		expect(
			isHttpsRequest(spoofed, false, {
				trustProxy: true,
				allowedHosts: ["192.168.1.10"],
				env: {},
			}),
		).toBe(false);
		expect(
			expectedRequestOrigin(spoofed, false, {
				trustProxy: true,
				allowedHosts: ["192.168.1.10"],
				env: {},
			}),
		).toBe("http://192.168.1.10:2646");
	});

	it("enforces strict Host allowlist to prevent DNS rebinding", () => {
		expect(isAllowedHostHeader("localhost", { env: {} })).toBe(true);
		expect(isAllowedHostHeader("127.0.0.1", { env: {} })).toBe(true);
		expect(isAllowedHostHeader("[::1]", { env: {} })).toBe(true);
		expect(isAllowedHostHeader("evil.example", { env: {} })).toBe(false);
		expect(isAllowedHostHeader("rebind.attacker.com", { env: {} })).toBe(false);

		// DNS rebinding attempt: attacker domain resolves to 127.0.0.1 and matches Origin
		const rebindingReq = fakeReq({
			host: "evil.example:2646",
			origin: "http://evil.example:2646",
			"sec-fetch-site": "same-origin",
		});
		expect(expectedRequestOrigin(rebindingReq, false, { env: {} })).toBeNull();
		expect(isSameOriginHeader(rebindingReq, false, { env: {} })).toBe(false);
		expect(isAllowedWsOrigin(rebindingReq, false, { env: {} })).toBe(false);

		// Wildcard allowlist entry matches subdomain only, never bare domain or unrelated host
		const wildcardOpts = { env: { CONDUIT_ALLOWED_HOSTS: "*.my-tail.ts.net" } };
		expect(isAllowedHostHeader("box.my-tail.ts.net", wildcardOpts)).toBe(true);
		expect(isAllowedHostHeader("my-tail.ts.net", wildcardOpts)).toBe(false);
		expect(isAllowedHostHeader("evil.example", wildcardOpts)).toBe(false);
	});

	it("validates exact Origin matching including scheme and port", () => {
		const ok = fakeReq({
			host: "127.0.0.1:2646",
			origin: "http://127.0.0.1:2646",
		});
		expect(isSameOriginHeader(ok, false)).toBe(true);

		const wrongPort = fakeReq({
			host: "127.0.0.1:2646",
			origin: "http://127.0.0.1:3000",
		});
		expect(isSameOriginHeader(wrongPort, false)).toBe(false);

		const wrongScheme = fakeReq({
			host: "127.0.0.1:2646",
			origin: "https://127.0.0.1:2646",
		});
		expect(isSameOriginHeader(wrongScheme, false)).toBe(false);

		const nullOrigin = fakeReq({
			host: "127.0.0.1:2646",
			origin: "null",
		});
		expect(isSameOriginHeader(nullOrigin, false)).toBe(false);
	});

	it("enforces CSWSH WebSocket origin checks across direct and Tailscale Serve requests", () => {
		const trustedOpts = {
			trustProxy: true,
			allowedHosts: ["node.tailnet.ts.net"],
			env: {},
		};
		// Same-origin Tailscale Serve WS upgrade allowed when proxy trust & host allowlist configured
		expect(
			isAllowedWsOrigin(
				fakeReq({
					host: "127.0.0.1:2646",
					"x-forwarded-proto": "https",
					"x-forwarded-host": "node.tailnet.ts.net:8457",
					origin: "https://node.tailnet.ts.net:8457",
					"sec-fetch-site": "same-origin",
				}),
				false,
				trustedOpts,
			),
		).toBe(true);

		// Missing Origin rejected
		expect(isAllowedWsOrigin(fakeReq({ host: "127.0.0.1:2646" }), false)).toBe(
			false,
		);

		// Cross-site Origin rejected
		expect(
			isAllowedWsOrigin(
				fakeReq({
					host: "127.0.0.1:2646",
					origin: "https://evil.example",
					"sec-fetch-site": "cross-site",
				}),
				false,
			),
		).toBe(false);

		// Same-site cross-port Sec-Fetch-Site rejected even if Origin were spoofed
		expect(
			isAllowedWsOrigin(
				fakeReq({
					host: "127.0.0.1:2646",
					origin: "http://127.0.0.1:2646",
					"sec-fetch-site": "same-site",
				}),
				false,
			),
		).toBe(false);
	});
});
