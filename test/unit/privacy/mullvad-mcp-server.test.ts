import { mkdtempSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createMullvadMcpServer,
	MULLVAD_MCP_DISABLED_ERROR,
	MULLVAD_UNVERIFIED_ERROR,
	type MullvadMcpBackend,
	type MullvadMcpServer,
	UNTRUSTED_WEB_DATA_WARNING,
	validatePublicHttpsUrl,
} from "../../../src/lib/privacy/mullvad-mcp-server.js";

const tempDirs: string[] = [];
const activeServers: MullvadMcpServer[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "conduit-mullvad-mcp-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (activeServers.length > 0) {
		const srv = activeServers.pop();
		if (srv) await srv.close();
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function createMockBackend(): MullvadMcpBackend & {
	searchDirect: ReturnType<typeof vi.fn>;
	readDirect: ReturnType<typeof vi.fn>;
} {
	return {
		searchDirect: vi.fn().mockResolvedValue([
			{
				url: "https://docs.svelte.dev/docs/svelte/overview",
				title: "Svelte Docs",
				snippet: "Svelte 5 runes guide",
			},
			{
				url: "https://developer.mozilla.org/en-US/docs/Web/API",
				title: "MDN Web APIs",
				snippet: "Standard web APIs",
			},
		]),
		readDirect: vi
			.fn()
			.mockResolvedValue("# Svelte 5\nRunes are reactive primitives."),
	};
}

async function postRpc(
	url: string,
	token: string | undefined,
	body: unknown,
): Promise<{ status: number; json: Record<string, unknown> | null }> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
	};
	if (token !== undefined) {
		headers["Authorization"] = `Bearer ${token}`;
	}
	const res = await fetch(url, {
		method: "POST",
		headers,
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
	const text = await res.text();
	return {
		status: res.status,
		json: text ? (JSON.parse(text) as Record<string, unknown>) : null,
	};
}

function postOverUnixSocket(
	socketPath: string,
	token: string,
	body: unknown,
): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const payload = JSON.stringify(body);
		const req = http.request(
			{
				socketPath,
				path: "/mcp",
				method: "POST",
				headers: {
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
					"Content-Length": Buffer.byteLength(payload),
				},
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () => {
					resolve({
						status: res.statusCode ?? 0,
						body: Buffer.concat(chunks).toString("utf8"),
					});
				});
			},
		);
		req.on("error", reject);
		req.end(payload);
	});
}

describe("MullvadMcpServer", () => {
	it("enforces fail-closed Bearer auth (401 on missing/invalid, 200 on valid) and hides token on inspect/toJSON", async () => {
		const backend = createMockBackend();
		const server = createMullvadMcpServer({ backend, port: 0 });
		activeServers.push(server);
		const addr = await server.start();
		const url = addr.url as string;

		expect(server.token).toMatch(/^[a-f0-9]{64}$/);
		expect(JSON.stringify(server)).not.toContain(server.token);
		expect(inspect(server)).not.toContain(server.token);

		// Missing Authorization header -> 401
		const missing = await postRpc(url, undefined, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/list",
		});
		expect(missing.status).toBe(401);

		// Wrong token -> 401
		const wrong = await postRpc(url, "0".repeat(64), {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/list",
		});
		expect(wrong.status).toBe(401);

		// Short/malformed token -> 401
		const shortTok = await postRpc(url, "abc", {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/list",
		});
		expect(shortTok.status).toBe(401);

		// Valid token -> 200
		const ok = await postRpc(url, server.token, {
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2025-03-26" },
		});
		expect(ok.status).toBe(200);
		expect(ok.json?.["result"]).toMatchObject({
			protocolVersion: "2025-03-26",
			capabilities: { tools: {} },
		});

		// notifications/initialized -> 202 Accepted
		const notif = await postRpc(url, server.token, {
			jsonrpc: "2.0",
			method: "notifications/initialized",
		});
		expect(notif.status).toBe(202);
	});

	it("listens on a mode-0600 Unix domain socket and serves MCP requests", async () => {
		const dir = makeTempDir();
		const socketPath = join(dir, "mullvad-mcp.sock");
		const backend = createMockBackend();
		const server = createMullvadMcpServer({ backend, socketPath });
		activeServers.push(server);
		await server.start();

		const mode = statSync(socketPath).mode & 0o777;
		expect(mode).toBe(0o600);

		const res = await postOverUnixSocket(socketPath, server.token, {
			jsonrpc: "2.0",
			id: "uds-1",
			method: "tools/list",
		});
		expect(res.status).toBe(200);
		const parsed = JSON.parse(res.body) as {
			result: { tools: Array<{ name: string }> };
		};
		expect(parsed.result.tools.map((t) => t.name)).toEqual([
			"private_web_search",
			"private_web_fetch",
		]);
	});

	it("exposes ONLY the 2 read-only tools via tools/list", async () => {
		const backend = createMockBackend();
		const server = createMullvadMcpServer({ backend, port: 0 });
		activeServers.push(server);
		const { url } = await server.start();

		const res = await postRpc(url as string, server.token, {
			jsonrpc: "2.0",
			id: 2,
			method: "tools/list",
		});
		expect(res.status).toBe(200);
		const tools = (
			res.json?.["result"] as {
				tools: Array<{
					name: string;
					annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
				}>;
			}
		).tools;
		expect(tools).toHaveLength(2);
		expect(tools.map((t) => t.name)).toEqual([
			"private_web_search",
			"private_web_fetch",
		]);
		for (const tool of tools) {
			expect(tool.annotations?.readOnlyHint).toBe(true);
			expect(tool.annotations?.destructiveHint).toBe(false);
		}
	});

	it("executes private_web_search with clamped maxResults and untrusted-data wrapper", async () => {
		const backend = createMockBackend();
		const server = createMullvadMcpServer({ backend, port: 0 });
		activeServers.push(server);
		const { url } = await server.start();

		const res = await postRpc(url as string, server.token, {
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: {
				name: "private_web_search",
				arguments: { query: "svelte 5 runes", maxResults: 99 },
			},
		});

		expect(res.status).toBe(200);
		expect(backend.searchDirect).toHaveBeenCalledWith("svelte 5 runes", {
			maxResults: 5,
		});
		const result = res.json?.["result"] as {
			isError?: boolean;
			content: Array<{ text: string }>;
		};
		expect(result.isError).toBeUndefined();
		expect(result.content[0]?.text).toContain(UNTRUSTED_WEB_DATA_WARNING);
		expect(result.content[0]?.text).toContain("Svelte Docs");
	});

	it("rejects invalid search queries (empty, >400 chars, control chars) without calling backend", async () => {
		const backend = createMockBackend();
		const server = createMullvadMcpServer({ backend, port: 0 });
		activeServers.push(server);
		const { url } = await server.start();

		for (const badQuery of [
			"",
			"   ",
			"a".repeat(401),
			"hello\u0000world",
			"line1\nline2",
		]) {
			const res = await postRpc(url as string, server.token, {
				jsonrpc: "2.0",
				id: 4,
				method: "tools/call",
				params: {
					name: "private_web_search",
					arguments: { query: badQuery },
				},
			});
			const result = res.json?.["result"] as {
				isError?: boolean;
				content: Array<{ text: string }>;
			};
			expect(result.isError).toBe(true);
			expect(result.content[0]?.text).toContain("INVALID_INPUT");
		}
		expect(backend.searchDirect).not.toHaveBeenCalled();
	});

	it("executes private_web_fetch with maxChars=6000 and untrusted-data wrapper", async () => {
		const backend = createMockBackend();
		const server = createMullvadMcpServer({ backend, port: 0 });
		activeServers.push(server);
		const { url } = await server.start();

		const res = await postRpc(url as string, server.token, {
			jsonrpc: "2.0",
			id: 5,
			method: "tools/call",
			params: {
				name: "private_web_fetch",
				arguments: { url: "https://docs.svelte.dev/docs/svelte/overview" },
			},
		});

		expect(res.status).toBe(200);
		expect(backend.readDirect).toHaveBeenCalledWith(
			"https://docs.svelte.dev/docs/svelte/overview",
			{ maxChars: 6000 },
		);
		const result = res.json?.["result"] as {
			isError?: boolean;
			content: Array<{ text: string }>;
		};
		expect(result.isError).toBeUndefined();
		expect(result.content[0]?.text).toContain(UNTRUSTED_WEB_DATA_WARNING);
		expect(result.content[0]?.text).toContain("Runes are reactive primitives.");
	});

	it("hard-blocks SECRET_DETECTED on raw & URL-encoded search queries and fetch URLs with zero backend calls", async () => {
		const backend = createMockBackend();
		const server = createMullvadMcpServer({ backend, port: 0 });
		activeServers.push(server);
		const { url } = await server.start();

		const rawAnthropicKey = "sk-ant-api03-secretvalue1234567890abcdef";
		const encodedAnthropicKey = encodeURIComponent(rawAnthropicKey).replaceAll(
			"-",
			"%2D",
		);
		const rawGithubToken = "ghp_1234567890abcdefghij1234567890";

		// 1. Raw secret in search query
		const r1 = await postRpc(url as string, server.token, {
			jsonrpc: "2.0",
			id: 10,
			method: "tools/call",
			params: {
				name: "private_web_search",
				arguments: { query: `error with ${rawAnthropicKey}` },
			},
		});
		const t1 = r1.json?.["result"] as {
			isError: boolean;
			content: Array<{ text: string }>;
		};
		expect(t1.isError).toBe(true);
		expect(t1.content[0]?.text).toContain("SECRET_DETECTED");
		expect(t1.content[0]?.text).not.toContain(rawAnthropicKey);

		// 2. Raw secret in fetch URL
		const r2 = await postRpc(url as string, server.token, {
			jsonrpc: "2.0",
			id: 11,
			method: "tools/call",
			params: {
				name: "private_web_fetch",
				arguments: { url: `https://example.com/docs?token=${rawGithubToken}` },
			},
		});
		const t2 = r2.json?.["result"] as {
			isError: boolean;
			content: Array<{ text: string }>;
		};
		expect(t2.isError).toBe(true);
		expect(t2.content[0]?.text).toContain("SECRET_DETECTED");
		expect(t2.content[0]?.text).not.toContain(rawGithubToken);

		// 3. URL-encoded secret in fetch URL
		const r3 = await postRpc(url as string, server.token, {
			jsonrpc: "2.0",
			id: 12,
			method: "tools/call",
			params: {
				name: "private_web_fetch",
				arguments: { url: `https://example.com/docs?k=${encodedAnthropicKey}` },
			},
		});
		const t3 = r3.json?.["result"] as {
			isError: boolean;
			content: Array<{ text: string }>;
		};
		expect(t3.isError).toBe(true);
		expect(t3.content[0]?.text).toContain("SECRET_DETECTED");
		expect(t3.content[0]?.text).not.toContain(rawAnthropicKey);

		// 4. Sensitive query param assignment (api_key=...)
		const r4 = await postRpc(url as string, server.token, {
			jsonrpc: "2.0",
			id: 13,
			method: "tools/call",
			params: {
				name: "private_web_fetch",
				arguments: {
					url: "https://example.com/docs?api_key=my_prod_secret_998877",
				},
			},
		});
		const t4 = r4.json?.["result"] as {
			isError: boolean;
			content: Array<{ text: string }>;
		};
		expect(t4.isError).toBe(true);
		expect(t4.content[0]?.text).toContain("SECRET_DETECTED");
		expect(t4.content[0]?.text).not.toContain("my_prod_secret_998877");

		expect(backend.searchDirect).not.toHaveBeenCalled();
		expect(backend.readDirect).not.toHaveBeenCalled();
	});

	it("refuses SSRF targets (.ts.net, private/public IP literals, non-443, http:, userinfo, .local/.internal/.onion)", async () => {
		const blockedUrls = [
			"http://example.com/page",
			"https://example.com:8443/page",
			"https://user@example.com/page",
			"https://127.0.0.1/admin",
			"https://169.254.169.254/latest/meta-data",
			"https://10.0.0.1/status",
			"https://100.64.0.1/status",
			"https://8.8.8.8/",
			"https://2130706433/",
			"https://[::1]/",
			"https://localhost/secret",
			"https://intranet/secret",
			"https://printer.local/status",
			"https://metadata.google.internal/",
			"https://app.localhost/",
			"https://router.home/",
			"https://staging.test/",
			"https://broken.invalid/",
			"https://hidden.onion/",
			"https://node.tailnet.ts.net/",
			"https://example.com./trailing-dot",
		];

		for (const badUrl of blockedUrls) {
			expect(validatePublicHttpsUrl(badUrl).ok, badUrl).toBe(false);
		}

		// Also verify end-to-end through the MCP server
		const backend = createMockBackend();
		const server = createMullvadMcpServer({ backend, port: 0 });
		activeServers.push(server);
		const { url } = await server.start();

		for (const badUrl of [
			"https://node.tailnet.ts.net/api",
			"https://127.0.0.1/api",
			"https://10.0.0.5/api",
			"https://example.com:8443/",
		]) {
			const res = await postRpc(url as string, server.token, {
				jsonrpc: "2.0",
				id: 20,
				method: "tools/call",
				params: { name: "private_web_fetch", arguments: { url: badUrl } },
			});
			const result = res.json?.["result"] as {
				isError?: boolean;
				content: Array<{ text: string }>;
			};
			expect(result.isError, badUrl).toBe(true);
			expect(result.content[0]?.text, badUrl).toContain("INVALID_URL");
		}
		expect(backend.readDirect).not.toHaveBeenCalled();
	});

	it("enforces sliding-window rate limit of 10 calls/min and recovers after window passes", async () => {
		let fakeNow = 1_000_000;
		const backend = createMockBackend();
		const server = createMullvadMcpServer({
			backend,
			port: 0,
			now: () => fakeNow,
		});
		activeServers.push(server);
		const { url } = await server.start();

		for (let i = 0; i < 10; i++) {
			const res = await postRpc(url as string, server.token, {
				jsonrpc: "2.0",
				id: i + 1,
				method: "tools/call",
				params: { name: "private_web_search", arguments: { query: `q-${i}` } },
			});
			expect(res.status).toBe(200);
		}

		// 11th call within same minute -> 429 rate-limit error
		const limited = await postRpc(url as string, server.token, {
			jsonrpc: "2.0",
			id: 11,
			method: "tools/call",
			params: { name: "private_web_search", arguments: { query: "q-11" } },
		});
		expect(limited.status).toBe(429);
		expect(
			(limited.json?.["error"] as { code?: number; message?: string })?.code,
		).toBe(-32029);

		// Advance clock past 60s window -> next call succeeds
		fakeNow += 60_001;
		const recovered = await postRpc(url as string, server.token, {
			jsonrpc: "2.0",
			id: 12,
			method: "tools/call",
			params: { name: "private_web_search", arguments: { query: "q-12" } },
		});
		expect(recovered.status).toBe(200);
	});

	it("enforces max 2 concurrent in-flight tool calls with HTTP 429", async () => {
		const resolvers: Array<() => void> = [];
		const backend: MullvadMcpBackend = {
			searchDirect: vi.fn(
				() =>
					new Promise<Array<{ url: string; title: string; snippet: string }>>(
						(resolve) => {
							resolvers.push(() => resolve([]));
						},
					),
			),
			readDirect: vi.fn().mockResolvedValue("ok"),
		};

		const server = createMullvadMcpServer({ backend, port: 0 });
		activeServers.push(server);
		const { url } = await server.start();

		const p1 = postRpc(url as string, server.token, {
			jsonrpc: "2.0",
			id: "c1",
			method: "tools/call",
			params: { name: "private_web_search", arguments: { query: "one" } },
		});
		const p2 = postRpc(url as string, server.token, {
			jsonrpc: "2.0",
			id: "c2",
			method: "tools/call",
			params: { name: "private_web_search", arguments: { query: "two" } },
		});

		// Wait until both calls have entered backend.searchDirect
		await vi.waitFor(() => {
			expect(resolvers).toHaveLength(2);
		});

		// 3rd concurrent call -> 429
		const p3 = await postRpc(url as string, server.token, {
			jsonrpc: "2.0",
			id: "c3",
			method: "tools/call",
			params: { name: "private_web_search", arguments: { query: "three" } },
		});
		expect(p3.status).toBe(429);
		expect((p3.json?.["error"] as { message?: string })?.message).toContain(
			"concurrent",
		);

		// Release in-flight calls and verify cleanup allows another call
		for (const r of resolvers) r();
		const [r1, r2] = await Promise.all([p1, p2]);
		expect(r1.status).toBe(200);
		expect(r2.status).toBe(200);
	});

	it("fails closed on backend/Mullvad errors without leaking stack traces or host IPs", async () => {
		const onBackendError = vi.fn();
		const backend: MullvadMcpBackend = {
			searchDirect: vi
				.fn()
				.mockRejectedValue(
					new Error("ECONNREFUSED 192.168.1.42:8754 internal stack detail"),
				),
			readDirect: vi
				.fn()
				.mockRejectedValue(
					new Error("503 Mullvad exit check failed from 10.64.0.1"),
				),
		};

		const server = createMullvadMcpServer({
			backend,
			port: 0,
			onBackendError,
		});
		activeServers.push(server);
		const { url } = await server.start();

		const searchErr = await postRpc(url as string, server.token, {
			jsonrpc: "2.0",
			id: 30,
			method: "tools/call",
			params: {
				name: "private_web_search",
				arguments: { query: "vitest mock" },
			},
		});
		expect(searchErr.status).toBe(200);
		const searchRes = searchErr.json?.["result"] as {
			isError?: boolean;
			content: Array<{ text: string }>;
		};
		expect(searchRes.isError).toBe(true);
		expect(searchRes.content[0]?.text).toBe(MULLVAD_UNVERIFIED_ERROR);
		expect(searchRes.content[0]?.text).not.toContain("192.168.1.42");

		const fetchErr = await postRpc(url as string, server.token, {
			jsonrpc: "2.0",
			id: 31,
			method: "tools/call",
			params: {
				name: "private_web_fetch",
				arguments: { url: "https://docs.svelte.dev/" },
			},
		});
		const fetchRes = fetchErr.json?.["result"] as {
			isError?: boolean;
			content: Array<{ text: string }>;
		};
		expect(fetchRes.isError).toBe(true);
		expect(fetchRes.content[0]?.text).toBe(MULLVAD_UNVERIFIED_ERROR);
		expect(fetchRes.content[0]?.text).not.toContain("10.64.0.1");
		expect(onBackendError).toHaveBeenCalledTimes(2);
	});

	it("fails closed immediately when disabled via isEnabled/setEnabled and honors runtime maxResults & maxFetchChars hooks", async () => {
		let maxResults = 2;
		let maxFetchChars = 3200;
		const backend: MullvadMcpBackend = {
			searchDirect: vi.fn().mockResolvedValue([
				{ url: "https://example.org/1", title: "1", snippet: "s1" },
				{ url: "https://example.org/2", title: "2", snippet: "s2" },
				{ url: "https://example.org/3", title: "3", snippet: "s3" },
			]),
			readDirect: vi.fn().mockResolvedValue("A".repeat(5000)),
		};

		const server = createMullvadMcpServer({
			backend,
			port: 0,
			isEnabled: () => false,
			getMaxResults: () => maxResults,
			getMaxFetchChars: () => maxFetchChars,
		});
		activeServers.push(server);
		const { url } = await server.start();

		// Disabled initially: tools/list returns [], tools/call fails closed with MULLVAD_MCP_DISABLED
		const listDisabled = await postRpc(url as string, server.token, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/list",
		});
		expect(
			(listDisabled.json?.["result"] as { tools: unknown[] }).tools,
		).toEqual([]);

		const callDisabled = await postRpc(url as string, server.token, {
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: {
				name: "private_web_search",
				arguments: { query: "svelte" },
			},
		});
		const disabledRes = callDisabled.json?.["result"] as {
			isError?: boolean;
			content: Array<{ text: string }>;
		};
		expect(disabledRes.isError).toBe(true);
		expect(disabledRes.content[0]?.text).toBe(MULLVAD_MCP_DISABLED_ERROR);
		expect(backend.searchDirect).not.toHaveBeenCalled();

		// Live toggle ON via setEnabled(true): tools/list exposes both tools, runtime limits apply
		server.setEnabled(true);
		const listEnabled = await postRpc(url as string, server.token, {
			jsonrpc: "2.0",
			id: 3,
			method: "tools/list",
		});
		expect(
			(listEnabled.json?.["result"] as { tools: unknown[] }).tools,
		).toHaveLength(2);

		// Requesting maxResults=5 is capped by runtime getMaxResults()=2
		const searchOk = await postRpc(url as string, server.token, {
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: {
				name: "private_web_search",
				arguments: { query: "svelte", maxResults: 5 },
			},
		});
		expect(searchOk.status).toBe(200);
		expect(backend.searchDirect).toHaveBeenCalledWith("svelte", {
			maxResults: 2,
		});

		// Fetch respects runtime getMaxFetchChars()=3200
		const fetchOk = await postRpc(url as string, server.token, {
			jsonrpc: "2.0",
			id: 5,
			method: "tools/call",
			params: {
				name: "private_web_fetch",
				arguments: { url: "https://docs.svelte.dev/" },
			},
		});
		expect(fetchOk.status).toBe(200);
		expect(backend.readDirect).toHaveBeenCalledWith(
			"https://docs.svelte.dev/",
			{
				maxChars: 3200,
			},
		);

		// Toggle back OFF live -> immediately fails closed again
		server.setEnabled(false);
		maxResults = 5;
		maxFetchChars = 6000;
		const callDisabledAgain = await postRpc(url as string, server.token, {
			jsonrpc: "2.0",
			id: 6,
			method: "tools/call",
			params: {
				name: "private_web_fetch",
				arguments: { url: "https://docs.svelte.dev/" },
			},
		});
		const disabledAgain = callDisabledAgain.json?.["result"] as {
			isError?: boolean;
			content: Array<{ text: string }>;
		};
		expect(disabledAgain.isError).toBe(true);
		expect(disabledAgain.content[0]?.text).toBe(MULLVAD_MCP_DISABLED_ERROR);
		expect(backend.readDirect).toHaveBeenCalledTimes(1);
	});
});
