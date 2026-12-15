import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
	assembleHistory,
	assembleHistoryDetailed,
} from "../../../src/lib/chat/context.js";
import { ChatService } from "../../../src/lib/chat/service.js";
import type {
	ChatConversation,
	ChatMessage,
} from "../../../src/lib/chat/types.js";

const user = (text: string): ChatMessage => ({ role: "user", text });
const assistant = (text: string): ChatMessage => ({ role: "assistant", text });

it("recalls original options across topic changes while keeping up to 3 active decisions/constraints", () => {
	const messages = [
		user("I want to ship a private assistant."),
		assistant("Option one is SQLite. Option two is PostgreSQL."),
		user("Decision: Oldest dropped decision"),
		assistant("Recorded."),
		user("Decision: PostgreSQL"),
		assistant("Recorded."),
		user("Decision: SQLite"),
		assistant("Recorded."),
		user("Decision: Use Svelte 5"),
		assistant("Recorded."),
		user(
			"Constraint: Tailnet only\n  - No public ingress\nConstraint: Strict CSP",
		),
		assistant("Recorded."),
		...Array.from({ length: 18 }, (_, index) => [
			user(`Gardening discussion ${index} ${"filler ".repeat(150)}`),
			assistant(`Let's discuss that ${index}. ${"notes ".repeat(150)}`),
		]).flat(),
	];
	const chat: ChatConversation = {
		id: "test",
		title: "Test",
		updatedAt: 0,
		temporary: false,
		messages,
	};
	const entries = assembleHistory(
		chat,
		messages.length,
		"Return to the first option",
		50,
		false,
		{ isLocal: true, localContextBytes: 12_000 },
	);
	expect(entries).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ index: 1, kind: "Recalled" }),
			expect.objectContaining({
				index: 8,
				kind: "Decision",
				text: "Use Svelte 5",
			}),
			expect.objectContaining({ index: 6, kind: "Decision", text: "SQLite" }),
			expect.objectContaining({
				index: 4,
				kind: "Decision",
				text: "PostgreSQL",
			}),
			expect.objectContaining({
				index: 10,
				kind: "Constraint",
				text: expect.stringContaining("No public ingress"),
			}),
		]),
	);
	// 4th oldest decision (index 2) exceeds the 3-decision cap and is omitted
	expect(entries).not.toContainEqual(expect.objectContaining({ index: 2 }));
	// Multi-line brief extractor captured BOTH constraints from message #10 (no early break)
	const constraintEntry = entries.find((e) => e.index === 10);
	expect(constraintEntry?.text).toContain("Strict CSP");
	expect(entries.at(-1)?.index).toBe(messages.length - 1);
	expect(
		assembleHistory(
			chat,
			messages.length,
			"Return to the first option",
			96_000,
		),
	).toEqual([]);
});

it("recalls 2–3 char tech tokens with in-chat IDF over 24K chars and verifies opposite partner roles", () => {
	const padding = "unrelated boilerplate ".repeat(700); // > 14K chars before the token
	const messages: ChatMessage[] = [
		user(`${padding} Configure JWT and TLS with MCP on C4.`),
		user("Consecutive user message (not an assistant partner)"),
		assistant("Use Ed25519 keys for SSH and DNS."),
		...Array.from({ length: 14 }, (_, i) => [
			user(`Chatter ${i} ${"ordinary words ".repeat(60)}`),
			assistant(`Reply ${i} ${"ordinary reply ".repeat(60)}`),
		]).flat(),
	];
	const chat: ChatConversation = {
		id: "idf-test",
		title: "IDF Test",
		updatedAt: 0,
		temporary: false,
		messages,
	};

	const detailed = assembleHistoryDetailed(
		chat,
		messages.length,
		"How do we handle JWT and C4?",
		100,
		false,
		{ isLocal: true, localContextBytes: 12_000 },
	);
	// Found JWT/C4 past 12K chars (up to 24K char scan)
	expect(detailed.recalledEntries).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ index: 0, kind: "Recalled" }),
		]),
	);
	// Index 1 is another user message (NOT assistant), so opposite-role check must NOT pull it as a partner!
	expect(detailed.recalledEntries).not.toContainEqual(
		expect.objectContaining({ index: 1 }),
	);
	// Long recalled message is truncated at boundary with "… [truncated]"
	const recalled0 = detailed.recalledEntries.find((e) => e.index === 0);
	expect(recalled0?.text).toContain("… [truncated]");
	expect(detailed.stats.truncatedIndices).toContain(0);
});

it("applies model-aware byte budgets (24K local vs 96K hosted vs 18K voice) and partial-fits when budget >= 600", () => {
	const messages = Array.from({ length: 24 }, (_, idx) =>
		idx % 2 === 0
			? user(`Question ${idx}: ${"detail ".repeat(500)}`)
			: assistant(`Answer ${idx}: ${"analysis ".repeat(500)}`),
	);
	const chat: ChatConversation = {
		id: "model-budget",
		title: "Budget",
		updatedAt: 0,
		temporary: false,
		messages,
	};

	const local = assembleHistoryDetailed(
		chat,
		messages.length,
		"Summary",
		500,
		false,
		{ isLocal: true, localContextBytes: 24_000 },
	);
	const hosted = assembleHistoryDetailed(
		chat,
		messages.length,
		"Summary",
		500,
		false,
		{ isLocal: false },
	);
	expect(local.stats.budgetBytes).toBe(24_000);
	expect(hosted.stats.budgetBytes).toBe(96_000);
	expect(local.stats.usedBytes).toBeLessThanOrEqual(24_000);
	expect(hosted.stats.usedBytes).toBeGreaterThan(local.stats.usedBytes);

	// Partial-fit when remaining budget >= 600
	const tight = assembleHistoryDetailed(
		chat,
		messages.length,
		"Summary",
		22_800, // leaves 1,200 bytes for local 24K budget
		false,
		{ isLocal: true, localContextBytes: 24_000 },
	);
	expect(tight.entries.length).toBeGreaterThan(0);
	expect(tight.entries.at(-1)?.text).toContain("… [truncated]");
	expect(tight.stats.truncatedIndices).toContain(messages.length - 1);
});

it("persists context choices, retains sourced-turn plain text stubs without raw payloads, and remembers reasoning on regeneration", async () => {
	const directory = await mkdtemp(join(tmpdir(), "conduit-context-"));
	const generate = vi.fn(
		async (
			_input: string,
			_signal: AbortSignal,
			_onText: (text: string) => void,
			_reasoning?: string,
		) => "A test reply",
	);
	const service = new ChatService(directory, generate, undefined, true);
	try {
		const { id } = await service.create(false);
		const sendTurn = async (
			text: string,
			attachments?: { name: string; text: string }[],
		) => {
			await service.startTurn(id, {
				requestId: randomUUID(),
				text,
				...(attachments && { attachments }),
			});
			await vi.waitFor(async () =>
				expect((await service.get(id)).turn).toBeUndefined(),
			);
		};
		await sendTurn("Goal: preserve the original deployment decision");
		await sendTurn("Private example to exclude");
		await sendTurn("Use attached source", [
			{ name: "notes.txt", text: "Raw attachment body must not replay" },
		]);
		const current = await service.get(id);
		const pinned = await service.updateContext(id, 0, "pin", current.updatedAt);
		await expect(
			service.updateContext(id, 2, "exclude", current.updatedAt),
		).rejects.toMatchObject({ status: 409 });
		const excluded = await service.updateContext(
			id,
			2,
			"exclude",
			pinned.updatedAt,
		);
		// Out-of-bounds message index still rejected with 400
		await expect(
			service.updateContext(id, 99, "pin", excluded.updatedAt),
		).rejects.toMatchObject({ status: 400 });

		// Tier 2.2: preview includes pinned [0, 1] AND sourced turn plain text [4, 5], excluding [2, 3]
		const preview = await service.previewContext(id, "How do we deploy?");
		expect(preview.entries.map(({ index }) => index)).toEqual([0, 1, 4, 5]);
		expect(preview.stats.pinnedCount).toBe(1);
		expect(preview.stats.budgetBytes).toBe(96_000);

		await service.startTurn(id, {
			requestId: randomUUID(),
			text: "How do we deploy?",
			reasoning: "high",
		});
		await vi.waitFor(async () =>
			expect((await service.get(id)).turn).toBeUndefined(),
		);
		expect(generate.mock.lastCall).toEqual([
			expect.stringContaining("original deployment decision"),
			expect.any(AbortSignal),
			expect.any(Function),
			"high",
			undefined,
			expect.any(Array),
		]);
		// Excluded turn is omitted; sourced turn's plain text + metadata stub is kept, raw body NEVER re-sent!
		expect(generate.mock.lastCall?.[0]).not.toContain("Private example");
		expect(generate.mock.lastCall?.[0]).not.toContain(
			"Raw attachment body must not replay",
		);
		expect(generate.mock.lastCall?.[0]).toContain("Use attached source");
		expect(generate.mock.lastCall?.[0]).toContain(
			'[Earlier turn attached "notes.txt" — contents not re-sent]',
		);

		const restarted = new ChatService(directory, generate, undefined, true);
		const saved = await restarted.get(id);
		expect(saved.lastReasoning).toBe("high");
		expect(saved.lastContext?.entries).toContainEqual({
			index: 0,
			kind: "Pinned",
		});
		await restarted.startTurn(id, {
			requestId: randomUUID(),
			regenerate: true,
		});
		await vi.waitFor(async () =>
			expect((await restarted.get(id)).turn).toBeUndefined(),
		);
		expect(generate.mock.lastCall?.[3]).toBe("high");
		expect(
			(await restarted.create(false, { id, through: 2 })).excludedContext,
		).toEqual([]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

it("bounds voice history on a long chat while retaining recent text and pins", () => {
	const messages = [
		user("Project title is Northstar."),
		...Array.from({ length: 30 }, (_, index) =>
			index % 2 === 0
				? assistant(
						`Inventory detail ${index}. ${"Archive record. ".repeat(340)}`,
					)
				: user(`Inventory follow-up ${index}. ${"Audit trail. ".repeat(390)}`),
		),
	];
	const chat: ChatConversation = {
		id: "voice-budget",
		title: "Voice budget test",
		updatedAt: 0,
		temporary: true,
		pinnedContext: [0],
		messages,
	};
	const spoken = assembleHistory(chat, messages.length, "Inventory", 800, true);
	const typed = assembleHistory(chat, messages.length, "Inventory", 800);
	expect(spoken).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				kind: "Pinned",
				text: "Project title is Northstar.",
			}),
			expect.objectContaining({ index: messages.length - 1, kind: "Recent" }),
		]),
	);
	expect(Buffer.byteLength(JSON.stringify(spoken))).toBeLessThan(17_210);
	expect(Buffer.byteLength(JSON.stringify(typed))).toBeGreaterThan(18_000);
});

it("recovers a saved partial reply after an interrupted relay", async () => {
	const directory = await mkdtemp(join(tmpdir(), "conduit-checkpoint-"));
	let finish = () => {};
	const service = new ChatService(
		directory,
		async (_input, _signal, onText) => {
			onText("Saved partial reply");
			await new Promise<void>((resolve) => {
				finish = resolve;
			});
			return "Complete reply";
		},
	);
	try {
		const { id } = await service.create(false);
		await service.startTurn(id, {
			requestId: randomUUID(),
			text: "Write a reply",
		});
		const restarted = new ChatService(directory, async () => "Retried");
		await vi.waitFor(async () => {
			expect((await restarted.get(id)).turn).toMatchObject({
				status: "failed",
				reply: "Saved partial reply",
			});
		});
		finish();
		await vi.waitFor(async () =>
			expect((await service.get(id)).turn).toBeUndefined(),
		);
	} finally {
		finish();
		await rm(directory, { recursive: true, force: true });
	}
});
