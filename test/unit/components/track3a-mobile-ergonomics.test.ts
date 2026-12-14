// ─── Track 3A Mobile Ergonomics Tests ────────────────────────────────────────
// Verifies mobile layout ergonomics across Track 3A owned components:
// 1. TodoOverlay caps `.todo-items` height to `max-h-[30dvh] overflow-y-auto`
// 2. PastePreview remove buttons are visible and clickable without hover
// 3. QuestionCard & PermissionCard apply single standalone `max-w-[760px] mx-auto px-5`
//    padding and zero outer horizontal padding when `inline={true}`
// 4. ChatLayout tracks `visualViewport` height universally on mobile (even when
//    terminal panel is closed) and resets cleanly when keyboard closes or
//    viewport crosses back to desktop width / orientationchange.

import { cleanup, fireEvent, render } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ─── Mock ChatLayout child components (excluding components under test) ──────

const emptyComponent = vi.hoisted(
	() => async () => import("../../helpers/Empty.svelte"),
);

vi.mock(
	"../../../src/lib/frontend/components/layout/Header.svelte",
	emptyComponent,
);
vi.mock(
	"../../../src/lib/frontend/components/layout/Sidebar.svelte",
	emptyComponent,
);
vi.mock(
	"../../../src/lib/frontend/components/input/InputArea.svelte",
	emptyComponent,
);
vi.mock(
	"../../../src/lib/frontend/components/chat/MessageList.svelte",
	emptyComponent,
);
vi.mock(
	"../../../src/lib/frontend/components/overlays/ConnectOverlay.svelte",
	emptyComponent,
);
vi.mock(
	"../../../src/lib/frontend/components/overlays/Banners.svelte",
	emptyComponent,
);
vi.mock(
	"../../../src/lib/frontend/components/overlays/NotificationStack.svelte",
	emptyComponent,
);
vi.mock(
	"../../../src/lib/frontend/components/overlays/ImageLightbox.svelte",
	emptyComponent,
);
vi.mock(
	"../../../src/lib/frontend/components/overlays/QrModal.svelte",
	emptyComponent,
);
vi.mock(
	"../../../src/lib/frontend/components/overlays/SystemPromptModal.svelte",
	emptyComponent,
);
vi.mock(
	"../../../src/lib/frontend/components/overlays/SettingsPanel.svelte",
	emptyComponent,
);
vi.mock(
	"../../../src/lib/frontend/components/debug/DebugPanel.svelte",
	emptyComponent,
);
vi.mock(
	"../../../src/lib/frontend/components/terminal/TerminalPanel.svelte",
	emptyComponent,
);
vi.mock(
	"../../../src/lib/frontend/components/file/FileViewer.svelte",
	emptyComponent,
);
vi.mock(
	"../../../src/lib/frontend/components/file/VcsPanel.svelte",
	emptyComponent,
);

// ─── Mock network/WS store ───────────────────────────────────────────────────

vi.mock("../../../src/lib/frontend/stores/ws.svelte.js", () => ({
	connect: vi.fn(),
	disconnect: vi.fn(),
	onConnect: vi.fn(),
	onNavigateToSession: vi.fn(),
	clearNavigateToSession: vi.fn(),
	initSWNavigationListener: vi.fn(),
	getIsConnected: vi.fn(() => true),
	wsSend: vi.fn(() => true),
	wsState: { status: "connected", statusText: "" },
}));

vi.mock("../../../src/lib/frontend/stores/terminal.svelte.js", () => ({
	terminalState: { panelOpen: false },
	destroyAll: vi.fn(),
}));

import PastePreview from "../../../src/lib/frontend/components/chat/PastePreview.svelte";
import QuestionCard from "../../../src/lib/frontend/components/chat/QuestionCard.svelte";
import ChatLayout from "../../../src/lib/frontend/components/layout/ChatLayout.svelte";
import PermissionCard from "../../../src/lib/frontend/components/permissions/PermissionCard.svelte";
import TodoOverlay from "../../../src/lib/frontend/components/todo/TodoOverlay.svelte";
import {
	routerState,
	syncSlugState,
} from "../../../src/lib/frontend/stores/router.svelte.js";
import type {
	PendingAttachment,
	PermissionRequest,
	QuestionRequest,
	TodoItem,
} from "../../../src/lib/frontend/types.js";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function createMockVisualViewport(initialHeight: number) {
	const listeners = new Map<string, Set<EventListener>>();
	const vv = {
		height: initialHeight,
		width: 390,
		offsetTop: 0,
		offsetLeft: 0,
		pageTop: 0,
		pageLeft: 0,
		scale: 1,
		addEventListener(type: string, fn: EventListener) {
			let set = listeners.get(type);
			if (!set) {
				set = new Set();
				listeners.set(type, set);
			}
			set.add(fn);
		},
		removeEventListener(type: string, fn: EventListener) {
			listeners.get(type)?.delete(fn);
		},
		dispatch(type: string) {
			for (const fn of listeners.get(type) ?? []) {
				fn(new Event(type));
			}
		},
	};
	return vv;
}

const sampleQuestion: QuestionRequest = {
	toolId: "tool-q-1",
	sessionId: "ses-1",
	questions: [
		{
			header: "Choice",
			question: "Pick a target environment",
			options: [{ label: "Staging", description: "Test server" }],
			multiSelect: false,
			custom: true,
		},
	],
};

const samplePermission: PermissionRequest = {
	requestId: "perm-1" as PermissionRequest["requestId"],
	sessionId: "ses-1",
	toolName: "bash",
	toolInput: { command: "echo ok" },
};

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("Track 3A mobile ergonomics", () => {
	const origInnerWidth = window.innerWidth;
	const origInnerHeight = window.innerHeight;
	const origVisualViewport = window.visualViewport;

	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubGlobal("localStorage", {
			getItem: vi.fn(() => null),
			setItem: vi.fn(),
			removeItem: vi.fn(),
			clear: vi.fn(),
			length: 0,
			key: vi.fn(() => null),
		});
		routerState.path = "/p/test-project/";
		syncSlugState(routerState.path);
	});

	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
		Object.defineProperty(window, "innerWidth", {
			configurable: true,
			writable: true,
			value: origInnerWidth,
		});
		Object.defineProperty(window, "innerHeight", {
			configurable: true,
			writable: true,
			value: origInnerHeight,
		});
		Object.defineProperty(window, "visualViewport", {
			configurable: true,
			writable: true,
			value: origVisualViewport,
		});
		routerState.path = "/";
		syncSlugState("/");
	});

	describe("TodoOverlay height cap", () => {
		it("caps .todo-items list height with max-h-[30dvh] and overflow-y-auto", () => {
			const items: TodoItem[] = Array.from({ length: 12 }, (_, idx) => ({
				id: `todo-${idx}`,
				subject: `Task item ${idx + 1}`,
				status: idx === 0 ? "in_progress" : "pending",
			}));

			const { container } = render(TodoOverlay, { props: { items } });
			const listEl = container.querySelector(".todo-items");
			expect(listEl).not.toBeNull();
			expect(listEl?.className).toContain("max-h-[30dvh]");
			expect(listEl?.className).toContain("overflow-y-auto");
		});
	});

	describe("PastePreview touch-friendly remove button", () => {
		it("renders image and file remove buttons visible without hover and fires onRemove on click", async () => {
			const onRemove = vi.fn();
			const attachments: PendingAttachment[] = [
				{
					id: "img-1",
					kind: "image",
					name: "screenshot.png",
					mime: "image/png",
					size: 2048,
					dataUrl: "data:image/png;base64,AAAA",
				},
				{
					id: "file-1",
					kind: "file",
					name: "notes.txt",
					mime: "text/plain",
					size: 512,
					dataUrl: "data:text/plain;base64,aGk=",
				},
			];

			const { container } = render(PastePreview, {
				props: { attachments, onRemove },
			});

			const imgRemoveBtn = container.querySelector(
				'[data-image-id="img-1"] .paste-remove-btn',
			) as HTMLButtonElement | null;
			expect(imgRemoveBtn).not.toBeNull();
			// Must NOT have an unconditional `opacity-0` hiding it on touch devices
			const tokens = imgRemoveBtn?.className.split(/\s+/) ?? [];
			expect(tokens).not.toContain("opacity-0");
			expect(tokens).toContain("opacity-100");
			expect(tokens).toContain("touch:opacity-100");

			await fireEvent.click(imgRemoveBtn as HTMLButtonElement);
			expect(onRemove).toHaveBeenCalledWith("img-1");

			const fileRemoveBtn = container.querySelector(
				'[data-file-id="file-1"] .paste-remove-btn',
			) as HTMLButtonElement | null;
			expect(fileRemoveBtn).not.toBeNull();
			await fireEvent.click(fileRemoveBtn as HTMLButtonElement);
			expect(onRemove).toHaveBeenCalledWith("file-1");
		});
	});

	describe("QuestionCard and PermissionCard horizontal padding", () => {
		it("uses single standalone max-w-[760px] mx-auto px-5 when inline is false", () => {
			const { container } = render(QuestionCard, {
				props: { request: sampleQuestion },
			});
			const root = container.querySelector(
				'[data-question-tool-id="tool-q-1"]',
			);
			expect(root).not.toBeNull();
			const classes = root?.className.split(/\s+/) ?? [];
			expect(classes).toContain("max-w-[760px]");
			expect(classes).toContain("mx-auto");
			expect(classes).toContain("px-5");
			expect(classes).not.toContain("px-4");

			// Custom answer input enforces 16px mobile floor
			const customInput = container.querySelector(".question-custom-input");
			expect(customInput?.className).toContain("text-[16px]");
		});

		it("omits redundant outer horizontal padding when inline is true", () => {
			const { container } = render(QuestionCard, {
				props: { request: sampleQuestion, inline: true },
			});
			const root = container.querySelector(
				'[data-question-tool-id="tool-q-1"]',
			);
			expect(root).not.toBeNull();
			expect(root?.className.trim()).toBe("");
		});

		it("aligns standalone PermissionCard to max-w-[760px] mx-auto px-5 and omits outer padding when inline", () => {
			const standalone = render(PermissionCard, {
				props: { request: samplePermission },
			});
			const root = standalone.container.querySelector(
				'[data-request-id="perm-1"]',
			);
			expect(root?.className).toContain("max-w-[760px]");
			expect(root?.className).toContain("mx-auto");
			expect(root?.className).toContain("px-5");

			cleanup();

			const inlineRes = render(PermissionCard, {
				props: { request: samplePermission, inline: true },
			});
			const inlineRoot = inlineRes.container.querySelector(
				'[data-request-id="perm-1"]',
			);
			expect(inlineRoot?.className.trim()).toBe("");
		});
	});

	describe("ChatLayout universal visualViewport keyboard avoidance", () => {
		it("constrains #app height on mobile visualViewport shrink even when terminal is closed, and resets on keyboard close or desktop resize", async () => {
			Object.defineProperty(window, "innerWidth", {
				configurable: true,
				writable: true,
				value: 390,
			});
			Object.defineProperty(window, "innerHeight", {
				configurable: true,
				writable: true,
				value: 844,
			});
			const mockVv = createMockVisualViewport(844);
			Object.defineProperty(window, "visualViewport", {
				configurable: true,
				writable: true,
				value: mockVv,
			});

			const { container } = render(ChatLayout);
			const layoutEl = container.querySelector("#layout") as HTMLElement;
			const appEl = container.querySelector("#app") as HTMLElement;

			expect(layoutEl.className).toContain("h-dvh");
			// Initially keyboard is closed (vv.height === innerHeight) → uses h-full
			expect(appEl.getAttribute("style") ?? "").toBe("");
			expect(appEl.classList.contains("h-full")).toBe(true);

			// Soft keyboard opens while terminal panel is CLOSED
			mockVv.height = 510;
			mockVv.dispatch("resize");
			flushSync();
			await tick();

			expect(appEl.style.height).toBe("510px");
			expect(appEl.classList.contains("h-full")).toBe(false);

			// Soft keyboard scrolls/adjusts height further
			mockVv.height = 490;
			mockVv.dispatch("scroll");
			flushSync();
			await tick();

			expect(appEl.style.height).toBe("490px");

			// Keyboard closes (visualViewport returns to innerHeight) → resets cleanly
			mockVv.height = 844;
			mockVv.dispatch("resize");
			flushSync();
			await tick();

			expect(appEl.getAttribute("style") ?? "").toBe("");
			expect(appEl.classList.contains("h-full")).toBe(true);

			// Keyboard opens again, then viewport rotates to iPhone landscape width (>=768px):
			// H18 requires visualViewport height constraint to stay active at landscape widths too
			// while vv.height < window.innerHeight, and reset once keyboard closes.
			mockVv.height = 500;
			mockVv.dispatch("resize");
			flushSync();
			await tick();
			expect(appEl.style.height).toBe("500px");

			Object.defineProperty(window, "innerWidth", {
				configurable: true,
				writable: true,
				value: 1024,
			});
			window.dispatchEvent(new Event("orientationchange"));
			flushSync();
			await tick();

			expect(appEl.style.height).toBe("500px");
			expect(appEl.classList.contains("h-full")).toBe(false);

			mockVv.height = 844;
			mockVv.dispatch("resize");
			flushSync();
			await tick();

			expect(appEl.getAttribute("style") ?? "").toBe("");
			expect(appEl.classList.contains("h-full")).toBe(true);
		});
	});
});
