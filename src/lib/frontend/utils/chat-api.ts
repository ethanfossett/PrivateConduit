import type {
	ChatAttachment,
	ChatContextChange,
	ChatContextPreview,
	ChatConversation,
	ChatDocumentApproval,
	ChatDocumentReview,
	ChatFileSelection,
	ChatModel,
	ChatSearchResult,
	ChatSummary,
	ChatTurnRequest,
} from "../../chat/types.js";
import type { ProjectsListResponse } from "../../shared-types.js";

export class ChatApiError extends Error {
	readonly status: number;
	readonly code?: string;
	readonly details?: Record<string, unknown>;

	constructor(
		status: number,
		message: string,
		code?: string,
		details?: Record<string, unknown>,
	) {
		super(message);
		this.name = "ChatApiError";
		this.status = status;
		if (code !== undefined) this.code = code;
		if (details !== undefined) this.details = details;
	}
}

export interface ChatRequestOptions {
	method?: "GET" | "POST" | "DELETE" | undefined;
	body?: unknown;
	signal?: AbortSignal | undefined;
	timeoutMs?: number | undefined;
	onUnauthorized?: (() => void) | undefined;
	fetchImpl?: typeof fetch | undefined;
}

export interface ChatBootstrapResponse {
	enabled: boolean;
	searchEnabled: boolean;
	filesEnabled?: boolean;
	ocrEnabled?: boolean;
	contextEnabled?: boolean;
	reasoningEnabled?: boolean;
	voiceEnabled?: boolean;
	models?: ChatModel[];
	conversations: ChatSummary[];
}

export interface ChatTurnSnapshotPayload {
	turn?: { id?: string; status?: string; reply?: string };
}

export interface ChatTurnDeltaPayload {
	id?: string;
	offset?: number;
	delta?: string;
}

export interface ChatTurnTerminalPayload {
	chat?: ChatConversation;
}

export interface ChatTurnStreamCallbacks {
	onSnapshot: (payload: ChatTurnSnapshotPayload) => void;
	onDelta: (payload: ChatTurnDeltaPayload) => void;
	onTerminal: (
		kind: "done" | "stopped" | "failed",
		payload: ChatTurnTerminalPayload,
	) => void;
	onMalformed: () => void;
	onError: () => void;
}

export interface ChatTurnStreamHandle {
	close: () => void;
}

function buildAbortSignal(
	signal: AbortSignal | undefined,
	timeoutMs: number | undefined,
): AbortSignal | undefined {
	if (timeoutMs === undefined) return signal;
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	if (!signal) return timeoutSignal;
	return AbortSignal.any([signal, timeoutSignal]);
}

function extractErrorDetails(payload: unknown): {
	message: string;
	code?: string;
	details?: Record<string, unknown>;
} {
	if (payload && typeof payload === "object") {
		const record = payload as Record<string, unknown>;
		const topCode =
			typeof record["code"] === "string" ? record["code"] : undefined;
		const topDetails =
			record["details"] &&
			typeof record["details"] === "object" &&
			!Array.isArray(record["details"])
				? (record["details"] as Record<string, unknown>)
				: undefined;
		if (typeof record["message"] === "string" && record["message"]) {
			return {
				message: record["message"],
				...(topCode !== undefined && { code: topCode }),
				...(topDetails !== undefined && { details: topDetails }),
			};
		}
		const nested = record["error"];
		if (nested && typeof nested === "object") {
			const errRecord = nested as Record<string, unknown>;
			const message =
				typeof errRecord["message"] === "string" && errRecord["message"]
					? errRecord["message"]
					: "Chat is unavailable.";
			const code =
				typeof errRecord["code"] === "string" ? errRecord["code"] : topCode;
			const details =
				errRecord["details"] &&
				typeof errRecord["details"] === "object" &&
				!Array.isArray(errRecord["details"])
					? (errRecord["details"] as Record<string, unknown>)
					: topDetails;
			return {
				message,
				...(code !== undefined && { code }),
				...(details !== undefined && { details }),
			};
		}
	}
	return { message: "Chat is unavailable." };
}

export async function chatRequest<T>(
	path = "",
	options: ChatRequestOptions = {},
): Promise<T> {
	const doFetch = options.fetchImpl ?? fetch;
	const headers: Record<string, string> = {
		"X-Conduit-Chat": "1",
	};
	if (options.body !== undefined) {
		headers["Content-Type"] = "application/json";
	}
	const signal = buildAbortSignal(options.signal, options.timeoutMs);
	const response = await doFetch(`/api/chat${path}`, {
		method: options.method ?? "GET",
		headers,
		...(options.body !== undefined && { body: JSON.stringify(options.body) }),
		...(signal !== undefined && { signal }),
	});
	if (response.status === 401) {
		options.onUnauthorized?.();
		throw new ChatApiError(401, "Sign in again to open Chat.", "AUTH_REQUIRED");
	}
	const result: unknown = await response.json().catch(() => {
		throw new ChatApiError(
			response.status,
			"Chat returned an unreadable response.",
		);
	});
	if (!response.ok) {
		const { message, code, details } = extractErrorDetails(result);
		throw new ChatApiError(response.status, message, code, details);
	}
	return result as T;
}

export function openChatTurnStream(
	chatId: string,
	callbacks: ChatTurnStreamCallbacks,
	EventSourceCtor?: typeof EventSource,
): ChatTurnStreamHandle | null {
	const Ctor =
		EventSourceCtor ??
		(typeof EventSource !== "undefined" ? EventSource : undefined);
	if (!Ctor) return null;

	const es = new Ctor(`/api/chat/${encodeURIComponent(chatId)}/turns/stream`);
	let closed = false;

	const handleSnapshot = (event: Event) => {
		if (closed || !(event instanceof MessageEvent)) return;
		try {
			const payload = JSON.parse(String(event.data)) as ChatTurnSnapshotPayload;
			callbacks.onSnapshot(payload);
		} catch {
			close();
			callbacks.onMalformed();
		}
	};

	const handleDelta = (event: Event) => {
		if (closed || !(event instanceof MessageEvent)) return;
		try {
			const payload = JSON.parse(String(event.data)) as ChatTurnDeltaPayload;
			callbacks.onDelta(payload);
		} catch {
			close();
			callbacks.onMalformed();
		}
	};

	const makeTerminalHandler =
		(kind: "done" | "stopped" | "failed") => (event: Event) => {
			if (closed || !(event instanceof MessageEvent)) return;
			close();
			try {
				const payload = JSON.parse(
					String(event.data),
				) as ChatTurnTerminalPayload;
				callbacks.onTerminal(kind, payload);
			} catch {
				callbacks.onMalformed();
			}
		};

	const handleDone = makeTerminalHandler("done");
	const handleStopped = makeTerminalHandler("stopped");
	const handleFailed = makeTerminalHandler("failed");

	const close = () => {
		if (closed) return;
		closed = true;
		es.removeEventListener("snapshot", handleSnapshot);
		es.removeEventListener("delta", handleDelta);
		es.removeEventListener("done", handleDone);
		es.removeEventListener("stopped", handleStopped);
		es.removeEventListener("failed", handleFailed);
		es.onerror = null;
		es.close();
	};

	es.addEventListener("snapshot", handleSnapshot);
	es.addEventListener("delta", handleDelta);
	es.addEventListener("done", handleDone);
	es.addEventListener("stopped", handleStopped);
	es.addEventListener("failed", handleFailed);
	es.onerror = () => {
		if (closed) return;
		close();
		callbacks.onError();
	};

	return { close };
}

export interface CreateChatApiOptions {
	onUnauthorized?: (() => void) | undefined;
	fetchImpl?: typeof fetch | undefined;
	EventSourceCtor?: typeof EventSource | undefined;
}

export function createChatApi(options: CreateChatApiOptions = {}) {
	const req = <T>(
		path = "",
		method: "GET" | "POST" | "DELETE" = "GET",
		body?: unknown,
	) =>
		chatRequest<T>(path, {
			method,
			body,
			onUnauthorized: options.onUnauthorized,
			fetchImpl: options.fetchImpl,
		});

	return {
		bootstrap(query?: string) {
			return req<ChatBootstrapResponse>(
				query ? `?q=${encodeURIComponent(query)}` : "",
			);
		},
		getResearchStatus(opts?: { fresh?: boolean }) {
			return req<{ mullvad: boolean }>(
				opts?.fresh ? "/research/status?fresh=1" : "/research/status",
			);
		},
		createConversation(
			input:
				| { temporary: boolean }
				| { branch: { id: string; through: number } },
		) {
			return req<ChatConversation>("", "POST", input);
		},
		getConversation(id: string) {
			return req<ChatConversation>(`/${encodeURIComponent(id)}`);
		},
		deleteConversation(id: string) {
			return req<{ deleted: boolean }>(`/${encodeURIComponent(id)}`, "DELETE");
		},
		updateMetadata(
			id: string,
			changes: { title?: string; pinned?: boolean; archived?: boolean },
		) {
			return req<ChatConversation>(
				`/${encodeURIComponent(id)}/metadata`,
				"POST",
				changes,
			);
		},
		updateContext(
			id: string,
			body: {
				index?: number;
				change: ChatContextChange;
				revision: number;
				documentId?: string;
			},
		) {
			return req<ChatConversation>(
				`/${encodeURIComponent(id)}/context`,
				"POST",
				body,
			);
		},
		previewContext(
			id: string,
			body: {
				draft: string;
				editFrom?: number;
				voice?: true;
				model?: string;
				stagedBytes?: number;
				attachments?: ChatAttachment[];
				searchId?: string;
				documentApproval?: ChatDocumentApproval;
			},
		) {
			return req<ChatContextPreview>(
				`/${encodeURIComponent(id)}/context/preview`,
				"POST",
				body,
			);
		},
		searchWeb(
			id: string,
			query: string,
			opts?: { allowSecretsOnce?: boolean },
		) {
			return req<ChatSearchResult>(
				`/${encodeURIComponent(id)}/search`,
				"POST",
				{
					query,
					...(opts?.allowSecretsOnce === true && { allowSecretsOnce: true }),
				},
			);
		},
		readSearchSource(id: string, searchId: string, index: number) {
			return req<ChatSearchResult>(
				`/${encodeURIComponent(id)}/search/read`,
				"POST",
				{ searchId, index },
			);
		},
		reviewDocuments(id: string, prompt: string, files: ChatFileSelection[]) {
			return req<ChatDocumentReview>(
				`/${encodeURIComponent(id)}/file-review`,
				"POST",
				{ prompt, files },
			);
		},
		getTurnProgress(id: string) {
			return req<{ running: { id: string; reply?: string } | null }>(
				`/${encodeURIComponent(id)}/turns`,
			);
		},
		startTurn(id: string, request: ChatTurnRequest) {
			return req<ChatConversation>(
				`/${encodeURIComponent(id)}/turns`,
				"POST",
				request,
			);
		},
		stopTurn(id: string, requestId: string) {
			return req<ChatConversation>(
				`/${encodeURIComponent(id)}/turns/stop`,
				"POST",
				{ requestId },
			);
		},
		interruptVoice(id: string, requestId: string, played: number) {
			return req<ChatConversation>(
				`/${encodeURIComponent(id)}/voice/interrupt`,
				"POST",
				{ requestId, played },
			);
		},
		offerVoice(id: string, sdp: string) {
			return req<{ sdp: string }>(
				`/${encodeURIComponent(id)}/voice/offer`,
				"POST",
				{ sdp },
			);
		},
		openTurnStream(id: string, callbacks: ChatTurnStreamCallbacks) {
			return openChatTurnStream(id, callbacks, options.EventSourceCtor);
		},
		async listCodeProjects(): Promise<ProjectsListResponse> {
			const doFetch = options.fetchImpl ?? fetch;
			const response = await doFetch("/api/projects");
			if (response.status === 401) {
				options.onUnauthorized?.();
				throw new ChatApiError(
					401,
					"Sign in again to open Chat.",
					"AUTH_REQUIRED",
				);
			}
			if (!response.ok) {
				throw new ChatApiError(
					response.status,
					"Could not load Code projects.",
				);
			}
			return (await response.json()) as ProjectsListResponse;
		},
	};
}

export type ChatApiClient = ReturnType<typeof createChatApi>;
