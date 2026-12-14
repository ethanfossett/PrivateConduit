import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatFiles } from "../../../src/lib/chat/files.js";
import { ChatService } from "../../../src/lib/chat/service.js";
import {
	FileChatStore,
	TemporaryChatStore,
} from "../../../src/lib/chat/store.js";
import type { ChatConversation } from "../../../src/lib/chat/types.js";

function makeChat(overrides?: Partial<ChatConversation>): ChatConversation {
	return {
		id: randomUUID(),
		title: "Test Chat",
		updatedAt: Date.now(),
		temporary: false,
		messages: [{ role: "user", text: "Hello searchable world" }],
		...overrides,
	};
}

describe("FileChatStore", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "conduit-chat-store-"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await rm(dir, { recursive: true, force: true });
	});

	it("serves repeated list(), count(), and fileUses() without re-reading unchanged JSON files", async () => {
		const store = new FileChatStore(dir);
		const fileId = randomUUID();
		const c1 = makeChat({
			title: "Alpha",
			messages: [
				{
					role: "user",
					text: "Inspect quarterly report",
					documents: [
						{
							id: fileId,
							name: "report.pdf",
							pages: [{ page: 1, excerpt: "Q1" }],
						},
					],
				},
			],
		});
		const c2 = makeChat({ title: "Beta", pinned: true });
		await store.save(c1);
		await store.save(c2);

		// First cold store instance reads from disk once to warm the index
		const reader = new FileChatStore(dir);
		expect(await reader.count()).toBe(2);
		expect((await reader.list()).map((c) => c.title)).toEqual([
			"Beta",
			"Alpha",
		]);
		expect(await reader.fileUses(fileId)).toEqual([
			{ id: c1.id, title: "Alpha" },
		]);

		// Subsequent queries must hit the stat-validated index without re-parsing JSON
		const parseSpy = vi.spyOn(JSON, "parse");
		expect((await reader.list("quarterly")).map((c) => c.id)).toEqual([c1.id]);
		expect(await reader.count()).toBe(2);
		expect(await reader.fileUses(fileId)).toEqual([
			{ id: c1.id, title: "Alpha" },
		]);
		expect(await reader.get(c1.id)).toMatchObject({ id: c1.id });
		expect(parseSpy).not.toHaveBeenCalled();
	});

	it("serves repeated ChatFiles.list() and details() without re-parsing unchanged metadata JSON", async () => {
		const filesDir = join(dir, "files");
		const fileId = randomUUID();
		const folder = join(filesDir, fileId);
		await import("node:fs/promises").then(({ mkdir }) =>
			mkdir(folder, { recursive: true, mode: 0o700 }),
		);
		await writeFile(
			join(folder, "metadata.json"),
			JSON.stringify({
				id: fileId,
				owner: "owner-1",
				name: "quarterly.pdf",
				size: 128,
				createdAt: Date.now(),
				pages: 1,
				textPages: 1,
				saved: true,
				temporary: false,
				text: ["Quarterly financial review"],
			}),
			{ mode: 0o600 },
		);

		const files = new ChatFiles(filesDir);
		expect(await files.list("financial")).toHaveLength(1);

		const parseSpy = vi.spyOn(JSON, "parse");
		expect(await files.list("quarterly")).toHaveLength(1);
		expect((await files.details(fileId)).name).toBe("quarterly.pdf");
		expect(parseSpy).not.toHaveBeenCalled();
	});

	it("detects concurrent writes from a second store instance on the same directory immediately", async () => {
		const storeA = new FileChatStore(dir);
		const storeB = new FileChatStore(dir);
		const chat = makeChat({
			title: "Original",
			turn: {
				id: randomUUID(),
				status: "running",
				prompt: { role: "user", text: "hi" },
			},
		});
		await storeA.save(chat);
		expect((await storeB.list())[0]?.title).toBe("Original");

		// Instance A replaces status "running" (7 bytes) with "stopped" (7 bytes) via atomic rename
		await storeA.save({
			...chat,
			title: "Updated!",
			turn: {
				id: chat.turn?.id ?? randomUUID(),
				status: "stopped",
				prompt: { role: "user", text: "hi" },
			},
		});

		// Instance B sees new inode immediately even within the same millisecond tick
		expect((await storeB.get(chat.id)).turn?.status).toBe("stopped");
		expect((await storeB.list())[0]?.title).toBe("Updated!");
	});

	it("skips corrupt JSON files on list/count (logging once) and throws 500 on direct get()", async () => {
		const warn = vi.fn();
		const store = new FileChatStore(dir, { warn });
		const healthy = makeChat({ title: "Healthy" });
		await store.save(healthy);

		const badId = randomUUID();
		await writeFile(join(dir, `${badId}.json`), "{not-valid-json", {
			mode: 0o600,
		});

		expect((await store.list()).map((c) => c.id)).toEqual([healthy.id]);
		expect(await store.count()).toBe(1);
		expect(warn).toHaveBeenCalledTimes(1);

		// Calling list() again does not spam logs for the same corrupt fingerprint
		expect(await store.list()).toHaveLength(1);
		expect(warn).toHaveBeenCalledTimes(1);

		await expect(store.get(badId)).rejects.toMatchObject({ status: 500 });
	});

	it("normalizes persisted running turns to failed on read without mutating cached entries", async () => {
		const store = new FileChatStore(dir);
		const chat = makeChat({
			turn: {
				id: randomUUID(),
				status: "running",
				prompt: { role: "user", text: "hello" },
			},
		});
		await store.save(chat);
		const read1 = await store.get(chat.id);
		expect(read1.turn?.status).toBe("failed");
		read1.title = "Mutated by caller";
		const read2 = await store.get(chat.id);
		expect(read2.title).toBe("Test Chat");
	});

	it("prevents stale get() reads from resurrecting deleted/updated chats via mutationEpoch and bounds epoch map (H12)", async () => {
		const store = new FileChatStore(dir, { maxMutationEpochs: 3 });
		const chat = makeChat({ title: "Original" });
		await store.save(chat);

		// Evict in-memory caches by constructing a fresh store that has not cached `chat.id`
		const fresh = new FileChatStore(dir, { maxMutationEpochs: 3 });
		// Start an unlocked get() and interleave remove() concurrently so mutationEpoch advances
		const getPromise = fresh.get(chat.id);
		await fresh.remove(chat.id);
		await getPromise.catch(() => undefined);

		// Deleted chat must NOT be resurrected in list()
		expect(await fresh.list()).toEqual([]);

		// Verify mutationEpoch map stays strictly bounded under maxMutationEpochs
		const ids = [
			randomUUID(),
			randomUUID(),
			randomUUID(),
			randomUUID(),
			randomUUID(),
		];
		for (const id of ids) {
			await fresh.save(makeChat({ id, title: `Chat ${id.slice(0, 6)}` }));
			await fresh.remove(id);
		}
		const epochMap = (
			fresh as unknown as { mutationEpoch: Map<string, number> }
		).mutationEpoch;
		expect(epochMap.size).toBeLessThanOrEqual(3);
	});
});

describe("TemporaryChatStore", () => {
	it("expires idle temporary chats using injected clock while sparing busy chats", () => {
		let now = 1_000_000;
		const evicted: string[] = [];
		const temp = new TemporaryChatStore({
			lifetimeMs: 1000,
			now: () => now,
			onEvict: (id) => evicted.push(id),
		});
		const idle = makeChat({ temporary: true, updatedAt: now });
		const busy = makeChat({ temporary: true, updatedAt: now });
		temp.set(idle, () => undefined);
		temp.set(busy, () => undefined);

		now += 1500;
		temp.expire((id) => id === busy.id);
		expect(temp.has(idle.id)).toBe(false);
		expect(temp.has(busy.id)).toBe(true);
		expect(evicted).toEqual([idle.id]);
		temp.clearTimers();
	});
});

describe("ChatService concurrency locks", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "conduit-chat-svc-"));
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("serializes concurrent create() calls cleanly without spurious 409 conflicts", async () => {
		const service = new ChatService(dir, async () => "ok");
		const created = await Promise.all([
			service.create(false),
			service.create(false),
			service.create(false),
		]);
		expect(new Set(created.map((c) => c.id)).size).toBe(3);
		expect(await service.list()).toHaveLength(3);
		service.close();
	});

	it("allows parallel turns across separate chats while rejecting same-chat concurrent turns and deleteFile", async () => {
		let releaseTurn!: () => void;
		const turnGate = new Promise<void>((resolve) => {
			releaseTurn = resolve;
		});
		const service = new ChatService(dir, async () => {
			await turnGate;
			return "done";
		});
		const c1 = await service.create(false);
		const c2 = await service.create(false);

		const req1 = randomUUID();
		await service.startTurn(c1.id, { requestId: req1, text: "hello" });
		await service.startTurn(c2.id, { requestId: randomUUID(), text: "world" });

		// Same-chat duplicate requestId is idempotent; different requestId returns 409
		expect(
			(await service.startTurn(c1.id, { requestId: req1, text: "hello" })).id,
		).toBe(c1.id);
		await expect(
			service.startTurn(c1.id, { requestId: randomUUID(), text: "again" }),
		).rejects.toMatchObject({ status: 409 });

		// deleteFile fails fast with 409 while turns are active
		await expect(service.deleteFile(randomUUID(), false)).rejects.toMatchObject(
			{ status: 409 },
		);

		releaseTurn();
		await vi.waitFor(async () => {
			expect((await service.get(c1.id)).turn).toBeUndefined();
			expect((await service.get(c2.id)).turn).toBeUndefined();
		});
		service.close();
	});
});
