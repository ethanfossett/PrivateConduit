// ─── HTTP Request Router ─────────────────────────────────────────────────────
// Unified HTTP request handling extracted from server.ts and daemon.ts.
// Owns: CORS headers, auth endpoints, auth gate, route dispatch (health, info,
// setup, projects, push APIs, CA download, project routes, root/dashboard),
// and static file serving.

import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AuthManager } from "../auth.js";
import { handleChatApi } from "../chat/http.js";
import type { ChatService } from "../chat/service.js";
import { createLogger } from "../logger.js";
import type {
	ApiError,
	AuthResponse,
	AuthStatusResponse,
	DashboardProjectResponse,
	HealthResponse,
	InfoResponse,
	ProjectStatusResponse,
	ProjectsListResponse,
	PushOkResponse,
	SetupInfoResponse,
	ThemesResponse,
	VapidKeyResponse,
} from "../shared-types.js";
import { getVersion } from "../version.js";
import {
	getClientIp,
	parseCookies,
	readBody,
	readRawBody,
} from "./http-utils.js";
import {
	firstHeaderValue,
	isHttpsRequest,
	isSameOriginHeader,
} from "./origin.js";
import type { PushNotificationManager } from "./push.js";
import { serveStaticFile, tryServeStatic } from "./static-files.js";

const log = createLogger("router");

// ─── MIME types ──────────────────────────────────────────────────────────────

export const MIME_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".mjs": "application/javascript; charset=utf-8",
	".json": "application/json",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".svg": "image/svg+xml",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".webp": "image/webp",
	".webmanifest": "application/manifest+json",
	".map": "application/json",
};

// ─── Types ───────────────────────────────────────────────────────────────────

export interface RouterProject {
	slug: string;
	directory: string;
	title: string;
	status?: "registering" | "ready" | "error";
	/** Error message when status is "error". */
	error?: string;
	/** Connected browser clients for this project. */
	clients?: number;
	/** Cached session count for this project. */
	sessions?: number;
	/** True when at least one session is busy or retrying. */
	isProcessing?: boolean;
}

export interface RequestRouterDeps {
	chat?: ChatService;
	auth: AuthManager;
	staticDir: string;
	getProjects: () => RouterProject[];
	/** Remove a project by slug (optional — daemon mode only). */
	removeProject?: (slug: string) => Promise<void>;
	codeReview?: (slug: string) => Promise<object>;
	createWorktree?: (slug: string) => Promise<object>;
	port: number;
	isTls: boolean;
	pushManager?: PushNotificationManager;
	/** Paths exempt from the auth gate (e.g. daemon uses ["/setup", "/health", "/api/status"]) */
	authExemptPaths?: string[];
	/** Custom health response — daemon returns getStatus() */
	getHealthResponse?: () => object;
	/** Delegate project API requests — server uses project.onApiRequest */
	onProjectApiRequest?: (
		slug: string,
		req: IncomingMessage,
		res: ServerResponse,
		subPath: string,
	) => boolean;
	/** Path to CA root certificate for /ca/download (PEM fallback) */
	caRootPath?: string;
	/** Pre-converted DER-encoded CA cert for iOS-friendly download. */
	caCertDer?: Buffer;
}

/** Serialize a RouterProject to the dashboard API shape. */
function serializeProject(p: RouterProject): DashboardProjectResponse {
	return {
		slug: p.slug,
		path: p.directory,
		title: p.title || "",
		status: p.status ?? "ready",
		...(p.error != null && { error: p.error }),
		sessions: p.sessions ?? 0,
		clients: p.clients ?? 0,
		isProcessing: p.isProcessing ?? false,
	};
}

// ─── RequestRouter ───────────────────────────────────────────────────────────

export class RequestRouter {
	private readonly chat: ChatService | undefined;
	private readonly auth: AuthManager;
	private readonly sessionCookieName =
		process.env["CONDUIT_DEPLOYMENT_CHANNEL"] === "testing"
			? "relay_testing_session"
			: "relay_session";
	private readonly staticDir: string;
	private readonly getProjects: () => RouterProject[];
	private readonly removeProject?: (slug: string) => Promise<void>;
	private readonly codeReview: RequestRouterDeps["codeReview"];
	private readonly createWorktree: RequestRouterDeps["createWorktree"];
	private readonly port: number;
	private readonly isTls: boolean;
	private readonly pushManager?: PushNotificationManager;
	private readonly authExemptPaths: string[];
	private readonly getHealthResponse?: () => object;
	private readonly onProjectApiRequest?: RequestRouterDeps["onProjectApiRequest"];
	private readonly caRootPath?: string;
	private readonly caCertDer?: Buffer;

	constructor(deps: RequestRouterDeps) {
		this.chat = deps.chat;
		this.auth = deps.auth;
		this.staticDir = deps.staticDir;
		this.getProjects = deps.getProjects;
		if (deps.removeProject) this.removeProject = deps.removeProject;
		this.codeReview = deps.codeReview;
		this.createWorktree = deps.createWorktree;
		this.port = deps.port;
		this.isTls = deps.isTls;
		if (deps.pushManager != null) this.pushManager = deps.pushManager;
		this.authExemptPaths = deps.authExemptPaths ?? [];
		if (deps.getHealthResponse != null)
			this.getHealthResponse = deps.getHealthResponse;
		this.onProjectApiRequest = deps.onProjectApiRequest;
		if (deps.caRootPath != null) this.caRootPath = deps.caRootPath;
		if (deps.caCertDer != null) this.caCertDer = deps.caCertDer;
	}

	// ─── Main entry point ────────────────────────────────────────────────

	async handleRequest(
		req: IncomingMessage,
		res: ServerResponse,
	): Promise<void> {
		const url = new URL(
			req.url ?? "/",
			`http://${req.headers.host ?? "localhost"}`,
		);
		const pathname = url.pathname;
		const isChatApi =
			pathname === "/api/chat" || pathname.startsWith("/api/chat/");
		const isProjectApiRoute = /^\/p\/[^/]+\/api\//.test(pathname);
		const isApiRoute = pathname.startsWith("/api/") || isProjectApiRoute;

		try {
			res.setHeader("Vary", "Origin");

			if (req.method === "OPTIONS") {
				if (
					req.headers.origin !== undefined &&
					!isSameOriginHeader(req, this.isTls)
				) {
					res.writeHead(403, { "Content-Type": "application/json" });
					res.end(
						JSON.stringify({
							error: {
								code: "FORBIDDEN",
								message: "Cross-origin request rejected",
							},
						} satisfies ApiError),
					);
					return;
				}
				res.writeHead(204);
				res.end();
				return;
			}

			// ─── Cross-origin / Fetch-Metadata / CSRF boundary ───────────
			const hasOrigin = req.headers.origin !== undefined;
			const secFetchSite = firstHeaderValue(
				req.headers["sec-fetch-site"],
			)?.toLowerCase();
			const secFetchMode = firstHeaderValue(
				req.headers["sec-fetch-mode"],
			)?.toLowerCase();
			const isSafeMethod = req.method === "GET" || req.method === "HEAD";

			// Rule A: Reject any request carrying a non-same-origin Origin header.
			if (hasOrigin && !isSameOriginHeader(req, this.isTls)) {
				res.writeHead(403, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						error: {
							code: "FORBIDDEN",
							message: "Cross-origin request rejected",
						},
					} satisfies ApiError),
				);
				return;
			}

			// Rule B: Enforce Sec-Fetch-Site when present (reject cross-site and
			// same-site cross-port requests; allow only safe top-level navigations
			// to non-API pages).
			if (
				secFetchSite !== undefined &&
				secFetchSite !== "same-origin" &&
				secFetchSite !== "none"
			) {
				const allowCrossOriginNavigation =
					isSafeMethod && secFetchMode === "navigate" && !isApiRoute;
				if (!allowCrossOriginNavigation) {
					res.writeHead(403, { "Content-Type": "application/json" });
					res.end(
						JSON.stringify({
							error: {
								code: "FORBIDDEN",
								message: "Cross-origin request rejected",
							},
						} satisfies ApiError),
					);
					return;
				}
			}

			// Rule C: Require an explicit custom header on browser state-changing
			// requests as CSRF defense-in-depth (works in both Tailnet-only and PIN
			// modes without breaking non-browser CLI / smoke-check requests).
			if (!isSafeMethod && (hasOrigin || secFetchSite !== undefined)) {
				const hasRequiredHeader = isChatApi
					? req.headers["x-conduit-chat"] === "1"
					: /^\/api\/code\/[^/]+\/worktree$/.test(pathname)
						? req.headers["x-conduit-workstation"] === "1"
						: pathname === "/api/stt"
							? req.headers["x-conduit-local-dictation"] === "1" ||
								req.headers["x-conduit-request"] === "1"
							: req.headers["x-conduit-request"] === "1";
				if (!hasRequiredHeader) {
					res.writeHead(403, { "Content-Type": "application/json" });
					res.end(
						JSON.stringify({
							error: {
								code: "FORBIDDEN",
								message: "Same-origin request header required",
							},
						} satisfies ApiError),
					);
					return;
				}
			}

			// ─── Auth endpoint (always accessible) ──────────────────────
			if (pathname === "/auth" && req.method === "POST") {
				await this.handleAuth(req, res);
				return;
			}

			// ─── Auth status API (before auth gate — tells client if auth is needed) ──
			if (pathname === "/api/auth/status" && req.method === "GET") {
				const hasPin = this.auth.hasPin();
				const authenticated = hasPin ? this.checkAuth(req) : true;
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						hasPin,
						authenticated,
					} satisfies AuthStatusResponse),
				);
				return;
			}

			// ─── Auth gate (if PIN is set) ──────────────────────────────
			if (this.auth.hasPin()) {
				const authed = this.checkAuth(req);
				if (!authed) {
					const isExempt = this.authExemptPaths.includes(pathname);
					if (!isExempt) {
						const isBrowserRoute =
							!isProjectApiRoute &&
							(pathname === "/" ||
								pathname === "" ||
								pathname === "/auth" ||
								pathname === "/chat" ||
								pathname === "/chat/" ||
								pathname.startsWith("/p/"));
						const hasPinHeader = req.headers["x-relay-pin"] !== undefined;

						if (isApiRoute || hasPinHeader) {
							res.writeHead(401, {
								"Content-Type": "application/json",
							});
							res.end(
								JSON.stringify({
									error: {
										code: "AUTH_REQUIRED",
										message: "PIN required",
									},
								} satisfies ApiError),
							);
							return;
						}
						if (isBrowserRoute) {
							if (pathname !== "/auth") {
								res.writeHead(302, {
									Location:
										pathname === "/"
											? "/auth"
											: `/auth?${new URLSearchParams({ next: pathname + url.search })}`,
								});
								res.end();
								return;
							}
							// /auth itself serves the Svelte SPA
							await this.serveStaticFile(res, "index.html");
							return;
						}
						// Static files fall through so the login page can load assets
					}
				}
			}

			// ─── Auth page (GET /auth — serves Svelte PinPage) ──────────
			if (pathname === "/auth" && req.method === "GET") {
				await this.serveStaticFile(res, "index.html");
				return;
			}

			// ─── Setup page (serves Svelte SetupPage) ───────────────────
			if (pathname === "/setup") {
				await this.serveStaticFile(res, "index.html");
				return;
			}

			// ─── Setup info API ─────────────────────────────────────────
			if (pathname === "/api/setup-info" && req.method === "GET") {
				const lanMode = url.searchParams.get("mode") === "lan";
				const host = req.headers.host ?? `localhost:${this.port}`;
				const hostBase = host.replace(/:\d+$/, "");
				const httpsUrl = `https://${hostBase}:${this.port}`;
				const httpUrl = `http://${hostBase}:${this.port}`;
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						httpsUrl,
						httpUrl,
						hasCert: this.isTls,
						lanMode,
					} satisfies SetupInfoResponse),
				);
				return;
			}

			// ─── Health check (/health and /api/status) ─────────────────
			if (pathname === "/health" || pathname === "/api/status") {
				const body = this.getHealthResponse
					? this.getHealthResponse()
					: ({
							ok: true,
							projects: this.getProjects().length,
							uptime: process.uptime(),
						} satisfies HealthResponse);
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify(body));
				return;
			}

			// ─── Info endpoint ───────────────────────────────────────────
			if (pathname === "/info") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({ version: getVersion() } satisfies InfoResponse),
				);
				return;
			}

			// ─── Theme list API ─────────────────────────────────────────
			if (pathname === "/api/themes" && req.method === "GET") {
				try {
					const { loadThemeFiles } = await import("./theme-loader.js");
					const themes: ThemesResponse = await loadThemeFiles();
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(JSON.stringify(themes));
				} catch {
					res.writeHead(500, { "Content-Type": "application/json" });
					res.end(
						JSON.stringify({
							error: {
								code: "THEME_LOAD_FAILED",
								message: "Failed to load themes",
							},
						} satisfies ApiError),
					);
				}
				return;
			}

			if (isChatApi) {
				await handleChatApi(this.chat, pathname, req, res);
				return;
			}
			if (
				(pathname === "/chat" || pathname === "/chat/") &&
				req.method === "GET"
			) {
				res.setHeader("X-DNS-Prefetch-Control", "off");
				await this.serveStaticFile(res, "index.html");
				return;
			}

			const workstation = /^\/api\/code\/([^/]+)\/(review|worktree)$/.exec(
				pathname,
			);
			if (workstation) {
				const slug = decodeURIComponent(workstation[1] ?? "");
				const project = this.getProjects().find((entry) => entry.slug === slug);
				const operation =
					workstation[2] === "review" && req.method === "GET"
						? this.codeReview
						: workstation[2] === "worktree" &&
								req.method === "POST" &&
								req.headers["x-conduit-workstation"] === "1"
							? this.createWorktree
							: undefined;
				if (!project || !operation) {
					res.writeHead(404);
					res.end();
					return;
				}
				try {
					const data = await operation(slug);
					res.writeHead(200, {
						"Content-Type": "application/json",
						"Cache-Control": "no-store",
					});
					res.end(JSON.stringify(data));
				} catch {
					res.writeHead(409, {
						"Content-Type": "application/json",
						"Cache-Control": "no-store",
					});
					res.end(
						JSON.stringify({
							message:
								"The relay could not complete this Git operation. Check the project’s local checkout.",
						}),
					);
				}
				return;
			}

			// ─── Projects list API ──────────────────────────────────────
			if (pathname === "/api/projects" && req.method === "GET") {
				const projects = this.getProjects();
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						projects: projects.map(serializeProject),
						version: getVersion(),
					} satisfies ProjectsListResponse),
				);
				return;
			}

			// ─── Delete project API ────────────────────────────────
			{
				const deleteMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
				if (deleteMatch && req.method === "DELETE") {
					// biome-ignore lint/style/noNonNullAssertion: safe — guarded by regex match on line above
					const slug = decodeURIComponent(deleteMatch[1]!);
					if (!this.removeProject) {
						res.writeHead(501, { "Content-Type": "application/json" });
						res.end(
							JSON.stringify({
								error: {
									code: "NOT_SUPPORTED",
									message: "Removing projects is not supported in this mode",
								},
							} satisfies ApiError),
						);
						return;
					}
					try {
						await this.removeProject(slug);
						res.writeHead(200, { "Content-Type": "application/json" });
						res.end(JSON.stringify({ ok: true }));
					} catch (err) {
						res.writeHead(404, { "Content-Type": "application/json" });
						res.end(
							JSON.stringify({
								error: {
									code: "NOT_FOUND",
									message: err instanceof Error ? err.message : "Unknown error",
								},
							} satisfies ApiError),
						);
					}
					return;
				}
			}

			// ─── Push notification API ──────────────────────────────────
			if (await this.handlePushRoutes(pathname, req, res)) {
				return;
			}

			// ─── Local speech-to-text API ───────────────────────────────
			if (await this.handleSttRoute(pathname, req, res)) {
				return;
			}

			// ─── CA certificate download ────────────────────────────────
			if (pathname === "/ca/download") {
				await this.handleCaDownload(res);
				return;
			}

			// ─── Project routes: /p/{slug}/... ──────────────────────────
			const projectMatch = pathname.match(/^\/p\/([^/]+)(\/.*)?$/);
			if (projectMatch) {
				const slug = projectMatch[1];
				const subPath = projectMatch[2] ?? "/";
				const projects = this.getProjects();
				const project = projects.find((p) => p.slug === slug);

				if (!project) {
					res.writeHead(404, { "Content-Type": "application/json" });
					res.end(
						JSON.stringify({
							error: {
								code: "NOT_FOUND",
								message: `Project "${slug}" not found`,
							},
						} satisfies ApiError),
					);
					return;
				}

				// ─── Per-project status API ─────────────────────────
				if (subPath === "/api/status" && req.method === "GET") {
					// Auth gate — return JSON 401, not 302 redirect
					if (this.auth.hasPin() && !this.checkAuth(req)) {
						res.writeHead(401, { "Content-Type": "application/json" });
						res.end(
							JSON.stringify({
								error: {
									code: "AUTH_REQUIRED",
									message: "PIN required",
								},
							} satisfies ApiError),
						);
						return;
					}
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(
						JSON.stringify({
							status: project.status ?? "ready",
							...(project.error != null && { error: project.error }),
						} satisfies ProjectStatusResponse),
					);
					return;
				}

				// API sub-routes — delegate if handler provided
				if (subPath.startsWith("/api/") && this.onProjectApiRequest) {
					const handled = this.onProjectApiRequest(
						// biome-ignore lint/style/noNonNullAssertion: safe — regex match guarantees capture group
						slug!,
						req,
						res,
						subPath.slice(4),
					);
					if (handled) return;
				}

				// Serve index.html for SPA routes
				await this.serveStaticFile(res, "index.html");
				return;
			}

			// ─── Static files ───────────────────────────────────────────
			if (pathname !== "/" && pathname !== "") {
				const served = await this.tryServeStatic(res, pathname.slice(1));
				if (served) return;
			}

			// ─── Root: single-project redirect or dashboard ─────────────
			const projects = this.getProjects();
			if (projects.length === 1) {
				// biome-ignore lint/style/noNonNullAssertion: safe — guarded by length check
				const slug = projects[0]!.slug;
				res.writeHead(302, { Location: `/p/${slug}/` });
				res.end();
				return;
			}

			// 0 or multiple projects — serve Svelte dashboard
			await this.serveStaticFile(res, "index.html");
		} catch (err) {
			log.error("Request error:", err);
			if (!res.headersSent) {
				res.writeHead(500, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						error: {
							code: "INTERNAL_ERROR",
							message: "Internal server error",
						},
					} satisfies ApiError),
				);
			}
		}
	}

	// ─── Auth (public — needed by WS upgrade handlers) ──────────────────

	checkAuth(req: IncomingMessage): boolean {
		// Check cookie
		const cookies = parseCookies(req.headers.cookie ?? "");
		const sessionCookie = cookies[this.sessionCookieName];
		if (sessionCookie && this.auth.validateCookie(sessionCookie)) {
			return true;
		}

		// Check X-Relay-Pin header
		const pinHeader = req.headers["x-relay-pin"];
		if (typeof pinHeader === "string") {
			const ip = getClientIp(req);
			const result = this.auth.authenticate(pinHeader, ip);
			return result.ok;
		}

		return false;
	}

	// ─── Private: Auth handler ──────────────────────────────────────────

	private async handleAuth(
		req: IncomingMessage,
		res: ServerResponse,
	): Promise<void> {
		const body = await readBody(req);
		let pin: string;

		try {
			const data = JSON.parse(body);
			pin = String(data.pin ?? "");
		} catch {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: { code: "BAD_REQUEST", message: "Invalid JSON" },
				} satisfies ApiError),
			);
			return;
		}

		const ip = getClientIp(req);
		const result = this.auth.authenticate(pin, ip);

		// TODO(B10): Auth error responses use { ok, locked, retryAfter } / { ok, attemptsLeft }
		// shape, inconsistent with the standard { error: { code, message } } used elsewhere.
		// Unifying requires a breaking API change. Track in a future API versioning pass.
		if (result.ok) {
			const secureAttr = isHttpsRequest(req, this.isTls) ? "; Secure" : "";
			res.writeHead(200, {
				"Content-Type": "application/json",
				"Set-Cookie": `${this.sessionCookieName}=${result.cookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400${secureAttr}`,
			});
			res.end(JSON.stringify({ ok: true } satisfies AuthResponse));
		} else if (result.locked) {
			res.writeHead(429, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					ok: false,
					locked: true,
					retryAfter: result.retryAfter ?? 0,
				} satisfies AuthResponse),
			);
		} else {
			const attemptsLeft = this.auth.getRemainingAttempts(ip);
			res.writeHead(401, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({ ok: false, attemptsLeft } satisfies AuthResponse),
			);
		}
	}

	// ─── Private: Local speech-to-text ──────────────────────────────────
	// Forwards recorded audio to a local whisper.cpp server (loopback only).
	// Configure with CONDUIT_STT_URL (default http://127.0.0.1:8178/inference).

	private async handleSttRoute(
		pathname: string,
		req: IncomingMessage,
		res: ServerResponse,
	): Promise<boolean> {
		if (pathname !== "/api/stt" || req.method !== "POST") return false;

		const sttUrl =
			process.env["CONDUIT_STT_URL"] ?? "http://127.0.0.1:8178/inference";
		res.setHeader("Cache-Control", "no-store");
		try {
			const endpoint = new URL(sttUrl);
			// Dictation recordings must stay on this host, including redirects.
			if (endpoint.hostname === "localhost") endpoint.hostname = "127.0.0.1";
			if (
				!["127.0.0.1", "[::1]"].includes(endpoint.hostname) ||
				!["http:", "https:"].includes(endpoint.protocol) ||
				endpoint.username ||
				endpoint.password
			) {
				throw new Error("Local dictation is unavailable.");
			}
			const audio = await readRawBody(req, 8 * 1024 * 1024);
			if (audio.length === 0) {
				res.writeHead(400, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						error: { code: "BAD_REQUEST", message: "Empty audio body" },
					} satisfies ApiError),
				);
				return true;
			}

			const contentTypeHeader = req.headers["content-type"];
			const contentType =
				(typeof contentTypeHeader === "string"
					? contentTypeHeader.split(";")[0]
					: "") || "audio/webm";
			const extension = contentType.includes("mp4")
				? "m4a"
				: contentType.includes("wav")
					? "wav"
					: contentType.includes("ogg")
						? "ogg"
						: "webm";

			const form = new FormData();
			form.append(
				"file",
				new Blob([Uint8Array.from(audio)], { type: contentType }),
				`audio.${extension}`,
			);
			form.append("temperature", "0");
			form.append("response_format", "json");

			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), 120_000);
			const onClose = () => controller.abort();
			res.once("close", onClose);
			let payload: { text?: string };
			try {
				const upstream = await fetch(endpoint, {
					method: "POST",
					body: form,
					signal: controller.signal,
					redirect: "error",
				});
				if (!upstream.ok)
					throw new Error(`stt server responded ${upstream.status}`);
				payload = (await upstream.json()) as { text?: string };
			} finally {
				clearTimeout(timer);
				res.off("close", onClose);
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ text: (payload.text ?? "").trim() }));
		} catch {
			if (res.destroyed) return true;
			res.writeHead(503, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: {
						code: "STT_UNAVAILABLE",
						message: "Local dictation is unavailable.",
					},
				} satisfies ApiError),
			);
		}
		return true;
	}

	// ─── Private: Push notification routes ──────────────────────────────
	// Returns true if the route was handled (caller should return), false otherwise.

	private async handlePushRoutes(
		pathname: string,
		req: IncomingMessage,
		res: ServerResponse,
	): Promise<boolean> {
		if (pathname === "/api/push/vapid-key" && req.method === "GET") {
			const publicKey = this.pushManager?.getPublicKey();
			if (!publicKey) {
				res.writeHead(404, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						error: {
							code: "NOT_AVAILABLE",
							message: "Push notifications not available",
						},
					} satisfies ApiError),
				);
			} else {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ publicKey } satisfies VapidKeyResponse));
			}
			return true;
		}

		if (pathname === "/api/push/subscribe" && req.method === "POST") {
			if (!this.pushManager) {
				res.writeHead(404, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						error: {
							code: "NOT_AVAILABLE",
							message: "Push notifications not available",
						},
					} satisfies ApiError),
				);
				return true;
			}
			const body = await readBody(req);
			try {
				const { subscription, showDetails } = JSON.parse(body);
				if (!subscription?.endpoint) {
					res.writeHead(400, { "Content-Type": "application/json" });
					res.end(
						JSON.stringify({
							error: {
								code: "BAD_REQUEST",
								message: "Missing subscription endpoint",
							},
						} satisfies ApiError),
					);
					return true;
				}
				this.pushManager.addSubscription(subscription.endpoint, {
					endpoint: subscription.endpoint,
					keys: subscription.keys,
					showDetails: showDetails === true,
				});
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ ok: true } satisfies PushOkResponse));
			} catch {
				res.writeHead(400, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						error: { code: "BAD_REQUEST", message: "Invalid JSON" },
					} satisfies ApiError),
				);
			}
			return true;
		}

		if (pathname === "/api/push/history" && req.method === "GET") {
			res.writeHead(200, {
				"Content-Type": "application/json",
				"Cache-Control": "no-store",
			});
			res.end(
				JSON.stringify({
					entries: this.pushManager?.listNotifications() ?? [],
				}),
			);
			return true;
		}

		if (pathname === "/api/push/history" && req.method === "DELETE") {
			this.pushManager?.clearNotificationHistory();
			res.writeHead(204, { "Cache-Control": "no-store" });
			res.end();
			return true;
		}

		if (pathname === "/api/push/test" && req.method === "POST") {
			const body = await readBody(req);
			let endpoint: unknown;
			try {
				endpoint = JSON.parse(body)?.endpoint;
			} catch {
				// Report malformed and missing endpoints with the same error below.
			}
			if (typeof endpoint !== "string" || !endpoint) {
				res.writeHead(400, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ ok: false }));
				return true;
			}
			const accepted = await this.pushManager?.sendTo(endpoint, {
				type: "delivery_check",
				title: "Conduit · Push delivery check",
				body: "This notification came from your Conduit server.",
				tag: "conduit-delivery-check",
			});
			res.writeHead(accepted ? 200 : 503, {
				"Content-Type": "application/json",
			});
			res.end(JSON.stringify({ ok: accepted === true }));
			return true;
		}

		if (pathname === "/api/push/unsubscribe" && req.method === "POST") {
			if (!this.pushManager) {
				res.writeHead(404, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						error: {
							code: "NOT_AVAILABLE",
							message: "Push notifications not available",
						},
					} satisfies ApiError),
				);
				return true;
			}
			const body = await readBody(req);
			try {
				const { endpoint } = JSON.parse(body);
				if (!endpoint) {
					res.writeHead(400, { "Content-Type": "application/json" });
					res.end(
						JSON.stringify({
							error: {
								code: "BAD_REQUEST",
								message: "Missing endpoint",
							},
						} satisfies ApiError),
					);
					return true;
				}
				this.pushManager.removeSubscription(endpoint);
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ ok: true } satisfies PushOkResponse));
			} catch {
				res.writeHead(400, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						error: { code: "BAD_REQUEST", message: "Invalid JSON" },
					} satisfies ApiError),
				);
			}
			return true;
		}

		return false;
	}

	// ─── Private: CA certificate download ───────────────────────────────

	private async handleCaDownload(res: ServerResponse): Promise<void> {
		// Prefer DER-encoded .cer for reliable iOS profile installation.
		if (this.caCertDer) {
			res.writeHead(200, {
				"Content-Type": "application/x-x509-ca-cert",
				"Content-Disposition": 'attachment; filename="conduit-ca.cer"',
				"Content-Length": this.caCertDer.length,
			});
			res.end(this.caCertDer);
			return;
		}

		// Fallback to PEM from disk
		if (!this.caRootPath) {
			res.writeHead(404, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: {
						code: "NOT_FOUND",
						message: "No CA certificate available",
					},
				} satisfies ApiError),
			);
			return;
		}
		try {
			const pem = await readFile(this.caRootPath);
			res.writeHead(200, {
				"Content-Type": "application/x-pem-file",
				"Content-Disposition": 'attachment; filename="conduit-ca.pem"',
				"Content-Length": pem.length,
			});
			res.end(pem);
		} catch (err) {
			log.warn(
				{ path: this.caRootPath, error: err },
				"Failed to read CA certificate file",
			);
			res.writeHead(404, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: {
						code: "NOT_FOUND",
						message: "CA certificate file not found",
					},
				} satisfies ApiError),
			);
		}
	}

	// ─── Private: Static file serving ───────────────────────────────────

	/** Delegates to the extracted static-files module. */
	private async serveStaticFile(
		res: ServerResponse,
		filePath: string,
	): Promise<void> {
		return serveStaticFile(this.staticDir, res, filePath);
	}

	/** Delegates to the extracted static-files module. */
	private async tryServeStatic(
		res: ServerResponse,
		filePath: string,
	): Promise<boolean> {
		return tryServeStatic(this.staticDir, res, filePath);
	}
}
