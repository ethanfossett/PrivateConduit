import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatGenerateFn } from "../../../src/lib/chat/config.js";
import { DocumentReviews } from "../../../src/lib/chat/document-review.js";
import { ChatFiles } from "../../../src/lib/chat/files.js";
import { KeyedLock, ReadWriteLock } from "../../../src/lib/chat/locks.js";
import {
	MAX_REPLY,
	TurnPromptBuilder,
} from "../../../src/lib/chat/prompt-builder.js";
import { ChatTurnRunner } from "../../../src/lib/chat/turn-runner.js";
import { ChatTurnStreamBroker } from "../../../src/lib/chat/turn-stream.js";
import type {
	ChatConversation,
	ChatModel,
} from "../../../src/lib/chat/types.js";

function makeFakeSsePair() {
	const reqEmitter = new EventEmitter() as IncomingMessage;
	reqEmitter.httpVersionMajor = 1;
	reqEmitter.setTimeout = vi.fn().mockReturnValue(reqEmitter);
	const chunks: string[] = [];
	let ended = false;
	const resFake = Object.assign(new EventEmitter(), {
		destroyed: false,
		writableEnded: false,
		writeHead: vi.fn(),
		setTimeout: vi.fn(),
		flushHeaders: vi.fn(),
		write: vi.fn((chunk: string) => {
			chunks.push(chunk);
			return true;
		}),
		end: vi.fn((chunk?: string) => {
			if (chunk) chunks.push(chunk);
			ended = true;
			resFake.writableEnded = true;
		}),
	});
	const resEmitter = resFake as unknown as ServerResponse;
	return {
		req: reqEmitter,
		res: resEmitter,
		getOutput: () => chunks.join(""),
		isEnded: () => ended,
	};
}

describe("ChatTurnRunner (C4, M10, M12, H13)", () => {
	let dir: string;
	const syntheticKey = [
		"sk-ant-api03-",
		"AbCdEfGhIjKlMnOpQrStUvWxYz123456",
	].join("");

	const MODELS: ChatModel[] = [
		{ id: "cyber-v1", label: "Cyber v1", reasoning: true },
		{ id: "qwen3-local", label: "Qwen3 Local", reasoning: false, local: true },
	];

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "conduit-turn-runner-"));
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	function createHarness(options?: {
		generate?: ChatGenerateFn;
		models?: ChatModel[];
		onTurnDocumentsDone?: (
			chatId: string,
			fileIds: string[],
			forceDelete: boolean,
		) => Promise<void>;
	}) {
		const chats = new Map<string, ChatConversation>();
		const files = new ChatFiles(join(dir, "files"));
		const documentReviews = new DocumentReviews();
		const turnStreams = new ChatTurnStreamBroker();
		const models = options?.models ?? MODELS;
		const generate: ChatGenerateFn =
			options?.generate ?? vi.fn(async () => "Model reply");
		const runner = new ChatTurnRunner({
			generate,
			promptBuilder: new TurnPromptBuilder(models),
			files,
			documentReviews,
			searchWorker: undefined,
			turnStreams,
			models,
			reasoningEnabled: true,
			fileDeletionBarrier: new ReadWriteLock(),
			chatLocks: new KeyedLock<string>(),
			isSearchActive: () => false,
			getChat: async (id) => {
				const chat = chats.get(id);
				if (!chat) throw new Error(`Missing chat ${id}`);
				return chat;
			},
			saveChat: async (chat) => {
				chats.set(chat.id, chat);
			},
			expireTemporary: () => undefined,
			...(options?.onTurnDocumentsDone && {
				onTurnDocumentsDone: options.onTurnDocumentsDone,
			}),
			notifyTurn: undefined,
			now: () => 1_700_000_000_000,
		});

		const chatId = randomUUID();
		chats.set(chatId, {
			id: chatId,
			title: "New chat",
			updatedAt: 1_700_000_000_000,
			temporary: false,
			messages: [],
		});

		return {
			runner,
			chats,
			chatId,
			files,
			documentReviews,
			turnStreams,
			generate,
		};
	}

	it("blocks secrets in hosted Chat text, attachments, and PDF excerpts with 422, allowing local models and allowSecretsOnce", async () => {
		const { runner, chats, chatId, files, documentReviews, generate } =
			createHarness();

		// 1. Prompt text secret blocked on hosted model
		await expect(
			runner.startTurn(chatId, {
				requestId: randomUUID(),
				model: "cyber-v1",
				text: `Please inspect ${syntheticKey}`,
			}),
		).rejects.toMatchObject({ status: 422, code: "SECRET_DETECTED" });
		expect(generate).not.toHaveBeenCalled();

		// 2. Attachment secret blocked on hosted model
		await expect(
			runner.startTurn(chatId, {
				requestId: randomUUID(),
				model: "cyber-v1",
				text: "Review attachment",
				attachments: [
					{ name: ".env", text: "STRIPE_KEY=live_stripe_secret_value_9988" },
				],
			}),
		).rejects.toMatchObject({ status: 422, code: "SECRET_DETECTED" });
		expect(generate).not.toHaveBeenCalled();

		// 3. Approved PDF excerpt secret blocked on hosted model (while preserving pending review)
		const docId = randomUUID();
		vi.spyOn(files, "retained").mockImplementation(async (docs) => docs);
		const review = documentReviews.create(chatId, "Check PDF", [
			{
				id: docId,
				name: "creds.pdf",
				pages: [{ page: 1, excerpt: `Token: ${syntheticKey}` }],
			},
		]);
		await expect(
			runner.startTurn(chatId, {
				requestId: randomUUID(),
				model: "cyber-v1",
				text: "Check PDF",
				documentApproval: {
					reviewId: review.reviewId,
					documents: [
						{
							id: docId,
							pages: [{ page: 1, excerpt: `Token: ${syntheticKey}` }],
						},
					],
				},
			}),
		).rejects.toMatchObject({ status: 422, code: "SECRET_DETECTED" });
		expect(generate).not.toHaveBeenCalled();

		// 4. allowSecretsOnce permits the hosted turn cleanly
		const allowedReq = randomUUID();
		await runner.startTurn(chatId, {
			requestId: allowedReq,
			model: "cyber-v1",
			text: "Check PDF",
			allowSecretsOnce: true,
			documentApproval: {
				reviewId: review.reviewId,
				documents: [
					{
						id: docId,
						pages: [{ page: 1, excerpt: `Token: ${syntheticKey}` }],
					},
				],
			},
		});
		await vi.waitFor(() => {
			expect(chats.get(chatId)?.turn).toBeUndefined();
		});
		expect(generate).toHaveBeenCalledTimes(1);

		// 5. Local model permits secrets without allowSecretsOnce
		await runner.startTurn(chatId, {
			requestId: randomUUID(),
			model: "qwen3-local",
			text: `Local check ${syntheticKey}`,
		});
		await vi.waitFor(() => {
			expect(chats.get(chatId)?.turn).toBeUndefined();
			expect(chats.get(chatId)?.messages).toHaveLength(4);
		});
		runner.close();
	});

	it("closes the M10 streamTurn() microtask race by re-checking activeTurns after await getChat()", async () => {
		let releaseGenerate!: () => void;
		const generateGate = new Promise<void>((resolve) => {
			releaseGenerate = resolve;
		});
		let releaseGetChat!: () => void;
		const getChatGate = new Promise<void>((resolve) => {
			releaseGetChat = resolve;
		});

		const chats = new Map<string, ChatConversation>();
		const turnStreams = new ChatTurnStreamBroker();
		let interceptNextGet = false;
		const chatId = randomUUID();
		chats.set(chatId, {
			id: chatId,
			title: "Race chat",
			updatedAt: 1,
			temporary: false,
			messages: [],
		});

		const runner = new ChatTurnRunner({
			generate: async () => {
				await generateGate;
				return "Finished reply";
			},
			promptBuilder: new TurnPromptBuilder(MODELS),
			files: new ChatFiles(join(dir, "files")),
			documentReviews: new DocumentReviews(),
			searchWorker: undefined,
			turnStreams,
			models: MODELS,
			reasoningEnabled: false,
			fileDeletionBarrier: new ReadWriteLock(),
			chatLocks: new KeyedLock<string>(),
			isSearchActive: () => false,
			getChat: async (id) => {
				const live = runner.getActiveChat(id);
				const snapshot = live ?? chats.get(id);
				if (!snapshot) throw new Error("not found");
				if (interceptNextGet) {
					interceptNextGet = false;
					// Hold streamTurn mid-await while finishTurn completes and deletes activeTurns!
					await getChatGate;
				}
				return snapshot;
			},
			saveChat: async (chat) => {
				chats.set(chat.id, chat);
			},
			expireTemporary: () => undefined,
			notifyTurn: undefined,
			now: () => 2,
		});

		await runner.startTurn(chatId, {
			requestId: randomUUID(),
			model: "qwen3-local",
			text: "Hello",
		});

		interceptNextGet = true;
		const sse = makeFakeSsePair();
		const streamPromise = runner.streamTurn(chatId, sse.req, sse.res);

		// Finish the turn completely BEFORE streamTurn's initial getChat resolves
		releaseGenerate();
		await vi.waitFor(() => {
			expect(runner.isActive(chatId)).toBe(false);
			expect(chats.get(chatId)?.turn).toBeUndefined();
		});

		// Now let streamTurn resume with the stale running snapshot from its first getChat
		releaseGetChat();
		await streamPromise;

		// Must emit terminal done event immediately and NOT hang as a live subscriber
		expect(sse.isEnded()).toBe(true);
		expect(sse.getOutput()).toContain("event: done");
		expect(sse.getOutput()).toContain("Finished reply");
		expect(runner.streamSubscriberCount(chatId)).toBe(0);
		runner.close();
	});

	it("persists truncated: true on assistant messages when finish_reason=length or MAX_REPLY is hit (M12)", async () => {
		const { runner, chats, chatId } = createHarness({
			generate: async () => ({ text: "Cut short", truncated: true }),
		});

		await runner.startTurn(chatId, {
			requestId: randomUUID(),
			model: "qwen3-local",
			text: "Write a novel",
		});
		await vi.waitFor(() => {
			expect(chats.get(chatId)?.turn).toBeUndefined();
		});
		expect(chats.get(chatId)?.messages.at(-1)).toMatchObject({
			role: "assistant",
			text: "Cut short",
			truncated: true,
		});
		runner.close();

		// Also sets truncated: true when raw string reply hits MAX_REPLY (64 KB)
		const h2 = createHarness({
			generate: async () => "x".repeat(MAX_REPLY),
		});
		await h2.runner.startTurn(h2.chatId, {
			requestId: randomUUID(),
			model: "qwen3-local",
			text: "Max reply",
		});
		await vi.waitFor(() => {
			expect(h2.chats.get(h2.chatId)?.turn).toBeUndefined();
		});
		expect(h2.chats.get(h2.chatId)?.messages.at(-1)?.truncated).toBe(true);
		h2.runner.close();
	});

	it("invokes onTurnDocumentsDone with forceDelete=true when deleteFilesOnEnd is requested (H13)", async () => {
		const onTurnDocumentsDone = vi.fn(async () => undefined);
		const { runner, chats, chatId, files, documentReviews } = createHarness({
			onTurnDocumentsDone,
		});
		const docId = randomUUID();
		vi.spyOn(files, "retained").mockImplementation(async (docs) => docs);
		const review = documentReviews.create(chatId, "Summarize", [
			{ id: docId, name: "brief.pdf", pages: [{ page: 1, excerpt: "Hello" }] },
		]);

		await runner.startTurn(chatId, {
			requestId: randomUUID(),
			model: "qwen3-local",
			text: "Summarize",
			deleteFilesOnEnd: true,
			documentApproval: {
				reviewId: review.reviewId,
				documents: [{ id: docId, pages: [{ page: 1, excerpt: "Hello" }] }],
			},
		});
		await vi.waitFor(() => {
			expect(chats.get(chatId)?.turn).toBeUndefined();
		});
		expect(onTurnDocumentsDone).toHaveBeenCalledWith(chatId, [docId], true);
		runner.close();
	});

	it("blocks C4 cross-turn secret leaks from local→hosted and allowSecretsOnce→next hosted turn (P0 Security)", async () => {
		const { runner, chats, chatId, generate } = createHarness();

		// 1. Send secret on local model (allowed locally)
		await runner.startTurn(chatId, {
			requestId: randomUUID(),
			model: "qwen3-local",
			text: `Local secret note: ${syntheticKey}`,
		});
		await vi.waitFor(() => {
			expect(chats.get(chatId)?.turn).toBeUndefined();
		});
		expect(generate).toHaveBeenCalledTimes(1);

		// 2. Follow up with a clean prompt on hosted model -> MUST fail closed with 422 SECRET_DETECTED!
		await expect(
			runner.startTurn(chatId, {
				requestId: randomUUID(),
				model: "cyber-v1",
				text: "Now summarize our earlier note",
			}),
		).rejects.toMatchObject({ status: 422, code: "SECRET_DETECTED" });
		expect(generate).toHaveBeenCalledTimes(1);

		// 3. Even if allowed once on hosted, the NEXT hosted turn without allowSecretsOnce MUST still block!
		await runner.startTurn(chatId, {
			requestId: randomUUID(),
			model: "cyber-v1",
			text: "Summarize anyway once",
			allowSecretsOnce: true,
		});
		await vi.waitFor(() => {
			expect(chats.get(chatId)?.turn).toBeUndefined();
		});
		expect(generate).toHaveBeenCalledTimes(2);

		await expect(
			runner.startTurn(chatId, {
				requestId: randomUUID(),
				model: "cyber-v1",
				text: "Another clean follow-up",
			}),
		).rejects.toMatchObject({ status: 422, code: "SECRET_DETECTED" });
		expect(generate).toHaveBeenCalledTimes(2);

		// 4. Pinned PDF containing a secret is ALSO blocked on hosted turns!
		const h2 = createHarness();
		const chat2 = h2.chats.get(h2.chatId);
		if (!chat2) throw new Error("expected chat2");
		chat2.pinnedDocuments = [
			{
				id: randomUUID(),
				name: "leaked.pdf",
				pages: [{ page: 1, excerpt: `API_KEY=${syntheticKey}` }],
				pinnedAt: 100,
			},
		];
		await expect(
			h2.runner.startTurn(h2.chatId, {
				requestId: randomUUID(),
				model: "cyber-v1",
				text: "Clean question",
			}),
		).rejects.toMatchObject({ status: 422, code: "SECRET_DETECTED" });
		expect(h2.generate).not.toHaveBeenCalled();

		runner.close();
		h2.runner.close();
	});

	it("lifts the 500 KB inline-blob wall for PDF-heavy conversations while persisting usage & pinnedDocuments", async () => {
		const { runner, chats, chatId, files, documentReviews } = createHarness({
			generate: async () => ({
				text: "Cited reply [D1:p1]",
				usage: {
					promptTokens: 1200,
					completionTokens: 80,
					cachedTokens: 960,
				},
			}),
		});
		vi.spyOn(files, "retained").mockImplementation(async (docs) => docs);

		// Seed 10 prior PDF turns whose raw excerpts alone exceed 500 KB
		const bigExcerpt = "Clause text ".repeat(180); // ~2160 bytes
		const chat = chats.get(chatId);
		if (!chat) throw new Error("expected chat");
		for (let i = 0; i < 10; i++) {
			chat.messages.push(
				{
					role: "user",
					text: `Inspect report ${i}`,
					documents: [
						{
							id: randomUUID(),
							name: `report-${i}.pdf`,
							pages: Array.from({ length: 8 }, (_, p) => ({
								page: p + 1,
								excerpt: bigExcerpt,
							})),
						},
					],
				},
				{ role: "assistant", text: `Summary for report ${i}.` },
			);
		}
		expect(JSON.stringify(chat.messages).length).toBeGreaterThan(150_000);
		// Make total raw JSON well over 500 KB
		for (let i = 0; i < 20; i++) {
			chat.messages.push(
				{
					role: "user",
					text: `Extra PDF turn ${i}`,
					documents: [
						{
							id: randomUUID(),
							name: `extra-${i}.pdf`,
							pages: Array.from({ length: 8 }, (_, p) => ({
								page: p + 1,
								excerpt: bigExcerpt,
							})),
						},
					],
				},
				{ role: "assistant", text: `Extra summary ${i}.` },
			);
		}
		expect(JSON.stringify(chat.messages).length).toBeGreaterThan(520_000);

		const newDocId = randomUUID();
		const review = documentReviews.create(chatId, "Analyze final PDF", [
			{
				id: newDocId,
				name: "final.pdf",
				pages: [{ page: 1, excerpt: "Final clause content." }],
			},
		]);

		// Must NOT reject with 409 "conversation is full"!
		await runner.startTurn(chatId, {
			requestId: randomUUID(),
			model: "cyber-v1",
			reasoning: "high",
			text: "Analyze final PDF",
			pinDocuments: true,
			documentApproval: {
				reviewId: review.reviewId,
				documents: [
					{
						id: newDocId,
						pages: [{ page: 1, excerpt: "Final clause content." }],
					},
				],
			},
		});
		await vi.waitFor(() => {
			expect(chats.get(chatId)?.turn).toBeUndefined();
		});

		const saved = chats.get(chatId);
		if (!saved) throw new Error("expected saved chat");
		expect(saved.lastUsage).toEqual({
			promptTokens: 1200,
			completionTokens: 80,
			cachedTokens: 960,
		});
		expect(saved.lastReasoning).toBe("high");
		expect(saved.pinnedDocuments).toHaveLength(1);
		expect(saved.pinnedDocuments?.[0]?.id).toBe(newDocId);
		// Older historical PDF turns had redundant raw excerpts compacted while preserving metadata stubs
		expect(saved.messages[0]?.documents?.[0]?.name).toBe("report-0.pdf");
		expect(saved.messages[0]?.documents?.[0]?.pages[0]?.excerpt).toBe("");
		// Latest PDF turn retains its full reviewed excerpt for regeneration
		expect(saved.messages.at(-2)?.documents?.[0]?.pages[0]?.excerpt).toBe(
			"Final clause content.",
		);
		runner.close();
	});
});
