// ─── HTTP Router Tests ───────────────────────────────────────────────────────
// Tests for the RequestRouter class extracted from server.ts and daemon.ts.

import { randomUUID } from "node:crypto";
import {
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthManager } from "../../../src/lib/auth.js";
import { ChatSearch } from "../../../src/lib/chat/search.js";
import { ChatService } from "../../../src/lib/chat/service.js";
import {
	MIME_TYPES,
	RequestRouter,
	type RequestRouterDeps,
	type RouterProject,
} from "../../../src/lib/server/http-router.js";

// ─── Test helpers ────────────────────────────────────────────────────────────

// Shared temp static directory with index.html for SPA-shell-serving tests.
// Without this, tests fall back to dist/frontend/ which only exists after a build,
// causing failures in CI where tests run before the build step.
const sharedStaticDir = mkdtempSync(join(tmpdir(), "router-static-"));
writeFileSync(
	join(sharedStaticDir, "index.html"),
	"<!DOCTYPE html><html><body>Conduit</body></html>",
	"utf-8",
);

let nextPort = 18000;
function getPort(): number {
	return nextPort++;
}

/** Create a real HTTP server backed by a RequestRouter for integration testing. */
function createTestServer(overrides: Partial<RequestRouterDeps> = {}): {
	server: Server;
	router: RequestRouter;
	port: number;
	start: () => Promise<void>;
	stop: () => Promise<void>;
	url: (path: string) => string;
} {
	const port = getPort();
	const staticDir =
		overrides.staticDir ?? join(process.cwd(), "dist", "frontend");
	const auth = overrides.auth ?? new AuthManager();
	const projects: RouterProject[] = [];

	const deps: RequestRouterDeps = {
		auth,
		...(overrides.chat && { chat: overrides.chat }),
		staticDir,
		getProjects: overrides.getProjects ?? (() => projects),
		...(overrides.removeProject != null && {
			removeProject: overrides.removeProject,
		}),
		port,
		isTls: overrides.isTls ?? false,
		...(overrides.pushManager != null && {
			pushManager: overrides.pushManager,
		}),
		...(overrides.authExemptPaths != null && {
			authExemptPaths: overrides.authExemptPaths,
		}),
		...(overrides.getHealthResponse != null && {
			getHealthResponse: overrides.getHealthResponse,
		}),
		...(overrides.getStatusResponse != null && {
			getStatusResponse: overrides.getStatusResponse,
		}),
		...(overrides.onProjectApiRequest != null && {
			onProjectApiRequest: overrides.onProjectApiRequest,
		}),
		...(overrides.caRootPath != null && {
			caRootPath: overrides.caRootPath,
		}),
		...(overrides.trustProxy !== undefined && {
			trustProxy: overrides.trustProxy,
		}),
		...(overrides.allowedHosts !== undefined && {
			allowedHosts: overrides.allowedHosts,
		}),
	};

	const router = new RequestRouter(deps);
	const server = createServer((req, res) => {
		router.handleRequest(req, res).catch((err) => {
			console.error("[test] Request error:", err);
			if (!res.headersSent) {
				res.writeHead(500);
				res.end("Internal Server Error");
			}
		});
	});

	return {
		server,
		router,
		port,
		start: () =>
			new Promise<void>((resolve, reject) => {
				server.on("error", reject);
				server.listen(port, "127.0.0.1", () => resolve());
			}),
		stop: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
			}),
		url: (path: string) => `http://127.0.0.1:${port}${path}`,
	};
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("MIME_TYPES", () => {
	it("exports a complete map with all required extensions", () => {
		const required = [
			".html",
			".css",
			".js",
			".mjs",
			".json",
			".png",
			".jpg",
			".jpeg",
			".gif",
			".svg",
			".ico",
			".woff",
			".woff2",
			".ttf",
			".webp",
			".webmanifest",
			".map",
		];
		for (const ext of required) {
			expect(MIME_TYPES[ext]).toBeDefined();
			expect(typeof MIME_TYPES[ext]).toBe("string");
		}
	});

	it("has correct content types for key extensions", () => {
		expect(MIME_TYPES[".html"]).toBe("text/html; charset=utf-8");
		expect(MIME_TYPES[".json"]).toBe("application/json");
		expect(MIME_TYPES[".js"]).toBe("application/javascript; charset=utf-8");
		expect(MIME_TYPES[".svg"]).toBe("image/svg+xml");
		expect(MIME_TYPES[".webmanifest"]).toBe("application/manifest+json");
	});
});

describe("RequestRouter", () => {
	let testServer: ReturnType<typeof createTestServer>;

	afterEach(async () => {
		if (testServer) {
			await testServer.stop();
		}
	});

	// ─── CORS & Cross-Origin Boundary ───────────────────────────────────

	describe("CORS and cross-origin boundary", () => {
		it("OPTIONS returns 204 without CORS headers and rejects cross-origin preflights", async () => {
			testServer = createTestServer();
			await testServer.start();

			const plain = await fetch(testServer.url("/health"), {
				method: "OPTIONS",
			});
			expect(plain.status).toBe(204);
			expect(plain.headers.get("access-control-allow-origin")).toBeNull();
			expect(plain.headers.get("access-control-allow-methods")).toBeNull();
			expect(plain.headers.get("access-control-allow-headers")).toBeNull();
			expect(plain.headers.get("vary")).toBe("Origin");

			const cross = await fetch(testServer.url("/api/projects"), {
				method: "OPTIONS",
				headers: { Origin: "https://evil.example" },
			});
			expect(cross.status).toBe(403);
			expect(cross.headers.get("access-control-allow-origin")).toBeNull();
		});

		it("omits Access-Control-Allow-* headers on normal responses", async () => {
			testServer = createTestServer();
			await testServer.start();

			const res = await fetch(testServer.url("/health"));
			expect(res.headers.get("access-control-allow-origin")).toBeNull();
			expect(res.headers.get("access-control-allow-methods")).toBeNull();
			expect(res.headers.get("vary")).toBe("Origin");
		});

		it("blocks cross-origin and cross-port API reads and mutations in Tailnet-only mode", async () => {
			const removed: string[] = [];
			testServer = createTestServer({
				staticDir: sharedStaticDir,
				getProjects: () => [
					{ slug: "app", directory: "/tmp/app", title: "App" },
				],
				removeProject: async (slug) => {
					removed.push(slug);
				},
			});
			await testServer.start();

			// Cross-origin GET blocked
			expect(
				(
					await fetch(testServer.url("/api/projects"), {
						headers: { Origin: "https://evil.example" },
					})
				).status,
			).toBe(403);

			// Null origin blocked
			expect(
				(
					await fetch(testServer.url("/api/projects"), {
						headers: { Origin: "null" },
					})
				).status,
			).toBe(403);

			// Same-site different port blocked
			expect(
				(
					await fetch(testServer.url("/api/projects"), {
						headers: {
							Origin: "http://127.0.0.1:9999",
							"Sec-Fetch-Site": "same-site",
						},
					})
				).status,
			).toBe(403);

			// Cross-site Sec-Fetch-Site API read blocked even without Origin
			expect(
				(
					await fetch(testServer.url("/api/projects"), {
						headers: {
							"Sec-Fetch-Site": "cross-site",
							"Sec-Fetch-Mode": "cors",
						},
					})
				).status,
			).toBe(403);

			// Cross-site top-level GET navigation to SPA page is allowed
			// (use node:http so undici fetch does not overwrite Sec-Fetch-Mode to "cors")
			const navStatus = await new Promise<number>((resolve, reject) => {
				const req = httpRequest(
					testServer.url("/setup"),
					{
						method: "GET",
						headers: {
							"Sec-Fetch-Site": "cross-site",
							"Sec-Fetch-Mode": "navigate",
						},
					},
					(res) => {
						res.resume();
						resolve(res.statusCode ?? 0);
					},
				);
				req.on("error", reject);
				req.end();
			});
			expect(navStatus).toBe(200);

			// Browser mutation on same origin WITHOUT X-Conduit-Request header is blocked
			const missingHeader = await fetch(testServer.url("/api/projects/app"), {
				method: "DELETE",
				headers: {
					Origin: testServer.url(""),
					"Sec-Fetch-Site": "same-origin",
				},
			});
			expect(missingHeader.status).toBe(403);
			expect(removed).toEqual([]);

			// Browser mutation on same origin WITH X-Conduit-Request: 1 succeeds
			const allowed = await fetch(testServer.url("/api/projects/app"), {
				method: "DELETE",
				headers: {
					Origin: testServer.url(""),
					"Sec-Fetch-Site": "same-origin",
					"X-Conduit-Request": "1",
				},
			});
			expect(allowed.status).toBe(200);
			expect(removed).toEqual(["app"]);
		});

		it("supports Tailscale Serve forwarded HTTPS origins and sets Secure cookie flag", async () => {
			const auth = new AuthManager({
				statePath: join(sharedStaticDir, "auth-tailnet-test.json"),
			});
			auth.setPin("123456");
			testServer = createTestServer({
				auth,
				isTls: false,
				trustProxy: true,
				allowedHosts: ["desktop.example.ts.net"],
			});
			await testServer.start();

			// Plain HTTP does not set Secure flag
			const plainAuth = await fetch(testServer.url("/auth"), {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ pin: "123456" }),
			});
			expect(plainAuth.status).toBe(200);
			expect(plainAuth.headers.get("set-cookie")).not.toContain("; Secure");

			// Behind Tailscale Serve loopback proxy (X-Forwarded-Proto: https + X-Forwarded-Host)
			const proxiedAuth = await fetch(testServer.url("/auth"), {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: "https://desktop.example.ts.net:8457",
					"Sec-Fetch-Site": "same-origin",
					"X-Forwarded-Proto": "https",
					"X-Forwarded-Host": "desktop.example.ts.net:8457",
					"X-Conduit-Request": "1",
				},
				body: JSON.stringify({ pin: "123456" }),
			});
			expect(proxiedAuth.status).toBe(200);
			expect(proxiedAuth.headers.get("set-cookie")).toContain("; Secure");

			// Mismatched origin against X-Forwarded-Host is rejected
			const wrongProxied = await fetch(testServer.url("/api/auth/status"), {
				headers: {
					Origin: "https://other.example.ts.net:8457",
					"X-Forwarded-Proto": "https",
					"X-Forwarded-Host": "desktop.example.ts.net:8457",
				},
			});
			expect(wrongProxied.status).toBe(403);
		});

		it("sets Secure cookie flag when router isTls is true", async () => {
			const auth = new AuthManager({
				statePath: join(sharedStaticDir, "auth-tls-test.json"),
			});
			auth.setPin("123456");
			testServer = createTestServer({ auth, isTls: true });
			await testServer.start();

			const res = await fetch(testServer.url("/auth"), {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ pin: "123456" }),
			});
			expect(res.status).toBe(200);
			expect(res.headers.get("set-cookie")).toContain("; Secure");
		});
	});

	// ─── Info endpoint ───────────────────────────────────────────────────

	describe("/info endpoint", () => {
		it("returns version JSON without wildcard CORS headers", async () => {
			testServer = createTestServer();
			await testServer.start();

			const res = await fetch(testServer.url("/info"));
			expect(res.status).toBe(200);
			expect(res.headers.get("access-control-allow-origin")).toBeNull();
			const body = (await res.json()) as { version: string };
			expect(body.version).toBeDefined();
			expect(typeof body.version).toBe("string");
		});
	});

	// ─── Health endpoint ─────────────────────────────────────────────────

	describe("/health endpoint", () => {
		it("returns default health response", async () => {
			const projects: RouterProject[] = [
				{ slug: "a", directory: "/tmp/a", title: "A" },
				{ slug: "b", directory: "/tmp/b", title: "B" },
			];
			testServer = createTestServer({
				getProjects: () => projects,
			});
			await testServer.start();

			const res = await fetch(testServer.url("/health"));
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				ok: boolean;
				projects: number;
				uptime: number;
			};
			expect(body.ok).toBe(true);
			expect(body.projects).toBe(2);
			expect(typeof body.uptime).toBe("number");
		});

		it("/api/status also returns health response", async () => {
			testServer = createTestServer();
			await testServer.start();

			const res = await fetch(testServer.url("/api/status"));
			expect(res.status).toBe(200);
			const body = (await res.json()) as { ok: boolean };
			expect(body.ok).toBe(true);
		});

		it("uses custom getHealthResponse when provided", async () => {
			testServer = createTestServer({
				getHealthResponse: () => ({
					ok: true,
					custom: "status",
					projectCount: 42,
				}),
			});
			await testServer.start();

			const res = await fetch(testServer.url("/health"));
			const body = (await res.json()) as {
				ok: boolean;
				custom: string;
				projectCount: number;
			};
			expect(body.custom).toBe("status");
			expect(body.projectCount).toBe(42);
		});

		it("serves separate getHealthResponse and getStatusResponse when both provided", async () => {
			testServer = createTestServer({
				getHealthResponse: () => ({ ok: true }),
				getStatusResponse: () => ({
					ok: true,
					projects: [{ slug: "secret-proj" }],
					port: 2633,
				}),
			});
			await testServer.start();

			const healthRes = await fetch(testServer.url("/health"));
			expect(healthRes.status).toBe(200);
			expect(await healthRes.json()).toEqual({ ok: true });

			const statusRes = await fetch(testServer.url("/api/status"));
			expect(statusRes.status).toBe(200);
			expect(await statusRes.json()).toEqual({
				ok: true,
				projects: [{ slug: "secret-proj" }],
				port: 2633,
			});
		});

		it("gates /api/status behind PIN auth while allowing exempt /health", async () => {
			const auth = new AuthManager();
			auth.setPin("123456");
			testServer = createTestServer({
				auth,
				authExemptPaths: ["/health"],
				getHealthResponse: () => ({ ok: true }),
				getStatusResponse: () => ({ ok: true, secret: "details" }),
			});
			await testServer.start();

			const healthRes = await fetch(testServer.url("/health"));
			expect(healthRes.status).toBe(200);
			expect(await healthRes.json()).toEqual({ ok: true });

			const unauthStatus = await fetch(testServer.url("/api/status"));
			expect(unauthStatus.status).toBe(401);

			const authedStatus = await fetch(testServer.url("/api/status"), {
				headers: { "X-Relay-Pin": "123456" },
			});
			expect(authedStatus.status).toBe(200);
			expect(await authedStatus.json()).toEqual({
				ok: true,
				secret: "details",
			});
		});
	});

	// ─── Projects API ────────────────────────────────────────────────────

	describe("/api/projects", () => {
		it("returns empty project list", async () => {
			testServer = createTestServer();
			await testServer.start();

			const res = await fetch(testServer.url("/api/projects"));
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				projects: unknown[];
				version: string;
			};
			expect(body.projects).toEqual([]);
			expect(typeof body.version).toBe("string");
		});

		it("includes error field for error-state projects", async () => {
			const projects: RouterProject[] = [
				{
					slug: "broken",
					directory: "/tmp/broken",
					title: "Broken",
					status: "error",
					error: "Connection refused",
				},
			];
			testServer = createTestServer({
				getProjects: () => projects,
			});
			await testServer.start();

			const res = await fetch(testServer.url("/api/projects"));
			const body = (await res.json()) as {
				projects: { slug: string; error?: string }[];
			};
			expect(body.projects[0]?.error).toBe("Connection refused");
		});

		it("includes status field in response", async () => {
			const projects: RouterProject[] = [
				{
					slug: "starting",
					directory: "/tmp/starting",
					title: "Starting",
					status: "registering",
				},
				{
					slug: "live",
					directory: "/tmp/live",
					title: "Live",
					status: "ready",
					clients: 2,
					sessions: 5,
					isProcessing: true,
				},
			];
			testServer = createTestServer({
				getProjects: () => projects,
			});
			await testServer.start();

			const res = await fetch(testServer.url("/api/projects"));
			const body = (await res.json()) as {
				projects: Array<{
					slug: string;
					status: string;
					sessions: number;
					clients: number;
					isProcessing: boolean;
				}>;
			};
			const starting = body.projects.find((p) => p.slug === "starting");
			const live = body.projects.find((p) => p.slug === "live");
			expect(starting?.status).toBe("registering");
			expect(live?.status).toBe("ready");
			expect(live?.sessions).toBe(5);
			expect(live?.clients).toBe(2);
			expect(live?.isProcessing).toBe(true);
		});

		it("defaults status to ready when not provided", async () => {
			const projects: RouterProject[] = [
				{ slug: "legacy", directory: "/tmp/legacy", title: "Legacy" },
			];
			testServer = createTestServer({
				getProjects: () => projects,
			});
			await testServer.start();

			const res = await fetch(testServer.url("/api/projects"));
			const body = (await res.json()) as {
				projects: Array<{ slug: string; status: string }>;
			};
			expect(body.projects[0]?.status).toBe("ready");
		});

		it("returns registered projects", async () => {
			const projects: RouterProject[] = [
				{ slug: "app-1", directory: "/tmp/app-1", title: "App 1" },
				{ slug: "app-2", directory: "/tmp/app-2", title: "App 2" },
			];
			testServer = createTestServer({
				getProjects: () => projects,
			});
			await testServer.start();

			const res = await fetch(testServer.url("/api/projects"));
			const body = (await res.json()) as {
				projects: { slug: string; title?: string }[];
			};
			expect(body.projects.length).toBe(2);
			expect(body.projects.map((p) => p.slug)).toContain("app-1");
			expect(body.projects.map((p) => p.slug)).toContain("app-2");
		});
	});

	// ─── Project routes ──────────────────────────────────────────────────

	describe("Project routes /p/{slug}/...", () => {
		it("returns 404 JSON for unknown slugs", async () => {
			testServer = createTestServer();
			await testServer.start();

			const res = await fetch(testServer.url("/p/nonexistent/"));
			expect(res.status).toBe(404);
			const body = (await res.json()) as {
				error: { code: string; message: string };
			};
			expect(body.error.code).toBe("NOT_FOUND");
			expect(body.error.message).toContain("nonexistent");
		});
	});

	// ─── Per-project status API ─────────────────────────────────────────

	describe("/p/:slug/api/status", () => {
		it("returns ready status for a ready project", async () => {
			const projects: RouterProject[] = [
				{
					slug: "my-app",
					directory: "/tmp/my-app",
					title: "My App",
					status: "ready",
				},
			];
			testServer = createTestServer({
				getProjects: () => projects,
			});
			await testServer.start();

			const res = await fetch(testServer.url("/p/my-app/api/status"));
			expect(res.status).toBe(200);
			const body = (await res.json()) as { status: string; error?: string };
			expect(body.status).toBe("ready");
			expect(body.error).toBeUndefined();
		});

		it("returns registering status", async () => {
			const projects: RouterProject[] = [
				{
					slug: "starting",
					directory: "/tmp/starting",
					title: "Starting",
					status: "registering",
				},
			];
			testServer = createTestServer({
				getProjects: () => projects,
			});
			await testServer.start();

			const res = await fetch(testServer.url("/p/starting/api/status"));
			const body = (await res.json()) as { status: string };
			expect(body.status).toBe("registering");
		});

		it("returns error status with error message", async () => {
			const projects: RouterProject[] = [
				{
					slug: "broken",
					directory: "/tmp/broken",
					title: "Broken",
					status: "error",
					error: "Connection refused",
				},
			];
			testServer = createTestServer({
				getProjects: () => projects,
			});
			await testServer.start();

			const res = await fetch(testServer.url("/p/broken/api/status"));
			const body = (await res.json()) as { status: string; error?: string };
			expect(body.status).toBe("error");
			expect(body.error).toBe("Connection refused");
		});

		it("returns 404 for unknown slug", async () => {
			testServer = createTestServer();
			await testServer.start();

			const res = await fetch(testServer.url("/p/ghost/api/status"));
			expect(res.status).toBe(404);
		});

		it("returns JSON 401 when PIN set and unauthenticated", async () => {
			const auth = new AuthManager();
			auth.setPin("1234");
			testServer = createTestServer({
				auth,
				getProjects: () => [
					{
						slug: "secure",
						directory: "/tmp/secure",
						title: "Secure",
						status: "ready",
					},
				],
			});
			await testServer.start();

			const res = await fetch(testServer.url("/p/secure/api/status"));
			expect(res.status).toBe(401);
			const body = (await res.json()) as { error: { code: string } };
			expect(body.error.code).toBe("AUTH_REQUIRED");
		});

		it("defaults status to ready when project has no status field", async () => {
			const projects: RouterProject[] = [
				{ slug: "legacy", directory: "/tmp/legacy", title: "Legacy" },
			];
			testServer = createTestServer({
				getProjects: () => projects,
			});
			await testServer.start();

			const res = await fetch(testServer.url("/p/legacy/api/status"));
			const body = (await res.json()) as { status: string };
			expect(body.status).toBe("ready");
		});
	});

	// ─── Root routing ────────────────────────────────────────────────────

	describe("Root routing", () => {
		it("single project → redirect to /p/{slug}/", async () => {
			const projects: RouterProject[] = [
				{ slug: "my-app", directory: "/tmp/my-app", title: "My App" },
			];
			testServer = createTestServer({
				getProjects: () => projects,
			});
			await testServer.start();

			const res = await fetch(testServer.url("/"), {
				redirect: "manual",
			});
			expect(res.status).toBe(302);
			expect(res.headers.get("location")).toBe("/p/my-app/");
		});

		it("no projects → serves SPA shell", async () => {
			testServer = createTestServer({ staticDir: sharedStaticDir });
			await testServer.start();

			const res = await fetch(testServer.url("/"));
			expect(res.status).toBe(200);
			const body = await res.text();
			expect(body).toContain("<!DOCTYPE html>");
		});
	});

	// ─── Auth gate ───────────────────────────────────────────────────────

	describe("Auth gate", () => {
		it("redirects browser routes to /auth when PIN is set", async () => {
			const auth = new AuthManager();
			auth.setPin("1234");
			const projects: RouterProject[] = [
				{ slug: "proj", directory: "/tmp/proj", title: "Proj" },
			];
			testServer = createTestServer({
				auth,
				getProjects: () => projects,
			});
			await testServer.start();

			const res = await fetch(testServer.url("/"), {
				redirect: "manual",
			});
			expect(res.status).toBe(302);
			expect(res.headers.get("location")).toBe("/auth");
		});

		it("returns JSON 401 for API routes when not authenticated", async () => {
			const auth = new AuthManager();
			auth.setPin("1234");
			testServer = createTestServer({ auth });
			await testServer.start();

			const res = await fetch(testServer.url("/api/projects"));
			expect(res.status).toBe(401);
			const body = (await res.json()) as {
				error: { code: string };
			};
			expect(body.error.code).toBe("AUTH_REQUIRED");
		});

		it("exempts paths in authExemptPaths", async () => {
			const auth = new AuthManager();
			auth.setPin("1234");
			testServer = createTestServer({
				auth,
				authExemptPaths: ["/health", "/setup"],
			});
			await testServer.start();

			// /health should be accessible without auth
			const res = await fetch(testServer.url("/health"));
			expect(res.status).toBe(200);
		});

		it("exempts /api/setup-info when in authExemptPaths", async () => {
			const auth = new AuthManager();
			auth.setPin("1234");
			testServer = createTestServer({
				auth,
				authExemptPaths: ["/setup", "/api/setup-info"],
			});
			await testServer.start();

			// /api/setup-info should be accessible without auth
			const res = await fetch(testServer.url("/api/setup-info"));
			expect(res.status).toBe(200);
			const body = (await res.json()) as { hasCert: boolean };
			expect(body).toHaveProperty("hasCert");
		});
	});

	// ─── Setup info ──────────────────────────────────────────────────────

	describe("/api/setup-info", () => {
		it("returns setup configuration JSON", async () => {
			testServer = createTestServer();
			await testServer.start();

			const res = await fetch(testServer.url("/api/setup-info"));
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				httpsUrl: string;
				httpUrl: string;
				hasCert: boolean;
				lanMode: boolean;
			};
			expect(body.httpsUrl).toContain("https://");
			expect(body.httpUrl).toContain("http://");
			expect(body.hasCert).toBe(false);
			expect(body.lanMode).toBe(false);
		});
	});

	// ─── Auth endpoint ───────────────────────────────────────────────────

	describe("POST /auth", () => {
		it("correct PIN returns cookie", async () => {
			const auth = new AuthManager();
			auth.setPin("5678");
			testServer = createTestServer({ auth });
			await testServer.start();

			const res = await fetch(testServer.url("/auth"), {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ pin: "5678" }),
			});
			expect(res.status).toBe(200);
			const body = (await res.json()) as { ok: boolean };
			expect(body.ok).toBe(true);
			expect(res.headers.get("set-cookie")).toBeTruthy();
		});

		it("wrong PIN returns 401", async () => {
			const auth = new AuthManager();
			auth.setPin("5678");
			testServer = createTestServer({ auth });
			await testServer.start();

			const res = await fetch(testServer.url("/auth"), {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ pin: "0000" }),
			});
			expect(res.status).toBe(401);
		});

		it("invalid JSON returns 400", async () => {
			const auth = new AuthManager();
			auth.setPin("5678");
			testServer = createTestServer({ auth });
			await testServer.start();

			const res = await fetch(testServer.url("/auth"), {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: "not json{{{",
			});
			expect(res.status).toBe(400);
			const body = (await res.json()) as {
				error: { code: string };
			};
			expect(body.error.code).toBe("BAD_REQUEST");
		});
	});

	// ─── Static file serving ─────────────────────────────────────────────

	describe("Static file serving", () => {
		let tmpDir: string;

		beforeEach(() => {
			tmpDir = mkdtempSync(join(tmpdir(), "router-static-"));
			writeFileSync(
				join(tmpDir, "index.html"),
				"<!DOCTYPE html><html><body>Test App</body></html>",
			);
			writeFileSync(join(tmpDir, "style.css"), "body { color: red; }");
		});

		afterEach(() => {
			rmSync(tmpDir, { recursive: true, force: true });
		});

		it("serves static files with correct MIME types", async () => {
			testServer = createTestServer({ staticDir: tmpDir });
			await testServer.start();

			const res = await fetch(testServer.url("/style.css"));
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toBe("text/css; charset=utf-8");
			const body = await res.text();
			expect(body).toContain("body { color: red; }");
		});

		it("SPA fallback serves index.html for unknown paths", async () => {
			testServer = createTestServer({ staticDir: tmpDir });
			await testServer.start();

			const res = await fetch(testServer.url("/some/unknown/path"));
			expect(res.status).toBe(200);
			const body = await res.text();
			expect(body).toContain("Test App");
		});

		it("returns 404 when no index.html exists", async () => {
			const emptyDir = mkdtempSync(join(tmpdir(), "router-empty-"));
			testServer = createTestServer({ staticDir: emptyDir });
			await testServer.start();

			const res = await fetch(testServer.url("/nonexistent.js"));
			expect(res.status).toBe(404);

			rmSync(emptyDir, { recursive: true, force: true });
		});

		it("uses immutable cache for hash-named assets", async () => {
			writeFileSync(join(tmpDir, "app.a1b2c3d4.js"), "console.log('hello');");
			testServer = createTestServer({ staticDir: tmpDir });
			await testServer.start();

			const res = await fetch(testServer.url("/app.a1b2c3d4.js"));
			expect(res.status).toBe(200);
			expect(res.headers.get("cache-control")).toContain("immutable");
		});
	});

	// ─── Theme list API ─────────────────────────────────────────────────

	describe("/api/themes", () => {
		it("returns bundled themes as JSON", async () => {
			testServer = createTestServer();
			await testServer.start();

			const res = await fetch(testServer.url("/api/themes"));
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toContain("application/json");

			const body = (await res.json()) as {
				bundled: Record<
					string,
					{ name: string; variant: string; surface?: string }
				>;
				custom: Record<string, unknown>;
			};
			expect(body.bundled).toBeDefined();
			expect(body.custom).toBeDefined();
			// Curated 8 bundled themes (2 Liquid Glass defaults + 6 classic solid themes)
			expect(Object.keys(body.bundled).length).toBe(8);
			// Spot-check the default Liquid Glass theme
			expect(body.bundled["private-conduit-dark-glass"]).toBeDefined();
			// biome-ignore lint/style/noNonNullAssertion: safe — guarded by prior assertion
			expect(body.bundled["private-conduit-dark-glass"]!.name).toBe(
				"Private Conduit Dark Glass",
			);
			// biome-ignore lint/style/noNonNullAssertion: safe — guarded by prior assertion
			expect(body.bundled["private-conduit-dark-glass"]!.variant).toBe("dark");
			// biome-ignore lint/style/noNonNullAssertion: safe — guarded by prior assertion
			expect(body.bundled["private-conduit-dark-glass"]!.surface).toBe("glass");
		});

		it("does not expose wildcard CORS headers", async () => {
			testServer = createTestServer();
			await testServer.start();

			const res = await fetch(testServer.url("/api/themes"));
			expect(res.headers.get("access-control-allow-origin")).toBeNull();
		});
	});

	// ─── CA download ─────────────────────────────────────────────────────

	describe("/ca/download", () => {
		it("returns 404 when no caRootPath is configured", async () => {
			testServer = createTestServer();
			await testServer.start();

			const res = await fetch(testServer.url("/ca/download"));
			expect(res.status).toBe(404);
			const body = (await res.json()) as {
				error: { code: string };
			};
			expect(body.error.code).toBe("NOT_FOUND");
		});

		it("serves PEM file when caRootPath is set", async () => {
			const tmpDir = mkdtempSync(join(tmpdir(), "router-ca-"));
			const caPath = join(tmpDir, "ca.pem");
			writeFileSync(
				caPath,
				"-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----\n",
			);
			testServer = createTestServer({ caRootPath: caPath });
			await testServer.start();

			const res = await fetch(testServer.url("/ca/download"));
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toBe("application/x-pem-file");
			const body = await res.text();
			expect(body).toContain("-----BEGIN CERTIFICATE-----");

			rmSync(tmpDir, { recursive: true, force: true });
		});
	});

	// ─── checkAuth (public method) ───────────────────────────────────────

	describe("checkAuth", () => {
		it("returns true when no PIN is set (auth.hasPin false)", async () => {
			const auth = new AuthManager();
			testServer = createTestServer({ auth });
			await testServer.start();

			// Authenticate and get cookie
			const res = await fetch(testServer.url("/auth"), {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ pin: "" }),
			});
			expect(res.status).toBe(200);
			const setCookie = res.headers.get("set-cookie");
			expect(setCookie).toBeTruthy();
		});
	});

	// ─── Auth status API ─────────────────────────────────────────────────

	describe("/api/auth/status", () => {
		it("returns hasPin=false and authenticated=true when no PIN set", async () => {
			testServer = createTestServer();
			await testServer.start();

			const res = await fetch(testServer.url("/api/auth/status"));
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				hasPin: boolean;
				authenticated: boolean;
			};
			expect(body.hasPin).toBe(false);
			expect(body.authenticated).toBe(true);
		});

		it("keeps testing sign-in separate on a shared host", async () => {
			const auth = new AuthManager();
			auth.setPin("1234");
			vi.stubEnv("CONDUIT_DEPLOYMENT_CHANNEL", "testing");
			try {
				testServer = createTestServer({ auth });
				await testServer.start();
				const signedIn = await fetch(testServer.url("/auth"), {
					method: "POST",
					body: JSON.stringify({ pin: "1234" }),
				});
				const cookie = signedIn.headers.get("set-cookie")?.split(";")[0] ?? "";
				expect(cookie).toMatch(/^relay_testing_session=/);
				const [testStatus, otherStatus] = await Promise.all([
					fetch(testServer.url("/api/auth/status"), {
						headers: { Cookie: cookie },
					}),
					fetch(testServer.url("/api/auth/status"), {
						headers: {
							Cookie: cookie.replace(
								"relay_testing_session=",
								"relay_session=",
							),
						},
					}),
				]);
				expect(await testStatus.json()).toMatchObject({ authenticated: true });
				expect(await otherStatus.json()).toMatchObject({
					authenticated: false,
				});
			} finally {
				vi.unstubAllEnvs();
			}
		});

		it("returns hasPin=true and authenticated=false when PIN set and no cookie", async () => {
			const auth = new AuthManager();
			auth.setPin("1234");
			testServer = createTestServer({ auth });
			await testServer.start();

			const res = await fetch(testServer.url("/api/auth/status"));
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				hasPin: boolean;
				authenticated: boolean;
			};
			expect(body.hasPin).toBe(true);
			expect(body.authenticated).toBe(false);
		});
	});
});

describe("projectless Chat", () => {
	it("requires auth and a same-origin mutation header, and exposes no Code actions", async () => {
		const directory = mkdtempSync(join(tmpdir(), "conduit-chat-"));
		const inputs: string[] = [];
		const generate = async (input: string) => {
			inputs.push(input);
			return "Test reply";
		};
		const chatDirectory = join(directory, "chat");
		const chat = new ChatService(chatDirectory, generate);
		const auth = new AuthManager({ statePath: join(directory, "auth.json") });
		auth.setPin("123456");
		const app = createTestServer({ chat, auth, staticDir: sharedStaticDir });
		await app.start();
		try {
			const request = (path: string, init?: RequestInit) =>
				fetch(app.url(path), init);
			const post = (body: unknown, includeHeader = true): RequestInit => ({
				method: "POST",
				body: JSON.stringify(body),
				headers: {
					"Content-Type": "application/json",
					"X-Relay-Pin": "123456",
					...(includeHeader && { "X-Conduit-Chat": "1" }),
				},
			});
			expect((await request("/api/chat")).status).toBe(401);
			expect((await request("/api/chat", post({}, false))).status).toBe(403);
			expect((await request("/api/chat/terminal", post({}))).status).toBe(404);
			expect(
				(
					await request(
						"/api/chat/ffffffff-ffff-ffff-ffff-ffffffffffff",
						post({ text: "Unknown ID" }),
					)
				).status,
			).toBe(404);
			expect(inputs).toEqual([]);

			const first = await request("/api/chat", post({ temporary: false }));
			expect(first.status).toBe(201);
			expect(first.headers.get("Access-Control-Allow-Origin")).toBeNull();
			expect(first.headers.get("Cache-Control")).toBe("no-store");
			const persisted = await first.json();
			const path = `/api/chat/${persisted.id}`;
			expect(
				(await request(path, post({ text: "Legacy sync route" }))).status,
			).toBe(404);
			expect(
				(
					await request(
						`${path}/turns`,
						post({
							requestId: randomUUID(),
							text: "No tools",
							tools: ["shell"],
						}),
					)
				).status,
			).toBe(400);
			expect(
				(
					await request(
						`${path}/turns`,
						post({
							requestId: randomUUID(),
							text: "Use attachment",
							attachments: [{ name: "note.txt", text: "test context" }],
						}),
					)
				).status,
			).toBe(202);
			await vi.waitFor(async () =>
				expect((await chat.get(persisted.id)).turn).toBeUndefined(),
			);
			expect(inputs).toHaveLength(1);
			expect(inputs[0]).toContain("test context");
			const temp = await (
				await request("/api/chat", post({ temporary: true }))
			).json();
			expect(
				(
					await request(
						`/api/chat/${temp.id}/turns`,
						post({ requestId: randomUUID(), text: "Transient" }),
					)
				).status,
			).toBe(202);
			await vi.waitFor(async () =>
				expect((await chat.get(temp.id)).turn).toBeUndefined(),
			);

			const restarted = new ChatService(chatDirectory, generate);
			expect((await restarted.list()).map((summary) => summary.id)).toEqual([
				persisted.id,
			]);
			expect((await restarted.get(persisted.id)).messages.at(-1)?.text).toBe(
				"Test reply",
			);
			await expect(restarted.get(temp.id)).rejects.toMatchObject({
				status: 404,
			});
			expect(readdirSync(chatDirectory)).toEqual([`${persisted.id}.json`]);
			expect(
				statSync(join(chatDirectory, `${persisted.id}.json`)).mode & 0o777,
			).toBe(0o600);
		} finally {
			await app.stop();
			rmSync(directory, { recursive: true, force: true });
		}
	});
});

describe("Chat private search", () => {
	it("isolates reviewed queries and attaches source context only on an explicit send", async () => {
		const directory = mkdtempSync(join(tmpdir(), "conduit-search-"));
		const lookup = vi.fn(async (_query: string) => [
			{
				title: "Source",
				url: "https://example.org/",
				snippet: "Indexed snippet",
			},
		]);
		const read = vi.fn(async (_url: string) => "Page excerpt");
		const generate = vi.fn(async (_prompt: string) => "Reply");
		const chat = new ChatService(
			directory,
			generate,
			new ChatSearch(lookup, read),
		);
		const app = createTestServer({ chat });
		await app.start();
		try {
			const post = (path: string, data: unknown) =>
				fetch(app.url(path), {
					method: "POST",
					headers: {
						"X-Conduit-Chat": "1",
						"Content-Type": "application/json",
					},
					body: JSON.stringify(data),
				});
			const current = `/api/chat/${(await chat.create(true)).id}`;
			const other = `/api/chat/${(await chat.create(true)).id}`;
			expect(
				(
					await post(`${current}/search`, {
						query: "public topic",
						text: "private draft",
					})
				).status,
			).toBe(400);
			expect(lookup).not.toHaveBeenCalled();

			const response = await post(`${current}/search`, {
				query: "public topic",
			});
			expect(response.status).toBe(200);
			expect(lookup).toHaveBeenCalledExactlyOnceWith("public topic");
			expect(generate).not.toHaveBeenCalled();
			const result = await response.json();
			expect(
				(await post(`${other}/search/read`, { searchId: result.id, index: 0 }))
					.status,
			).toBe(409);
			expect(
				(await post(`${current}/search/read`, { url: "https://example.org/" }))
					.status,
			).toBe(400);
			expect(read).not.toHaveBeenCalled();
			expect(
				(
					await post(`${current}/search/read`, {
						searchId: result.id,
						index: 0,
					})
				).status,
			).toBe(200);
			expect(read).toHaveBeenCalledExactlyOnceWith("https://example.org/");

			const currentId = current.slice("/api/chat/".length);
			const otherId = other.slice("/api/chat/".length);
			expect(
				(
					await post(`${current}/turns`, {
						requestId: randomUUID(),
						text: "ordinary question",
					})
				).status,
			).toBe(202);
			await vi.waitFor(async () =>
				expect((await chat.get(currentId)).turn).toBeUndefined(),
			);
			expect(generate.mock.calls[0]?.[0]).not.toContain("Indexed snippet");
			expect(
				(
					await post(`${other}/turns`, {
						requestId: randomUUID(),
						text: "cross-chat",
						searchId: result.id,
					})
				).status,
			).toBe(409);
			expect(
				(
					await post(`${current}/turns`, {
						requestId: randomUUID(),
						text: "use sources",
						searchId: result.id,
					})
				).status,
			).toBe(202);
			await vi.waitFor(async () =>
				expect((await chat.get(currentId)).turn).toBeUndefined(),
			);
			expect(generate.mock.calls[1]?.[0]).toContain("Page excerpt");
			expect(
				(
					await post(`${current}/turns`, {
						requestId: randomUUID(),
						text: "reuse sources",
						searchId: result.id,
					})
				).status,
			).toBe(409);

			lookup.mockRejectedValueOnce(new Error("test tunnel failure"));
			expect(
				(await post(`${other}/search`, { query: "another query" })).status,
			).toBe(503);
			expect(
				(
					await post(`${other}/turns`, {
						requestId: randomUUID(),
						text: "ordinary chat after outage",
					})
				).status,
			).toBe(202);
			await vi.waitFor(async () =>
				expect((await chat.get(otherId)).turn).toBeUndefined(),
			);
		} finally {
			await app.stop();
			rmSync(directory, { recursive: true, force: true });
		}
	});
});

describe("durable Chat turns and inbox", () => {
	it("accepts a turn once, reports partial text, and stops without replacing history", async () => {
		const directory = mkdtempSync(join(tmpdir(), "conduit-chat-turn-"));
		const generate = vi.fn(
			async (
				_input: string,
				signal: AbortSignal,
				onText: (text: string) => void,
			) => {
				onText("Visible partial reply");
				return new Promise<string>((_, reject) =>
					signal.addEventListener("abort", () => reject(new Error("Stopped")), {
						once: true,
					}),
				);
			},
		);
		const chat = new ChatService(directory, generate);
		const app = createTestServer({ chat });
		await app.start();
		try {
			const item = await chat.create(false);
			const root = `/api/chat/${item.id}`;
			const post = (path: string, body: unknown) =>
				fetch(app.url(path), {
					method: "POST",
					headers: {
						"X-Conduit-Chat": "1",
						"Content-Type": "application/json",
					},
					body: JSON.stringify(body),
				});
			const requestId = "aaaabbbb-cccc-dddd-eeee-ffffffffffff";
			const accepted = await post(`${root}/turns`, {
				requestId,
				text: "Recoverable prompt",
			});
			expect(accepted.status).toBe(202);
			expect((await accepted.json()).turn.id).toBe(requestId);
			await post(`${root}/turns`, { requestId, text: "Recoverable prompt" });
			expect(generate).toHaveBeenCalledTimes(1);
			const progress = await (await fetch(app.url(root))).json();
			expect(progress.turn).toMatchObject({
				status: "running",
				reply: "Visible partial reply",
			});

			const status = await (await fetch(app.url(`${root}/turns`))).json();
			expect(status).toEqual({
				running: { id: requestId, reply: "Visible partial reply" },
			});

			const restarted = new ChatService(directory, generate);
			expect((await restarted.get(item.id)).turn?.status).toBe("failed");
			const stopped = await (
				await post(`${root}/turns/stop`, { requestId })
			).json();
			expect(stopped.messages).toEqual([]);
			expect(stopped.turn).toMatchObject({
				status: "stopped",
				reply: "Visible partial reply",
			});
			expect((await restarted.get(item.id)).turn?.status).toBe("stopped");
		} finally {
			await app.stop();
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("supports inbox metadata and branching without losing the original on a failed edit", async () => {
		const directory = mkdtempSync(join(tmpdir(), "conduit-chat-history-"));
		const generate = vi.fn(async () => "A distinctive answer.");
		const chat = new ChatService(directory, generate);
		try {
			const parent = await chat.create(false);
			const temporary = await chat.create(true);
			await chat.startTurn(parent.id, {
				requestId: randomUUID(),
				text: "Original prompt",
			});
			await vi.waitFor(async () =>
				expect((await chat.get(parent.id)).turn).toBeUndefined(),
			);
			const pinned = await chat.editMetadata(parent.id, {
				title: "Project notes",
				pinned: true,
				archived: true,
			});
			expect(pinned).toMatchObject({
				title: "Project notes",
				pinned: true,
				archived: true,
			});
			expect(await chat.list("distinctive")).toEqual([
				expect.objectContaining({ id: parent.id, archived: true }),
			]);
			expect(await chat.list("missing")).toEqual([]);
			const branch = await chat.create(false, { id: parent.id, through: 2 });
			expect(branch.messages).toEqual(pinned.messages);
			expect(branch.title).toBe("Branch of Project notes");
			await expect(
				chat.create(false, { id: temporary.id, through: 1 }),
			).rejects.toMatchObject({ status: 400 });

			generate.mockRejectedValueOnce(new Error("provider unavailable"));
			await chat.startTurn(parent.id, {
				requestId: "aaaabbbb-cccc-4444-eeee-ffffffffffff",
				text: "Revised prompt",
				editFrom: 0,
			});
			await vi.waitFor(async () => {
				const result = await chat.get(parent.id);
				expect(result.messages).toEqual(pinned.messages);
				expect(result.turn).toMatchObject({ status: "failed" });
			});
			await chat.startTurn(parent.id, {
				requestId: "aaaabbbb-cccc-4444-eeee-eeeeeeeeeeee",
				retry: true,
			});
			await vi.waitFor(async () => {
				const updated = await chat.get(parent.id);
				expect(updated.turn).toBeUndefined();
				expect(updated.messages[0]?.text).toBe("Revised prompt");
				expect(updated.title).toBe("Project notes");
			});
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});

it("unconditionally enforces loopback, redirect block, no-store, and sanitized errors on /api/stt", async () => {
	let forwarded = 0;
	const upstream = createServer((req, res) => {
		if (req.url === "/redirect") {
			res.writeHead(307, { Location: "/elsewhere" }).end();
		} else {
			forwarded++;
			res.writeHead(200).end('{"text":"Unexpected forwarding"}');
		}
	});
	await new Promise<void>((resolve) =>
		upstream.listen(0, "127.0.0.1", resolve),
	);
	const address = upstream.address();
	if (!address || typeof address === "string")
		throw new Error("Missing test endpoint");
	const app = createTestServer();
	await app.start();
	try {
		// Omitting X-Conduit-Local-Dictation header is rejected with 403 (H15)
		const missingHeader = await fetch(app.url("/api/stt"), {
			method: "POST",
			headers: { "Content-Type": "audio/mp4" },
			body: "test audio",
		});
		expect(missingHeader.status).toBe(403);
		expect(missingHeader.headers.get("Cache-Control")).toBe("no-store");

		const transcribe = () =>
			fetch(app.url("/api/stt"), {
				method: "POST",
				headers: {
					"X-Conduit-Local-Dictation": "1",
					"Content-Type": "audio/mp4",
				},
				body: "test audio",
			});
		vi.stubEnv("CONDUIT_STT_URL", "http://192.0.2.1/inference");
		const denied = await transcribe();
		expect(denied.status).toBe(503);
		expect(denied.headers.get("Cache-Control")).toBe("no-store");
		expect(denied.headers.get("Access-Control-Allow-Origin")).toBeNull();
		expect(await denied.json()).toEqual({
			error: {
				code: "STT_UNAVAILABLE",
				message: "Local dictation is unavailable.",
			},
		});

		vi.stubEnv("CONDUIT_STT_URL", `http://127.0.0.1:${address.port}/redirect`);
		const redirected = await transcribe();
		expect(redirected.status).toBe(503);
		expect(redirected.headers.get("Cache-Control")).toBe("no-store");
		expect(forwarded).toBe(0);

		// Oversized audio (> 8 MiB) rejected with 413 Payload Too Large (M11)
		vi.stubEnv("CONDUIT_STT_URL", `http://127.0.0.1:${address.port}/inference`);
		const oversized = await fetch(app.url("/api/stt"), {
			method: "POST",
			headers: {
				"X-Conduit-Local-Dictation": "1",
				"Content-Type": "audio/webm",
			},
			body: Buffer.alloc(8 * 1024 * 1024 + 16, 1),
		}).catch(() => undefined);
		if (oversized) expect(oversized.status).toBe(413);
		expect(forwarded).toBe(0);
	} finally {
		vi.unstubAllEnvs();
		await app.stop();
		await new Promise<void>((resolve) => upstream.close(() => resolve()));
	}
});

function parseSseFrames(raw: string): {
	events: { id?: string; event?: string; data?: unknown }[];
	comments: string[];
} {
	const events: { id?: string; event?: string; data?: unknown }[] = [];
	const comments: string[] = [];
	for (const block of raw.split("\n\n")) {
		if (!block.trim()) continue;
		let id: string | undefined;
		let event: string | undefined;
		const dataLines: string[] = [];
		for (const line of block.split("\n")) {
			if (line.startsWith(":")) {
				comments.push(line.slice(1).trim());
			} else if (line.startsWith("id:")) {
				id = line.slice(3).trim();
			} else if (line.startsWith("event:")) {
				event = line.slice(6).trim();
			} else if (line.startsWith("data:")) {
				dataLines.push(line.slice(5).trimStart());
			}
		}
		if (dataLines.length) {
			events.push({
				...(id !== undefined && { id }),
				...(event !== undefined && { event }),
				data: JSON.parse(dataLines.join("\n")),
			});
		}
	}
	return { events, comments };
}

describe("Chat SSE turn streaming (/api/chat/:id/turns/stream)", () => {
	it("streams snapshot, coalesced deltas, heartbeats, and terminal done event", async () => {
		const directory = mkdtempSync(join(tmpdir(), "conduit-chat-sse-"));
		let emitText: ((text: string) => void) | undefined;
		let finishTurn: ((reply: string) => void) | undefined;
		const generate = vi.fn(
			async (
				_input: string,
				_signal: AbortSignal,
				onText: (text: string) => void,
			) => {
				emitText = onText;
				onText("Hello");
				return new Promise<string>((resolve) => {
					finishTurn = resolve;
				});
			},
		);
		const chat = new ChatService(
			directory,
			generate,
			undefined,
			false,
			[],
			undefined,
			{ heartbeatMs: 40, coalesceMs: 10 },
		);
		const app = createTestServer({ chat });
		await app.start();
		try {
			const item = await chat.create(false);
			const requestId = randomUUID();
			await chat.startTurn(item.id, { requestId, text: "Stream me" });
			await vi.waitFor(() => expect(emitText).toBeDefined());

			const res = await fetch(app.url(`/api/chat/${item.id}/turns/stream`), {
				headers: { "Sec-Fetch-Site": "same-origin" },
			});
			expect(res.status).toBe(200);
			expect(res.headers.get("Content-Type")).toBe(
				"text/event-stream; charset=utf-8",
			);
			expect(res.headers.get("Cache-Control")).toBe(
				"no-cache, no-store, no-transform",
			);
			expect(res.headers.get("X-Accel-Buffering")).toBe("no");
			expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
			await vi.waitFor(() =>
				expect(chat.streamSubscriberCount(item.id)).toBe(1),
			);

			// Allow at least one heartbeat and emit incremental deltas
			await new Promise((r) => setTimeout(r, 60));
			emitText?.("Hello, world");
			await new Promise((r) => setTimeout(r, 25));
			emitText?.("Hello, world!");
			await new Promise((r) => setTimeout(r, 25));
			finishTurn?.("Hello, world!");

			const raw = await res.text();
			const { events, comments } = parseSseFrames(raw);
			expect(comments.length).toBeGreaterThanOrEqual(1);
			expect(events[0]).toEqual({
				id: "1",
				event: "snapshot",
				data: {
					turn: { id: requestId, status: "running", reply: "Hello" },
				},
			});
			const deltas = events.filter((e) => e.event === "delta");
			expect(deltas.length).toBeGreaterThanOrEqual(1);
			let rebuilt = "Hello";
			for (const d of deltas) {
				const payload = d.data as { id: string; offset: number; delta: string };
				expect(payload.id).toBe(requestId);
				expect(payload.offset).toBe(rebuilt.length);
				rebuilt += payload.delta;
			}
			expect(rebuilt).toBe("Hello, world!");
			const terminal = events.at(-1);
			expect(terminal?.event).toBe("done");
			expect(
				(
					terminal?.data as { chat: { messages: { text: string }[] } }
				).chat.messages.at(-1)?.text,
			).toBe("Hello, world!");
			expect(chat.streamSubscriberCount(item.id)).toBe(0);

			// Connecting after completion immediately emits terminal done and closes
			const lateRes = await fetch(app.url(`/api/chat/${item.id}/turns/stream`));
			expect(lateRes.status).toBe(200);
			const lateFrames = parseSseFrames(await lateRes.text());
			expect(lateFrames.events).toHaveLength(1);
			expect(lateFrames.events[0]?.event).toBe("done");
			expect(chat.streamSubscriberCount(item.id)).toBe(0);
		} finally {
			chat.close();
			await app.stop();
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("emits stopped and failed terminal events cleanly", async () => {
		const directory = mkdtempSync(join(tmpdir(), "conduit-chat-sse-term-"));
		let rejectTurn: ((err: Error) => void) | undefined;
		const generate = vi.fn(
			async (
				_input: string,
				signal: AbortSignal,
				onText: (text: string) => void,
			) => {
				onText("Partial");
				return new Promise<string>((_, reject) => {
					rejectTurn = reject;
					signal.addEventListener("abort", () => reject(new Error("Stopped")), {
						once: true,
					});
				});
			},
		);
		const chat = new ChatService(directory, generate);
		const app = createTestServer({ chat });
		await app.start();
		try {
			const item = await chat.create(false);

			// Stopped turn
			const stopReqId = randomUUID();
			await chat.startTurn(item.id, { requestId: stopReqId, text: "Stop me" });
			const stopStream = fetch(app.url(`/api/chat/${item.id}/turns/stream`));
			await vi.waitFor(() =>
				expect(chat.streamSubscriberCount(item.id)).toBe(1),
			);
			await chat.stopTurn(item.id, stopReqId);
			const stopFrames = parseSseFrames(await (await stopStream).text());
			expect(stopFrames.events.at(-1)?.event).toBe("stopped");

			// Failed turn
			const failReqId = randomUUID();
			await chat.startTurn(item.id, { requestId: failReqId, text: "Fail me" });
			const failStream = fetch(app.url(`/api/chat/${item.id}/turns/stream`));
			await vi.waitFor(() =>
				expect(chat.streamSubscriberCount(item.id)).toBe(1),
			);
			rejectTurn?.(new Error("boom"));
			const failFrames = parseSseFrames(await (await failStream).text());
			expect(failFrames.events.at(-1)?.event).toBe("failed");
		} finally {
			chat.close();
			await app.stop();
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("enforces PIN 401, cross-origin 403, subscriber 429 cap, and clean client abort + close teardown", async () => {
		const directory = mkdtempSync(join(tmpdir(), "conduit-chat-sse-sec-"));
		const generate = vi.fn(
			async (_input: string, signal: AbortSignal) =>
				new Promise<string>((_, reject) =>
					signal.addEventListener("abort", () => reject(new Error("Stopped")), {
						once: true,
					}),
				),
		);
		const chat = new ChatService(
			directory,
			generate,
			undefined,
			false,
			[],
			undefined,
			{ maxPerChat: 2, maxTotal: 4 },
		);
		const auth = new AuthManager();
		auth.setPin("1234");
		const app = createTestServer({ chat, auth });
		await app.start();
		try {
			const item = await chat.create(false);
			await chat.startTurn(item.id, { requestId: randomUUID(), text: "Hold" });

			// Unauthenticated -> 401
			const unauth = await fetch(app.url(`/api/chat/${item.id}/turns/stream`));
			expect(unauth.status).toBe(401);

			// Cross-origin -> 403
			const crossOrigin = await fetch(
				app.url(`/api/chat/${item.id}/turns/stream`),
				{ headers: { "Sec-Fetch-Site": "cross-site" } },
			);
			expect(crossOrigin.status).toBe(403);

			// Authenticate via PIN
			const authRes = await fetch(app.url("/auth"), {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ pin: "1234" }),
			});
			const cookie = authRes.headers.get("set-cookie")?.split(";")[0] ?? "";
			expect(cookie).toContain("relay_");

			// Open 2 streams (cap = 2)
			const ac1 = new AbortController();
			const ac2 = new AbortController();
			const res1 = await fetch(app.url(`/api/chat/${item.id}/turns/stream`), {
				headers: { Cookie: cookie },
				signal: ac1.signal,
			});
			const res2 = await fetch(app.url(`/api/chat/${item.id}/turns/stream`), {
				headers: { Cookie: cookie },
				signal: ac2.signal,
			});
			expect(res1.status).toBe(200);
			expect(res2.status).toBe(200);
			await vi.waitFor(() =>
				expect(chat.streamSubscriberCount(item.id)).toBe(2),
			);

			// 3rd stream hits 429 cap before headers
			const third = await fetch(app.url(`/api/chat/${item.id}/turns/stream`), {
				headers: { Cookie: cookie },
			});
			expect(third.status).toBe(429);

			// Client abort cleans up subscriber slot
			ac1.abort();
			await res1.body?.cancel().catch(() => undefined);
			await vi.waitFor(() =>
				expect(chat.streamSubscriberCount(item.id)).toBe(1),
			);

			// chat.close() ends remaining stream cleanly
			chat.close();
			await res2.text().catch(() => undefined);
			expect(chat.streamSubscriberCount()).toBe(0);
		} finally {
			chat.close();
			await app.stop();
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
