// ─── Outbound Secret Scanner & Redactor ──────────────────────────────────────
// Pure browser- and Node-safe scanner that detects high-confidence credentials,
// private keys, tokens, and .env secrets before prompts/attachments leave the
// local machine for a hosted provider.

export type SecretCategory =
	| "pem_private_key"
	| "provider_api_key"
	| "bearer_or_jwt"
	| "url_credentials"
	| "env_secret";

export interface SecretMatch {
	id: string;
	source: string;
	category: SecretCategory;
	label: string;
	start: number;
	end: number;
	valueStart: number;
	valueEnd: number;
	maskedPreview: string;
}

// ─── Zero-Width Normalization Shadow Mapping ─────────────────────────────────

function isZeroWidthChar(code: number): boolean {
	return (
		code === 0x200b ||
		code === 0x200c ||
		code === 0x200d ||
		code === 0xfeff ||
		code === 0x2060
	);
}

function hasZeroWidthChar(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		if (isZeroWidthChar(text.charCodeAt(i))) return true;
	}
	return false;
}

interface ShadowScanView {
	scanText: string;
	mapStart: (shadowIdx: number) => number;
	mapEnd: (shadowEnd: number) => number;
}

function buildShadowScanView(original: string): ShadowScanView {
	if (!hasZeroWidthChar(original)) {
		return {
			scanText: original,
			mapStart: (i) => i,
			mapEnd: (i) => i,
		};
	}

	const chars: string[] = [];
	const origOffsets: number[] = [];
	for (let i = 0; i < original.length; i++) {
		const code = original.charCodeAt(i);
		if (isZeroWidthChar(code)) continue;
		chars.push(original[i] ?? "");
		origOffsets.push(i);
	}

	const scanText = chars.join("");
	return {
		scanText,
		mapStart: (shadowIdx: number) => {
			if (shadowIdx <= 0) return origOffsets[0] ?? 0;
			if (shadowIdx >= origOffsets.length) return original.length;
			return origOffsets[shadowIdx] ?? original.length;
		},
		mapEnd: (shadowEnd: number) => {
			if (shadowEnd <= 0) return origOffsets[0] ?? 0;
			const lastShadow = Math.min(shadowEnd - 1, origOffsets.length - 1);
			const lastOrig = origOffsets[lastShadow];
			return lastOrig !== undefined ? lastOrig + 1 : original.length;
		},
	};
}

// ─── Safe / Placeholder Filters ──────────────────────────────────────────────

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATA_IMAGE_SPAN_RE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi;

const PLACEHOLDER_EXACT_RE =
	/^(?:replace[_-]?me|change[_-]?me|todo|fixme|insert[_-]?here|put[_-]?here|placeholder|redacted|masked|none|null|undefined|true|false|yes|no|on|off)$/i;
const PLACEHOLDER_PREFIX_RE =
	/^(?:your[_-]|example|dummy|sample|fake[_-]|mock[_-]|test[_-]?key|placeholder)/i;
const REPEATED_MASK_RE = /^[xX*._#-]{4,}$/;
const SHELL_VAR_RE = /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/;
const ANGLE_PLACEHOLDER_RE = /^<[^>\r\n]{1,64}>$/;
const MUSTACHE_PLACEHOLDER_RE = /^\{\{[^}\r\n]{1,64}\}\}$/;
const ENV_ACCESS_RE =
	/^(?:process\.env\.|import\.meta\.env\.|os\.environ|os\.getenv|Deno\.env|Bun\.env)/i;

function isPlaceholderValue(
	raw: string,
	options?: { exemptUuid?: boolean },
): boolean {
	const cleaned = raw.trim().replace(/^["'`]|["'`]$/g, "");
	if (cleaned.length < 4) return true;
	if (cleaned.startsWith("[REDACTED")) return true;
	if (ENV_ACCESS_RE.test(cleaned)) return true;
	if (SHELL_VAR_RE.test(cleaned)) return true;
	if (ANGLE_PLACEHOLDER_RE.test(cleaned)) return true;
	if (MUSTACHE_PLACEHOLDER_RE.test(cleaned)) return true;
	if (REPEATED_MASK_RE.test(cleaned)) return true;
	if (PLACEHOLDER_EXACT_RE.test(cleaned)) return true;
	if (PLACEHOLDER_PREFIX_RE.test(cleaned)) return true;
	if (options?.exemptUuid !== false && UUID_RE.test(cleaned)) return true;
	return false;
}

function findDataImageSpans(text: string): Array<[number, number]> {
	const spans: Array<[number, number]> = [];
	DATA_IMAGE_SPAN_RE.lastIndex = 0;
	for (
		let m = DATA_IMAGE_SPAN_RE.exec(text);
		m !== null;
		m = DATA_IMAGE_SPAN_RE.exec(text)
	) {
		spans.push([m.index, m.index + m[0].length]);
	}
	return spans;
}

function overlapsAny(
	start: number,
	end: number,
	spans: ReadonlyArray<readonly [number, number]>,
): boolean {
	for (const [s, e] of spans) {
		if (start < e && end > s) return true;
	}
	return false;
}

// ─── Masking Helpers ─────────────────────────────────────────────────────────

function maskToken(value: string): string {
	if (value.length <= 8) return "••••••";
	if (value.length >= 16) {
		return `${value.slice(0, 6)}…${value.slice(-4)}`;
	}
	return `${value.slice(0, 3)}…${value.slice(-2)}`;
}

function buildMaskedPreview(
	category: SecretCategory,
	fullMatch: string,
	value: string,
	prefixLabel?: string,
): string {
	switch (category) {
		case "pem_private_key": {
			const firstLine =
				fullMatch.split(/\r?\n/, 1)[0] ?? "-----BEGIN PRIVATE KEY-----";
			return `${firstLine.slice(0, 48)} …`;
		}
		case "provider_api_key":
			return maskToken(value);
		case "bearer_or_jwt":
			return prefixLabel
				? `${prefixLabel}${maskToken(value)}`
				: maskToken(value);
		case "url_credentials":
			return prefixLabel ? `${prefixLabel}` : maskToken(value);
		case "env_secret":
			return prefixLabel
				? `${prefixLabel}=${maskToken(value)}`
				: maskToken(value);
	}
}

// ─── Detection Patterns ──────────────────────────────────────────────────────

const PEM_BLOCK_RE =
	/-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----[\s\S]*?-----END (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/g;
const PEM_HEADER_RE =
	/-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----(?:[^\r\n]*)/g;

interface ProviderPattern {
	label: string;
	regex: RegExp;
}

const PROVIDER_KEY_PATTERNS: readonly ProviderPattern[] = [
	{
		label: "Anthropic API Key",
		regex: /(?<![A-Za-z0-9_-])(sk-ant-[A-Za-z0-9_-]{16,})(?![A-Za-z0-9_-])/g,
	},
	{
		label: "OpenAI API Key",
		regex:
			/(?<![A-Za-z0-9_-])(sk-(?:proj|svcacct)-[A-Za-z0-9_-]{20,})(?![A-Za-z0-9_-])/g,
	},
	{
		label: "OpenRouter API Key",
		regex: /(?<![A-Za-z0-9_-])(sk-or-v1-[A-Za-z0-9]{20,})(?![A-Za-z0-9_-])/g,
	},
	{
		label: "OpenAI API Key",
		regex: /(?<![A-Za-z0-9_-])(sk-[A-Za-z0-9]{32,})(?![A-Za-z0-9_-])/g,
	},
	{
		label: "GitHub Personal Access Token",
		regex: /(?<![A-Za-z0-9_-])(github_pat_[A-Za-z0-9_]{22,})(?![A-Za-z0-9_-])/g,
	},
	{
		label: "GitHub Token",
		regex: /(?<![A-Za-z0-9_-])(gh[pousr]_[A-Za-z0-9_]{20,})(?![A-Za-z0-9_-])/g,
	},
	{
		label: "GitLab Personal Access Token",
		regex: /(?<![A-Za-z0-9_-])(glpat-[A-Za-z0-9_-]{20,})(?![A-Za-z0-9_-])/g,
	},
	{
		label: "npm Access Token",
		regex: /(?<![A-Za-z0-9_-])(npm_[A-Za-z0-9]{20,})(?![A-Za-z0-9_-])/g,
	},
	{
		label: "PyPI API Token",
		regex: /(?<![A-Za-z0-9_-])(pypi-[A-Za-z0-9_-]{20,})(?![A-Za-z0-9_-])/g,
	},
	{
		label: "SendGrid API Key",
		regex:
			/(?<![A-Za-z0-9_-])(SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})(?![A-Za-z0-9_-])/g,
	},
	{
		label: "DigitalOcean Access Token",
		regex: /(?<![A-Za-z0-9_-])(dop_v1_[A-Za-z0-9]{32,})(?![A-Za-z0-9_-])/g,
	},
	{
		label: "Supabase Access Token",
		regex: /(?<![A-Za-z0-9_-])(sbp_[A-Za-z0-9]{20,})(?![A-Za-z0-9_-])/g,
	},
	{
		label: "AWS Access Key",
		regex: /(?<![A-Za-z0-9_-])((?:AKIA|ASIA)[0-9A-Z]{16})(?![A-Za-z0-9_-])/g,
	},
	{
		label: "Google API Key",
		regex: /(?<![A-Za-z0-9_-])(AIza[0-9A-Za-z\-_]{35})(?![A-Za-z0-9_-])/g,
	},
	{
		label: "Slack Token",
		regex: /(?<![A-Za-z0-9_-])(xox[baprs]-[0-9A-Za-z-]{10,})(?![A-Za-z0-9_-])/g,
	},
	{
		label: "Stripe API Key",
		regex:
			/(?<![A-Za-z0-9_-])((?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,})(?![A-Za-z0-9_-])/g,
	},
	{
		label: "HuggingFace Token",
		regex: /(?<![A-Za-z0-9_-])(hf_[A-Za-z0-9]{20,})(?![A-Za-z0-9_-])/g,
	},
	{
		label: "Groq API Key",
		regex: /(?<![A-Za-z0-9_-])(gsk_[A-Za-z0-9]{20,})(?![A-Za-z0-9_-])/g,
	},
];

const URL_CREDENTIALS_RE =
	/\b([a-z][a-z0-9+.-]{1,15}:\/\/)([^:\s/@"'<>]+):([^@\s"'<>]{3,})@([^\s"'<>]+)/gi;

const BEARER_HEADER_RE =
	/(Authorization\s*[:=]\s*["']?Bearer\s+)([^\s"',;`<>]{8,})/gi;

const JWT_RE =
	/(?<![A-Za-z0-9_-])(eyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{8,})(?![A-Za-z0-9_-])/g;

const SENSITIVE_ENV_KEY_RE =
	/(?:API[_-]?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE[_-]?KEY|ACCESS[_-]?KEY|DATABASE[_-]?URL|SIGNING[_-]?KEY|CLIENT[_-]?SECRET|AUTH[_-]?KEY|ENCRYPTION[_-]?KEY|REDIS[_-]?UR[IL]|MONGO(?:DB)?[_-]?UR[IL]|(?:^|[_.-])DSN$|(?:^|[_.-])KEY$)/i;

const NON_SECRET_KEY_SUFFIX_RE =
	/^(?:MAX_TOKENS?|MIN_TOKENS?|TOKEN_COUNT|TOKEN_LIMIT|TOKENS_PER_|PASSWORD_MIN|PASSWORD_MAX|PASSWORD_POLICY|PASSWORD_RULES|(?:.*[_.-])?(?:PUBLIC|CACHE|SORT|PRIMARY|FOREIGN|PARTITION|STORAGE|QUERY|REACT|MAP|SESSION|IDEMPOTENCY)[_-]?KEY|.*_(?:ENABLED|DISABLED|MODE|TYPE|PATH|FILE|DIR|HEADER|NAME|FORMAT|LENGTH|TIMEOUT|TTL|COUNT|LIMIT|INTERVAL|URL_TEMPLATE))$/i;

const ENV_ASSIGN_RE =
	/(?:^|[\r\n,;>]\s*)(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})'|([^\s"'`#;<>\r\n]{4,}))/gm;

const JSON_ASSIGN_RE =
	/["']([A-Za-z_][A-Za-z0-9_.-]*)["']\s*:\s*["']([^"'\r\n]{4,})["']/g;

const YAML_ASSIGN_RE =
	/(?:^|\r?\n)[ \t]*([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})'|([^\s"'`#,\r\n]{6,}))/g;

const FILE_PATH_VALUE_RE = /^(?:\.{0,2}\/|~\/)[\w./-]+$/;
const PLAIN_URL_WITHOUT_CREDS_RE = /^[a-z][a-z0-9+.-]*:\/\/[^@\s]+$/i;
const URL_SENSITIVE_QUERY_RE =
	/[?&](?:api[_-]?key|token|secret|password|passwd|access[_-]?key)=[^&\s]{4,}/i;

function isLikelyRealEnvSecretValue(value: string): boolean {
	if (value.length < 6) return false;
	// Do NOT exempt UUID-formatted values when assigned to a sensitive key name.
	if (isPlaceholderValue(value, { exemptUuid: false })) return false;
	if (/^\d+(?:\.\d+)?$/.test(value)) return false;
	if (FILE_PATH_VALUE_RE.test(value)) return false;
	if (
		PLAIN_URL_WITHOUT_CREDS_RE.test(value) &&
		!URL_SENSITIVE_QUERY_RE.test(value)
	) {
		return false;
	}
	return true;
}

// ─── Core Scanner ────────────────────────────────────────────────────────────

/**
 * Scan text for high-confidence secrets, keys, tokens, URL passwords, and
 * sensitive `.env` / config assignments.
 */
export function scanTextForSecrets(
	text: string,
	source = "Prompt",
): SecretMatch[] {
	if (!text) return [];

	const shadow = buildShadowScanView(text);
	const scanText = shadow.scanText;
	const imageSpans = findDataImageSpans(scanText);
	const accepted: SecretMatch[] = [];
	const claimedValueSpans: Array<[number, number]> = [];
	let counter = 0;

	const tryAdd = (candidate: Omit<SecretMatch, "id">): void => {
		if (candidate.valueStart >= candidate.valueEnd) return;
		if (overlapsAny(candidate.valueStart, candidate.valueEnd, imageSpans)) {
			return;
		}
		if (
			overlapsAny(candidate.valueStart, candidate.valueEnd, claimedValueSpans)
		) {
			return;
		}
		claimedValueSpans.push([candidate.valueStart, candidate.valueEnd]);
		accepted.push({
			id: `${source}:${candidate.category}:${++counter}`,
			...candidate,
			start: shadow.mapStart(candidate.start),
			end: shadow.mapEnd(candidate.end),
			valueStart: shadow.mapStart(candidate.valueStart),
			valueEnd: shadow.mapEnd(candidate.valueEnd),
		});
	};

	// 1. PEM & PGP private keys (full blocks first, then truncated header lines)
	PEM_BLOCK_RE.lastIndex = 0;
	for (
		let m = PEM_BLOCK_RE.exec(scanText);
		m !== null;
		m = PEM_BLOCK_RE.exec(scanText)
	) {
		const start = m.index;
		const end = start + m[0].length;
		const isPgp = m[0].includes("PGP PRIVATE KEY BLOCK");
		tryAdd({
			source,
			category: "pem_private_key",
			label: isPgp ? "Private Key (PGP)" : "Private Key (PEM)",
			start,
			end,
			valueStart: start,
			valueEnd: end,
			maskedPreview: buildMaskedPreview("pem_private_key", m[0], m[0]),
		});
	}

	PEM_HEADER_RE.lastIndex = 0;
	for (
		let m = PEM_HEADER_RE.exec(scanText);
		m !== null;
		m = PEM_HEADER_RE.exec(scanText)
	) {
		const start = m.index;
		const end = start + m[0].length;
		const isPgp = m[0].includes("PGP PRIVATE KEY BLOCK");
		tryAdd({
			source,
			category: "pem_private_key",
			label: isPgp ? "Private Key (PGP)" : "Private Key (PEM)",
			start,
			end,
			valueStart: start,
			valueEnd: end,
			maskedPreview: buildMaskedPreview("pem_private_key", m[0], m[0]),
		});
	}

	// 2. Provider API keys & tokens
	for (const pattern of PROVIDER_KEY_PATTERNS) {
		pattern.regex.lastIndex = 0;
		for (
			let m = pattern.regex.exec(scanText);
			m !== null;
			m = pattern.regex.exec(scanText)
		) {
			const token = m[1] ?? m[0];
			if (isPlaceholderValue(token)) continue;
			const start = m.index;
			const end = start + token.length;
			tryAdd({
				source,
				category: "provider_api_key",
				label: pattern.label,
				start,
				end,
				valueStart: start,
				valueEnd: end,
				maskedPreview: buildMaskedPreview("provider_api_key", token, token),
			});
		}
	}

	// 3. URLs with embedded credentials (scheme://user:password@host)
	URL_CREDENTIALS_RE.lastIndex = 0;
	for (
		let m = URL_CREDENTIALS_RE.exec(scanText);
		m !== null;
		m = URL_CREDENTIALS_RE.exec(scanText)
	) {
		const scheme = m[1] ?? "";
		const user = m[2] ?? "";
		const password = m[3] ?? "";
		const hostAndRest = m[4] ?? "";
		if (!password || isPlaceholderValue(password)) continue;
		const start = m.index;
		const end = start + m[0].length;
		const valueStart = start + scheme.length + user.length + 1;
		const valueEnd = valueStart + password.length;
		const hostDisplay = hostAndRest.split(/[/?#]/, 1)[0] ?? hostAndRest;
		tryAdd({
			source,
			category: "url_credentials",
			label: "URL Credentials",
			start,
			end,
			valueStart,
			valueEnd,
			maskedPreview: buildMaskedPreview(
				"url_credentials",
				m[0],
				password,
				`${scheme}${user}:••••@${hostDisplay}`,
			),
		});
	}

	// 4. Authorization: Bearer <token> & standalone 3-part JWTs
	BEARER_HEADER_RE.lastIndex = 0;
	for (
		let m = BEARER_HEADER_RE.exec(scanText);
		m !== null;
		m = BEARER_HEADER_RE.exec(scanText)
	) {
		const prefix = m[1] ?? "";
		const token = m[2] ?? "";
		if (!token || isPlaceholderValue(token)) continue;
		const start = m.index;
		const valueStart = start + prefix.length;
		const valueEnd = valueStart + token.length;
		tryAdd({
			source,
			category: "bearer_or_jwt",
			label: "Bearer Token",
			start,
			end: valueEnd,
			valueStart,
			valueEnd,
			maskedPreview: buildMaskedPreview(
				"bearer_or_jwt",
				m[0],
				token,
				"Bearer ",
			),
		});
	}

	JWT_RE.lastIndex = 0;
	for (let m = JWT_RE.exec(scanText); m !== null; m = JWT_RE.exec(scanText)) {
		const token = m[1] ?? m[0];
		if (isPlaceholderValue(token)) continue;
		const start = m.index;
		const end = start + token.length;
		tryAdd({
			source,
			category: "bearer_or_jwt",
			label: "JWT Token",
			start,
			end,
			valueStart: start,
			valueEnd: end,
			maskedPreview: buildMaskedPreview("bearer_or_jwt", token, token),
		});
	}

	// 5. .env / JSON / YAML sensitive key assignments
	const checkEnvAssignment = (
		fullMatch: string,
		matchIndex: number,
		keyName: string,
		rawValue: string,
	): void => {
		if (!keyName || !rawValue) return;
		if (!SENSITIVE_ENV_KEY_RE.test(keyName)) return;
		if (NON_SECRET_KEY_SUFFIX_RE.test(keyName)) return;
		if (!isLikelyRealEnvSecretValue(rawValue)) return;

		// Locate exact value offset within fullMatch (searching from right to avoid matching key name)
		const relValueIdx = fullMatch.lastIndexOf(rawValue);
		if (relValueIdx < 0) return;
		const keyIdx = fullMatch.indexOf(keyName);
		const start = matchIndex + (keyIdx >= 0 ? keyIdx : 0);
		const valueStart = matchIndex + relValueIdx;
		const valueEnd = valueStart + rawValue.length;
		const end = Math.max(matchIndex + fullMatch.length, valueEnd);

		tryAdd({
			source,
			category: "env_secret",
			label: `Env / Config Secret (${keyName})`,
			start,
			end,
			valueStart,
			valueEnd,
			maskedPreview: buildMaskedPreview(
				"env_secret",
				fullMatch,
				rawValue,
				keyName,
			),
		});
	};

	ENV_ASSIGN_RE.lastIndex = 0;
	for (
		let m = ENV_ASSIGN_RE.exec(scanText);
		m !== null;
		m = ENV_ASSIGN_RE.exec(scanText)
	) {
		const keyName = m[1] ?? "";
		const val = m[2] ?? m[3] ?? m[4] ?? "";
		checkEnvAssignment(m[0], m.index, keyName, val);
	}

	JSON_ASSIGN_RE.lastIndex = 0;
	for (
		let m = JSON_ASSIGN_RE.exec(scanText);
		m !== null;
		m = JSON_ASSIGN_RE.exec(scanText)
	) {
		const keyName = m[1] ?? "";
		const val = m[2] ?? "";
		checkEnvAssignment(m[0], m.index, keyName, val);
	}

	YAML_ASSIGN_RE.lastIndex = 0;
	for (
		let m = YAML_ASSIGN_RE.exec(scanText);
		m !== null;
		m = YAML_ASSIGN_RE.exec(scanText)
	) {
		const keyName = m[1] ?? "";
		const val = m[2] ?? m[3] ?? m[4] ?? "";
		checkEnvAssignment(m[0], m.index, keyName, val);
	}

	accepted.sort((a, b) => a.valueStart - b.valueStart);
	return accepted;
}

// ─── Redaction ───────────────────────────────────────────────────────────────

/**
 * Redact detected secret values in `text` while keeping surrounding key names
 * and headers readable (e.g., `OPENAI_API_KEY=[REDACTED:env_secret]`,
 * `Authorization: Bearer [REDACTED:bearer_or_jwt]`,
 * `postgres://user:[REDACTED:url_credentials]@host`).
 */
export function redactSecretsInText(
	text: string,
	matches?: SecretMatch[],
): string {
	const resolved = matches ?? scanTextForSecrets(text);
	if (resolved.length === 0) return text;

	const sortedDesc = [...resolved].sort((a, b) => b.valueStart - a.valueStart);
	let result = text;
	let lastStart = Number.POSITIVE_INFINITY;

	for (const match of sortedDesc) {
		if (match.valueEnd > lastStart) continue;
		if (match.valueStart < 0 || match.valueEnd > result.length) continue;
		const replacement = `[REDACTED:${match.category}]`;
		result =
			result.slice(0, match.valueStart) +
			replacement +
			result.slice(match.valueEnd);
		lastStart = match.valueStart;
	}

	return result;
}

// ─── Outbound Payload Scanner ────────────────────────────────────────────────

export function scanOutboundPayload(payload: {
	promptText: string;
	textAttachments?: Array<{ id: string; name: string; content: string }>;
}): {
	hasSecrets: boolean;
	matches: SecretMatch[];
	redactAll: () => {
		promptText: string;
		redactedAttachments: Map<string, string>;
	};
} {
	const promptMatches = scanTextForSecrets(payload.promptText, "Prompt");
	const attachmentMatches = new Map<
		string,
		{ content: string; matches: SecretMatch[] }
	>();
	const allMatches: SecretMatch[] = [...promptMatches];

	for (const att of payload.textAttachments ?? []) {
		const found = scanTextForSecrets(att.content, att.name || att.id);
		if (found.length > 0) {
			attachmentMatches.set(att.id, { content: att.content, matches: found });
			allMatches.push(...found);
		}
	}

	return {
		hasSecrets: allMatches.length > 0,
		matches: allMatches,
		redactAll: () => {
			const promptText = redactSecretsInText(payload.promptText, promptMatches);
			const redactedAttachments = new Map<string, string>();
			for (const [id, entry] of attachmentMatches) {
				redactedAttachments.set(
					id,
					redactSecretsInText(entry.content, entry.matches),
				);
			}
			return { promptText, redactedAttachments };
		},
	};
}

// ─── Text Data-URL Decoding / Re-encoding ────────────────────────────────────

const TEXT_MIME_EXACT: ReadonlySet<string> = new Set([
	"application/json",
	"application/ld+json",
	"application/javascript",
	"application/x-javascript",
	"application/typescript",
	"application/xml",
	"application/yaml",
	"application/x-yaml",
	"application/toml",
	"application/x-sh",
	"application/x-shellscript",
	"application/sql",
	"application/graphql",
	"application/x-env",
	"image/svg+xml",
]);

const TEXT_FILENAME_RE =
	/(?:^|\/)(?:\.env(?:\.[^/]+)?|\.(?:npmrc|netrc|pypirc|htpasswd)|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.[^/]+)?|credentials|kubeconfig|[^/]+\.(?:env|yml|yaml|ts|tsx|mts|cts|js|jsx|mjs|cjs|py|sh|bash|zsh|md|markdown|json|jsonc|toml|ini|cfg|conf|txt|xml|svg|sql|rb|go|rs|java|c|cpp|h|hpp|css|scss|html|svelte|vue|properties|pem|key|tfvars))$/i;

const BINARY_MIME_PREFIXES = ["image/", "audio/", "video/", "font/"] as const;

function isAllowedTextMimeOrName(mime: string, filename?: string): boolean {
	const normalized = mime.trim().toLowerCase().split(";")[0]?.trim() ?? "";
	if (normalized === "image/svg+xml") {
		return true;
	}
	if (BINARY_MIME_PREFIXES.some((p) => normalized.startsWith(p))) {
		return false;
	}
	if (normalized === "application/pdf" || normalized === "application/zip") {
		return false;
	}
	if (
		normalized === "" ||
		normalized === "application/octet-stream" ||
		normalized.startsWith("text/") ||
		TEXT_MIME_EXACT.has(normalized)
	) {
		return true;
	}
	if (filename && TEXT_FILENAME_RE.test(filename)) {
		return true;
	}
	return false;
}

function decodeBase64Utf8(base64: string, fatal = false): string {
	const bin = atob(base64.replace(/\s+/g, ""));
	const bytes = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) {
		bytes[i] = bin.charCodeAt(i);
	}
	return new TextDecoder("utf-8", { fatal }).decode(bytes);
}

function encodeBase64Utf8(text: string): string {
	const bytes = new TextEncoder().encode(text);
	let bin = "";
	for (let i = 0; i < bytes.length; i++) {
		bin += String.fromCharCode(bytes[i] ?? 0);
	}
	return btoa(bin);
}

/**
 * Decode a text-based `data:` URI into UTF-8 text along with an `encode`
 * callback that re-encodes redacted text back into the original `data:` URI
 * format. Supports `text/*`, structured text MIME types, `image/svg+xml`, and
 * valid non-NUL UTF-8 `application/octet-stream` payloads (e.g. `id_rsa`,
 * `.npmrc`, `credentials`, `kubeconfig`, `terraform.tfvars`). Returns `null`
 * for raster `image/*`, binary blobs, or malformed URIs.
 */
export function decodeTextDataUrl(
	dataUrl: string,
	mime?: string,
	filename?: string,
): { text: string; encode: (redacted: string) => string } | null {
	if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:")) {
		return null;
	}
	const commaIdx = dataUrl.indexOf(",");
	if (commaIdx < 0) return null;

	const header = dataUrl.slice(5, commaIdx);
	const body = dataUrl.slice(commaIdx + 1);
	const isBase64 = /;base64$/i.test(header);
	const headerMime = (isBase64 ? header.slice(0, -7) : header)
		.split(";")[0]
		?.trim();
	const effectiveMime = mime || headerMime || "";

	// Support callers passing either a MIME type or filename/extension in `mime`
	const inferredFilename =
		filename ??
		(mime && !mime.includes("/") && TEXT_FILENAME_RE.test(mime)
			? mime
			: undefined);
	const mimeToCheck =
		inferredFilename && inferredFilename === mime
			? (headerMime ?? "")
			: effectiveMime;

	if (!isAllowedTextMimeOrName(mimeToCheck, inferredFilename)) {
		return null;
	}

	const normalizedMime =
		mimeToCheck.trim().toLowerCase().split(";")[0]?.trim() ?? "";
	const strictUtf8 =
		normalizedMime === "application/octet-stream" && !inferredFilename;

	let text: string;
	try {
		text = isBase64
			? decodeBase64Utf8(body, strictUtf8)
			: decodeURIComponent(body);
	} catch {
		return null;
	}

	// Guard against mislabeled binary blobs
	if (text.includes("\0")) return null;

	const prefix = dataUrl.slice(0, commaIdx + 1);
	return {
		text,
		encode: (redacted: string) =>
			isBase64
				? `${prefix}${encodeBase64Utf8(redacted)}`
				: `${prefix}${encodeURIComponent(redacted)}`,
	};
}
