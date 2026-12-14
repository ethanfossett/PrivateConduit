import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

const DIST_DIR = join(import.meta.dirname, "../../dist/frontend");
const ASSETS_DIR = join(DIST_DIR, "assets");

const KIB = 1024;
const MAX_INDEX_JS_RAW = 250 * KIB;
const MAX_INDEX_JS_GZIP = 85 * KIB;
const MAX_INDEX_CSS_RAW = 120 * KIB;
const MAX_INDEX_CSS_GZIP = 22 * KIB;

function listAssets(): string[] {
	return readdirSync(ASSETS_DIR);
}

describe("Private Conduit v2 build budgets & security gates", () => {
	const assets = listAssets();

	it("keeps main entry JS bundle under 250 KiB raw and 85 KiB gzip", () => {
		const indexJsFiles = assets.filter((f) => /^index-[^.]+\.js$/.test(f));
		expect(indexJsFiles.length).toBeGreaterThanOrEqual(1);

		for (const file of indexJsFiles) {
			const buf = readFileSync(join(ASSETS_DIR, file));
			const gz = gzipSync(buf);
			expect(
				buf.byteLength,
				`${file} raw size ${(buf.byteLength / KIB).toFixed(2)} KiB exceeds 250 KiB`,
			).toBeLessThan(MAX_INDEX_JS_RAW);
			expect(
				gz.byteLength,
				`${file} gzip size ${(gz.byteLength / KIB).toFixed(2)} KiB exceeds 85 KiB`,
			).toBeLessThan(MAX_INDEX_JS_GZIP);
		}
	});

	it("keeps main entry CSS bundle under 120 KiB raw and 22 KiB gzip", () => {
		const indexCssFiles = assets.filter((f) => /^index-[^.]+\.css$/.test(f));
		expect(indexCssFiles.length).toBeGreaterThanOrEqual(1);

		for (const file of indexCssFiles) {
			const buf = readFileSync(join(ASSETS_DIR, file));
			const gz = gzipSync(buf);
			expect(
				buf.byteLength,
				`${file} raw size ${(buf.byteLength / KIB).toFixed(2)} KiB exceeds 120 KiB`,
			).toBeLessThan(MAX_INDEX_CSS_RAW);
			expect(
				gz.byteLength,
				`${file} gzip size ${(gz.byteLength / KIB).toFixed(2)} KiB exceeds 22 KiB`,
			).toBeLessThan(MAX_INDEX_CSS_GZIP);
		}
	});

	it("ships strict self-hosted index.html with zero external origins or inline scripts", () => {
		const html = readFileSync(join(DIST_DIR, "index.html"), "utf-8");

		// Zero Google Fonts or external CDN script/stylesheet URLs
		expect(html).not.toContain("fonts.googleapis.com");
		expect(html).not.toContain("fonts.gstatic.com");
		expect(html).not.toMatch(
			/<(?:script|link)\b[^>]*(?:src|href)\s*=\s*["']https?:\/\//i,
		);

		// Zero inline <script> tags (either missing src= or having non-empty body)
		const scriptTags = [
			...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi),
		];
		expect(scriptTags.length).toBeGreaterThan(0);
		for (const [, attrs = "", body = ""] of scriptTags) {
			expect(
				attrs,
				`Inline script missing src attribute: <script${attrs}>`,
			).toMatch(/\bsrc\s*=/i);
			expect(body.trim(), `Script tag has inline body: ${body.trim()}`).toBe(
				"",
			);
		}

		// Required external boot scripts exist and are referenced
		expect(html).toContain("/boot-theme.js");
		expect(html).toContain("/boot-fallback.js");
		expect(existsSync(join(DIST_DIR, "boot-theme.js"))).toBe(true);
		expect(existsSync(join(DIST_DIR, "boot-fallback.js"))).toBe(true);
	});

	it("ships Private Conduit manifest with unlocked orientation", () => {
		const manifestPaths = [join(DIST_DIR, "manifest.webmanifest")];
		const hashedManifest = assets.find((f) => f.endsWith(".webmanifest"));
		if (hashedManifest) {
			manifestPaths.push(join(ASSETS_DIR, hashedManifest));
		}

		for (const manifestPath of manifestPaths) {
			expect(
				existsSync(manifestPath),
				`Missing manifest: ${manifestPath}`,
			).toBe(true);
			const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as {
				name?: string;
				orientation?: string;
			};
			expect(manifest.name).toBe("Private Conduit");
			expect(manifest.orientation).toBe("any");
			expect(manifest.orientation).not.toBe("portrait");
		}
	});

	it("code-splits TerminalPanel, SettingsPanel, and PrivateResearchPanel and omits QrModal", () => {
		expect(
			assets.some((f) => /^TerminalPanel-[^.]+\.js$/.test(f)),
			"Expected separate lazy chunk for TerminalPanel",
		).toBe(true);
		expect(
			assets.some((f) => /^SettingsPanel-[^.]+\.js$/.test(f)),
			"Expected separate lazy chunk for SettingsPanel",
		).toBe(true);
		expect(
			assets.some((f) => /^PrivateResearchPanel-[^.]+\.js$/.test(f)),
			"Expected separate lazy chunk for PrivateResearchPanel",
		).toBe(true);

		const qrChunks = assets.filter((f) => /qrmodal/i.test(f));
		expect(
			qrChunks,
			`Unexpected QrModal chunk(s): ${qrChunks.join(", ")}`,
		).toEqual([]);
	});
});
