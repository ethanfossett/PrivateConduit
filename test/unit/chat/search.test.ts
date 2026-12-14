import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ChatSearch,
	createConfiguredSearch,
	parseSources,
} from "../../../src/lib/chat/search.js";

const VALID_TOKEN = "a".repeat(64);
const VALID_URL = "http://127.0.0.1:8754/";

function jsonResponse(body: unknown, ok = true, status = 200): Response {
	return {
		ok,
		status,
		json: async () => body,
	} as Response;
}

describe("parseSources", () => {
	it("throws TypeError on non-array input", () => {
		expect(() => parseSources(null)).toThrow(TypeError);
		expect(() => parseSources({})).toThrow(TypeError);
		expect(() => parseSources("https://example.org/")).toThrow(TypeError);
	});

	it("truncates to 5 sources, validates https/credentials/length, and slices title & snippet", () => {
		const longTitle = "T".repeat(300);
		const longSnippet = "S".repeat(1500);
		const input = [
			{
				url: "https://example.org/one",
				title: longTitle,
				snippet: longSnippet,
			},
			null,
			{ url: 123, title: "bad", snippet: "bad" },
			{ url: "http://example.org/insecure", title: "http", snippet: "skip" },
			{ url: "javascript:alert(1)", title: "js", snippet: "skip" },
			{ url: "file:///etc/passwd", title: "file", snippet: "skip" },
			{ url: "data:text/plain,hi", title: "data", snippet: "skip" },
			{ url: "https://user@example.org/", title: "user", snippet: "skip" },
			{ url: "https://:pass@example.org/", title: "pass", snippet: "skip" },
			{
				url: `https://example.org/${"a".repeat(2050)}`,
				title: "too-long",
				snippet: "skip",
			},
		];
		expect(parseSources(input)).toEqual([
			{
				url: "https://example.org/one",
				title: "T".repeat(240),
				snippet: "S".repeat(1200),
			},
		]);

		// Slices input to first 5 entries
		const many = Array.from({ length: 8 }, (_, i) => ({
			url: `https://example.org/p${i}`,
			title: `Title ${i}`,
			snippet: `Snippet ${i}`,
		}));
		expect(parseSources(many)).toHaveLength(5);
		expect(parseSources(many).map((s) => s.title)).toEqual([
			"Title 0",
			"Title 1",
			"Title 2",
			"Title 3",
			"Title 4",
		]);
	});
});

describe("createConfiguredSearch", () => {
	beforeEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	});

	it("returns undefined when env vars, token format, or loopback URL guard fail", () => {
		expect(createConfiguredSearch()).toBeUndefined();

		const badTokens = [
			"",
			"a".repeat(63),
			"a".repeat(65),
			"A".repeat(64),
			`g${"a".repeat(63)}`,
		];
		for (const token of badTokens) {
			vi.stubEnv("CONDUIT_CHAT_SEARCH_URL", VALID_URL);
			vi.stubEnv("CONDUIT_CHAT_SEARCH_TOKEN", token);
			expect(createConfiguredSearch(), `token=${token}`).toBeUndefined();
		}

		const badUrls = [
			"",
			"not-a-url",
			"https://127.0.0.1:8754/",
			"http://localhost:8754/",
			"http://0.0.0.0:8754/",
			"http://[::1]:8754/",
			"http://10.0.0.1:8754/",
			"http://127.0.0.1/",
			"http://127.0.0.1:8754/subpath",
			"http://user@127.0.0.1:8754/",
			"http://:pass@127.0.0.1:8754/",
			"http://127.0.0.1:8754/?q=1",
			"http://127.0.0.1:8754/#frag",
		];
		for (const url of badUrls) {
			vi.stubEnv("CONDUIT_CHAT_SEARCH_URL", url);
			vi.stubEnv("CONDUIT_CHAT_SEARCH_TOKEN", VALID_TOKEN);
			expect(createConfiguredSearch(), `url=${url}`).toBeUndefined();
		}
	});

	it("sends authenticated POST requests with redirect:error, 23s timeout, no retry, and sanitized errors", async () => {
		vi.useFakeTimers();
		vi.stubEnv("CONDUIT_CHAT_SEARCH_URL", VALID_URL);
		vi.stubEnv("CONDUIT_CHAT_SEARCH_TOKEN", VALID_TOKEN);

		const fetchMock = vi.fn<typeof fetch>();
		vi.stubGlobal("fetch", fetchMock);

		const search = createConfiguredSearch();
		expect(search).toBeInstanceOf(ChatSearch);
		if (!search) throw new Error("expected configured search");

		// Successful /search + /read + /status
		fetchMock.mockResolvedValueOnce(
			jsonResponse({
				sources: [
					{
						url: "https://example.org/doc",
						title: "Doc",
						snippet: "Summary",
					},
				],
			}),
		);
		const result = await search.search("chat-1", "test query");
		expect(result.sources).toHaveLength(1);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const firstFetch = fetchMock.mock.calls[0];
		if (!firstFetch) throw new Error("expected fetch call");
		const [searchUrl, searchInit] = firstFetch;
		expect(String(searchUrl)).toBe("http://127.0.0.1:8754/search");
		expect(searchInit?.method).toBe("POST");
		expect(searchInit?.redirect).toBe("error");
		expect(searchInit?.headers).toEqual({
			Authorization: `Bearer ${VALID_TOKEN}`,
			"Content-Type": "application/json",
		});
		expect(searchInit?.body).toBe(JSON.stringify({ query: "test query" }));
		expect(searchInit?.signal).toBeInstanceOf(AbortSignal);

		// /read truncates excerpt to 2400 chars
		fetchMock.mockResolvedValueOnce(
			jsonResponse({ excerpt: "E".repeat(3000) }),
		);
		const withExcerpt = await search.read("chat-1", result.id, 0);
		expect(withExcerpt?.sources[0]?.excerpt).toHaveLength(2400);

		// /read rejects missing/empty/non-string excerpt
		for (const badBody of [{}, { excerpt: "" }, { excerpt: 42 }]) {
			fetchMock.mockResolvedValueOnce(jsonResponse(badBody));
			await expect(search.read("chat-1", result.id, 0)).rejects.toThrow(
				"Invalid excerpt response.",
			);
		}

		// Non-OK response sanitizes error and does NOT retry
		fetchMock.mockResolvedValueOnce(
			jsonResponse({ error: "secret-internal-url-or-token" }, false, 500),
		);
		const callsBefore = fetchMock.mock.calls.length;
		await expect(search.search("chat-2", "secret query")).rejects.toThrow(
			"Search unavailable.",
		);
		expect(fetchMock.mock.calls.length).toBe(callsBefore + 1);

		// Non-object JSON response rejected
		fetchMock.mockResolvedValueOnce(jsonResponse("not-an-object"));
		await expect(search.search("chat-2", "q")).rejects.toThrow(
			"Invalid search response.",
		);

		// AbortSignal.timeout(23_000) is passed to fetch
		const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
		const abortController = new AbortController();
		timeoutSpy.mockReturnValueOnce(abortController.signal);
		fetchMock.mockImplementationOnce(async (_u, init) => {
			return new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () =>
					reject(init.signal?.reason ?? new Error("aborted")),
				);
			});
		});
		const pending = search.search("chat-3", "slow");
		const handled = pending.catch((err: unknown) => err);
		expect(timeoutSpy).toHaveBeenCalledWith(23_000);
		abortController.abort(new DOMException("Timed out", "TimeoutError"));
		expect(await handled).toBeInstanceOf(DOMException);
		timeoutSpy.mockRestore();

		// verifyMullvad: true only for { mullvad: true }
		fetchMock.mockResolvedValueOnce(jsonResponse({ mullvad: true }));
		expect(await search.verifyMullvad?.()).toBe(true);

		for (const bad of [
			jsonResponse({ mullvad: false }),
			jsonResponse({ mullvad: "true" }),
			jsonResponse({}, false, 503),
		]) {
			fetchMock.mockResolvedValueOnce(bad);
			expect(await search.verifyMullvad?.()).toBe(false);
		}
		fetchMock.mockRejectedValueOnce(new Error("network down"));
		expect(await search.verifyMullvad?.()).toBe(false);

		// CONDUIT_MULLVAD_SEARCH_* takes precedence over CONDUIT_CHAT_SEARCH_*
		vi.stubEnv("CONDUIT_MULLVAD_SEARCH_URL", "http://127.0.0.1:8759/");
		vi.stubEnv("CONDUIT_MULLVAD_SEARCH_TOKEN", "b".repeat(64));
		const mullvadSearch = createConfiguredSearch();
		expect(mullvadSearch).toBeInstanceOf(ChatSearch);
		fetchMock.mockResolvedValueOnce(jsonResponse({ sources: [] }));
		await mullvadSearch?.search("chat-m", "prefer mullvad env");
		const lastCall = fetchMock.mock.calls.at(-1);
		expect(String(lastCall?.[0])).toBe("http://127.0.0.1:8759/search");
		expect(lastCall?.[1]?.headers).toEqual({
			Authorization: `Bearer ${"b".repeat(64)}`,
			"Content-Type": "application/json",
		});
	});
});

describe("ChatSearch TTL cache & eviction", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("enforces exact (chatId, searchId), replaces prior entry, expires after 10 min, and caps at 40 entries", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-09T00:00:00Z"));
		const readPage = vi.fn(async (url: string) => `excerpt:${url}`);
		const search = new ChatSearch(
			async (q) => [
				{ url: `https://example.org/${q}`, title: q, snippet: `s:${q}` },
			],
			readPage,
		);

		const first = await search.search("chat-a", "q1");
		expect(search.get("chat-a", first.id)).toEqual(first);
		expect(search.get("chat-a", "wrong-id")).toBeUndefined();
		expect(search.get("other-chat", first.id)).toBeUndefined();

		// Replacing search for same chatId invalidates old searchId
		const second = await search.search("chat-a", "q2");
		expect(search.get("chat-a", first.id)).toBeUndefined();
		expect(search.get("chat-a", second.id)).toEqual(second);

		// Out-of-range read returns undefined without calling readPage
		expect(await search.read("chat-a", second.id, -1)).toBeUndefined();
		expect(await search.read("chat-a", second.id, 1)).toBeUndefined();
		expect(readPage).not.toHaveBeenCalled();

		// Valid read populates excerpt
		const populated = await search.read("chat-a", second.id, 0);
		expect(populated?.sources[0]?.excerpt).toBe(
			"excerpt:https://example.org/q2",
		);

		// Expiry after 10 minutes
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(search.get("chat-a", second.id)).toBeUndefined();
		expect(await search.read("chat-a", second.id, 0)).toBeUndefined();

		// Capacity cap: 41st distinct chat evicts oldest
		const results: Array<{ chatId: string; id: string }> = [];
		for (let i = 0; i < 41; i++) {
			const r = await search.search(`chat-${i}`, `q${i}`);
			results.push({ chatId: `chat-${i}`, id: r.id });
		}
		const r0 = results[0];
		const r1 = results[1];
		const r40 = results[40];
		if (!r0 || !r1 || !r40) throw new Error("expected 41 results");
		expect(search.get(r0.chatId, r0.id)).toBeUndefined();
		expect(search.get(r1.chatId, r1.id)).toBeDefined();
		expect(search.get(r40.chatId, r40.id)).toBeDefined();

		// clear() removes entry immediately
		search.clear(r40.chatId);
		expect(search.get(r40.chatId, r40.id)).toBeUndefined();
	});

	it("does not mutate a superseded search entry when a newer search completes mid-read (M13)", async () => {
		let releaseRead!: (excerpt: string) => void;
		const readPromise = new Promise<string>((resolve) => {
			releaseRead = resolve;
		});
		const search = new ChatSearch(
			async (q) => [
				{ url: `https://example.org/${q}`, title: q, snippet: `s:${q}` },
			],
			() => readPromise,
		);

		const first = await search.search("chat-race", "old");
		const inFlightRead = search.read("chat-race", first.id, 0);

		// Start a newer search while the old page read is still pending
		const second = await search.search("chat-race", "new");
		releaseRead("stale excerpt from old page");

		expect(await inFlightRead).toBeUndefined();
		expect(first.sources[0]?.excerpt).toBeUndefined();
		expect(second.sources[0]?.excerpt).toBeUndefined();
	});
});
