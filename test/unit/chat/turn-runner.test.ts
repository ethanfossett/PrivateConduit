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
});
