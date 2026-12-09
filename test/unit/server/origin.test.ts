import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import {
	expectedRequestOrigin,
	isAllowedWsOrigin,
	isHttpsRequest,
	isLoopbackAddress,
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

	it("trusts X-Forwarded-Proto and X-Forwarded-Host only from loopback peers", () => {
		const proxied = fakeReq(
			{
				host: "127.0.0.1:2646",
				"x-forwarded-proto": "https",
				"x-forwarded-host": "node.tailnet.ts.net:8457",
			},
			"127.0.0.1",
		);
		expect(isHttpsRequest(proxied, false)).toBe(true);
		expect(expectedRequestOrigin(proxied, false)).toBe(
			"https://node.tailnet.ts.net:8457",
		);

		// Non-loopback peer spoofing forwarded headers must be ignored
		const spoofed = fakeReq(
			{
				host: "192.168.1.10:2646",
				"x-forwarded-proto": "https",
				"x-forwarded-host": "evil.example",
			},
			"192.168.1.99",
		);
		expect(isHttpsRequest(spoofed, false)).toBe(false);
		expect(expectedRequestOrigin(spoofed, false)).toBe(
			"http://192.168.1.10:2646",
		);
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
		// Same-origin Tailscale Serve WS upgrade allowed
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
