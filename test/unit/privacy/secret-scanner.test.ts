import { describe, expect, it } from "vitest";
import {
	decodeTextDataUrl,
	redactSecretsInText,
	scanOutboundPayload,
	scanTextForSecrets,
} from "../../../src/lib/privacy/secret-scanner.js";

describe("privacy/secret-scanner (M5, H4)", () => {
	it("does not let inline data:image/... URIs suppress secrets on subsequent lines", () => {
		const token = ["sk-ant-api03-", "AbCdEfGhIjKlMnOpQrStUvWxYz123456"].join(
			"",
		);
		const text = [
			"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
			`token=${token}`,
		].join("\n");
		const matches = scanTextForSecrets(text);
		expect(matches).toHaveLength(1);
		expect(matches[0]?.category).toBe("provider_api_key");
		expect(redactSecretsInText(text, matches)).toContain(
			"token=[REDACTED:provider_api_key]",
		);
	});

	it("detects full and truncated PGP PRIVATE KEY BLOCK headers", () => {
		const pgp = [
			"-----BEGIN PGP PRIVATE KEY BLOCK-----",
			"lQOYBGX...",
			"-----END PGP PRIVATE KEY BLOCK-----",
		].join("\n");
		const fullMatches = scanTextForSecrets(`Key:\n${pgp}`);
		expect(fullMatches).toHaveLength(1);
		expect(fullMatches[0]?.category).toBe("pem_private_key");
		expect(redactSecretsInText(`Key:\n${pgp}`, fullMatches)).toBe(
			"Key:\n[REDACTED:pem_private_key]",
		);

		const headerOnly = "-----BEGIN PGP PRIVATE KEY BLOCK-----";
		expect(scanTextForSecrets(headerOnly)).toHaveLength(1);
	});

	it("does not exempt UUID values when assigned to sensitive env/config keys", () => {
		const uuid = "559920cc-0d03-49bb-8c48-08c057bd502a";
		const envMatches = scanTextForSecrets(`API_KEY=${uuid}`);
		expect(envMatches).toHaveLength(1);
		expect(envMatches[0]?.category).toBe("env_secret");
		expect(redactSecretsInText(`API_KEY=${uuid}`, envMatches)).toBe(
			"API_KEY=[REDACTED:env_secret]",
		);

		const jsonMatches = scanTextForSecrets(`{"AUTH_TOKEN": "${uuid}"}`);
		expect(jsonMatches).toHaveLength(1);

		// Standalone UUIDs without a sensitive key remain ignored (0 false positives)
		expect(scanTextForSecrets(`Session ID: ${uuid}`)).toHaveLength(0);
	});

	it("detects expanded provider prefixes and sensitive env keys (*_KEY, DSN, REDIS_URL, MONGO_URI)", () => {
		const alpha24 = "AbCdEfGhIjKlMnOpQrStUvWx";
		const hex32 = "0123456789abcdef0123456789abcdef";
		const providerSamples = [
			["glpat-", alpha24].join(""),
			["npm", alpha24].join("_"),
			["pypi-", alpha24].join(""),
			["SG", alpha24, alpha24].join("."),
			["dop_v1", hex32].join("_"),
			["sbp", alpha24].join("_"),
		];
		for (const token of providerSamples) {
			const matches = scanTextForSecrets(`Use ${token} here`);
			expect(matches, `Expected match for ${token}`).toHaveLength(1);
			expect(matches[0]?.category).toBe("provider_api_key");
		}

		const envSamples = [
			"STRIPE_KEY=live_stripe_secret_value_998877",
			"MASTER_KEY=super_master_encryption_val_42",
			"SENTRY_DSN=https://publickey12345@o12345.ingest.sentry.io/999",
			"DSN=https://key98765@dsn.example.com/1",
			"REDIS_URL=redis://:redispass123@cache.internal:6379/0",
			"MONGO_URI=mongodb://root:mongopass123@db.internal:27017/app",
		];
		for (const line of envSamples) {
			const matches = scanTextForSecrets(line);
			expect(
				matches.length,
				`Expected secret match for ${line}`,
			).toBeGreaterThan(0);
		}

		// Benign *_KEY names remain excluded
		const benign = [
			"PUBLIC_KEY=not_a_secret_public_value_1234",
			"CACHE_KEY=user_profile_v2_cache_key",
			"SORT_KEY=created_at_desc",
			"API_KEY_NAME=production-key",
		].join("\n");
		expect(scanTextForSecrets(benign)).toHaveLength(0);
	});

	it("detects and accurately redacts secrets obfuscated with zero-width characters", () => {
		const obfuscatedKey = [
			"sk",
			"\u200B",
			"-ant-api03-",
			"\uFEFF",
			"AbCdEfGhIjKlMnOpQrStUvWxYz123456",
		].join("");
		const text = `prefix ${obfuscatedKey} suffix`;
		const matches = scanTextForSecrets(text);
		expect(matches).toHaveLength(1);
		expect(matches[0]?.category).toBe("provider_api_key");
		expect(redactSecretsInText(text, matches)).toBe(
			"prefix [REDACTED:provider_api_key] suffix",
		);

		const obfuscatedEnv = `API_\u200CKEY=my_\u2060real_\u200Dsecret_value_123`;
		const envMatches = scanTextForSecrets(obfuscatedEnv);
		expect(envMatches).toHaveLength(1);
		expect(redactSecretsInText(obfuscatedEnv, envMatches)).toBe(
			"API_\u200CKEY=[REDACTED:env_secret]",
		);
	});

	it("decodes non-NUL UTF-8 application/octet-stream and image/svg+xml data URLs (H4)", () => {
		const sshKey =
			"-----BEGIN OPENSSH PRIVATE KEY-----\nabc123\n-----END OPENSSH PRIVATE KEY-----";
		const octetUrl = `data:application/octet-stream;base64,${Buffer.from(sshKey, "utf-8").toString("base64")}`;

		// Extensionless credential files (id_rsa, id_ed25519, .npmrc, credentials, kubeconfig, terraform.tfvars)
		for (const name of [
			undefined,
			"id_rsa",
			"id_ed25519",
			".npmrc",
			".netrc",
			"credentials",
			"kubeconfig",
			"terraform.tfvars",
		]) {
			const decoded = decodeTextDataUrl(
				octetUrl,
				"application/octet-stream",
				name,
			);
			expect(
				decoded,
				`Should decode octet-stream (${name ?? "unnamed"})`,
			).not.toBeNull();
			expect(scanTextForSecrets(decoded?.text ?? "").length).toBeGreaterThan(0);
		}

		// SVG payloads are decoded as scannable UTF-8 text
		const svg = `<svg><text>API_KEY=svg_secret_value_998877</text></svg>`;
		const svgUrl = `data:image/svg+xml;base64,${Buffer.from(svg, "utf-8").toString("base64")}`;
		const decodedSvg = decodeTextDataUrl(
			svgUrl,
			"image/svg+xml",
			"diagram.svg",
		);
		expect(decodedSvg).not.toBeNull();
		const svgScan = scanOutboundPayload({
			promptText: "",
			textAttachments: [
				{ id: "svg-1", name: "diagram.svg", content: decodedSvg?.text ?? "" },
			],
		});
		expect(svgScan.hasSecrets).toBe(true);
		const redactedSvg =
			svgScan.redactAll().redactedAttachments.get("svg-1") ?? "";
		expect(
			decodeTextDataUrl(decodedSvg?.encode(redactedSvg) ?? "", "image/svg+xml")
				?.text,
		).toContain("[REDACTED:env_secret]");

		// Invalid UTF-8 or NUL-byte octet-stream and raster images remain null
		const badUtf8 = `data:application/octet-stream;base64,${Buffer.from([0xff, 0xfe, 0x80, 0x81]).toString("base64")}`;
		expect(decodeTextDataUrl(badUtf8, "application/octet-stream")).toBeNull();
		const withNul = `data:application/octet-stream;base64,${Buffer.from([0x41, 0x00, 0x42]).toString("base64")}`;
		expect(decodeTextDataUrl(withNul, "application/octet-stream")).toBeNull();
		expect(
			decodeTextDataUrl(
				"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
				"image/png",
			),
		).toBeNull();
	});
});
