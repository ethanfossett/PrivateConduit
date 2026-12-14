import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	canonicalizePublicHttpsUrl,
	createConfiguredMullvadSearch,
	DEFAULT_HEALTH_TTL_MS,
	MullvadSearchError,
	MullvadSearchService,
	ResearchSecretError,
	resolveMullvadSearchConfig,
	scanResearchOutboundSecrets,
} from "../../../src/lib/privacy/mullvad-search.js";

const VALID_TOKEN = "a".repeat(64);
const VALID_TOKEN_2 = "b".repeat(64);
const VALID_URL = "http://127.0.0.1:8754/";
const VALID_URL_2 = "http://127.0.0.1:8759/";
const FAKE_ANTHROPIC_KEY = "sk-ant-api03-1234567890abcdef1234567890";

function jsonResponse(body: unknown, ok = true, status = 200): Response {
	return {
		ok,
		status,
		json: async () => body,
	} as Response;
}

describe("canonicalizePublicHttpsUrl", () => {
	it("accepts valid public HTTPS URLs on default or explicit port 443", () => {
		expect(canonicalizePublicHttpsUrl("https://Example.ORG/docs?q=1")).toBe(
			"https://example.org/docs?q=1",
		);
		expect(canonicalizePublicHttpsUrl("https://docs.svelte.dev:443/kit")).toBe(
			"https://docs.svelte.dev/kit",
		);
	});

	it("rejects non-HTTPS schemes, userinfo, non-443 ports, control chars, IP literals, and private/Tailnet suffixes", () => {
		const rejected = [
			"",
			"http://example.org/",
			"file:///etc/passwd",
			"javascript:alert(1)",
			"https://user@example.org/",
			"https://user:pass@example.org/",
			"https://example.org:8443/",
			"https://example.org:0443/",
			"https://example.org:/",
			"https://example.org/with space",
			"https://example.org/line\nbreak",
			"https://example.org\\@www.example.com/",
			"https://127.0.0.1/",
			"https://10.0.0.1/",
			"https://169.254.169.254/latest/meta-data/",
			"https://93.184.216.34/",
			"https://[::1]/",
			"https://[2001:db8::1]/",
			"https://localhost/",
			"https://app.localhost/",
			"https://printer.local/",
			"https://service.internal/",
			"https://router.home/",
			"https://dev.test/",
			"https://bad.invalid/",
			"https://hidden.onion/",
			"https://host.example.ts.net/",
			"https://HOST.EXAMPLE.TS.NET/api",
			`https://example.org/${"a".repeat(2050)}`,
		];
		for (const url of rejected) {
			expect(
				() => canonicalizePublicHttpsUrl(url),
				`expected rejection for ${url}`,
			).toThrow(MullvadSearchError);
		}
	});
});

describe("scanResearchOutboundSecrets", () => {
	it("allows benign queries and URLs", () => {
		expect(() =>
			scanResearchOutboundSecrets(
				"svelte 5 runes effect cleanup docs",
				"Research Query",
			),
		).not.toThrow();
		expect(() =>
			scanResearchOutboundSecrets(
				"https://svelte.dev/docs/svelte/$effect?ref=nav",
				"Research URL",
			),
		).not.toThrow();
	});

	it("blocks raw, URL-encoded, double-encoded, and query-param secrets with masked previews", () => {
		const encodedKey = encodeURIComponent(FAKE_ANTHROPIC_KEY);
		const doubleEncodedKey = encodeURIComponent(encodedKey);
		const inputs = [
			`how to fix ${FAKE_ANTHROPIC_KEY} error`,
			`https://example.org/search?q=${encodedKey}`,
			`https://example.org/search?q=${doubleEncodedKey}`,
			"https://example.org/api?api_key=real_prod_secret_987654321",
			"OPENAI_API_KEY%3Dmy_real_secret_token_987654",
		];

		for (const input of inputs) {
			let caught: unknown;
			try {
				scanResearchOutboundSecrets(input, "Research Query");
			} catch (err) {
				caught = err;
			}
			expect(caught, `expected secret block for ${input}`).toBeInstanceOf(
				ResearchSecretError,
			);
			const err = caught as ResearchSecretError;
			expect(err.status).toBe(422);
			expect(err.code).toBe("SECRET_DETECTED");
			expect(err.matches.length).toBeGreaterThan(0);
			// Raw secret must never appear in error message or masked previews
			expect(err.message).not.toContain(FAKE_ANTHROPIC_KEY);
			expect(err.message).not.toContain("real_prod_secret_987654321");
			for (const match of err.matches) {
				expect(match.maskedPreview).not.toContain(FAKE_ANTHROPIC_KEY);
				expect(match.maskedPreview).not.toContain("real_prod_secret_987654321");
			}
		}
	});

	it("permits explicit allowSecretsOnce override", () => {
		expect(() =>
			scanResearchOutboundSecrets(FAKE_ANTHROPIC_KEY, "Research Query", {
				allowSecretsOnce: true,
			}),
		).not.toThrow();
	});
});

describe("resolveMullvadSearchConfig", () => {
	it("prefers CONDUIT_MULLVAD_SEARCH_* and falls back to CONDUIT_CHAT_SEARCH_*", () => {
		expect(resolveMullvadSearchConfig({})).toBeUndefined();

		expect(
			resolveMullvadSearchConfig({
				CONDUIT_CHAT_SEARCH_URL: VALID_URL,
				CONDUIT_CHAT_SEARCH_TOKEN: VALID_TOKEN,
			}),
		).toEqual({ origin: "http://127.0.0.1:8754", token: VALID_TOKEN });

		expect(
			resolveMullvadSearchConfig({
				CONDUIT_MULLVAD_SEARCH_URL: VALID_URL_2,
				CONDUIT_MULLVAD_SEARCH_TOKEN: VALID_TOKEN_2,
				CONDUIT_CHAT_SEARCH_URL: VALID_URL,
				CONDUIT_CHAT_SEARCH_TOKEN: VALID_TOKEN,
			}),
		).toEqual({ origin: "http://127.0.0.1:8759", token: VALID_TOKEN_2 });

		// Rejects non-loopback or bad token
		expect(
			resolveMullvadSearchConfig({
				CONDUIT_MULLVAD_SEARCH_URL: "http://localhost:8754/",
				CONDUIT_MULLVAD_SEARCH_TOKEN: VALID_TOKEN,
			}),
		).toBeUndefined();
	});
});

describe("MullvadSearchService", () => {
	beforeEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	});

	it("returns unconfigured posture when constructed without a backend", async () => {
		const svc = new MullvadSearchService();
		expect(svc.configured).toBe(false);
		expect(svc.getCachedHealthStatus()).toMatchObject({
			configured: false,
			status: "unconfigured",
			ttlMs: DEFAULT_HEALTH_TTL_MS,
		});
		expect(await svc.getHealthStatus()).toMatchObject({
			configured: false,
			status: "unconfigured",
		});
		await expect(svc.search("code:app:s1", "hello")).rejects.toMatchObject({
			status: 503,
			code: "MULLVAD_UNAVAILABLE",
		});
	});

	it("caches health probes for 15s with single-flight deduplication and immediately invalidates to blocked on live errors", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));

		let resolveProbe!: (ok: boolean) => void;
		const verifyMullvad = vi.fn(
			() =>
				new Promise<boolean>((resolve) => {
					resolveProbe = resolve;
				}),
		);
		const lookup = vi.fn(async () => [
			{ url: "https://example.org/a", title: "A", snippet: "s" },
		]);
		const readPage = vi.fn(async () => "excerpt");

		const svc = new MullvadSearchService({
			backend: { lookup, readPage, verifyMullvad },
		});

		// Before first probe, cached snapshot fails closed to blocked
		expect(svc.getCachedHealthStatus()).toMatchObject({
			configured: true,
			status: "blocked",
			errorCode: "unverified",
		});

		// Concurrent getHealthStatus calls coalesce into a single worker probe
		const p1 = svc.getHealthStatus();
		const p2 = svc.getHealthStatus();
		expect(verifyMullvad).toHaveBeenCalledTimes(1);
		resolveProbe(true);
		const [h1, h2] = await Promise.all([p1, p2]);
		expect(h1.status).toBe("verified");
		expect(h2.status).toBe("verified");
		expect(svc.getCachedHealthStatus().status).toBe("verified");

		// Within 15s TTL, returns cached verified posture without calling worker
		await vi.advanceTimersByTimeAsync(10_000);
		expect((await svc.getHealthStatus()).status).toBe("verified");
		expect(verifyMullvad).toHaveBeenCalledTimes(1);

		// Live /search 503 failure IMMEDIATELY flips cached status to blocked
		lookup.mockRejectedValueOnce(
			new MullvadSearchError(503, "exit_unverified", "Search unavailable."),
		);
		await expect(svc.search("code:p:s1", "docs")).rejects.toThrow();
		expect(svc.getCachedHealthStatus()).toMatchObject({
			configured: true,
			status: "blocked",
			errorCode: "exit_unverified",
		});
		expect(await svc.getHealthStatus()).toMatchObject({
			configured: true,
			status: "blocked",
			errorCode: "exit_unverified",
		});
		// Did not re-probe because invalidated entry is within TTL
		expect(verifyMullvad).toHaveBeenCalledTimes(1);

		// force: true bypasses TTL cache and re-verifies
		verifyMullvad.mockResolvedValueOnce(true);
		const forced = await svc.getHealthStatus({ force: true });
		expect(forced.status).toBe("verified");
		expect(verifyMullvad).toHaveBeenCalledTimes(2);

		// Live /read network failure also immediately flips cached status to blocked
		const searchRes = await svc.search("code:p:s1", "docs");
		readPage.mockRejectedValueOnce(new Error("ECONNREFUSED"));
		await expect(
			svc.readSource("code:p:s1", searchRes.id, 0),
		).rejects.toThrow();
		expect(svc.getCachedHealthStatus()).toMatchObject({
			configured: true,
			status: "blocked",
			errorCode: "network_error",
		});

		// After TTL expires, next call re-probes worker
		await vi.advanceTimersByTimeAsync(15_001);
		verifyMullvad.mockResolvedValueOnce(false);
		const expiredProbe = await svc.getHealthStatus();
		expect(expiredProbe.status).toBe("blocked");
		expect(verifyMullvad).toHaveBeenCalledTimes(3);
	});

	it("enforces stale-read URL guard (M13), 60-entry eviction, and atomic consume()", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));

		let releaseRead!: (text: string) => void;
		const pendingRead = new Promise<string>((resolve) => {
			releaseRead = resolve;
		});
		const lookup = vi.fn(async (q: string) => [
			{ url: `https://example.org/${q}-0`, title: `${q} 0`, snippet: "snip0" },
			{ url: `https://example.org/${q}-1`, title: `${q} 1`, snippet: "snip1" },
		]);
		const readPage = vi.fn(async () => pendingRead);
		const svc = new MullvadSearchService({ backend: { lookup, readPage } });

		// Stale read superseded by newer search in same scope
		const first = await svc.search("code:app:s1", "old");
		const inFlight = svc.readSource("code:app:s1", first.id, 0);
		const second = await svc.search("code:app:s1", "new");
		releaseRead("stale content");
		expect(await inFlight).toBeUndefined();
		expect(first.sources[0]?.excerpt).toBeUndefined();
		expect(second.sources[0]?.excerpt).toBeUndefined();

		// Populate excerpt on source 1 and consume only index [1]
		readPage.mockResolvedValueOnce("Fresh excerpt for source 1");
		const updated = await svc.readSource("code:app:s1", second.id, 1);
		expect(updated?.sources[1]?.excerpt).toBe("Fresh excerpt for source 1");

		// Invalid source indices rejected without consuming entry
		expect(() => svc.consume("code:app:s1", second.id, [])).toThrow(
			MullvadSearchError,
		);
		expect(() => svc.consume("code:app:s1", second.id, [9])).toThrow(
			MullvadSearchError,
		);

		const consumed = svc.consume("code:app:s1", second.id, [1, 1]);
		expect(consumed.sources).toHaveLength(1);
		expect(consumed.sources[0]?.url).toBe("https://example.org/new-1");
		expect(consumed.formattedMarkdown).toContain(
			"Untrusted web research excerpts retrieved via Mullvad",
		);
		expect(consumed.formattedMarkdown).toContain("Fresh excerpt for source 1");

		// Second consume throws 409 RESEARCH_EXPIRED
		expect(() => svc.consume("code:app:s1", second.id)).toThrow(
			expect.objectContaining({ status: 409, code: "RESEARCH_EXPIRED" }),
		);

		// Capacity cap: 60 entries (61st evicts oldest)
		const ids: Array<{ scope: string; id: string }> = [];
		for (let i = 0; i < 61; i++) {
			const scope = `code:app:s-${i}`;
			const res = await svc.search(scope, `q${i}`);
			ids.push({ scope, id: res.id });
		}
		expect(svc.get(ids[0]?.scope ?? "", ids[0]?.id ?? "")).toBeUndefined();
		expect(svc.get(ids[1]?.scope ?? "", ids[1]?.id ?? "")).toBeDefined();
		expect(svc.get(ids[60]?.scope ?? "", ids[60]?.id ?? "")).toBeDefined();
		svc.clearAll();
	});

	it("supports stateless searchDirect() and readDirect() with secret scanning, URL validation, and max_chars", async () => {
		vi.stubEnv("CONDUIT_MULLVAD_SEARCH_URL", VALID_URL);
		vi.stubEnv("CONDUIT_MULLVAD_SEARCH_TOKEN", VALID_TOKEN);

		const fetchMock = vi.fn<typeof fetch>();
		vi.stubGlobal("fetch", fetchMock);

		const svc = createConfiguredMullvadSearch();
		expect(svc).toBeDefined();
		if (!svc) throw new Error("expected configured service");

		// Secret blocked before hitting worker
		await expect(svc.searchDirect(FAKE_ANTHROPIC_KEY)).rejects.toBeInstanceOf(
			ResearchSecretError,
		);
		await expect(
			svc.readDirect(
				`https://example.org/?q=${encodeURIComponent(FAKE_ANTHROPIC_KEY)}`,
			),
		).rejects.toBeInstanceOf(ResearchSecretError);
		await expect(
			svc.readDirect("https://node.example.ts.net/secret"),
		).rejects.toThrow(MullvadSearchError);
		expect(fetchMock).not.toHaveBeenCalled();

		// searchDirect filters out invalid/private URLs and clamps maxResults
		fetchMock.mockResolvedValueOnce(
			jsonResponse({
				sources: [
					{ url: "https://example.org/1", title: "One", snippet: "s1" },
					{
						url: "https://box.example.ts.net/2",
						title: "Tailnet",
						snippet: "s2",
					},
					{ url: "https://example.org/3", title: "Three", snippet: "s3" },
				],
			}),
		);
		const directSources = await svc.searchDirect("typescript generics", {
			maxResults: 1,
		});
		expect(directSources).toEqual([
			{ url: "https://example.org/1", title: "One", snippet: "s1" },
		]);

		// readDirect sends clamped max_chars to worker POST /read
		fetchMock.mockResolvedValueOnce(
			jsonResponse({ excerpt: "C".repeat(5500) }),
		);
		const excerpt = await svc.readDirect("https://example.org/1", {
			maxChars: 5000,
		});
		expect(excerpt).toHaveLength(5000);
		const readCall = fetchMock.mock.calls[1];
		expect(readCall?.[1]?.body).toBe(
			JSON.stringify({ url: "https://example.org/1", max_chars: 5000 }),
		);
	});
});
