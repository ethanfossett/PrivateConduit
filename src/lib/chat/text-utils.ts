// Shared lexical, stop-word, IDF, XML-escaping, and boundary-truncation helpers
// for Chat context recall, PDF page selection, and prompt framing.

export const STOP_WORDS = new Set([
	"about",
	"after",
	"again",
	"against",
	"all",
	"also",
	"and",
	"another",
	"any",
	"are",
	"because",
	"been",
	"before",
	"being",
	"between",
	"both",
	"but",
	"can",
	"could",
	"did",
	"does",
	"doing",
	"done",
	"down",
	"during",
	"each",
	"few",
	"first",
	"for",
	"from",
	"further",
	"get",
	"got",
	"had",
	"has",
	"have",
	"having",
	"her",
	"here",
	"hers",
	"him",
	"his",
	"how",
	"into",
	"its",
	"just",
	"let",
	"like",
	"make",
	"many",
	"may",
	"more",
	"most",
	"much",
	"must",
	"new",
	"not",
	"now",
	"off",
	"old",
	"once",
	"one",
	"only",
	"other",
	"our",
	"ours",
	"out",
	"over",
	"own",
	"put",
	"same",
	"say",
	"see",
	"she",
	"should",
	"some",
	"such",
	"than",
	"that",
	"the",
	"their",
	"theirs",
	"them",
	"then",
	"there",
	"these",
	"they",
	"this",
	"those",
	"through",
	"too",
	"two",
	"under",
	"until",
	"use",
	"used",
	"using",
	"very",
	"want",
	"was",
	"way",
	"were",
	"what",
	"when",
	"where",
	"which",
	"while",
	"who",
	"whom",
	"why",
	"will",
	"with",
	"would",
	"you",
	"your",
	"yours",
]);

export const SHORT_TECH_TOKENS = new Set([
	"acl",
	"aes",
	"ai",
	"api",
	"app",
	"apr",
	"apt",
	"arg",
	"ast",
	"b64",
	"bin",
	"bug",
	"c1",
	"c2",
	"c3",
	"c4",
	"cd",
	"cdn",
	"cfg",
	"ci",
	"cli",
	"col",
	"cpu",
	"crc",
	"csp",
	"css",
	"db",
	"dev",
	"dir",
	"dns",
	"doc",
	"dom",
	"dos",
	"env",
	"eof",
	"err",
	"fee",
	"fix",
	"gc",
	"git",
	"gpu",
	"h1",
	"hex",
	"ice",
	"id",
	"ide",
	"io",
	"ip",
	"ir",
	"js",
	"jwt",
	"k8s",
	"key",
	"kpi",
	"kv",
	"lan",
	"llm",
	"log",
	"m1",
	"m2",
	"mac",
	"mcp",
	"mfa",
	"ml",
	"nat",
	"net",
	"nix",
	"npm",
	"ocr",
	"ok",
	"oom",
	"ops",
	"opt",
	"os",
	"otp",
	"p0",
	"p1",
	"p2",
	"pdf",
	"pem",
	"pin",
	"pr",
	"pty",
	"qa",
	"rag",
	"ram",
	"rce",
	"ref",
	"roi",
	"row",
	"rpc",
	"rsa",
	"rtc",
	"rtt",
	"s3",
	"sdk",
	"sdp",
	"sec",
	"sha",
	"sla",
	"slo",
	"sql",
	"sse",
	"ssh",
	"stt",
	"sys",
	"tab",
	"tag",
	"tax",
	"tcp",
	"tls",
	"tot",
	"ts",
	"ttl",
	"tts",
	"tty",
	"udp",
	"ui",
	"uri",
	"url",
	"utf",
	"ux",
	"v1",
	"v2",
	"v3",
	"vat",
	"vpn",
	"wan",
	"ws",
	"xml",
	"xss",
	"yml",
]);

const TOKEN_RE = /[\p{L}\p{N}][\p{L}\p{N}_-]{1,}/gu;
const ALL_CAPS_SHORT_RE = /^[A-Z]{2,3}$/;
const HAS_DIGIT_RE = /\d/;

export function extractSearchTerms(
	text: string,
	maxChars = 24_000,
): Set<string> {
	const result = new Set<string>();
	const slice = text.slice(0, maxChars);
	const matches = slice.match(TOKEN_RE);
	if (!matches) return result;
	for (const raw of matches) {
		const lower = raw.toLowerCase();
		if (STOP_WORDS.has(lower)) continue;
		if (lower.length >= 4) {
			result.add(lower);
		} else if (
			SHORT_TECH_TOKENS.has(lower) ||
			HAS_DIGIT_RE.test(lower) ||
			ALL_CAPS_SHORT_RE.test(raw)
		) {
			result.add(lower);
		}
	}
	return result;
}

export const TRUNCATION_SUFFIX = "… [truncated]";

/**
 * Truncate text to at most `maxChars` characters, snapping backward to a
 * line or word boundary and appending `… [truncated]` when shortened.
 */
export function truncateAtBoundary(
	text: string,
	maxChars: number,
): { text: string; truncated: boolean } {
	if (text.length <= maxChars) {
		return { text, truncated: false };
	}
	if (maxChars <= TRUNCATION_SUFFIX.length) {
		return {
			text: text.slice(0, Math.max(0, maxChars)),
			truncated: true,
		};
	}
	const bodyLimit = maxChars - TRUNCATION_SUFFIX.length;
	const candidate = text.slice(0, bodyLimit);
	const minSnap = Math.floor(bodyLimit * 0.72);
	const lastNewline = candidate.lastIndexOf("\n");
	const lastSpace = candidate.lastIndexOf(" ");
	const cut =
		lastNewline >= minSnap
			? lastNewline
			: lastSpace >= minSnap
				? lastSpace
				: bodyLimit;
	const snapped = candidate.slice(0, cut).trimEnd();
	return {
		text: `${snapped || candidate.trimEnd()}${TRUNCATION_SUFFIX}`,
		truncated: true,
	};
}

/**
 * Truncate text to fit within `maxBytes` UTF-8 bytes at a word/line boundary.
 */
export function truncateToByteLimit(
	text: string,
	maxBytes: number,
): { text: string; truncated: boolean } {
	if (Buffer.byteLength(text) <= maxBytes) {
		return { text, truncated: false };
	}
	// Binary search character limit that fits within maxBytes
	let lo = 0;
	let hi = text.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		const candidate = truncateAtBoundary(text, mid);
		if (Buffer.byteLength(candidate.text) <= maxBytes) {
			lo = mid;
		} else {
			hi = mid - 1;
		}
	}
	return truncateAtBoundary(text, lo);
}

/** Escape attribute values for untrusted XML wrapper tags. */
export function escapeXmlAttr(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/"/g, "&quot;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/[\r\n]+/g, " ");
}

/**
 * Neutralize closing tags matching `</tagName` (case-insensitive, with optional
 * whitespace) inside untrusted payloads so external text cannot break out of
 * structural XML delimiters.
 */
export function escapeXmlClosingTag(text: string, tagName: string): string {
	const pattern = new RegExp(`</\\s*${tagName}(?=[\\s>/]|$)`, "gi");
	return text.replace(pattern, `&lt;/${tagName}`);
}
