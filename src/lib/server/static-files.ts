// ─── Static File Serving ─────────────────────────────────────────────────────
// Extracted from http-router.ts — handles static asset serving with content-hash
// cache control, ETag / 304, gzip/brotli compression, source-map blocking,
// SPA fallback, and directory traversal prevention.

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

// ─── Security Headers ────────────────────────────────────────────────────────

/** Strict CSP for HTML responses — zero external origins, zero inline scripts. */
export const HTML_CONTENT_SECURITY_POLICY =
	"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws: wss:; worker-src 'self'; manifest-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'";

export const HTML_SECURITY_HEADERS: Readonly<Record<string, string>> = {
	"Content-Security-Policy": HTML_CONTENT_SECURITY_POLICY,
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
	"X-Frame-Options": "DENY",
};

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

const COMPRESSIBLE_EXTENSIONS = new Set([
	".html",
	".css",
	".js",
	".mjs",
	".json",
	".svg",
	".webmanifest",
	".txt",
	".xml",
]);

/** Minimum file size (bytes) before applying HTTP compression. */
const MIN_COMPRESS_BYTES = 256;

/** Bounded in-memory cache of compressed buffers keyed by path+mtime+encoding. */
const MAX_COMPRESSED_CACHE_ENTRIES = 64;
const compressedCache = new Map<string, Buffer>();

function getOrCompress(
	cacheKey: string,
	raw: Buffer,
	encoding: "br" | "gzip",
): Buffer {
	const cached = compressedCache.get(cacheKey);
	if (cached) {
		// Refresh LRU position
		compressedCache.delete(cacheKey);
		compressedCache.set(cacheKey, cached);
		return cached;
	}
	const compressed =
		encoding === "br"
			? brotliCompressSync(raw, {
					params: {
						[constants.BROTLI_PARAM_QUALITY]: 4,
					},
				})
			: gzipSync(raw, { level: 6 });

	if (compressedCache.size >= MAX_COMPRESSED_CACHE_ENTRIES) {
		const oldestKey = compressedCache.keys().next().value;
		if (oldestKey !== undefined) compressedCache.delete(oldestKey);
	}
	compressedCache.set(cacheKey, compressed);
	return compressed;
}

// ─── Source Map Blocking ─────────────────────────────────────────────────────

/** Block `.map` files unless explicitly enabled via CONDUIT_SERVE_SOURCEMAPS. */
export function isSourceMapBlocked(filePath: string): boolean {
	if (extname(filePath).toLowerCase() !== ".map") return false;
	const flag = process.env["CONDUIT_SERVE_SOURCEMAPS"]?.trim().toLowerCase();
	return flag !== "1" && flag !== "true";
}

// ─── Cache Control & ETag ───────────────────────────────────────────────────

/** Vite outputs dash-delimited base64url hashes under assets/ (e.g. assets/index-BsDma8uL.js). */
const VITE_HASHED_ASSET_RE = /^assets\/.+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/i;
const DOT_HEX_HASH_RE = /\.[a-f0-9]{8,}\./;

/** Cache-control header value based on whether the file path contains a content hash. */
export function getCacheControl(filePath: string): string {
	const normalized = filePath.replace(/^\/+/, "");
	if (
		VITE_HASHED_ASSET_RE.test(normalized) ||
		(normalized.includes(".") && DOT_HEX_HASH_RE.test(normalized))
	) {
		return "public, max-age=31536000, immutable";
	}
	return "public, max-age=0, must-revalidate";
}

function computeEtag(content: Buffer): string {
	const hash = createHash("sha256")
		.update(content)
		.digest("base64url")
		.slice(0, 16);
	return `"${hash}"`;
}

function matchesIfNoneMatch(
	ifNoneMatch: string | string[] | undefined,
	etag: string,
): boolean {
	if (!ifNoneMatch) return false;
	const raw = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(",") : ifNoneMatch;
	if (raw.trim() === "*") return true;
	const clean = (tag: string) => tag.trim().replace(/^W\//, "");
	const target = clean(etag);
	return raw.split(",").some((part) => clean(part) === target);
}

function selectEncoding(
	acceptEncoding: string | string[] | undefined,
	ext: string,
	byteLength: number,
): "br" | "gzip" | null {
	if (byteLength < MIN_COMPRESS_BYTES || !COMPRESSIBLE_EXTENSIONS.has(ext)) {
		return null;
	}
	if (!acceptEncoding) return null;
	const header = (
		Array.isArray(acceptEncoding) ? acceptEncoding.join(",") : acceptEncoding
	).toLowerCase();
	if (/\bbr\b(?!\s*;\s*q\s*=\s*0(?:\.0+)?\b)/.test(header)) return "br";
	if (/\bgzip\b(?!\s*;\s*q\s*=\s*0(?:\.0+)?\b)/.test(header)) return "gzip";
	return null;
}

type RequestLike = Pick<IncomingMessage, "headers" | "method">;

function extractRequest(
	res: ServerResponse,
	req?: RequestLike,
): RequestLike | undefined {
	if (req) return req;
	const attached = (res as { req?: RequestLike }).req;
	return attached;
}

async function tryReadPrecompressed(
	realTarget: string,
	root: string,
	encoding: "br" | "gzip",
): Promise<Buffer | null> {
	const suffix = encoding === "br" ? ".br" : ".gz";
	const candidate = `${realTarget}${suffix}`;
	try {
		const realCompressed = await realpath(candidate);
		if (!isStrictlyInsideRoot(realCompressed, root)) return null;
		const s = await stat(realCompressed);
		if (!s.isFile()) return null;
		return await readFile(realCompressed);
	} catch {
		return null;
	}
}

async function writeStaticResponse(
	res: ServerResponse,
	realTarget: string,
	root: string,
	filePath: string,
	mtimeMs: number,
	req?: RequestLike,
): Promise<void> {
	const rawContent = await readFile(realTarget);
	const ext = extname(realTarget).toLowerCase();
	const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
	const cacheControl = getCacheControl(filePath);
	const etag = computeEtag(rawContent);
	const request = extractRequest(res, req);
	const headers: Record<string, string | number> = {
		"Content-Type": contentType,
		"Cache-Control": cacheControl,
		ETag: etag,
		"X-Content-Type-Options": "nosniff",
	};

	if (ext === ".html") {
		Object.assign(headers, HTML_SECURITY_HEADERS);
	}

	const compressible =
		rawContent.length >= MIN_COMPRESS_BYTES && COMPRESSIBLE_EXTENSIONS.has(ext);
	if (compressible) {
		headers["Vary"] = "Accept-Encoding";
	}

	if (matchesIfNoneMatch(request?.headers?.["if-none-match"], etag)) {
		res.writeHead(304, headers);
		res.end();
		return;
	}

	const encoding = selectEncoding(
		request?.headers?.["accept-encoding"],
		ext,
		rawContent.length,
	);

	let body: Buffer = rawContent;
	if (encoding) {
		const precompressed = await tryReadPrecompressed(
			realTarget,
			root,
			encoding,
		);
		const compressed =
			precompressed ??
			getOrCompress(
				`${realTarget}:${mtimeMs}:${encoding}`,
				rawContent,
				encoding,
			);
		if (compressed.length < rawContent.length) {
			body = compressed;
			headers["Content-Encoding"] = encoding;
		}
	}

	headers["Content-Length"] = body.length;
	res.writeHead(200, headers);
	if (request?.method === "HEAD") {
		res.end();
	} else {
		res.end(body);
	}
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
	req?: RequestLike,
): Promise<void> {
	if (!filePath || filePath === "") filePath = "index.html";

	if (filePath.includes("\0")) {
		res.writeHead(403, { "Content-Type": "text/plain" });
		res.end("Forbidden");
		return;
	}

	if (isSourceMapBlocked(filePath)) {
		res.writeHead(404, { "Content-Type": "text/plain" });
		res.end("Not Found");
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
			return serveStaticFile(staticDir, res, join(filePath, "index.html"), req);
		}
		if (!isStrictlyInsideRoot(realTarget, root)) {
			res.writeHead(403, { "Content-Type": "text/plain" });
			res.end("Forbidden");
			return;
		}
		if (isSourceMapBlocked(realTarget)) {
			res.writeHead(404, { "Content-Type": "text/plain" });
			res.end("Not Found");
			return;
		}

		await writeStaticResponse(
			res,
			realTarget,
			root,
			filePath,
			fileStat.mtimeMs,
			req,
		);
	} catch (err) {
		// SPA fallback: try index.html if original file not found
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			if (filePath !== "index.html") {
				try {
					const indexPath = resolve(root, "index.html");
					const indexStat = await stat(indexPath);
					const realIndex = await realpath(indexPath);
					if (isStrictlyInsideRoot(realIndex, root)) {
						await writeStaticResponse(
							res,
							realIndex,
							root,
							"index.html",
							indexStat.mtimeMs,
							req,
						);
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

/** Try to serve a static file. Returns true if served (or explicitly blocked with 404), false otherwise. */
export async function tryServeStatic(
	staticDir: string,
	res: ServerResponse,
	filePath: string,
	req?: RequestLike,
): Promise<boolean> {
	if (!filePath || filePath.includes("\0")) return false;
	if (isSourceMapBlocked(filePath)) {
		res.writeHead(404, { "Content-Type": "text/plain" });
		res.end("Not Found");
		return true;
	}
	const root = resolveStaticRoot(staticDir);
	const resolved = resolve(root, filePath);
	if (!isWithinRoot(resolved, root)) return false;
	try {
		const s = await stat(resolved);
		if (!s.isFile()) return false;
		const realTarget = await realpath(resolved);
		if (!isStrictlyInsideRoot(realTarget, root)) return false;
		if (isSourceMapBlocked(realTarget)) {
			res.writeHead(404, { "Content-Type": "text/plain" });
			res.end("Not Found");
			return true;
		}
		await writeStaticResponse(res, realTarget, root, filePath, s.mtimeMs, req);
		return true;
	} catch {
		return false;
	}
}
