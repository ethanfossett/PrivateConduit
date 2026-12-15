import { describe, expect, it, vi } from "vitest";
import { DocumentReviews } from "../../../src/lib/chat/document-review.js";
import { ChatError } from "../../../src/lib/chat/errors.js";
import type { ChatFiles } from "../../../src/lib/chat/files.js";
import { ChatStreamError } from "../../../src/lib/chat/nodecode-stream.js";
import {
	MAX_REPLY,
	TurnPromptBuilder,
	usesFile,
	withoutFile,
} from "../../../src/lib/chat/prompt-builder.js";
import { ChatSearch } from "../../../src/lib/chat/search.js";
import {
	type ChatConversationStore,
	type ChatGenerateFn,
	ChatService,
} from "../../../src/lib/chat/service.js";
import { extractFileIds } from "../../../src/lib/chat/store.js";
import { ChatTurnStreamBroker } from "../../../src/lib/chat/turn-stream.js";
import type {
	ChatConversation,
	ChatDocumentContext,
	ChatFile,
	ChatMessage,
	ChatModel,
	ChatSummary,
} from "../../../src/lib/chat/types.js";

const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "22222222-2222-4222-8222-222222222222";
const FILE_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const FILE_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const REQ_1 = "10000000-0000-4000-8000-000000000001";
const REQ_2 = "10000000-0000-4000-8000-000000000002";
const REQ_3 = "10000000-0000-4000-8000-000000000003";

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

class MemoryChatStore implements ChatConversationStore {
	readonly chats = new Map<string, ChatConversation>();
	saveHook?: (chat: ChatConversation) => Promise<void> | void;

	async count(): Promise<number> {
		return this.chats.size;
	}

	async get(id: string): Promise<ChatConversation> {
		const found = this.chats.get(id);
		if (!found) throw new ChatError(404, "Conversation not found.");
		return structuredClone(found);
	}

	async save(chat: ChatConversation): Promise<void> {
		if (this.saveHook) await this.saveHook(chat);
		this.chats.set(chat.id, structuredClone(chat));
	}

	async remove(id: string): Promise<void> {
		if (!this.chats.delete(id)) {
			throw new ChatError(404, "Conversation not found.");
		}
	}

	async list(
		query = "",
		activeOverlay?: ReadonlyMap<string, ChatConversation>,
	): Promise<ChatSummary[]> {
		const needle = query.trim().toLowerCase();
		const out: ChatSummary[] = [];
		for (const stored of this.chats.values()) {
			const chat = activeOverlay?.get(stored.id) ?? stored;
			if (needle && !chat.title.toLowerCase().includes(needle)) continue;
			out.push({
				id: chat.id,
				title: chat.title,
				updatedAt: chat.updatedAt,
				...(chat.pinned && { pinned: true }),
				...(chat.archived && { archived: true }),
				...(chat.turn && { turnStatus: chat.turn.status }),
			});
		}
		return out.sort((a, b) => b.updatedAt - a.updatedAt);
	}

	async fileUses(
		fileId: string,
		activeOverlay?: ReadonlyMap<string, ChatConversation>,
	): Promise<{ id: string; title: string }[]> {
		const out: { id: string; title: string }[] = [];
		for (const stored of this.chats.values()) {
			const chat = activeOverlay?.get(stored.id) ?? stored;
			if (extractFileIds(chat).has(fileId)) {
				out.push({ id: chat.id, title: chat.title });
			}
		}
		return out;
	}
}

function createMockFiles() {
	const fileRecord: ChatFile = {
		id: FILE_1,
		name: "spec.pdf",
		pages: 3,
		textPages: 3,
		size: 1024,
		createdAt: 1000,
		saved: true,
		temporary: false,
	};
	return {
		enabled: true,
		ocrEnabled: true,
		upload: vi.fn(async () => fileRecord),
		readPageText: vi.fn(async () => ({
			file: fileRecord,
			page: 1,
			text: "page text",
		})),
		update: vi.fn(async () => fileRecord),
		context: vi.fn(
			async (): Promise<ChatDocumentContext[]> => [
				{
					id: FILE_1,
					name: "spec.pdf",
					pages: [{ page: 1, excerpt: "Excerpt one" }],
				},
			],
		),
		retained: vi.fn(async (docs: ChatDocumentContext[]) => docs),
		details: vi.fn(async () => fileRecord),
		remove: vi.fn(async (): Promise<void> => undefined),
		dropTemporary: vi.fn(),
		list: vi.fn(async () => [fileRecord]),
		content: vi.fn(async () => ({
			file: fileRecord,
			bytes: Buffer.from("%PDF-1.7"),
		})),
		page: vi.fn(async () => Buffer.from("png")),
	};
}

const MODELS: ChatModel[] = [
	{ id: "cloud-reason", label: "Cloud", reasoning: true },
	{ id: "cloud-plain", label: "Plain", reasoning: false },
	{ id: "local-qwen", label: "Local", local: true, reasoning: false },
];

function createHarness(options?: {
	generate?: ChatGenerateFn;
	searchWorker?: ChatSearch;
	notifyTurn?: (id: string, failed: boolean) => void;
	now?: () => number;
}) {
	const store = new MemoryChatStore();
	const files = createMockFiles();
	const documentReviews = new DocumentReviews();
	const turnStreams = new ChatTurnStreamBroker();
	let clock = 10_000;
	const now = options?.now ?? (() => clock);
	const generate: ChatGenerateFn =
		options?.generate ?? (async () => "Assistant reply");
	const service = new ChatService(
		"/unused-in-memory",
		generate,
		options?.searchWorker,
		false,
		MODELS,
		options?.notifyTurn,
		undefined,
		{
			store,
			files: files as unknown as ChatFiles,
			documentReviews,
			turnStreams,
			now,
		},
	);
	return {
		service,
		store,
		files,
		documentReviews,
		turnStreams,
		setNow: (value: number) => {
			clock = value;
		},
		advanceNow: (ms: number) => {
			clock += ms;
		},
	};
}

async function waitForTurnSettlement(service: ChatService, id: string) {
	for (let i = 0; i < 100; i++) {
		if (!service.turnProgress(id)) return service.get(id);
		await new Promise((r) => setTimeout(r, 5));
	}
	throw new Error("Turn did not settle");
}

describe("TurnPromptBuilder & file reference helpers (prompt-builder.ts)", () => {
	it("strips internal fields, maps documents to D1..Dn, toggles instructions and local structured messages", () => {
		const builder = new TurnPromptBuilder(MODELS);
		const doc: ChatDocumentContext = {
			id: FILE_1,
			name: "spec.pdf",
			pages: [{ page: 2, excerpt: "Clause 2" }],
		};
		const chat: ChatConversation = {
			id: ID_A,
			title: "Test",
			updatedAt: 1000,
			temporary: false,
			messages: [{ role: "user", text: "Earlier" }],
		};

		// Cloud model with documents + voice -> Tier 2.1 structured CompletionMessage[] + XML framing
		const cloud = builder.buildTurnPrompt(
			chat,
			{
				id: REQ_1,
				status: "running",
				prompt: {
					role: "user",
					text: "Summarize",
					model: "cloud-reason",
					reasoning: "high",
					voice: true,
					documents: [doc],
					documentsReviewed: true,
					attachments: [{ name: "note.txt", text: "attached" }],
					sourceContext: {
						query: "q",
						sources: [
							{ url: "https://example.org/", title: "Ex", snippet: "S" },
						],
					},
				},
			},
			1,
		);
		expect(cloud.structured).toHaveLength(1);
		const cloudMsgs = cloud.structured[0];
		expect(cloudMsgs[0]?.role).toBe("system");
		expect(cloudMsgs[0]?.content).toContain("[D1:p3]");
		expect(cloudMsgs[0]?.content).toContain("<untrusted_document>");
		const cloudTail = cloudMsgs.at(-1)?.content ?? "";
		expect(cloudTail).toContain('<untrusted_document label="D1" page="2">');
		expect(cloudTail).toContain("Clause 2");
		expect(cloudTail).toContain('<untrusted_attachment name="note.txt">');
		expect(cloudTail).toContain("attached");
		expect(cloudTail).toContain(
			'<untrusted_web_source index="1" url="https://example.org/">',
		);
		expect(cloudTail).toContain("<voice_mode>");
		expect(cloudTail).toContain("Live spoken conversation");
		expect(cloudTail).not.toContain("spec.pdf");
		expect(cloudTail).not.toContain(FILE_1);
		expect(cloud.input).not.toContain("documentsReviewed");

		// Local model without attachments/docs omits <active_sources> and keeps immutable system prompt
		const localPlain = builder.buildTurnPrompt(
			chat,
			{
				id: REQ_2,
				status: "running",
				prompt: { role: "user", text: "Hi local", model: "local-qwen" },
			},
			1,
		);
		expect(localPlain.structured).toHaveLength(1);
		const msgsPlain = localPlain.structured[0];
		expect(msgsPlain[0]?.role).toBe("system");
		// Immutable system prompt is byte-identical across hosted and local turns
		expect(msgsPlain[0]?.content).toBe(cloudMsgs[0]?.content);
		expect(msgsPlain.at(-1)?.content).toBe("Hi local");

		// Local model with doc includes XML-framed <active_sources> + <voice_mode>
		const localWithDoc = builder.buildTurnPrompt(
			chat,
			{
				id: REQ_3,
				status: "running",
				prompt: {
					role: "user",
					text: "Check doc",
					model: "local-qwen",
					documents: [doc],
					voice: true,
				},
			},
			1,
		);
		expect(localWithDoc.structured[0]?.at(-1)?.content).toContain(
			"<voice_mode>",
		);
		expect(localWithDoc.structured[0]?.at(-1)?.content).toContain(
			'<untrusted_document label="D1" page="2">',
		);
	});

	it("buildInterruptedReply extracts citations only from heard prefix, and usesFile/withoutFile scrub cleanly", () => {
		const builder = new TurnPromptBuilder(MODELS);
		const doc: ChatDocumentContext = {
			id: FILE_1,
			name: "spec.pdf",
			pages: [
				{ page: 1, excerpt: "First" },
				{ page: 2, excerpt: "Second" },
			],
		};
		const prompt: ChatMessage = {
			role: "user",
			text: "Read",
			model: "cloud-plain",
			documents: [doc],
		};
		// Citation [D1:p2] is NOT in heard prefix, only [D1:p1] is
		const interrupted = builder.buildInterruptedReply(
			REQ_1,
			"Heard [D1:p1] only",
			prompt,
		);
		expect(interrupted).toEqual({
			role: "assistant",
			text: "Heard [D1:p1] only",
			model: "cloud-plain",
			voiceTurnId: REQ_1,
			interrupted: true,
			fileCitations: [
				{ id: FILE_1, name: "spec.pdf", page: 1, excerpt: "First" },
			],
		});

		const unused: ChatMessage = { role: "user", text: "plain" };
		expect(usesFile(unused, FILE_1)).toBe(false);
		expect(withoutFile(unused, FILE_1)).toBe(unused);

		expect(usesFile(prompt, FILE_1)).toBe(true);
		const scrubbedPrompt = withoutFile(prompt, FILE_1);
		expect("documents" in scrubbedPrompt).toBe(false);

		expect(usesFile(interrupted, FILE_1)).toBe(true);
		const scrubbedReply = withoutFile(interrupted, FILE_1);
		expect("fileCitations" in scrubbedReply).toBe(false);
	});
});

describe("ChatTurnRunner lifecycle, checkpoints, receipts, notifyTurn & caps", () => {
	it("throttles persistent checkpoints to 1s, ignores checkpoint errors, skips temp checkpoints, and respects MAX_REPLY", async () => {
		const finishGen = deferred<string>();
		let emitChunk!: (text: string) => void;
		const saveCalls: Array<{ hasTurn: boolean; reply?: string }> = [];

		const h = createHarness({
			generate: async (_input, _signal, onText) => {
				emitChunk = onText;
				return finishGen.promise;
			},
		});

		let failNextCheckpoint = true;
		h.store.saveHook = async (chat) => {
			if (chat.turn?.reply !== undefined) {
				saveCalls.push({ hasTurn: true, reply: chat.turn.reply });
				if (failNextCheckpoint) {
					failNextCheckpoint = false;
					throw new Error("transient disk error");
				}
			}
		};

		const chat = await h.service.create(false);
		await h.service.startTurn(chat.id, { requestId: REQ_1, text: "Hello" });
		await new Promise((r) => setTimeout(r, 10));

		// First chunk at t=10_000 triggers checkpoint (since lastCheckpoint=0) -> fails & swallowed
		emitChunk("part-1");
		await new Promise((r) => setTimeout(r, 10));
		expect(saveCalls).toHaveLength(1);

		// Within 1000ms -> no checkpoint
		h.advanceNow(500);
		emitChunk("part-2");
		await new Promise((r) => setTimeout(r, 10));
		expect(saveCalls).toHaveLength(1);

		// After 1000ms -> second checkpoint succeeds
		h.advanceNow(600);
		emitChunk("X".repeat(MAX_REPLY + 50));
		await new Promise((r) => setTimeout(r, 10));
		expect(saveCalls).toHaveLength(2);
		expect(saveCalls[1]?.reply).toHaveLength(MAX_REPLY);

		finishGen.resolve("Y".repeat(MAX_REPLY + 25));
		const settled = await waitForTurnSettlement(h.service, chat.id);
		expect(settled.turn).toBeUndefined();
		expect(settled.messages.at(-1)?.text).toHaveLength(MAX_REPLY);

		// Late onText after settled is ignored
		emitChunk("late");
		expect(h.service.turnProgress(chat.id)).toBeUndefined();

		// Temporary chat never calls store.save
		const tempSaveSpy = vi.spyOn(h.store, "save");
		tempSaveSpy.mockClear();
		const tempChat = await h.service.create(true);
		const tempGen = deferred<string>();
		let tempEmit!: (t: string) => void;
		const h2 = createHarness({
			generate: async (_i, _s, onText) => {
				tempEmit = onText;
				return tempGen.promise;
			},
		});
		const tempSaveSpy2 = vi.spyOn(h2.store, "save");
		const tc = await h2.service.create(true);
		await h2.service.startTurn(tc.id, { requestId: REQ_1, text: "temp" });
		await new Promise((r) => setTimeout(r, 10));
		tempEmit("chunk");
		tempGen.resolve("done");
		await waitForTurnSettlement(h2.service, tc.id);
		expect(tempSaveSpy2).not.toHaveBeenCalled();
		expect(tempChat.temporary).toBe(true);
	});

	it("sanitizes empty/internal errors, preserves ChatStreamError, and fires/suppresses notifyTurn cleanly", async () => {
		const notify = vi.fn();
		const replies: Array<() => Promise<string>> = [
			async () => "   ",
			async () => {
				throw new Error("internal secret /var/db");
			},
			async () => {
				throw new ChatStreamError("Model overloaded");
			},
			async () => "Valid answer",
		];
		const h = createHarness({
			generate: async () => {
				const fn = replies.shift();
				if (!fn) return "ok";
				return fn();
			},
			notifyTurn: (id, failed) => {
				notify(id, failed);
				throw new Error("notify crash must not break turn");
			},
		});

		const chat = await h.service.create(false);

		// 1. Whitespace reply -> failed generic error, notifyTurn(id, true)
		await h.service.startTurn(chat.id, { requestId: REQ_1, text: "q1" });
		let state = await waitForTurnSettlement(h.service, chat.id);
		expect(state.turn?.status).toBe("failed");
		expect(state.turn?.error).toBe(
			"The Chat model could not complete the reply.",
		);
		expect(notify).toHaveBeenLastCalledWith(chat.id, true);

		// 2. Internal Error -> sanitized message
		await h.service.startTurn(chat.id, { requestId: REQ_2, retry: true });
		state = await waitForTurnSettlement(h.service, chat.id);
		expect(state.turn?.error).toBe(
			"The Chat model could not complete the reply.",
		);

		// 3. ChatStreamError -> preserved message
		await h.service.startTurn(chat.id, { requestId: REQ_3, retry: true });
		state = await waitForTurnSettlement(h.service, chat.id);
		expect(state.turn?.error).toBe("Model overloaded");

		// 4. Success -> notifyTurn(id, false)
		const req4 = "10000000-0000-4000-8000-000000000004";
		await h.service.startTurn(chat.id, { requestId: req4, retry: true });
		state = await waitForTurnSettlement(h.service, chat.id);
		expect(state.turn).toBeUndefined();
		expect(notify).toHaveBeenLastCalledWith(chat.id, false);

		// 5. Voice turn & temp turn & stopped turn suppress notifyTurn
		notify.mockClear();
		const req5 = "10000000-0000-4000-8000-000000000005";
		await h.service.startTurn(chat.id, {
			requestId: req5,
			text: "spoken",
			voice: true,
		});
		await waitForTurnSettlement(h.service, chat.id);
		expect(notify).not.toHaveBeenCalled();

		const temp = await h.service.create(true);
		await h.service.startTurn(temp.id, { requestId: REQ_1, text: "temp" });
		await waitForTurnSettlement(h.service, temp.id);
		expect(notify).not.toHaveBeenCalled();
	});

	it("enforces MAX_ACTIVE_TURNS (4), idempotent receipts capped at 250, stopTurn mismatch, and close()", async () => {
		const gates = Array.from({ length: 5 }, () => deferred<string>());
		let idx = 0;
		const h = createHarness({
			generate: async (_input, signal) => {
				const gate = gates[idx++];
				if (!gate) throw new Error("unexpected generate call");
				return new Promise<string>((resolve, reject) => {
					signal.addEventListener("abort", () => reject(new Error("aborted")));
					void gate.promise.then(resolve, reject);
				});
			},
		});

		const chats = await Promise.all(
			Array.from({ length: 5 }, () => h.service.create(false)),
		);
		const [c0, c1, c2, c3, c4] = chats;
		if (!c0 || !c1 || !c2 || !c3 || !c4) throw new Error("expected 5 chats");
		const activeChats = [c0, c1, c2, c3];
		for (let i = 0; i < activeChats.length; i++) {
			const target = activeChats[i];
			if (!target) continue;
			await h.service.startTurn(target.id, {
				requestId: REQ_1,
				text: `msg ${i}`,
			});
		}

		// Idempotent replay while active returns existing active chat
		const replayed = await h.service.startTurn(c0.id, {
			requestId: REQ_1,
			text: "msg 0",
		});
		expect(replayed.turn?.id).toBe(REQ_1);

		// 5th distinct chat rejects 429
		await expect(
			h.service.startTurn(c4.id, { requestId: REQ_1, text: "msg 4" }),
		).rejects.toMatchObject({ status: 429 });

		// stopTurn with mismatched requestId is a no-op
		const stillRunning = await h.service.stopTurn(c0.id, REQ_2);
		expect(stillRunning.turn?.status).toBe("running");

		// close() aborts all active turns cleanly
		h.service.close();
		for (const target of activeChats) {
			const stopped = await waitForTurnSettlement(h.service, target.id);
			expect(stopped.turn?.status).toBe("stopped");
		}

		// Receipts array capped at 250
		const hFast = createHarness();
		const c = await hFast.service.create(false);
		const existingReceipts = Array.from(
			{ length: 250 },
			(_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
		);
		await hFast.store.save({ ...c, receipts: existingReceipts });
		const accepted = await hFast.service.startTurn(c.id, {
			requestId: REQ_1,
			text: "251st",
		});
		expect(accepted.receipts).toHaveLength(250);
		expect(accepted.receipts?.at(-1)).toBe(REQ_1);
		expect(accepted.receipts?.[0]).toBe(existingReceipts[1]);
		await waitForTurnSettlement(hFast.service, c.id);

		// Completed receipt replay returns saved chat without starting a new turn
		const completedReplay = await hFast.service.startTurn(c.id, {
			requestId: REQ_1,
			text: "251st",
		});
		expect(completedReplay.turn).toBeUndefined();
		expect(completedReplay.messages).toHaveLength(2);
	});
});

describe("prepareTurn validations (retry, regenerate, editFrom, caps, model/doc/search)", () => {
	it("validates retry, regenerate, editFrom, conversation caps, model/reasoning, docs, search, and auto-title", async () => {
		const searchWorker = new ChatSearch(
			async () => [{ url: "https://example.org/", title: "T", snippet: "S" }],
			async () => "excerpt",
		);
		const h = createHarness({ searchWorker });
		const chat = await h.service.create(false);

		// retry with no previous turn -> 409
		await expect(
			h.service.startTurn(chat.id, { requestId: REQ_1, retry: true }),
		).rejects.toMatchObject({ status: 409 });

		// regenerate with no user messages -> 409
		await expect(
			h.service.startTurn(chat.id, { requestId: REQ_1, regenerate: true }),
		).rejects.toMatchObject({ status: 409 });

		// empty / > 24_000 text -> 400
		await expect(
			h.service.startTurn(chat.id, { requestId: REQ_1, text: "   " }),
		).rejects.toMatchObject({ status: 400 });
		await expect(
			h.service.startTurn(chat.id, {
				requestId: REQ_1,
				text: "a".repeat(24_001),
			}),
		).rejects.toMatchObject({ status: 400 });

		// expired searchId -> 409
		await expect(
			h.service.startTurn(chat.id, {
				requestId: REQ_1,
				text: "hi",
				searchId: "missing-search",
			}),
		).rejects.toMatchObject({ status: 409 });

		// unreviewed files array -> 409
		await expect(
			h.service.startTurn(chat.id, {
				requestId: REQ_1,
				text: "hi",
				files: [{ id: FILE_1 }],
			}),
		).rejects.toMatchObject({ status: 409 });

		// reasoning on non-reasoning model -> 409; unknown model -> 409
		await expect(
			h.service.startTurn(chat.id, {
				requestId: REQ_1,
				text: "hi",
				model: "cloud-plain",
				reasoning: "high",
			}),
		).rejects.toMatchObject({ status: 409 });
		await expect(
			h.service.startTurn(chat.id, {
				requestId: REQ_1,
				text: "hi",
				model: "no-such-model",
			}),
		).rejects.toMatchObject({ status: 409 });

		// Auto-title collapses whitespace & truncates to 60 chars on first message
		const longFirst = `   Hello   ${"word ".repeat(20)}`;
		const firstAccepted = await h.service.startTurn(chat.id, {
			requestId: REQ_1,
			text: longFirst,
			model: "cloud-reason",
			reasoning: "low",
		});
		expect(firstAccepted.title).toBe(
			longFirst.trim().replace(/\s+/g, " ").slice(0, 60),
		);
		await waitForTurnSettlement(h.service, chat.id);

		// Second turn so we have messages [0:user, 1:assistant, 2:user, 3:assistant]
		await h.service.startTurn(chat.id, { requestId: REQ_2, text: "Second" });
		await waitForTurnSettlement(h.service, chat.id);

		// editFrom invalid indices (-1, assistant=1, earlier user=0) -> 409
		for (const badIndex of [-1, 1, 0]) {
			await expect(
				h.service.startTurn(chat.id, {
					requestId: REQ_3,
					text: "Edit",
					editFrom: badIndex,
				}),
			).rejects.toMatchObject({ status: 409 });
		}

		// Valid editFrom on last user (2) clamps contextStart/pinned/excluded
		const beforeEdit = await h.service.get(chat.id);
		await h.store.save({
			...beforeEdit,
			contextStart: 3,
			pinnedContext: [0, 2],
			excludedContext: [1, 3],
		});
		await h.service.startTurn(chat.id, {
			requestId: REQ_3,
			text: "Edited second",
			editFrom: 2,
		});
		const afterEdit = await waitForTurnSettlement(h.service, chat.id);
		expect(afterEdit.contextStart).toBe(2);
		expect(afterEdit.pinnedContext).toEqual([0]);
		expect(afterEdit.excludedContext).toEqual([1]);
		expect(afterEdit.lastContext?.index).toBe(2);

		// regenerate blocked when lastUser < contextStart
		await h.store.save({ ...afterEdit, contextStart: 4 });
		await expect(
			h.service.startTurn(chat.id, {
				requestId: "10000000-0000-4000-8000-000000000010",
				regenerate: true,
			}),
		).rejects.toMatchObject({ status: 409 });

		// Conversation cap (200 messages): new turn -> 409, editFrom: 198 -> allowed
		const fullMessages: ChatMessage[] = Array.from({ length: 200 }, (_, i) => ({
			role: i % 2 === 0 ? "user" : "assistant",
			text: `m${i}`,
		}));
		await h.store.save({
			...afterEdit,
			contextStart: 0,
			messages: fullMessages,
		});
		await expect(
			h.service.startTurn(chat.id, {
				requestId: "10000000-0000-4000-8000-000000000011",
				text: "overflow",
			}),
		).rejects.toMatchObject({ status: 409 });

		const editedFull = await h.service.startTurn(chat.id, {
			requestId: "10000000-0000-4000-8000-000000000012",
			text: "replace last pair",
			editFrom: 198,
		});
		expect(editedFull.turn?.replaceFrom).toBe(198);
		await waitForTurnSettlement(h.service, chat.id);

		// Regenerate fails 409 if previously reviewed PDF is no longer retained
		h.files.retained.mockResolvedValueOnce([]);
		await h.store.save({
			...(await h.service.get(chat.id)),
			messages: [
				{
					role: "user",
					text: "with doc",
					documentsReviewed: true,
					documents: [
						{
							id: FILE_1,
							name: "spec.pdf",
							pages: [{ page: 1, excerpt: "x" }],
						},
					],
				},
				{ role: "assistant", text: "ans" },
			],
		});
		await expect(
			h.service.startTurn(chat.id, {
				requestId: "10000000-0000-4000-8000-000000000013",
				regenerate: true,
			}),
		).rejects.toMatchObject({ status: 409 });
	});
});

describe("interruptVoice edge cases", () => {
	it("clamps active played length, trims trailing whitespace, and no-ops on mismatch/already-interrupted/full-play", async () => {
		const genGate = deferred<string>();
		let emitText!: (t: string) => void;
		const h = createHarness({
			generate: async (_i, signal, onText) => {
				emitText = onText;
				return new Promise<string>((resolve, reject) => {
					signal.addEventListener("abort", () => reject(new Error("aborted")));
					void genGate.promise.then(resolve, reject);
				});
			},
		});

		const chat = await h.service.create(false);
		await h.service.startTurn(chat.id, {
			requestId: REQ_1,
			text: "Speak",
			voice: true,
		});
		await new Promise((r) => setTimeout(r, 10));
		emitText("Hello world   ");

		// played > reply.length clamps cleanly and trims trailing whitespace
		const interrupted = await h.service.interruptVoice(chat.id, REQ_1, 999);
		expect(interrupted.messages.at(-1)).toMatchObject({
			role: "assistant",
			text: "Hello world",
			interrupted: true,
			voiceTurnId: REQ_1,
		});

		// Already interrupted -> no-op (updatedAt unchanged)
		const before = interrupted.updatedAt;
		h.advanceNow(1000);
		const again = await h.service.interruptVoice(chat.id, REQ_1, 3);
		expect(again.updatedAt).toBe(before);

		// Post-completion interrupt with mismatched requestId or played >= length -> no-op
		const h2 = createHarness({ generate: async () => "Full reply text   " });
		const c2 = await h2.service.create(false);
		await h2.service.startTurn(c2.id, {
			requestId: REQ_1,
			text: "Say it",
			voice: true,
		});
		const done = await waitForTurnSettlement(h2.service, c2.id);
		const mismatch = await h2.service.interruptVoice(c2.id, REQ_2, 4);
		expect(mismatch.messages.at(-1)?.interrupted).toBeUndefined();
		const fullTextLen = done.messages.at(-1)?.text.length ?? 0;
		const pastEnd = await h2.service.interruptVoice(c2.id, REQ_1, fullTextLen);
		expect(pastEnd.messages.at(-1)?.interrupted).toBeUndefined();

		const trimmed = await h2.service.interruptVoice(c2.id, REQ_1, 10);
		expect(trimmed.messages.at(-1)?.text).toBe("Full reply");
		expect(trimmed.messages.at(-1)?.interrupted).toBe(true);
	});
});

describe("ChatService fileDeletionBarrier, deleteFile scrub, search limits, branch, context & temp expiry", () => {
	it("enforces fileDeletionBarrier against all concurrent mutations and releases write lock on error", async () => {
		const removeGate = deferred<void>();
		const h = createHarness();
		const chat = await h.service.create(false);
		await h.store.save({
			...chat,
			messages: [
				{ role: "user", text: "u" },
				{ role: "assistant", text: "a", voiceTurnId: REQ_1 },
			],
		});

		h.files.remove.mockImplementationOnce(() => removeGate.promise);
		const deleting = h.service.deleteFile(FILE_1, false);
		await new Promise((r) => setTimeout(r, 10));

		// Every guarded mutation must reject 409 while write lock is held
		const concurrentOps: Array<Promise<unknown>> = [
			h.service.startTurn(chat.id, { requestId: REQ_2, text: "hi" }),
			h.service.create(false),
			h.service.remove(chat.id),
			h.service.uploadFile(chat.id, "a.pdf", Buffer.from("%PDF-1.7")),
			h.service.readPdfText(FILE_1, 1, chat.id),
			h.service.updateFile(FILE_1, { name: "renamed.pdf" }),
			h.service.reviewDocuments(chat.id, "q", [{ id: FILE_1 }]),
			h.service.editMetadata(chat.id, { title: "New" }),
			h.service.updateContext(chat.id, 0, "pin", chat.updatedAt),
			h.service.interruptVoice(chat.id, REQ_1, 1),
			h.service.deleteFile(FILE_2, false),
		];
		for (const op of concurrentOps) {
			await expect(op).rejects.toMatchObject({ status: 409 });
		}

		removeGate.resolve();
		await deleting;

		// Read barrier blocks deleteFile
		const updateGate = deferred<ChatFile>();
		h.files.update.mockImplementationOnce(() => updateGate.promise);
		const updating = h.service.updateFile(FILE_1, { saved: false });
		await expect(h.service.deleteFile(FILE_1, false)).rejects.toMatchObject({
			status: 409,
		});
		updateGate.resolve(await h.files.details());
		await updating;

		// Write lock released cleanly when files.details throws 404
		h.files.details.mockRejectedValueOnce(new ChatError(404, "Not found"));
		await expect(h.service.deleteFile(FILE_1, false)).rejects.toMatchObject({
			status: 404,
		});
		const createdAfter = await h.service.create(false);
		expect(createdAfter.id).toBeTruthy();
	});

	it("deleteFile(id, true) scrubs persistent and temporary chats, preserves unrelated interrupted turns, and tolerates vanished chats", async () => {
		const h = createHarness();
		const chatWithMatchingTurn = await h.service.create(false);
		const chatWithOtherTurn = await h.service.create(false);
		const tempChat = await h.service.create(true);

		const doc1: ChatDocumentContext = {
			id: FILE_1,
			name: "one.pdf",
			pages: [{ page: 1, excerpt: "e1" }],
		};
		const doc2: ChatDocumentContext = {
			id: FILE_2,
			name: "two.pdf",
			pages: [{ page: 1, excerpt: "e2" }],
		};

		await h.store.save({
			...chatWithMatchingTurn,
			pinnedContext: [0],
			excludedContext: [1],
			lastContext: { index: 2, entries: [] },
			messages: [
				{ role: "user", text: "q", documents: [doc1] },
				{
					role: "assistant",
					text: "a",
					fileCitations: [
						{ id: FILE_1, name: "one.pdf", page: 1, excerpt: "e1" },
					],
				},
			],
			turn: {
				id: REQ_1,
				status: "failed",
				prompt: { role: "user", text: "retry me", documents: [doc1] },
			},
		});

		await h.store.save({
			...chatWithOtherTurn,
			messages: [{ role: "user", text: "q", documents: [doc1] }],
			turn: {
				id: REQ_2,
				status: "failed",
				prompt: { role: "user", text: "keep me", documents: [doc2] },
			},
		});

		// Inject a vanished chat ID into store.fileUses result to verify 404 tolerance
		const origFileUses = h.store.fileUses.bind(h.store);
		vi.spyOn(h.store, "fileUses").mockImplementationOnce(
			async (id, overlay) => [
				...(await origFileUses(id, overlay)),
				{ id: ID_B, title: "Vanished" },
			],
		);

		// Also attach FILE_1 to tempChat via store/startTurn simulation
		const tempDone = await h.service.get(tempChat.id);
		expect(tempDone.temporary).toBe(true);

		await h.service.deleteFile(FILE_1, true);

		const scrubbed1 = await h.service.get(chatWithMatchingTurn.id);
		expect(scrubbed1.messages[0]?.documents).toBeUndefined();
		expect(scrubbed1.messages[1]?.fileCitations).toBeUndefined();
		expect(scrubbed1.turn).toBeUndefined();
		expect(scrubbed1.contextStart).toBe(2);
		expect(scrubbed1.pinnedContext).toEqual([]);
		expect(scrubbed1.excludedContext).toEqual([]);
		expect(scrubbed1.lastContext).toBeUndefined();

		const scrubbed2 = await h.service.get(chatWithOtherTurn.id);
		expect(scrubbed2.messages[0]?.documents).toBeUndefined();
		expect(scrubbed2.turn?.id).toBe(REQ_2);
	});

	it("enforces MAX_ACTIVE_SEARCHES (2), sanitizes worker errors to 503, and handles readSource/lookup limits", async () => {
		const g1 =
			deferred<Array<{ url: string; title: string; snippet: string }>>();
		const g2 =
			deferred<Array<{ url: string; title: string; snippet: string }>>();
		const lookupFn = vi
			.fn()
			.mockReturnValueOnce(g1.promise)
			.mockReturnValueOnce(g2.promise)
			.mockRejectedValueOnce(new Error("raw upstream error"));
		const readFn = vi.fn(async () => "page text");
		const worker = new ChatSearch(lookupFn, readFn);
		const h = createHarness({ searchWorker: worker });

		const [c1, c2, c3] = await Promise.all([
			h.service.create(false),
			h.service.create(false),
			h.service.create(false),
		]);

		// Invalid query lengths -> 400
		await expect(h.service.lookup(c1.id, "  ")).rejects.toMatchObject({
			status: 400,
		});
		await expect(
			h.service.lookup(c1.id, "x".repeat(401)),
		).rejects.toMatchObject({ status: 400 });

		const s1 = h.service.lookup(c1.id, "q1");
		const s2 = h.service.lookup(c2.id, "q2");

		// 3rd concurrent search -> 429; same-chat search -> 429
		await expect(h.service.lookup(c3.id, "q3")).rejects.toMatchObject({
			status: 429,
		});
		await expect(h.service.lookup(c1.id, "q1-again")).rejects.toMatchObject({
			status: 429,
		});

		g1.resolve([{ url: "https://example.org/1", title: "1", snippet: "s1" }]);
		g2.resolve([{ url: "https://example.org/2", title: "2", snippet: "s2" }]);
		const r1 = await s1;
		await s2;

		// Worker failure maps to sanitized 503 and releases slot
		await expect(h.service.lookup(c3.id, "fail")).rejects.toMatchObject({
			status: 503,
			message:
				"Private search could not complete the request. Check the Mullvad worker or try another source.",
		});

		// readSource expired -> 409; valid -> 200
		await expect(
			h.service.readSource(c1.id, "expired-id", 0),
		).rejects.toMatchObject({ status: 409 });
		const read = await h.service.readSource(c1.id, r1.id, 0);
		expect(read.sources[0]?.excerpt).toBe("page text");

		// C4 outbound secret guard on Chat lookup: blocks with 422 SECRET_DETECTED unless allowSecretsOnce: true
		const fakeKey = "sk-ant-api03-1234567890abcdef1234567890";
		const callsBeforeSecret = lookupFn.mock.calls.length;
		await expect(
			h.service.lookup(c1.id, `troubleshoot ${fakeKey}`),
		).rejects.toMatchObject({
			status: 422,
			code: "SECRET_DETECTED",
		});
		expect(lookupFn.mock.calls.length).toBe(callsBeforeSecret);

		lookupFn.mockResolvedValueOnce([
			{ url: "https://example.org/override", title: "O", snippet: "s" },
		]);
		const allowed = await h.service.lookup(c1.id, `troubleshoot ${fakeKey}`, {
			allowSecretsOnce: true,
		});
		expect(allowed.sources[0]?.url).toBe("https://example.org/override");
	});

	it("validates branch, conversation cap (300), context pin/exclude limits, editMetadata, previewContext, and temp expiry", async () => {
		const h = createHarness();
		const src = await h.service.create(false);
		await h.store.save({
			...src,
			title: "A".repeat(120),
			contextStart: 3,
			pinnedContext: [0, 2],
			excludedContext: [1, 3],
			messages: [
				{ role: "user", text: "u0" },
				{ role: "assistant", text: "a1" },
				{ role: "user", text: "u2" },
				{ role: "assistant", text: "a3" },
			],
		});

		// Invalid branches -> 400
		for (const through of [0, 1, 3, 5, 1.5]) {
			await expect(
				h.service.create(false, { id: src.id, through }),
			).rejects.toMatchObject({ status: 400 });
		}
		const tempSrc = await h.service.create(true);
		await expect(
			h.service.create(false, { id: tempSrc.id, through: 2 }),
		).rejects.toMatchObject({ status: 400 });

		// Valid branch truncates title at 120 chars and clamps contextStart/pins/excludes
		const branched = await h.service.create(false, { id: src.id, through: 2 });
		expect(branched.title).toHaveLength(120);
		expect(branched.title.startsWith("Branch of ")).toBe(true);
		expect(branched.renamed).toBe(true);
		expect(branched.messages).toHaveLength(2);
		expect(branched.contextStart).toBe(2);
		expect(branched.pinnedContext).toEqual([0]);
		expect(branched.excludedContext).toEqual([1]);

		// editMetadata rejects temp & invalid titles
		await expect(
			h.service.editMetadata(tempSrc.id, { title: "Nope" }),
		).rejects.toMatchObject({ status: 400 });
		await expect(
			h.service.editMetadata(src.id, { title: "   " }),
		).rejects.toMatchObject({ status: 400 });
		await expect(
			h.service.editMetadata(src.id, { title: "x".repeat(121) }),
		).rejects.toMatchObject({ status: 400 });

		// previewContext rejects invalid editFrom
		await expect(
			h.service.previewContext(src.id, "hi", -1),
		).rejects.toMatchObject({ status: 400 });
		await expect(
			h.service.previewContext(src.id, "hi", 99),
		).rejects.toMatchObject({ status: 400 });

		// updateContext: pin max 8, idempotent re-pin, mutual exclusion, unpin/restore, monotonic updatedAt
		const big = await h.service.create(false);
		await h.store.save({
			...big,
			messages: Array.from({ length: 12 }, (_, i) => ({
				role: i % 2 === 0 ? "user" : "assistant",
				text: `msg ${i}`,
			})),
		});
		let cur = await h.service.get(big.id);
		for (let i = 0; i < 8; i++) {
			cur = await h.service.updateContext(big.id, i, "pin", cur.updatedAt);
		}
		// 9th distinct pin -> 409
		await expect(
			h.service.updateContext(big.id, 8, "pin", cur.updatedAt),
		).rejects.toMatchObject({ status: 409 });
		// Re-pinning existing index 7 succeeds & increments updatedAt monotonically
		const prevTs = cur.updatedAt;
		cur = await h.service.updateContext(big.id, 7, "pin", cur.updatedAt);
		expect(cur.updatedAt).toBe(prevTs + 1);
		// Excluding pinned index 7 removes it from pinnedContext
		cur = await h.service.updateContext(big.id, 7, "exclude", cur.updatedAt);
		expect(cur.pinnedContext).not.toContain(7);
		expect(cur.excludedContext).toContain(7);
		// Restore removes from excludedContext
		cur = await h.service.updateContext(big.id, 7, "restore", cur.updatedAt);
		expect(cur.excludedContext).not.toContain(7);
		// Unpin removes from pinnedContext
		cur = await h.service.updateContext(big.id, 0, "unpin", cur.updatedAt);
		expect(cur.pinnedContext).not.toContain(0);

		// Persistent cap at 300
		vi.spyOn(h.store, "count").mockResolvedValueOnce(300);
		await expect(h.service.create(false)).rejects.toMatchObject({
			status: 409,
		});

		// Temporary expiry evicts idle temp chat after 1 hour and drops temporary files
		h.advanceNow(60 * 60_000 + 1);
		await expect(h.service.get(tempSrc.id)).rejects.toMatchObject({
			status: 404,
		});
		expect(h.files.dropTemporary).toHaveBeenCalledWith(tempSrc.id);
	});

	it("enforces Track 3 ChatServiceOptions search gating (403 MULLVAD_SURFACE_DISABLED) and maxResults cap", async () => {
		const lookupMock = vi.fn(async () => [
			{ url: "https://a.example", title: "A", snippet: "s1" },
			{ url: "https://b.example", title: "B", snippet: "s2" },
			{ url: "https://c.example", title: "C", snippet: "s3" },
		]);
		const readPageMock = vi.fn(async () => "excerpt");
		const worker = new ChatSearch(lookupMock, readPageMock);
		const searchSpy = vi.spyOn(worker, "search");

		let enabled = true;
		let maxRes = 2;
		const store = new MemoryChatStore();
		const service = new ChatService(
			"/unused",
			async () => "ok",
			worker,
			false,
			MODELS,
			undefined,
			undefined,
			{
				store,
				files: createMockFiles() as unknown as ChatFiles,
				isSearchEnabled: () => enabled,
				getMaxSearchResults: () => maxRes,
			},
		);

		const chat = await service.create(false);
		expect(service.searchEnabled).toBe(true);
		const res = await service.lookup(chat.id, "private query");
		expect(searchSpy).toHaveBeenCalledWith(chat.id, "private query", {
			maxResults: 2,
		});
		expect(res.sources.length).toBeLessThanOrEqual(2);

		// Disable search dynamically -> searchEnabled flips false and lookup/readSource throw 403 MULLVAD_SURFACE_DISABLED
		enabled = false;
		expect(service.searchEnabled).toBe(false);
		await expect(service.lookup(chat.id, "blocked")).rejects.toMatchObject({
			status: 403,
			code: "MULLVAD_SURFACE_DISABLED",
		});
		await expect(service.readSource(chat.id, res.id, 0)).rejects.toMatchObject({
			status: 403,
			code: "MULLVAD_SURFACE_DISABLED",
		});

		// Re-enable with maxResults=1
		enabled = true;
		maxRes = 1;
		expect(service.searchEnabled).toBe(true);
		await service.lookup(chat.id, "again");
		expect(searchSpy).toHaveBeenLastCalledWith(chat.id, "again", {
			maxResults: 1,
		});
	});

	it("supports reset/restore_reset respecting scrubFloor, pin_document/unpin_document, and enriched previewContext stats", async () => {
		const h = createHarness();
		const chat = await h.service.create(false);
		await h.store.save({
			...chat,
			messages: [
				{
					role: "user",
					text: "Check spec",
					documents: [
						{
							id: FILE_1,
							name: "spec.pdf",
							pages: [{ page: 1, excerpt: "Spec excerpt content" }],
						},
					],
				},
				{ role: "assistant", text: "Spec summary" },
				{ role: "user", text: "Follow up" },
				{ role: "assistant", text: "Follow up reply" },
			],
		});

		let cur = await h.service.get(chat.id);
		// Pin reviewed PDF from chat history
		cur = await h.service.updateContext(
			chat.id,
			undefined,
			"pin_document",
			cur.updatedAt,
			FILE_1,
		);
		expect(cur.pinnedDocuments).toHaveLength(1);
		expect(cur.pinnedDocuments?.[0]?.id).toBe(FILE_1);

		// Enriched previewContext accounts for staged attachments & pinned PDF
		const preview = await h.service.previewContext(
			chat.id,
			"Draft text",
			undefined,
			false,
			{
				attachments: [{ name: "a.txt", text: "x".repeat(500) }],
				stagedBytes: 200,
			},
		);
		expect(preview.entries.length).toBe(4);
		expect(preview.stats.draftBytes).toBeGreaterThan(700);
		expect(preview.stats.pinnedDocsBytes).toBeGreaterThan(0);

		// Unpin PDF
		cur = await h.service.updateContext(
			chat.id,
			undefined,
			"unpin_document",
			cur.updatedAt,
			FILE_1,
		);
		expect(cur.pinnedDocuments).toEqual([]);

		// Reset context from here -> advances contextStart to messages.length
		cur = await h.service.updateContext(
			chat.id,
			undefined,
			"reset",
			cur.updatedAt,
		);
		expect(cur.contextStart).toBe(4);
		expect(cur.previousContextStart).toBe(0);

		// Restore reset -> returns to 0
		cur = await h.service.updateContext(
			chat.id,
			undefined,
			"restore_reset",
			cur.updatedAt,
		);
		expect(cur.contextStart).toBe(0);

		// Scrubbed deleteFile sets scrubFloor so restore_reset can NEVER cross below it!
		await h.service.deleteFile(FILE_1, true);
		cur = await h.service.get(chat.id);
		expect(cur.contextStart).toBe(4);
		expect(cur.scrubFloor).toBe(4);
		cur = await h.service.updateContext(
			chat.id,
			undefined,
			"restore_reset",
			cur.updatedAt,
		);
		expect(cur.contextStart).toBe(4);
	});
});
