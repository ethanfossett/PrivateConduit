<script lang="ts">
	import { onMount, tick } from "svelte";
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
	import type { ProjectsListResponse } from "../../shared-types.js";
	import ChatComposer from "../components/chat/ChatComposer.svelte";
	import ChatFilesPanel from "../components/chat/ChatFilesPanel.svelte";
	import ChatHeaderBar from "../components/chat/ChatHeaderBar.svelte";
	import ChatInboxDrawer from "../components/chat/ChatInboxDrawer.svelte";
	import { stageChatHandoff } from "../stores/chat-handoff.svelte.js";
	import { navigate } from "../stores/router.svelte.js";
	import { type DraftPdf, pdfSelections } from "../utils/chat-file-drafts.js";
	import { createChatSpeech } from "../utils/chat-speech.svelte.js";
	import {
		clearAcceptedDraft,
		draftKey,
		loadDraft,
		saveDraft,
	} from "../utils/drafts.js";
	import { renderMarkdown } from "../utils/markdown.js";

	class ChatApiError extends Error {
		readonly status: number;
		constructor(status: number, message: string) {
			super(message);
			this.status = status;
		}
	}

	let contextEnabled = $state(false);
	let showContext = $state(false);
	let contextPreview = $state<{
		draft: string;
		entries: ChatContextEntry[];
	} | null>(null);
	let liveEnabled = $state(false);
	let liveActive = $state(false);
	let liveRequest = $state<string | null>(null);
	let models = $state<ChatModel[]>([]);
	let selectedModel = $state("");
	let liveVoice = $state<
		{ interrupt: () => Promise<void>; start: () => Promise<void> } | undefined
	>(undefined);
	const modelChoice = $derived(
		selectedModel ? models.find(({ id }) => id === selectedModel) : models[0],
	);
	let reasoningEnabled = $state(false);
	const supportsReasoning = $derived(
		modelChoice?.reasoning ?? reasoningEnabled,
	);
	let reasoning = $state<ChatReasoning | "">("");
	let drawerOpen = $state(false);
	let inboxQuery = $state("");
	let appliedInboxQuery = $state("");
	let showArchived = $state(false);
	let editFrom = $state<number | null>(null);
	let previousDraft: {
		text: string;
		attachments: ChatAttachment[];
		pdfs: DraftPdf[];
		showSearch: boolean;
		searchQuery: string;
		searchResult: ChatSearchResult | null;
		includeSources: boolean;
	} | null = null;
	let refreshingId: string | null = null;
	let offline = $state(false);
	let refreshError = $state("");
	let feedback = $state("");
	let dictationActive = $state(false);
	const speech = createChatSpeech();
	let conversations = $state<ChatSummary[]>([]);
	let chat = $state<ChatConversation | null>(null);
	let text = $state("");
	let attachments = $state<ChatAttachment[]>([]);
	let filesEnabled = $state(false);
	let ocrEnabled = $state(false);
	let pdfDraft = $state<DraftPdf[]>([]);
	let filesOpen = $state(false);
	let filesBusy = $state(false);
	let pdfPreview = $state<ChatDocumentCitation>();
	let pdfReview = $state<ChatDocumentReview | null>(null);
	let enabled = $state(false);
	let handoffText = $state("");
	let handoffProject = $state("");
	let handoffProjects = $state<{ slug: string; title: string }[]>([]);
	let showHandoff = $state(false);
	let searchEnabled = $state(false);
	let showSearch = $state(false);
	let researchExit = $state<"checking" | "verified" | "unavailable">(
		"checking",
	);
	let documentHidden = $state(
		typeof document !== "undefined" ? document.hidden : false,
	);
	let sseFallback = $state(false);
	let sseFailures = 0;
	let sseReconnectTick = $state(0);
	let activeEventSource: EventSource | null = null;

	$effect(() => {
		if (!showSearch) return;
		let current = true;
		researchExit = "checking";
		void api<{ mullvad: boolean }>("/research/status").then(
			(result) => {
				if (current) researchExit = result.mullvad ? "verified" : "unavailable";
			},
			() => {
				if (current) researchExit = "unavailable";
			},
		);
		return () => {
			current = false;
		};
	});

	let searchQuery = $state("");
	let searchResult = $state<ChatSearchResult | null>(null);
	let includeSources = $state(false);
	let loading = $state(true);
	let busy = $state(false);
	let error = $state("");
	let scroll: HTMLElement | undefined = $state();

	const chatMarkdown = {
		ALLOWED_TAGS: [
			"p",
			"h1",
			"h2",
			"h3",
			"h4",
			"blockquote",
			"br",
			"pre",
			"code",
			"strong",
			"em",
			"del",
			"ol",
			"ul",
			"li",
			"table",
			"thead",
			"tbody",
			"tr",
			"td",
			"th",
			"div",
			"hr",
		],
		ALLOWED_ATTR: ["start"],
		ALLOW_DATA_ATTR: false,
		ALLOW_ARIA_ATTR: false,
	};

	const sending = $derived(chat?.turn?.status === "running");
	const activeStreamKey = $derived(
		chat?.turn?.status === "running" ? `${chat.id}:${chat.turn.id}` : null,
	);
	const lastPrompt = $derived(
		chat?.messages.map(({ role }) => role).lastIndexOf("user") ?? -1,
	);
	const visibleMessages = $derived(
		sending && chat?.turn?.replaceFrom !== undefined
			? chat.messages.slice(0, chat.turn.replaceFrom)
			: (chat?.messages ?? []),
	);
	const visibleInbox = $derived(
		conversations.filter(
			(item) => appliedInboxQuery || !!item.archived === showArchived,
		),
	);
	const storageKey = $derived(
		chat && !chat.temporary ? draftKey("conversation", chat.id) : null,
	);

	function closeActiveStream() {
		activeEventSource?.close();
		activeEventSource = null;
	}

	function isFollowingTranscript() {
		return (
			!scroll ||
			scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 120
		);
	}

	async function api<T>(path = "", method = "GET", data?: unknown): Promise<T> {
		const response = await fetch(`/api/chat${path}`, {
			method,
			headers: { "Content-Type": "application/json", "X-Conduit-Chat": "1" },
			...(data !== undefined && { body: JSON.stringify(data) }),
		});
		if (response.status === 401) {
			navigate(
				`/auth?${new URLSearchParams({ next: window.location.pathname + window.location.search })}`,
			);
			throw new ChatApiError(401, "Sign in again to open Chat.");
		}
		const result = await response.json().catch(() => {
			throw new ChatApiError(
				response.status,
				"Chat returned an unreadable response.",
			);
		});
		if (!response.ok)
			throw new ChatApiError(
				response.status,
				result.message ?? "Chat is unavailable.",
			);
		return result as T;
	}

	async function refresh(query = appliedInboxQuery) {
		const result = await api<{
			enabled: boolean;
			searchEnabled: boolean;
			filesEnabled?: boolean;
			ocrEnabled?: boolean;
			contextEnabled?: boolean;
			reasoningEnabled?: boolean;
			voiceEnabled?: boolean;
			models?: ChatModel[];
			conversations: ChatSummary[];
		}>(query ? `?q=${encodeURIComponent(query)}` : "");
		enabled = result.enabled;
		searchEnabled = result.searchEnabled;
		contextEnabled = result.contextEnabled ?? false;
		liveEnabled = result.voiceEnabled ?? false;
		models = result.models ?? [];
		reasoningEnabled = result.reasoningEnabled ?? false;
		filesEnabled = result.filesEnabled ?? false;
		ocrEnabled = result.ocrEnabled ?? false;
		conversations = result.conversations;
		appliedInboxQuery = query;
	}

	function changeContext(index: number, change: ChatContextChange) {
		const current = chat;
		if (!current || busy || sending) return;
		void run(async () => {
			chat = await api<ChatConversation>(`/${current.id}/context`, "POST", {
				index,
				change,
				revision: current.updatedAt,
			});
			contextPreview = null;
		});
	}

	function previewContext() {
		const id = chat?.id;
		if (!id || !text.trim()) return;
		const draft = text.trim();
		void run(async () => {
			const entries = await api<ChatContextEntry[]>(
				`/${id}/context/preview`,
				"POST",
				{
					draft,
					...(editFrom !== null && { editFrom }),
					...(liveActive && { voice: true }),
				},
			);
			if (chat?.id === id) contextPreview = { draft, entries };
		});
	}

	function jumpToMessage(index: number) {
		const source = document.getElementById(`chat-source-${index}`);
		source?.scrollIntoView({ block: "center" });
		source?.focus({ preventScroll: true });
	}

	function searchInbox(event: SubmitEvent) {
		event.preventDefault();
		void run(() => refresh(inboxQuery.trim()));
	}

	function clearInboxSearch() {
		inboxQuery = "";
		void run(() => refresh(""));
	}

	function updateMetadata(changes: {
		title?: string;
		pinned?: boolean;
		archived?: boolean;
	}) {
		const id = chat?.id;
		if (!id || sending) return;
		void run(async () => {
			chat = await api<ChatConversation>(`/${id}/metadata`, "POST", changes);
			if (changes.archived !== undefined) showArchived = changes.archived;
			await refresh();
		});
	}

	function deleteCurrentChat() {
		void run(async () => {
			if (!chat) return;
			const target = chat;
			await api(`/${target.id}`, "DELETE");
			if (storageKey) saveDraft(storageKey, "");
			if (!target.temporary) saveDraft(pdfKey(target.id), "");
			display(null);
			await refresh();
		});
	}

	function branch(through: number) {
		const id = chat?.id;
		if (!id || sending) return;
		void run(async () => {
			display(
				await api<ChatConversation>("", "POST", { branch: { id, through } }),
			);
			inboxQuery = "";
			showArchived = false;
			await refresh("");
		});
	}

	function exportChat() {
		if (!chat) return;
		const { title, messages } = chat;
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
	}

	async function copy(value: string) {
		try {
			await navigator.clipboard.writeText(value);
			feedback = "Copied";
		} catch {
			feedback = "Could not copy this text.";
		}
	}

	function pdfKey(id: string) {
		return `${draftKey("conversation", id)}:pdfs`;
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

	function setPdfDraft(value: DraftPdf[]) {
		pdfDraft = value;
		pdfReview = null;
		if (chat && !chat.temporary && editFrom === null) {
			saveDraft(pdfKey(chat.id), value.length ? JSON.stringify(value) : "");
		}
	}

	function openFiles(page?: ChatDocumentCitation) {
		pdfPreview = page;
		filesOpen = true;
	}

	function reviewPdfs() {
		const id = chat?.id;
		if (!id || !text.trim()) return;
		void run(async () => {
			pdfReview = await api<ChatDocumentReview>(`/${id}/file-review`, "POST", {
				prompt: text,
				files: pdfSelections(pdfDraft),
			});
		});
	}

	function removeReviewedPage(id: string, page: number) {
		if (!pdfReview) return;
		pdfReview.documents = pdfReview.documents
			.map((document) =>
				document.id === id
					? {
							...document,
							pages: document.pages.filter((excerpt) => excerpt.page !== page),
						}
					: document,
			)
			.filter((document) => document.pages.length);
	}

	function redactSelection(id: string, page: number) {
		const excerpt = pdfReview?.documents
			.find((item) => item.id === id)
			?.pages.find((item) => item.page === page);
		const editor = document.getElementById(`pdf-excerpt-${id}-${page}`);
		if (!excerpt || !(editor instanceof HTMLTextAreaElement)) return;
		const { selectionStart, selectionEnd } = editor;
		if (selectionStart === selectionEnd) {
			error = "Select the text you want to redact first.";
			return;
		}
		error = "";
		excerpt.excerpt = `${excerpt.excerpt.slice(0, selectionStart)}[redacted]${excerpt.excerpt.slice(selectionEnd)}`;
	}

	function pendingKey(id: string) {
		return `${draftKey("conversation", id)}:submitted`;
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

	function acknowledge(conversation: ChatConversation) {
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
		if (editFrom === null && text === pending.text) text = "";
	}

	async function reconcile(
		id: string,
		incremental = false,
	): Promise<"ok" | "auth" | "missing" | "error" | "skipped"> {
		if (refreshingId || busy || chat?.id !== id) return "skipped";
		refreshingId = id;
		const original = chat;
		try {
			const following = isFollowingTranscript();
			const wasRunning = original.turn?.status === "running";
			if (incremental && original.turn) {
				const { running } = await api<{
					running: { id: string; reply?: string } | null;
				}>(`/${id}/turns`);
				if (chat !== original) return "skipped";
				if (running && running.id === original.turn.id) {
					if (running.reply !== original.turn.reply) {
						if (running.reply) original.turn.reply = running.reply;
						if (following) await scrollToLatest();
					}
					offline = false;
					refreshError = "";
					return "ok";
				}
			}
			const updated = await api<ChatConversation>(`/${id}`);
			if (chat !== original) return "skipped";
			acknowledge(updated);
			chat = updated;
			offline = false;
			refreshError = "";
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
			if (chat?.id === id) {
				offline = err instanceof TypeError;
				if (!offline) {
					refreshError =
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

	// Turn-scoped SSE stream with automatic reconciliation and fallback polling
	$effect(() => {
		const key = activeStreamKey;
		const hidden = documentHidden;
		const fallback = sseFallback;
		const _reconnect = sseReconnectTick;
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
				liveActive ? 175 : 500,
			);
			return () => clearInterval(timer);
		}
		if (typeof EventSource === "undefined") {
			sseFallback = true;
			return;
		}

		const es = new EventSource(`/api/chat/${id}/turns/stream`);
		activeEventSource = es;
		let closed = false;
		let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

		const handleSnapshot = (event: Event) => {
			if (closed || !(event instanceof MessageEvent)) return;
			try {
				const payload = JSON.parse(String(event.data)) as {
					turn?: { id?: string; status?: string; reply?: string };
				};
				if (
					chat?.id !== id ||
					chat.turn?.id !== payload.turn?.id ||
					chat.turn?.status !== "running"
				) {
					return;
				}
				sseFailures = 0;
				offline = false;
				refreshError = "";
				const nextReply = payload.turn?.reply ?? "";
				if (nextReply !== (chat.turn.reply ?? "")) {
					const following = isFollowingTranscript();
					chat.turn.reply = nextReply;
					if (following) void scrollToLatest();
				}
			} catch {
				closed = true;
				es.close();
				if (activeEventSource === es) activeEventSource = null;
				void reconcile(id);
			}
		};

		const handleDelta = (event: Event) => {
			if (closed || !(event instanceof MessageEvent)) return;
			try {
				const payload = JSON.parse(String(event.data)) as {
					id?: string;
					offset?: number;
					delta?: string;
				};
				if (
					chat?.id !== id ||
					chat.turn?.id !== payload.id ||
					chat.turn?.status !== "running" ||
					typeof payload.delta !== "string" ||
					typeof payload.offset !== "number"
				) {
					return;
				}
				sseFailures = 0;
				offline = false;
				refreshError = "";
				const currentReply = chat.turn.reply ?? "";
				if (currentReply.length !== payload.offset) {
					closed = true;
					es.close();
					if (activeEventSource === es) activeEventSource = null;
					void reconcile(id);
					return;
				}
				const following = isFollowingTranscript();
				chat.turn.reply = currentReply + payload.delta;
				if (following) void scrollToLatest();
			} catch {
				closed = true;
				es.close();
				if (activeEventSource === es) activeEventSource = null;
				void reconcile(id);
			}
		};

		const handleTerminal = (event: Event) => {
			if (closed || !(event instanceof MessageEvent)) return;
			closed = true;
			es.close();
			if (activeEventSource === es) activeEventSource = null;
			try {
				const payload = JSON.parse(String(event.data)) as {
					chat?: ChatConversation;
				};
				if (!payload.chat || chat?.id !== id) return;
				const following = isFollowingTranscript();
				acknowledge(payload.chat);
				chat = payload.chat;
				offline = false;
				refreshError = "";
				sseFallback = false;
				sseFailures = 0;
				if (following) void scrollToLatest();
				if (!payload.chat.temporary) void refresh();
			} catch {
				void reconcile(id);
			}
		};

		es.addEventListener("snapshot", handleSnapshot);
		es.addEventListener("delta", handleDelta);
		es.addEventListener("done", handleTerminal);
		es.addEventListener("stopped", handleTerminal);
		es.addEventListener("failed", handleTerminal);

		es.onerror = () => {
			if (closed) return;
			closed = true;
			es.close();
			if (activeEventSource === es) activeEventSource = null;
			void reconcile(id).then((outcome) => {
				if (outcome === "auth" || outcome === "missing") return;
				if (
					chat?.id !== id ||
					chat.turn?.status !== "running" ||
					document.hidden
				) {
					return;
				}
				const nextFailures = sseFailures + 1;
				sseFailures = nextFailures;
				if (nextFailures >= 2 || navigator.onLine === false) {
					sseFallback = true;
					return;
				}
				reconnectTimer = setTimeout(() => {
					if (
						!document.hidden &&
						chat?.id === id &&
						chat.turn?.status === "running"
					) {
						sseReconnectTick++;
					}
				}, 500 * nextFailures);
			});
		};

		return () => {
			closed = true;
			clearTimeout(reconnectTimer);
			es.removeEventListener("snapshot", handleSnapshot);
			es.removeEventListener("delta", handleDelta);
			es.removeEventListener("done", handleTerminal);
			es.removeEventListener("stopped", handleTerminal);
			es.removeEventListener("failed", handleTerminal);
			es.close();
			if (activeEventSource === es) activeEventSource = null;
		};
	});

	function display(conversation: ChatConversation | null) {
		closeActiveStream();
		sseFallback = false;
		sseFailures = 0;
		speech.stop();
		chat = conversation;
		selectedModel =
			conversation?.turn?.prompt.model ??
			[...(conversation?.messages ?? [])]
				.reverse()
				.find(({ role, model }) => role === "user" && model)?.model ??
			"";
		liveRequest = null;
		showContext = false;
		contextPreview = null;
		reasoning = "";
		editFrom = null;
		previousDraft = null;
		pdfDraft = readPdfDraft(conversation);
		pdfReview = null;
		filesOpen = false;
		pdfPreview = undefined;
		offline = false;
		refreshError = "";
		feedback = "";
		text =
			conversation && !conversation.temporary
				? loadDraft(draftKey("conversation", conversation.id))
				: "";
		if (conversation) acknowledge(conversation);
		attachments = [];
		resetSearch();
		closeHandoff();
		const url = new URL(window.location.href);
		if (conversation && !conversation.temporary)
			url.searchParams.set("c", conversation.id);
		else url.searchParams.delete("c");
		window.history.replaceState(null, "", url);
		void scrollToLatest();
	}

	async function scrollToLatest() {
		await tick();
		scroll?.scrollTo({ top: scroll.scrollHeight });
	}

	async function run(action: () => Promise<void>) {
		if (busy) return;
		busy = true;
		error = "";
		try {
			await action();
		} catch (err) {
			error = err instanceof Error ? err.message : "Chat is unavailable.";
		} finally {
			busy = false;
		}
	}

	onMount(() => {
		const unmountSpeech = speech.mount();
		void run(async () => {
			try {
				await refresh();
				const id = new URL(location.href).searchParams.get("c");
				if (id && conversations.some((item) => item.id === id)) {
					display(await api<ChatConversation>(`/${id}`));
				}
			} finally {
				loading = false;
			}
		});
		const onVisibility = () => {
			documentHidden = document.hidden;
			if (document.hidden) {
				closeActiveStream();
			} else if (chat) {
				sseFailures = 0;
				sseFallback = false;
				void reconcile(chat.id);
			}
		};
		const onPageHide = () => {
			closeActiveStream();
		};
		const recover = () => {
			documentHidden = document.hidden;
			if (chat && !document.hidden) {
				sseFailures = 0;
				sseFallback = false;
				void reconcile(chat.id);
			}
		};
		window.addEventListener("online", recover);
		window.addEventListener("pageshow", recover);
		window.addEventListener("pagehide", onPageHide);
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			closeActiveStream();
			unmountSpeech();
			window.removeEventListener("online", recover);
			window.removeEventListener("pageshow", recover);
			window.removeEventListener("pagehide", onPageHide);
			document.removeEventListener("visibilitychange", onVisibility);
		};
	});

	function create(temporary: boolean) {
		void run(async () => {
			display(await api<ChatConversation>("", "POST", { temporary }));
			inboxQuery = "";
			showArchived = false;
			await refresh("");
		});
	}

	function select(id: string) {
		void run(async () => display(await api<ChatConversation>(`/${id}`)));
	}

	async function attach(event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		const files = [...(input.files ?? [])];
		input.value = "";
		await run(async () => {
			if (
				files.length + attachments.length > 4 ||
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
			attachments = [...attachments, ...selected];
		});
	}

	function resetSearch() {
		showSearch = false;
		searchQuery = "";
		searchResult = null;
		includeSources = false;
	}

	function search(event: SubmitEvent) {
		event.preventDefault();
		const conversation = chat;
		const query = searchQuery.trim();
		if (!conversation || !query) return;
		void run(async () => {
			includeSources = false;
			searchResult = null;
			searchResult = await api<ChatSearchResult>(
				`/${conversation.id}/search`,
				"POST",
				{ query },
			);
		});
	}

	function readSource(index: number) {
		const conversation = chat;
		const result = searchResult;
		if (!conversation || !result) return;
		void run(async () => {
			searchResult = await api<ChatSearchResult>(
				`/${conversation.id}/search/read`,
				"POST",
				{
					searchId: result.id,
					index,
				},
			);
			includeSources = false;
		});
	}

	function prepareHandoff(excerpt: string) {
		void run(async () => {
			const response = await fetch("/api/projects");
			if (!response.ok) throw new Error("Could not load Code projects.");
			const { projects } = (await response.json()) as ProjectsListResponse;
			handoffProjects = projects
				.filter(({ status }) => status === "ready")
				.map(({ slug, title }) => ({ slug, title }));
			handoffProject =
				handoffProjects.length === 1 ? (handoffProjects[0]?.slug ?? "") : "";
			handoffText = excerpt.slice(0, 12_000);
			showHandoff = true;
		});
	}

	function closeHandoff() {
		showHandoff = false;
		handoffText = "";
		handoffProject = "";
		handoffProjects = [];
	}

	function openCode(event: SubmitEvent) {
		event.preventDefault();
		const reviewed = handoffText.trim();
		if (
			!reviewed ||
			!handoffProjects.some(({ slug }) => slug === handoffProject)
		)
			return;
		stageChatHandoff(handoffProject, reviewed);
		navigate(`/p/${encodeURIComponent(handoffProject)}/`);
	}

	function beginEdit(index: number) {
		const message = chat?.messages[index];
		if (!message || index !== lastPrompt || sending) return;
		previousDraft = {
			text,
			attachments,
			pdfs: pdfDraft,
			showSearch,
			searchQuery,
			searchResult,
			includeSources,
		};
		editFrom = index;
		text = message.text;
		pdfDraft = [];
		pdfReview = null;
		resetSearch();
		attachments = [];
		document.getElementById("chat-message")?.focus();
	}

	function endEdit() {
		if (editFrom === null || !previousDraft) return;
		editFrom = null;
		({
			text,
			attachments,
			pdfs: pdfDraft,
			showSearch,
			searchQuery,
			searchResult,
			includeSources,
		} = previousDraft);
		pdfReview = null;
		previousDraft = null;
	}

	function runTurn(
		request: Omit<ChatTurnRequest, "requestId">,
		submitted?: string,
	) {
		const conversation = chat;
		if (!conversation || sending || dictationActive || busy) return;
		speech.stop();
		sseFallback = false;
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
		if (request.voice) liveRequest = requestId;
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
				chat = await api<ChatConversation>(`/${conversation.id}/turns`, "POST", {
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
			acknowledge(chat);
			contextPreview = null;
			if (editFrom !== null) {
				endEdit();
			} else if (submitted !== undefined) {
				text = "";
				attachments = [];
				setPdfDraft([]);
				resetSearch();
			}
			await scrollToLatest();
			if (!chat.turn && !chat.temporary) await refresh();
		}).finally(() => {
			if (!accepted && chat?.id === conversation.id) {
				void reconcile(conversation.id);
			}
		});
	}

	function modelOptions() {
		const model = selectedModel || modelChoice?.id;
		return {
			...(model && { model }),
			...(supportsReasoning && reasoning && { reasoning }),
		};
	}

	async function sendSpoken(prompt: string) {
		const current = chat;
		if (!current || !liveActive) return;
		if (busy || sending || editFrom !== null) {
			appendDictation(current.id, prompt);
			feedback = "Voice text added to the draft.";
			return;
		}
		await runTurn({ text: prompt, voice: true, ...modelOptions() });
	}

	async function interruptSpoken(requestId: string, played: number) {
		const id = chat?.id;
		if (!id || requestId !== liveRequest) return;
		const result = await api<ChatConversation>(
			`/${id}/voice/interrupt`,
			"POST",
			{ requestId, played },
		);
		if (chat?.id === id && liveRequest === requestId) chat = result;
	}

	function stop() {
		const current = chat;
		if (!current?.turn || !sending) return;
		if (liveActive && current.turn.id === liveRequest) {
			void liveVoice?.interrupt().catch(() => {
				error = "Could not stop the voice reply.";
			});
			return;
		}
		void run(async () => {
			chat = await api<ChatConversation>(`/${current.id}/turns/stop`, "POST", {
				requestId: current.turn?.id,
			});
			if (!chat.temporary) await refresh();
		});
	}

	function appendDictation(id: string, transcript: string) {
		if (chat?.id !== id) return false;
		const separator = text && !/\s$/.test(text) ? " " : "";
		const updated = `${text}${separator}${transcript}`;
		if (updated.length > 24_000) return false;
		text = updated;
		pdfReview = null;
		if (storageKey && editFrom === null) saveDraft(storageKey, text);
		return true;
	}

	async function send(event: SubmitEvent) {
		event.preventDefault();
		const conversation = chat;
		const prompt = text.trim();
		if (
			!conversation ||
			!prompt ||
			busy ||
			(sending && !liveActive) ||
			showHandoff ||
			dictationActive ||
			filesBusy
		) {
			return;
		}
		let documentApproval: ChatTurnRequest["documentApproval"];
		if (pdfDraft.length) {
			if (!pdfReview) {
				error = "Review the PDF excerpts before sending.";
				return;
			}
			const documents = pdfReview.documents
				.map(({ id, pages }) => ({
					id,
					pages: pages
						.filter(({ excerpt }) => excerpt.trim())
						.map(({ page, excerpt }) => ({ page, excerpt })),
				}))
				.filter(({ pages }) => pages.length);
			if (!documents.length) {
				error =
					"Keep an excerpt in the review or detach the PDFs before sending.";
				return;
			}
			documentApproval = { reviewId: pdfReview.reviewId, documents };
		}
		const submission = {
			...(documentApproval && { documentApproval }),
			text: prompt,
			...(attachments.length ? { attachments } : {}),
			...(includeSources && searchResult && { searchId: searchResult.id }),
		};
		if (liveActive) {
			try {
				await liveVoice?.interrupt();
			} catch {
				error = "Could not clear the previous voice reply.";
				return;
			}
			if (chat?.id !== conversation.id) return;
		}
		void runTurn(
			{
				...submission,
				...modelOptions(),
				...(liveActive && { voice: true as const }),
				...(editFrom !== null && { editFrom }),
			},
			editFrom === null ? text : undefined,
		);
	}
</script>

<div class="flex h-dvh min-h-0 flex-col bg-bg text-text">
	<ChatHeaderBar
		{enabled}
		{chat}
		{busy}
		{sending}
		{drawerOpen}
		{contextEnabled}
		{showContext}
		{filesEnabled}
		onToggleDrawer={() => (drawerOpen = !drawerOpen)}
		onToggleContext={() => (showContext = !showContext)}
		onOpenFiles={() => openFiles()}
		onUpdateMetadata={updateMetadata}
		onExport={exportChat}
		onDelete={deleteCurrentChat}
	/>

	{#if loading}
		<p class="m-6 text-text-muted">Opening Chat…</p>
	{:else if !enabled}
		<main class="m-6 max-w-xl">
			<h1 class="mb-2 text-xl font-semibold">Chat</h1>
			<p class="text-text-muted">
				{error ||
					"Chat is not configured. Configure a Chat model backend in the server environment."}
			</p>
		</main>
	{:else}
		<div class="flex min-h-0 flex-1 overflow-hidden">
			<ChatInboxDrawer
				open={drawerOpen}
				{busy}
				activeId={chat?.id}
				conversations={visibleInbox}
				bind:inboxQuery
				{appliedInboxQuery}
				{showArchived}
				onClose={() => (drawerOpen = false)}
				onCreate={create}
				onSelect={select}
				onSearch={searchInbox}
				onClearSearch={clearInboxSearch}
				onToggleArchived={() => (showArchived = !showArchived)}
			/>

			<main class="flex min-h-0 min-w-0 flex-1 flex-col">
				{#if chat}
					{#if showContext && contextEnabled}
						<section
							aria-label="Conversation context"
							class="max-h-[30dvh] space-y-3 overflow-auto border-b border-border bg-bg-surface px-4 py-3 text-xs"
						>
							<p class="text-text-muted">
								Conduit recalls relevant messages in this chat. Pin a message to carry it forward, or exclude it from future replies. Excluding a prompt also omits its immediate reply.
							</p>
							<button
								type="button"
								class="underline disabled:opacity-50"
								disabled={busy || sending || !text.trim()}
								onclick={previewContext}
							>
								Preview context for draft
							</button>
							{#if contextPreview?.draft === text.trim()}
								<p class="text-text-muted">
									This previews conversation history. Approved attachments may change how much history fits.
								</p>
								{#if contextPreview.entries.length}
									<ul class="space-y-1">
										{#each contextPreview.entries as entry (entry.index)}
											<li>
												<button
													type="button"
													class="text-left underline"
													onclick={() => jumpToMessage(entry.index)}
												>
													{entry.kind} · {entry.text.slice(0, 180)}
												</button>
											</li>
										{/each}
									</ul>
								{:else}
									<p>No earlier messages selected.</p>
								{/if}
							{/if}
							{#if chat.pinnedContext?.length}
								<h2 class="font-medium">Pinned for future replies</h2>
								<ul class="space-y-1">
									{#each chat.pinnedContext as index (index)}
										<li>
											<button
												type="button"
												class="underline"
												onclick={() => jumpToMessage(index)}
											>
												{chat.messages[index]?.text.slice(0, 100)}
											</button>
										</li>
									{/each}
								</ul>
							{/if}
							{#if chat.lastContext?.entries.length}
								<h2 class="font-medium">Used for the last reply</h2>
								<ul class="space-y-1">
									{#each chat.lastContext.entries as { index, kind } (index)}
										<li>
											<button
												type="button"
												class="text-left underline"
												onclick={() => jumpToMessage(index)}
											>
												{kind} · {chat.messages[index]?.text.slice(0, 100)}
											</button>
										</li>
									{/each}
								</ul>
							{:else}
								<p class="text-text-muted">
									No earlier messages were used for the last reply.
								</p>
							{/if}
							{#if chat.excludedContext?.length}
								<h2 class="font-medium">Excluded from future replies</h2>
								<ul class="space-y-1">
									{#each chat.excludedContext as index (index)}
										<li class="flex flex-wrap gap-2">
											<button
												type="button"
												class="underline"
												onclick={() => jumpToMessage(index)}
											>
												{chat.messages[index]?.text.slice(0, 100)}
											</button>
											<button
												type="button"
												class="underline"
												disabled={busy || sending}
												onclick={() => changeContext(index, "restore")}
											>
												Restore to context
											</button>
										</li>
									{/each}
								</ul>
							{/if}
						</section>
					{/if}

					<div
						bind:this={scroll}
						class="min-h-0 flex-1 overflow-auto px-4 py-5"
						role="log"
						aria-label="Messages"
					>
						<div class="mx-auto max-w-2xl space-y-5">
							{#each visibleMessages as message, index}
								<div
									id={`chat-source-${index}`}
									tabindex="-1"
									class="break-words rounded-2xl px-4 py-3 text-sm"
									class:bg-bg-alt={message.role === "user"}
								>
									<span class="mb-1 block text-xs font-medium text-text-muted">
										{message.role === "user"
											? "You"
											: (models.find(({ id }) => id === message.model)?.label ??
												message.model ??
												"Cyber v1")}
									</span>
									{#if message.role === "assistant"}
										<div class="md-content overflow-x-auto text-sm leading-relaxed">
											{@html renderMarkdown(message.text, chatMarkdown)}
										</div>
									{:else}
										<p class="whitespace-pre-wrap">{message.text}</p>
									{/if}
									{#if message.interrupted}
										<span class="mt-1 block text-xs text-text-muted">
											Interrupted during playback
										</span>
									{/if}
									{#each message.attachments ?? [] as file}
										<span class="mt-1 block text-xs text-text-muted">
											Attachment · {file.name}
										</span>
									{/each}
									{#if filesEnabled}
										{#each message.documents ?? [] as file}
											<button
												type="button"
												class="mt-2 me-2 rounded-lg border border-border px-2 py-1 text-xs underline"
												onclick={() =>
													openFiles({
														id: file.id,
														name: file.name,
														page: file.pages[0]?.page ?? 1,
														excerpt: "",
													})}
											>
												{file.name}
											</button>
										{/each}
										{#each message.fileCitations ?? [] as citation}
											<button
												type="button"
												class="mt-2 me-2 rounded-lg border border-border px-2 py-1 text-xs underline"
												onclick={() => openFiles(citation)}
											>
												{citation.name} · p. {citation.page}
											</button>
										{/each}
									{/if}
									{#if message.sourceContext}
										<ol
											class="mt-2 space-y-1 text-xs text-text-muted"
											aria-label="Web sources"
										>
											{#each message.sourceContext.sources as source, sourceIndex}
												<li>
													[{sourceIndex + 1}]
													<a
														class="underline"
														href={source.url}
														target="_blank"
														rel="noreferrer noopener"
														title="Opens in your regular browser"
													>
														{source.title || new URL(source.url).hostname}
													</a>
												</li>
											{/each}
										</ol>
									{/if}
									<div class="mt-2 flex flex-wrap gap-3 text-xs text-text-muted">
										<button
											type="button"
											class="underline hover:text-text"
											onclick={() => copy(message.text)}
										>
											Copy
										</button>
										{#if contextEnabled && showContext && index >= (chat.contextStart ?? 0) && !message.documents?.length && !message.attachments?.length && !message.sourceContext && !message.fileCitations?.length && !(message.role === "assistant" && (chat.messages[index - 1]?.documents?.length || chat.messages[index - 1]?.attachments?.length || chat.messages[index - 1]?.sourceContext))}
											{#if chat.excludedContext?.includes(index)}
												<button
													type="button"
													class="underline hover:text-text"
													disabled={busy || sending}
													onclick={() => changeContext(index, "restore")}
												>
													Restore to context
												</button>
											{:else}
												<button
													type="button"
													class="underline hover:text-text"
													disabled={busy || sending}
													onclick={() =>
														changeContext(
															index,
															chat?.pinnedContext?.includes(index)
																? "unpin"
																: "pin",
														)}
												>
													{chat.pinnedContext?.includes(index)
														? "Unpin from context"
														: "Pin to context"}
												</button>
												<button
													type="button"
													class="underline hover:text-text"
													disabled={busy || sending}
													onclick={() => changeContext(index, "exclude")}
												>
													Exclude from context
												</button>
											{/if}
										{/if}
										<button
											type="button"
											class="underline hover:text-text"
											disabled={busy || sending}
											onclick={() => prepareHandoff(message.text)}
										>
											Continue in Code
										</button>
										{#if index === lastPrompt && message.role === "user"}
											<button
												type="button"
												class="underline hover:text-text"
												disabled={busy ||
													sending ||
													editFrom !== null ||
													dictationActive}
												onclick={() => beginEdit(index)}
											>
												Edit prompt
											</button>
										{/if}
										{#if message.role === "assistant" && speech.state.available}
											{#if speech.state.index === index}
												<button
													type="button"
													class="underline hover:text-text"
													onclick={speech.togglePause}
												>
													{speech.state.paused
														? "Resume playback"
														: "Pause playback"}
												</button>
												<button
													type="button"
													class="underline hover:text-text"
													onclick={speech.stop}
												>
													Stop playback
												</button>
											{:else}
												<button
													type="button"
													class="underline hover:text-text"
													disabled={dictationActive || liveActive}
													onclick={() =>
														speech.play(
															index,
															renderMarkdown(message.text, chatMarkdown),
														)}
												>
													Read aloud
												</button>
											{/if}
										{/if}
										{#if message.role === "assistant"}
											{#if index === visibleMessages.length - 1 && lastPrompt >= (chat.contextStart ?? 0)}
												<button
													type="button"
													class="underline hover:text-text"
													disabled={busy ||
														sending ||
														editFrom !== null ||
														dictationActive}
													onclick={() => runTurn({ regenerate: true })}
												>
													Regenerate
												</button>
											{/if}
											{#if !chat.temporary}
												<button
													type="button"
													class="underline hover:text-text"
													disabled={busy || sending}
													onclick={() => branch(index + 1)}
												>
													Branch from reply
												</button>
											{/if}
										{/if}
									</div>
								</div>
							{/each}

							{#if chat.turn}
								<div class="rounded-2xl bg-bg-alt px-4 py-3 text-sm">
									<span class="mb-1 block text-xs font-medium text-text-muted">
										{chat.turn.replaceFrom === undefined
											? "You"
											: "Revised turn"}
									</span>
									<p class="whitespace-pre-wrap break-words">
										{chat.turn.prompt.text}
									</p>
								</div>
								<div class="space-y-2 px-4 py-3 text-sm">
									{#if chat.turn.reply}
										<div class="md-content overflow-x-auto leading-relaxed">
											{@html renderMarkdown(chat.turn.reply, chatMarkdown)}
										</div>
									{/if}
									{#if sending}
										<span class="text-text-muted">
											{offline
												? "Reconnecting…"
												: !chat.turn.reply
													? chat.turn.prompt.reasoning === "high"
														? "Thinking…"
														: "Waiting for the model…"
													: "Receiving reply…"}
										</span>
										{#if liveActive}
											<button
												type="button"
												class="ms-2 underline"
												disabled={busy}
												onclick={stop}
											>
												Stop
											</button>
										{/if}
									{:else}
										<span>{chat.turn.error ?? "Reply stopped."}</span>
										<button
											type="button"
											class="ms-2 underline"
											disabled={busy || editFrom !== null}
											onclick={() => runTurn({ retry: true })}
										>
											Retry reply
										</button>
									{/if}
								</div>
							{:else if busy}
								<p class="text-sm text-text-muted">Working…</p>
							{/if}
						</div>
					</div>

					{#if showHandoff}
						<form
							class="mx-auto max-h-[40dvh] w-full max-w-[760px] space-y-2 overflow-auto border-t border-border bg-bg-surface p-4 text-sm"
							aria-label="Continue in Code"
							onsubmit={openCode}
						>
							<label class="block font-medium" for="handoff-excerpt">
								Review text for Code
							</label>
							<p class="text-xs text-text-muted">
								Only the text below becomes a saved Code draft. You decide when to send it.
							</p>
							<textarea
								id="handoff-excerpt"
								rows="3"
								maxlength="12000"
								bind:value={handoffText}
								class="w-full rounded-xl border border-border bg-bg p-2.5 text-[16px] md:text-[14px] leading-[1.45]"
							></textarea>
							<div class="flex flex-wrap items-center gap-2">
								<label for="handoff-project" class="sr-only">Code project</label>
								<select
									id="handoff-project"
									bind:value={handoffProject}
									class="min-h-[40px] min-w-0 rounded-xl border border-border bg-bg px-2.5 py-2 text-[16px] md:text-[14px]"
								>
									<option value="">
										{handoffProjects.length
											? "Choose Code project"
											: "No ready Code projects"}
									</option>
									{#each handoffProjects as project (project.slug)}
										<option value={project.slug}>
											{project.title || project.slug}
										</option>
									{/each}
								</select>
								<button
									type="submit"
									class="min-h-[40px] rounded-xl bg-accent px-3 py-2 font-medium text-bg disabled:opacity-50"
									disabled={!handoffText.trim() || !handoffProject}
								>
									Open Code project
								</button>
								<button
									type="button"
									class="underline text-text-muted hover:text-text"
									onclick={closeHandoff}
								>
									Cancel
								</button>
							</div>
						</form>
					{:else if showSearch}
						<section
							class="mx-auto max-h-[35dvh] w-full max-w-[760px] space-y-3 overflow-auto border-t border-border bg-bg-surface p-4 text-sm"
							aria-label="Private web search"
						>
							<p role="status" class="text-xs text-text-muted">
								{researchExit === "verified"
									? "Mullvad exit verified"
									: researchExit === "checking"
										? "Checking Mullvad…"
										: "Mullvad unavailable. Search will only run if the tunnel verifies."}
							</p>
							<form class="space-y-2" onsubmit={search}>
								<label class="block font-medium" for="search-query">
									Review your web query
								</label>
								<p class="text-xs text-text-muted">
									The search provider receives this query through Mullvad. Search starts when you select Run search.
								</p>
								<div class="flex flex-wrap gap-2">
									<input
										id="search-query"
										class="min-w-0 flex-1 rounded-xl border border-border bg-bg p-2.5 text-[16px] md:text-[14px]"
										bind:value={searchQuery}
										maxlength="400"
										disabled={busy}
										oninput={() => {
											searchResult = null;
											includeSources = false;
										}}
									/>
									<button
										type="submit"
										class="min-h-[40px] rounded-xl bg-accent px-3 py-2 font-medium text-bg disabled:opacity-50"
										disabled={busy || !searchQuery.trim()}
									>
										Run search
									</button>
									<button
										type="button"
										disabled={busy}
										class="underline text-text-muted hover:text-text"
										onclick={resetSearch}
									>
										Close
									</button>
								</div>
							</form>
							{#if searchResult}
								{#if searchResult.sources.length === 0}
									<p class="text-text-muted">No sources found for this query.</p>
								{:else}
									<ol class="space-y-3">
										{#each searchResult.sources as source, sourceIndex}
											<li>
												<p class="font-medium">
													[{sourceIndex + 1}]
													{source.title || new URL(source.url).hostname}
												</p>
												<p class="text-xs text-text-muted">
													{new URL(source.url).hostname}
												</p>
												<p class="break-words">{source.snippet}</p>
												{#if source.excerpt}
													<details>
														<summary class="cursor-pointer underline">
															Page excerpt
														</summary>
														<p class="break-words">{source.excerpt}</p>
													</details>
												{:else}
													<button
														type="button"
														class="text-xs underline"
														disabled={busy}
														onclick={() => readSource(sourceIndex)}
													>
														Read excerpt through Mullvad
													</button>
												{/if}
											</li>
										{/each}
									</ol>
									<label class="flex items-start gap-2">
										<input
											type="checkbox"
											bind:checked={includeSources}
											disabled={busy}
										/>
										<span>
											Send these sources and excerpts to NodeCode with my next message
										</span>
									</label>
								{/if}
							{/if}
						</section>
					{/if}

					<ChatComposer
						{chat}
						bind:text
						{attachments}
						{pdfDraft}
						{pdfReview}
						{models}
						bind:selectedModel
						{modelChoice}
						{supportsReasoning}
						bind:reasoning
						{filesEnabled}
						{searchEnabled}
						{showSearch}
						{liveEnabled}
						bind:liveActive
						{liveRequest}
						bind:liveVoice
						bind:dictationActive
						{editFrom}
						{busy}
						{sending}
						{showHandoff}
						{filesBusy}
						onInputChange={(value) => {
							pdfReview = null;
							if (storageKey && editFrom === null) saveDraft(storageKey, value);
						}}
						onSend={send}
						onStop={stop}
						onEndEdit={endEdit}
						onAttach={attach}
						onRemoveAttachment={(index) =>
							(attachments = attachments.filter((_, i) => i !== index))}
						onOpenFiles={openFiles}
						onUpdatePdfDraft={setPdfDraft}
						onReviewPdfs={reviewPdfs}
						onClosePdfReview={() => (pdfReview = null)}
						onRedactSelection={redactSelection}
						onRemoveReviewedPage={removeReviewedPage}
						onToggleSearch={() => {
							if (showSearch) resetSearch();
							else showSearch = true;
						}}
						onSpeechStop={speech.stop}
						onDictationTranscript={appendDictation}
						onSpokenTranscript={sendSpoken}
						onSpokenInterrupt={interruptSpoken}
					/>
				{:else}
					<div class="grid flex-1 place-content-center p-6 text-center">
						<h1 class="text-xl font-semibold">What can I help with?</h1>
						<p class="mt-2 text-sm text-text-muted">
							Start a conversation or pick one from your inbox.
						</p>
						<div class="mt-5 flex flex-col gap-2.5 md:hidden">
							<button
								type="button"
								class="min-h-[44px] rounded-xl bg-accent px-4 py-2.5 text-sm font-medium text-bg disabled:opacity-50"
								disabled={busy}
								onclick={() => create(false)}
							>
								New chat
							</button>
							<button
								type="button"
								class="min-h-[44px] rounded-xl border border-border bg-bg-surface px-4 py-2.5 text-sm text-text disabled:opacity-50"
								disabled={busy}
								onclick={() => create(true)}
							>
								Temporary chat
							</button>
							<button
								type="button"
								class="min-h-[44px] rounded-xl px-4 py-2.5 text-sm text-text-muted underline"
								onclick={() => (drawerOpen = true)}
							>
								Browse conversations
							</button>
						</div>
					</div>
				{/if}

				<span class="sr-only" role="status">{feedback}</span>
				{#if speech.state.error}
					<p class="px-4 pb-3 text-sm text-error" role="alert">
						{speech.state.error}
					</p>
				{/if}
				{#if error || refreshError}
					<p class="px-4 pb-3 text-sm text-error" role="alert">
						{error || refreshError}
					</p>
				{/if}
			</main>
		</div>
	{/if}
</div>

{#if filesOpen}
	<ChatFilesPanel
		chatId={chat?.id}
		temporary={chat?.temporary ?? false}
		{ocrEnabled}
		selected={pdfDraft}
		initialPage={pdfPreview}
		onChange={setPdfDraft}
		onClose={() => (filesOpen = false)}
		onBusy={(active) => (filesBusy = active)}
		onDeleted={() => {
			if (chat) void reconcile(chat.id);
		}}
	/>
{/if}
