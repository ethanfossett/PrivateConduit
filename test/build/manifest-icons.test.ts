import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIST_DIR = join(import.meta.dirname, "../../dist/frontend");
const ASSETS_DIR = join(DIST_DIR, "assets");

function findManifest(): string {
	const files = readdirSync(ASSETS_DIR);
	const manifest = files.find((f) => f.endsWith(".webmanifest"));
	if (!manifest) throw new Error("No .webmanifest found in assets/");
	return join(ASSETS_DIR, manifest);
}

describe("manifest icon paths", () => {
	const manifestPath = findManifest();
	const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
	const icons: Array<{ src: string }> = manifest.icons;

	it("has at least one icon", () => {
		expect(icons.length).toBeGreaterThan(0);
	});

	it("icon src values do NOT start with /static/", () => {
		for (const icon of icons) {
			expect(icon.src).not.toMatch(/^\/static\//);
		}
	});

	it("icon src values are absolute paths", () => {
		for (const icon of icons) {
			expect(icon.src).toMatch(/^\//);
		}
	});

	it("each icon file exists in the build output", () => {
		for (const icon of icons) {
			// icon.src is an absolute path like /apple-touch-icon.png
			const filePath = join(DIST_DIR, icon.src);
			expect(existsSync(filePath), `Missing: ${icon.src} (${filePath})`).toBe(
				true,
			);
		}
	});

	it("manifest uses Private Conduit branding and unlocked orientation", () => {
		expect(manifest.name).toBe("Private Conduit");
		expect(manifest.short_name).toBe("Private Conduit");
		expect(manifest.orientation).toBe("any");
		expect(manifest.theme_color).toBe("#0B0F17");
		expect(manifest.background_color).toBe("#0B0F17");
	});

	it("external boot scripts exist and index.html has zero external Google Fonts links", () => {
		expect(existsSync(join(DIST_DIR, "boot-theme.js"))).toBe(true);
		expect(existsSync(join(DIST_DIR, "boot-fallback.js"))).toBe(true);

		const html = readFileSync(join(DIST_DIR, "index.html"), "utf-8");
		expect(html).not.toContain("fonts.googleapis.com");
		expect(html).not.toContain("fonts.gstatic.com");
		expect(html).toContain('<script src="/boot-theme.js"></script>');
		expect(html).toContain('<script src="/boot-fallback.js"></script>');
		// Ensure no inline <script> blocks remain (strict script-src 'self' CSP)
		expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
	});
});
