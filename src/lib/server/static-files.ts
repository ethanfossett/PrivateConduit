// ─── Static File Serving ─────────────────────────────────────────────────────
// Extracted from http-router.ts — handles static asset serving with content-hash
// cache control, SPA fallback, and directory traversal prevention.

import { realpathSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";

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

// ─── Cache Control ──────────────────────────────────────────────────────────

/** Cache-control header value based on whether the file path contains a content hash. */
export function getCacheControl(filePath: string): string {
	return filePath.includes(".") && /\.[a-f0-9]{8,}\./.test(filePath)
		? "public, max-age=31536000, immutable"
		: "public, max-age=0, must-revalidate";
}

// ─── Containment Helpers ─────────────────────────────────────────────────────

function resolveStaticRoot(staticDir: string): string {
	try {
		return realpathSync(staticDir);
	} catch {
		return resolve(staticDir);
	}
}

function isWithinRoot(candidate: string, root: string): boolean {
	if (candidate === root) return true;
	const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
	return candidate.startsWith(prefix);
}

function isStrictlyInsideRoot(candidate: string, root: string): boolean {
	const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
	return candidate.startsWith(prefix);
}

// ─── File Serving ───────────────────────────────────────────────────────────

/** Serve a static file with SPA fallback. */
export async function serveStaticFile(
	staticDir: string,
	res: ServerResponse,
	filePath: string,
): Promise<void> {
	if (!filePath || filePath === "") filePath = "index.html";

	if (filePath.includes("\0")) {
		res.writeHead(403, { "Content-Type": "text/plain" });
		res.end("Forbidden");
		return;
	}

	// Prevent directory traversal (including sibling-prefix bypasses like /static-secret)
	const root = resolveStaticRoot(staticDir);
	const resolved = resolve(root, filePath);
	if (!isWithinRoot(resolved, root)) {
		res.writeHead(403, { "Content-Type": "text/plain" });
		res.end("Forbidden");
		return;
	}

	try {
		const fileStat = await stat(resolved);
		const realTarget = await realpath(resolved);
		if (!isWithinRoot(realTarget, root)) {
			res.writeHead(403, { "Content-Type": "text/plain" });
			res.end("Forbidden");
			return;
		}
		if (fileStat.isDirectory()) {
			return serveStaticFile(staticDir, res, join(filePath, "index.html"));
		}
		if (!isStrictlyInsideRoot(realTarget, root)) {
			res.writeHead(403, { "Content-Type": "text/plain" });
			res.end("Forbidden");
			return;
		}

		const content = await readFile(realTarget);
		const ext = extname(realTarget).toLowerCase();
		const contentType = MIME_TYPES[ext] ?? "application/octet-stream";

		res.writeHead(200, {
			"Content-Type": contentType,
			"Content-Length": content.length,
			"Cache-Control": getCacheControl(filePath),
		});
		res.end(content);
	} catch (err) {
		// SPA fallback: try index.html if original file not found
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			if (filePath !== "index.html") {
				try {
					const indexPath = resolve(root, "index.html");
					const realIndex = await realpath(indexPath);
					if (isStrictlyInsideRoot(realIndex, root)) {
						const content = await readFile(realIndex);
						res.writeHead(200, {
							"Content-Type": "text/html; charset=utf-8",
							"Cache-Control": "public, max-age=0, must-revalidate",
						});
						res.end(content);
						return;
					}
				} catch {
					// index.html also doesn't exist
				}
			}
			res.writeHead(404, { "Content-Type": "text/plain" });
			res.end("Not Found");
		} else {
			throw err;
		}
	}
}

/** Try to serve a static file. Returns true if served, false otherwise. */
export async function tryServeStatic(
	staticDir: string,
	res: ServerResponse,
	filePath: string,
): Promise<boolean> {
	if (!filePath || filePath.includes("\0")) return false;
	const root = resolveStaticRoot(staticDir);
	const resolved = resolve(root, filePath);
	if (!isWithinRoot(resolved, root)) return false;
	try {
		const s = await stat(resolved);
		if (!s.isFile()) return false;
		const realTarget = await realpath(resolved);
		if (!isStrictlyInsideRoot(realTarget, root)) return false;
		const content = await readFile(realTarget);
		const ext = extname(realTarget).toLowerCase();
		const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
		res.writeHead(200, {
			"Content-Type": contentType,
			"Content-Length": content.length,
			"Cache-Control": getCacheControl(filePath),
		});
		res.end(content);
		return true;
	} catch {
		return false;
	}
}
