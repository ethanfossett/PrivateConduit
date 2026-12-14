import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthManager } from "../../../src/lib/auth.js";
import { Daemon } from "../../../src/lib/daemon/daemon.js";
import {
	MullvadSearchError,
	MullvadSearchService,
} from "../../../src/lib/privacy/mullvad-search.js";
import {
	RequestRouter,
	type RequestRouterDeps,
} from "../../../src/lib/server/http-router.js";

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
});
