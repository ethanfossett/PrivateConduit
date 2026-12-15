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

	it("classifies all diagnostic codes (verified, relay_unreachable, auth_mismatch, exit_unverified, search_backend_failed) and provider", async () => {
		vi.stubEnv("CONDUIT_MULLVAD_SEARCH_URL", VALID_URL);
		vi.stubEnv("CONDUIT_MULLVAD_SEARCH_TOKEN", VALID_TOKEN);

		const fetchMock = vi.fn<typeof fetch>();
		vi.stubGlobal("fetch", fetchMock);

		const svc = createConfiguredMullvadSearch();
		if (!svc) throw new Error("expected configured service");

		// 1. Verified with provider searxng
		fetchMock.mockResolvedValueOnce(
			jsonResponse({ mullvad: true, provider: "searxng" }, true, 200),
		);
		expect(await svc.getHealthStatus({ force: true })).toMatchObject({
			configured: true,
			status: "verified",
			provider: "searxng",
			diagnosticCode: "verified",
		});

		// 2. Network/ECONNREFUSED -> relay_unreachable
		fetchMock.mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
		expect(await svc.getHealthStatus({ force: true })).toMatchObject({
			configured: true,
			status: "blocked",
			diagnosticCode: "relay_unreachable",
			errorCode: "relay_unreachable",
		});

		// 3. HTTP 401 -> auth_mismatch
		fetchMock.mockResolvedValueOnce(jsonResponse({}, false, 401));
		expect(await svc.getHealthStatus({ force: true })).toMatchObject({
			configured: true,
			status: "blocked",
			diagnosticCode: "auth_mismatch",
			errorCode: "auth_mismatch",
		});

		// 4. HTTP 503 stage=exit_check -> exit_unverified
		fetchMock.mockResolvedValueOnce(
			jsonResponse(
				{
					code: "exit_unverified",
					stage: "exit_check",
					provider: "searxng",
				},
				false,
				503,
			),
		);
		expect(await svc.getHealthStatus({ force: true })).toMatchObject({
			configured: true,
			status: "blocked",
			provider: "searxng",
			diagnosticCode: "exit_unverified",
			errorCode: "exit_unverified",
		});

		// 5. HTTP 503 stage=searxng_search -> search_backend_failed
		fetchMock.mockResolvedValueOnce(
			jsonResponse(
				{
					code: "proxy_connect_error",
					stage: "searxng_search",
					provider: "searxng",
				},
				false,
				503,
			),
		);
		expect(
			await svc.getHealthStatus({ force: true, checkBackend: true }),
		).toMatchObject({
			configured: true,
			status: "blocked",
			provider: "searxng",
			diagnosticCode: "search_backend_failed",
			errorCode: "search_backend_failed",
		});

		// 6. HTTP 503 stage=brave_search -> search_backend_failed
		fetchMock.mockResolvedValueOnce(
			jsonResponse(
				{
					code: "auth_failed",
					stage: "brave_search",
					provider: "brave",
				},
				false,
				503,
			),
		);
		expect(
			await svc.getHealthStatus({ force: true, checkBackend: true }),
		).toMatchObject({
			configured: true,
			status: "blocked",
			provider: "brave",
			diagnosticCode: "search_backend_failed",
			errorCode: "search_backend_failed",
		});
	});

	it("enforces verifyNow() 5s cooldown, 10/min sliding window, and single-flight coalescing", async () => {
		let fakeNow = 1_000_000;
		let resolveInFlight!: (res: { verified: boolean }) => void;
		const verifyStatus = vi.fn(
			() =>
				new Promise<{ verified: boolean }>((resolve) => {
					resolveInFlight = resolve;
				}),
		);
		const svc = new MullvadSearchService({
			backend: {
				lookup: async () => [],
				readPage: async () => "ok",
				verifyStatus,
			},
			now: () => fakeNow,
		});

		// Single-flight coalescing: two concurrent verifyNow() calls share one probe
		const p1 = svc.verifyNow();
		const p2 = svc.verifyNow();
		expect(verifyStatus).toHaveBeenCalledTimes(1);
		resolveInFlight({ verified: true });
		const [r1, r2] = await Promise.all([p1, p2]);
		expect(r1.ok).toBe(true);
		expect(r2.ok).toBe(true);

		// Within 5s cooldown -> throttled with retryAfterSec
		fakeNow += 2_000;
		const throttled = await svc.verifyNow();
		expect(throttled.ok).toBe(false);
		if (!throttled.ok) {
			expect(throttled.throttled).toBe(true);
			expect(throttled.retryAfterSec).toBe(3);
		}
		expect(verifyStatus).toHaveBeenCalledTimes(1);

		// Advance past 5s cooldown and exhaust 10/min sliding window (9 more probes = 10 total)
		verifyStatus.mockResolvedValue({ verified: true });
		for (let i = 0; i < 9; i++) {
			fakeNow += 5_100;
			const res = await svc.verifyNow();
			expect(res.ok).toBe(true);
		}
		expect(verifyStatus).toHaveBeenCalledTimes(10);

		// 11th probe within 60s window (even after >5s cooldown) -> throttled by 10/min cap
		fakeNow += 5_100;
		const windowThrottled = await svc.verifyNow();
		expect(windowThrottled.ok).toBe(false);
		if (!windowThrottled.ok) {
			expect(windowThrottled.throttled).toBe(true);
			expect(windowThrottled.retryAfterSec).toBeGreaterThanOrEqual(1);
		}

		// Advance past 60s from first timestamp -> allowed again
		fakeNow += 15_000;
		const recovered = await svc.verifyNow();
		expect(recovered.ok).toBe(true);
		expect(verifyStatus).toHaveBeenCalledTimes(11);
	});

	it("applies runtime maxResults, codeMaxChars clamping, and surface enable gates", async () => {
		let chatEnabled = true;
		let codeEnabled = false;
		let maxResults = 2;
		let codeMaxChars = 9999; // clamps to 6000

		const lookup = vi.fn(async () => [
			{ url: "https://example.org/1", title: "1", snippet: "s1" },
			{ url: "https://example.org/2", title: "2", snippet: "s2" },
			{ url: "https://example.org/3", title: "3", snippet: "s3" },
		]);
		const readPage = vi.fn(async (_url: string, max?: number) =>
			"X".repeat(max ?? 2400),
		);

		const svc = new MullvadSearchService({
			backend: { lookup, readPage },
			getDefaultMaxResults: () => maxResults,
			getDefaultCodeMaxChars: () => codeMaxChars,
			isSurfaceEnabled: (surface) =>
				surface === "chat" ? chatEnabled : codeEnabled,
		});

		// Code disabled -> 403 MULLVAD_SURFACE_DISABLED
		await expect(svc.search("code:app:s1", "hello")).rejects.toMatchObject({
			status: 403,
			code: "MULLVAD_SURFACE_DISABLED",
		});

		// Chat enabled -> respects runtime maxResults=2 and codeMaxChars clamped to 6000
		const res = await svc.search("chat:c1", "hello");
		expect(res.sources).toHaveLength(2);

		const readRes = await svc.readSource("chat:c1", res.id, 0);
		expect(readRes?.sources[0]?.excerpt).toHaveLength(6000);
		expect(readPage).toHaveBeenCalledWith("https://example.org/1", 6000);

		// Flip chatEnabled off -> blocks readSource fail-closed
		chatEnabled = false;
		await expect(svc.readSource("chat:c1", res.id, 0)).rejects.toMatchObject({
			status: 403,
			code: "MULLVAD_SURFACE_DISABLED",
		});
		codeEnabled = true;
		maxResults = 99; // clamps to 5
		codeMaxChars = 500; // clamps to 2400
		const codeRes = await svc.search("code:app:s1", "hello");
		expect(codeRes.sources).toHaveLength(3);
	});
});
