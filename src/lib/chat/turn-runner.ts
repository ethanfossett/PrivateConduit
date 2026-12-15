import type { IncomingMessage, ServerResponse } from "node:http";
import { formatSecretBlockSummary } from "../privacy/code-outbound-guard.js";
import { scanOutboundPayload } from "../privacy/secret-scanner.js";
import type { ChatGenerateFn } from "./config.js";
import {
	MAX_PINNED_DOCUMENTS,
	MAX_PINNED_DOCUMENTS_BYTES,
	measurePinnedDocumentsBytes,
} from "./context.js";
import type { DocumentReviews } from "./document-review.js";
import { ChatError } from "./errors.js";
import { type ChatFiles, documentCitations } from "./files.js";
import type { KeyedLock, ReadWriteLock } from "./locks.js";
import { ChatStreamError } from "./nodecode-stream.js";
import {
	type BuiltTurnPrompt,
	MAX_INPUT,
	MAX_REPLY,
	MAX_TURNS,
	type TurnPromptBuilder,
} from "./prompt-builder.js";
import type { ChatSearch } from "./search.js";
import type { ChatTurnStreamBroker } from "./turn-stream.js";
import type {
	ChatConversation,
	ChatDocumentContext,
	ChatMessage,
	ChatModel,
	ChatPinnedDocument,
	ChatReasoning,
	ChatTurn,
	ChatTurnRequest,
} from "./types.js";

const MAX_ACTIVE_TURNS = 4;
const MAX_RECEIPTS = 250;
const MAX_CONVERSATION_TEXT_BYTES = 500_000;
const KEEP_RAW_SOURCED_TURNS = 2;

/**
 * Measure conversational text size without counting redundant historical
 * inline PDF/attachment/web excerpt copies against the 500 KB wall.
 */
export function measureConversationTextBytes(
	messages: readonly ChatMessage[],
): number {
	let total = 0;
	for (const msg of messages) {
		total += Buffer.byteLength(msg.text) + 128;
	}
	return total;
}

/**
 * Strip redundant raw PDF/attachment/web excerpt payloads from older historical
 * messages while preserving metadata stubs, fileCitations, and the newest
 * sourced user turns (so regeneration and PDF pinning remain intact).
 */
export function compactHistoricalBlobs(
	messages: readonly ChatMessage[],
): ChatMessage[] {
	const sourcedUserIndices: number[] = [];
	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		if (
			msg?.role === "user" &&
			(msg.documents?.length || msg.attachments?.length || msg.sourceContext)
		) {
			sourcedUserIndices.push(i);
		}
	}
	if (sourcedUserIndices.length <= KEEP_RAW_SOURCED_TURNS) {
		return [...messages];
	}
	const preserveSet = new Set(
		sourcedUserIndices.slice(-KEEP_RAW_SOURCED_TURNS),
	);
	return messages.map((msg, index) => {
		if (msg.role !== "user" || preserveSet.has(index)) return msg;
		const hasCompactable =
			msg.documents?.some((d) => d.pages.some((p) => p.excerpt.length > 0)) ||
			msg.attachments?.some((a) => a.text.length > 0) ||
			msg.sourceContext?.sources.some((s) => Boolean(s.excerpt));
		if (!hasCompactable) return msg;
		return {
			...msg,
			...(msg.documents && {
				documents: msg.documents.map((doc) => ({
					id: doc.id,
					name: doc.name,
					pages: doc.pages.map(({ page }) => ({ page, excerpt: "" })),
				})),
			}),
			...(msg.attachments && {
				attachments: msg.attachments.map(({ name }) => ({ name, text: "" })),
			}),
			...(msg.sourceContext && {
				sourceContext: {
					query: msg.sourceContext.query,
					sources: msg.sourceContext.sources.map(({ url, title, snippet }) => ({
						url,
						title,
						snippet,
					})),
				},
			}),
		};
	});
}

export function mergePinnedDocuments(
	existing: readonly ChatPinnedDocument[] | undefined,
	incoming: readonly ChatDocumentContext[],
	now: number,
): ChatPinnedDocument[] {
	const merged = new Map<string, ChatPinnedDocument>();
	for (const doc of existing ?? []) {
		merged.set(doc.id, doc);
	}
	for (const doc of incoming) {
		const nonEmptyPages = doc.pages.filter((p) => p.excerpt.trim().length > 0);
		if (nonEmptyPages.length === 0) continue;
		merged.set(doc.id, {
			id: doc.id,
			name: doc.name,
			pages: nonEmptyPages.map(({ page, excerpt }) => ({ page, excerpt })),
			pinnedAt: now,
		});
	}
	// Keep at most MAX_PINNED_DOCUMENTS (most recently pinned first) within MAX_PINNED_DOCUMENTS_BYTES
	const ordered = [...merged.values()]
		.sort((a, b) => b.pinnedAt - a.pinnedAt)
		.slice(0, MAX_PINNED_DOCUMENTS);
	const fitted: ChatPinnedDocument[] = [];
	let totalBytes = 0;
	for (const doc of ordered) {
		const docBytes = measurePinnedDocumentsBytes([doc]);
		if (totalBytes + docBytes <= MAX_PINNED_DOCUMENTS_BYTES) {
			fitted.push(doc);
			totalBytes += docBytes;
		}
	}
	return fitted.sort((a, b) => a.pinnedAt - b.pinnedAt);
}

interface ActiveTurnEntry {
	chat: ChatConversation;
	controller: AbortController;
	done: Promise<ChatConversation>;
}

export interface ChatTurnRunnerDeps {
	generate: ChatGenerateFn;
	promptBuilder: TurnPromptBuilder;
	files: ChatFiles;
	documentReviews: DocumentReviews;
	searchWorker: ChatSearch | undefined;
	turnStreams: ChatTurnStreamBroker;
	models: readonly ChatModel[];
	reasoningEnabled: boolean;
	fileDeletionBarrier: ReadWriteLock;
	chatLocks: KeyedLock<string>;
	isSearchActive: (id: string) => boolean;
	getChat: (id: string) => Promise<ChatConversation>;
	saveChat: (chat: ChatConversation) => Promise<void>;
	expireTemporary: () => void;
	onTurnDocumentsDone?: (
		chatId: string,
		fileIds: string[],
		forceDelete: boolean,
	) => Promise<void>;
	notifyTurn: ((id: string, failed: boolean) => void) | undefined;
	now: () => number;
}

export class ChatTurnRunner {
	private readonly activeTurns = new Map<string, ActiveTurnEntry>();

	constructor(private readonly deps: ChatTurnRunnerDeps) {}

	get activeCount(): number {
		return this.activeTurns.size;
	}

	isActive(id: string): boolean {
		return this.activeTurns.has(id);
	}

	getActiveChat(id: string): ChatConversation | undefined {
		return this.activeTurns.get(id)?.chat;
	}

	activeChatsSnapshot(): ReadonlyMap<string, ChatConversation> {
		const map = new Map<string, ChatConversation>();
		for (const [id, entry] of this.activeTurns) {
			map.set(id, entry.chat);
		}
		return map;
	}

	turnProgress(id: string) {
		const turn = this.activeTurns.get(id)?.chat.turn;
		return turn && { id: turn.id, ...(turn.reply && { reply: turn.reply }) };
	}

	async streamTurn(
		id: string,
		req: IncomingMessage,
		res: ServerResponse,
	): Promise<void> {
		let chat = await this.deps.getChat(id);
		// Re-check activeTurns synchronously after awaiting getChat(id): if the
		// turn completed during the microtask/I/O yield, re-read the persisted
		// state so attach() emits the terminal SSE event cleanly instead of
		// subscribing to a turn that already finished.
		while (chat.turn?.status === "running") {
			const live = this.activeTurns.get(id)?.chat;
			if (
				live &&
				live.turn?.status === "running" &&
				live.turn.id === chat.turn.id
			) {
				chat = live;
				break;
			}
			const refreshed = await this.deps.getChat(id);
			if (refreshed.turn?.status === "running" && !this.activeTurns.has(id)) {
				chat = {
					...refreshed,
					turn: {
						...refreshed.turn,
						status: "failed",
						error: "The turn is no longer running.",
					},
				};
				break;
			}
			chat = refreshed;
		}
		this.deps.turnStreams.attach(chat, req, res);
	}

	streamSubscriberCount(id?: string): number {
		return this.deps.turnStreams.subscriberCount(id);
	}

	close(): void {
		for (const { controller } of this.activeTurns.values()) {
			controller.abort();
		}
		this.deps.turnStreams.closeAll();
	}

	async startTurn(
		id: string,
		request: ChatTurnRequest,
	): Promise<ChatConversation> {
		const releaseBarrier = this.deps.fileDeletionBarrier.tryAcquireRead();
		if (!releaseBarrier) {
			throw new ChatError(409, "A PDF is being deleted. Try again shortly.");
		}
		try {
			this.deps.expireTemporary();
			const existingActive = this.activeTurns.get(id)?.chat;
			if (existingActive) {
				if (existingActive.receipts?.includes(request.requestId)) {
					return existingActive;
				}
				throw new ChatError(409, "This chat already has an active request.");
			}
			if (this.deps.isSearchActive(id)) {
				throw new ChatError(409, "This chat already has an active request.");
			}
			if (this.activeTurns.size >= MAX_ACTIVE_TURNS) {
				throw new ChatError(429, "Chat is busy. Try again shortly.");
			}

			return await this.deps.chatLocks.withLock(id, async () => {
				const currentActive = this.activeTurns.get(id)?.chat;
				if (currentActive) {
					if (currentActive.receipts?.includes(request.requestId)) {
						return currentActive;
					}
					throw new ChatError(409, "This chat already has an active request.");
				}
				if (this.deps.isSearchActive(id)) {
					throw new ChatError(409, "This chat already has an active request.");
				}
				if (this.activeTurns.size >= MAX_ACTIVE_TURNS) {
					throw new ChatError(429, "Chat is busy. Try again shortly.");
				}

				const chat = await this.deps.getChat(id);
				if (chat.receipts?.includes(request.requestId)) return chat;
				const turn = await this.prepareTurn(chat, request);
				const accepted: ChatConversation = {
					...chat,
					title:
						chat.messages.length || chat.renamed
							? chat.title
							: turn.prompt.text.replace(/\s+/g, " ").slice(0, 60),
					updatedAt: this.deps.now(),
					turn,
					receipts: [...(chat.receipts ?? []), request.requestId].slice(
						-MAX_RECEIPTS,
					),
				};
				await this.deps.saveChat(accepted);
				if (request.documentApproval) this.deps.documentReviews.clear(id);
				if (request.searchId) this.deps.searchWorker?.clear(id);
				const controller = new AbortController();
				const done = this.finishTurn(
					accepted,
					turn,
					controller.signal,
					request.deleteFilesOnEnd === true,
				);
				this.activeTurns.set(id, { chat: accepted, controller, done });
				if (this.deps.notifyTurn && !accepted.temporary && !turn.prompt.voice) {
					const notify = this.deps.notifyTurn;
					void done
						.then((result) => {
							if (!controller.signal.aborted) notify(id, !!result.turn);
						})
						.catch(() => {
							// The turn's own result remains available to the Chat client.
						});
				}
				return accepted;
			});
		} finally {
			releaseBarrier();
			if (!this.activeTurns.has(id)) {
				this.deps.expireTemporary();
			}
		}
	}

	async stopTurn(id: string, requestId: string): Promise<ChatConversation> {
		const active = this.activeTurns.get(id);
		if (active?.chat.turn?.id !== requestId) return this.deps.getChat(id);
		active.controller.abort();
		return active.done;
	}

	async interruptVoice(
		id: string,
		requestId: string,
		played: number,
	): Promise<ChatConversation> {
		if (this.deps.fileDeletionBarrier.isWriteLocked) {
			throw new ChatError(409, "A PDF is being deleted. Try again shortly.");
		}
		const active = this.activeTurns.get(id);
		const turn = active?.chat.turn;
		if (active && turn?.id === requestId && turn.prompt.voice) {
			turn.played = Math.min(played, (turn.reply ?? "").length);
			active.controller.abort();
			await active.done;
		}
		const releaseBarrier = this.deps.fileDeletionBarrier.tryAcquireRead();
		if (!releaseBarrier) {
			throw new ChatError(409, "A PDF is being deleted. Try again shortly.");
		}
		try {
			return await this.deps.chatLocks.withLock(id, async () => {
				if (this.activeTurns.has(id) || this.deps.isSearchActive(id)) {
					throw new ChatError(409, "Another turn has already started.");
				}
				const chat = await this.deps.getChat(id);
				const reply = chat.messages.at(-1);
				if (
					reply?.voiceTurnId !== requestId ||
					reply.interrupted ||
					played >= reply.text.length
				) {
					return chat;
				}
				const updated: ChatConversation = {
					...chat,
					updatedAt: this.deps.now(),
					messages: [
						...chat.messages.slice(0, -1),
						this.deps.promptBuilder.buildInterruptedReply(
							requestId,
							reply.text.slice(0, played).trimEnd(),
							chat.messages.at(-2),
							chat.pinnedDocuments,
						),
					],
				};
				await this.deps.saveChat(updated);
				return updated;
			});
		} finally {
			releaseBarrier();
		}
	}

	private async prepareTurn(
		chat: ChatConversation,
		request: ChatTurnRequest,
	): Promise<ChatTurn> {
		if (request.retry) {
			const previous = chat.turn;
			if (!previous || previous.status === "running") {
				throw new ChatError(409, "There is no interrupted reply to retry.");
			}
			this.checkModel(previous.prompt.model, previous.prompt.reasoning);
			await this.checkPreviouslyReviewed(previous.prompt);
			const retryTurn: ChatTurn = {
				id: request.requestId,
				status: "running",
				prompt: previous.prompt,
				...(previous.replaceFrom !== undefined && {
					replaceFrom: previous.replaceFrom,
				}),
				...(previous.pinDocuments && { pinDocuments: true }),
			};
			const retryHistoryLen = previous.replaceFrom ?? chat.messages.length;
			const built = this.deps.promptBuilder.buildTurnPrompt(
				chat,
				retryTurn,
				retryHistoryLen,
			);
			this.enforceOutboundSecrets(
				chat,
				previous.prompt,
				built,
				previous.prompt.model,
				request.allowSecretsOnce,
			);
			return retryTurn;
		}
		const lastUser = chat.messages.map(({ role }) => role).lastIndexOf("user");
		const replaceFrom = request.regenerate ? lastUser : request.editFrom;
		if (
			replaceFrom !== undefined &&
			(replaceFrom < 0 || replaceFrom !== lastUser)
		) {
			throw new ChatError(
				409,
				"Only the latest prompt can be edited or regenerated.",
			);
		}
		if (request.regenerate && lastUser < (chat.contextStart ?? 0)) {
			throw new ChatError(
				409,
				"Send a new message after removing earlier model context.",
			);
		}
		const previous =
			replaceFrom === undefined ? undefined : chat.messages[replaceFrom];
		const text = (request.regenerate ? previous?.text : request.text)?.trim();
		if (!text || text.length > MAX_INPUT) {
			throw new ChatError(400, "Enter a message of at most 24,000 characters.");
		}
		const history = chat.messages.slice(0, replaceFrom ?? chat.messages.length);
		if (
			history.length >= MAX_TURNS * 2 ||
			measureConversationTextBytes(history) >= MAX_CONVERSATION_TEXT_BYTES
		) {
			throw new ChatError(409, "This conversation is full. Start a new chat.");
		}
		const search = request.searchId
			? this.deps.searchWorker?.get(chat.id, request.searchId)
			: undefined;
		if (request.searchId && !search) {
			throw new ChatError(
				409,
				"These search results expired. Search again or remove them.",
			);
		}
		if (request.files?.length) {
			throw new ChatError(409, "Review the PDF excerpts before sending.");
		}
		if (request.regenerate && previous) {
			await this.checkPreviouslyReviewed(previous);
		}
		const documents = request.documentApproval
			? this.deps.documentReviews.approve(
					chat.id,
					text,
					request.documentApproval,
				)
			: request.regenerate
				? previous?.documents
				: undefined;
		if (
			documents?.length &&
			(await this.deps.files.retained(documents)).length !== documents.length
		) {
			throw new ChatError(
				409,
				"A reviewed PDF is no longer available. Review the files again.",
			);
		}
		const {
			documents: _oldDocuments,
			documentsReviewed: _reviewed,
			reasoning: previousReasoning,
			model: previousModel,
			voice: previousVoice,
			...prior
		} = previous ?? {};

		const reasoning = request.regenerate
			? previousReasoning
			: request.reasoning;
		const model =
			(request.regenerate ? previousModel : request.model) ??
			this.deps.models[0]?.id;
		const voice = request.regenerate ? previousVoice : request.voice;
		this.checkModel(model, reasoning);
		const prompt: ChatMessage = {
			...prior,
			role: "user",
			text,
			...(reasoning && { reasoning }),
			...(model && { model }),
			...(voice && { voice }),
			...(documents?.length && { documents, documentsReviewed: true }),
			...(request.attachments?.length && { attachments: request.attachments }),
			...(search && {
				sourceContext: { query: search.query, sources: search.sources },
			}),
		};
		const turn: ChatTurn = {
			id: request.requestId,
			status: "running",
			prompt,
			...(replaceFrom !== undefined && { replaceFrom }),
			...(request.pinDocuments === true && { pinDocuments: true }),
		};
		const built = this.deps.promptBuilder.buildTurnPrompt(
			chat,
			turn,
			history.length,
		);
		this.enforceOutboundSecrets(
			chat,
			prompt,
			built,
			model,
			request.allowSecretsOnce,
		);
		return turn;
	}

	private enforceOutboundSecrets(
		chat: ChatConversation,
		prompt: ChatMessage,
		built: BuiltTurnPrompt,
		model: string | undefined,
		allowSecretsOnce: boolean | undefined,
	): void {
		if (allowSecretsOnce === true) return;
		const selected = this.deps.models.find(({ id }) => id === model);
		if (selected?.local === true) return;

		const textAttachments: Array<{
			id: string;
			name: string;
			content: string;
		}> = [];
		for (let i = 0; i < (prompt.attachments?.length ?? 0); i++) {
			const att = prompt.attachments?.[i];
			if (!att) continue;
			textAttachments.push({
				id: `att-${i}`,
				name: att.name,
				content: att.text,
			});
		}
		for (const doc of prompt.documents ?? []) {
			for (const page of doc.pages) {
				textAttachments.push({
					id: `doc-${doc.id}-p${page.page}`,
					name: `${doc.name} (p.${page.page})`,
					content: page.excerpt,
				});
			}
		}
		if (prompt.sourceContext) {
			prompt.sourceContext.sources.forEach((source, i) => {
				const content = [source.title, source.snippet, source.excerpt]
					.filter(Boolean)
					.join("\n");
				if (content) {
					textAttachments.push({
						id: `src-${i}`,
						name: source.title || source.url,
						content,
					});
				}
			});
		}
		// C4 Cross-Turn Security: scan ALL assembled history entries so secrets sent
		// on a local model or via allowSecretsOnce can never silently leak on a later hosted turn.
		for (const entry of built.selected) {
			textAttachments.push({
				id: `ctx-${entry.index}`,
				name: `History #${entry.index}`,
				content: entry.text,
			});
		}
		// Scan all session-pinned PDF excerpts before any hosted turn.
		for (const doc of chat.pinnedDocuments ?? []) {
			for (const page of doc.pages) {
				textAttachments.push({
					id: `pdoc-${doc.id}-p${page.page}`,
					name: `Pinned ${doc.name} (p.${page.page})`,
					content: page.excerpt,
				});
			}
		}

		const scan = scanOutboundPayload({
			promptText: prompt.text,
			textAttachments,
		});
		if (!scan.hasSecrets) return;

		throw new ChatError(422, formatSecretBlockSummary(scan.matches), {
			code: "SECRET_DETECTED",
			details: {
				matches: scan.matches.map((m) => ({
					source: m.source,
					category: m.category,
					label: m.label,
					maskedPreview: m.maskedPreview,
				})),
			},
		});
	}

	private checkModel(
		model: string | undefined,
		reasoning: ChatReasoning | undefined,
	): void {
		const selected = this.deps.models.find(({ id }) => id === model);
		if (model && !selected) {
			throw new ChatError(409, "The selected Chat model is unavailable.");
		}
		if (reasoning && !(selected?.reasoning ?? this.deps.reasoningEnabled)) {
			throw new ChatError(
				409,
				"This Chat model does not offer reasoning controls.",
			);
		}
	}

	private async checkPreviouslyReviewed(message: ChatMessage): Promise<void> {
		if (!message.documents?.length) return;
		if (
			!message.documentsReviewed ||
			(await this.deps.files.retained(message.documents)).length !==
				message.documents.length
		) {
			throw new ChatError(
				409,
				"Review the PDF again in a new message before sending it.",
			);
		}
	}

	private async finishTurn(
		chat: ChatConversation,
		turn: ChatTurn,
		signal: AbortSignal,
		deleteFilesOnEnd = false,
	): Promise<ChatConversation> {
		const history = chat.messages.slice(
			0,
			turn.replaceFrom ?? chat.messages.length,
		);
		let updated: ChatConversation = chat;
		let checkpoint: Promise<void> | undefined;
		let lastCheckpoint = 0;
		let settled = false;
		let completed = false;
		try {
			const built = this.deps.promptBuilder.buildTurnPrompt(
				chat,
				turn,
				history.length,
			);
			const generated = await Promise.resolve().then(() =>
				this.deps.generate(
					built.input,
					signal,
					(text) => {
						if (signal.aborted || settled) return;
						turn.reply = text.slice(0, MAX_REPLY);
						this.deps.turnStreams.publishProgress(chat.id, turn.id, turn.reply);
						if (
							!chat.temporary &&
							!checkpoint &&
							this.deps.now() - lastCheckpoint >= 1000
						) {
							lastCheckpoint = this.deps.now();
							const snapshot: ChatConversation = {
								...chat,
								turn: { ...turn },
							};
							checkpoint = this.deps.chatLocks
								.withLock(chat.id, async () => {
									if (settled) return;
									await this.deps.saveChat(snapshot);
								})
								.catch(() => undefined)
								.finally(() => {
									checkpoint = undefined;
								});
						}
					},
					built.reasoning,
					built.model,
					...built.structured,
				),
			);
			settled = true;
			await checkpoint;
			if (signal.aborted) throw new Error("Stopped");
			const reply = typeof generated === "string" ? generated : generated.text;
			if (!reply.trim()) throw new Error("Empty reply");
			const truncated =
				(typeof generated !== "string" && generated.truncated === true) ||
				reply.length >= MAX_REPLY;
			const usage = typeof generated === "string" ? undefined : generated.usage;
			const { turn: _turn, lastReasoning: _prevReasoning, ...rest } = chat;
			const answer = reply.slice(0, MAX_REPLY);
			const citations = documentCitations(
				answer,
				built.documents,
				built.pinnedDocuments,
			);
			const selectedModel = this.deps.models.find(
				({ id }) => id === built.model,
			);
			const modelSupportsReasoning =
				selectedModel?.reasoning ?? this.deps.reasoningEnabled;
			const nextReasoning = modelSupportsReasoning
				? built.reasoning
				: chat.lastReasoning;
			const nextPinnedDocs =
				turn.pinDocuments && built.documents.length > 0 && !deleteFilesOnEnd
					? mergePinnedDocuments(
							chat.pinnedDocuments,
							built.documents,
							this.deps.now(),
						)
					: chat.pinnedDocuments;
			const nextMessages = compactHistoricalBlobs([
				...history,
				turn.prompt,
				{
					role: "assistant",
					text: answer,
					...(built.model && { model: built.model }),
					...(built.voice && { voiceTurnId: turn.id }),
					...(citations.length && { fileCitations: citations }),
					...(truncated && { truncated: true }),
				},
			]);
			updated = {
				...rest,
				updatedAt: this.deps.now(),
				...(chat.contextStart !== undefined && {
					contextStart: Math.min(chat.contextStart, history.length),
				}),
				...(built.nextWindowAnchor > 0 && {
					windowAnchor: Math.min(built.nextWindowAnchor, history.length),
				}),
				...(chat.pinnedContext && {
					pinnedContext: chat.pinnedContext.filter(
						(index) => index < history.length,
					),
				}),
				...(chat.excludedContext && {
					excludedContext: chat.excludedContext.filter(
						(index) => index < history.length,
					),
				}),
				...(nextPinnedDocs?.length ? { pinnedDocuments: nextPinnedDocs } : {}),
				...(nextReasoning && { lastReasoning: nextReasoning }),
				...(usage && { lastUsage: usage }),
				lastContext: {
					index: history.length,
					entries: built.selected.map(({ index, kind }) => ({ index, kind })),
				},
				messages: nextMessages,
			};
			await this.deps.chatLocks.withLock(chat.id, () =>
				this.deps.saveChat(updated),
			);
			completed = true;
		} catch (error) {
			settled = true;
			await checkpoint;
			if (signal.aborted && turn.prompt.voice && turn.played !== undefined) {
				const { turn: _turn, lastContext: _context, ...rest } = chat;
				const heard = (turn.reply ?? "").slice(0, turn.played).trimEnd();
				updated = {
					...rest,
					updatedAt: this.deps.now(),
					...(chat.contextStart !== undefined && {
						contextStart: Math.min(chat.contextStart, history.length),
					}),
					...(chat.pinnedContext && {
						pinnedContext: chat.pinnedContext.filter(
							(index) => index < history.length,
						),
					}),
					...(chat.excludedContext && {
						excludedContext: chat.excludedContext.filter(
							(index) => index < history.length,
						),
					}),
					messages: [
						...history,
						turn.prompt,
						this.deps.promptBuilder.buildInterruptedReply(
							turn.id,
							heard,
							turn.prompt,
							chat.pinnedDocuments,
						),
					],
				};
			} else {
				const failed: ChatTurn = {
					...turn,
					status: signal.aborted ? "stopped" : "failed",
					...(!signal.aborted && {
						error:
							error instanceof ChatStreamError
								? error.message
								: "The Chat model could not complete the reply.",
					}),
				};
				updated = { ...chat, turn: failed, updatedAt: this.deps.now() };
			}
			await this.deps.chatLocks
				.withLock(chat.id, () => this.deps.saveChat(updated))
				.catch(() => undefined);
		} finally {
			this.activeTurns.delete(chat.id);
			if (
				completed &&
				turn.prompt.documents?.length &&
				this.deps.onTurnDocumentsDone
			) {
				const docIds = turn.prompt.documents.map(({ id }) => id);
				await this.deps
					.onTurnDocumentsDone(chat.id, docIds, deleteFilesOnEnd)
					.catch(() => undefined);
			}
			this.deps.turnStreams.publishTerminal(chat.id, turn.id, updated);
			this.deps.expireTemporary();
		}
		return updated;
	}
}
