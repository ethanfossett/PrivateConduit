// ─── File Browser Handlers ───────────────────────────────────────────────────

import ignore, { type Ignore } from "ignore";
import { RelayError } from "../errors.js";
import {
	isSensitiveFilePath,
	resolveContainedPath,
} from "../server/path-containment.js";
import type { PayloadMap } from "./payloads.js";
import type { HandlerDeps } from "./types.js";

// ─── Gitignore Helpers ──────────────────────────────────────────────────────

/** Directories we always skip (even if .gitignore is unavailable). */
const ALWAYS_SKIP = new Set([".git", ".svn", ".hg"]);

/**
 * Fetch and parse .gitignore from the project root.
 * Returns an `ignore` instance ready for path testing.
 * Silently returns an empty matcher if .gitignore doesn't exist.
 */
async function loadGitignore(deps: HandlerDeps): Promise<Ignore> {
	const ig = ignore();
	try {
		const res = await deps.client.getFileContent(".gitignore");
		if (res.content) ig.add(res.content);
	} catch {
		// No .gitignore or fetch failed — that's fine, use empty rules
	}
	return ig;
}

// ─── Handlers ───────────────────────────────────────────────────────────────

export async function handleGetFileList(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["get_file_list"],
): Promise<void> {
	const dirPath = payload.path ?? ".";
	const contained = resolveContainedPath(deps.config.projectDir, dirPath);
	if (!contained.ok) {
		const notFound = contained.reason === "Path does not exist";
		deps.wsHandler.sendTo(clientId, {
			type: "error",
			code: notFound ? "FILE_NOT_FOUND" : "FORBIDDEN_PATH",
			message: contained.reason,
			statusCode: notFound ? 404 : 403,
		});
		return;
	}

	const safePath = contained.relativePath;
	const [files, ig] = await Promise.all([
		deps.client.listDirectory(safePath),
		loadGitignore(deps),
	]);

	const filtered = files.filter((f) => {
		if (ALWAYS_SKIP.has(f.name)) return false;
		const rel = safePath === "." ? f.name : `${safePath}/${f.name}`;
		return !ig.ignores(rel);
	});

	deps.wsHandler.sendTo(clientId, {
		type: "file_list",
		path: safePath,
		entries: filtered as Array<{
			name: string;
			type: "file" | "directory";
			size?: number;
		}>,
	});
}

export async function handleGetFileContent(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["get_file_content"],
): Promise<void> {
	const { path: filePath } = payload;
	if (!filePath) return;

	const contained = resolveContainedPath(deps.config.projectDir, filePath);
	if (!contained.ok) {
		const notFound = contained.reason === "Path does not exist";
		deps.wsHandler.sendTo(clientId, {
			type: "error",
			code: notFound ? "FILE_NOT_FOUND" : "FORBIDDEN_PATH",
			message: contained.reason,
			statusCode: notFound ? 404 : 403,
		});
		return;
	}

	if (
		process.env["CONDUIT_ALLOW_SENSITIVE_FILES"] !== "1" &&
		isSensitiveFilePath(contained.relativePath)
	) {
		deps.wsHandler.sendTo(clientId, {
			type: "error",
			code: "SENSITIVE_FILE_BLOCKED",
			message: "Access to sensitive file is blocked",
			statusCode: 403,
		});
		return;
	}

	const result = await deps.client.getFileContent(contained.relativePath);
	const binary = (result as { binary?: boolean }).binary;
	deps.wsHandler.sendTo(clientId, {
		type: "file_content",
		path: contained.relativePath,
		content: binary ? "" : ((result as { content: string }).content ?? ""),
		...(binary != null && { binary }),
	});
}

export async function handleSaveFile(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["save_file"],
): Promise<void> {
	const { path: filePath, content } = payload;
	if (!filePath || typeof content !== "string") {
		deps.wsHandler.sendTo(
			clientId,
			new RelayError("save_file requires 'path' and string 'content'", {
				code: "INVALID_REQUEST",
			}).toMessage(),
		);
		return;
	}

	const contained = resolveContainedPath(deps.config.projectDir, filePath, {
		allowMissing: true,
	});
	if (!contained.ok) {
		deps.wsHandler.sendTo(clientId, {
			type: "error",
			code: "FORBIDDEN_PATH",
			message: contained.reason,
			statusCode: 403,
		});
		return;
	}

	if (
		process.env["CONDUIT_ALLOW_SENSITIVE_FILES"] !== "1" &&
		isSensitiveFilePath(contained.relativePath)
	) {
		deps.wsHandler.sendTo(clientId, {
			type: "error",
			code: "SENSITIVE_FILE_BLOCKED",
			message: "Access to sensitive file is blocked",
			statusCode: 403,
		});
		return;
	}

	const safePath = contained.relativePath;
	try {
		const result = await deps.client.writeFile(safePath, content);
		deps.wsHandler.broadcast({
			type: "file_saved",
			path: result.path || safePath,
		});
		deps.log.info(`client=${clientId} Saved file: ${safePath}`);
	} catch (err) {
		deps.log.warn(`Save failed for ${safePath}: ${err}`);
		deps.wsHandler.sendTo(
			clientId,
			RelayError.fromCaught(err, "FILE_WRITE_FAILED").toMessage(),
		);
	}
}

export async function handleGetVcs(
	deps: HandlerDeps,
	clientId: string,
	_payload: PayloadMap["get_vcs"],
): Promise<void> {
	try {
		const [info, files] = await Promise.all([
			deps.client.getVcs().catch(() => ({})),
			deps.client.getFileStatus().catch(() => []),
		]);
		deps.wsHandler.sendTo(clientId, {
			type: "vcs_info",
			...info,
			files,
		});
	} catch (err) {
		deps.log.warn(`VCS info failed: ${err}`);
		deps.wsHandler.sendTo(
			clientId,
			RelayError.fromCaught(err, "VCS_FAILED").toMessage(),
		);
	}
}

export async function handleGetVcsDiff(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["get_vcs_diff"],
): Promise<void> {
	try {
		const diffs = await deps.client.getVcsDiff({
			...(payload.mode !== undefined && { mode: payload.mode }),
			...(payload.base !== undefined && { base: payload.base }),
			...(payload.context !== undefined && { context: payload.context }),
		});
		deps.wsHandler.sendTo(clientId, { type: "vcs_diff", diffs });
	} catch (err) {
		deps.log.warn(`VCS diff failed: ${err}`);
		deps.wsHandler.sendTo(
			clientId,
			RelayError.fromCaught(err, "VCS_DIFF_FAILED").toMessage(),
		);
	}
}

export async function handleGetFileTree(
	deps: HandlerDeps,
	clientId: string,
	_payload: PayloadMap["get_file_tree"],
): Promise<void> {
	const entries: string[] = [];

	try {
		const ig = await loadGitignore(deps);
		const MAX_DEPTH = 10;
		const MAX_ENTRIES = 5_000;
		const queue: Array<{ dir: string; depth: number }> = [
			{ dir: ".", depth: 0 },
		];

		while (queue.length > 0 && entries.length < MAX_ENTRIES) {
			const next = queue.shift();
			if (next === undefined) break;
			const { dir, depth } = next;
			const items = await deps.client.listDirectory(dir);

			for (const item of items) {
				if (ALWAYS_SKIP.has(item.name)) continue;
				const path = dir === "." ? item.name : `${dir}/${item.name}`;
				if (ig.ignores(path)) continue;

				if (item.type === "directory") {
					entries.push(`${path}/`);
					if (depth < MAX_DEPTH) {
						queue.push({ dir: path, depth: depth + 1 });
					}
				} else {
					entries.push(path);
				}
			}
		}
	} catch (err) {
		deps.log.warn(`Error walking directory: ${err}`);
	}

	deps.wsHandler.sendTo(clientId, { type: "file_tree", entries });
}
