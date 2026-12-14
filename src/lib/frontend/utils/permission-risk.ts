// ─── Permission Detail Formatting & Risk Assessment ──────────────────────────
// Pure utilities (no Svelte runtime dependency) for rendering OpenCode v2 and
// legacy v1 permission payloads cleanly and flagging high-risk operations.

import { scanTextForSecrets } from "../../privacy/secret-scanner.js";

export const PRIVATE_MULLVAD_BADGE = "Via Mullvad VPN" as const;

const PRIVATE_MULLVAD_PREFIX = "private_mullvad__";
const PRIVATE_MULLVAD_SEARCH_TOOL = "private_mullvad__private_web_search";
const PRIVATE_MULLVAD_FETCH_TOOL = "private_mullvad__private_web_fetch";

export interface FormattedPermissionDetails {
	summary: string;
	fullText: string;
	truncated: boolean;
	/** Set to `true` when this permission targets a Private Conduit Mullvad MCP tool. */
	viaMullvadVpn?: boolean;
	/** Display badge label (e.g. `"Via Mullvad VPN"`) when applicable. */
	badge?: string;
}

export interface PermissionRiskAssessment {
	level: "high" | "normal";
	reasons: string[];
	/** Set to `true` when this permission targets a Private Conduit Mullvad MCP tool. */
	viaMullvadVpn?: boolean;
	/** Display badge label (e.g. `"Via Mullvad VPN"`) when applicable. */
	badge?: string;
}

export interface MullvadPermissionMetadata {
	viaMullvadVpn: boolean;
	badge?: string;
	allowWildcardPersist: boolean;
	allowSingleHostPersist: boolean;
}

const SUMMARY_MAX_CHARS = 300;
const SUMMARY_MAX_LINES = 6;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatScalar(value: unknown): string {
	return typeof value === "string" ? value : JSON.stringify(value);
}

export function isPrivateMullvadTool(toolName: string): boolean {
	return toolName.trim().toLowerCase().startsWith(PRIVATE_MULLVAD_PREFIX);
}

export function getMullvadPermissionMeta(
	toolName: string,
): MullvadPermissionMetadata {
	const normalized = toolName.trim().toLowerCase();
	if (!normalized.startsWith(PRIVATE_MULLVAD_PREFIX)) {
		return {
			viaMullvadVpn: false,
			allowWildcardPersist: true,
			allowSingleHostPersist: false,
		};
	}
	return {
		viaMullvadVpn: true,
		badge: PRIVATE_MULLVAD_BADGE,
		allowWildcardPersist: false,
		allowSingleHostPersist: normalized === PRIVATE_MULLVAD_FETCH_TOOL,
	};
}

function buildSummary(fullText: string): FormattedPermissionDetails {
	if (!fullText) {
		return { summary: "", fullText: "", truncated: false };
	}

	const lines = fullText.split("\n");
	const tooManyLines = lines.length > SUMMARY_MAX_LINES;
	const tooManyChars = fullText.length > SUMMARY_MAX_CHARS;

	if (!tooManyLines && !tooManyChars) {
		return { summary: fullText, fullText, truncated: false };
	}

	let preview = tooManyLines
		? lines.slice(0, SUMMARY_MAX_LINES).join("\n")
		: fullText;
	if (preview.length > SUMMARY_MAX_CHARS) {
		preview = preview.slice(0, SUMMARY_MAX_CHARS).trimEnd();
	}

	return {
		summary: `${preview}…`,
		fullText,
		truncated: true,
	};
}

function pickNestedString(
	toolInput: Record<string, unknown> | undefined,
	keys: readonly string[],
): string | undefined {
	if (!toolInput) return undefined;

	const containers: Record<string, unknown>[] = [];
	const meta = isRecord(toolInput["metadata"])
		? toolInput["metadata"]
		: undefined;
	if (meta) {
		containers.push(meta);
		for (const nestedKey of ["input", "arguments", "args"]) {
			const nested = meta[nestedKey];
			if (isRecord(nested)) containers.push(nested);
		}
	}
	containers.push(toolInput);
	for (const nestedKey of ["input", "arguments", "args"]) {
		const nested = toolInput[nestedKey];
		if (isRecord(nested)) containers.push(nested);
	}

	for (const container of containers) {
		for (const key of keys) {
			const val = container[key];
			if (typeof val === "string" && val.trim().length > 0) {
				return val.trim();
			}
		}
	}

	if (Array.isArray(toolInput["patterns"])) {
		for (const p of toolInput["patterns"]) {
			if (typeof p === "string" && p.trim().length > 0 && p.trim() !== "*") {
				return p.trim();
			}
		}
	}

	return undefined;
}

function extractDisplayHostname(rawUrl: string): string {
	try {
		const parsed = new URL(rawUrl);
		if (parsed.hostname) return parsed.hostname.toLowerCase();
	} catch {
		// Fall back to raw value if not a full URL (e.g. hostname pattern)
	}
	return rawUrl;
}

function formatPrivateMullvadDetails(
	toolName: string,
	toolInput: Record<string, unknown> | undefined,
): FormattedPermissionDetails {
	const normalized = toolName.trim().toLowerCase();

	if (normalized === PRIVATE_MULLVAD_SEARCH_TOOL) {
		const query = pickNestedString(toolInput, ["query", "q"]);
		const headline = query
			? `Mullvad Web Search: ${query}`
			: "Mullvad Web Search";
		return {
			...buildSummary(headline),
			viaMullvadVpn: true,
			badge: PRIVATE_MULLVAD_BADGE,
		};
	}

	if (normalized === PRIVATE_MULLVAD_FETCH_TOOL) {
		const rawUrl = pickNestedString(toolInput, ["url", "href", "uri"]);
		const hostname = rawUrl ? extractDisplayHostname(rawUrl) : undefined;
		const headline = hostname
			? `Mullvad Web Fetch: ${hostname}`
			: "Mullvad Web Fetch";
		const fullText =
			rawUrl && hostname && rawUrl !== hostname
				? `${headline}\n${rawUrl}`
				: headline;
		return {
			...buildSummary(fullText),
			viaMullvadVpn: true,
			badge: PRIVATE_MULLVAD_BADGE,
		};
	}

	return {
		...buildSummary(toolName),
		viaMullvadVpn: true,
		badge: PRIVATE_MULLVAD_BADGE,
	};
}

/**
 * Format permission request details for display.
 * Supports Private Conduit Mullvad MCP tools, OpenCode v2 `{ patterns, metadata }`
 * payloads, and legacy v1 flat tool inputs without silently clipping `fullText`.
 */
export function formatPermissionDetails(
	toolName: string,
	toolInput: Record<string, unknown> | undefined,
): FormattedPermissionDetails {
	if (isPrivateMullvadTool(toolName)) {
		return formatPrivateMullvadDetails(toolName, toolInput);
	}

	if (!toolInput) {
		return { summary: "", fullText: "", truncated: false };
	}

	const isV2Shape =
		("patterns" in toolInput && Array.isArray(toolInput["patterns"])) ||
		("metadata" in toolInput && isRecord(toolInput["metadata"]));

	if (isV2Shape) {
		const sections: string[] = [];
		const shownValues = new Set<string>();
		const metadata = isRecord(toolInput["metadata"])
			? toolInput["metadata"]
			: undefined;
		const patterns = Array.isArray(toolInput["patterns"])
			? toolInput["patterns"].filter(
					(p): p is string => typeof p === "string" && p.length > 0,
				)
			: [];

		if (metadata) {
			const consumedKeys = new Set<string>();

			const cmd = metadata["command"] ?? metadata["cmd"];
			if (typeof cmd === "string" && cmd.length > 0) {
				sections.push(cmd);
				shownValues.add(cmd);
				consumedKeys.add("command");
				consumedKeys.add("cmd");
			}

			const path =
				metadata["filePath"] ??
				metadata["filepath"] ??
				metadata["file_path"] ??
				metadata["path"] ??
				metadata["file"];
			if (typeof path === "string" && path.length > 0) {
				if (!shownValues.has(path)) {
					sections.push(path);
					shownValues.add(path);
				}
				consumedKeys.add("filePath");
				consumedKeys.add("filepath");
				consumedKeys.add("file_path");
				consumedKeys.add("path");
				consumedKeys.add("file");
			}

			for (const [k, v] of Object.entries(metadata)) {
				if (consumedKeys.has(k) || v === undefined || v === null) continue;
				const rendered = formatScalar(v);
				if (rendered === "") continue;
				sections.push(`${k}: ${rendered}`);
			}
		}

		const remainingPatterns = patterns.filter((p) => !shownValues.has(p));
		if (remainingPatterns.length > 0) {
			if (sections.length === 0) {
				sections.push(remainingPatterns.join("\n"));
			} else {
				sections.push(`patterns: ${remainingPatterns.join(", ")}`);
			}
		}

		// Preserve any unexpected top-level keys alongside v2 fields
		for (const [k, v] of Object.entries(toolInput)) {
			if (k === "patterns" || k === "metadata") continue;
			if (v === undefined || v === null) continue;
			sections.push(`${k}: ${formatScalar(v)}`);
		}

		return buildSummary(sections.join("\n"));
	}

	// Legacy v1 flat tool input shape
	const lower = toolName.toLowerCase();
	if (lower === "bash" || lower === "command") {
		const cmd = toolInput["command"] ?? toolInput["cmd"] ?? toolInput["input"];
		if (typeof cmd === "string" && cmd.length > 0) {
			const extras = Object.entries(toolInput)
				.filter(
					([k, v]) =>
						k !== "command" &&
						k !== "cmd" &&
						k !== "input" &&
						v !== undefined &&
						v !== null,
				)
				.map(([k, v]) => `${k}: ${formatScalar(v)}`);
			const fullText = extras.length > 0 ? `${cmd}\n${extras.join("\n")}` : cmd;
			return buildSummary(fullText);
		}
	}

	if (lower === "edit" || lower === "write" || lower === "read") {
		const path =
			toolInput["file_path"] ??
			toolInput["filePath"] ??
			toolInput["path"] ??
			toolInput["file"];
		if (typeof path === "string" && path.length > 0) {
			const extras = Object.entries(toolInput)
				.filter(
					([k, v]) =>
						k !== "file_path" &&
						k !== "filePath" &&
						k !== "path" &&
						k !== "file" &&
						v !== undefined &&
						v !== null,
				)
				.map(([k, v]) => `${k}: ${formatScalar(v)}`);
			const fullText =
				extras.length > 0 ? `${path}\n${extras.join("\n")}` : path;
			return buildSummary(fullText);
		}
	}

	const entries = Object.entries(toolInput).filter(
		([_, v]) => v !== undefined && v !== null,
	);
	if (entries.length === 0) {
		return { summary: "", fullText: "", truncated: false };
	}

	const fullText = entries
		.map(([k, v]) => `${k}: ${formatScalar(v)}`)
		.join("\n");
	return buildSummary(fullText);
}

// ─── Risk Assessment Rules ──────────────────────────────────────────────────

const DESTRUCTIVE_PATTERNS: RegExp[] = [
	/\brm\s+-[a-zA-Z]*r[a-zA-Z]*f/,
	/\brm\s+-[a-zA-Z]*f[a-zA-Z]*r/,
	/\bgit\s+reset\s+--hard\b/,
	/\bgit\s+clean\s+-[a-zA-Z]*f/,
	/\bchmod\s+-R\s+777\b/,
	/\bmkfs\b/,
	/\bdd\s+if=/,
	/>\s*\/dev\//,
	/\bsudo\b/,
];

const NETWORK_TRANSFER_PATTERNS: RegExp[] = [
	/\b(curl|wget|nc|ncat|ssh|scp|rsync|sftp)\b/,
	/\bgit\s+push\b/,
	/\bnpm\s+publish\b/,
	/\bpnpm\s+publish\b/,
];

const SENSITIVE_PATH_PATTERNS: RegExp[] = [
	/(?:^|[\s/"'\\@<])\.ssh(?=$|[\s/"'\\:])/,
	/(?:^|[\s/"'\\@<])\.aws(?=$|[\s/"'\\:])/,
	/(?:^|[\s/"'\\@<])\.gnupg(?=$|[\s/"'\\:])/,
	/(?:^|[\s/"'\\@<])\.kube(?=$|[\s/"'\\:])/,
	/\.pem(?=$|[\s/"':,])/,
	/\.key(?=$|[\s/"':,])/,
	/\bid_rsa\b/,
	/\bid_ed25519\b/,
	/(?:^|[\s"'=@<])\/etc\//,
	/(?:^|[\s"'=@<])\/root\//,
	/(?:^|[\s"'=/@<])\.\.\//,
];

const ENV_TOKEN_RE =
	/(?:^|[\s/"'=\\@<])(\.env(?:\.[a-zA-Z0-9_-]+)?)(?=$|[\s/"':,\\])/gi;
const SAFE_ENV_SUFFIXES = new Set([".env.example", ".env.sample"]);

function hasSensitiveEnvReference(text: string): boolean {
	ENV_TOKEN_RE.lastIndex = 0;
	let match = ENV_TOKEN_RE.exec(text);
	while (match !== null) {
		const token = match[1]?.toLowerCase() ?? "";
		if (token && !SAFE_ENV_SUFFIXES.has(token)) {
			return true;
		}
		match = ENV_TOKEN_RE.exec(text);
	}
	return false;
}

function collectStrings(value: unknown, out: string[], depth = 0): void {
	if (depth > 6 || value === undefined || value === null) return;
	if (typeof value === "string") {
		if (value.length > 0) out.push(value);
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) {
			collectStrings(item, out, depth + 1);
		}
		return;
	}
	if (isRecord(value)) {
		for (const v of Object.values(value)) {
			collectStrings(v, out, depth + 1);
		}
	}
}

function safeDecodePreview(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value.replace(/%(?:[0-9A-Fa-f]{2})+/g, (seq) => {
			try {
				return decodeURIComponent(seq);
			} catch {
				return seq;
			}
		});
	}
}

function hasSecretInStrings(strings: readonly string[]): boolean {
	const combined = strings.join("\n");
	if (scanTextForSecrets(combined, "Permission Preview").length > 0) {
		return true;
	}
	for (const raw of strings) {
		const decoded = safeDecodePreview(raw);
		if (
			decoded !== raw &&
			scanTextForSecrets(decoded, "Permission Preview").length > 0
		) {
			return true;
		}
		if (raw.includes("?")) {
			try {
				const parsed = new URL(raw);
				const lines: string[] = [];
				for (const [k, v] of parsed.searchParams.entries()) {
					lines.push(`${k}=${v}`);
					const dv = safeDecodePreview(v);
					if (dv !== v) lines.push(`${k}=${dv}`);
				}
				if (
					lines.length > 0 &&
					scanTextForSecrets(lines.join("\n"), "Permission Preview").length > 0
				) {
					return true;
				}
			} catch {
				// Ignore non-URL strings
			}
		}
	}
	return false;
}

function isWildcardPattern(pattern: string): boolean {
	const trimmed = pattern.trim();
	return trimmed === "*" || trimmed === "**";
}

function isMullvadWildcardPattern(pattern: string): boolean {
	const trimmed = pattern.trim();
	return trimmed === "*" || trimmed === "**" || trimmed.includes("*");
}

/**
 * Assess whether a permission request carries elevated security risk.
 */
export function assessPermissionRisk(
	toolName: string,
	toolInput: Record<string, unknown> | undefined,
	alwaysPatterns?: string[],
): PermissionRiskAssessment {
	const isMullvad = isPrivateMullvadTool(toolName);
	const strings: string[] = [];
	if (toolName) strings.push(toolName);
	collectStrings(toolInput, strings);
	if (alwaysPatterns) {
		for (const p of alwaysPatterns) {
			if (typeof p === "string" && p.length > 0) strings.push(p);
		}
	}

	const combined = strings.join("\n");
	const reasons: string[] = [];

	if (DESTRUCTIVE_PATTERNS.some((re) => re.test(combined))) {
		reasons.push("Destructive command");
	}

	if (NETWORK_TRANSFER_PATTERNS.some((re) => re.test(combined))) {
		reasons.push("Network / external transfer");
	}

	if (
		hasSensitiveEnvReference(combined) ||
		SENSITIVE_PATH_PATTERNS.some((re) => re.test(combined))
	) {
		reasons.push("Sensitive or out-of-repo path");
	}

	if (hasSecretInStrings(strings)) {
		reasons.push("Potential secret in request");
	}

	const candidatePatterns: string[] = [];
	if (alwaysPatterns) candidatePatterns.push(...alwaysPatterns);
	if (toolInput && Array.isArray(toolInput["patterns"])) {
		for (const p of toolInput["patterns"]) {
			if (typeof p === "string") candidatePatterns.push(p);
		}
	}
	if (
		candidatePatterns.some(
			isMullvad ? isMullvadWildcardPattern : isWildcardPattern,
		)
	) {
		reasons.push("Wildcard approval (*)");
	}

	return {
		level: reasons.length > 0 ? "high" : "normal",
		reasons,
		...(isMullvad && {
			viaMullvadVpn: true,
			badge: PRIVATE_MULLVAD_BADGE,
		}),
	};
}
