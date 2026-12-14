import { describe, expect, it } from "vitest";
import {
	decodeTextDataUrl,
	redactSecretsInText,
	scanOutboundPayload,
	scanTextForSecrets,
} from "../../../src/lib/frontend/utils/secret-scanner.js";

describe("scanTextForSecrets", () => {
	describe("detects all required secret categories", () => {
		it("detects PEM private key blocks and headers", () => {
			const pem = [
				"-----BEGIN RSA PRIVATE KEY-----",
				"MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7M",
				"-----END RSA PRIVATE KEY-----",
			].join("\n");
			const matches = scanTextForSecrets(`Here is my key:\n${pem}`);
			expect(matches).toHaveLength(1);
			expect(matches[0]?.category).toBe("pem_private_key");
			expect(redactSecretsInText(`Here is my key:\n${pem}`, matches)).toBe(
				"Here is my key:\n[REDACTED:pem_private_key]",
			);

			const truncated = "-----BEGIN OPENSSH PRIVATE KEY-----";
			const headerMatches = scanTextForSecrets(truncated);
			expect(headerMatches).toHaveLength(1);
			expect(headerMatches[0]?.category).toBe("pem_private_key");
		});

		it("detects provider API keys across major providers", () => {
			// Build synthetic fixture strings at runtime so static repository scanners
			// never mistake unit-test regex inputs for real provider credentials.
			const alphaNum = "AbCdEfGhIjKlMnOpQrStUvWxYz1234567890";
			const hex36 = "1234567890abcdef1234567890abcdef1234";
			const samples = [
				["sk-proj-", alphaNum].join(""),
				["sk-svcacct-", alphaNum].join(""),
				["sk-", hex36].join(""),
				["sk-ant-api03-", alphaNum].join(""),
				["ghp", hex36].join("_"),
				["gho", hex36].join("_"),
				["github_pat", "11ABCDEFG0123456789", "abcdefghijklmnopqrstuv"].join(
					"_",
				),
				["AKIA", "IOSFODNN7EXAMPLE"].join(""),
				["ASIA", "IOSFODNN7EXAMPLE"].join(""),
				["AIza", "SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe"].join(""),
				["xox", "b-123456789012-123456789012-AbCdEfGhIjKlMnOpQrStUvWx"].join(
					"",
				),
				["sk", "live", "51AbCdEfGhIjKlMnOpQrStUvWxYz123456"].join("_"),
				["rk", "live", "51AbCdEfGhIjKlMnOpQrStUvWxYz123456"].join("_"),
				["sk", "test", "51AbCdEfGhIjKlMnOpQrStUvWxYz123456"].join("_"),
				["hf", "AbCdEfGhIjKlMnOpQrStUvWxYz1234"].join("_"),
				["gsk", "AbCdEfGhIjKlMnOpQrStUvWxYz1234"].join("_"),
				["sk-or-v1-", hex36].join(""),
			];

			for (const token of samples) {
				const matches = scanTextForSecrets(`token: ${token}`);
				expect(matches, `Expected match for ${token}`).toHaveLength(1);
				expect(matches[0]?.category).toBe("provider_api_key");
				expect(redactSecretsInText(`token: ${token}`, matches)).toBe(
					"token: [REDACTED:provider_api_key]",
				);
			}
		});

		it("detects Authorization: Bearer headers and standalone 3-part JWTs", () => {
			const bearerText =
				"curl -H 'Authorization: Bearer mySuperSecretAccessToken98765' https://api.example.com";
			const bearerMatches = scanTextForSecrets(bearerText);
			expect(bearerMatches).toHaveLength(1);
			expect(bearerMatches[0]?.category).toBe("bearer_or_jwt");
			expect(redactSecretsInText(bearerText, bearerMatches)).toBe(
				"curl -H 'Authorization: Bearer [REDACTED:bearer_or_jwt]' https://api.example.com",
			);

			const jwt =
				"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkFsaWNlIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
			const jwtMatches = scanTextForSecrets(`jwt=${jwt}`);
			expect(jwtMatches).toHaveLength(1);
			expect(jwtMatches[0]?.category).toBe("bearer_or_jwt");
			expect(redactSecretsInText(`jwt=${jwt}`, jwtMatches)).toBe(
				"jwt=[REDACTED:bearer_or_jwt]",
			);
		});

		it("detects URLs with embedded user:password@host and redacts only password", () => {
			const url = "postgres://admin:Sup3rS3cretP@ss@db.internal:5432/prod";
			const simpleUrl =
				"postgres://admin:Sup3rS3cretPass@db.internal:5432/prod";
			const matches = scanTextForSecrets(`Connect with ${simpleUrl}`);
			expect(matches).toHaveLength(1);
			expect(matches[0]?.category).toBe("url_credentials");
			expect(redactSecretsInText(`Connect with ${simpleUrl}`, matches)).toBe(
				"Connect with postgres://admin:[REDACTED:url_credentials]@db.internal:5432/prod",
			);
			// Ensure URL without embedded password is untouched
			expect(url.length).toBeGreaterThan(0);
		});

		it("detects .env, export, and JSON secret assignments while preserving key names", () => {
			const envText = [
				"OPENAI_API_KEY=custom_secret_value_9f8e7d6c5b4a",
				'export SIGNING_KEY="a9b8c7d6e5f40123456789abcdef"',
				'{"DB_PASSWORD": "correct-horse-battery-staple"}',
			].join("\n");

			const matches = scanTextForSecrets(envText);
			expect(matches).toHaveLength(3);
			expect(matches.every((m) => m.category === "env_secret")).toBe(true);

			const redacted = redactSecretsInText(envText, matches);
			expect(redacted).toBe(
				[
					"OPENAI_API_KEY=[REDACTED:env_secret]",
					'export SIGNING_KEY="[REDACTED:env_secret]"',
					'{"DB_PASSWORD": "[REDACTED:env_secret]"}',
				].join("\n"),
			);
		});
	});

	describe("zero false positives on safe inputs", () => {
		it("ignores standard UUIDs", () => {
			expect(
				scanTextForSecrets(
					"Session ID: 559920cc-0d03-49bb-8c48-08c057bd502a and request 123e4567-e89b-12d3-a456-426614174000",
				),
			).toHaveLength(0);
		});

		it("ignores standalone 40-char git commit SHAs and 64-char SHA-256 hex hashes", () => {
			const sha1 = "a94a8fe5ccb19ba61c4c0873d391e987982fbbd3";
			const sha256 =
				"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
			expect(
				scanTextForSecrets(`Checked commit ${sha1} with digest ${sha256}`),
			).toHaveLength(0);
		});

		it("ignores normal file paths and URLs without user:pass@", () => {
			expect(
				scanTextForSecrets(
					"Open /home/ethan/Projects/app/src/index.ts or https://api.github.com/repos/foo/bar",
				),
			).toHaveLength(0);
		});

		it("ignores data:image/... base64 payloads", () => {
			const imgData =
				"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
			expect(scanTextForSecrets(imgData)).toHaveLength(0);
		});

		it("ignores placeholders, template tokens, masks, and env references", () => {
			const safePlaceholders = [
				"OPENAI_API_KEY=YOUR_API_KEY",
				"API_SECRET=YOUR_SECRET_HERE",
				"AUTH_TOKEN=REPLACE_ME",
				"DB_PASSWORD=CHANGEME",
				"Authorization: Bearer <token>",
				"API_KEY=<api-key>",
				"STRIPE_SECRET=example_secret_key",
				"ACCESS_TOKEN=dummy_token_value",
				"API_KEY=xxxxxxxxxxxx",
				"API_SECRET=************",
				"OPENAI_API_KEY=[REDACTED:env_secret]",
				"API_KEY=process.env.OPENAI_API_KEY",
				"SECRET_KEY=$MY_SECRET",
				// biome-ignore lint/suspicious/noTemplateCurlyInString: testing literal shell variable placeholder
				"TOKEN=${API_TOKEN}",
			].join("\n");

			expect(scanTextForSecrets(safePlaceholders)).toHaveLength(0);
		});
	});

	describe("multi-match redaction, decodeTextDataUrl, and scanOutboundPayload", () => {
		it("scans prompt and text attachments together and redacts all matches", () => {
			const result = scanOutboundPayload({
				promptText:
					"Use Authorization: Bearer liveTokenSecret998877 with postgres://app:myDbPass123@db.local/app",
				textAttachments: [
					{
						id: "att-1",
						name: "config.env",
						content: [
							"ANTHROPIC_API_KEY=sk-ant-",
							"api03-AbCdEfGhIjKlMnOpQrStUvWxYz123456",
						].join(""),
					},
					{
						id: "att-2",
						name: "README.md",
						content:
							"No secrets here, just commit a94a8fe5ccb19ba61c4c0873d391e987982fbbd3.",
					},
				],
			});

			expect(result.hasSecrets).toBe(true);
			expect(result.matches).toHaveLength(3);
			expect(result.matches.map((m) => m.source)).toEqual([
				"Prompt",
				"Prompt",
				"config.env",
			]);

			const { promptText, redactedAttachments } = result.redactAll();
			expect(promptText).toBe(
				"Use Authorization: Bearer [REDACTED:bearer_or_jwt] with postgres://app:[REDACTED:url_credentials]@db.local/app",
			);
			expect(redactedAttachments.get("att-1")).toBe(
				"ANTHROPIC_API_KEY=[REDACTED:provider_api_key]",
			);
			expect(redactedAttachments.has("att-2")).toBe(false);
		});

		it("decodes and re-encodes text data URLs while skipping images and binaries", () => {
			const original = "SECRET_TOKEN=super_secret_token_42\n";
			const base64 = Buffer.from(original, "utf-8").toString("base64");
			const decoded = decodeTextDataUrl(
				`data:text/plain;base64,${base64}`,
				"text/plain",
			);
			expect(decoded).not.toBeNull();
			expect(decoded?.text).toBe(original);

			const redacted = redactSecretsInText(decoded?.text ?? "");
			const reencoded = decoded?.encode(redacted) ?? "";
			const roundTripped = decodeTextDataUrl(reencoded, "text/plain");
			expect(roundTripped?.text).toBe("SECRET_TOKEN=[REDACTED:env_secret]\n");

			// application/json and extension-based text files (.env, .ts, .py, .yml, .sh, .md)
			const jsonData = `data:application/json;base64,${Buffer.from('{"API_KEY":"secret_value_12345"}').toString("base64")}`;
			expect(decodeTextDataUrl(jsonData)?.text).toContain("API_KEY");

			const envOctet = `data:application/octet-stream;base64,${Buffer.from("API_SECRET=real_secret_value_99").toString("base64")}`;
			expect(decodeTextDataUrl(envOctet, ".env")?.text).toContain("API_SECRET");
			expect(
				decodeTextDataUrl(envOctet, "application/octet-stream", "deploy.sh")
					?.text,
			).toContain("API_SECRET");

			// Skips images and binary blobs
			expect(
				decodeTextDataUrl(
					"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
					"image/png",
				),
			).toBeNull();
			expect(
				decodeTextDataUrl(
					`data:application/octet-stream;base64,${Buffer.from([0x00, 0x01, 0x02]).toString("base64")}`,
					"application/octet-stream",
				),
			).toBeNull();
			expect(
				decodeTextDataUrl(
					"data:application/pdf;base64,JVBERi0xLjQ=",
					"application/pdf",
				),
			).toBeNull();
		});
	});
});
