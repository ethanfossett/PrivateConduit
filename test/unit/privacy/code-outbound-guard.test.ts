import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	checkCodeOutboundSecrets,
	classifySessionModelLocality,
} from "../../../src/lib/privacy/code-outbound-guard.js";

describe("privacy/code-outbound-guard (C4, H4)", () => {
	let projectDir: string;
	let outsideDir: string;

	beforeEach(() => {
		projectDir = mkdtempSync(join(tmpdir(), "code-guard-proj-"));
		outsideDir = mkdtempSync(join(tmpdir(), "code-guard-out-"));
	});

	afterEach(() => {
		rmSync(projectDir, { recursive: true, force: true });
		rmSync(outsideDir, { recursive: true, force: true });
	});

	const syntheticKey = [
		"sk-ant-api03-",
		"AbCdEfGhIjKlMnOpQrStUvWxYz123456",
	].join("");

	it("immediately allows local models and allowSecretsOnce overrides", async () => {
		expect(
			await checkCodeOutboundSecrets({
				text: `Use ${syntheticKey}`,
				providerLocality: "local",
			}),
		).toEqual({ blocked: false });

		expect(
			await checkCodeOutboundSecrets({
				text: `Use ${syntheticKey}`,
				providerLocality: "hosted",
				allowSecretsOnce: true,
			}),
		).toEqual({ blocked: false });
	});

	it("blocks secrets in prompt text, octet-stream data URIs, and SVG data URIs on hosted/proxy-hosted models", async () => {
		const promptRes = await checkCodeOutboundSecrets({
			text: `Please debug with ${syntheticKey}`,
			providerLocality: "hosted",
		});
		expect(promptRes.blocked).toBe(true);
		if (promptRes.blocked) {
			expect(promptRes.matches).toHaveLength(1);
			expect(promptRes.summary).toContain("Anthropic API Key");
		}

		const octetUrl = `data:application/octet-stream;base64,${Buffer.from(`API_SECRET=real_secret_token_99`, "utf-8").toString("base64")}`;
		const octetRes = await checkCodeOutboundSecrets({
			text: "Check attachment",
			files: [
				{ url: octetUrl, mime: "application/octet-stream", filename: "id_rsa" },
			],
			providerLocality: "proxy-hosted",
		});
		expect(octetRes.blocked).toBe(true);

		const svgUrl = `data:image/svg+xml;base64,${Buffer.from(`<svg>${syntheticKey}</svg>`, "utf-8").toString("base64")}`;
		const svgRes = await checkCodeOutboundSecrets({
			text: "Check diagram",
			files: [{ url: svgUrl, mime: "image/svg+xml", filename: "arch.svg" }],
			providerLocality: "hosted",
		});
		expect(svgRes.blocked).toBe(true);
	});

	it("reads and scans project-contained file:// references while blocking escapes and skipping NUL binaries", async () => {
		const secretFile = join(projectDir, "config.ts");
		writeFileSync(secretFile, `export const key = "${syntheticKey}";\n`);

		const cleanFile = join(projectDir, "clean.ts");
		writeFileSync(cleanFile, "export const x = 42;\n");

		const binaryFile = join(projectDir, "blob.bin");
		writeFileSync(
			binaryFile,
			Buffer.concat([Buffer.from([0x00, 0x01]), Buffer.from(syntheticKey)]),
		);

		const outsideFile = join(outsideDir, "outside.txt");
		writeFileSync(outsideFile, `SECRET=${syntheticKey}\n`);
		const escapeLink = join(projectDir, "escape.txt");
		symlinkSync(outsideFile, escapeLink);

		const blocked = await checkCodeOutboundSecrets({
			text: "Inspect @config.ts",
			files: [{ url: pathToFileURL(secretFile).href, filename: "config.ts" }],
			projectDir,
			providerLocality: "hosted",
		});
		expect(blocked.blocked).toBe(true);
		if (blocked.blocked) {
			expect(blocked.matches[0]?.source).toBe("config.ts");
		}

		// Clean file passes
		expect(
			await checkCodeOutboundSecrets({
				text: "Inspect @clean.ts",
				files: [{ url: pathToFileURL(cleanFile).href, filename: "clean.ts" }],
				projectDir,
				providerLocality: "hosted",
			}),
		).toEqual({ blocked: false });

		// Binary with NUL byte is skipped
		expect(
			await checkCodeOutboundSecrets({
				text: "Inspect blob",
				files: [{ url: pathToFileURL(binaryFile).href, filename: "blob.bin" }],
				projectDir,
				providerLocality: "hosted",
			}),
		).toEqual({ blocked: false });

		// Outside file and symlink escape are never read (resolveContainedPath blocks)
		expect(
			await checkCodeOutboundSecrets({
				text: "Inspect outside",
				files: [
					{ url: pathToFileURL(outsideFile).href },
					{ url: pathToFileURL(escapeLink).href },
				],
				projectDir,
				providerLocality: "hosted",
			}),
		).toEqual({ blocked: false });
	});

	it("classifies session model locality fail-safely", () => {
		expect(classifySessionModelLocality(undefined)).toBe("hosted");
		expect(
			classifySessionModelLocality({
				providerID: "anthropic",
				modelID: "claude-sonnet-4",
			}),
		).toBe("hosted");
		expect(
			classifySessionModelLocality({
				providerID: "ollama",
				modelID: "qwen2.5-coder:32b",
			}),
		).toBe("local");
	});
});
