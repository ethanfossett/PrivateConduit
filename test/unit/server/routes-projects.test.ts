import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import {
	handleProjectApiRoutes,
	handleProjectPageRoute,
	type ProjectRouteDeps,
	type RouterProject,
} from "../../../src/lib/server/routes/projects.js";

function makeReq(
	method: string,
	options?: {
		headers?: Record<string, string>;
		body?: string | Buffer;
	},
): IncomingMessage {
	const emitter = new EventEmitter() as IncomingMessage;
	emitter.method = method;
	emitter.headers = options?.headers ?? {};
	emitter.pause = vi.fn().mockReturnValue(emitter);
	emitter.destroy = vi.fn().mockReturnValue(emitter);

	if (options?.body !== undefined) {
		const buf = Buffer.isBuffer(options.body)
			? options.body
			: Buffer.from(options.body, "utf-8");
		queueMicrotask(() => {
			if (buf.length > 0) emitter.emit("data", buf);
			emitter.emit("end");
		});
	}
	return emitter;
}

interface CapturedRes {
	res: ServerResponse;
	status: number;
	headers: Record<string, string | number | string[]>;
	body: string;
	json: () => Record<string, unknown>;
}

function makeRes(): CapturedRes {
	const state: CapturedRes = {
		res: null as unknown as ServerResponse,
		status: 0,
		headers: {},
		body: "",
		json: () => JSON.parse(state.body) as Record<string, unknown>,
	};
	const res = {
		writeHead: vi.fn(
			(code: number, hdrs?: Record<string, string | number | string[]>) => {
				state.status = code;
				if (hdrs) Object.assign(state.headers, hdrs);
				return res;
			},
		),
		setHeader: vi.fn((name: string, val: string) => {
			state.headers[name] = val;
			return res;
		}),
		end: vi.fn((chunk?: string | Buffer) => {
			if (chunk !== undefined) {
				state.body += Buffer.isBuffer(chunk) ? chunk.toString("utf-8") : chunk;
			}
			return res;
		}),
	} as unknown as ServerResponse;
	state.res = res;
	return state;
}

function makeDeps(overrides: Partial<ProjectRouteDeps> = {}): ProjectRouteDeps {
	const defaultProjects: RouterProject[] = [
		{
			slug: "demo",
			directory: "/work/demo",
			title: "Demo App",
			status: "ready",
			sessions: 3,
			clients: 1,
			isProcessing: true,
		},
	];
	return {
		staticDir: "/tmp/static",
		getProjects: vi.fn().mockReturnValue(defaultProjects),
		addProject: vi.fn(),
		removeProject: vi.fn(),
		codeReview: vi.fn(),
		createWorktree: vi.fn(),
		hasPin: vi.fn().mockReturnValue(false),
		checkAuth: vi.fn().mockReturnValue(true),
		...overrides,
	};
}

describe("server/routes/projects", () => {
	// ─── GET /api/projects ───────────────────────────────────────────────────

	it("GET /api/projects returns serialized projects and version", async () => {
		const deps = makeDeps();
		const req = makeReq("GET");
		const cap = makeRes();

		const handled = await handleProjectApiRoutes(
			"/api/projects",
			req,
			cap.res,
			deps,
		);

		expect(handled).toBe(true);
		expect(cap.status).toBe(200);
		const body = cap.json();
		expect(body["version"]).toEqual(expect.any(String));
		expect(body["projects"]).toEqual([
			{
				slug: "demo",
				path: "/work/demo",
				title: "Demo App",
				status: "ready",
				sessions: 3,
				clients: 1,
				isProcessing: true,
			},
		]);
	});

	// ─── POST /api/projects ──────────────────────────────────────────────────

	describe("POST /api/projects", () => {
		it("returns 201 with serialized project on valid directory", async () => {
			const deps = makeDeps({
				addProject: vi.fn().mockResolvedValue({
					slug: "new-proj",
					directory: "/work/new-proj",
					title: "New Proj",
					status: "registering",
				}),
			});
			const req = makeReq("POST", {
				body: JSON.stringify({ directory: "  /work/new-proj  " }),
			});
			const cap = makeRes();

			await handleProjectApiRoutes("/api/projects", req, cap.res, deps);

			expect(deps.addProject).toHaveBeenCalledWith("/work/new-proj");
			expect(cap.status).toBe(201);
			expect(cap.json()).toEqual({
				project: {
					slug: "new-proj",
					path: "/work/new-proj",
					title: "New Proj",
					status: "registering",
					sessions: 0,
					clients: 0,
					isProcessing: false,
				},
			});
		});

		it("returns 400 on invalid JSON body", async () => {
			const deps = makeDeps();
			const req = makeReq("POST", { body: "{not-json" });
			const cap = makeRes();

			await handleProjectApiRoutes("/api/projects", req, cap.res, deps);

			expect(cap.status).toBe(400);
			expect(cap.json()).toEqual({
				error: {
					code: "INVALID_PROJECT",
					message: "Request body must be valid JSON",
				},
			});
		});

		it("returns 400 when directory is missing or blank", async () => {
			const deps = makeDeps();
			const req = makeReq("POST", {
				body: JSON.stringify({ directory: "   " }),
			});
			const cap = makeRes();

			await handleProjectApiRoutes("/api/projects", req, cap.res, deps);

			expect(cap.status).toBe(400);
			expect(cap.json()).toEqual({
				error: {
					code: "INVALID_PROJECT",
					message: "Project directory path is required",
				},
			});
		});

		it("returns 413 BODY_TOO_LARGE when payload exceeds 16 KiB", async () => {
			const deps = makeDeps();
			const oversized = JSON.stringify({ directory: "a".repeat(20_000) });
			const req = makeReq("POST", { body: oversized });
			const cap = makeRes();

			await handleProjectApiRoutes("/api/projects", req, cap.res, deps);

			expect(cap.status).toBe(413);
			expect(cap.json()).toEqual({
				error: expect.objectContaining({ code: "BODY_TOO_LARGE" }),
			});
		});

		it("returns 501 NOT_SUPPORTED when addProject is not configured", async () => {
			const deps = makeDeps({ addProject: undefined });
			const req = makeReq("POST", {
				body: JSON.stringify({ directory: "/work/a" }),
			});
			const cap = makeRes();

			await handleProjectApiRoutes("/api/projects", req, cap.res, deps);

			expect(cap.status).toBe(501);
			expect(cap.json()).toEqual({
				error: expect.objectContaining({ code: "NOT_SUPPORTED" }),
			});
		});

		it("returns 400 when addProject rejects", async () => {
			const deps = makeDeps({
				addProject: vi
					.fn()
					.mockRejectedValue(new Error("Directory outside allowed roots")),
			});
			const req = makeReq("POST", {
				body: JSON.stringify({ directory: "/etc" }),
			});
			const cap = makeRes();

			await handleProjectApiRoutes("/api/projects", req, cap.res, deps);

			expect(cap.status).toBe(400);
			expect(cap.json()).toEqual({
				error: {
					code: "INVALID_PROJECT",
					message: "Directory outside allowed roots",
				},
			});
		});
	});

	// ─── DELETE /api/projects/:slug ──────────────────────────────────────────

	describe("DELETE /api/projects/:slug", () => {
		it("returns 200 ok:true on successful removal", async () => {
			const deps = makeDeps({
				removeProject: vi.fn().mockResolvedValue(undefined),
			});
			const cap = makeRes();

			await handleProjectApiRoutes(
				"/api/projects/demo",
				makeReq("DELETE"),
				cap.res,
				deps,
			);

			expect(deps.removeProject).toHaveBeenCalledWith("demo");
			expect(cap.status).toBe(200);
			expect(cap.json()).toEqual({ ok: true });
		});

		it("returns 404 when removeProject throws", async () => {
			const deps = makeDeps({
				removeProject: vi
					.fn()
					.mockRejectedValue(new Error("Project not found")),
			});
			const cap = makeRes();

			await handleProjectApiRoutes(
				"/api/projects/missing",
				makeReq("DELETE"),
				cap.res,
				deps,
			);

			expect(cap.status).toBe(404);
			expect(cap.json()).toEqual({
				error: { code: "NOT_FOUND", message: "Project not found" },
			});
		});

		it("returns 501 when removeProject is not configured", async () => {
			const deps = makeDeps({ removeProject: undefined });
			const cap = makeRes();

			await handleProjectApiRoutes(
				"/api/projects/demo",
				makeReq("DELETE"),
				cap.res,
				deps,
			);

			expect(cap.status).toBe(501);
			expect(cap.json()).toEqual({
				error: expect.objectContaining({ code: "NOT_SUPPORTED" }),
			});
		});
	});

	// ─── Workstation Git Endpoints ───────────────────────────────────────────

	describe("workstation git endpoints", () => {
		it("GET /api/code/:slug/review returns 200 with review payload", async () => {
			const deps = makeDeps({
				codeReview: vi.fn().mockResolvedValue({ branch: "main", dirty: false }),
			});
			const cap = makeRes();

			await handleProjectApiRoutes(
				"/api/code/demo/review",
				makeReq("GET"),
				cap.res,
				deps,
			);

			expect(cap.status).toBe(200);
			expect(cap.headers["Cache-Control"]).toBe("no-store");
			expect(cap.json()).toEqual({ branch: "main", dirty: false });
		});

		it("GET /api/code/:slug/review returns 404 for unknown slug and 409 on git failure", async () => {
			const deps = makeDeps({
				codeReview: vi.fn().mockRejectedValue(new Error("not a git repo")),
			});

			const cap404 = makeRes();
			await handleProjectApiRoutes(
				"/api/code/unknown/review",
				makeReq("GET"),
				cap404.res,
				deps,
			);
			expect(cap404.status).toBe(404);

			const cap409 = makeRes();
			await handleProjectApiRoutes(
				"/api/code/demo/review",
				makeReq("GET"),
				cap409.res,
				deps,
			);
			expect(cap409.status).toBe(409);
			expect(cap409.json()["message"]).toEqual(expect.any(String));
		});

		it("POST /api/code/:slug/worktree requires x-conduit-workstation: 1 header", async () => {
			const createWorktree = vi
				.fn()
				.mockResolvedValue({ slug: "demo-wt", path: "/work/demo-wt" });
			const deps = makeDeps({ createWorktree });

			// Missing header → 404
			const capNoHeader = makeRes();
			await handleProjectApiRoutes(
				"/api/code/demo/worktree",
				makeReq("POST"),
				capNoHeader.res,
				deps,
			);
			expect(capNoHeader.status).toBe(404);
			expect(createWorktree).not.toHaveBeenCalled();

			// Valid header → 200
			const capOk = makeRes();
			await handleProjectApiRoutes(
				"/api/code/demo/worktree",
				makeReq("POST", { headers: { "x-conduit-workstation": "1" } }),
				capOk.res,
				deps,
			);
			expect(capOk.status).toBe(200);
			expect(capOk.json()).toEqual({ slug: "demo-wt", path: "/work/demo-wt" });

			// Git failure → 409
			createWorktree.mockRejectedValueOnce(
				new Error("git worktree add failed"),
			);
			const cap409 = makeRes();
			await handleProjectApiRoutes(
				"/api/code/demo/worktree",
				makeReq("POST", { headers: { "x-conduit-workstation": "1" } }),
				cap409.res,
				deps,
			);
			expect(cap409.status).toBe(409);
		});
	});

	// ─── handleProjectPageRoute (/p/:slug/api/status) ────────────────────────

	describe("handleProjectPageRoute", () => {
		it("returns false for non-/p/ paths", async () => {
			const deps = makeDeps();
			const cap = makeRes();

			const handled = await handleProjectPageRoute(
				"/other",
				makeReq("GET"),
				cap.res,
				deps,
			);
			expect(handled).toBe(false);
		});

		it("returns 404 for unknown project slug", async () => {
			const deps = makeDeps();
			const cap = makeRes();

			await handleProjectPageRoute(
				"/p/ghost/api/status",
				makeReq("GET"),
				cap.res,
				deps,
			);

			expect(cap.status).toBe(404);
			expect(cap.json()).toEqual({
				error: { code: "NOT_FOUND", message: 'Project "ghost" not found' },
			});
		});

		it("returns 200 ready and error status for known projects", async () => {
			const deps = makeDeps({
				getProjects: vi.fn().mockReturnValue([
					{ slug: "ok-p", directory: "/a", title: "OK", status: "ready" },
					{
						slug: "err-p",
						directory: "/b",
						title: "Err",
						status: "error",
						error: "Instance exited",
					},
				]),
			});

			const capOk = makeRes();
			await handleProjectPageRoute(
				"/p/ok-p/api/status",
				makeReq("GET"),
				capOk.res,
				deps,
			);
			expect(capOk.status).toBe(200);
			expect(capOk.json()).toEqual({ status: "ready" });

			const capErr = makeRes();
			await handleProjectPageRoute(
				"/p/err-p/api/status",
				makeReq("GET"),
				capErr.res,
				deps,
			);
			expect(capErr.status).toBe(200);
			expect(capErr.json()).toEqual({
				status: "error",
				error: "Instance exited",
			});
		});

		it("returns 401 AUTH_REQUIRED when PIN is enabled and request is unauthenticated", async () => {
			const deps = makeDeps({
				hasPin: vi.fn().mockReturnValue(true),
				checkAuth: vi.fn().mockReturnValue(false),
			});
			const cap = makeRes();

			await handleProjectPageRoute(
				"/p/demo/api/status",
				makeReq("GET"),
				cap.res,
				deps,
			);

			expect(cap.status).toBe(401);
			expect(cap.json()).toEqual({
				error: { code: "AUTH_REQUIRED", message: "PIN required" },
			});
		});
	});
});
