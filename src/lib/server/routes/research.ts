// ─── Code Private Research & Mullvad Privacy Control HTTP Routes ──────────────
// Authenticated HTTP routes for Mullvad health posture, runtime controls,
// per-session fetch domain allowlists, and interactive Code Private Research:
//   - GET    /api/privacy/research/status (?fresh=1 rate-limited)
//   - GET    /api/privacy/mullvad
//   - PATCH  /api/privacy/mullvad/settings
//   - POST   /api/privacy/mullvad/verify
//   - POST   /api/code/:slug/research/{search,read}
//   - GET    /api/code/:slug/sessions/:sessionId/mullvad-domains
//   - POST   /api/code/:slug/sessions/:sessionId/mullvad-domains
//   - DELETE /api/code/:slug/sessions/:sessionId/mullvad-domains[/:host]
// Strictly wired behind RequestRouter's PIN auth gate, H1 Host/Origin checks,
// and explicit `x-conduit-request: 1` CSRF enforcement on all mutations.

import type { IncomingMessage, ServerResponse } from "node:http";
import { KeyedLock } from "../../async-locks.js";
import { isValidSinglePublicHostname } from "../../handlers/permissions.js";
import {
	DEFAULT_HEALTH_TTL_MS,
	MAX_QUERY_LENGTH,
	MAX_READ_MAX_CHARS,
	MIN_READ_MAX_CHARS,
	type MullvadHealthPosture,
	type MullvadProvider,
	MullvadSearchError,
	type MullvadSearchService,
	ResearchSecretError,
} from "../../privacy/mullvad-search.js";
import {
	DEFAULT_MULLVAD_RUNTIME_SETTINGS,
	MULLVAD_CODE_MAX_CHARS_MAX,
	MULLVAD_CODE_MAX_CHARS_MIN,
	MULLVAD_MAX_RESULTS_MAX,
	MULLVAD_MAX_RESULTS_MIN,
	type MullvadRuntimeSettings,
} from "../../relay/relay-settings.js";
import {
	HttpValidationError,
	parseObject,
	readJsonObject,
	v,
} from "../http-validation.js";
import { matchRoute } from "../route-match.js";
import type { RouterProject } from "./projects.js";

const SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_ACTIVE_CODE_RESEARCH = 4;

const activeCodeResearchScopes = new Set<string>();
const sessionDomainLocks = new KeyedLock<string>();

export interface MullvadCapabilitiesSnapshot {
	workerConfigured: boolean;
	provider: MullvadProvider;
	mcpSocketConfigured: boolean;
	mcpServerRunning: boolean;
	mcpRegisteredCount: number;
	sandboxed: boolean;
	networkIsolated: boolean;
	webBridge: "mullvad-mcp" | "none";
	egressMode:
		| "mullvad_verified"
		| "offline"
		| "mullvad_blocked"
		| "direct_host";
}

export interface MullvadSessionDomainsAdapter {
	listDomains: (slug: string, sessionId: string) => Promise<string[]>;
	addDomain: (
		slug: string,
		sessionId: string,
		host: string,
	) => Promise<string[]>;
	removeDomain: (
		slug: string,
		sessionId: string,
		host: string,
	) => Promise<string[]>;
	clearDomains: (slug: string, sessionId: string) => Promise<string[]>;
}

export interface MullvadControlAdapter {
	getSettings: () => MullvadRuntimeSettings;
	updateSettings: (
		patch: Partial<MullvadRuntimeSettings>,
	) => Promise<MullvadRuntimeSettings>;
	getCapabilities: (
		posture?: MullvadHealthPosture,
	) => MullvadCapabilitiesSnapshot;
	domains?: MullvadSessionDomainsAdapter | undefined;
}

export interface ResearchRouteDeps {
	mullvadSearch?: MullvadSearchService | undefined;
	mullvadControl?: MullvadControlAdapter | undefined;
	getProjects: () => RouterProject[];
}

const ALLOWED_MULLVAD_SETTINGS_KEYS = new Set<string>([
	"interactiveChatEnabled",
	"interactiveCodeEnabled",
	"agentMcpEnabled",
	"codeMaxChars",
	"maxResults",
]);

const MULLVAD_SETTINGS_SCHEMA = {
	errorMessage:
		"Invalid Mullvad settings payload (codeMaxChars 2400–6000, maxResults 1–5).",
	fields: {
		interactiveChatEnabled: v.boolean().optional(),
		interactiveCodeEnabled: v.boolean().optional(),
		agentMcpEnabled: v.boolean().optional(),
		codeMaxChars: v
			.int({
				min: MULLVAD_CODE_MAX_CHARS_MIN,
				max: MULLVAD_CODE_MAX_CHARS_MAX,
			})
			.optional(),
		maxResults: v
			.int({ min: MULLVAD_MAX_RESULTS_MIN, max: MULLVAD_MAX_RESULTS_MAX })
			.optional(),
	},
};

const MULLVAD_DOMAIN_SCHEMA = {
	errorMessage:
		"Enter a single public domain name (e.g. docs.svelte.dev) without wildcards, protocols, paths, IPs, or private suffixes.",
	fields: {
		host: v.string({ nonEmptyTrimmed: true, maxLength: 253 }).required(),
	},
};

const CODE_SEARCH_SCHEMA = {
	errorMessage: "Enter a valid session ID and search query (1–400 chars).",
	fields: {
		sessionId: v.string({ pattern: SESSION_ID_PATTERN }).required(),
		query: v
			.string({ nonEmptyTrimmed: true, maxLength: MAX_QUERY_LENGTH })
			.required(),
		allowSecretsOnce: v.boolean().optional(),
	},
};

const CODE_READ_SCHEMA = {
	errorMessage: "Choose a valid source from the active research session.",
	fields: {
		sessionId: v.string({ pattern: SESSION_ID_PATTERN }).required(),
		searchId: v.string({ nonEmptyTrimmed: true, maxLength: 128 }).required(),
		index: v.int({ min: 0, max: 4 }).required(),
		maxChars: v
			.int({ min: MIN_READ_MAX_CHARS, max: MAX_READ_MAX_CHARS })
			.optional(),
	},
};

function sendJson(
	res: ServerResponse,
	status: number,
	body: unknown,
	extraHeaders?: Record<string, string>,
): void {
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Cache-Control": "no-store",
		...extraHeaders,
	});
	res.end(JSON.stringify(body));
}

function sendError(
	res: ServerResponse,
	status: number,
	code: string,
	message: string,
	details?: Record<string, unknown>,
	extraHeaders?: Record<string, string>,
): void {
	sendJson(
		res,
		status,
		{
			code,
			message,
			...(details !== undefined && { details }),
			error: { code, message },
		},
		extraHeaders,
	);
}

function requireResearchPostHeaders(req: IncomingMessage): void {
	const contentType = req.headers["content-type"]?.split(";")[0]?.trim();
	if (
		req.headers["x-conduit-request"] !== "1" ||
		contentType !== "application/json"
	) {
		throw new MullvadSearchError(
			403,
			"FORBIDDEN",
			"Same-origin JSON request header required.",
		);
	}
}

function requireCsrfHeader(req: IncomingMessage): void {
	if (req.headers["x-conduit-request"] !== "1") {
		throw new MullvadSearchError(
			403,
			"FORBIDDEN",
			"Same-origin request header required.",
		);
	}
}

function fallbackCapabilities(
	posture: MullvadHealthPosture,
): MullvadCapabilitiesSnapshot {
	return {
		workerConfigured: posture.configured,
		provider: posture.provider ?? "unknown",
		mcpSocketConfigured: false,
		mcpServerRunning: false,
		mcpRegisteredCount: 0,
		sandboxed: false,
		networkIsolated: false,
		webBridge: "none",
		egressMode: "direct_host",
	};
}

function buildControlSnapshot(
	deps: ResearchRouteDeps,
	posture: MullvadHealthPosture,
) {
	const settings = deps.mullvadControl
		? deps.mullvadControl.getSettings()
		: { ...DEFAULT_MULLVAD_RUNTIME_SETTINGS };
	const capabilities = deps.mullvadControl
		? deps.mullvadControl.getCapabilities(posture)
		: fallbackCapabilities(posture);
	return { posture, settings, capabilities };
}

function unconfiguredPosture(): MullvadHealthPosture {
	return {
		configured: false,
		status: "unconfigured",
		checkedAt: Date.now(),
		ttlMs: DEFAULT_HEALTH_TTL_MS,
		diagnosticCode: "unconfigured",
	};
}

export async function handleResearchRoutes(
	pathname: string,
	url: URL,
	req: IncomingMessage,
	res: ServerResponse,
	deps: ResearchRouteDeps,
): Promise<boolean> {
	// GET /api/privacy/research/status (?fresh=1 uses rate-limited verifyNow)
	if (pathname === "/api/privacy/research/status") {
		if (req.method !== "GET") {
			sendError(res, 405, "METHOD_NOT_ALLOWED", "Unsupported method.");
			return true;
		}
		const fresh = url.searchParams.get("fresh") === "1";
		if (!deps.mullvadSearch) {
			const posture = unconfiguredPosture();
			sendJson(res, 200, { mullvad: false, ...posture });
			return true;
		}
		if (fresh) {
			const result = await deps.mullvadSearch.verifyNow({ checkBackend: true });
			if (!result.ok && result.throttled) {
				sendJson(
					res,
					429,
					{
						code: "RATE_LIMITED",
						message: "Please wait before verifying Mullvad again.",
						retryAfterSec: result.retryAfterSec,
						mullvad: result.posture.status === "verified",
						...result.posture,
						error: {
							code: "RATE_LIMITED",
							message: "Please wait before verifying Mullvad again.",
						},
					},
					{ "Retry-After": String(result.retryAfterSec) },
				);
				return true;
			}
			sendJson(res, 200, {
				mullvad: result.posture.status === "verified",
				...result.posture,
			});
			return true;
		}
		const posture = await deps.mullvadSearch.getHealthStatus({ force: false });
		sendJson(res, 200, {
			mullvad: posture.status === "verified",
			...posture,
		});
		return true;
	}

	// GET /api/privacy/mullvad — full live posture + runtime settings + host capabilities
	if (pathname === "/api/privacy/mullvad") {
		if (req.method !== "GET") {
			sendError(res, 405, "METHOD_NOT_ALLOWED", "Unsupported method.");
			return true;
		}
		const posture = deps.mullvadSearch
			? await deps.mullvadSearch.getHealthStatus({ force: false })
			: unconfiguredPosture();
		sendJson(res, 200, buildControlSnapshot(deps, posture));
		return true;
	}

	// PATCH /api/privacy/mullvad/settings — update & persist runtime controls live
	if (pathname === "/api/privacy/mullvad/settings") {
		if (req.method !== "PATCH") {
			sendError(res, 405, "METHOD_NOT_ALLOWED", "Unsupported method.");
			return true;
		}
		try {
			requireResearchPostHeaders(req);
			if (!deps.mullvadControl) {
				sendError(
					res,
					503,
					"MULLVAD_UNAVAILABLE",
					"Mullvad runtime controls are not available.",
				);
				return true;
			}
			const body = await readJsonObject(req, {
				maxBytes: 4 * 1024,
				invalidJsonMessage: "Invalid Mullvad settings payload.",
			});
			for (const key of Object.keys(body)) {
				if (!ALLOWED_MULLVAD_SETTINGS_KEYS.has(key)) {
					sendError(
						res,
						400,
						"INVALID_REQUEST",
						`Unknown Mullvad setting: "${key}".`,
					);
					return true;
				}
			}
			const parsed = parseObject(body, MULLVAD_SETTINGS_SCHEMA);
			const patch: Partial<MullvadRuntimeSettings> = {};
			if (parsed.interactiveChatEnabled !== undefined) {
				patch.interactiveChatEnabled = parsed.interactiveChatEnabled;
			}
			if (parsed.interactiveCodeEnabled !== undefined) {
				patch.interactiveCodeEnabled = parsed.interactiveCodeEnabled;
			}
			if (parsed.agentMcpEnabled !== undefined) {
				patch.agentMcpEnabled = parsed.agentMcpEnabled;
			}
			if (parsed.codeMaxChars !== undefined) {
				patch.codeMaxChars = parsed.codeMaxChars;
			}
			if (parsed.maxResults !== undefined) {
				patch.maxResults = parsed.maxResults;
			}

			const settings = await deps.mullvadControl.updateSettings(patch);
			const posture = deps.mullvadSearch
				? deps.mullvadSearch.getCachedHealthStatus()
				: unconfiguredPosture();
			const capabilities = deps.mullvadControl.getCapabilities(posture);
			sendJson(res, 200, { posture, settings, capabilities });
			return true;
		} catch (err) {
			if (res.destroyed || res.writableEnded) return true;
			if (err instanceof HttpValidationError) {
				sendError(res, err.status, err.code, err.message);
				return true;
			}
			if (err instanceof MullvadSearchError) {
				sendError(res, err.status, err.code, err.message);
				return true;
			}
			sendError(
				res,
				500,
				"INTERNAL_ERROR",
				"Failed to update Mullvad settings.",
			);
			return true;
		}
	}

	// POST /api/privacy/mullvad/verify — CSRF-protected, rate-limited forced probe
	if (pathname === "/api/privacy/mullvad/verify") {
		if (req.method !== "POST") {
			sendError(res, 405, "METHOD_NOT_ALLOWED", "Unsupported method.");
			return true;
		}
		try {
			requireResearchPostHeaders(req);
			if (!deps.mullvadSearch || !deps.mullvadSearch.configured) {
				const posture = unconfiguredPosture();
				sendJson(res, 200, {
					ok: false,
					...buildControlSnapshot(deps, posture),
				});
				return true;
			}
			const result = await deps.mullvadSearch.verifyNow({ checkBackend: true });
			const snapshot = buildControlSnapshot(deps, result.posture);
			if (!result.ok && result.throttled) {
				sendJson(
					res,
					429,
					{
						code: "RATE_LIMITED",
						message: `Please wait ${result.retryAfterSec}s before verifying again.`,
						retryAfterSec: result.retryAfterSec,
						...snapshot,
						error: {
							code: "RATE_LIMITED",
							message: `Please wait ${result.retryAfterSec}s before verifying again.`,
						},
					},
					{ "Retry-After": String(result.retryAfterSec) },
				);
				return true;
			}
			sendJson(res, 200, {
				ok: result.posture.status === "verified",
				...snapshot,
			});
			return true;
		} catch (err) {
			if (res.destroyed || res.writableEnded) return true;
			if (err instanceof MullvadSearchError) {
				sendError(res, err.status, err.code, err.message);
				return true;
			}
			sendError(
				res,
				503,
				"MULLVAD_UNAVAILABLE",
				"Mullvad verification probe failed.",
			);
			return true;
		}
	}

	// Per-session Mullvad allowed fetch domains:
	// GET    /api/code/:slug/sessions/:sessionId/mullvad-domains
	// POST   /api/code/:slug/sessions/:sessionId/mullvad-domains
	// DELETE /api/code/:slug/sessions/:sessionId/mullvad-domains
	// DELETE /api/code/:slug/sessions/:sessionId/mullvad-domains/:host
	const domainsRootMatch = matchRoute(
		pathname,
		"/api/code/:slug/sessions/:sessionId/mullvad-domains",
	);
	const domainsHostMatch = !domainsRootMatch
		? matchRoute(
				pathname,
				"/api/code/:slug/sessions/:sessionId/mullvad-domains/:host",
			)
		: null;
	if (domainsRootMatch || domainsHostMatch) {
		const slug = (domainsRootMatch ?? domainsHostMatch)?.slug ?? "";
		const sessionId = (domainsRootMatch ?? domainsHostMatch)?.sessionId ?? "";
		const rawHostParam = domainsHostMatch?.host;

		if (
			(domainsRootMatch &&
				req.method !== "GET" &&
				req.method !== "POST" &&
				req.method !== "DELETE") ||
			(domainsHostMatch && req.method !== "DELETE")
		) {
			sendError(res, 405, "METHOD_NOT_ALLOWED", "Unsupported method.");
			return true;
		}

		try {
			if (req.method === "POST") {
				requireResearchPostHeaders(req);
			} else if (req.method === "DELETE") {
				requireCsrfHeader(req);
			}

			if (!SESSION_ID_PATTERN.test(sessionId)) {
				sendError(res, 400, "INVALID_REQUEST", "Invalid session ID.");
				return true;
			}

			const project = deps.getProjects().find((entry) => entry.slug === slug);
			if (!project) {
				sendError(res, 404, "NOT_FOUND", `Project "${slug}" not found.`);
				return true;
			}

			const domainsAdapter = deps.mullvadControl?.domains;
			if (!domainsAdapter) {
				sendError(
					res,
					503,
					"MULLVAD_UNAVAILABLE",
					"Session domain controls are not available.",
				);
				return true;
			}

			const lockKey = `${slug}:${sessionId}`;

			if (req.method === "GET") {
				const domains = await domainsAdapter.listDomains(slug, sessionId);
				sendJson(res, 200, { slug, sessionId, domains });
				return true;
			}

			if (req.method === "POST") {
				const body = await readJsonObject(req, {
					maxBytes: 4 * 1024,
					invalidJsonMessage: "Invalid domain request body.",
				});
				const parsed = parseObject(body, MULLVAD_DOMAIN_SCHEMA);
				const normalizedHost = parsed.host.trim().toLowerCase();
				if (!isValidSinglePublicHostname(normalizedHost)) {
					sendError(
						res,
						400,
						"INVALID_DOMAIN",
						"Enter a single public domain name (e.g. docs.svelte.dev) without wildcards, protocols, paths, IPs, or private suffixes.",
					);
					return true;
				}
				const domains = await sessionDomainLocks.withLock(lockKey, () =>
					domainsAdapter.addDomain(slug, sessionId, normalizedHost),
				);
				sendJson(res, 200, {
					slug,
					sessionId,
					host: normalizedHost,
					domains,
				});
				return true;
			}

			// DELETE single host or clear all
			if (rawHostParam !== undefined) {
				let decodedHost: string;
				try {
					decodedHost = decodeURIComponent(rawHostParam).trim().toLowerCase();
				} catch {
					sendError(res, 400, "INVALID_DOMAIN", "Invalid domain parameter.");
					return true;
				}
				if (!isValidSinglePublicHostname(decodedHost)) {
					sendError(res, 400, "INVALID_DOMAIN", "Invalid public domain name.");
					return true;
				}
				const domains = await sessionDomainLocks.withLock(lockKey, () =>
					domainsAdapter.removeDomain(slug, sessionId, decodedHost),
				);
				sendJson(res, 200, {
					slug,
					sessionId,
					host: decodedHost,
					domains,
				});
				return true;
			}

			const domains = await sessionDomainLocks.withLock(lockKey, () =>
				domainsAdapter.clearDomains(slug, sessionId),
			);
			sendJson(res, 200, { slug, sessionId, domains });
			return true;
		} catch (err) {
			if (res.destroyed || res.writableEnded) return true;
			if (err instanceof HttpValidationError) {
				sendError(res, err.status, err.code, err.message);
				return true;
			}
			if (err instanceof MullvadSearchError) {
				sendError(res, err.status, err.code, err.message);
				return true;
			}
			sendError(
				res,
				502,
				"UPSTREAM_ERROR",
				"Could not update session Mullvad domain permissions.",
			);
			return true;
		}
	}

	const codeMatch = matchRoute(pathname, "/api/code/:slug/research/:op", {
		validators: { op: /^(search|read)$/ },
	});
	if (!codeMatch) return false;

	if (req.method !== "POST") {
		sendError(res, 405, "METHOD_NOT_ALLOWED", "Unsupported method.");
		return true;
	}

	try {
		requireResearchPostHeaders(req);

		const { slug, op } = codeMatch;
		const project = deps.getProjects().find((entry) => entry.slug === slug);
		if (!project) {
			sendError(res, 404, "NOT_FOUND", `Project "${slug}" not found.`);
			return true;
		}

		const body = await readJsonObject(req, {
			maxBytes: 16 * 1024,
			invalidJsonMessage: "Invalid research request body.",
		});

		const runtimeSettings = deps.mullvadControl
			? deps.mullvadControl.getSettings()
			: DEFAULT_MULLVAD_RUNTIME_SETTINGS;
		if (!runtimeSettings.interactiveCodeEnabled) {
			sendError(
				res,
				403,
				"MULLVAD_SURFACE_DISABLED",
				"Interactive Code private research is disabled in Private Conduit settings.",
			);
			return true;
		}

		const service = deps.mullvadSearch;
		if (!service || !service.configured) {
			// Validate payload shape before reporting 503 so malformed clients still get 400
			if (op === "search") {
				parseObject(body, CODE_SEARCH_SCHEMA);
			} else {
				parseObject(body, CODE_READ_SCHEMA);
			}
			sendError(
				res,
				503,
				"MULLVAD_UNAVAILABLE",
				"Mullvad private research is not configured.",
			);
			return true;
		}

		if (op === "search") {
			const parsed = parseObject(body, CODE_SEARCH_SCHEMA);
			const scopeKey = `code:${slug}:${parsed.sessionId}`;
			if (
				activeCodeResearchScopes.has(scopeKey) ||
				activeCodeResearchScopes.size >= MAX_ACTIVE_CODE_RESEARCH
			) {
				sendError(
					res,
					429,
					"TOO_MANY_REQUESTS",
					"Research is busy. Try again shortly.",
				);
				return true;
			}
			activeCodeResearchScopes.add(scopeKey);
			try {
				const result = await service.search(scopeKey, parsed.query, {
					allowSecretsOnce: parsed.allowSecretsOnce,
					maxResults: runtimeSettings.maxResults,
				});
				sendJson(res, 200, result);
			} finally {
				activeCodeResearchScopes.delete(scopeKey);
			}
			return true;
		}

		const parsed = parseObject(body, CODE_READ_SCHEMA);
		const scopeKey = `code:${slug}:${parsed.sessionId}`;
		if (
			activeCodeResearchScopes.has(scopeKey) ||
			activeCodeResearchScopes.size >= MAX_ACTIVE_CODE_RESEARCH
		) {
			sendError(
				res,
				429,
				"TOO_MANY_REQUESTS",
				"Research is busy. Try again shortly.",
			);
			return true;
		}
		activeCodeResearchScopes.add(scopeKey);
		try {
			const effectiveMaxChars =
				parsed.maxChars !== undefined
					? parsed.maxChars
					: runtimeSettings.codeMaxChars !== MIN_READ_MAX_CHARS &&
							runtimeSettings.codeMaxChars !== 2400
						? runtimeSettings.codeMaxChars
						: undefined;
			const result = await service.readSource(
				scopeKey,
				parsed.searchId,
				parsed.index,
				{
					...(effectiveMaxChars !== undefined && {
						maxChars: effectiveMaxChars,
					}),
				},
			);
			if (!result) {
				sendError(
					res,
					409,
					"RESEARCH_EXPIRED",
					"This source expired. Search again.",
				);
				return true;
			}
			sendJson(res, 200, result);
		} finally {
			activeCodeResearchScopes.delete(scopeKey);
		}
		return true;
	} catch (err) {
		if (res.destroyed || res.writableEnded) return true;
		if (err instanceof ResearchSecretError) {
			sendError(res, 422, err.code, err.message, { matches: err.matches });
			return true;
		}
		if (err instanceof HttpValidationError) {
			sendError(res, err.status, err.code, err.message);
			return true;
		}
		if (err instanceof MullvadSearchError) {
			if (err.status >= 500) {
				sendError(
					res,
					503,
					"MULLVAD_UNAVAILABLE",
					"Mullvad VPN tunnel unverified — private research blocked (fail-closed).",
				);
			} else {
				sendError(res, err.status, err.code, err.message);
			}
			return true;
		}
		sendError(
			res,
			503,
			"MULLVAD_UNAVAILABLE",
			"Mullvad VPN tunnel unverified — private research blocked (fail-closed).",
		);
		return true;
	}
}
