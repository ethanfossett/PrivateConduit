import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthManager } from "../../../src/lib/auth.js";
import { Daemon } from "../../../src/lib/daemon/daemon.js";
import {
	MullvadSearchError,
	MullvadSearchService,
} from "../../../src/lib/privacy/mullvad-search.js";
import {
	DEFAULT_MULLVAD_RUNTIME_SETTINGS,
	type MullvadRuntimeSettings,
} from "../../../src/lib/relay/relay-settings.js";
import {
	RequestRouter,
	type RequestRouterDeps,
} from "../../../src/lib/server/http-router.js";
import type { MullvadControlAdapter } from "../../../src/lib/server/routes/research.js";

const FAKE_ANTHROPIC_KEY = "sk-ant-api03-1234567890abcdef1234567890";

async function startRouterServer(overrides: Partial<RequestRouterDeps> = {}) {
	const auth = overrides.auth ?? new AuthManager();
	const router = new RequestRouter({
		auth,
		staticDir: "/tmp/nonexistent-static",
		getProjects: () => [
			{
				slug: "my-app",
				directory: "/tmp/my-app",
				title: "My App",
				status: "ready",
			},
		],
		port: 0,
		isTls: false,
		...overrides,
	});

	const server = createServer((req, res) => {
		void router.handleRequest(req, res);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		server,
		router,
		port,
		url: (path: string) => `http://127.0.0.1:${port}${path}`,
	};
}

async function stopServer(server: Server | undefined) {
	if (!server) return;
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe("Research HTTP routes & /api/status Mullvad health", () => {
	let server: Server | undefined;

	afterEach(async () => {
		await stopServer(server);
		server = undefined;
	});

	it("gates all research endpoints strictly behind PIN auth and enforces x-conduit-request CSRF header", async () => {
		const auth = new AuthManager();
		auth.setPin("123456");
		const lookup = vi.fn(async () => [
			{ url: "https://example.org/doc", title: "Doc", snippet: "Snippet" },
		]);
		const readPage = vi.fn(async () => "Page content");
		const verifyMullvad = vi.fn(async () => true);
		const mullvadSearch = new MullvadSearchService({
			backend: { lookup, readPage, verifyMullvad },
		});

		const app = await startRouterServer({ auth, mullvadSearch });
		server = app.server;

		// Unauthenticated requests -> 401 AUTH_REQUIRED
		expect((await fetch(app.url("/api/privacy/research/status"))).status).toBe(
			401,
		);
		expect(
			(
				await fetch(app.url("/api/code/my-app/research/search"), {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"x-conduit-request": "1",
					},
					body: JSON.stringify({ sessionId: "ses_1", query: "svelte" }),
				})
			).status,
		).toBe(401);
		expect(
			(
				await fetch(app.url("/api/code/my-app/research/read"), {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"x-conduit-request": "1",
					},
					body: JSON.stringify({
						sessionId: "ses_1",
						searchId: "id-1",
						index: 0,
					}),
				})
			).status,
		).toBe(401);

		// Missing x-conduit-request header -> 403 FORBIDDEN (both browser Origin & non-browser)
		expect(
			(
				await fetch(app.url("/api/code/my-app/research/search"), {
					method: "POST",
					headers: {
						"X-Relay-Pin": "123456",
						"Content-Type": "application/json",
						Origin: `http://127.0.0.1:${app.port}`,
					},
					body: JSON.stringify({ sessionId: "ses_1", query: "svelte" }),
				})
			).status,
		).toBe(403);
		expect(
			(
				await fetch(app.url("/api/code/my-app/research/search"), {
					method: "POST",
					headers: {
						"X-Relay-Pin": "123456",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ sessionId: "ses_1", query: "svelte" }),
				})
			).status,
		).toBe(403);
		expect(
			(
				await fetch(app.url("/api/code/my-app/research/read"), {
					method: "POST",
					headers: {
						"X-Relay-Pin": "123456",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						sessionId: "ses_1",
						searchId: "id-1",
						index: 0,
					}),
				})
			).status,
		).toBe(403);

		// Cross-origin rejected -> 403
		expect(
			(
				await fetch(app.url("/api/code/my-app/research/search"), {
					method: "POST",
					headers: {
						"X-Relay-Pin": "123456",
						"Content-Type": "application/json",
						"x-conduit-request": "1",
						Origin: "https://evil.example",
					},
					body: JSON.stringify({ sessionId: "ses_1", query: "svelte" }),
				})
			).status,
		).toBe(403);

		expect(lookup).not.toHaveBeenCalled();
	});

	it("handles GET /api/privacy/research/status (?fresh=1), POST search/read, 422 SECRET_DETECTED, and 503 fail-closed", async () => {
		const lookup = vi.fn(async () => [
			{ url: "https://example.org/doc", title: "Doc", snippet: "Snippet" },
		]);
		const readPage = vi.fn(async () => "Extracted page excerpt");
		const verifyMullvad = vi.fn(async () => true);
		const mullvadSearch = new MullvadSearchService({
			backend: { lookup, readPage, verifyMullvad },
		});

		const app = await startRouterServer({ mullvadSearch });
		server = app.server;

		const jsonHeaders = {
			"Content-Type": "application/json",
			"x-conduit-request": "1",
		};

		// GET /api/privacy/research/status caches for 15s; ?fresh=1 re-probes
		const s1 = await fetch(app.url("/api/privacy/research/status"));
		expect(s1.status).toBe(200);
		expect(s1.headers.get("cache-control")).toBe("no-store");
		expect(await s1.json()).toMatchObject({
			mullvad: true,
			configured: true,
			status: "verified",
		});
		expect(verifyMullvad).toHaveBeenCalledTimes(1);

		await fetch(app.url("/api/privacy/research/status"));
		expect(verifyMullvad).toHaveBeenCalledTimes(1);

		verifyMullvad.mockResolvedValueOnce(false);
		const sFresh = await fetch(app.url("/api/privacy/research/status?fresh=1"));
		expect(sFresh.status).toBe(200);
		expect(await sFresh.json()).toMatchObject({
			mullvad: false,
			configured: true,
			status: "blocked",
			errorCode: "exit_unverified",
		});
		expect(verifyMullvad).toHaveBeenCalledTimes(2);

		// 422 SECRET_DETECTED on outbound query secret (zero worker call)
		const secretRes = await fetch(app.url("/api/code/my-app/research/search"), {
			method: "POST",
			headers: jsonHeaders,
			body: JSON.stringify({
				sessionId: "ses_1",
				query: `debug ${FAKE_ANTHROPIC_KEY}`,
			}),
		});
		expect(secretRes.status).toBe(422);
		const secretBody = (await secretRes.json()) as {
			code: string;
			message: string;
			details: { matches: Array<{ maskedPreview: string }> };
		};
		expect(secretBody.code).toBe("SECRET_DETECTED");
		expect(secretBody.details.matches.length).toBeGreaterThan(0);
		expect(secretBody.message).not.toContain(FAKE_ANTHROPIC_KEY);
		expect(lookup).not.toHaveBeenCalled();

		// allowSecretsOnce: true overrides block
		const overrideRes = await fetch(
			app.url("/api/code/my-app/research/search"),
			{
				method: "POST",
				headers: jsonHeaders,
				body: JSON.stringify({
					sessionId: "ses_1",
					query: `debug ${FAKE_ANTHROPIC_KEY}`,
					allowSecretsOnce: true,
				}),
			},
		);
		expect(overrideRes.status).toBe(200);
		expect(lookup).toHaveBeenCalledTimes(1);

		// Clean search + read flow
		const searchRes = await fetch(app.url("/api/code/my-app/research/search"), {
			method: "POST",
			headers: jsonHeaders,
			body: JSON.stringify({
				sessionId: "ses_1",
				query: "svelte 5 runes",
			}),
		});
		expect(searchRes.status).toBe(200);
		const searchData = (await searchRes.json()) as {
			id: string;
			query: string;
			sources: Array<{ url: string; excerpt?: string }>;
		};
		expect(searchData.sources).toHaveLength(1);

		// Cross-session read -> 409 RESEARCH_EXPIRED
		const wrongSessionRead = await fetch(
			app.url("/api/code/my-app/research/read"),
			{
				method: "POST",
				headers: jsonHeaders,
				body: JSON.stringify({
					sessionId: "ses_other",
					searchId: searchData.id,
					index: 0,
				}),
			},
		);
		expect(wrongSessionRead.status).toBe(409);

		// Valid read -> 200 with excerpt
		const readRes = await fetch(app.url("/api/code/my-app/research/read"), {
			method: "POST",
			headers: jsonHeaders,
			body: JSON.stringify({
				sessionId: "ses_1",
				searchId: searchData.id,
				index: 0,
				maxChars: 4000,
			}),
		});
		expect(readRes.status).toBe(200);
		const readData = (await readRes.json()) as {
			sources: Array<{ excerpt?: string }>;
		};
		expect(readData.sources[0]?.excerpt).toBe("Extracted page excerpt");
		expect(readPage).toHaveBeenCalledWith("https://example.org/doc", 4000);

		// Worker 503 failure -> 503 MULLVAD_UNAVAILABLE fail-closed
		lookup.mockRejectedValueOnce(
			new MullvadSearchError(503, "exit_unverified", "Search unavailable."),
		);
		const failRes = await fetch(app.url("/api/code/my-app/research/search"), {
			method: "POST",
			headers: jsonHeaders,
			body: JSON.stringify({
				sessionId: "ses_1",
				query: "fail closed test",
			}),
		});
		expect(failRes.status).toBe(503);
		expect(await failRes.json()).toMatchObject({
			code: "MULLVAD_UNAVAILABLE",
		});

		// Unknown project -> 404
		expect(
			(
				await fetch(app.url("/api/code/unknown-proj/research/search"), {
					method: "POST",
					headers: jsonHeaders,
					body: JSON.stringify({ sessionId: "ses_1", query: "hello" }),
				})
			).status,
		).toBe(404);
	});

	it("includes mullvad health posture in GET /api/status atomically and enforces router isSessionReadOnly on worktree", async () => {
		const verifyMullvad = vi.fn(async () => true);
		const mullvadSearch = new MullvadSearchService({
			backend: {
				lookup: async () => [],
				readPage: async () => "excerpt",
				verifyMullvad,
			},
		});
		const createWorktree = vi.fn(async () => ({ slug: "wt-1" }));
		const isSessionReadOnly = vi.fn(
			(slug: string, sessionId: string) =>
				slug === "my-app" && sessionId === "ses_child_ro",
		);

		const app = await startRouterServer({
			mullvadSearch,
			createWorktree,
			isSessionReadOnly,
			// Reads cached health synchronously (mirrors Daemon.getStatus)
			getStatusResponse: () => ({
				ok: true,
				port: 2633,
				cachedMullvadStatus: mullvadSearch.getCachedHealthStatus().status,
			}),
		});
		server = app.server;

		const statusRes = await fetch(app.url("/api/status?fresh=1"));
		expect(statusRes.status).toBe(200);
		expect(await statusRes.json()).toMatchObject({
			ok: true,
			port: 2633,
			cachedMullvadStatus: "verified",
			mullvad: {
				configured: true,
				status: "verified",
			},
		});

		// RequestRouter forwards isSessionReadOnly (covering child subagents) to POST /api/code/:slug/worktree
		const roWorktreeRes = await fetch(app.url("/api/code/my-app/worktree"), {
			method: "POST",
			headers: {
				"x-conduit-workstation": "1",
				"x-conduit-session-id": "ses_child_ro",
			},
		});
		expect(roWorktreeRes.status).toBe(403);
		expect(await roWorktreeRes.json()).toMatchObject({
			error: { code: "READ_ONLY_BLOCKED" },
		});
		expect(isSessionReadOnly).toHaveBeenCalledWith("my-app", "ses_child_ro");
		expect(createWorktree).not.toHaveBeenCalled();

		const daemon = new Daemon({ port: 4567 });
		const daemonStatus = daemon.getStatus();
		expect(daemonStatus.mullvad).toBeDefined();
		expect(daemonStatus.mullvad?.configured).toBe(
			daemon.mullvadSearch.configured,
		);
	});

	it("handles GET /api/privacy/mullvad, PATCH /settings, POST /verify (with 429 cooldown), surface gating, and per-session domain CRUD", async () => {
		const auth = new AuthManager();
		auth.setPin("654321");

		let fakeNow = 5_000_000;
		const verifyStatus = vi.fn(async () => ({
			verified: true,
			provider: "searxng" as const,
			diagnosticCode: "verified" as const,
		}));
		const lookup = vi.fn(async () => [
			{ url: "https://example.org/1", title: "1", snippet: "s1" },
			{ url: "https://example.org/2", title: "2", snippet: "s2" },
			{ url: "https://example.org/3", title: "3", snippet: "s3" },
		]);
		const readPage = vi.fn(async (_url: string, max?: number) =>
			"R".repeat(max ?? 2400),
		);
		const mullvadSearch = new MullvadSearchService({
			backend: { lookup, readPage, verifyStatus },
			now: () => fakeNow,
		});

		let settings: MullvadRuntimeSettings = {
			...DEFAULT_MULLVAD_RUNTIME_SETTINGS,
		};
		const sessionDomains = new Map<string, Set<string>>();

		const mullvadControl: MullvadControlAdapter = {
			getSettings: () => ({ ...settings }),
			updateSettings: async (patch) => {
				settings = { ...settings, ...patch };
				return { ...settings };
			},
			getCapabilities: (posture) => ({
				workerConfigured: true,
				provider: posture?.provider ?? "searxng",
				mcpSocketConfigured: true,
				mcpServerRunning: true,
				mcpRegisteredCount: settings.agentMcpEnabled ? 1 : 0,
				sandboxed: true,
				networkIsolated: true,
				webBridge: settings.agentMcpEnabled ? "mullvad-mcp" : "none",
				egressMode: settings.agentMcpEnabled ? "mullvad_verified" : "offline",
			}),
			domains: {
				listDomains: async (slug, sid) =>
					[...(sessionDomains.get(`${slug}:${sid}`) ?? [])].sort(),
				addDomain: async (slug, sid, host) => {
					const key = `${slug}:${sid}`;
					const set = sessionDomains.get(key) ?? new Set<string>();
					set.add(host);
					sessionDomains.set(key, set);
					return [...set].sort();
				},
				removeDomain: async (slug, sid, host) => {
					const key = `${slug}:${sid}`;
					const set = sessionDomains.get(key) ?? new Set<string>();
					set.delete(host);
					return [...set].sort();
				},
				clearDomains: async (slug, sid) => {
					sessionDomains.delete(`${slug}:${sid}`);
					return [];
				},
			},
		};

		const app = await startRouterServer({
			auth,
			mullvadSearch,
			mullvadControl,
		});
		server = app.server;

		const pinHeaders = { "X-Relay-Pin": "654321" };
		const mutHeaders = {
			...pinHeaders,
			"Content-Type": "application/json",
			"x-conduit-request": "1",
		};

		// Unauthenticated -> 401
		expect((await fetch(app.url("/api/privacy/mullvad"))).status).toBe(401);
		expect(
			(
				await fetch(app.url("/api/privacy/mullvad/settings"), {
					method: "PATCH",
					headers: {
						"Content-Type": "application/json",
						"x-conduit-request": "1",
					},
					body: JSON.stringify({ interactiveCodeEnabled: false }),
				})
			).status,
		).toBe(401);

		// Missing x-conduit-request on mutations -> 403
		expect(
			(
				await fetch(app.url("/api/privacy/mullvad/settings"), {
					method: "PATCH",
					headers: { ...pinHeaders, "Content-Type": "application/json" },
					body: JSON.stringify({ interactiveCodeEnabled: false }),
				})
			).status,
		).toBe(403);
		expect(
			(
				await fetch(app.url("/api/privacy/mullvad/verify"), {
					method: "POST",
					headers: { ...pinHeaders, "Content-Type": "application/json" },
					body: JSON.stringify({}),
				})
			).status,
		).toBe(403);

		// GET /api/privacy/mullvad returns full posture + settings + capabilities
		const getRes = await fetch(app.url("/api/privacy/mullvad"), {
			headers: pinHeaders,
		});
		expect(getRes.status).toBe(200);
		expect(await getRes.json()).toMatchObject({
			posture: {
				status: "verified",
				provider: "searxng",
				diagnosticCode: "verified",
			},
			settings: DEFAULT_MULLVAD_RUNTIME_SETTINGS,
			capabilities: {
				workerConfigured: true,
				mcpSocketConfigured: true,
				webBridge: "mullvad-mcp",
				egressMode: "mullvad_verified",
			},
		});

		// POST /api/privacy/mullvad/verify -> 200 first, then 429 with retryAfterSec inside 5s cooldown
		const verify1 = await fetch(app.url("/api/privacy/mullvad/verify"), {
			method: "POST",
			headers: mutHeaders,
			body: JSON.stringify({}),
		});
		expect(verify1.status).toBe(200);
		expect(await verify1.json()).toMatchObject({
			ok: true,
			posture: { status: "verified", diagnosticCode: "verified" },
		});

		fakeNow += 2_000;
		const verify2 = await fetch(app.url("/api/privacy/mullvad/verify"), {
			method: "POST",
			headers: mutHeaders,
			body: JSON.stringify({}),
		});
		expect(verify2.status).toBe(429);
		expect(verify2.headers.get("retry-after")).toBe("3");
		expect(await verify2.json()).toMatchObject({
			code: "RATE_LIMITED",
			retryAfterSec: 3,
		});

		// PATCH /api/privacy/mullvad/settings rejects unknown key & out-of-range values
		expect(
			(
				await fetch(app.url("/api/privacy/mullvad/settings"), {
					method: "PATCH",
					headers: mutHeaders,
					body: JSON.stringify({ rogueKey: true }),
				})
			).status,
		).toBe(400);
		expect(
			(
				await fetch(app.url("/api/privacy/mullvad/settings"), {
					method: "PATCH",
					headers: mutHeaders,
					body: JSON.stringify({ codeMaxChars: 9999 }),
				})
			).status,
		).toBe(400);

		// PATCH updates maxResults=2, codeMaxChars=4000, agentMcpEnabled=false
		const patchRes = await fetch(app.url("/api/privacy/mullvad/settings"), {
			method: "PATCH",
			headers: mutHeaders,
			body: JSON.stringify({
				maxResults: 2,
				codeMaxChars: 4000,
				agentMcpEnabled: false,
			}),
		});
		expect(patchRes.status).toBe(200);
		expect(await patchRes.json()).toMatchObject({
			settings: {
				maxResults: 2,
				codeMaxChars: 4000,
				agentMcpEnabled: false,
			},
			capabilities: {
				webBridge: "none",
				egressMode: "offline",
			},
		});

		// Code research applies runtime maxResults=2 and codeMaxChars=4000
		const searchRes = await fetch(app.url("/api/code/my-app/research/search"), {
			method: "POST",
			headers: mutHeaders,
			body: JSON.stringify({ sessionId: "ses_1", query: "svelte" }),
		});
		expect(searchRes.status).toBe(200);
		const searchData = (await searchRes.json()) as {
			id: string;
			sources: unknown[];
		};
		expect(searchData.sources).toHaveLength(2);

		const readRes = await fetch(app.url("/api/code/my-app/research/read"), {
			method: "POST",
			headers: mutHeaders,
			body: JSON.stringify({
				sessionId: "ses_1",
				searchId: searchData.id,
				index: 0,
			}),
		});
		expect(readRes.status).toBe(200);
		expect(readPage).toHaveBeenCalledWith("https://example.org/1", 4000);

		// Disabling interactiveCodeEnabled -> 403 MULLVAD_SURFACE_DISABLED
		await fetch(app.url("/api/privacy/mullvad/settings"), {
			method: "PATCH",
			headers: mutHeaders,
			body: JSON.stringify({ interactiveCodeEnabled: false }),
		});
		const blockedCodeRes = await fetch(
			app.url("/api/code/my-app/research/search"),
			{
				method: "POST",
				headers: mutHeaders,
				body: JSON.stringify({ sessionId: "ses_1", query: "svelte" }),
			},
		);
		expect(blockedCodeRes.status).toBe(403);
		expect(await blockedCodeRes.json()).toMatchObject({
			code: "MULLVAD_SURFACE_DISABLED",
		});

		// Session Mullvad Domains CRUD + strict FQDN rejection
		const domUrl = app.url("/api/code/my-app/sessions/ses_1/mullvad-domains");

		// Reject wildcards, IPs, private/Tailnet suffixes, schemes
		for (const badHost of [
			"*",
			"*.svelte.dev",
			"127.0.0.1",
			"10.0.0.1",
			"box.example.ts.net",
			"printer.local",
			"https://docs.svelte.dev",
		]) {
			const badRes = await fetch(domUrl, {
				method: "POST",
				headers: mutHeaders,
				body: JSON.stringify({ host: badHost }),
			});
			expect(badRes.status, badHost).toBe(400);
			expect(await badRes.json()).toMatchObject({ code: "INVALID_DOMAIN" });
		}

		// Add two valid public FQDNs
		const add1 = await fetch(domUrl, {
			method: "POST",
			headers: mutHeaders,
			body: JSON.stringify({ host: "Docs.Svelte.DEV" }),
		});
		expect(add1.status).toBe(200);
		expect(await add1.json()).toMatchObject({
			host: "docs.svelte.dev",
			domains: ["docs.svelte.dev"],
		});

		const add2 = await fetch(domUrl, {
			method: "POST",
			headers: mutHeaders,
			body: JSON.stringify({ host: "developer.mozilla.org" }),
		});
		expect(add2.status).toBe(200);
		expect(await add2.json()).toMatchObject({
			domains: ["developer.mozilla.org", "docs.svelte.dev"],
		});

		// List domains
		const listRes = await fetch(domUrl, { headers: pinHeaders });
		expect(listRes.status).toBe(200);
		expect(await listRes.json()).toMatchObject({
			domains: ["developer.mozilla.org", "docs.svelte.dev"],
		});

		// Delete single domain (missing CSRF -> 403; with CSRF -> 200)
		expect(
			(
				await fetch(`${domUrl}/docs.svelte.dev`, {
					method: "DELETE",
					headers: pinHeaders,
				})
			).status,
		).toBe(403);
		const delOne = await fetch(`${domUrl}/docs.svelte.dev`, {
			method: "DELETE",
			headers: mutHeaders,
		});
		expect(delOne.status).toBe(200);
		expect(await delOne.json()).toMatchObject({
			domains: ["developer.mozilla.org"],
		});

		// Clear all domains
		const clearAll = await fetch(domUrl, {
			method: "DELETE",
			headers: mutHeaders,
		});
		expect(clearAll.status).toBe(200);
		expect(await clearAll.json()).toMatchObject({ domains: [] });
	});

	it("performs dual-layer live Agent MCP toggle on Daemon (disconnectMcpServer / register+connect without OpenCode restart)", async () => {
		const tmpDir = mkdtempSync(join(tmpdir(), "conduit-daemon-mullvad-"));
		const mcpRequests: Array<{ method: string; url: string }> = [];
		const mockOpencode = createServer((req, res) => {
			mcpRequests.push({ method: req.method ?? "", url: req.url ?? "" });
			if (req.url === "/api/location" || req.url === "/health") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ ok: true }));
				return;
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ ok: true }));
		});
		await new Promise<void>((resolve) =>
			mockOpencode.listen(0, "127.0.0.1", resolve),
		);
		const ocPort = (mockOpencode.address() as AddressInfo).port;

		const mullvadSearch = new MullvadSearchService({
			backend: {
				lookup: async () => [],
				readPage: async () => "ok",
				verifyStatus: async () => ({
					verified: true,
					provider: "searxng",
					diagnosticCode: "verified",
				}),
			},
		});

		const sockDir = join(tmpDir, "conduit-mullvad-mcp");
		const sockPath = join(sockDir, "mullvad-mcp.sock");
		const daemon = new Daemon({
			port: 0,
			configDir: tmpDir,
			smartDefault: false,
			opencodeUrl: `http://127.0.0.1:${ocPort}`,
			mullvadSearch,
			mullvadMcpSocketPath: sockPath,
			mullvadMcpPort: 8755,
		});

		try {
			await daemon.start();
			// Mark default instance healthy and wait for registration
			const inst = daemon.getInstances()[0];
			if (!inst) throw new Error("expected default instance");
			await daemon.updateMullvadRuntimeSettings({ agentMcpEnabled: true });

			// Force instance healthy for test
			(inst as { status: string }).status = "healthy";
			await daemon.updateMullvadRuntimeSettings({ agentMcpEnabled: true });

			expect(daemon.getMullvadMcpServer()?.enabled).toBe(true);
			expect(daemon.isMullvadMcpRegistered(inst.id)).toBe(true);
			expect(
				mcpRequests.some(
					(r) =>
						r.method === "PUT" &&
						r.url.includes("/experimental/mcp/private_mullvad"),
				),
			).toBe(true);

			// Toggle Agent MCP OFF live -> MullvadMcpServer fails closed + OpenCode disconnect called
			await daemon.updateMullvadRuntimeSettings({ agentMcpEnabled: false });
			expect(daemon.getMullvadMcpServer()?.enabled).toBe(false);
			expect(daemon.isMullvadMcpRegistered(inst.id)).toBe(false);
			expect(
				mcpRequests.some(
					(r) =>
						r.method === "POST" &&
						r.url.includes("/experimental/mcp/private_mullvad/disconnect"),
				),
			).toBe(true);

			// Toggle Agent MCP back ON live -> re-enabled & re-registered without restarting OpenCode
			await daemon.updateMullvadRuntimeSettings({ agentMcpEnabled: true });
			expect(daemon.getMullvadMcpServer()?.enabled).toBe(true);
			expect(daemon.isMullvadMcpRegistered(inst.id)).toBe(true);
			expect(
				mcpRequests.some(
					(r) =>
						r.method === "POST" &&
						r.url.includes("/experimental/mcp/private_mullvad/connect"),
				),
			).toBe(true);
		} finally {
			await daemon.stop();
			await stopServer(mockOpencode);
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
