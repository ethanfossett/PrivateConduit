import { tick } from "svelte";
import type {
	ChatAttachment,
	ChatContextChange,
	ChatContextEntry,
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
	draftKey,
	loadDraft,
	saveDraft,
} from "../utils/drafts.js";
import {
	consumeCodeToChatHandoff,
	stageChatHandoff,
} from "./chat-handoff.svelte.js";
import { navigate } from "./router.svelte.js";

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
	error: string;
	refreshError: string;
	offline: boolean;
	feedback: string;
	contextEnabled: boolean;
	showContext: boolean;
	contextPreview: { draft: string; entries: ChatContextEntry[] } | null;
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
	handoffText: string;
	handoffProject: string;
	handoffProjects: { slug: string; title: string }[];
	showHandoff: boolean;
	searchEnabled: boolean;
	showSearch: boolean;
	researchExit: "checking" | "verified" | "unavailable";
	searchQuery: string;
	searchResult: ChatSearchResult | null;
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
		handoffText: "",
		handoffProject: "",
		handoffProjects: [],
		showHandoff: false,
		searchEnabled: false,
		showSearch: false,
		researchExit: "checking",
		searchQuery: "",
		searchResult: null,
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

	async function run(action: () => Promise<void>): Promise<void> {
		if (state.busy) return;
		state.busy = true;
		state.error = "";
		try {
			await action();
		} catch (err) {
			state.error = err instanceof Error ? err.message : "Chat is unavailable.";
		} finally {
			state.busy = false;
		}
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
		if (refreshingId || state.busy || state.chat?.id !== id) return "skipped";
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
		state.includeSources = false;
	}

	function toggleSearch(): void {
		if (state.showSearch) {
			resetSearch();
			return;
		}
		state.showSearch = true;
		state.researchExit = "checking";
		const seq = ++researchCheckSeq;
		void api.getResearchStatus().then(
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
		state.reasoning = "";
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
						const currentReply = state.chat.turn.reply ?? "";
						if (currentReply.length !== payload.offset) {
							closeActiveStream();
							void reconcile(id);
							return;
						}
						const following = isFollowingTranscript();
						state.chat.turn.reply = currentReply + payload.delta;
						if (following) void scrollToLatest();
					},
					onTerminal: (_kind, payload) => {
						if (activeStream === handle) activeStream = null;
						if (!payload.chat || state.chat?.id !== id) return;
						const following = isFollowingTranscript();
						acknowledge(payload.chat);
						state.chat = payload.chat;
						state.offline = false;
						state.refreshError = "";
						state.sseFallback = false;
						sseFailures = 0;
						if (following) void scrollToLatest();
						if (!payload.chat.temporary) void refresh();
					},
					onMalformed: () => {
						if (activeStream === handle) activeStream = null;
						void reconcile(id);
					},
					onError: () => {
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
				const incomingCodeHandoff = consumeCodeToChatHandoff();
				if (incomingCodeHandoff && state.enabled) {
					const created = await api.createConversation({ temporary: false });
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
					saveDraft(
						draftKey("conversation", created.id),
						incomingCodeHandoff.text,
					);
					display(created);
					state.feedback =
						"Code excerpt loaded into draft. Review before sending.";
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

	function runTurn(
		request: Omit<ChatTurnRequest, "requestId">,
		submitted?: string,
	) {
		const conversation = state.chat;
		if (!conversation || _sending || state.dictationActive || state.busy)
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
				});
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
		state.pdfReview = null;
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
		resetSearch,
		closeHandoff,
		setPdfDraft,
		beginEdit,
		endEdit,
		runTurn,
		appendDictation,

		create(temporary: boolean) {
			void run(async () => {
				display(await api.createConversation({ temporary }));
				state.inboxQuery = "";
				state.showArchived = false;
				await refresh("");
			});
		},

		select(id: string) {
			void run(async () => display(await api.getConversation(id)));
		},

		searchInbox(event: SubmitEvent) {
			event.preventDefault();
			void run(() => refresh(state.inboxQuery.trim()));
		},

		clearInboxSearch() {
			state.inboxQuery = "";
			void run(() => refresh(""));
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
				if (_storageKey) saveDraft(_storageKey, "");
				if (!target.temporary) saveDraft(pdfKey(target.id), "");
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

		previewContext() {
			const id = state.chat?.id;
			if (!id || !state.text.trim()) return;
			const draft = state.text.trim();
			void run(async () => {
				const entries = await api.previewContext(id, {
					draft,
					...(state.editFrom !== null && { editFrom: state.editFrom }),
					...(state.liveActive && { voice: true as const }),
				});
				if (state.chat?.id === id) state.contextPreview = { draft, entries };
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
			void run(async () => {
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
			state.pdfReview = null;
			if (_storageKey && state.editFrom === null) saveDraft(_storageKey, value);
		},

		search(event: SubmitEvent) {
			event.preventDefault();
			const conversation = state.chat;
			const query = state.searchQuery.trim();
			if (!conversation || !query) return;
			void run(async () => {
				state.includeSources = false;
				state.searchResult = null;
				state.searchResult = await api.searchWeb(conversation.id, query);
			});
		},

		readSource(index: number) {
			const conversation = state.chat;
			const result = state.searchResult;
			if (!conversation || !result) return;
			void run(async () => {
				state.searchResult = await api.readSearchSource(
					conversation.id,
					result.id,
					index,
				);
				state.includeSources = false;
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
				state.handoffText = excerpt.slice(0, 12_000);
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
			if (state.busy || _sending || state.editFrom !== null) {
				appendDictation(current.id, prompt);
				state.feedback = "Voice text added to the draft.";
				return;
			}
			await runTurn({ text: prompt, voice: true, ...modelOptions() });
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
			const prompt = state.text.trim();
			if (
				!conversation ||
				!prompt ||
				state.busy ||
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
			const submission = {
				...(documentApproval && { documentApproval }),
				text: prompt,
				...(state.attachments.length ? { attachments: state.attachments } : {}),
				...(state.includeSources &&
					state.searchResult && { searchId: state.searchResult.id }),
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
