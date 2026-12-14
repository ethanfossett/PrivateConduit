import type { IncomingMessage, ServerResponse } from "node:http";
import { loadRelaySettings } from "../../relay/relay-settings.js";
import type {
	ApiError,
	DashboardProjectResponse,
	ProjectStatusResponse,
	ProjectsListResponse,
} from "../../shared-types.js";
import { getVersion } from "../../version.js";
import { BodyTooLargeError, readBody } from "../http-utils.js";
import { isValidSessionId } from "../path-containment.js";
import { matchRoute } from "../route-match.js";
import { serveStaticFile } from "../static-files.js";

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

export interface ProjectRouteDeps {
	staticDir: string;
	getProjects: () => RouterProject[];
	addProject?: ((directory: string) => Promise<RouterProject>) | undefined;
	removeProject?: ((slug: string) => Promise<void>) | undefined;
	codeReview?: ((slug: string) => Promise<object>) | undefined;
	createWorktree?: ((slug: string) => Promise<object>) | undefined;
	configDir?: string | undefined;
	isSessionReadOnly?:
		| ((slug: string, sessionId: string) => boolean)
		| undefined;
	hasPin: () => boolean;
	checkAuth: (req: IncomingMessage) => boolean;
	onProjectApiRequest?:
		| ((
				slug: string,
				req: IncomingMessage,
				res: ServerResponse,
				subPath: string,
		  ) => boolean)
		| undefined;
}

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

export async function handleProjectApiRoutes(
	pathname: string,
	req: IncomingMessage,
	res: ServerResponse,
	deps: ProjectRouteDeps,
): Promise<boolean> {
	// Workstation git endpoints: GET /api/code/:slug/review, POST /api/code/:slug/worktree
	const workstation = matchRoute(pathname, "/api/code/:slug/:op", {
		validators: { op: /^(review|worktree)$/ },
	});
	if (workstation) {
		const slug = workstation.slug;
		const project = deps.getProjects().find((entry) => entry.slug === slug);
		const operation =
			workstation.op === "review" && req.method === "GET"
				? deps.codeReview
				: workstation.op === "worktree" &&
						req.method === "POST" &&
						req.headers["x-conduit-workstation"] === "1"
					? deps.createWorktree
					: undefined;
		if (!project || !operation) {
			res.writeHead(404);
			res.end();
			return true;
		}
		if (workstation.op === "worktree") {
			const rawSessionHeader = req.headers["x-conduit-session-id"];
			const sessionId =
				typeof rawSessionHeader === "string" ? rawSessionHeader.trim() : "";
			if (sessionId && isValidSessionId(sessionId)) {
				const readOnly =
					deps.isSessionReadOnly?.(slug, sessionId) ??
					Boolean(
						loadRelaySettings(deps.configDir).sessionReadOnly?.[sessionId],
					);
				if (readOnly) {
					res.writeHead(403, {
						"Content-Type": "application/json",
						"Cache-Control": "no-store",
					});
					res.end(
						JSON.stringify({
							error: {
								code: "READ_ONLY_BLOCKED",
								message:
									"Read-Only mode is active for this session. Disable Read-Only mode to create a worktree.",
							},
						} satisfies ApiError),
					);
					return true;
				}
			}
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
		return true;
	}

	// Projects list API
	if (pathname === "/api/projects" && req.method === "GET") {
		const projects = deps.getProjects();
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				projects: projects.map(serializeProject),
				version: getVersion(),
			} satisfies ProjectsListResponse),
		);
		return true;
	}

	// Add project API
	if (pathname === "/api/projects" && req.method === "POST") {
		if (!deps.addProject) {
			res.writeHead(501, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: {
						code: "NOT_SUPPORTED",
						message: "Adding projects is not supported in this mode",
					},
				} satisfies ApiError),
			);
			return true;
		}
		let rawBody: string;
		try {
			rawBody = await readBody(req, 16_384);
		} catch (err) {
			const status = err instanceof BodyTooLargeError ? 413 : 400;
			res.writeHead(status, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: {
						code:
							err instanceof BodyTooLargeError
								? "BODY_TOO_LARGE"
								: "INVALID_PROJECT",
						message:
							err instanceof Error
								? err.message
								: "Could not read request body",
					},
				} satisfies ApiError),
			);
			return true;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(rawBody);
		} catch {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: {
						code: "INVALID_PROJECT",
						message: "Request body must be valid JSON",
					},
				} satisfies ApiError),
			);
			return true;
		}
		const directory =
			parsed &&
			typeof parsed === "object" &&
			!Array.isArray(parsed) &&
			typeof (parsed as { directory?: unknown }).directory === "string"
				? (parsed as { directory: string }).directory.trim()
				: "";
		if (!directory) {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: {
						code: "INVALID_PROJECT",
						message: "Project directory path is required",
					},
				} satisfies ApiError),
			);
			return true;
		}
		try {
			const created = await deps.addProject(directory);
			res.writeHead(201, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ project: serializeProject(created) }));
		} catch (err) {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: {
						code: "INVALID_PROJECT",
						message:
							err instanceof Error ? err.message : "Invalid project directory",
					},
				} satisfies ApiError),
			);
		}
		return true;
	}

	// Delete project API
	if (req.method === "DELETE") {
		const deleteParams = matchRoute(pathname, "/api/projects/:slug");
		if (deleteParams) {
			const slug = deleteParams.slug;
			if (!deps.removeProject) {
				res.writeHead(501, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						error: {
							code: "NOT_SUPPORTED",
							message: "Removing projects is not supported in this mode",
						},
					} satisfies ApiError),
				);
				return true;
			}
			try {
				await deps.removeProject(slug);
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
			return true;
		}
	}

	return false;
}

export async function handleProjectPageRoute(
	pathname: string,
	req: IncomingMessage,
	res: ServerResponse,
	deps: ProjectRouteDeps,
): Promise<boolean> {
	const projectMatch = pathname.match(/^\/p\/([^/]+)(\/.*)?$/);
	if (!projectMatch) return false;

	const slug = projectMatch[1];
	if (!slug) return false;
	const subPath = projectMatch[2] ?? "/";
	const project = deps.getProjects().find((p) => p.slug === slug);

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
		return true;
	}

	// Per-project status API
	if (subPath === "/api/status" && req.method === "GET") {
		if (deps.hasPin() && !deps.checkAuth(req)) {
			res.writeHead(401, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: {
						code: "AUTH_REQUIRED",
						message: "PIN required",
					},
				} satisfies ApiError),
			);
			return true;
		}
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				status: project.status ?? "ready",
				...(project.error != null && { error: project.error }),
			} satisfies ProjectStatusResponse),
		);
		return true;
	}

	// API sub-routes — delegate if handler provided
	if (subPath.startsWith("/api/") && deps.onProjectApiRequest) {
		const handled = deps.onProjectApiRequest(slug, req, res, subPath.slice(4));
		if (handled) return true;
	}

	// Serve index.html for SPA routes
	await serveStaticFile(deps.staticDir, res, "index.html");
	return true;
}
