// ─── HTTP Request Router ─────────────────────────────────────────────────────
// Unified HTTP request handling extracted from server.ts and daemon.ts.
// Owns: Origin/CSRF security boundary, auth gate, and route dispatch to focused
// route modules (auth, system, chat, projects, push, stt, static files).

import type { IncomingMessage, ServerResponse } from "node:http";
import type { AuthManager } from "../auth.js";
import { handleChatApi } from "../chat/http.js";
import type { ChatService } from "../chat/service.js";
import { createLogger } from "../logger.js";
import type { MullvadSearchService } from "../privacy/mullvad-search.js";
import type { ApiError } from "../shared-types.js";
import {
	expectedRequestOrigin,
	firstHeaderValue,
	isSameOriginHeader,
	type OriginTrustOptions,
} from "./origin.js";
import type { PushNotificationManager } from "./push.js";
import {
	checkRequestAuth,
	getSessionCookieName,
	handleAuthLogin,
	handleAuthLogout,
	handleAuthStatus,
} from "./routes/auth.js";
import {
	handleProjectApiRoutes,
	handleProjectPageRoute,
	type RouterProject,
} from "./routes/projects.js";
import { handlePushRoutes } from "./routes/push.js";
import {
	handleResearchRoutes,
	type MullvadControlAdapter,
} from "./routes/research.js";
import { handleSttRoute } from "./routes/stt.js";
import { handleCaDownload, handleSystemRoutes } from "./routes/system.js";
import { serveStaticFile, tryServeStatic } from "./static-files.js";

export type { RouterProject } from "./routes/projects.js";
export { MIME_TYPES } from "./static-files.js";

const log = createLogger("router");

export interface RequestRouterDeps {
	chat?: ChatService;
	mullvadSearch?: MullvadSearchService | undefined;
	mullvadControl?: MullvadControlAdapter | undefined;
	auth: AuthManager;
	staticDir: string;
	getProjects: () => RouterProject[];
	/** Register a project directory (optional — daemon mode only). */
	addProject?: ((directory: string) => Promise<RouterProject>) | undefined;
	/** Remove a project by slug (optional — daemon mode only). */
	removeProject?: (slug: string) => Promise<void>;
	codeReview?: (slug: string) => Promise<object>;
	createWorktree?: (slug: string) => Promise<object>;
	configDir?: string;
	isSessionReadOnly?: (slug: string, sessionId: string) => boolean;
	port: number;
	isTls: boolean;
	pushManager?: PushNotificationManager;
	/** Paths exempt from the auth gate (e.g. daemon uses ["/setup", "/health", "/api/status"]) */
	authExemptPaths?: string[];
	/** Custom health response for /health */
	getHealthResponse?: () => object;
	/** Custom status response for /api/status (falls back to getHealthResponse) */
	getStatusResponse?: () => object;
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
	/** Explicitly trust loopback X-Forwarded-* headers (overrides CONDUIT_TRUST_PROXY). */
	trustProxy?: boolean;
	/** Additional allowed Host / X-Forwarded-Host hostnames (extends CONDUIT_ALLOWED_HOSTS). */
	allowedHosts?: string[];
}

function sendForbidden(res: ServerResponse, message: string): void {
	res.writeHead(403, { "Content-Type": "application/json" });
	res.end(
		JSON.stringify({
			error: {
				code: "FORBIDDEN",
				message,
			},
		} satisfies ApiError),
	);
}

export class RequestRouter {
	private readonly chat: ChatService | undefined;
	private mullvadSearch: MullvadSearchService | undefined;
	private mullvadControl: MullvadControlAdapter | undefined;
	private readonly auth: AuthManager;
	private readonly sessionCookieName = getSessionCookieName();
	private readonly staticDir: string;
	private readonly getProjects: () => RouterProject[];
	private readonly addProject?: (directory: string) => Promise<RouterProject>;
	private readonly removeProject?: (slug: string) => Promise<void>;
	private readonly codeReview: RequestRouterDeps["codeReview"];
	private readonly createWorktree: RequestRouterDeps["createWorktree"];
	private readonly configDir?: string;
	private readonly isSessionReadOnly?: RequestRouterDeps["isSessionReadOnly"];
	private readonly port: number;
	private readonly isTls: boolean;
	private readonly pushManager?: PushNotificationManager;
	private readonly authExemptPaths: string[];
	private readonly getHealthResponse?: () => object;
	private readonly getStatusResponse?: () => object;
	private readonly onProjectApiRequest?: RequestRouterDeps["onProjectApiRequest"];
	private readonly caRootPath?: string;
	private readonly caCertDer?: Buffer;
	private readonly originOptions: OriginTrustOptions;

	constructor(deps: RequestRouterDeps) {
		this.chat = deps.chat;
		this.mullvadSearch = deps.mullvadSearch;
		this.mullvadControl = deps.mullvadControl;
		this.auth = deps.auth;
		this.staticDir = deps.staticDir;
		this.getProjects = deps.getProjects;
		if (deps.addProject) this.addProject = deps.addProject;
		if (deps.removeProject) this.removeProject = deps.removeProject;
		this.codeReview = deps.codeReview;
		this.createWorktree = deps.createWorktree;
		if (deps.configDir !== undefined) this.configDir = deps.configDir;
		if (deps.isSessionReadOnly !== undefined)
			this.isSessionReadOnly = deps.isSessionReadOnly;
		this.port = deps.port;
		this.isTls = deps.isTls;
		if (deps.pushManager != null) this.pushManager = deps.pushManager;
		this.authExemptPaths = deps.authExemptPaths ?? [];
		if (deps.getHealthResponse != null)
			this.getHealthResponse = deps.getHealthResponse;
		if (deps.getStatusResponse != null)
			this.getStatusResponse = deps.getStatusResponse;
		this.onProjectApiRequest = deps.onProjectApiRequest;
		if (deps.caRootPath != null) this.caRootPath = deps.caRootPath;
		if (deps.caCertDer != null) this.caCertDer = deps.caCertDer;
		this.originOptions = {
			...(deps.trustProxy !== undefined && { trustProxy: deps.trustProxy }),
			...(deps.allowedHosts !== undefined && {
				allowedHosts: deps.allowedHosts,
			}),
		};
	}

	/** Attach or replace the shared daemon-owned MullvadSearchService. */
	setMullvadSearch(service: MullvadSearchService | undefined): void {
		this.mullvadSearch = service;
	}

	/** Attach or replace the Mullvad runtime control & session-domain adapter. */
	setMullvadControl(control: MullvadControlAdapter | undefined): void {
		this.mullvadControl = control;
	}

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
					!isSameOriginHeader(req, this.isTls, this.originOptions)
				) {
					sendForbidden(res, "Cross-origin request rejected");
					return;
				}
				res.writeHead(204);
				res.end();
				return;
			}

			// ─── Cross-origin / DNS-rebinding / Fetch-Metadata / CSRF boundary ─
			if (
				req.headers.host !== undefined &&
				expectedRequestOrigin(req, this.isTls, this.originOptions) === null
			) {
				sendForbidden(res, "Host header not allowed");
				return;
			}

			const hasOrigin = req.headers.origin !== undefined;
			const secFetchSite = firstHeaderValue(
				req.headers["sec-fetch-site"],
			)?.toLowerCase();
			const secFetchMode = firstHeaderValue(
				req.headers["sec-fetch-mode"],
			)?.toLowerCase();
			const isSafeMethod = req.method === "GET" || req.method === "HEAD";

			// Rule A: Reject any request carrying a non-same-origin Origin header
			// (also rejects non-allowlisted Host headers to block DNS rebinding).
			if (
				hasOrigin &&
				!isSameOriginHeader(req, this.isTls, this.originOptions)
			) {
				sendForbidden(res, "Cross-origin request rejected");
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
					sendForbidden(res, "Cross-origin request rejected");
					return;
				}
			}

			// Rule C (CSRF custom-header policy):
			// - Browser requests (carrying `Origin` or `Sec-Fetch-Site`) MUST include
			//   the surface-specific custom header on every state-changing method:
			//     * `/api/chat*`                      -> `x-conduit-chat: 1`
			//     * `/api/code/:slug/worktree`        -> `x-conduit-workstation: 1`
			//     * `/api/code/:slug/research/{search,read}` -> `x-conduit-request: 1`
			//     * `/api/stt`                        -> `x-conduit-local-dictation: 1` or `x-conduit-request: 1`
			//     * `/api/auth/logout`                -> `x-conduit-request: 1` or `x-conduit-chat: 1`
			//     * all other mutating routes         -> `x-conduit-request: 1`
			// - Non-browser CLI / smoke-check callers (sending neither `Origin` nor
			//   `Sec-Fetch-Site`) bypass Rule C at the router layer so direct curl/CLI
			//   automation continues to work; individual high-risk handlers
			//   (`POST /api/code/:slug/worktree`, `POST /api/code/:slug/research/*`,
			//   `POST /api/chat/:id/files`) still require their surface header unconditionally.
			if (!isSafeMethod && (hasOrigin || secFetchSite !== undefined)) {
				const hasRequiredHeader = isChatApi
					? req.headers["x-conduit-chat"] === "1"
					: /^\/api\/code\/[^/]+\/worktree$/.test(pathname)
						? req.headers["x-conduit-workstation"] === "1"
						: /^\/api\/code\/[^/]+\/research\/(search|read)$/.test(pathname)
							? req.headers["x-conduit-request"] === "1"
							: pathname === "/api/stt"
								? req.headers["x-conduit-local-dictation"] === "1" ||
									req.headers["x-conduit-request"] === "1"
								: pathname === "/api/auth/logout"
									? req.headers["x-conduit-request"] === "1" ||
										req.headers["x-conduit-chat"] === "1"
									: req.headers["x-conduit-request"] === "1";
				if (!hasRequiredHeader) {
					sendForbidden(res, "Same-origin request header required");
					return;
				}
			}

			// ─── Pre-auth endpoints ─────────────────────────────────────
			if (pathname === "/auth" && req.method === "POST") {
				await handleAuthLogin(
					req,
					res,
					this.auth,
					this.sessionCookieName,
					this.isTls,
					this.originOptions,
				);
				return;
			}

			if (pathname === "/api/auth/status" && req.method === "GET") {
				handleAuthStatus(
					req,
					res,
					this.auth,
					this.sessionCookieName,
					this.originOptions,
				);
				return;
			}

			// ─── Auth gate (if PIN is set) ──────────────────────────────
			if (this.auth.hasPin()) {
				const authed = this.checkAuth(req);
				if (!authed && !this.authExemptPaths.includes(pathname)) {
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
						await serveStaticFile(this.staticDir, res, "index.html");
						return;
					}
					// Static files fall through so the login page can load assets
				}
			}

			// ─── Authenticated auth endpoints ───────────────────────────
			if (pathname === "/api/auth/logout" && req.method === "POST") {
				handleAuthLogout(
					req,
					res,
					this.auth,
					this.sessionCookieName,
					this.isTls,
					this.originOptions,
				);
				return;
			}

			// ─── Route group dispatch ───────────────────────────────────
			if (
				await handleSystemRoutes(pathname, url, req, res, {
					staticDir: this.staticDir,
					port: this.port,
					isTls: this.isTls,
					projectCount: () => this.getProjects().length,
					getHealthResponse: this.getHealthResponse,
					getStatusResponse: this.getStatusResponse,
					mullvadSearch: this.mullvadSearch,
				})
			) {
				return;
			}

			if (
				await handleResearchRoutes(pathname, url, req, res, {
					mullvadSearch: this.mullvadSearch,
					mullvadControl: this.mullvadControl,
					getProjects: this.getProjects,
				})
			) {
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
				await serveStaticFile(this.staticDir, res, "index.html");
				return;
			}

			const projectRouteDeps = {
				staticDir: this.staticDir,
				getProjects: this.getProjects,
				addProject: this.addProject,
				removeProject: this.removeProject,
				codeReview: this.codeReview,
				createWorktree: this.createWorktree,
				configDir: this.configDir,
				isSessionReadOnly: this.isSessionReadOnly,
				hasPin: () => this.auth.hasPin(),
				checkAuth: (r: IncomingMessage) => this.checkAuth(r),
				onProjectApiRequest: this.onProjectApiRequest,
			};

			if (await handleProjectApiRoutes(pathname, req, res, projectRouteDeps)) {
				return;
			}

			if (await handlePushRoutes(pathname, req, res, this.pushManager)) {
				return;
			}

			if (await handleSttRoute(pathname, req, res)) {
				return;
			}

			if (pathname === "/ca/download") {
				await handleCaDownload(res, this.caCertDer, this.caRootPath);
				return;
			}

			if (await handleProjectPageRoute(pathname, req, res, projectRouteDeps)) {
				return;
			}

			// ─── Static files ───────────────────────────────────────────
			if (pathname !== "/" && pathname !== "") {
				const served = await tryServeStatic(
					this.staticDir,
					res,
					pathname.slice(1),
				);
				if (served) return;
			}

			// ─── Root: single-project redirect or dashboard ─────────────
			const projects = this.getProjects();
			if (projects.length === 1) {
				const firstProject = projects[0];
				if (firstProject) {
					res.writeHead(302, { Location: `/p/${firstProject.slug}/` });
					res.end();
					return;
				}
			}

			await serveStaticFile(this.staticDir, res, "index.html");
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
		return checkRequestAuth(
			req,
			this.auth,
			this.sessionCookieName,
			this.originOptions,
		);
	}
}
