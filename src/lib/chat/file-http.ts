import type { IncomingMessage, ServerResponse } from "node:http";
import { BodyTooLargeError, readRawBody } from "../server/http-utils.js";
import { parseObject, readJsonObject, v } from "../server/http-validation.js";
import {
	CHAT_ID_PATTERN,
	dispatchRoutes,
	matchRoute,
	POSITIVE_INT_PATTERN,
	type RouteEntry,
	route,
} from "../server/route-match.js";
import { ChatError } from "./errors.js";
import { MAX_FILE_BYTES } from "./files.js";
import type { ChatService } from "./service.js";

interface FileRouteContext {
	service: ChatService;
	url: URL;
	req: IncomingMessage;
	res: ServerResponse;
	respond: (res: ServerResponse, status: number, value: unknown) => void;
}

const FILE_ID_VALIDATOR = { id: CHAT_ID_PATTERN };
const CHAT_ID_VALIDATOR = { chatId: CHAT_ID_PATTERN };
const FILE_PAGE_VALIDATORS = {
	id: CHAT_ID_PATTERN,
	page: POSITIVE_INT_PATTERN,
};

const FILE_UPDATE_SCHEMA = {
	errorMessage: "Invalid file details.",
	fields: {
		name: v.string({ nonEmptyTrimmed: true, maxLength: 120 }).optional(),
		saved: v.boolean().optional(),
		autoDelete: v.boolean().optional(),
	},
};

const FILE_GET_ROUTES: readonly RouteEntry<FileRouteContext>[] = [
	route("GET", "/api/chat/files", async (_params, ctx) => {
		ctx.respond(ctx.res, 200, {
			files: await ctx.service.files.list(
				ctx.url.searchParams.get("q")?.slice(0, 160) ?? "",
				undefined,
				ctx.url.searchParams.get("scope") === "all",
			),
		});
	}),
	route(
		"GET",
		"/api/chat/:chatId/files",
		async ({ chatId }, ctx) => {
			const chat = await ctx.service.get(chatId);
			if (chat.temporary) {
				throw new ChatError(
					403,
					"Temporary chats stay outside the file library.",
				);
			}
			ctx.respond(ctx.res, 200, {
				files: await ctx.service.files.list(
					ctx.url.searchParams.get("q")?.slice(0, 160) ?? "",
					chatId,
					ctx.url.searchParams.get("scope") === "all",
				),
			});
		},
		{ validators: CHAT_ID_VALIDATOR },
	),
	route(
		"GET",
		"/api/chat/files/:id/download",
		async ({ id }, ctx) => {
			const { file, bytes } = await ctx.service.files.content(id);
			ctx.res.writeHead(200, {
				"Content-Type": "application/pdf",
				"Content-Disposition": `attachment; filename="document.pdf"; filename*=UTF-8''${encodeURIComponent(file.name).replaceAll("'", "%27")}`,
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
			});
			ctx.res.end(bytes);
		},
		{ validators: FILE_ID_VALIDATOR },
	),
	route(
		"GET",
		"/api/chat/files/:id/page/:page",
		async ({ id, page }, ctx) => {
			const image = await ctx.service.files.page(id, Number(page));
			ctx.res.writeHead(200, {
				"Content-Type": "image/png",
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
			});
			ctx.res.end(image);
		},
		{ validators: FILE_PAGE_VALIDATORS },
	),
	route(
		"GET",
		"/api/chat/files/:id",
		async ({ id }, ctx) => {
			const file = await ctx.service.files.details(id);
			ctx.respond(ctx.res, 200, { file, uses: await ctx.service.fileUses(id) });
		},
		{ validators: FILE_ID_VALIDATOR },
	),
];

const FILE_MUTATION_ROUTES: readonly RouteEntry<FileRouteContext>[] = [
	route(
		"POST",
		"/api/chat/files/:id/page/:page/text",
		async ({ id, page }, ctx) => {
			const chatId = ctx.url.searchParams.get("chat") ?? undefined;
			if (chatId !== undefined && !CHAT_ID_PATTERN.test(chatId)) {
				throw new ChatError(400, "Invalid conversation.");
			}
			ctx.respond(
				ctx.res,
				200,
				await ctx.service.readPdfText(id, Number(page), chatId),
			);
		},
		{ validators: FILE_PAGE_VALIDATORS },
	),
	route(
		"POST",
		"/api/chat/:chatId/files",
		async ({ chatId }, ctx) => {
			if (
				ctx.req.headers["content-type"]?.split(";")[0] !== "application/pdf"
			) {
				throw new ChatError(415, "Choose a PDF to upload.");
			}
			if (Number(ctx.req.headers["content-length"]) > MAX_FILE_BYTES) {
				throw new ChatError(413, "Choose a PDF of up to 10 MB.");
			}
			const name =
				ctx.url.searchParams.get("name")?.slice(0, 255) ?? "Document.pdf";
			await ctx.service.get(chatId);
			let data: Buffer;
			try {
				data = await readRawBody(ctx.req, MAX_FILE_BYTES);
			} catch (err) {
				if (
					err instanceof BodyTooLargeError ||
					(err instanceof Error && /too large/i.test(err.message))
				) {
					ctx.res.setHeader("Connection", "close");
					throw new ChatError(413, "Choose a PDF of up to 10 MB.");
				}
				throw err;
			}
			ctx.respond(
				ctx.res,
				201,
				await ctx.service.uploadFile(chatId, name, data),
			);
		},
		{ validators: CHAT_ID_VALIDATOR },
	),
	route(
		"DELETE",
		"/api/chat/files/:id",
		async ({ id }, ctx) => {
			await ctx.service.deleteFile(
				id,
				ctx.url.searchParams.get("removeExcerpts") === "1",
			);
			ctx.respond(ctx.res, 200, { deleted: true });
		},
		{ validators: FILE_ID_VALIDATOR },
	),
	route(
		"POST",
		"/api/chat/files/:id",
		async ({ id }, ctx) => {
			const raw = await readJsonObject(ctx.req, {
				maxBytes: 2048,
				invalidJsonMessage: "Invalid file details.",
				requireJsonContentType: {
					status: 415,
					message: "File changes require JSON.",
				},
			});
			const changes = parseObject(raw, FILE_UPDATE_SCHEMA);
			ctx.respond(ctx.res, 200, {
				file: await ctx.service.updateFile(id, changes),
			});
		},
		{ validators: FILE_ID_VALIDATOR },
	),
];

export async function handleChatFiles(
	service: ChatService,
	path: string,
	req: IncomingMessage,
	res: ServerResponse,
	respond: (res: ServerResponse, status: number, value: unknown) => void,
): Promise<boolean> {
	const root = "/api/chat/files";
	const isUploadPath =
		matchRoute(path, "/api/chat/:chatId/files", {
			validators: CHAT_ID_VALIDATOR,
		}) !== null;
	if (!isUploadPath && path !== root && !path.startsWith(`${root}/`)) {
		return false;
	}

	const ctx: FileRouteContext = {
		service,
		url: new URL(req.url ?? path, "http://localhost"),
		req,
		res,
		respond,
	};

	if (req.method === "GET") {
		const outcome = await dispatchRoutes(path, "GET", FILE_GET_ROUTES, ctx);
		if (outcome.status !== "handled") {
			throw new ChatError(404, "PDF not found.");
		}
		return true;
	}

	if (req.headers["x-conduit-chat"] !== "1") {
		throw new ChatError(403, "Chat request header required.");
	}
	const outcome = await dispatchRoutes(
		path,
		req.method,
		FILE_MUTATION_ROUTES,
		ctx,
	);
	if (outcome.status !== "handled") {
		throw new ChatError(405, "Unsupported file operation.");
	}
	return true;
}
