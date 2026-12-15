import { tick } from "svelte";
import type {
	ChatAttachment,
	ChatContextChange,
	ChatContextEntry,
	ChatContextStats,
	ChatConversation,
	ChatDocumentCitation,
	ChatDocumentReview,
	ChatModel,
	ChatReasoning,
	ChatSearchResult,
	ChatSummary,
	ChatTurnRequest,
} from "../../chat/types.js";
import {
	type ChatApiClient,
	ChatApiError,
	type ChatTurnStreamHandle,
	createChatApi,
} from "../utils/chat-api.js";
import { type DraftPdf, pdfSelections } from "../utils/chat-file-drafts.js";
import { createChatSpeech } from "../utils/chat-speech.svelte.js";
import {
	clearAcceptedDraft,
	deleteSessionDrafts,
	draftKey,
	loadDraft,
	saveDraft,
} from "../utils/drafts.js";
import {
	redactSecretsInText,
	type SecretCategory,
	type SecretMatch,
	scanOutboundPayload,
	scanTextForSecrets,
} from "../utils/secret-scanner.js";
import {
	CODE_TO_CHAT_MAX_CHARS,
	clearCodeToChatHandoff,
	peekCodeToChatHandoff,
	stageChatHandoff,
} from "./chat-handoff.svelte.js";
import { navigate } from "./router.svelte.js";

export type ChatSecretDecision = "redact" | "send_anyway" | "cancel";

export interface ChatSecretReviewPrompt {
	matches: SecretMatch[];
	providerLabel: string;
	localityLabel: string;
	localModelHint?: string | undefined;
	resolve: (decision: ChatSecretDecision) => void;
}

type ExtendedChatTurnRequest = Omit<ChatTurnRequest, "requestId"> & {
	allowSecretsOnce?: boolean;
	deleteFilesOnEnd?: boolean;
};

export interface LiveVoiceHandle {
	interrupt: () => Promise<void>;
	start: () => Promise<void>;
}

export interface ConversationControllerDeps {
	api?: ChatApiClient | undefined;
	navigateFn?: ((path: string) => void) | undefined;
}

export interface ConversationState {
	enabled: boolean;
	loading: boolean;
	busy: boolean;
	chatSwitching: boolean;
	searching: boolean;
	reviewing: boolean;
	mutating: boolean;
	error: string;
	refreshError: string;
	offline: boolean;
	feedback: string;
	contextEnabled: boolean;
	showContext: boolean;
	contextPreview: {
		draft: string;
		entries: ChatContextEntry[];
		stats?: ChatContextStats;
	} | null;
	liveEnabled: boolean;
	liveActive: boolean;
	liveRequest: string | null;
	models: ChatModel[];
	selectedModel: string;
	reasoningEnabled: boolean;
	reasoning: ChatReasoning | "";
	drawerOpen: boolean;
	inboxQuery: string;
	appliedInboxQuery: string;
	showArchived: boolean;
	editFrom: number | null;
	dictationActive: boolean;
	conversations: ChatSummary[];
	chat: ChatConversation | null;
	text: string;
	attachments: ChatAttachment[];
	filesEnabled: boolean;
	ocrEnabled: boolean;
	pdfDraft: DraftPdf[];
	filesOpen: boolean;
	filesBusy: boolean;
	pdfPreview: ChatDocumentCitation | undefined;
	pdfReview: ChatDocumentReview | null;
	deleteFilesOnEnd: boolean;
	secretReview: ChatSecretReviewPrompt | null;
	handoffText: string;
	handoffProject: string;
	handoffProjects: { slug: string; title: string }[];
	showHandoff: boolean;
	searchEnabled: boolean;
	showSearch: boolean;
	researchExit: "checking" | "verified" | "unavailable";
	searchQuery: string;
	searchResult: ChatSearchResult | null;
	searchError: string;
	readingSourceIndex: number | null;
	includeSources: boolean;
	documentHidden: boolean;
	sseFallback: boolean;
	sseReconnectTick: number;
}

interface PreviousDraftSnapshot {
	text: string;
	attachments: ChatAttachment[];
	pdfs: DraftPdf[];
	showSearch: boolean;
	searchQuery: string;
	searchResult: ChatSearchResult | null;
	includeSources: boolean;
}

export function createConversationController(
	deps: ConversationControllerDeps = {},
) {
	const doNavigate = deps.navigateFn ?? navigate;
	const api =
		deps.api ??
		createChatApi({
			onUnauthorized: () => {
				if (typeof window !== "undefined") {
					doNavigate(
						`/auth?${new URLSearchParams({
							next: window.location.pathname + window.location.search,
						})}`,
					);
				}
			},
		});

	const speech = createChatSpeech();

	const state = $state<ConversationState>({
		enabled: false,
		loading: true,
		busy: false,
		chatSwitching: false,
		searching: false,
		reviewing: false,
		mutating: false,
		error: "",
		refreshError: "",
		offline: false,
		feedback: "",
		contextEnabled: false,
		showContext: false,
		contextPreview: null,
		liveEnabled: false,
		liveActive: false,
		liveRequest: null,
		models: [],
		selectedModel: "",
		reasoningEnabled: false,
		reasoning: "",
		drawerOpen: false,
		inboxQuery: "",
		appliedInboxQuery: "",
		showArchived: false,
		editFrom: null,
		dictationActive: false,
		conversations: [],
		chat: null,
		text: "",
		attachments: [],
		filesEnabled: false,
		ocrEnabled: false,
		pdfDraft: [],
		filesOpen: false,
		filesBusy: false,
		pdfPreview: undefined,
		pdfReview: null,
		deleteFilesOnEnd: false,
		secretReview: null,
		handoffText: "",
		handoffProject: "",
		handoffProjects: [],
		showHandoff: false,
		searchEnabled: false,
		showSearch: false,
		researchExit: "checking",
		searchQuery: "",
		searchResult: null,
		searchError: "",
		readingSourceIndex: null,
		includeSources: false,
		documentHidden: typeof document !== "undefined" ? document.hidden : false,
		sseFallback: false,
		sseReconnectTick: 0,
	});

	let _liveVoice = $state.raw<LiveVoiceHandle | undefined>(undefined);
	let _scrollEl = $state.raw<HTMLElement | undefined>(undefined);

	// Non-reactive transport & coordination handles
	let activeStream: ChatTurnStreamHandle | null = null;
	let refreshingId: string | null = null;
	let sseFailures = 0;
	let sseMismatchCount = 0;
	let previousDraft: PreviousDraftSnapshot | null = null;
	let researchCheckSeq = 0;

	// Derived reactive state
	const _sending = $derived(state.chat?.turn?.status === "running");
	const _activeStreamKey = $derived(
		state.chat?.turn?.status === "running"
			? `${state.chat.id}:${state.chat.turn.id}`
			: null,
	);
	const _lastPrompt = $derived(
		state.chat?.messages.map(({ role }) => role).lastIndexOf("user") ?? -1,
	);
	const _visibleMessages = $derived(
		_sending && state.chat?.turn?.replaceFrom !== undefined
			? state.chat.messages.slice(0, state.chat.turn.replaceFrom)
			: (state.chat?.messages ?? []),
	);
	const _visibleInbox = $derived(
		state.conversations.filter(
			(item) =>
				state.appliedInboxQuery || !!item.archived === state.showArchived,
		),
	);
	const _storageKey = $derived(
		state.chat && !state.chat.temporary
			? draftKey("conversation", state.chat.id)
			: null,
	);
	const _modelChoice = $derived(
		state.selectedModel
			? state.models.find(({ id }) => id === state.selectedModel)
			: state.models[0],
	);
	const _supportsReasoning = $derived(
		_modelChoice?.reasoning ?? state.reasoningEnabled,
	);

	function closeActiveStream(): void {
		activeStream?.close();
		activeStream = null;
	}

	function isFollowingTranscript(): boolean {
		return (
			!_scrollEl ||
			_scrollEl.scrollHeight - _scrollEl.scrollTop - _scrollEl.clientHeight <
				120
		);
	}

	async function scrollToLatest(): Promise<void> {
		await tick();
		_scrollEl?.scrollTo({ top: _scrollEl.scrollHeight });
	}

	type BusyScope = "chatSwitching" | "searching" | "reviewing" | "mutating";

	function syncBusy(): void {
		state.busy = state.chatSwitching || state.mutating;
	}

	async function runScoped(
		scope: BusyScope,
		action: () => Promise<void>,
	): Promise<void> {
		if (state[scope]) return;
		state[scope] = true;
		syncBusy();
		state.error = "";
		try {
			await action();
		} catch (err) {
			state.error = err instanceof Error ? err.message : "Chat is unavailable.";
		} finally {
			state[scope] = false;
			syncBusy();
		}
	}

	async function run(action: () => Promise<void>): Promise<void> {
		return runScoped("mutating", action);
	}

	function requestSecretReview(
		matches: SecretMatch[],
		providerLabel: string,
		localityLabel: string,
		options?: { hideLocalHint?: boolean },
	): Promise<ChatSecretDecision> {
		if (state.secretReview) {
			state.secretReview.resolve("cancel");
			state.secretReview = null;
		}
		const localModel = options?.hideLocalHint
			? undefined
			: state.models.find((m) => m.local === true);
		return new Promise((resolve) => {
			state.secretReview = {
				matches,
				providerLabel,
				localityLabel,
				...(localModel && { localModelHint: localModel.label }),
				resolve,
			};
		});
	}

	function parseServerSecretMatches(
		details: Record<string, unknown> | undefined,
		fallbackQuery: string,
	): SecretMatch[] {
		const rawMatches = details?.["matches"];
		if (Array.isArray(rawMatches) && rawMatches.length > 0) {
			const parsed: SecretMatch[] = [];
			rawMatches.forEach((item, idx) => {
				if (!item || typeof item !== "object") return;
				const rec = item as Record<string, unknown>;
				const label =
					typeof rec["label"] === "string" ? rec["label"] : "Potential Secret";
				const source =
					typeof rec["source"] === "string" ? rec["source"] : "Research Query";
				const maskedPreview =
					typeof rec["maskedPreview"] === "string"
						? rec["maskedPreview"]
						: "***";
				const category = (
					typeof rec["category"] === "string"
						? rec["category"]
						: "provider_api_key"
				) as SecretCategory;
				parsed.push({
					id: `server-secret-${idx}`,
					source,
					category,
					label,
					maskedPreview,
					start: 0,
					end: 0,
					valueStart: 0,
					valueEnd: 0,
				});
			});
			if (parsed.length > 0) return parsed;
		}
		return scanTextForSecrets(fallbackQuery, "Research Query");
	}

	function resolveSecretReview(decision: ChatSecretDecision): void {
		const current = state.secretReview;
		if (!current) return;
		state.secretReview = null;
		current.resolve(decision);
	}

	function switchToLocalModel(): void {
		const localModel = state.models.find((m) => m.local === true);
		if (localModel) {
			state.selectedModel = localModel.id;
			state.reasoning = "";
			state.feedback = `Switched to ${localModel.label} (On-Device Only).`;
		}
		resolveSecretReview("cancel");
	}

	function isActiveModelHosted(): boolean {
		return _modelChoice?.local !== true;
	}

	function pdfKey(id: string): string {
		return `${draftKey("conversation", id)}:pdfs`;
	}

	function pendingKey(id: string): string {
		return `${draftKey("conversation", id)}:submitted`;
	}

	function readPdfDraft(conversation: ChatConversation | null): DraftPdf[] {
		if (!conversation || conversation.temporary) return [];
		try {
			const value = JSON.parse(loadDraft(pdfKey(conversation.id)) || "[]");
			return Array.isArray(value) ? value : [];
		} catch {
			return [];
		}
	}

	function setPdfDraft(value: DraftPdf[]): void {
		state.pdfDraft = value;
		state.pdfReview = null;
		if (state.chat && !state.chat.temporary && state.editFrom === null) {
			saveDraft(
				pdfKey(state.chat.id),
				value.length ? JSON.stringify(value) : "",
			);
		}
	}

	function readPending(conversation: ChatConversation): {
		requestId: string;
		text: string;
		pdfSnapshot?: string;
		reasoning?: ChatReasoning;
		model?: string;
		voice?: true;
	} | null {
		if (conversation.temporary) return null;
		try {
			return JSON.parse(loadDraft(pendingKey(conversation.id)) || "null");
		} catch {
			return null;
		}
	}

	function acknowledge(conversation: ChatConversation): void {
		const pending = readPending(conversation);
		if (!pending || !conversation.receipts?.includes(pending.requestId)) return;
		const key = draftKey("conversation", conversation.id);
		clearAcceptedDraft(key, pending.text);
		if (
			pending.pdfSnapshot !== undefined &&
			loadDraft(pdfKey(conversation.id)) === pending.pdfSnapshot
		) {
			setPdfDraft([]);
		}
		saveDraft(pendingKey(conversation.id), "");
		if (state.editFrom === null && state.text === pending.text) {
			state.text = "";
		}
	}

	async function refresh(query = state.appliedInboxQuery): Promise<void> {
		const result = await api.bootstrap(query || undefined);
		state.enabled = result.enabled;
		state.searchEnabled = result.searchEnabled;
		state.contextEnabled = result.contextEnabled ?? false;
		state.liveEnabled = result.voiceEnabled ?? false;
		state.models = result.models ?? [];
		state.reasoningEnabled = result.reasoningEnabled ?? false;
		state.filesEnabled = result.filesEnabled ?? false;
		state.ocrEnabled = result.ocrEnabled ?? false;
		state.conversations = result.conversations;
		state.appliedInboxQuery = query;
	}

	async function reconcile(
		id: string,
		incremental = false,
	): Promise<"ok" | "auth" | "missing" | "error" | "skipped"> {
		if (
			refreshingId ||
			state.chatSwitching ||
			state.mutating ||
			state.chat?.id !== id
		)
			return "skipped";
		refreshingId = id;
		const original = state.chat;
		try {
			const following = isFollowingTranscript();
			const wasRunning = original.turn?.status === "running";
			if (incremental && original.turn) {
				const { running } = await api.getTurnProgress(id);
				if (state.chat !== original) return "skipped";
				if (running && running.id === original.turn.id) {
					if (running.reply !== original.turn.reply) {
						if (running.reply) original.turn.reply = running.reply;
						if (following) await scrollToLatest();
					}
					state.offline = false;
					state.refreshError = "";
					return "ok";
				}
			}
			const updated = await api.getConversation(id);
			if (state.chat !== original) return "skipped";
			acknowledge(updated);
			state.chat = updated;
			state.offline = false;
			state.refreshError = "";
			if (following && (wasRunning || updated.turn?.status === "running")) {
				await scrollToLatest();
			}
			if (
				wasRunning &&
				updated.turn?.status !== "running" &&
				!updated.temporary
			) {
				await refresh();
			}
			return "ok";
		} catch (err) {
			if (err instanceof ChatApiError && err.status === 401) return "auth";
			if (err instanceof ChatApiError && err.status === 404) return "missing";
			if (state.chat?.id === id) {
				state.offline = err instanceof TypeError;
				if (!state.offline) {
					state.refreshError =
						err instanceof ChatApiError
							? err.message
							: "Could not refresh Chat.";
				}
			}
			return "error";
		} finally {
			refreshingId = null;
		}
	}

	function resetSearch(): void {
		researchCheckSeq++;
		state.showSearch = false;
		state.searchQuery = "";
		state.searchResult = null;
		state.searchError = "";
		state.readingSourceIndex = null;
		state.includeSources = false;
	}

	function closeSearch(): void {
		if (state.includeSources && state.searchResult) {
			state.showSearch = false;
			return;
		}
		resetSearch();
	}

	function toggleSearch(): void {
		if (state.showSearch) {
			resetSearch();
			return;
		}
		state.showSearch = true;
		state.searchError = "";
		state.researchExit = "checking";
		const seq = ++researchCheckSeq;
		void api.getResearchStatus({ fresh: true }).then(
			(result) => {
				if (state.showSearch && researchCheckSeq === seq) {
					state.researchExit = result.mullvad ? "verified" : "unavailable";
				}
			},
			() => {
				if (state.showSearch && researchCheckSeq === seq) {
					state.researchExit = "unavailable";
				}
			},
		);
	}

	function closeHandoff(): void {
		state.showHandoff = false;
		state.handoffText = "";
		state.handoffProject = "";
		state.handoffProjects = [];
	}

	function display(conversation: ChatConversation | null): void {
		closeActiveStream();
		state.sseFallback = false;
		sseFailures = 0;
		sseMismatchCount = 0;
		speech.stop();
		state.chat = conversation;
		state.selectedModel =
			conversation?.turn?.prompt.model ??
			[...(conversation?.messages ?? [])]
				.reverse()
				.find(({ role, model }) => role === "user" && model)?.model ??
			"";
		state.liveRequest = null;
		state.showContext = false;
		state.contextPreview = null;
		state.reasoning =
			conversation?.turn?.prompt.reasoning ??
			conversation?.lastReasoning ??
			[...(conversation?.messages ?? [])]
				.reverse()
				.find(({ role, reasoning }) => role === "user" && reasoning)
				?.reasoning ??
			"";
		state.editFrom = null;
		previousDraft = null;
		state.pdfDraft = readPdfDraft(conversation);
		state.pdfReview = null;
		state.filesOpen = false;
		state.pdfPreview = undefined;
		state.offline = false;
		state.refreshError = "";
		state.feedback = "";
		state.text =
			conversation && !conversation.temporary
				? loadDraft(draftKey("conversation", conversation.id))
				: "";
		if (conversation) acknowledge(conversation);
		state.attachments = [];
		resetSearch();
		closeHandoff();
		if (typeof window !== "undefined") {
			const url = new URL(window.location.href);
			if (conversation && !conversation.temporary) {
				url.searchParams.set("c", conversation.id);
			} else {
				url.searchParams.delete("c");
			}
			window.history.replaceState(null, "", url);
		}
		void scrollToLatest();
	}

	function setupSseEffect(): () => void {
		return $effect.root(() => {
			$effect(() => {
				// Read ONLY equality-checked stream key & transport flags synchronously
				// so incremental chat.turn.reply updates never tear down EventSource.
				const key = _activeStreamKey;
				const hidden = state.documentHidden;
				const fallback = state.sseFallback;
				const _reconnect = state.sseReconnectTick;
				if (!key || hidden) {
					closeActiveStream();
					return;
				}
				const [id, turnId] = key.split(":");
				if (!id || !turnId) {
					closeActiveStream();
					return;
				}
				if (fallback) {
					closeActiveStream();
					const timer = setInterval(
						() => {
							if (!document.hidden) void reconcile(id, true);
						},
						state.liveActive ? 175 : 500,
					);
					return () => clearInterval(timer);
				}

				let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
				let deltaFlushTimer: ReturnType<typeof setTimeout> | undefined;
				let bufferedReply: string | null = null;
				let lastDeltaFlushAt = 0;
				const DELTA_THROTTLE_MS = 50;

				const flushBufferedReply = () => {
					if (deltaFlushTimer !== undefined) {
						clearTimeout(deltaFlushTimer);
						deltaFlushTimer = undefined;
					}
					if (bufferedReply === null) return;
					const nextReply = bufferedReply;
					bufferedReply = null;
					lastDeltaFlushAt = Date.now();
					if (
						state.chat?.id !== id ||
						state.chat.turn?.id !== turnId ||
						state.chat.turn?.status !== "running"
					) {
						return;
					}
					const following = isFollowingTranscript();
					state.chat.turn.reply = nextReply;
					if (following) void scrollToLatest();
				};

				const recoverAfterStreamMismatch = () => {
					if (deltaFlushTimer !== undefined) {
						clearTimeout(deltaFlushTimer);
						deltaFlushTimer = undefined;
					}
					bufferedReply = null;
					void reconcile(id).then((outcome) => {
						if (outcome === "auth" || outcome === "missing") return;
						if (
							state.chat?.id !== id ||
							state.chat.turn?.status !== "running" ||
							document.hidden
						) {
							return;
						}
						sseMismatchCount++;
						if (sseMismatchCount >= 3) {
							state.sseFallback = true;
						} else {
							state.sseReconnectTick++;
						}
					});
				};

				const handle = api.openTurnStream(id, {
					onSnapshot: (payload) => {
						if (
							state.chat?.id !== id ||
							state.chat.turn?.id !== payload.turn?.id ||
							state.chat.turn?.status !== "running"
						) {
							return;
						}
						sseFailures = 0;
						sseMismatchCount = 0;
						if (deltaFlushTimer !== undefined) {
							clearTimeout(deltaFlushTimer);
							deltaFlushTimer = undefined;
						}
						bufferedReply = null;
						state.offline = false;
						state.refreshError = "";
						const nextReply = payload.turn?.reply ?? "";
						if (nextReply !== (state.chat.turn.reply ?? "")) {
							const following = isFollowingTranscript();
							state.chat.turn.reply = nextReply;
							if (following) void scrollToLatest();
						}
					},
					onDelta: (payload) => {
						if (
							state.chat?.id !== id ||
							state.chat.turn?.id !== payload.id ||
							state.chat.turn?.status !== "running" ||
							typeof payload.delta !== "string" ||
							typeof payload.offset !== "number"
						) {
							return;
						}
						sseFailures = 0;
						state.offline = false;
						state.refreshError = "";
						const currentReply = bufferedReply ?? state.chat.turn.reply ?? "";
						if (currentReply.length !== payload.offset) {
							closeActiveStream();
							recoverAfterStreamMismatch();
							return;
						}
						sseMismatchCount = 0;
						bufferedReply = currentReply + payload.delta;
						const elapsed = Date.now() - lastDeltaFlushAt;
						if (elapsed >= DELTA_THROTTLE_MS) {
							flushBufferedReply();
						} else if (deltaFlushTimer === undefined) {
							deltaFlushTimer = setTimeout(
								flushBufferedReply,
								DELTA_THROTTLE_MS - elapsed,
							);
						}
					},
					onTerminal: (_kind, payload) => {
						if (deltaFlushTimer !== undefined) {
							clearTimeout(deltaFlushTimer);
							deltaFlushTimer = undefined;
						}
						bufferedReply = null;
						if (activeStream === handle) activeStream = null;
						if (!payload.chat || state.chat?.id !== id) return;
						const following = isFollowingTranscript();
						acknowledge(payload.chat);
						state.chat = payload.chat;
						state.offline = false;
						state.refreshError = "";
						state.sseFallback = false;
						sseFailures = 0;
						sseMismatchCount = 0;
						if (following) void scrollToLatest();
						if (!payload.chat.temporary) void refresh();
					},
					onMalformed: () => {
						if (activeStream === handle) activeStream = null;
						recoverAfterStreamMismatch();
					},
					onError: () => {
						flushBufferedReply();
						if (activeStream === handle) activeStream = null;
						void reconcile(id).then((outcome) => {
							if (outcome === "auth" || outcome === "missing") return;
							if (
								state.chat?.id !== id ||
								state.chat.turn?.status !== "running" ||
								document.hidden
							) {
								return;
							}
							const nextFailures = sseFailures + 1;
							sseFailures = nextFailures;
							if (nextFailures >= 2 || navigator.onLine === false) {
								state.sseFallback = true;
								return;
							}
							reconnectTimer = setTimeout(() => {
								if (
									!document.hidden &&
									state.chat?.id === id &&
									state.chat.turn?.status === "running"
								) {
									state.sseReconnectTick++;
								}
							}, 500 * nextFailures);
						});
					},
				});

				if (!handle) {
					state.sseFallback = true;
					return;
				}
				activeStream = handle;

				return () => {
					clearTimeout(reconnectTimer);
					clearTimeout(deltaFlushTimer);
					bufferedReply = null;
					handle.close();
					if (activeStream === handle) activeStream = null;
				};
			});
		});
	}

	function mount(): () => void {
		const unmountSpeech = speech.mount();
		const disposeEffects = setupSseEffect();

		void run(async () => {
			try {
				await refresh();
				const incomingCodeHandoff = peekCodeToChatHandoff();
				if (incomingCodeHandoff && state.enabled) {
					let handoffText = incomingCodeHandoff.text;
					let createTemporary = false;
					const scan = scanOutboundPayload({ promptText: handoffText });
					if (scan.hasSecrets) {
						state.loading = false;
						const providerName = _modelChoice?.label ?? "Cloud Chat";
						const decision = await requestSecretReview(
							scan.matches,
							providerName,
							isActiveModelHosted() ? "Cloud" : "Saved Draft",
						);
						if (decision === "cancel") {
							clearCodeToChatHandoff();
							return;
						}
						if (decision === "redact") {
							handoffText = scan.redactAll().promptText;
						} else {
							// Keep unmasked handoffs out of persistent saved localStorage
							createTemporary = true;
						}
					}
					const created = await api.createConversation({
						temporary: createTemporary,
					});
					// Clear pending handoff ONLY AFTER createConversation() succeeds (M14)
					clearCodeToChatHandoff();
					if (!created.temporary) {
						const summary: ChatSummary = {
							id: created.id,
							title: created.title,
							updatedAt: created.updatedAt,
							...(created.archived !== undefined && {
								archived: created.archived,
							}),
							...(created.pinned !== undefined && { pinned: created.pinned }),
						};
						state.conversations = [
							summary,
							...state.conversations.filter((item) => item.id !== created.id),
						];
						saveDraft(draftKey("conversation", created.id), handoffText);
					}
					display(created);
					if (created.temporary) {
						state.text = handoffText;
					}
					state.feedback = incomingCodeHandoff.truncated
						? `Code excerpt truncated to ${CODE_TO_CHAT_MAX_CHARS.toLocaleString()} characters and loaded into draft. Review before sending.`
						: "Code excerpt loaded into draft. Review before sending.";
				} else {
					const id = new URL(location.href).searchParams.get("c");
					if (id && state.conversations.some((item) => item.id === id)) {
						display(await api.getConversation(id));
					}
				}
			} finally {
				state.loading = false;
			}
		});

		const onVisibility = () => {
			state.documentHidden = document.hidden;
			if (document.hidden) {
				closeActiveStream();
			} else if (state.chat) {
				sseFailures = 0;
				state.sseFallback = false;
				void reconcile(state.chat.id);
			}
		};
		const onPageHide = () => {
			closeActiveStream();
		};
		const recover = () => {
			state.documentHidden = document.hidden;
			if (state.chat && !document.hidden) {
				sseFailures = 0;
				state.sseFallback = false;
				void reconcile(state.chat.id);
			}
		};

		window.addEventListener("online", recover);
		window.addEventListener("pageshow", recover);
		window.addEventListener("pagehide", onPageHide);
		document.addEventListener("visibilitychange", onVisibility);

		return () => {
			if (state.secretReview) {
				state.secretReview.resolve("cancel");
				state.secretReview = null;
			}
			disposeEffects();
			closeActiveStream();
			unmountSpeech();
			window.removeEventListener("online", recover);
			window.removeEventListener("pageshow", recover);
			window.removeEventListener("pagehide", onPageHide);
			document.removeEventListener("visibilitychange", onVisibility);
		};
	}

	function modelOptions() {
		const model = state.selectedModel || _modelChoice?.id;
		return {
			...(model && { model }),
			...(_supportsReasoning &&
				state.reasoning && { reasoning: state.reasoning }),
		};
	}

	function runTurn(request: ExtendedChatTurnRequest, submitted?: string) {
		const conversation = state.chat;
		if (!conversation || _sending || state.dictationActive || state.mutating)
			return;
		speech.stop();
		state.sseFallback = false;
		sseFailures = 0;
		const pending = readPending(conversation);
		const pdfSnapshot = conversation.temporary
			? ""
			: loadDraft(pdfKey(conversation.id));
		const requestId =
			submitted !== undefined &&
			pending?.text === submitted &&
			pending.reasoning === request.reasoning &&
			pending.model === request.model &&
			pending.voice === request.voice &&
			(pending.pdfSnapshot ?? "") === pdfSnapshot
				? pending.requestId
				: crypto.randomUUID();
		if (request.voice) state.liveRequest = requestId;
		let accepted = false;
		return run(async () => {
			if (submitted !== undefined && !conversation.temporary) {
				saveDraft(
					pendingKey(conversation.id),
					JSON.stringify({
						requestId,
						text: submitted,
						pdfSnapshot,
						reasoning: request.reasoning,
						model: request.model,
						voice: request.voice,
					}),
				);
			}
			try {
				state.chat = await api.startTurn(conversation.id, {
					requestId,
					...request,
				} as ChatTurnRequest);
				accepted = true;
			} catch (err) {
				if (
					err instanceof ChatApiError &&
					err.status < 500 &&
					err.status !== 409 &&
					submitted !== undefined &&
					!conversation.temporary
				) {
					saveDraft(pendingKey(conversation.id), "");
				}
				throw err;
			}
			acknowledge(state.chat);
			state.contextPreview = null;
			if (state.editFrom !== null) {
				endEdit();
			} else if (submitted !== undefined) {
				state.text = "";
				state.attachments = [];
				setPdfDraft([]);
				resetSearch();
			}
			await scrollToLatest();
			if (!state.chat.turn && !state.chat.temporary) await refresh();
		}).finally(() => {
			if (!accepted && state.chat?.id === conversation.id) {
				void reconcile(conversation.id);
			}
		});
	}

	function appendDictation(id: string, transcript: string): boolean {
		if (state.chat?.id !== id) return false;
		const separator = state.text && !/\s$/.test(state.text) ? " " : "";
		const updated = `${state.text}${separator}${transcript}`;
		if (updated.length > 24_000) return false;
		state.text = updated;
		if (_storageKey && state.editFrom === null)
			saveDraft(_storageKey, state.text);
		return true;
	}

	function beginEdit(index: number): void {
		const message = state.chat?.messages[index];
		if (!message || index !== _lastPrompt || _sending) return;
		previousDraft = {
			text: state.text,
			attachments: state.attachments,
			pdfs: state.pdfDraft,
			showSearch: state.showSearch,
			searchQuery: state.searchQuery,
			searchResult: state.searchResult,
			includeSources: state.includeSources,
		};
		state.editFrom = index;
		state.text = message.text;
		state.pdfDraft = [];
		state.pdfReview = null;
		resetSearch();
		state.attachments = [];
		document.getElementById("chat-message")?.focus();
	}

	async function executeSearchQuery(
		rawQuery: string,
		options?: { allowSecretsOnce?: boolean },
	): Promise<void> {
		const conversation = state.chat;
		const query = rawQuery.trim();
		if (!conversation || !query) return;
		await runScoped("searching", async () => {
			state.searchError = "";
			state.includeSources = false;
			state.searchResult = null;
			let outboundQuery = query;
			let allowSecretsOnce = options?.allowSecretsOnce === true;

			for (let attempt = 0; attempt < 2; attempt++) {
				try {
					state.searchResult = await api.searchWeb(
						conversation.id,
						outboundQuery,
						allowSecretsOnce ? { allowSecretsOnce: true } : undefined,
					);
					return;
				} catch (err) {
					if (
						err instanceof ChatApiError &&
						err.status === 422 &&
						err.code === "SECRET_DETECTED" &&
						attempt === 0
					) {
						const matches = parseServerSecretMatches(
							err.details,
							outboundQuery,
						);
						const decision = await requestSecretReview(
							matches,
							"Mullvad Web Search",
							"Web Search",
							{ hideLocalHint: true },
						);
						if (decision === "cancel" || state.chat?.id !== conversation.id) {
							return;
						}
						if (decision === "redact") {
							const localScan = scanTextForSecrets(
								outboundQuery,
								"Research Query",
							);
							outboundQuery =
								localScan.length > 0
									? redactSecretsInText(outboundQuery, localScan)
									: outboundQuery;
							state.searchQuery = outboundQuery;
							allowSecretsOnce = false;
						} else {
							allowSecretsOnce = true;
						}
						continue;
					}
					if (
						err instanceof ChatApiError &&
						(err.status === 503 || err.code === "MULLVAD_UNAVAILABLE")
					) {
						state.researchExit = "unavailable";
					}
					state.searchError =
						err instanceof Error
							? err.message
							: "Private web search is unavailable.";
					return;
				}
			}
		});
	}

	function endEdit(): void {
		if (state.editFrom === null || !previousDraft) return;
		state.editFrom = null;
		state.text = previousDraft.text;
		state.attachments = previousDraft.attachments;
		state.pdfDraft = previousDraft.pdfs;
		state.showSearch = previousDraft.showSearch;
		state.searchQuery = previousDraft.searchQuery;
		state.searchResult = previousDraft.searchResult;
		state.includeSources = previousDraft.includeSources;
		state.pdfReview = null;
		previousDraft = null;
	}

	return {
		state,
		speech,
		get liveVoice() {
			return _liveVoice;
		},
		set liveVoice(value: LiveVoiceHandle | undefined) {
			_liveVoice = value;
		},
		get scrollEl() {
			return _scrollEl;
		},
		set scrollEl(value: HTMLElement | undefined) {
			_scrollEl = value;
		},
		get sending() {
			return _sending;
		},
		get activeStreamKey() {
			return _activeStreamKey;
		},
		get lastPrompt() {
			return _lastPrompt;
		},
		get visibleMessages() {
			return _visibleMessages;
		},
		get visibleInbox() {
			return _visibleInbox;
		},
		get storageKey() {
			return _storageKey;
		},
		get modelChoice() {
			return _modelChoice;
		},
		get supportsReasoning() {
			return _supportsReasoning;
		},
		mount,
		reconcile,
		toggleSearch,
		closeSearch,
		resetSearch,
		closeHandoff,
		setPdfDraft,
		beginEdit,
		endEdit,
		runTurn,
		appendDictation,
		resolveSecretReview,
		switchToLocalModel,
		clearLocalDraftState() {
			state.text = "";
			state.attachments = [];
			state.pdfDraft = [];
			state.pdfReview = null;
		},

		create(temporary: boolean) {
			void runScoped("chatSwitching", async () => {
				display(await api.createConversation({ temporary }));
				state.inboxQuery = "";
				state.showArchived = false;
				await refresh("");
			});
		},

		select(id: string) {
			void runScoped("chatSwitching", async () =>
				display(await api.getConversation(id)),
			);
		},

		searchInbox(event: SubmitEvent) {
			event.preventDefault();
			void runScoped("searching", () => refresh(state.inboxQuery.trim()));
		},

		clearInboxSearch() {
			state.inboxQuery = "";
			void runScoped("searching", () => refresh(""));
		},

		updateMetadata(changes: {
			title?: string;
			pinned?: boolean;
			archived?: boolean;
		}) {
			const id = state.chat?.id;
			if (!id || _sending) return;
			void run(async () => {
				state.chat = await api.updateMetadata(id, changes);
				if (changes.archived !== undefined) {
					state.showArchived = changes.archived;
				}
				await refresh();
			});
		},

		deleteCurrentChat() {
			void run(async () => {
				if (!state.chat) return;
				const target = state.chat;
				await api.deleteConversation(target.id);
				// Purge text draft, PDF draft, AND :submitted receipt key (M7)
				deleteSessionDrafts("conversation", target.id);
				display(null);
				await refresh();
			});
		},

		branch(through: number) {
			const id = state.chat?.id;
			if (!id || _sending) return;
			void run(async () => {
				display(await api.createConversation({ branch: { id, through } }));
				state.inboxQuery = "";
				state.showArchived = false;
				await refresh("");
			});
		},

		exportChat() {
			if (!state.chat) return;
			const { title, messages } = state.chat;
			const url = URL.createObjectURL(
				new Blob([JSON.stringify({ title, messages }, null, 2)], {
					type: "application/json",
				}),
			);
			const link = document.createElement("a");
			link.href = url;
			link.download = `${title.replace(/[^\p{L}\p{N} ._-]/gu, "_").slice(0, 80) || "chat"}.json`;
			document.body.append(link);
			link.click();
			link.remove();
			setTimeout(() => URL.revokeObjectURL(url), 500);
		},

		async copy(value: string) {
			try {
				await navigator.clipboard.writeText(value);
				state.feedback = "Copied";
			} catch {
				state.feedback = "Could not copy this text.";
			}
		},

		changeContext(index: number, change: ChatContextChange) {
			const current = state.chat;
			if (!current || state.busy || _sending) return;
			void run(async () => {
				state.chat = await api.updateContext(current.id, {
					index,
					change,
					revision: current.updatedAt,
				});
				state.contextPreview = null;
			});
		},

		resetContext() {
			const current = state.chat;
			if (!current || state.busy || _sending) return;
			void run(async () => {
				state.chat = await api.updateContext(current.id, {
					change: "reset",
					revision: current.updatedAt,
				});
				state.contextPreview = null;
			});
		},

		restoreContextReset() {
			const current = state.chat;
			if (!current || state.busy || _sending) return;
			void run(async () => {
				state.chat = await api.updateContext(current.id, {
					change: "restore_reset",
					revision: current.updatedAt,
				});
				state.contextPreview = null;
			});
		},

		pinDocument(documentId: string) {
			const current = state.chat;
			if (!current || state.busy || _sending) return;
			void run(async () => {
				state.chat = await api.updateContext(current.id, {
					change: "pin_document",
					documentId,
					revision: current.updatedAt,
				});
				state.contextPreview = null;
			});
		},

		unpinDocument(documentId: string) {
			const current = state.chat;
			if (!current || state.busy || _sending) return;
			void run(async () => {
				state.chat = await api.updateContext(current.id, {
					change: "unpin_document",
					documentId,
					revision: current.updatedAt,
				});
				state.contextPreview = null;
			});
		},

		continueTruncated() {
			const current = state.chat;
			if (!current || state.busy || _sending || state.dictationActive) return;
			void runTurn({
				text: "Continue exactly where you left off without repeating earlier text.",
				...modelOptions(),
			});
		},

		previewContext() {
			const id = state.chat?.id;
			if (!id) return;
			const draft = state.text.trim();
			const activeModel = state.selectedModel || _modelChoice?.id;
			const reviewedApproval = state.pdfReview
				? {
						reviewId: state.pdfReview.reviewId,
						documents: state.pdfReview.documents
							.map(({ id: docId, pages }) => ({
								id: docId,
								pages: pages
									.filter(({ excerpt }) => excerpt.trim())
									.map(({ page, excerpt }) => ({ page, excerpt })),
							}))
							.filter(({ pages }) => pages.length),
					}
				: undefined;
			const estimatedPdfBytes =
				!reviewedApproval && state.pdfDraft.length > 0
					? state.pdfDraft.length * 4_400
					: 0;
			void runScoped("reviewing", async () => {
				const result = await api.previewContext(id, {
					draft,
					...(state.editFrom !== null && { editFrom: state.editFrom }),
					...(state.liveActive && { voice: true as const }),
					...(activeModel && { model: activeModel }),
					...(state.attachments.length > 0 && {
						attachments: state.attachments,
					}),
					...(state.includeSources &&
						state.searchResult && { searchId: state.searchResult.id }),
					...(reviewedApproval?.documents.length && {
						documentApproval: reviewedApproval,
					}),
					...(estimatedPdfBytes > 0 && { stagedBytes: estimatedPdfBytes }),
				});
				if (state.chat?.id === id) {
					if (Array.isArray(result)) {
						state.contextPreview = { draft, entries: result };
					} else {
						state.contextPreview = {
							draft,
							entries: result.entries,
							stats: result.stats,
						};
					}
				}
			});
		},

		jumpToMessage(index: number) {
			const source = document.getElementById(`chat-source-${index}`);
			source?.scrollIntoView({ block: "center" });
			source?.focus({ preventScroll: true });
		},

		openFiles(page?: ChatDocumentCitation) {
			state.pdfPreview = page;
			state.filesOpen = true;
		},

		reviewPdfs() {
			const id = state.chat?.id;
			if (!id || !state.text.trim()) return;
			void runScoped("reviewing", async () => {
				state.pdfReview = await api.reviewDocuments(
					id,
					state.text,
					pdfSelections(state.pdfDraft),
				);
			});
		},

		removeReviewedPage(id: string, page: number) {
			if (!state.pdfReview) return;
			state.pdfReview.documents = state.pdfReview.documents
				.map((document) =>
					document.id === id
						? {
								...document,
								pages: document.pages.filter(
									(excerpt) => excerpt.page !== page,
								),
							}
						: document,
				)
				.filter((document) => document.pages.length);
		},

		redactSelection(id: string, page: number) {
			const excerpt = state.pdfReview?.documents
				.find((item) => item.id === id)
				?.pages.find((item) => item.page === page);
			const editor = document.getElementById(`pdf-excerpt-${id}-${page}`);
			if (!excerpt || !(editor instanceof HTMLTextAreaElement)) return;
			const { selectionStart, selectionEnd } = editor;
			if (selectionStart === selectionEnd) {
				state.error = "Select the text you want to redact first.";
				return;
			}
			state.error = "";
			excerpt.excerpt = `${excerpt.excerpt.slice(0, selectionStart)}[redacted]${excerpt.excerpt.slice(selectionEnd)}`;
		},

		async attach(event: Event) {
			const input = event.currentTarget as HTMLInputElement;
			const files = [...(input.files ?? [])];
			input.value = "";
			await run(async () => {
				if (
					files.length + state.attachments.length > 4 ||
					files.some((file) => file.size > 16_000)
				) {
					throw new Error("Attach up to four text files of 16 KB each.");
				}
				const selected = await Promise.all(
					files.map(async (file) => ({
						name: file.name,
						text: await file.text(),
					})),
				);
				if (selected.some((file) => file.text.includes("\0"))) {
					throw new Error("Choose plain-text attachments.");
				}
				state.attachments = [...state.attachments, ...selected];
			});
		},

		removeAttachment(index: number) {
			state.attachments = state.attachments.filter((_, i) => i !== index);
		},

		handleInputChange(value: string) {
			if (_storageKey && state.editFrom === null) saveDraft(_storageKey, value);
		},

		search(
			queryOrEvent: SubmitEvent | string,
			options?: { allowSecretsOnce?: boolean },
		) {
			let query: string;
			if (typeof queryOrEvent === "string") {
				query = queryOrEvent;
			} else {
				queryOrEvent.preventDefault();
				query = state.searchQuery;
			}
			const conversation = state.chat;
			const trimmed = query.trim();
			if (!conversation || !trimmed) return;
			void (async () => {
				let outboundQuery = trimmed;
				let allowSecretsOnce = options?.allowSecretsOnce === true;
				if (!allowSecretsOnce) {
					const localMatches = scanTextForSecrets(
						outboundQuery,
						"Research Query",
					);
					if (localMatches.length > 0) {
						const decision = await requestSecretReview(
							localMatches,
							"Mullvad Web Search",
							"Web Search",
							{ hideLocalHint: true },
						);
						if (decision === "cancel" || state.chat?.id !== conversation.id) {
							return;
						}
						if (decision === "redact") {
							outboundQuery = redactSecretsInText(outboundQuery, localMatches);
							state.searchQuery = outboundQuery;
						} else {
							allowSecretsOnce = true;
						}
					}
				}
				await executeSearchQuery(
					outboundQuery,
					allowSecretsOnce ? { allowSecretsOnce: true } : undefined,
				);
			})();
		},

		async handleSearchSecretDetected(matches: SecretMatch[], query: string) {
			const conversation = state.chat;
			if (!conversation) return;
			const decision = await requestSecretReview(
				matches,
				"Mullvad Web Search",
				"Web Search",
				{ hideLocalHint: true },
			);
			if (decision === "cancel" || state.chat?.id !== conversation.id) return;
			if (decision === "redact") {
				const redacted = redactSecretsInText(query, matches);
				state.searchQuery = redacted;
				await executeSearchQuery(redacted);
			} else {
				await executeSearchQuery(query, { allowSecretsOnce: true });
			}
		},

		readSource(index: number) {
			const conversation = state.chat;
			const result = state.searchResult;
			if (!conversation || !result) return;
			void runScoped("searching", async () => {
				state.searchError = "";
				state.readingSourceIndex = index;
				try {
					state.searchResult = await api.readSearchSource(
						conversation.id,
						result.id,
						index,
					);
					state.includeSources = false;
				} catch (err) {
					if (
						err instanceof ChatApiError &&
						(err.status === 503 || err.code === "MULLVAD_UNAVAILABLE")
					) {
						state.researchExit = "unavailable";
					}
					state.searchError =
						err instanceof Error ? err.message : "Could not read page excerpt.";
				} finally {
					state.readingSourceIndex = null;
				}
			});
		},

		prepareHandoff(excerpt: string) {
			void run(async () => {
				const { projects } = await api.listCodeProjects();
				state.handoffProjects = projects
					.filter(({ status }) => status === "ready")
					.map(({ slug, title }) => ({ slug, title }));
				state.handoffProject =
					state.handoffProjects.length === 1
						? (state.handoffProjects[0]?.slug ?? "")
						: "";
				const truncated = excerpt.length > CODE_TO_CHAT_MAX_CHARS;
				state.handoffText = truncated
					? excerpt.slice(0, CODE_TO_CHAT_MAX_CHARS)
					: excerpt;
				if (truncated) {
					state.feedback = `Excerpt truncated to ${CODE_TO_CHAT_MAX_CHARS.toLocaleString()} characters for Code handoff.`;
				}
				state.showHandoff = true;
			});
		},

		openCode(event: SubmitEvent) {
			event.preventDefault();
			const reviewed = state.handoffText.trim();
			if (
				!reviewed ||
				!state.handoffProjects.some(({ slug }) => slug === state.handoffProject)
			) {
				return;
			}
			stageChatHandoff(state.handoffProject, reviewed);
			doNavigate(`/p/${encodeURIComponent(state.handoffProject)}/`);
		},

		async sendSpoken(prompt: string) {
			const current = state.chat;
			if (!current || !state.liveActive) return;
			if (state.mutating || _sending || state.editFrom !== null) {
				appendDictation(current.id, prompt);
				state.feedback = "Voice text added to the draft.";
				return;
			}
			let outboundText = prompt;
			let allowSecretsOnce = false;
			if (isActiveModelHosted()) {
				const scan = scanOutboundPayload({ promptText: outboundText });
				if (scan.hasSecrets) {
					const decision = await requestSecretReview(
						scan.matches,
						_modelChoice?.label ?? "Cloud Chat",
						"Cloud",
					);
					if (decision === "cancel" || state.chat?.id !== current.id) return;
					if (decision === "redact") {
						outboundText = scan.redactAll().promptText;
					} else {
						allowSecretsOnce = true;
					}
				}
			}
			await runTurn({
				text: outboundText,
				voice: true,
				...modelOptions(),
				...(allowSecretsOnce && { allowSecretsOnce: true }),
			});
		},

		async interruptSpoken(requestId: string, played: number) {
			const id = state.chat?.id;
			if (!id || requestId !== state.liveRequest) return;
			const result = await api.interruptVoice(id, requestId, played);
			if (state.chat?.id === id && state.liveRequest === requestId) {
				state.chat = result;
			}
		},

		stop() {
			const current = state.chat;
			if (!current?.turn || !_sending) return;
			if (state.liveActive && current.turn.id === state.liveRequest) {
				void _liveVoice?.interrupt().catch(() => {
					state.error = "Could not stop the voice reply.";
				});
				return;
			}
			const turnId = current.turn.id;
			void run(async () => {
				state.chat = await api.stopTurn(current.id, turnId);
				if (!state.chat.temporary) await refresh();
			});
		},

		async send(event: SubmitEvent) {
			event.preventDefault();
			const conversation = state.chat;
			let prompt = state.text.trim();
			if (
				!conversation ||
				!prompt ||
				state.mutating ||
				(_sending && !state.liveActive) ||
				state.showHandoff ||
				state.dictationActive ||
				state.filesBusy
			) {
				return;
			}
			let documentApproval: ChatTurnRequest["documentApproval"];
			if (state.pdfDraft.length) {
				if (!state.pdfReview) {
					state.error = "Review the PDF excerpts before sending.";
					return;
				}
				const documents = state.pdfReview.documents
					.map(({ id, pages }) => ({
						id,
						pages: pages
							.filter(({ excerpt }) => excerpt.trim())
							.map(({ page, excerpt }) => ({ page, excerpt })),
					}))
					.filter(({ pages }) => pages.length);
				if (!documents.length) {
					state.error =
						"Keep an excerpt in the review or detach the PDFs before sending.";
					return;
				}
				documentApproval = { reviewId: state.pdfReview.reviewId, documents };
			}
			let outboundAttachments = state.attachments.map((item) => ({ ...item }));
			let allowSecretsOnce = false;

			if (isActiveModelHosted()) {
				const scanTextAttachments: Array<{
					id: string;
					name: string;
					content: string;
				}> = [];
				outboundAttachments.forEach((att, idx) => {
					scanTextAttachments.push({
						id: `att:${idx}`,
						name: att.name,
						content: att.text,
					});
				});
				if (documentApproval) {
					const nameById = new Map(
						(state.pdfReview?.documents ?? []).map((doc) => [doc.id, doc.name]),
					);
					for (const doc of documentApproval.documents) {
						const docName = nameById.get(doc.id) ?? doc.id;
						for (const page of doc.pages) {
							scanTextAttachments.push({
								id: `pdf:${doc.id}:${page.page}`,
								name: `${docName} (p. ${page.page})`,
								content: page.excerpt,
							});
						}
					}
				}

				const scan = scanOutboundPayload({
					promptText: prompt,
					textAttachments: scanTextAttachments,
				});
				if (scan.hasSecrets) {
					const decision = await requestSecretReview(
						scan.matches,
						_modelChoice?.label ?? "Cloud Chat",
						"Cloud",
					);
					if (decision === "cancel" || state.chat?.id !== conversation.id) {
						return;
					}
					if (decision === "redact") {
						const redacted = scan.redactAll();
						prompt = redacted.promptText;
						outboundAttachments = outboundAttachments.map((att, idx) => ({
							...att,
							text: redacted.redactedAttachments.get(`att:${idx}`) ?? att.text,
						}));
						if (documentApproval) {
							documentApproval = {
								...documentApproval,
								documents: documentApproval.documents.map((doc) => ({
									...doc,
									pages: doc.pages.map((page) => ({
										...page,
										excerpt:
											redacted.redactedAttachments.get(
												`pdf:${doc.id}:${page.page}`,
											) ?? page.excerpt,
									})),
								})),
							};
						}
					} else {
						allowSecretsOnce = true;
					}
				}
			}

			const submission = {
				...(documentApproval && { documentApproval }),
				text: prompt,
				...(outboundAttachments.length
					? { attachments: outboundAttachments }
					: {}),
				...(state.includeSources &&
					state.searchResult && { searchId: state.searchResult.id }),
				...(allowSecretsOnce && { allowSecretsOnce: true }),
				...(state.deleteFilesOnEnd &&
					documentApproval && { deleteFilesOnEnd: true }),
			};
			if (state.liveActive) {
				try {
					await _liveVoice?.interrupt();
				} catch {
					state.error = "Could not clear the previous voice reply.";
					return;
				}
				if (state.chat?.id !== conversation.id) return;
			}
			void runTurn(
				{
					...submission,
					...modelOptions(),
					...(state.liveActive && { voice: true as const }),
					...(state.editFrom !== null && { editFrom: state.editFrom }),
				},
				state.editFrom === null ? state.text : undefined,
			);
		},
	};
}

export type ConversationController = ReturnType<
	typeof createConversationController
>;
