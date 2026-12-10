// ─── Track 1 Containment & Input Validation Security Tests ───────────────────

import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	handleGetFileContent,
	handleGetFileList,
	handleSaveFile,
} from "../../../src/lib/handlers/files.js";
import { handleAddProject } from "../../../src/lib/handlers/settings.js";
import { handleGetSkills } from "../../../src/lib/handlers/skill.js";
import type { HandlerDeps } from "../../../src/lib/handlers/types.js";
import { validatePayload } from "../../../src/lib/handlers/validation.js";
import { MessageCache } from "../../../src/lib/relay/message-cache.js";
import {
	PtyManager,
	type PtyUpstream,
} from "../../../src/lib/relay/pty-manager.js";
import {
	serveStaticFile,
	tryServeStatic,
} from "../../../src/lib/server/static-files.js";
import { createMockHandlerDeps } from "../../helpers/mock-factories.js";

// ─── Mock ServerResponse helper ──────────────────────────────────────────────

function createMockResponse() {
	let statusCode = 0;
	let headers: Record<string, string | number> = {};
	let body: Buffer | string = "";
	const res = {
		writeHead(code: number, hdrs?: Record<string, string | number>) {
			statusCode = code;
			if (hdrs) headers = hdrs;
			return res;
		},
		end(chunk?: Buffer | string) {
			if (chunk !== undefined) body = chunk;
			return res;
		},
	} as unknown as ServerResponse;
	return {
		res,
		getStatus: () => statusCode,
		getHeaders: () => headers,
		getBody: () => (Buffer.isBuffer(body) ? body.toString("utf8") : body),
	};
}

let sandbox: string;
const origAllowSensitive = process.env["CONDUIT_ALLOW_SENSITIVE_FILES"];
const origAllowedRoots = process.env["CONDUIT_ALLOWED_ROOTS"];

beforeEach(() => {
	sandbox = realpathSync(mkdtempSync(join(tmpdir(), "conduit-sec-track1-")));
	delete process.env["CONDUIT_ALLOW_SENSITIVE_FILES"];
	delete process.env["CONDUIT_ALLOWED_ROOTS"];
});

afterEach(() => {
	rmSync(sandbox, { recursive: true, force: true });
	if (origAllowSensitive === undefined) {
		delete process.env["CONDUIT_ALLOW_SENSITIVE_FILES"];
	} else {
		process.env["CONDUIT_ALLOW_SENSITIVE_FILES"] = origAllowSensitive;
	}
	if (origAllowedRoots === undefined) {
		delete process.env["CONDUIT_ALLOWED_ROOTS"];
	} else {
		process.env["CONDUIT_ALLOWED_ROOTS"] = origAllowedRoots;
	}
});

// ─── Static Files Containment ────────────────────────────────────────────────

describe("static-files containment", () => {
	it("blocks sibling-prefix directory traversal in serveStaticFile and tryServeStatic", async () => {
		const staticDir = join(sandbox, "static");
		const siblingDir = join(sandbox, "static-secret");
		mkdirSync(staticDir, { recursive: true });
		mkdirSync(siblingDir, { recursive: true });
		writeFileSync(join(staticDir, "index.html"), "<html>ok</html>");
		writeFileSync(join(siblingDir, "secret.txt"), "TOP_SECRET");

		const r1 = createMockResponse();
		await serveStaticFile(staticDir, r1.res, "../static-secret/secret.txt");
		expect(r1.getStatus()).toBe(403);
		expect(r1.getBody()).not.toContain("TOP_SECRET");

		const r2 = createMockResponse();
		const served = await tryServeStatic(
			staticDir,
			r2.res,
			"../static-secret/secret.txt",
		);
		expect(served).toBe(false);
		expect(r2.getBody()).not.toContain("TOP_SECRET");
	});

	it("blocks NUL bytes and symlinks escaping staticDir", async () => {
		const staticDir = join(sandbox, "static");
		const outsideDir = join(sandbox, "outside");
		mkdirSync(staticDir, { recursive: true });
		mkdirSync(outsideDir, { recursive: true });
		const secretFile = join(outsideDir, "key.pem");
		writeFileSync(secretFile, "PRIVATE KEY");
		symlinkSync(secretFile, join(staticDir, "leak.txt"));

		// NUL byte
		const rNul = createMockResponse();
		await serveStaticFile(staticDir, rNul.res, "index.html\0.png");
		expect(rNul.getStatus()).toBe(403);
		expect(
			await tryServeStatic(staticDir, createMockResponse().res, "a\0b"),
		).toBe(false);

		// Symlink escape
		const rSym = createMockResponse();
		await serveStaticFile(staticDir, rSym.res, "leak.txt");
		expect(rSym.getStatus()).toBe(403);
		expect(rSym.getBody()).not.toContain("PRIVATE KEY");

		const rTrySym = createMockResponse();
		expect(await tryServeStatic(staticDir, rTrySym.res, "leak.txt")).toBe(
			false,
		);
	});

	it("serves legitimate files inside staticDir", async () => {
		const staticDir = join(sandbox, "static");
		mkdirSync(join(staticDir, "assets"), { recursive: true });
		writeFileSync(join(staticDir, "assets", "app.js"), "console.log(1);");

		const r1 = createMockResponse();
		expect(await tryServeStatic(staticDir, r1.res, "assets/app.js")).toBe(true);
		expect(r1.getStatus()).toBe(200);
		expect(r1.getBody()).toBe("console.log(1);");
	});
});

// ─── MessageCache Security ───────────────────────────────────────────────────

describe("MessageCache sessionId containment and permissions", () => {
	it("rejects traversal and invalid sessionIds across all methods", async () => {
		const cacheDir = join(sandbox, "cache");
		const cache = new MessageCache(cacheDir);

		for (const badId of ["../escape", "a/b", "a\\b", "a\0b", "..", ""]) {
			expect(() =>
				cache.recordEvent(badId, { type: "delta", text: "x" }),
			).toThrow(/Invalid session ID/);
			await expect(cache.getEvents(badId)).rejects.toThrow(
				/Invalid session ID/,
			);
			expect(() => cache.remove(badId)).toThrow(/Invalid session ID/);
			expect(() => cache.setOpenCodeUpdatedAt(badId, 123)).toThrow(
				/Invalid session ID/,
			);
		}
	});

	it("creates cacheDir with 0o700 and writes JSONL/meta files with 0o600", async () => {
		const cacheDir = join(sandbox, "priv-cache");
		const cache = new MessageCache(cacheDir);

		expect(statSync(cacheDir).mode & 0o777).toBe(0o700);

		cache.recordEvent("ses_secure1", { type: "delta", text: "hello" });
		cache.setOpenCodeUpdatedAt("ses_secure1", 1000);
		await cache.flush();

		const jsonlMode =
			statSync(join(cacheDir, "ses_secure1.jsonl")).mode & 0o777;
		const metaMode = statSync(join(cacheDir, "cache-meta.json")).mode & 0o777;
		expect(jsonlMode).toBe(0o600);
		expect(metaMode).toBe(0o600);
	});
});

// ─── File Handlers Containment & Sensitive File Guard ────────────────────────

describe("handlers/files containment", () => {
	function makeProjectDeps(projectDir: string): HandlerDeps {
		return createMockHandlerDeps({
			config: {
				httpServer: {} as unknown,
				opencodeUrl: "http://localhost:4096",
				projectDir,
				slug: "demo",
			} as unknown as HandlerDeps["config"],
		});
	}

	it("blocks traversal and symlink escapes in list, read, and save", async () => {
		const proj = join(sandbox, "proj");
		const outside = join(sandbox, "outside");
		mkdirSync(proj, { recursive: true });
		mkdirSync(outside, { recursive: true });
		writeFileSync(join(outside, "secret.txt"), "secret");
		symlinkSync(join(outside, "secret.txt"), join(proj, "escape.txt"));
		symlinkSync(outside, join(proj, "escape-dir"));

		const deps = makeProjectDeps(proj);

		await handleGetFileList(deps, "c1", { path: "../../etc" });
		expect(deps.client.listDirectory).not.toHaveBeenCalled();
		expect(deps.wsHandler.sendTo).toHaveBeenLastCalledWith(
			"c1",
			expect.objectContaining({ type: "error", code: "FORBIDDEN_PATH" }),
		);

		await handleGetFileContent(deps, "c1", { path: "escape.txt" });
		expect(deps.client.getFileContent).not.toHaveBeenCalled();
		expect(deps.wsHandler.sendTo).toHaveBeenLastCalledWith(
			"c1",
			expect.objectContaining({ type: "error", code: "FORBIDDEN_PATH" }),
		);

		await handleSaveFile(deps, "c1", {
			path: "escape-dir/pwn.txt",
			content: "bad",
		});
		expect(deps.client.writeFile).not.toHaveBeenCalled();
		expect(deps.wsHandler.sendTo).toHaveBeenLastCalledWith(
			"c1",
			expect.objectContaining({ type: "error", code: "FORBIDDEN_PATH" }),
		);
	});

	it("blocks sensitive files on read and write unless CONDUIT_ALLOW_SENSITIVE_FILES=1", async () => {
		const proj = join(sandbox, "proj-sens");
		mkdirSync(join(proj, ".git"), { recursive: true });
		writeFileSync(join(proj, ".env"), "KEY=secret");
		writeFileSync(join(proj, ".env.example"), "KEY=");
		writeFileSync(join(proj, ".git", "config"), "[core]");

		const deps = makeProjectDeps(proj);

		await handleGetFileContent(deps, "c1", { path: ".env" });
		expect(deps.client.getFileContent).not.toHaveBeenCalled();
		expect(deps.wsHandler.sendTo).toHaveBeenLastCalledWith(
			"c1",
			expect.objectContaining({
				type: "error",
				code: "SENSITIVE_FILE_BLOCKED",
			}),
		);

		await handleSaveFile(deps, "c1", { path: ".env", content: "X=1" });
		expect(deps.client.writeFile).not.toHaveBeenCalled();
		expect(deps.wsHandler.sendTo).toHaveBeenLastCalledWith(
			"c1",
			expect.objectContaining({
				type: "error",
				code: "SENSITIVE_FILE_BLOCKED",
			}),
		);

		// .env.example is allowed
		await handleGetFileContent(deps, "c1", { path: ".env.example" });
		expect(deps.client.getFileContent).toHaveBeenCalledWith(".env.example");

		// Explicit opt-in allows .env
		process.env["CONDUIT_ALLOW_SENSITIVE_FILES"] = "1";
		await handleGetFileContent(deps, "c1", { path: ".env" });
		expect(deps.client.getFileContent).toHaveBeenCalledWith(".env");
	});

	it("strips binary payload content to empty string when binary is true", async () => {
		const proj = join(sandbox, "proj-bin");
		mkdirSync(proj, { recursive: true });
		writeFileSync(join(proj, "img.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

		const deps = makeProjectDeps(proj);
		vi.mocked(deps.client.getFileContent).mockResolvedValue({
			content: "corrupt-binary-utf8",
			binary: true,
		});

		await handleGetFileContent(deps, "c1", { path: "img.png" });
		expect(deps.wsHandler.sendTo).toHaveBeenCalledWith("c1", {
			type: "file_content",
			path: "img.png",
			content: "",
			binary: true,
		});
	});
});

// ─── Settings & Skill Handlers Containment ───────────────────────────────────

describe("handleAddProject and handleGetSkills containment", () => {
	it("handleAddProject rejects hard-blocked and out-of-allowlist directories", async () => {
		const allowedRoot = join(sandbox, "allowed");
		mkdirSync(allowedRoot, { recursive: true });
		process.env["CONDUIT_ALLOWED_ROOTS"] = allowedRoot;

		const addProject = vi.fn();
		const deps = createMockHandlerDeps({
			config: {
				httpServer: {} as unknown,
				opencodeUrl: "http://localhost:4096",
				projectDir: allowedRoot,
				slug: "demo",
				addProject,
				getProjects: () => [],
			} as unknown as HandlerDeps["config"],
		});

		await handleAddProject(deps, "c1", { directory: "/etc" });
		expect(addProject).not.toHaveBeenCalled();
		expect(deps.wsHandler.sendTo).toHaveBeenLastCalledWith(
			"c1",
			expect.objectContaining({ type: "error", code: "FORBIDDEN_PATH" }),
		);

		await handleAddProject(deps, "c1", { directory: join(sandbox, "outside") });
		expect(addProject).not.toHaveBeenCalled();
	});

	it("handleGetSkills rejects traversal and out-of-workspace directories", async () => {
		const proj = join(sandbox, "workspace", "app");
		mkdirSync(join(proj, "packages"), { recursive: true });
		process.env["CONDUIT_ALLOWED_ROOTS"] = join(sandbox, "workspace");

		const deps = createMockHandlerDeps({
			config: {
				httpServer: {} as unknown,
				opencodeUrl: "http://localhost:4096",
				projectDir: proj,
				slug: "app",
			} as unknown as HandlerDeps["config"],
		});

		await handleGetSkills(deps, "c1", { directory: "../../etc" });
		expect(deps.client.listSkills).not.toHaveBeenCalled();
		expect(deps.wsHandler.sendTo).toHaveBeenLastCalledWith(
			"c1",
			expect.objectContaining({ type: "error", code: "FORBIDDEN_PATH" }),
		);

		await handleGetSkills(deps, "c1", { directory: "packages" });
		expect(deps.client.listSkills).toHaveBeenCalledWith(join(proj, "packages"));
	});
});

// ─── Validation & PTY Clamping ───────────────────────────────────────────────

describe("validation.ts security guards", () => {
	it("rejects invalid pty_resize bounds and non-integers", () => {
		expect(validatePayload("pty_resize", { ptyId: "p", cols: 0 })).toMatch(
			/cols/,
		);
		expect(validatePayload("pty_resize", { ptyId: "p", cols: -10 })).toMatch(
			/cols/,
		);
		expect(validatePayload("pty_resize", { ptyId: "p", cols: 501 })).toMatch(
			/cols/,
		);
		expect(validatePayload("pty_resize", { ptyId: "p", rows: 24.5 })).toMatch(
			/rows/,
		);
		expect(
			validatePayload("pty_resize", { ptyId: "p", cols: 500, rows: 1 }),
		).toBeNull();
	});

	it("rejects unsafe file attachment URIs", () => {
		expect(
			validatePayload("message", {
				text: "hi",
				files: [{ uri: "https://evil.com/x.png" }],
			}),
		).toMatch(/uri/);
		expect(
			validatePayload("message", {
				text: "hi",
				files: [{ uri: "javascript:alert(1)" }],
			}),
		).toMatch(/uri/);
		expect(
			validatePayload("message", {
				text: "hi",
				files: [{ uri: "file:///a/../../etc/passwd" }],
			}),
		).toMatch(/uri/);
		expect(
			validatePayload("message", {
				text: "hi",
				files: [{ uri: "file:///a/%2e%2e/etc/passwd" }],
			}),
		).toMatch(/uri/);
		expect(
			validatePayload("message", {
				text: "hi",
				files: [{ uri: "data:text/plain;base64,a\0b" }],
			}),
		).toMatch(/uri/);
	});

	it("validates sessionId on session handlers", () => {
		for (const handler of [
			"switch_session",
			"view_session",
			"delete_session",
			"summarize_session",
			"fork_session",
		]) {
			expect(
				validatePayload(handler, { sessionId: "../etc/passwd" }),
				handler,
			).toMatch(/sessionId/);
			expect(
				validatePayload(handler, { sessionId: "ses_valid-1" }),
				handler,
			).toBeNull();
		}
		expect(
			validatePayload("rename_session", {
				sessionId: "a/b",
				title: "x",
			}),
		).toMatch(/sessionId/);
		expect(
			validatePayload("move_session", {
				sessionId: "..",
				directory: "/tmp",
			}),
		).toMatch(/sessionId/);
	});

	it("validates get_file_list, get_vcs_diff, and set_log_level", () => {
		expect(validatePayload("get_file_list", {})).toBeNull();
		expect(validatePayload("get_file_list", { path: "src" })).toBeNull();
		expect(validatePayload("get_file_list", { path: "a\0b" })).toMatch(/path/);

		expect(validatePayload("get_vcs_diff", { mode: "working" })).toBeNull();
		expect(validatePayload("get_vcs_diff", { mode: "invalid" })).toMatch(
			/mode/,
		);
		expect(validatePayload("get_vcs_diff", { context: -1 })).toMatch(/context/);

		expect(validatePayload("set_log_level", { level: "debug" })).toBeNull();
		expect(validatePayload("set_log_level", { level: "trace" })).toMatch(
			/level/,
		);
	});
});

describe("PtyManager dimension clamping", () => {
	it("clamps out-of-range dimensions so writeUInt16BE never throws", () => {
		const mgr = new PtyManager({});
		const upstream: PtyUpstream = {
			readyState: 1,
			send: vi.fn(),
			close: vi.fn(),
			terminate: vi.fn(),
		};
		mgr.registerSession("pty-1", upstream);
		mgr.setAttachmentID("pty-1", "ctrl", 1);

		mgr.setDimensions("pty-1", 999999, -5);
		expect(() => mgr.sendInput("pty-1", "x")).not.toThrow();

		const buf = vi.mocked(upstream.send).mock.calls[0]?.[0] as Buffer;
		expect(buf.readUInt16BE(1)).toBe(500);
		expect(buf.readUInt16BE(3)).toBe(1);

		// Even if state is mutated directly to NaN/Infinity, sendInput still clamps safely
		const session = mgr.getSession("pty-1");
		if (session)
			session.size = { cols: Number.NaN, rows: Number.POSITIVE_INFINITY };
		expect(() => mgr.sendInput("pty-1", "y")).not.toThrow();
		const buf2 = vi.mocked(upstream.send).mock.calls[1]?.[0] as Buffer;
		expect(buf2.readUInt16BE(1)).toBe(80);
		expect(buf2.readUInt16BE(3)).toBe(24);
	});
});
