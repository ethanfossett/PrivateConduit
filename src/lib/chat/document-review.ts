import { createHash, randomUUID } from "node:crypto";
import { ChatError } from "./errors.js";
import type { ChatDocumentApproval, ChatDocumentReview } from "./types.js";

const REVIEW_LIFETIME = 10 * 60_000;
const REVIEW_LIMIT = 32;

function computeExcerptsHash(
	documents: ChatDocumentReview["documents"],
): string {
	const canonical = documents
		.map((doc) => ({
			id: doc.id,
			pages: [...doc.pages]
				.sort((a, b) => a.page - b.page)
				.map(({ page, excerpt }) => ({ page, excerpt })),
		}))
		.sort((a, b) => a.id.localeCompare(b.id));
	return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export class DocumentReviews {
	private readonly entries = new Map<
		string,
		{
			fileIds: Set<string>;
			selectedPages: Map<string, Set<number>>;
			excerptsHash: string;
			review: ChatDocumentReview;
			expiresAt: number;
			timer: NodeJS.Timeout;
		}
	>();

	create(
		chatId: string,
		_prompt: string,
		documents: ChatDocumentReview["documents"],
	): ChatDocumentReview {
		this.clear(chatId);
		const oldest = this.entries.keys().next().value;
		if (oldest && this.entries.size >= REVIEW_LIMIT) this.clear(oldest);
		const review = { reviewId: randomUUID(), documents };
		const fileIds = new Set(documents.map((doc) => doc.id));
		const selectedPages = new Map(
			documents.map((doc) => [doc.id, new Set(doc.pages.map((p) => p.page))]),
		);
		this.entries.set(chatId, {
			fileIds,
			selectedPages,
			excerptsHash: computeExcerptsHash(documents),
			review,
			expiresAt: Date.now() + REVIEW_LIFETIME,
			timer: setTimeout(() => this.clear(chatId), REVIEW_LIFETIME).unref(),
		});
		return review;
	}

	approve(chatId: string, _prompt: string, approval: ChatDocumentApproval) {
		const entry = this.entries.get(chatId);
		if (
			!entry ||
			entry.expiresAt <= Date.now() ||
			entry.review.reviewId !== approval.reviewId ||
			computeExcerptsHash(entry.review.documents) !== entry.excerptsHash
		)
			throw new ChatError(409, "Review the PDF excerpts again before sending.");
		return approval.documents.map(({ id, pages }) => {
			if (!entry.fileIds.has(id))
				throw new ChatError(400, "The PDF was not part of this review.");
			const source = entry.review.documents.find(
				(document) => document.id === id,
			);
			const allowedPages = entry.selectedPages.get(id);
			if (!source || !allowedPages)
				throw new ChatError(400, "The PDF was not part of this review.");
			const failedPages: number[] = [];
			for (const { page, excerpt } of pages) {
				const original = allowedPages.has(page)
					? source.pages.find((item) => item.page === page)
					: undefined;
				if (!original || !isTrimmedOrRedacted(original.excerpt, excerpt)) {
					failedPages.push(page);
				}
			}
			if (failedPages.length > 0) {
				const pageLabel =
					failedPages.length === 1
						? `Page ${failedPages[0]}`
						: `Pages ${failedPages.join(", ")}`;
				throw new ChatError(
					400,
					`${pageLabel} excerpt was modified outside allowed trimming or [redacted] replacement.`,
				);
			}
			return {
				id,
				name: source.name,
				pages: pages.map(({ page, excerpt }) => ({ page, excerpt })),
			};
		});
	}

	clear(chatId: string) {
		const entry = this.entries.get(chatId);
		if (entry) clearTimeout(entry.timer);
		this.entries.delete(chatId);
	}

	forgetFile(id: string) {
		for (const [chatId, entry] of this.entries) {
			if (entry.review.documents.some((document) => document.id === id))
				this.clear(chatId);
		}
	}
}

function normalizeExcerptWhitespace(value: string): string {
	return value
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((line) => line.trimEnd())
		.join("\n")
		.trim();
}

function isTrimmedOrRedacted(original: string, excerpt: string): boolean {
	const normOriginal = normalizeExcerptWhitespace(original);
	const normExcerpt = normalizeExcerptWhitespace(excerpt);
	let cursor = 0;
	for (const part of normExcerpt.split("[redacted]")) {
		const trimmed = part.trim();
		if (!trimmed) continue;
		const found = normOriginal.indexOf(trimmed, cursor);
		if (found < 0) return false;
		cursor = found + trimmed.length;
	}
	return true;
}
