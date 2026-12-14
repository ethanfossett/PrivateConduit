import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	getCacheControl,
	HTML_CONTENT_SECURITY_POLICY,
	isSourceMapBlocked,
	serveStaticFile,
	tryServeStatic,
} from "../../../src/lib/server/static-files.js";

function createMockResponse() {
	let status = 200;
	let headers: Record<string, string | number> = {};
	const chunks: Buffer[] = [];

	const res = {
		writeHead(code: number, hdrs?: Record<string, string | number>) {
			status = code;
			if (hdrs) headers = { ...hdrs };
			return res;
		},
		end(chunk?: Buffer | string) {
			if (chunk !== undefined) {
				chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
			}
			return res;
		},
	} as unknown as ServerResponse;

	return {
		res,
		getStatus: () => status,
		getHeaders: () => headers,
		getHeader: (name: string) => {
			const lower = name.toLowerCase();
			for (const [k, v] of Object.entries(headers)) {
				if (k.toLowerCase() === lower) return v;
			}
			return undefined;
		},
		getBuffer: () => Buffer.concat(chunks),
		getBody: () => Buffer.concat(chunks).toString("utf-8"),
	};
}

function makeReq(
	headers: Record<string, string> = {},
	method = "GET",
): Pick<IncomingMessage, "headers" | "method"> {
	return { headers, method };
}

describe("static-files caching, compression, ETag & sourcemap blocking (C5)", () => {
	let dir: string;
	let origServeMaps: string | undefined;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "conduit-static-test-"));
		mkdirSync(join(dir, "assets"), { recursive: true });
		origServeMaps = process.env["CONDUIT_SERVE_SOURCEMAPS"];
		delete process.env["CONDUIT_SERVE_SOURCEMAPS"];
	});

	afterEach(() => {
		if (origServeMaps === undefined) {
			delete process.env["CONDUIT_SERVE_SOURCEMAPS"];
		} else {
			process.env["CONDUIT_SERVE_SOURCEMAPS"] = origServeMaps;
		}
		rmSync(dir, { recursive: true, force: true });
	});

	describe("getCacheControl", () => {
		it("marks Vite dash-delimited base64url hashed assets as immutable", () => {
			expect(getCacheControl("assets/index-BsDma8uL.js")).toBe(
				"public, max-age=31536000, immutable",
			);
			expect(getCacheControl("assets/index-D8VGvCm_.css")).toBe(
				"public, max-age=31536000, immutable",
			);
			expect(getCacheControl("/assets/ChatLayout-a1B2_c3-4.js")).toBe(
				"public, max-age=31536000, immutable",
			);
		});

		it("retains immutable caching for legacy dot-hex hashes", () => {
			expect(getCacheControl("bundle.deadbeef12.js")).toBe(
				"public, max-age=31536000, immutable",
			);
		});

		it("marks unhashed entry files as must-revalidate", () => {
			expect(getCacheControl("index.html")).toBe(
				"public, max-age=0, must-revalidate",
			);
			expect(getCacheControl("sw.js")).toBe(
				"public, max-age=0, must-revalidate",
			);
			expect(getCacheControl("assets/app.js")).toBe(
				"public, max-age=0, must-revalidate",
			);
		});
	});

	describe("compression (br / gzip) & Vary", () => {
		it("serves brotli-compressed JS with Vary: Accept-Encoding when br is accepted", async () => {
			const payload = "export const message = 'hello world';\n".repeat(40);
			writeFileSync(join(dir, "assets", "index-BsDma8uL.js"), payload);

			const mock = createMockResponse();
			const served = await tryServeStatic(
				dir,
				mock.res,
				"assets/index-BsDma8uL.js",
				makeReq({ "accept-encoding": "gzip, deflate, br" }),
			);

			expect(served).toBe(true);
			expect(mock.getStatus()).toBe(200);
			expect(mock.getHeader("content-encoding")).toBe("br");
			expect(mock.getHeader("vary")).toBe("Accept-Encoding");
			expect(mock.getHeader("cache-control")).toBe(
				"public, max-age=31536000, immutable",
			);
			expect(brotliDecompressSync(mock.getBuffer()).toString("utf-8")).toBe(
				payload,
			);
		});

		it("serves gzip-compressed CSS when only gzip is accepted", async () => {
			const payload = ".box { color: red; background: black; }\n".repeat(40);
			writeFileSync(join(dir, "assets", "index-D8VGvCm_.css"), payload);

			const mock = createMockResponse();
			const served = await tryServeStatic(
				dir,
				mock.res,
				"assets/index-D8VGvCm_.css",
				makeReq({ "accept-encoding": "gzip" }),
			);

			expect(served).toBe(true);
			expect(mock.getStatus()).toBe(200);
			expect(mock.getHeader("content-encoding")).toBe("gzip");
			expect(mock.getHeader("vary")).toBe("Accept-Encoding");
			expect(gunzipSync(mock.getBuffer()).toString("utf-8")).toBe(payload);
		});

		it("serves uncompressed body when Accept-Encoding is absent", async () => {
			const payload = "console.log('plain');\n".repeat(30);
			writeFileSync(join(dir, "assets", "plain.js"), payload);

			const mock = createMockResponse();
			await tryServeStatic(dir, mock.res, "assets/plain.js", makeReq({}));

			expect(mock.getStatus()).toBe(200);
			expect(mock.getHeader("content-encoding")).toBeUndefined();
			expect(mock.getHeader("vary")).toBe("Accept-Encoding");
			expect(mock.getBody()).toBe(payload);
		});
	});

	describe("ETag & 304 Not Modified", () => {
		it("returns ETag and responds 304 when If-None-Match matches", async () => {
			writeFileSync(join(dir, "index.html"), "<!doctype html><html>ok</html>");

			const first = createMockResponse();
			await serveStaticFile(dir, first.res, "index.html", makeReq({}));
			expect(first.getStatus()).toBe(200);
			const etag = first.getHeader("etag");
			expect(typeof etag).toBe("string");

			const second = createMockResponse();
			await serveStaticFile(
				dir,
				second.res,
				"index.html",
				makeReq({ "if-none-match": String(etag) }),
			);
			expect(second.getStatus()).toBe(304);
			expect(second.getBody()).toBe("");
		});
	});

	describe("source map (.map) blocking", () => {
		it("blocks .map files by default in both serveStaticFile and tryServeStatic", async () => {
			writeFileSync(
				join(dir, "assets", "index-BsDma8uL.js.map"),
				'{"version":3,"sources":["secret.ts"]}',
			);
			writeFileSync(join(dir, "index.html"), "<html>fallback</html>");

			expect(isSourceMapBlocked("assets/index-BsDma8uL.js.map")).toBe(true);

			const r1 = createMockResponse();
			await serveStaticFile(dir, r1.res, "assets/index-BsDma8uL.js.map");
			expect(r1.getStatus()).toBe(404);
			expect(r1.getBody()).not.toContain("secret.ts");
			expect(r1.getBody()).not.toContain("fallback");

			const r2 = createMockResponse();
			const handled = await tryServeStatic(
				dir,
				r2.res,
				"assets/index-BsDma8uL.js.map",
			);
			// Handled with 404 so router does not SPA-fallback .map requests
			expect(handled).toBe(true);
			expect(r2.getStatus()).toBe(404);
			expect(r2.getBody()).not.toContain("secret.ts");
		});

		it("allows .map files only when CONDUIT_SERVE_SOURCEMAPS=1", async () => {
			process.env["CONDUIT_SERVE_SOURCEMAPS"] = "1";
			writeFileSync(
				join(dir, "assets", "index-BsDma8uL.js.map"),
				'{"version":3}',
			);

			expect(isSourceMapBlocked("assets/index-BsDma8uL.js.map")).toBe(false);

			const mock = createMockResponse();
			const served = await tryServeStatic(
				dir,
				mock.res,
				"assets/index-BsDma8uL.js.map",
			);
			expect(served).toBe(true);
			expect(mock.getStatus()).toBe(200);
			expect(mock.getBody()).toBe('{"version":3}');
		});
	});

	describe("security headers & strict CSP", () => {
		it("emits strict CSP and security headers on HTML responses", async () => {
			writeFileSync(
				join(dir, "index.html"),
				"<!doctype html><html><title>Private Conduit</title></html>",
			);

			const mock = createMockResponse();
			await serveStaticFile(dir, mock.res, "index.html", makeReq({}));

			expect(mock.getStatus()).toBe(200);
			expect(mock.getHeader("content-security-policy")).toBe(
				HTML_CONTENT_SECURITY_POLICY,
			);
			const csp = String(mock.getHeader("content-security-policy"));
			expect(csp).toContain("default-src 'self'");
			expect(csp).toContain("script-src 'self'");
			expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
			expect(csp).toContain("font-src 'self'");
			expect(csp).toContain("frame-ancestors 'none'");
			expect(csp).toContain("object-src 'none'");
			expect(csp).not.toContain("fonts.googleapis.com");
			expect(mock.getHeader("x-content-type-options")).toBe("nosniff");
			expect(mock.getHeader("referrer-policy")).toBe("no-referrer");
			expect(mock.getHeader("x-frame-options")).toBe("DENY");
		});

		it("emits X-Content-Type-Options: nosniff on JS assets without HTML-only CSP", async () => {
			writeFileSync(join(dir, "boot-theme.js"), "(() => {})();");

			const mock = createMockResponse();
			const served = await tryServeStatic(
				dir,
				mock.res,
				"boot-theme.js",
				makeReq({}),
			);

			expect(served).toBe(true);
			expect(mock.getStatus()).toBe(200);
			expect(mock.getHeader("content-type")).toBe(
				"application/javascript; charset=utf-8",
			);
			expect(mock.getHeader("cache-control")).toBe(
				"public, max-age=0, must-revalidate",
			);
			expect(mock.getHeader("x-content-type-options")).toBe("nosniff");
			expect(mock.getHeader("content-security-policy")).toBeUndefined();
		});
	});
});
