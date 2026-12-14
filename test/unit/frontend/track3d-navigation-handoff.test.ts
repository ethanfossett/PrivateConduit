// @vitest-environment jsdom
// ─── Track 3D: Navigation, Code ↔ Chat Handoff, Message UX & Add Project ─────

import type { IncomingMessage, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// In the "unit" vitest project (which lacks resolve.conditions: ["browser"]),
// .svelte files still compile for client DOM, so redirect "svelte" to its client
// entrypoint so @testing-library/svelte mount()/unmount() run cleanly in jsdom.
vi.mock("svelte", async () => {
	const req = createRequire(import.meta.url);
	const svelteDir = dirname(req.resolve("svelte/package.json"));
	const clientEntry = pathToFileURL(
		join(svelteDir, "src", "index-client.js"),
	).href;
	return await import(/* @vite-ignore */ clientEntry);
});

import { cleanup, fireEvent, render } from "@testing-library/svelte";

const localStorageMock = vi.hoisted(() => {
	let store: Record<string, string> = {};
	const mock = {
		getItem: vi.fn((key: string) => store[key] ?? null),
		setItem: vi.fn((key: string, value: string) => {
			store[key] = value;
		}),
		removeItem: vi.fn((key: string) => {
			delete store[key];
		}),
		clear: vi.fn(() => {
			store = {};
		}),
		get length() {
			return Object.keys(store).length;
		},
		key: vi.fn((_: number) => null),
	};
	Object.defineProperty(globalThis, "localStorage", {
		value: mock,
		writable: true,
		configurable: true,
	});
	return mock;
});

const copyToClipboardMock = vi.hoisted(() => vi.fn());

vi.mock("../../../src/lib/frontend/utils/clipboard.js", () => ({
	copyToClipboard: copyToClipboardMock,
}));

vi.mock("../../../src/lib/frontend/utils/highlighter.js", () => ({
	loadHighlighter: vi.fn().mockResolvedValue({
		highlightElement: vi.fn(),
	}),
}));

vi.mock("../../../src/lib/frontend/utils/table-scroll.js", () => ({
	initTableScrollShadows: vi.fn(() => ({ destroy: vi.fn() })),
}));

import AssistantMessage from "../../../src/lib/frontend/components/chat/AssistantMessage.svelte";
import ChatHeaderBar from "../../../src/lib/frontend/components/chat/ChatHeaderBar.svelte";
import UserMessage from "../../../src/lib/frontend/components/chat/UserMessage.svelte";
import Header from "../../../src/lib/frontend/components/layout/Header.svelte";
import DashboardPage from "../../../src/lib/frontend/pages/DashboardPage.svelte";
import {
	clearCodeToChatHandoff,
	codeToChatHandoff,
	consumeCodeToChatHandoff,
	stageCodeToChatHandoff,
} from "../../../src/lib/frontend/stores/chat-handoff.svelte.js";
import { createConversationController } from "../../../src/lib/frontend/stores/conversation.svelte.js";
import { discoveryState } from "../../../src/lib/frontend/stores/discovery.svelte.js";
import {
	clearLastCodeRoute,
	getLastCodeRoute,
	isValidCodeProjectRoute,
	LAST_CODE_ROUTE_KEY,
	navigate,
	replaceRoute,
	routerState,
	setLastCodeRoute,
	syncSlugState,
} from "../../../src/lib/frontend/stores/router.svelte.js";
import { uiState } from "../../../src/lib/frontend/stores/ui.svelte.js";
import type { ChatApiClient } from "../../../src/lib/frontend/utils/chat-api.js";
import { draftKey, loadDraft } from "../../../src/lib/frontend/utils/drafts.js";
import { handleProjectApiRoutes } from "../../../src/lib/server/routes/projects.js";

function createMockReq(
	method: string,
	body?: string,
	headers: Record<string, string> = {},
): IncomingMessage {
	const stream = new Readable({
		read() {
			if (body !== undefined) {
				this.push(Buffer.from(body, "utf-8"));
			}
			this.push(null);
		},
	});
	return Object.assign(stream, {
		method,
		url: "/api/projects",
		headers,
	}) as unknown as IncomingMessage;
}

function createMockRes() {
	let statusCode = 0;
	let headers: Record<string, string> = {};
	let body = "";
	const res = {
		writeHead(code: number, hdrs?: Record<string, string>) {
			statusCode = code;
			if (hdrs) headers = { ...headers, ...hdrs };
			return res;
		},
		end(chunk?: string | Buffer) {
			if (chunk) body += chunk.toString();
			return res;
		},
		setHeader(name: string, value: string) {
			headers[name] = value;
		},
	} as unknown as ServerResponse;
	return {
		res,
		get statusCode() {
			return statusCode;
		},
		get headers() {
			return headers;
		},
		get body() {
			return body;
		},
		json<T = unknown>(): T {
			return JSON.parse(body) as T;
		},
	};
}

beforeEach(() => {
	localStorageMock.clear();
	vi.clearAllMocks();
	clearCodeToChatHandoff();
	clearLastCodeRoute();
	window.history.replaceState(null, "", "/");
	routerState.path = "/";
	syncSlugState("/");
	discoveryState.providers = [];
	discoveryState.currentModelId = "";
	uiState.lightboxSrc = null;
	// JSDOM does not provide matchMedia by default
	Object.defineProperty(window, "matchMedia", {
		writable: true,
		configurable: true,
		value: vi.fn().mockReturnValue({
			matches: false,
			media: "",
			onchange: null,
			addListener: vi.fn(),
			removeListener: vi.fn(),
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			dispatchEvent: vi.fn(),
		}),
	});
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	// Re-attach localStorage mock after unstubAllGlobals
	Object.defineProperty(globalThis, "localStorage", {
		value: localStorageMock,
		writable: true,
		configurable: true,
	});
	clearCodeToChatHandoff();
});

// ─── 1. conduit.lastCodeRoute Persistence ────────────────────────────────────

describe("conduit.lastCodeRoute persistence", () => {
	it("validates only /p/:slug and /p/:slug/s/:sessionId routes", () => {
		expect(isValidCodeProjectRoute("/p/my-app")).toBe(true);
		expect(isValidCodeProjectRoute("/p/my-app/")).toBe(true);
		expect(isValidCodeProjectRoute("/p/my-app/s/ses_123")).toBe(true);
		expect(isValidCodeProjectRoute("/p/my-app/s/ses_123/")).toBe(true);

		expect(isValidCodeProjectRoute("/")).toBe(false);
		expect(isValidCodeProjectRoute("/chat")).toBe(false);
		expect(isValidCodeProjectRoute("/auth")).toBe(false);
		expect(isValidCodeProjectRoute("/p/")).toBe(false);
		expect(isValidCodeProjectRoute("/p/my-app/extra/path")).toBe(false);
		expect(isValidCodeProjectRoute("/p/my-app?foo=bar")).toBe(false);
		expect(isValidCodeProjectRoute("/p/my-app#hash")).toBe(false);
		expect(isValidCodeProjectRoute("https://evil.example/p/app")).toBe(false);
	});

	it("persists valid code routes, ignores invalid ones, and falls back to '/'", () => {
		expect(getLastCodeRoute()).toBe("/");

		setLastCodeRoute("/chat");
		expect(localStorageMock.getItem(LAST_CODE_ROUTE_KEY)).toBeNull();
		expect(getLastCodeRoute()).toBe("/");

		setLastCodeRoute("/p/alpha/s/ses_1");
		expect(localStorageMock.getItem(LAST_CODE_ROUTE_KEY)).toBe(
			"/p/alpha/s/ses_1",
		);
		expect(getLastCodeRoute()).toBe("/p/alpha/s/ses_1");

		// Corrupt storage value falls back cleanly to "/"
		localStorageMock.setItem(LAST_CODE_ROUTE_KEY, "//evil.com");
		expect(getLastCodeRoute()).toBe("/");

		setLastCodeRoute("/p/alpha/");
		clearLastCodeRoute();
		expect(getLastCodeRoute()).toBe("/");
	});

	it("auto-persists on navigate(), replaceRoute(), and popstate", () => {
		navigate("/p/demo/");
		expect(getLastCodeRoute()).toBe("/p/demo/");

		replaceRoute("/p/demo/s/ses_42");
		expect(getLastCodeRoute()).toBe("/p/demo/s/ses_42");

		// Navigating to /chat must NOT overwrite lastCodeRoute
		navigate("/chat");
		expect(getLastCodeRoute()).toBe("/p/demo/s/ses_42");

		// Browser popstate back to another project session updates it
		window.history.replaceState(null, "", "/p/other/s/ses_99");
		window.dispatchEvent(new PopStateEvent("popstate"));
		expect(getLastCodeRoute()).toBe("/p/other/s/ses_99");
	});
});

// ─── 2. Code → Chat Handoff Store & Conversation Controller Mount ────────────

describe("Code → Chat handoff", () => {
	it("stages, truncates to 12,000 chars, consumes once, and expires after 10 minutes", () => {
		vi.useFakeTimers();

		// Empty / whitespace-only is ignored
		stageCodeToChatHandoff("   \n\t  ");
		expect(codeToChatHandoff.pending).toBeNull();
		expect(consumeCodeToChatHandoff()).toBeNull();

		// Trims and caps at 12,000 chars
		const oversized = `  ${"x".repeat(15_000)}  `;
		stageCodeToChatHandoff(oversized, {
			sourceProject: "conduit",
			sourceSessionId: "ses_abc",
		});
		expect(codeToChatHandoff.pending?.text.length).toBe(12_000);
		expect(codeToChatHandoff.pending?.sourceProject).toBe("conduit");
		expect(codeToChatHandoff.pending?.sourceSessionId).toBe("ses_abc");

		// Consuming clears pending state so it is never duplicated
		const consumed = consumeCodeToChatHandoff();
		expect(consumed?.text.length).toBe(12_000);
		expect(codeToChatHandoff.pending).toBeNull();
		expect(consumeCodeToChatHandoff()).toBeNull();

		// Expires automatically after 10 minutes
		stageCodeToChatHandoff("Investigate this stack trace");
		expect(codeToChatHandoff.pending).not.toBeNull();
		vi.advanceTimersByTime(10 * 60_000);
		expect(codeToChatHandoff.pending).toBeNull();
	});

	it("loads staged Code excerpt into a new Chat draft on mount() without auto-sending", async () => {
		const startTurnSpy = vi.fn();
		const createdConversation = {
			id: "chat_new_1",
			title: "New chat",
			updatedAt: Date.now(),
			temporary: false,
			messages: [],
		};
		const mockApi: Partial<ChatApiClient> = {
			bootstrap: vi.fn().mockResolvedValue({
				enabled: true,
				searchEnabled: false,
				conversations: [],
			}),
			createConversation: vi.fn().mockResolvedValue(createdConversation),
			startTurn: startTurnSpy,
		};

		stageCodeToChatHandoff("From Code (my-repo):\n\nCheck race condition", {
			sourceProject: "my-repo",
			sourceSessionId: "ses_7",
		});

		const controller = createConversationController({
			api: mockApi as ChatApiClient,
			navigateFn: vi.fn(),
		});
		const unmount = controller.mount();

		await vi.waitFor(() => {
			expect(controller.state.loading).toBe(false);
		});

		expect(mockApi.createConversation).toHaveBeenCalledWith({
			temporary: false,
		});
		expect(controller.state.chat?.id).toBe("chat_new_1");
		expect(controller.state.text).toBe(
			"From Code (my-repo):\n\nCheck race condition",
		);
		expect(loadDraft(draftKey("conversation", "chat_new_1"))).toBe(
			"From Code (my-repo):\n\nCheck race condition",
		);
		expect(controller.state.feedback).toBe(
			"Code excerpt loaded into draft. Review before sending.",
		);
		expect(controller.state.conversations[0]?.id).toBe("chat_new_1");
		expect(startTurnSpy).not.toHaveBeenCalled();
		expect(codeToChatHandoff.pending).toBeNull();

		unmount();
	});
});

// ─── 3. POST /api/projects Backend Route ─────────────────────────────────────

describe("POST /api/projects", () => {
	const baseDeps = {
		staticDir: "/tmp",
		getProjects: () => [],
		hasPin: () => false,
		checkAuth: () => true,
	};

	it("creates a project and returns 201 with serialized payload", async () => {
		const addProject = vi.fn().mockResolvedValue({
			slug: "my-repo",
			directory: "/home/user/Projects/my-repo",
			title: "my-repo",
			status: "ready" as const,
			sessions: 0,
			clients: 0,
			isProcessing: false,
		});
		const req = createMockReq(
			"POST",
			JSON.stringify({ directory: "  ~/Projects/my-repo  " }),
		);
		const mockRes = createMockRes();

		const handled = await handleProjectApiRoutes(
			"/api/projects",
			req,
			mockRes.res,
			{ ...baseDeps, addProject },
		);

		expect(handled).toBe(true);
		expect(addProject).toHaveBeenCalledWith("~/Projects/my-repo");
		expect(mockRes.statusCode).toBe(201);
		expect(mockRes.json()).toEqual({
			project: {
				slug: "my-repo",
				path: "/home/user/Projects/my-repo",
				title: "my-repo",
				status: "ready",
				sessions: 0,
				clients: 0,
				isProcessing: false,
			},
		});
	});

	it("returns 400 INVALID_PROJECT when addProject rejects blocked/containment path", async () => {
		const addProject = vi
			.fn()
			.mockRejectedValue(new Error("Project directory is blocked: /etc"));
		const req = createMockReq("POST", JSON.stringify({ directory: "/etc" }));
		const mockRes = createMockRes();

		await handleProjectApiRoutes("/api/projects", req, mockRes.res, {
			...baseDeps,
			addProject,
		});

		expect(mockRes.statusCode).toBe(400);
		expect(mockRes.json()).toEqual({
			error: {
				code: "INVALID_PROJECT",
				message: "Project directory is blocked: /etc",
			},
		});
	});

	it("returns 400 INVALID_PROJECT for missing/empty directory or invalid JSON", async () => {
		const addProject = vi.fn();

		const emptyReq = createMockReq("POST", JSON.stringify({ directory: "  " }));
		const emptyRes = createMockRes();
		await handleProjectApiRoutes("/api/projects", emptyReq, emptyRes.res, {
			...baseDeps,
			addProject,
		});
		expect(emptyRes.statusCode).toBe(400);
		expect(addProject).not.toHaveBeenCalled();

		const badJsonReq = createMockReq("POST", "{not-json");
		const badJsonRes = createMockRes();
		await handleProjectApiRoutes("/api/projects", badJsonReq, badJsonRes.res, {
			...baseDeps,
			addProject,
		});
		expect(badJsonRes.statusCode).toBe(400);
	});

	it("returns 501 NOT_SUPPORTED when addProject dep is not wired", async () => {
		const req = createMockReq(
			"POST",
			JSON.stringify({ directory: "/tmp/repo" }),
		);
		const mockRes = createMockRes();

		await handleProjectApiRoutes("/api/projects", req, mockRes.res, baseDeps);

		expect(mockRes.statusCode).toBe(501);
		expect(mockRes.json()).toEqual({
			error: {
				code: "NOT_SUPPORTED",
				message: "Adding projects is not supported in this mode",
			},
		});
	});
});

// ─── 4. AssistantMessage 1-Click Copy, Model Label & Code → Chat Handoff ─────

describe("AssistantMessage interactions", () => {
	it("copies in 1 click without outer card click hijack, renders stripped model label, and hands off to Chat", async () => {
		vi.useFakeTimers();
		navigate("/p/conduit/s/ses_55");

		const { getByTestId, container } = render(AssistantMessage, {
			props: {
				message: {
					type: "assistant",
					uuid: "u-1",
					rawText: "Root cause is a stale closure.",
					html: "<p>Root cause is a stale closure.</p>",
					finalized: true,
					messageId: "m-1",
					model: "claude-sonnet-4-20250514",
				} as never,
			},
		});

		// Model label renders with date suffix stripped
		const modelEl = getByTestId("assistant-model-label");
		expect(modelEl.textContent).toContain("claude-sonnet-4");
		expect(modelEl.textContent).not.toContain("20250514");

		// Clicking the message body itself does NOT copy (no outer click hijack)
		const card = container.querySelector(".msg-assistant");
		expect(card).not.toBeNull();
		await fireEvent.click(card as Element);
		expect(copyToClipboardMock).not.toHaveBeenCalled();

		// 1-click copy copies immediately and transitions to Copied! then resets after 1500ms
		const copyBtn = getByTestId("assistant-copy-btn");
		expect(copyBtn.getAttribute("title")).toBe("Copy message");
		await fireEvent.click(copyBtn);
		expect(copyToClipboardMock).toHaveBeenCalledTimes(1);
		expect(copyToClipboardMock).toHaveBeenCalledWith(
			"Root cause is a stale closure.",
		);
		expect(copyBtn.getAttribute("title")).toBe("Copied!");

		vi.advanceTimersByTime(1500);
		await vi.waitFor(() => {
			expect(copyBtn.getAttribute("title")).toBe("Copy message");
		});

		// Continue in Chat stages handoff and navigates to /chat
		const handoffBtn = getByTestId("assistant-handoff-chat-btn");
		await fireEvent.click(handoffBtn);
		expect(routerState.path).toBe("/chat");
		expect(codeToChatHandoff.pending).toEqual({
			text: "From Code (conduit):\n\nRoot cause is a stale closure.",
			sourceProject: "conduit",
			sourceSessionId: "ses_55",
		});
	});

	it("hands off selected text inside AssistantMessage when user highlights an excerpt", async () => {
		navigate("/p/conduit/s/ses_88");
		const { getByTestId, container } = render(AssistantMessage, {
			props: {
				message: {
					type: "assistant",
					uuid: "u-sel",
					rawText: "Full text with specific bug detail here.",
					html: "<p>Full text with specific bug detail here.</p>",
					finalized: true,
				},
			},
		});

		const paragraph = container.querySelector(".md-content p");
		expect(paragraph?.firstChild).not.toBeNull();
		const spy = vi.spyOn(window, "getSelection").mockReturnValue({
			isCollapsed: false,
			toString: () => "specific bug detail",
			anchorNode: paragraph?.firstChild ?? null,
			focusNode: paragraph?.firstChild ?? null,
		} as unknown as Selection);

		await fireEvent.click(getByTestId("assistant-handoff-chat-btn"));
		spy.mockRestore();

		expect(routerState.path).toBe("/chat");
		expect(codeToChatHandoff.pending?.text).toBe(
			"From Code (conduit):\n\nspecific bug detail",
		);
	});
});

// ─── 5. UserMessage Image Lightbox ───────────────────────────────────────────

describe("UserMessage image lightbox", () => {
	it("opens ImageLightbox with attachment dataUrl when user clicks image thumbnail", async () => {
		const { getByLabelText } = render(UserMessage, {
			props: {
				message: {
					type: "user",
					uuid: "u-2",
					text: "Look at this trace",
					attachments: [
						{
							id: "img-1",
							dataUrl: "data:image/png;base64,AAAA",
							name: "trace.png",
							size: 256,
							mime: "image/png",
							kind: "image",
						},
					],
				},
			},
		});

		const imgBtn = getByLabelText("View trace.png");
		expect(imgBtn.tagName).toBe("BUTTON");
		await fireEvent.click(imgBtn);
		expect(uiState.lightboxSrc).toBe("data:image/png;base64,AAAA");
	});
});

// ─── 6. Unified SPA Switcher, Header Overflow & Dashboard Add Project ────────

describe("Navigation switcher, Header overflow, and DashboardPage add-project", () => {
	it("ChatHeaderBar Code link navigates via SPA to persisted lastCodeRoute", async () => {
		setLastCodeRoute("/p/testing-repo/s/ses_77");
		navigate("/chat");

		const { getByRole } = render(ChatHeaderBar, {
			props: {
				enabled: true,
				chat: null,
				busy: false,
				sending: false,
				drawerOpen: false,
				contextEnabled: false,
				showContext: false,
				filesEnabled: false,
				onToggleDrawer: () => {},
				onToggleContext: () => {},
				onOpenFiles: () => {},
				onUpdateMetadata: () => {},
				onExport: () => {},
				onDelete: () => {},
			},
		});

		const codeLink = getByRole("link", { name: "Code" });
		expect(codeLink.getAttribute("href")).toBe("/p/testing-repo/s/ses_77");
		await fireEvent.click(codeLink);
		expect(routerState.path).toBe("/p/testing-repo/s/ses_77");
	});

	it("Header preserves E2E IDs, removes session-select, SPA-navigates to /chat, and opens mobile overflow menu", async () => {
		navigate("/p/demo-project/s/ses_1");
		const { container, getByRole, queryByRole } = render(Header);

		expect(container.querySelector("#session-select")).toBeNull();
		expect(container.querySelector("#hamburger-btn")).not.toBeNull();
		expect(container.querySelector("#header-terminal-btn")).not.toBeNull();
		expect(container.querySelector("#header-settings-btn")).not.toBeNull();
		expect(container.querySelector("#header-more-btn")).not.toBeNull();

		// Open mobile overflow menu and trigger VCS event
		const vcsSpy = vi.fn();
		window.addEventListener("vcs:toggle", vcsSpy);
		const moreBtn = getByRole("button", { name: "More workspace actions" });
		await fireEvent.click(moreBtn);
		const vcsItem = getByRole("menuitem", { name: "Review changes (VCS)" });
		await fireEvent.click(vcsItem);
		expect(vcsSpy).toHaveBeenCalledTimes(1);
		expect(queryByRole("menu")).toBeNull();
		window.removeEventListener("vcs:toggle", vcsSpy);

		// SPA navigate to /chat
		const chatLink = getByRole("link", { name: "Chat" });
		await fireEvent.click(chatLink);
		expect(routerState.path).toBe("/chat");
	});

	it("DashboardPage uses h-dvh and submits POST /api/projects with X-Conduit-Request header", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce({
				ok: false,
				status: 400,
				json: async () => ({
					error: { code: "INVALID_PROJECT", message: "Path is blocked" },
				}),
			})
			.mockResolvedValueOnce({
				ok: true,
				status: 201,
				json: async () => ({
					project: {
						slug: "new-repo",
						path: "/home/user/Projects/new-repo",
						title: "new-repo",
						status: "ready",
						sessions: 0,
						clients: 0,
						isProcessing: false,
					},
				}),
			})
			.mockResolvedValueOnce({
				ok: true,
				status: 200,
				json: async () => ({ projects: [], version: "1.0.0" }),
			});
		vi.stubGlobal("fetch", fetchMock);

		const { container, getByTestId } = render(DashboardPage, {
			props: {
				initialProjects: [],
				initialLoading: false,
			},
		});

		expect(container.innerHTML).toContain("h-dvh");
		expect(container.innerHTML).not.toContain("h-screen");

		// Open inline form via empty-state CTA
		await fireEvent.click(getByTestId("empty-add-project-btn"));
		const input = getByTestId("add-project-input") as HTMLInputElement;

		// Error case
		await fireEvent.input(input, { target: { value: "/etc" } });
		await fireEvent.submit(getByTestId("add-project-form"));
		await vi.waitFor(() => {
			expect(getByTestId("add-project-error").textContent).toContain(
				"Path is blocked",
			);
		});
		expect(fetchMock).toHaveBeenCalledWith(
			"/api/projects",
			expect.objectContaining({
				method: "POST",
				headers: expect.objectContaining({
					"Content-Type": "application/json",
					"X-Conduit-Request": "1",
				}),
			}),
		);

		// Success case navigates to /p/new-repo/
		await fireEvent.input(input, {
			target: { value: "~/Projects/new-repo" },
		});
		await fireEvent.submit(getByTestId("add-project-form"));
		await vi.waitFor(() => {
			expect(routerState.path).toBe("/p/new-repo/");
		});
	});
});
