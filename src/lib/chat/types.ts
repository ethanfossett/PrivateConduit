export interface ChatAttachment {
	name: string;
	text: string;
}

export type ChatReasoning = "low" | "high";

export interface ChatModel {
	id: string;
	label: string;
	reasoning: boolean;
	local?: true;
}

export interface ChatMessage {
	role: "user" | "assistant";
	text: string;
	reasoning?: ChatReasoning;
	model?: string;
	voice?: true;
	voiceTurnId?: string;
	interrupted?: true;
	truncated?: boolean;
	attachments?: ChatAttachment[];
	documents?: ChatDocumentContext[];
	documentsReviewed?: boolean;
	fileCitations?: ChatDocumentCitation[];
	sourceContext?: Pick<ChatSearchResult, "query" | "sources">;
}

export interface ChatUsage {
	promptTokens?: number;
	completionTokens?: number;
	cachedTokens?: number;
	totalTokens?: number;
}

export interface ChatPinnedDocument {
	id: string;
	name: string;
	pages: { page: number; excerpt: string }[];
	pinnedAt: number;
}

export interface ChatContextStats {
	usedBytes: number;
	budgetBytes: number;
	draftBytes: number;
	pinnedCount: number;
	recalledCount: number;
	omittedCount: number;
	truncatedIndices: number[];
	totalEligible: number;
	pinnedDocsBytes?: number;
}

export interface ChatContextPreview {
	entries: ChatContextEntry[];
	stats: ChatContextStats;
}

export interface ChatConversation {
	id: string;
	title: string;
	updatedAt: number;
	temporary: boolean;
	messages: ChatMessage[];
	pinned?: boolean;
	archived?: boolean;
	renamed?: boolean;
	turn?: ChatTurn;
	receipts?: string[];
	contextStart?: number;
	/** Floor enforced by deleteFile(..., scrub=true); restore_reset never crosses below this. */
	scrubFloor?: number;
	/** Saved contextStart before a manual "Reset context from here" so the user can undo. */
	previousContextStart?: number;
	/** Persisted chunk-eviction anchor for prefix-stable prompt caching. */
	windowAnchor?: number;
	pinnedContext?: number[];
	excludedContext?: number[];
	/** Explicitly opt-in session-pinned PDF excerpts (max 2 PDFs / 8 KB total). */
	pinnedDocuments?: ChatPinnedDocument[];
	lastReasoning?: ChatReasoning;
	lastUsage?: ChatUsage;
	lastContext?: {
		index: number;
		entries: Pick<ChatContextEntry, "index" | "kind">[];
	};
}

export interface ChatContextEntry {
	index: number;
	kind:
		| "Recent"
		| "Pinned"
		| "Goal"
		| "Decision"
		| "Constraint"
		| "Open question"
		| "Recalled";
	role: ChatMessage["role"];
	text: string;
}

export type ChatContextChange =
	| "pin"
	| "unpin"
	| "exclude"
	| "restore"
	| "reset"
	| "restore_reset"
	| "pin_document"
	| "unpin_document";

export interface ChatSource {
	url: string;
	title: string;
	snippet: string;
	excerpt?: string;
}

export interface ChatSearchResult {
	id: string;
	query: string;
	sources: ChatSource[];
}

export interface ChatTurn {
	id: string;
	prompt: ChatMessage;
	status: "running" | "stopped" | "failed";
	replaceFrom?: number;
	reply?: string;
	played?: number;
	truncated?: boolean;
	error?: string;
	pinDocuments?: boolean;
}

export interface ChatTurnRequest {
	requestId: string;
	model?: string;
	voice?: true;
	reasoning?: ChatReasoning;
	text?: string;
	attachments?: ChatAttachment[];
	files?: ChatFileSelection[];
	documentApproval?: ChatDocumentApproval;
	searchId?: string;
	editFrom?: number;
	regenerate?: boolean;
	retry?: boolean;
	allowSecretsOnce?: boolean;
	deleteFilesOnEnd?: boolean;
	pinDocuments?: boolean;
}

export type ChatSummary = Pick<
	ChatConversation,
	"id" | "title" | "updatedAt" | "archived" | "pinned"
>;

export interface ChatFile {
	id: string;
	name: string;
	size: number;
	createdAt?: number;
	pages: number;
	textPages: number;
	saved: boolean;
	temporary: boolean;
	autoDelete?: boolean;
}

export interface ChatPageText {
	file: ChatFile;
	page: number;
	text: string;
	source: "native" | "ocr";
}

export interface ChatFileSelection {
	id: string;
	pages?: number[];
}

export interface ChatDocumentContext {
	id: string;
	name: string;
	pages: { page: number; excerpt: string }[];
}

export interface ChatDocumentCitation {
	id: string;
	name: string;
	page: number;
	excerpt: string;
}

export interface ChatDocumentApproval {
	reviewId: string;
	documents: {
		id: string;
		pages: { page: number; excerpt: string }[];
	}[];
}

export interface ChatDocumentReview {
	reviewId: string;
	documents: ChatDocumentContext[];
}
