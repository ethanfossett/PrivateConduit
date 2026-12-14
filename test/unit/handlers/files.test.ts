import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	handleGetFileContent,
	handleGetFileList,
	handleGetFileTree,
	handleSaveFile,
} from "../../../src/lib/handlers/files.js";
import { createMockHandlerDeps } from "../../helpers/mock-factories.js";

describe("handlers/files", () => {
	let tempDir: string;
	const origAllowSensitive = process.env["CONDUIT_ALLOW_SENSITIVE_FILES"];

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "conduit-files-test-"));
		delete process.env["CONDUIT_ALLOW_SENSITIVE_FILES"];
	});

	afterEach(() => {
		if (origAllowSensitive === undefined) {
			delete process.env["CONDUIT_ALLOW_SENSITIVE_FILES"];
		} else {
			process.env["CONDUIT_ALLOW_SENSITIVE_FILES"] = origAllowSensitive;
		}
		rmSync(tempDir, { recursive: true, force: true });
	});

	function makeDeps() {
		const deps = createMockHandlerDeps();
		deps.config = { ...deps.config, projectDir: tempDir };
		return deps;
	}

	// ─── handleGetFileList ───────────────────────────────────────────────────

	describe("handleGetFileList", () => {
		it("lists root directory and filters VCS dirs and .gitignore matches", async () => {
			const deps = makeDeps();
			vi.mocked(deps.client.listDirectory).mockResolvedValue([
				{ name: ".git", type: "directory" },
				{ name: ".svn", type: "directory" },
				{ name: ".hg", type: "directory" },
				{ name: "node_modules", type: "directory" },
				{ name: "debug.log", type: "file" },
				{ name: "src", type: "directory" },
				{ name: "README.md", type: "file", size: 120 },
			] as never);
			vi.mocked(deps.client.getFileContent).mockResolvedValue({
				content: "node_modules\n*.log\n",
				binary: false,
			} as never);

			await handleGetFileList(deps, "c1", {});

			expect(deps.client.listDirectory).toHaveBeenCalledWith(".");
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith("c1", {
				type: "file_list",
				path: ".",
				entries: [
					{ name: "src", type: "directory" },
					{ name: "README.md", type: "file", size: 120 },
				],
			});
		});

		it("applies .gitignore rules relative to subdirectory paths", async () => {
			const deps = makeDeps();
			const subDir = join(tempDir, "src");
			writeFileSync(join(tempDir, ".gitignore"), "src/generated.ts\n");
			// Create subdirectory on disk so resolveContainedPath succeeds
			const { mkdirSync } = await import("node:fs");
			mkdirSync(subDir);

			vi.mocked(deps.client.listDirectory).mockResolvedValue([
				{ name: "generated.ts", type: "file" },
				{ name: "index.ts", type: "file" },
			] as never);
			vi.mocked(deps.client.getFileContent).mockResolvedValue({
				content: "src/generated.ts\n",
				binary: false,
			} as never);

			await handleGetFileList(deps, "c1", { path: "src" });

			expect(deps.client.listDirectory).toHaveBeenCalledWith("src");
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith("c1", {
				type: "file_list",
				path: "src",
				entries: [{ name: "index.ts", type: "file" }],
			});
		});

		it("succeeds with empty ignore rules when .gitignore cannot be fetched", async () => {
			const deps = makeDeps();
			vi.mocked(deps.client.listDirectory).mockResolvedValue([
				{ name: ".git", type: "directory" },
				{ name: "app.ts", type: "file" },
			] as never);
			vi.mocked(deps.client.getFileContent).mockRejectedValue(
				new Error("ENOENT"),
			);

			await handleGetFileList(deps, "c1", { path: "." });

			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith("c1", {
				type: "file_list",
				path: ".",
				entries: [{ name: "app.ts", type: "file" }],
			});
		});

		it("rejects path traversal with FORBIDDEN_PATH (403)", async () => {
			const deps = makeDeps();

			await handleGetFileList(deps, "c1", { path: "../../etc" });

			expect(deps.client.listDirectory).not.toHaveBeenCalled();
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
				"c1",
				expect.objectContaining({
					type: "error",
					code: "FORBIDDEN_PATH",
					statusCode: 403,
				}),
			);
		});

		it("returns FILE_NOT_FOUND (404) for a missing subdirectory", async () => {
			const deps = makeDeps();

			await handleGetFileList(deps, "c1", { path: "does-not-exist" });

			expect(deps.client.listDirectory).not.toHaveBeenCalled();
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
				"c1",
				expect.objectContaining({
					type: "error",
					code: "FILE_NOT_FOUND",
					statusCode: 404,
				}),
			);
		});
	});

	// ─── handleGetFileContent ────────────────────────────────────────────────

	describe("handleGetFileContent", () => {
		it("returns immediately when path is empty", async () => {
			const deps = makeDeps();

			await handleGetFileContent(deps, "c1", { path: "" });

			expect(deps.client.getFileContent).not.toHaveBeenCalled();
			expect(deps.wsHandler.sendTo).not.toHaveBeenCalled();
		});

		it("returns normal text file content", async () => {
			const deps = makeDeps();
			writeFileSync(join(tempDir, "hello.ts"), "export const x = 1;\n");
			vi.mocked(deps.client.getFileContent).mockResolvedValue({
				content: "export const x = 1;\n",
				binary: false,
			} as never);

			await handleGetFileContent(deps, "c1", { path: "hello.ts" });

			expect(deps.client.getFileContent).toHaveBeenCalledWith("hello.ts");
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith("c1", {
				type: "file_content",
				path: "hello.ts",
				content: "export const x = 1;\n",
				binary: false,
			});
		});

		it("returns empty content string when upstream marks file as binary", async () => {
			const deps = makeDeps();
			writeFileSync(join(tempDir, "image.png"), Buffer.from([0x89, 0x50]));
			vi.mocked(deps.client.getFileContent).mockResolvedValue({
				content: "should-be-stripped",
				binary: true,
			} as never);

			await handleGetFileContent(deps, "c1", { path: "image.png" });

			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith("c1", {
				type: "file_content",
				path: "image.png",
				content: "",
				binary: true,
			});
		});

		it("blocks sensitive files with SENSITIVE_FILE_BLOCKED (403) by default", async () => {
			const deps = makeDeps();
			writeFileSync(join(tempDir, ".env"), "SECRET=abc\n");

			await handleGetFileContent(deps, "c1", { path: ".env" });

			expect(deps.client.getFileContent).not.toHaveBeenCalled();
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith("c1", {
				type: "error",
				code: "SENSITIVE_FILE_BLOCKED",
				message: "Access to sensitive file is blocked",
				statusCode: 403,
			});
		});

		it("allows sensitive files when CONDUIT_ALLOW_SENSITIVE_FILES=1", async () => {
			process.env["CONDUIT_ALLOW_SENSITIVE_FILES"] = "1";
			const deps = makeDeps();
			writeFileSync(join(tempDir, ".env"), "SECRET=abc\n");
			vi.mocked(deps.client.getFileContent).mockResolvedValue({
				content: "SECRET=abc\n",
				binary: false,
			} as never);

			await handleGetFileContent(deps, "c1", { path: ".env" });

			expect(deps.client.getFileContent).toHaveBeenCalledWith(".env");
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith("c1", {
				type: "file_content",
				path: ".env",
				content: "SECRET=abc\n",
				binary: false,
			});
		});

		it("allows safe .env.example template files", async () => {
			const deps = makeDeps();
			writeFileSync(join(tempDir, ".env.example"), "API_KEY=\n");
			vi.mocked(deps.client.getFileContent).mockResolvedValue({
				content: "API_KEY=\n",
			} as never);

			await handleGetFileContent(deps, "c1", { path: ".env.example" });

			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith("c1", {
				type: "file_content",
				path: ".env.example",
				content: "API_KEY=\n",
			});
		});

		it("rejects path traversal with FORBIDDEN_PATH (403)", async () => {
			const deps = makeDeps();

			await handleGetFileContent(deps, "c1", { path: "../../../etc/passwd" });

			expect(deps.client.getFileContent).not.toHaveBeenCalled();
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
				"c1",
				expect.objectContaining({
					type: "error",
					code: "FORBIDDEN_PATH",
					statusCode: 403,
				}),
			);
		});

		it("returns FILE_NOT_FOUND (404) when file does not exist", async () => {
			const deps = makeDeps();

			await handleGetFileContent(deps, "c1", { path: "missing.txt" });

			expect(deps.client.getFileContent).not.toHaveBeenCalled();
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
				"c1",
				expect.objectContaining({
					type: "error",
					code: "FILE_NOT_FOUND",
					statusCode: 404,
				}),
			);
		});
	});

	// ─── handleSaveFile ──────────────────────────────────────────────────────

	describe("handleSaveFile", () => {
		it("returns INVALID_REQUEST when path is missing", async () => {
			const deps = makeDeps();

			await handleSaveFile(deps, "c1", { path: "", content: "abc" });

			expect(deps.client.writeFile).not.toHaveBeenCalled();
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
				"c1",
				expect.objectContaining({
					type: "error",
					code: "INVALID_REQUEST",
				}),
			);
		});

		it("returns INVALID_REQUEST when content is not a string", async () => {
			const deps = makeDeps();

			await handleSaveFile(deps, "c1", {
				path: "file.txt",
				content: null as unknown as string,
			});

			expect(deps.client.writeFile).not.toHaveBeenCalled();
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
				"c1",
				expect.objectContaining({
					type: "error",
					code: "INVALID_REQUEST",
				}),
			);
		});

		it("rejects path traversal with FORBIDDEN_PATH (403)", async () => {
			const deps = makeDeps();

			await handleSaveFile(deps, "c1", {
				path: "../escape.txt",
				content: "pwn",
			});

			expect(deps.client.writeFile).not.toHaveBeenCalled();
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
				"c1",
				expect.objectContaining({
					type: "error",
					code: "FORBIDDEN_PATH",
					statusCode: 403,
				}),
			);
		});

		it("blocks saving sensitive files with SENSITIVE_FILE_BLOCKED (403)", async () => {
			const deps = makeDeps();

			await handleSaveFile(deps, "c1", {
				path: "secrets.json",
				content: '{"key":"val"}',
			});

			expect(deps.client.writeFile).not.toHaveBeenCalled();
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith("c1", {
				type: "error",
				code: "SENSITIVE_FILE_BLOCKED",
				message: "Access to sensitive file is blocked",
				statusCode: 403,
			});
		});

		it("writes new or existing contained file and broadcasts file_saved", async () => {
			const deps = makeDeps();
			vi.mocked(deps.client.writeFile).mockResolvedValue({
				path: "new-file.ts",
			} as never);

			await handleSaveFile(deps, "c1", {
				path: "new-file.ts",
				content: "export const ok = true;\n",
			});

			expect(deps.client.writeFile).toHaveBeenCalledWith(
				"new-file.ts",
				"export const ok = true;\n",
			);
			expect(deps.wsHandler.broadcast).toHaveBeenCalledWith({
				type: "file_saved",
				path: "new-file.ts",
			});
		});

		it("sends FILE_WRITE_FAILED when upstream writeFile throws", async () => {
			const deps = makeDeps();
			vi.mocked(deps.client.writeFile).mockRejectedValue(
				new Error("Disk full"),
			);

			await handleSaveFile(deps, "c1", {
				path: "notes.md",
				content: "hello",
			});

			expect(deps.wsHandler.broadcast).not.toHaveBeenCalled();
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
				"c1",
				expect.objectContaining({
					type: "error",
					code: "FILE_WRITE_FAILED",
					message: expect.stringContaining("Disk full"),
				}),
			);
		});
	});

	// ─── handleGetFileTree ───────────────────────────────────────────────────

	describe("handleGetFileTree", () => {
		it("walks directories BFS, filters VCS and gitignore entries, and marks dirs with /", async () => {
			const deps = makeDeps();
			vi.mocked(deps.client.getFileContent).mockResolvedValue({
				content: "dist\n*.tmp\n",
			} as never);
			vi.mocked(deps.client.listDirectory).mockImplementation(async (dir) => {
				if (dir === ".") {
					return [
						{ name: ".git", type: "directory" },
						{ name: "dist", type: "directory" },
						{ name: "src", type: "directory" },
						{ name: "package.json", type: "file" },
					] as never;
				}
				if (dir === "src") {
					return [
						{ name: "index.ts", type: "file" },
						{ name: "cache.tmp", type: "file" },
					] as never;
				}
				return [] as never;
			});

			await handleGetFileTree(deps, "c1", {});

			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith("c1", {
				type: "file_tree",
				entries: ["src/", "package.json", "src/index.ts"],
			});
		});

		it("returns partial entries without throwing when listDirectory fails mid-walk", async () => {
			const deps = makeDeps();
			vi.mocked(deps.client.getFileContent).mockRejectedValue(
				new Error("no gitignore"),
			);
			vi.mocked(deps.client.listDirectory)
				.mockResolvedValueOnce([
					{ name: "src", type: "directory" },
					{ name: "README.md", type: "file" },
				] as never)
				.mockRejectedValueOnce(new Error("EACCES"));

			await handleGetFileTree(deps, "c1", {});

			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith("c1", {
				type: "file_tree",
				entries: ["src/", "README.md"],
			});
		});
	});
});
