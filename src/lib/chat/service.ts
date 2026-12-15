import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import {
	DEFAULT_HEALTH_TTL_MS,
	type MullvadHealthPosture,
	type MullvadSearchService,
	ResearchSecretError,
} from "../privacy/mullvad-search.js";
import {
	type ChatGenerateFn,
	DEFAULT_LOCAL_CONTEXT_BYTES,
	resolveConfiguredChatOptions,
} from "./config.js";
import {
	assembleHistoryDetailed,
	canRecall,
	MAX_PINNED_DOCUMENTS,
	MAX_PINNED_DOCUMENTS_BYTES,
	measurePinnedDocumentsBytes,
} from "./context.js";
import { DocumentReviews } from "./document-review.js";
import { ChatError } from "./errors.js";
import { ChatFiles } from "./files.js";
import { AsyncMutex, KeyedLock, ReadWriteLock } from "./locks.js";
import { TurnPromptBuilder, usesFile, withoutFile } from "./prompt-builder.js";
import type { ChatSearch } from "./search.js";
import {
	type ChatConversationStore,
	extractFileIds,
	FileChatStore,
	TemporaryChatStore,
} from "./store.js";
import { ChatTurnRunner, mergePinnedDocuments } from "./turn-runner.js";
import {
	ChatTurnStreamBroker,
	type TurnStreamBrokerOptions,
} from "./turn-stream.js";
import type {
	ChatAttachment,
	ChatContextChange,
	ChatContextPreview,
	ChatConversation,
	ChatDocumentApproval,
	ChatFileSelection,
	ChatModel,
	ChatSummary,
	ChatTurnRequest,
} from "./types.js";

export type { ChatGenerateFn } from "./config.js";
export { configuredChatEndpoint, configuredChatPorts } from "./config.js";
export { ChatError, ChatError as ChatServiceError } from "./errors.js";
export type { ChatConversationStore } from "./store.js";

const MAX_CONVERSATIONS = 300;
const MAX_ACTIVE_SEARCHES = 2;

/**
 * Cross-Track Contract (Track 3 Mullvad runtime search controls).
 * Allows live toggling of Chat interactive search and capping max results
 * without recreating ChatService.
 */
export interface ChatServiceOptions {
	isSearchEnabled?: (() => boolean) | undefined;
	getMaxSearchResults?: (() => number) | undefined;
}

export interface ChatServiceDeps extends ChatServiceOptions {
	store?: ChatConversationStore | undefined;
	files?: ChatFiles | undefined;
	turnStreams?: ChatTurnStreamBroker | undefined;
	documentReviews?: DocumentReviews | undefined;
	promptBuilder?: TurnPromptBuilder | undefined;
	localContextBytes?: number | undefined;
	now?: (() => number) | undefined;
	warn?: ((message: string, detail?: unknown) => void) | undefined;
}

export class ChatService {
	private readonly store: ChatConversationStore;
	private readonly temporary: TemporaryChatStore;
	private readonly documentReviews: DocumentReviews;
	private readonly turnStreams: ChatTurnStreamBroker;
	private readonly turnRunner: ChatTurnRunner;
	private readonly fileDeletionBarrier = new ReadWriteLock();
	private readonly createLock = new AsyncMutex();
	private readonly chatLocks = new KeyedLock<string>();
	private readonly activeSearches = new Set<string>();
	private readonly now: () => number;
	private readonly localContextBytes: number;
	private isSearchEnabled: (() => boolean) | undefined;
	private getMaxSearchResults: (() => number) | undefined;

	readonly files: ChatFiles;

	constructor(
		directory: string,
		generate: ChatGenerateFn,
		private readonly searchWorker?: ChatSearch,
		readonly reasoningEnabled = false,
		readonly models: ChatModel[] = [],
		notifyTurn?: (id: string, failed: boolean) => void,
		streamOptions?: TurnStreamBrokerOptions,
		deps?: ChatServiceDeps,
	) {
		this.now = deps?.now ?? (() => Date.now());
		this.localContextBytes =
			deps?.localContextBytes ?? DEFAULT_LOCAL_CONTEXT_BYTES;
		this.isSearchEnabled = deps?.isSearchEnabled;
		this.getMaxSearchResults = deps?.getMaxSearchResults;
		this.files =
			deps?.files ??
			new ChatFiles(
				join(directory, "files"),
				deps?.warn ? { warn: deps.warn } : undefined,
			);
		this.store =
			deps?.store ??
			new FileChatStore(
				directory,
				deps?.warn ? { warn: deps.warn } : undefined,
			);
		this.documentReviews = deps?.documentReviews ?? new DocumentReviews();
		this.turnStreams =
			deps?.turnStreams ?? new ChatTurnStreamBroker(streamOptions);
		this.temporary = new TemporaryChatStore({
			now: this.now,
			onEvict: (id) => {
				this.turnStreams.closeChat(id);
				this.documentReviews.clear(id);
				this.searchWorker?.clear(id);
				this.files.dropTemporary(id);
			},
		});
		const promptBuilder =
			deps?.promptBuilder ??
			new TurnPromptBuilder(models, this.localContextBytes);
		this.turnRunner = new ChatTurnRunner({
			generate,
			promptBuilder,
			files: this.files,
			documentReviews: this.documentReviews,
			searchWorker: this.searchWorker,
			turnStreams: this.turnStreams,
			models: this.models,
			reasoningEnabled: this.reasoningEnabled,
			fileDeletionBarrier: this.fileDeletionBarrier,
			chatLocks: this.chatLocks,
			isSearchActive: (id) => this.activeSearches.has(id),
			getChat: (id) => this.get(id),
			saveChat: (chat) => this.save(chat),
			expireTemporary: () => this.expireTemporary(),
			onTurnDocumentsDone: (chatId, fileIds, forceDelete) =>
				this.cleanupTurnDocuments(chatId, fileIds, forceDelete),
			notifyTurn,
			now: this.now,
		});
	}

	private acquireFileDeletionReadGuard(): () => void {
		const release = this.fileDeletionBarrier.tryAcquireRead();
		if (!release) {
			throw new ChatError(409, "A PDF is being deleted. Try again shortly.");
		}
		return release;
	}

	private isChatBusy(id: string): boolean {
		return (
			this.turnRunner.isActive(id) ||
			this.activeSearches.has(id) ||
			this.chatLocks.isLocked(id)
		);
	}

	get searchEnabled() {
		return Boolean(this.searchWorker) && (this.isSearchEnabled?.() ?? true);
	}

	/** Update runtime search gate / max-results hooks dynamically (Track 3). */
	setSearchOptions(options: ChatServiceOptions): void {
		if ("isSearchEnabled" in options) {
			this.isSearchEnabled = options.isSearchEnabled;
		}
		if ("getMaxSearchResults" in options) {
			this.getMaxSearchResults = options.getMaxSearchResults;
		}
	}

	/** Bind the daemon-owned shared MullvadSearchService into Chat's search adapter. */
	bindMullvadSearch(service: MullvadSearchService): void {
		if (this.searchWorker && service.configured) {
			this.searchWorker.rebindService(service);
		}
	}

	async verifyResearchExit(): Promise<boolean> {
		return (await this.searchWorker?.verifyMullvad?.()) ?? false;
	}

	async getResearchStatus(options?: {
		force?: boolean | undefined;
	}): Promise<MullvadHealthPosture> {
		if (!this.searchWorker) {
			return {
				configured: false,
				status: "unconfigured",
				checkedAt: this.now(),
				ttlMs: DEFAULT_HEALTH_TTL_MS,
			};
		}
		return this.searchWorker.getHealthStatus(options);
	}

	async lookup(
		id: string,
		input: string,
		options?: { allowSecretsOnce?: boolean | undefined },
	) {
		if (this.isSearchEnabled && !this.isSearchEnabled()) {
			throw new ChatError(
				403,
				"Private search is disabled in Mullvad settings.",
				{
					code: "MULLVAD_SURFACE_DISABLED",
				},
			);
		}
		const query = input.trim();
		if (!query || query.length > 400)
			throw new ChatError(
				400,
				"Enter a search query of at most 400 characters.",
			);
		const rawMax = this.getMaxSearchResults?.();
		const maxResults =
			typeof rawMax === "number" && Number.isFinite(rawMax)
				? Math.max(1, Math.min(5, Math.floor(rawMax)))
				: undefined;
		const effectiveOptions =
			options || maxResults !== undefined
				? {
						...options,
						...(maxResults !== undefined && { maxResults }),
					}
				: undefined;
		return this.withSearch(id, (worker) =>
			effectiveOptions
				? worker.search(id, query, effectiveOptions)
				: worker.search(id, query),
		);
	}

	async readSource(id: string, searchId: string, index: number) {
		if (this.isSearchEnabled && !this.isSearchEnabled()) {
			throw new ChatError(
				403,
				"Private search is disabled in Mullvad settings.",
				{
					code: "MULLVAD_SURFACE_DISABLED",
				},
			);
		}
		const result = await this.withSearch(id, (worker) =>
			worker.read(id, searchId, index),
		);
		if (!result) throw new ChatError(409, "This source expired. Search again.");
		return result;
	}

	private async withSearch<T>(
		id: string,
		operation: (worker: ChatSearch) => Promise<T>,
	): Promise<T> {
		const worker = this.searchWorker;
		if (!worker) throw new ChatError(503, "Private search is disabled.");
		if (
			this.turnRunner.isActive(id) ||
			this.activeSearches.has(id) ||
			this.activeSearches.size >= MAX_ACTIVE_SEARCHES
		) {
			throw new ChatError(429, "Search is busy. Try again shortly.");
		}
		this.expireTemporary();
		this.activeSearches.add(id);
		try {
			await this.get(id);
			return await operation(worker).catch((err) => {
				if (err instanceof ResearchSecretError) {
					throw new ChatError(422, err.message, {
						code: err.code,
						details: { matches: err.matches },
					});
				}
				if (err instanceof ChatError) throw err;
				throw new ChatError(
					503,
					"Private search could not complete the request. Check the Mullvad worker or try another source.",
				);
			});
		} finally {
			this.activeSearches.delete(id);
			this.expireTemporary();
		}
	}

	async list(query = ""): Promise<ChatSummary[]> {
		return this.store.list(query, this.turnRunner.activeChatsSnapshot());
	}

	async create(
		temporary: boolean,
		branch?: { id: string; through: number },
	): Promise<ChatConversation> {
		const releaseBarrier = this.acquireFileDeletionReadGuard();
		try {
			return await this.createLock.withLock(async () => {
				this.expireTemporary();
				const count = temporary
					? this.temporary.size
					: await this.store.count();
				if (count >= MAX_CONVERSATIONS) {
					throw new ChatError(
						409,
						"Delete an old conversation before starting another.",
					);
				}
				const source = branch
					? await this.chatLocks.withLock(branch.id, () => this.get(branch.id))
					: undefined;
				const through = branch?.through ?? 0;
				if (
					source &&
					(source.temporary ||
						!Number.isInteger(through) ||
						through < 1 ||
						through > source.messages.length ||
						source.messages[through - 1]?.role !== "assistant")
				) {
					throw new ChatError(
						400,
						"Choose a completed reply in a saved conversation.",
					);
				}
				const chat: ChatConversation = {
					id: randomUUID(),
					title: source
						? `Branch of ${source.title}`.slice(0, 120)
						: "New chat",
					...(source && { renamed: true }),
					updatedAt: this.now(),
					temporary,
					messages: source ? source.messages.slice(0, through) : [],
					...(source?.contextStart && {
						contextStart: Math.min(through, source.contextStart),
					}),
					...(source?.scrubFloor && {
						scrubFloor: Math.min(through, source.scrubFloor),
					}),
					...(source?.windowAnchor && {
						windowAnchor: Math.min(through, source.windowAnchor),
					}),
					...(source?.lastReasoning && {
						lastReasoning: source.lastReasoning,
					}),
					...(source?.pinnedContext && {
						pinnedContext: source.pinnedContext.filter(
							(index) => index < through,
						),
					}),
					...(source?.excludedContext && {
						excludedContext: source.excludedContext.filter(
							(index) => index < through,
						),
					}),
					...(source?.pinnedDocuments?.length && {
						pinnedDocuments: source.pinnedDocuments.filter((doc) =>
							source.messages
								.slice(0, through)
								.some((msg) => usesFile(msg, doc.id)),
						),
					}),
				};
				await this.chatLocks.withLock(chat.id, () => this.save(chat));
				return chat;
			});
		} finally {
			releaseBarrier();
		}
	}

	async get(id: string): Promise<ChatConversation> {
		this.expireTemporary();
		const active = this.turnRunner.getActiveChat(id);
		if (active) return active;
		const temporary = this.temporary.get(id);
		if (temporary) return temporary;
		return this.store.get(id);
	}

	async remove(id: string): Promise<void> {
		const releaseBarrier = this.acquireFileDeletionReadGuard();
		try {
			if (this.turnRunner.isActive(id) || this.activeSearches.has(id)) {
				throw new ChatError(
					409,
					"Wait for the reply before deleting this chat.",
				);
			}
			this.expireTemporary();
			await this.chatLocks.withLock(id, async () => {
				if (this.turnRunner.isActive(id) || this.activeSearches.has(id)) {
					throw new ChatError(
						409,
						"Wait for the reply before deleting this chat.",
					);
				}
				const chat = await this.get(id);
				if (chat.temporary) {
					this.temporary.remove(id);
				} else {
					await this.store.remove(id);
					this.turnStreams.closeChat(id);
					this.searchWorker?.clear(id);
					this.documentReviews.clear(id);
					await this.cascadeDeleteOwnedFiles(id);
				}
			});
		} finally {
			releaseBarrier();
			this.expireTemporary();
		}
	}

	async uploadFile(id: string, name: string, bytes: Buffer) {
		const releaseBarrier = this.acquireFileDeletionReadGuard();
		try {
			if (this.turnRunner.isActive(id) || this.activeSearches.has(id)) {
				throw new ChatError(409, "Wait for the active request.");
			}
			this.expireTemporary();
			return await this.chatLocks.withLock(id, async () => {
				if (this.turnRunner.isActive(id) || this.activeSearches.has(id)) {
					throw new ChatError(409, "Wait for the active request.");
				}
				const chat = await this.get(id);
				const file = await this.files.upload(id, name, bytes, chat.temporary);
				if (chat.temporary) {
					await this.save({ ...chat, updatedAt: this.now() });
				}
				return file;
			});
		} finally {
			releaseBarrier();
			this.expireTemporary();
		}
	}

	async readPdfText(fileId: string, page: number, chatId?: string) {
		const releaseBarrier = this.acquireFileDeletionReadGuard();
		try {
			this.expireTemporary();
			if (
				chatId &&
				(this.turnRunner.isActive(chatId) || this.activeSearches.has(chatId))
			) {
				throw new ChatError(409, "Wait for the active request.");
			}
			if (chatId) {
				return await this.chatLocks.withLock(chatId, async () => {
					if (
						this.turnRunner.isActive(chatId) ||
						this.activeSearches.has(chatId)
					) {
						throw new ChatError(409, "Wait for the active request.");
					}
					const chat = await this.get(chatId);
					const result = await this.files.readPageText(fileId, page, chatId);
					if (chat.temporary) {
						await this.save({ ...chat, updatedAt: this.now() });
					}
					return result;
				});
			}
			return await this.files.readPageText(fileId, page);
		} finally {
			releaseBarrier();
			this.expireTemporary();
		}
	}

	async updateFile(
		id: string,
		changes: { name?: string; saved?: boolean; autoDelete?: boolean },
	) {
		const releaseBarrier = this.acquireFileDeletionReadGuard();
		try {
			return await this.files.update(id, changes);
		} finally {
			releaseBarrier();
		}
	}

	async reviewDocuments(
		id: string,
		prompt: string,
		selections: ChatFileSelection[],
	) {
		const releaseBarrier = this.acquireFileDeletionReadGuard();
		try {
			const chat = await this.get(id);
			const documents = await this.files.context(
				id,
				chat.temporary,
				selections,
				prompt,
			);
			if (chat.temporary && !this.temporary.has(id)) {
				throw new ChatError(404, "Conversation not found.");
			}
			if ((await this.files.retained(documents)).length !== documents.length) {
				throw new ChatError(409, "A PDF changed. Choose the files again.");
			}
			return this.documentReviews.create(id, prompt, documents);
		} finally {
			releaseBarrier();
		}
	}

	async deleteFile(id: string, scrub: boolean) {
		if (this.fileDeletionBarrier.isWriteLocked) {
			throw new ChatError(409, "A PDF is being deleted. Try again shortly.");
		}
		if (
			this.turnRunner.activeCount > 0 ||
			this.activeSearches.size > 0 ||
			this.createLock.locked
		) {
			throw new ChatError(
				409,
				"Wait for active chat requests before deleting this PDF.",
			);
		}
		const releaseWrite = this.fileDeletionBarrier.tryAcquireWrite();
		if (!releaseWrite) {
			throw new ChatError(
				409,
				"Wait for active chat requests before deleting this PDF.",
			);
		}
		try {
			await this.files.details(id);
			this.documentReviews.forgetFile(id);
			if (scrub) {
				for (const { id: chatId } of await this.fileUses(id)) {
					await this.chatLocks.withLock(chatId, async () => {
						const chat = await this.get(chatId).catch((error) => {
							if (error instanceof ChatError && error.status === 404) {
								return undefined;
							}
							throw error;
						});
						if (!chat) return;
						const messages = chat.messages.map((message) =>
							withoutFile(message, id),
						);
						const turn =
							chat.turn && !usesFile(chat.turn.prompt, id)
								? chat.turn
								: undefined;
						const {
							turn: _turn,
							lastContext: _context,
							previousContextStart: _prevStart,
							pinnedDocuments: _pinnedDocs,
							...rest
						} = chat;
						await this.save({
							...rest,
							messages,
							contextStart: messages.length,
							scrubFloor: messages.length,
							windowAnchor: messages.length,
							pinnedContext: [],
							excludedContext: [],
							pinnedDocuments: [],
							...(turn && { turn }),
						});
					});
				}
			} else {
				// Even when not scrubbing transcript history, auto-clear any session-pinned
				// reference to the deleted PDF so deleted files are never re-injected.
				for (const { id: chatId } of await this.fileUses(id)) {
					await this.chatLocks.withLock(chatId, async () => {
						const chat = await this.get(chatId).catch((error) => {
							if (error instanceof ChatError && error.status === 404) {
								return undefined;
							}
							throw error;
						});
						if (!chat?.pinnedDocuments?.some((doc) => doc.id === id)) return;
						const remaining = chat.pinnedDocuments.filter(
							(doc) => doc.id !== id,
						);
						await this.save({
							...chat,
							pinnedDocuments: remaining,
						});
					});
				}
			}
			await this.files.remove(id);
		} finally {
			releaseWrite();
		}
	}

	async fileUses(id: string): Promise<{ id: string; title: string }[]> {
		this.expireTemporary();
		const activeOverlay = this.turnRunner.activeChatsSnapshot();
		const uses = await this.store.fileUses(id, activeOverlay);
		for (const tempChat of this.temporary.values()) {
			const chat = activeOverlay.get(tempChat.id) ?? tempChat;
			if (extractFileIds(chat).has(id)) {
				uses.push({ id: chat.id, title: chat.title });
			}
		}
		return uses;
	}

	async editMetadata(
		id: string,
		changes: { title?: string; pinned?: boolean; archived?: boolean },
	) {
		const releaseBarrier = this.acquireFileDeletionReadGuard();
		try {
			if (this.turnRunner.isActive(id) || this.activeSearches.has(id)) {
				throw new ChatError(409, "Wait for the active request.");
			}
			return await this.chatLocks.withLock(id, async () => {
				if (this.turnRunner.isActive(id) || this.activeSearches.has(id)) {
					throw new ChatError(409, "Wait for the active request.");
				}
				const chat = await this.get(id);
				if (chat.temporary) {
					throw new ChatError(400, "Temporary chats stay outside the inbox.");
				}
				const title = changes.title?.trim();
				if (changes.title !== undefined && (!title || title.length > 120)) {
					throw new ChatError(
						400,
						"Enter a title between 1 and 120 characters.",
					);
				}
				const updated: ChatConversation = {
					...chat,
					...changes,
					...(title && { title, renamed: true }),
				};
				await this.save(updated);
				return updated;
			});
		} finally {
			releaseBarrier();
		}
	}

	async previewContext(
		id: string,
		draft: string,
		editFrom?: number,
		voice = false,
		options?: {
			model?: string | undefined;
			stagedBytes?: number | undefined;
			attachments?: ChatAttachment[] | undefined;
			searchId?: string | undefined;
			documentApproval?: ChatDocumentApproval | undefined;
		},
	): Promise<ChatContextPreview> {
		const chat = await this.get(id);
		const through = editFrom ?? chat.messages.length;
		if (through < 0 || through > chat.messages.length) {
			throw new ChatError(
				400,
				"The conversation changed. Refresh and try again.",
			);
		}
		let draftBytes = Buffer.byteLength(
			JSON.stringify({ role: "user", text: draft }),
		);
		if (options?.attachments?.length) {
			for (const att of options.attachments) {
				draftBytes +=
					Buffer.byteLength(att.name) + Buffer.byteLength(att.text) + 48;
			}
		}
		if (options?.documentApproval?.documents.length) {
			for (const doc of options.documentApproval.documents) {
				for (const page of doc.pages) {
					draftBytes += Buffer.byteLength(page.excerpt) + 48;
				}
			}
		}
		if (options?.searchId) {
			const search = this.searchWorker?.get(id, options.searchId);
			if (search) {
				draftBytes += Buffer.byteLength(JSON.stringify(search.sources));
			}
		}
		if (options?.stagedBytes && options.stagedBytes > 0) {
			draftBytes += options.stagedBytes;
		}
		const effectiveModel =
			options?.model ??
			[...chat.messages]
				.reverse()
				.find(({ role, model }) => role === "user" && model)?.model ??
			this.models[0]?.id;
		const isLocal = this.models.some(
			({ id: modelId, local }) => local && modelId === effectiveModel,
		);
		const assembled = assembleHistoryDetailed(
			chat,
			through,
			draft,
			draftBytes,
			voice,
			{
				isLocal,
				localContextBytes: this.localContextBytes,
			},
		);
		return {
			entries: assembled.entries,
			stats: assembled.stats,
		};
	}

	async updateContext(
		id: string,
		index: number | undefined,
		change: ChatContextChange,
		revision: number,
		documentId?: string,
	) {
		const releaseBarrier = this.acquireFileDeletionReadGuard();
		try {
			if (this.turnRunner.isActive(id) || this.activeSearches.has(id)) {
				throw new ChatError(409, "Wait for the active request.");
			}
			return await this.chatLocks.withLock(id, async () => {
				if (this.turnRunner.isActive(id) || this.activeSearches.has(id)) {
					throw new ChatError(409, "Wait for the active request.");
				}
				const chat = await this.get(id);
				if (chat.updatedAt !== revision) {
					throw new ChatError(
						409,
						"The conversation changed. Refresh and try again.",
					);
				}

				if (change === "reset") {
					const updated: ChatConversation = {
						...chat,
						previousContextStart: chat.contextStart ?? 0,
						contextStart: chat.messages.length,
						windowAnchor: chat.messages.length,
						pinnedContext: [],
						excludedContext: [],
						updatedAt: Math.max(this.now(), chat.updatedAt + 1),
					};
					await this.save(updated);
					return updated;
				}

				if (change === "restore_reset") {
					const floor = chat.scrubFloor ?? 0;
					const restoredStart = Math.max(floor, chat.previousContextStart ?? 0);
					const { previousContextStart: _prev, ...rest } = chat;
					const updated: ChatConversation = {
						...rest,
						contextStart: restoredStart,
						windowAnchor: restoredStart,
						updatedAt: Math.max(this.now(), chat.updatedAt + 1),
					};
					await this.save(updated);
					return updated;
				}

				if (change === "unpin_document") {
					if (!documentId) {
						throw new ChatError(400, "Choose a pinned PDF to remove.");
					}
					const remaining = (chat.pinnedDocuments ?? []).filter(
						(doc) => doc.id !== documentId,
					);
					const updated: ChatConversation = {
						...chat,
						pinnedDocuments: remaining,
						updatedAt: Math.max(this.now(), chat.updatedAt + 1),
					};
					await this.save(updated);
					return updated;
				}

				if (change === "pin_document") {
					if (!documentId) {
						throw new ChatError(400, "Choose a reviewed PDF to pin.");
					}
					const currentPinned = chat.pinnedDocuments ?? [];
					const alreadyPinned = currentPinned.some((d) => d.id === documentId);
					if (!alreadyPinned && currentPinned.length >= MAX_PINNED_DOCUMENTS) {
						throw new ChatError(
							409,
							`Unpin a PDF before pinning another (max ${MAX_PINNED_DOCUMENTS}).`,
						);
					}
					// Find most recent reviewed document excerpts for this file in the chat
					const sourceDoc = [...chat.messages]
						.reverse()
						.flatMap((m) => m.documents ?? [])
						.find(
							(doc) =>
								doc.id === documentId &&
								doc.pages.some((p) => p.excerpt.trim().length > 0),
						);
					if (!sourceDoc) {
						throw new ChatError(
							409,
							"No reviewed excerpts are available for this PDF. Review and send it first.",
						);
					}
					if ((await this.files.retained([sourceDoc])).length === 0) {
						throw new ChatError(409, "This PDF is no longer available.");
					}
					const nextDocs = mergePinnedDocuments(
						currentPinned,
						[sourceDoc],
						this.now(),
					);
					if (
						!nextDocs.some((d) => d.id === documentId) ||
						measurePinnedDocumentsBytes(nextDocs) > MAX_PINNED_DOCUMENTS_BYTES
					) {
						throw new ChatError(
							409,
							"Pinned PDF excerpts exceed the 8 KB session pin budget.",
						);
					}
					const updated: ChatConversation = {
						...chat,
						pinnedDocuments: nextDocs,
						updatedAt: Math.max(this.now(), chat.updatedAt + 1),
					};
					await this.save(updated);
					return updated;
				}

				if (index === undefined || !canRecall(chat, index)) {
					throw new ChatError(
						400,
						"That message is unavailable for future context.",
					);
				}
				const pinned = new Set(chat.pinnedContext);
				const excluded = new Set(chat.excludedContext);
				if (change === "pin") {
					if (!pinned.has(index) && pinned.size >= 8) {
						throw new ChatError(409, "Unpin a message before adding another.");
					}
					pinned.add(index);
					excluded.delete(index);
				} else if (change === "exclude") {
					excluded.add(index);
					pinned.delete(index);
				} else if (change === "unpin") {
					pinned.delete(index);
				} else {
					excluded.delete(index);
				}
				const updated: ChatConversation = {
					...chat,
					pinnedContext: [...pinned],
					excludedContext: [...excluded],
					updatedAt: Math.max(this.now(), chat.updatedAt + 1),
				};
				await this.save(updated);
				return updated;
			});
		} finally {
			releaseBarrier();
		}
	}

	startTurn(id: string, request: ChatTurnRequest): Promise<ChatConversation> {
		return this.turnRunner.startTurn(id, request);
	}

	turnProgress(id: string) {
		return this.turnRunner.turnProgress(id);
	}

	streamTurn(
		id: string,
		req: IncomingMessage,
		res: ServerResponse,
	): Promise<void> {
		return this.turnRunner.streamTurn(id, req, res);
	}

	streamSubscriberCount(id?: string): number {
		return this.turnRunner.streamSubscriberCount(id);
	}

	stopTurn(id: string, requestId: string): Promise<ChatConversation> {
		return this.turnRunner.stopTurn(id, requestId);
	}

	interruptVoice(
		id: string,
		requestId: string,
		played: number,
	): Promise<ChatConversation> {
		return this.turnRunner.interruptVoice(id, requestId, played);
	}

	close(): void {
		this.turnRunner.close();
		this.temporary.clearTimers();
	}

	private async cascadeDeleteOwnedFiles(chatId: string): Promise<void> {
		const candidates = await this.files.ownedNonLibraryIds(chatId);
		for (const fileId of candidates) {
			const uses = await this.fileUses(fileId);
			if (uses.length > 0) continue;
			this.documentReviews.forgetFile(fileId);
			await this.files.remove(fileId).catch((error) => {
				if (error instanceof ChatError && error.status === 404) return;
				throw error;
			});
		}
	}

	private async cleanupTurnDocuments(
		chatId: string,
		fileIds: string[],
		forceDelete: boolean,
	): Promise<void> {
		const deletedIds = new Set<string>();
		for (const fileId of new Set(fileIds)) {
			const file = await this.files.details(fileId).catch((error) => {
				if (error instanceof ChatError && error.status === 404) {
					return undefined;
				}
				throw error;
			});
			if (!file || file.saved) continue;
			if (!forceDelete && !file.autoDelete) continue;
			const otherUses = (await this.fileUses(fileId)).filter(
				(use) => use.id !== chatId,
			);
			if (otherUses.length > 0) continue;
			this.documentReviews.forgetFile(fileId);
			await this.files.remove(fileId).catch((error) => {
				if (error instanceof ChatError && error.status === 404) return;
				throw error;
			});
			deletedIds.add(fileId);
		}
		// Auto-clear pinned PDFs if files were deleted on turn end or deleteFilesOnEnd was requested
		if (deletedIds.size > 0 || forceDelete) {
			const toClear = forceDelete ? new Set(fileIds) : deletedIds;
			await this.chatLocks
				.withLock(chatId, async () => {
					const chat = await this.get(chatId).catch(() => undefined);
					if (!chat?.pinnedDocuments?.some((doc) => toClear.has(doc.id)))
						return;
					await this.save({
						...chat,
						pinnedDocuments: chat.pinnedDocuments.filter(
							(doc) => !toClear.has(doc.id),
						),
					});
				})
				.catch(() => undefined);
		}
	}

	private expireTemporary(): void {
		this.temporary.expire((id) => this.isChatBusy(id));
	}

	private async save(chat: ChatConversation): Promise<void> {
		if (chat.temporary) {
			this.temporary.set(chat, () => this.expireTemporary());
			return;
		}
		await this.store.save(chat);
	}
}

export function createConfiguredChat(
	directory: string,
	codePorts: () => number[],
	notifyTurn?: (id: string, failed: boolean) => void,
	mullvadService?: MullvadSearchService,
	serviceOptions?: ChatServiceOptions,
): ChatService | undefined {
	const options = resolveConfiguredChatOptions(codePorts, mullvadService);
	if (!options) return undefined;
	return new ChatService(
		directory,
		options.generate,
		options.searchWorker,
		options.reasoningEnabled,
		options.models,
		notifyTurn,
		undefined,
		{
			localContextBytes: options.localContextBytes,
			...(serviceOptions && {
				isSearchEnabled: serviceOptions.isSearchEnabled,
				getMaxSearchResults: serviceOptions.getMaxSearchResults,
			}),
		},
	);
}
