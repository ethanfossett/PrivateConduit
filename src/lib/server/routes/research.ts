// ─── Code Private Research & Mullvad Status HTTP Routes ─────────────────────
// Authenticated HTTP routes for Mullvad health posture and interactive Code
// Private Research (`GET /api/privacy/research/status`,
// `POST /api/code/:slug/research/search`, `POST /api/code/:slug/research/read`).
// Strictly wired behind RequestRouter's PIN auth gate and explicit
// `x-conduit-request: 1` CSRF enforcement.

import type { IncomingMessage, ServerResponse } from "node:http";
import {
	DEFAULT_HEALTH_TTL_MS,
	MAX_QUERY_LENGTH,
	MAX_READ_MAX_CHARS,
	MIN_READ_MAX_CHARS,
	type MullvadHealthPosture,
	MullvadSearchError,
	type MullvadSearchService,
	ResearchSecretError,
} from "../../privacy/mullvad-search.js";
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

export interface ResearchRouteDeps {
	mullvadSearch?: MullvadSearchService | undefined;
	getProjects: () => RouterProject[];
}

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

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Cache-Control": "no-store",
	});
	res.end(JSON.stringify(body));
}

function sendError(
	res: ServerResponse,
	status: number,
	code: string,
	message: string,
	details?: Record<string, unknown>,
): void {
	sendJson(res, status, {
		code,
		message,
		...(details !== undefined && { details }),
		error: { code, message },
	});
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

export async function handleResearchRoutes(
	pathname: string,
	url: URL,
	req: IncomingMessage,
	res: ServerResponse,
	deps: ResearchRouteDeps,
): Promise<boolean> {
	// GET /api/privacy/research/status (?fresh=1 bypasses 15s TTL cache)
	if (pathname === "/api/privacy/research/status") {
		if (req.method !== "GET") {
			sendError(res, 405, "METHOD_NOT_ALLOWED", "Unsupported method.");
			return true;
		}
		const fresh = url.searchParams.get("fresh") === "1";
		const posture: MullvadHealthPosture = deps.mullvadSearch
			? await deps.mullvadSearch.getHealthStatus({ force: fresh })
			: {
					configured: false,
					status: "unconfigured",
					checkedAt: Date.now(),
					ttlMs: DEFAULT_HEALTH_TTL_MS,
				};
		sendJson(res, 200, {
			mullvad: posture.status === "verified",
			...posture,
		});
		return true;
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
			const result = await service.readSource(
				scopeKey,
				parsed.searchId,
				parsed.index,
				{
					...(parsed.maxChars !== undefined && { maxChars: parsed.maxChars }),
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
