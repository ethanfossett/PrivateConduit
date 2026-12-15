import type { IncomingMessage, ServerResponse } from "node:http";
import {
	DEFAULT_HEALTH_TTL_MS,
	type MullvadHealthPosture,
} from "../privacy/mullvad-search.js";
import {
	HttpValidationError,
	isUuid,
	parseObject,
	readJsonObject,
	v,
} from "../server/http-validation.js";
import {
	CHAT_ID_PATTERN,
	dispatchRoutes,
	matchRoute,
	type RouteEntry,
	route,
} from "../server/route-match.js";
import { handleChatFiles } from "./file-http.js";
import { ChatError, type ChatService } from "./service.js";
import type {
	ChatAttachment,
	ChatDocumentApproval,
	ChatFileSelection,
	ChatTurnRequest,
} from "./types.js";
import { offerVoice, voiceWorkerPort } from "./voice-worker.js";

function respond(res: ServerResponse, status: number, value: unknown) {
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Cache-Control": "no-store",
		...(status === 413 && { Connection: "close" }),
	});
	res.end(JSON.stringify(value));
}

async function readChatJsonBody(
	req: IncomingMessage,
): Promise<Record<string, unknown>> {
	if (
		req.headers["x-conduit-chat"] !== "1" ||
		req.headers["content-type"]?.split(";")[0] !== "application/json"
	) {
		throw new ChatError(403, "Chat JSON request required.");
	}
	return readJsonObject(req, {
		maxBytes: 256 * 1024,
		invalidJsonMessage: "Invalid Chat request body.",
	});
}

interface ChatRouteContext {
	service: ChatService;
	req: IncomingMessage;
	res: ServerResponse;
}

const ID_VALIDATOR = { id: CHAT_ID_PATTERN };
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,95}$/;

const SEARCH_SCHEMA = {
	errorMessage: "Chat search accepts one reviewed query.",
	fields: {
		query: v.string().required(),
		allowSecretsOnce: v.boolean().optional(),
	},
};

const SEARCH_READ_SCHEMA = {
	errorMessage: "Choose a source from the current search.",
	fields: {
		searchId: v.string().required(),
		index: v.int({ min: 0, max: 4 }).required(),
	},
};

const FILE_REVIEW_SCHEMA = {
	errorMessage: "Enter a message and choose PDF pages.",
	fields: {
		prompt: v.string({ maxLength: 24_000 }).required(),
		files: v.custom(readFiles).required(),
	},
};

const VOICE_OFFER_SCHEMA = {
	errorMessage: "Invalid voice connection offer.",
	fields: {
		sdp: v.string({ maxLength: 24_000, startsWith: "v=0" }).required(),
	},
};

const VOICE_INTERRUPT_SCHEMA = {
	errorMessage: "Invalid voice playback position.",
	fields: {
		requestId: v.uuid().required(),
		played: v.int({ safe: true, min: 0, max: 64_000 }).required(),
	},
};

const TURN_STOP_SCHEMA = {
	errorMessage: "A valid turn ID is required.",
	fields: {
		requestId: v.uuid().required(),
	},
};

const CONTEXT_PREVIEW_SCHEMA = {
	errorMessage: "Enter a valid draft to preview context.",
	fields: {
		draft: v.string({ maxLength: 24_000 }).required(),
		editFrom: v.int({ safe: true }).optional(),
		voice: v.literal(true).optional(),
		model: v.string({ pattern: MODEL_ID_PATTERN }).optional(),
		stagedBytes: v.int({ safe: true, min: 0, max: 256_000 }).optional(),
		attachments: v.custom((value) => value).optional(),
		searchId: v.string().optional(),
		documentApproval: v.custom((value) => value).optional(),
	},
};

const CONTEXT_UPDATE_SCHEMA = {
	errorMessage: "Choose a message and context action.",
	fields: {
		index: v.int({ safe: true }).optional(),
		change: v
			.enumOf([
				"pin",
				"unpin",
				"exclude",
				"restore",
				"reset",
				"restore_reset",
				"pin_document",
				"unpin_document",
			] as const)
			.required(),
		revision: v.int({ safe: true }).required(),
		documentId: v.uuid().optional(),
	},
	refine: (parsed: { index?: number; change: string; documentId?: string }) => {
		if (parsed.change === "reset" || parsed.change === "restore_reset") {
			return parsed.index === undefined && parsed.documentId === undefined;
		}
		if (
			parsed.change === "pin_document" ||
			parsed.change === "unpin_document"
		) {
			return (
				typeof parsed.documentId === "string" && parsed.index === undefined
			);
		}
		return typeof parsed.index === "number" && parsed.documentId === undefined;
	},
};

const METADATA_SCHEMA = {
	errorMessage: "Invalid conversation details.",
	minKeys: 1,
	fields: {
		title: v.string().optional(),
		pinned: v.boolean().optional(),
		archived: v.boolean().optional(),
	},
};

const CREATE_OPTION_SCHEMA = {
	errorMessage: "Unsupported Chat option.",
	fields: {
		temporary: v.boolean().optional(),
	},
};

const CREATE_BRANCH_SCHEMA = {
	errorMessage: "Choose an earlier reply to branch from.",
	fields: {
		branch: v
			.custom<{ id: string; through: number }>((value) => {
				if (!value || typeof value !== "object") {
					throw new ChatError(400, "Choose an earlier reply to branch from.");
				}
				const { id, through } = value as { id?: unknown; through?: unknown };
				if (!isUuid(id) || typeof through !== "number") {
					throw new ChatError(400, "Choose an earlier reply to branch from.");
				}
				return { id, through };
			})
			.required(),
	},
};

const CHAT_ROUTES: readonly RouteEntry<ChatRouteContext>[] = [
	route(
		"GET",
		"/api/chat/:id/turns/stream",
		async ({ id }, ctx) => {
			await ctx.service.streamTurn(id, ctx.req, ctx.res);
		},
		{ validators: ID_VALIDATOR },
	),
	route(
		"GET",
		"/api/chat/:id/turns",
		({ id }, ctx) => {
			respond(ctx.res, 200, { running: ctx.service.turnProgress(id) ?? null });
		},
		{ validators: ID_VALIDATOR },
	),
	route(
		"GET",
		"/api/chat/:id",
		async ({ id }, ctx) => {
			respond(ctx.res, 200, await ctx.service.get(id));
		},
		{ validators: ID_VALIDATOR },
	),
	route(
		"DELETE",
		"/api/chat/:id",
		async ({ id }, ctx) => {
			if (ctx.req.headers["x-conduit-chat"] !== "1") {
				throw new ChatError(403, "Chat request header required.");
			}
			await ctx.service.remove(id);
			respond(ctx.res, 200, { deleted: true });
		},
		{ validators: ID_VALIDATOR },
	),
	// Legacy POST /api/chat/:id was removed in Track 1; preserve explicit 404 (not 405).
	route(
		"POST",
		"/api/chat/:id",
		async (_params, ctx) => {
			await readChatJsonBody(ctx.req);
			throw new ChatError(404, "Unknown Chat operation.");
		},
		{ validators: ID_VALIDATOR },
	),
	route("POST", "/api/chat", async (_params, ctx) => {
		const body = await readChatJsonBody(ctx.req);
		if ("branch" in body) {
			const { branch } = parseObject(body, CREATE_BRANCH_SCHEMA);
			respond(ctx.res, 201, await ctx.service.create(false, branch));
			return;
		}
		const options = parseObject(body, CREATE_OPTION_SCHEMA);
		respond(ctx.res, 201, await ctx.service.create(options.temporary === true));
	}),
	route(
		"POST",
		"/api/chat/:id/search",
		async ({ id }, ctx) => {
			const { query, allowSecretsOnce } = parseObject(
				await readChatJsonBody(ctx.req),
				SEARCH_SCHEMA,
			);
			const result =
				allowSecretsOnce !== undefined
					? await ctx.service.lookup(id, query, { allowSecretsOnce })
					: await ctx.service.lookup(id, query);
			respond(ctx.res, 200, result);
		},
		{ validators: ID_VALIDATOR },
	),
	route(
		"POST",
		"/api/chat/:id/search/read",
		async ({ id }, ctx) => {
			const { searchId, index } = parseObject(
				await readChatJsonBody(ctx.req),
				SEARCH_READ_SCHEMA,
			);
			respond(ctx.res, 200, await ctx.service.readSource(id, searchId, index));
		},
		{ validators: ID_VALIDATOR },
	),
	route(
		"POST",
		"/api/chat/:id/file-review",
		async ({ id }, ctx) => {
			const { prompt, files } = parseObject(
				await readChatJsonBody(ctx.req),
				FILE_REVIEW_SCHEMA,
			);
			respond(
				ctx.res,
				200,
				await ctx.service.reviewDocuments(id, prompt, files),
			);
		},
		{ validators: ID_VALIDATOR },
	),
	route(
		"POST",
		"/api/chat/:id/voice/offer",
		async ({ id }, ctx) => {
			const { sdp } = parseObject(
				await readChatJsonBody(ctx.req),
				VOICE_OFFER_SCHEMA,
			);
			await ctx.service.get(id);
			respond(ctx.res, 200, await offerVoice(sdp));
		},
		{ validators: ID_VALIDATOR },
	),
	route(
		"POST",
		"/api/chat/:id/voice/interrupt",
		async ({ id }, ctx) => {
			const { requestId, played } = parseObject(
				await readChatJsonBody(ctx.req),
				VOICE_INTERRUPT_SCHEMA,
			);
			respond(
				ctx.res,
				200,
				await ctx.service.interruptVoice(id, requestId, played),
			);
		},
		{ validators: ID_VALIDATOR },
	),
	route(
		"POST",
		"/api/chat/:id/turns",
		async ({ id }, ctx) => {
			const turn = readTurn(await readChatJsonBody(ctx.req));
			respond(ctx.res, 202, await ctx.service.startTurn(id, turn));
		},
		{ validators: ID_VALIDATOR },
	),
	route(
		"POST",
		"/api/chat/:id/turns/stop",
		async ({ id }, ctx) => {
			const { requestId } = parseObject(
				await readChatJsonBody(ctx.req),
				TURN_STOP_SCHEMA,
			);
			respond(ctx.res, 200, await ctx.service.stopTurn(id, requestId));
		},
		{ validators: ID_VALIDATOR },
	),
	route(
		"POST",
		"/api/chat/:id/context/preview",
		async ({ id }, ctx) => {
			const parsed = parseObject(
				await readChatJsonBody(ctx.req),
				CONTEXT_PREVIEW_SCHEMA,
			);
			const previewOptions =
				parsed.model !== undefined ||
				parsed.stagedBytes !== undefined ||
				parsed.attachments !== undefined ||
				parsed.searchId !== undefined ||
				parsed.documentApproval !== undefined
					? {
							...(parsed.model !== undefined && { model: parsed.model }),
							...(parsed.stagedBytes !== undefined && {
								stagedBytes: parsed.stagedBytes,
							}),
							...(parsed.attachments !== undefined && {
								attachments: readAttachments(parsed.attachments),
							}),
							...(parsed.searchId !== undefined && {
								searchId: parsed.searchId,
							}),
							...(parsed.documentApproval !== undefined && {
								documentApproval: readApproval(parsed.documentApproval),
							}),
						}
					: undefined;
			respond(
				ctx.res,
				200,
				previewOptions
					? await ctx.service.previewContext(
							id,
							parsed.draft,
							parsed.editFrom,
							parsed.voice,
							previewOptions,
						)
					: await ctx.service.previewContext(
							id,
							parsed.draft,
							parsed.editFrom,
							parsed.voice,
						),
			);
		},
		{ validators: ID_VALIDATOR },
	),
	route(
		"POST",
		"/api/chat/:id/context",
		async ({ id }, ctx) => {
			const { index, change, revision, documentId } = parseObject(
				await readChatJsonBody(ctx.req),
				CONTEXT_UPDATE_SCHEMA,
			);
			respond(
				ctx.res,
				200,
				documentId !== undefined
					? await ctx.service.updateContext(
							id,
							index,
							change,
							revision,
							documentId,
						)
					: await ctx.service.updateContext(id, index, change, revision),
			);
		},
		{ validators: ID_VALIDATOR },
	),
	route(
		"POST",
		"/api/chat/:id/metadata",
		async ({ id }, ctx) => {
			const changes = parseObject(
				await readChatJsonBody(ctx.req),
				METADATA_SCHEMA,
			);
			respond(ctx.res, 200, await ctx.service.editMetadata(id, changes));
		},
		{ validators: ID_VALIDATOR },
	),
];

function isKnownChatPath(pathname: string): boolean {
	return CHAT_ROUTES.some(
		(entry) =>
			matchRoute(pathname, entry.pattern, {
				validators: entry.validators,
				decode: entry.decode,
			}) !== null,
	);
}

export async function handleChatApi(
	service: ChatService | undefined,
	path: string,
	req: IncomingMessage,
	res: ServerResponse,
) {
	try {
		const root = "/api/chat";
		if (service && (await handleChatFiles(service, path, req, res, respond))) {
			return;
		}
		if (path === `${root}/research/status` && req.method === "GET") {
			const reqUrl = new URL(req.url ?? path, "http://localhost");
			const fresh = reqUrl.searchParams.get("fresh") === "1";
			let posture: MullvadHealthPosture;
			if (service && typeof service.getResearchStatus === "function") {
				posture = await service.getResearchStatus({ force: fresh });
			} else if (service) {
				const verified = await service.verifyResearchExit();
				posture = {
					configured: service.searchEnabled,
					status: !service.searchEnabled
						? "unconfigured"
						: verified
							? "verified"
							: "blocked",
					checkedAt: Date.now(),
					ttlMs: DEFAULT_HEALTH_TTL_MS,
					...(!verified &&
						service.searchEnabled && { errorCode: "exit_unverified" }),
				};
			} else {
				posture = {
					configured: false,
					status: "unconfigured",
					checkedAt: Date.now(),
					ttlMs: DEFAULT_HEALTH_TTL_MS,
				};
			}
			respond(res, 200, {
				mullvad: posture.status === "verified",
				status: posture.status,
				configured: posture.configured,
				checkedAt: posture.checkedAt,
				...(posture.errorCode !== undefined && {
					errorCode: posture.errorCode,
				}),
			});
			return;
		}
		if (path === root && req.method === "GET") {
			respond(res, 200, {
				enabled: !!service,
				searchEnabled: service?.searchEnabled ?? false,
				filesEnabled: service?.files.enabled ?? false,
				contextEnabled: !!service,
				voiceEnabled: !!service && !!voiceWorkerPort(),
				models: service?.models ?? [],
				reasoningEnabled: service?.reasoningEnabled ?? false,
				ocrEnabled: service?.files.ocrEnabled ?? false,
				conversations:
					(await service?.list(
						new URL(req.url ?? root, "http://localhost").searchParams
							.get("q")
							?.slice(0, 240),
					)) ?? [],
			});
			return;
		}
		if (!service) {
			if (!isKnownChatPath(path)) {
				throw new ChatError(404, "Unknown Chat operation.");
			}
			throw new ChatError(503, "Chat is not configured.");
		}

		const outcome = await dispatchRoutes(path, req.method, CHAT_ROUTES, {
			service,
			req,
			res,
		});
		if (outcome.status === "method_not_allowed") {
			throw new ChatError(405, "Unsupported method.");
		}
		if (outcome.status === "not_found") {
			throw new ChatError(404, "Unknown Chat operation.");
		}
	} catch (err) {
		if (res.destroyed || res.writableEnded) return;
		if (res.headersSent) {
			res.destroy();
			return;
		}
		const isClientError =
			err instanceof ChatError || err instanceof HttpValidationError;
		respond(res, isClientError ? err.status : 500, {
			message: isClientError
				? err.message
				: "Chat could not complete this request.",
			...(err instanceof ChatError && err.code && { code: err.code }),
			...(err instanceof ChatError && err.details && { details: err.details }),
		});
	}
}

const TURN_SCALAR_SCHEMA = {
	errorMessage: "Invalid chat turn.",
	fields: {
		requestId: v.uuid().required(),
		model: v.string({ pattern: MODEL_ID_PATTERN }).optional(),
		voice: v.literal(true).optional(),
		reasoning: v.enumOf(["low", "high"] as const).optional(),
		text: v.string().optional(),
		searchId: v.string().optional(),
		editFrom: v.int({ min: 0 }).optional(),
		regenerate: v.literal(true).optional(),
		retry: v.literal(true).optional(),
		allowSecretsOnce: v.boolean().optional(),
		deleteFilesOnEnd: v.boolean().optional(),
		pinDocuments: v.boolean().optional(),
		// Pass through raw nested fields so scalar & cross-field checks run first
		attachments: v.custom((value) => value).optional(),
		files: v.custom((value) => value).optional(),
		documentApproval: v.custom((value) => value).optional(),
	},
	refine: (
		parsed: { regenerate?: true; retry?: true; text?: string },
		raw: Record<string, unknown>,
	) => {
		if (parsed.regenerate || parsed.retry) {
			if (parsed.regenerate && parsed.retry) return false;
			const allowed = new Set([
				"requestId",
				parsed.regenerate ? "regenerate" : "retry",
				"allowSecretsOnce",
			]);
			return Object.keys(raw).every((key) => allowed.has(key));
		}
		return typeof parsed.text === "string";
	},
};

function readTurn(body: Record<string, unknown>): ChatTurnRequest {
	const parsed = parseObject(body, TURN_SCALAR_SCHEMA);
	return {
		requestId: parsed.requestId,
		...(parsed.model !== undefined && { model: parsed.model }),
		...(parsed.voice === true && { voice: true as const }),
		...(parsed.reasoning !== undefined && { reasoning: parsed.reasoning }),
		...(parsed.text !== undefined && { text: parsed.text }),
		...(parsed.attachments !== undefined && {
			attachments: readAttachments(parsed.attachments),
		}),
		...(parsed.files !== undefined && { files: readFiles(parsed.files) }),
		...(parsed.documentApproval !== undefined && {
			documentApproval: readApproval(parsed.documentApproval),
		}),
		...(parsed.searchId !== undefined && { searchId: parsed.searchId }),
		...(parsed.editFrom !== undefined && { editFrom: parsed.editFrom }),
		...(parsed.regenerate === true && { regenerate: true }),
		...(parsed.retry === true && { retry: true }),
		...(parsed.allowSecretsOnce === true && { allowSecretsOnce: true }),
		...(parsed.deleteFilesOnEnd === true && { deleteFilesOnEnd: true }),
		...(parsed.pinDocuments === true && { pinDocuments: true }),
	};
}

function readAttachments(input: unknown): ChatAttachment[] {
	if (input === undefined) return [];
	if (!Array.isArray(input) || input.length > 4) {
		throw new ChatError(400, "Attach up to four text files of 16 KB each.");
	}
	return input.map((item: unknown) => {
		if (!item || typeof item !== "object" || Array.isArray(item)) {
			throw new ChatError(400, "Invalid text attachment.");
		}
		const { name, text } = item as Partial<ChatAttachment>;
		if (
			typeof name !== "string" ||
			name.length === 0 ||
			name.length > 255 ||
			[...name].some((character) => {
				const code = character.charCodeAt(0);
				return code < 32 || code === 127;
			}) ||
			typeof text !== "string" ||
			Buffer.byteLength(text) > 16_000 ||
			text.includes("\0")
		) {
			throw new ChatError(400, "Invalid text attachment.");
		}
		return { name, text };
	});
}

function readFiles(input: unknown): ChatFileSelection[] {
	if (!Array.isArray(input) || input.length > 4) {
		throw new ChatError(400, "Include up to four PDFs per message.");
	}
	const seen = new Set<string>();
	return input.map((item: unknown) => {
		if (!item || typeof item !== "object" || Array.isArray(item)) {
			throw new ChatError(400, "Invalid PDF selection.");
		}
		const { id, pages } = item as { id?: unknown; pages?: unknown };
		if (
			!isUuid(id) ||
			seen.has(id) ||
			(pages !== undefined &&
				(!Array.isArray(pages) ||
					!pages.length ||
					pages.length > 8 ||
					pages.some(
						(page) => !Number.isInteger(page) || page < 1 || page > 200,
					)))
		) {
			throw new ChatError(
				400,
				"Choose unique PDFs and up to eight valid page numbers per PDF.",
			);
		}
		seen.add(id);
		return { id, ...(Array.isArray(pages) && { pages: [...new Set(pages)] }) };
	});
}

function readApproval(input: unknown): ChatDocumentApproval {
	const invalid = () =>
		new ChatError(400, "Choose valid excerpts from the PDF review.");
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		throw invalid();
	}
	const { reviewId, documents } = input as {
		reviewId?: unknown;
		documents?: unknown;
	};
	if (
		!isUuid(reviewId) ||
		!Array.isArray(documents) ||
		documents.length < 1 ||
		documents.length > 4
	) {
		throw invalid();
	}
	const ids = new Set<string>();
	const parsed = documents.map((document: unknown) => {
		if (!document || typeof document !== "object") throw invalid();
		const { id, pages } = document as { id?: unknown; pages?: unknown };
		if (
			!isUuid(id) ||
			ids.has(id) ||
			!Array.isArray(pages) ||
			pages.length < 1 ||
			pages.length > 8
		) {
			throw invalid();
		}
		ids.add(id);
		const seen = new Set<number>();
		return {
			id,
			pages: pages.map((item: unknown) => {
				if (!item || typeof item !== "object") throw invalid();
				const { page, excerpt } = item as { page?: unknown; excerpt?: unknown };
				if (
					typeof page !== "number" ||
					!Number.isInteger(page) ||
					page < 1 ||
					page > 200 ||
					seen.has(page) ||
					typeof excerpt !== "string" ||
					!excerpt.trim() ||
					excerpt.length > 2400
				) {
					throw invalid();
				}
				seen.add(page);
				return { page, excerpt };
			}),
		};
	});
	return { reviewId, documents: parsed };
}
