// ─── Track 3B: Composer Parity, Shared Dictation, Viewport Popovers & Modals ──
// Covers:
// 1. InputArea coarse-pointer Enter newline vs Cmd/Ctrl+Enter send, fine-pointer Enter send
// 2. Shared ChatDictation lifecycle keyed by session (blocks send while active, prevents cross-session leaks)
// 3. Consolidated + Tools popover (AttachMenu) preserving E2E IDs + System Prompt + Skills
// 4. Clipboard image paste & drag-and-drop attachments in InputArea
// 5. Unique #command-menu ID + parameterized slash command insertion vs no-arg execution
// 6. AgentSelector declarative fixed viewport-clamped dropdown (zero innerHTML)
// 7. ModelSelector / ModelVariant viewport-bounded popovers & 16px mobile search input
// 8. Sidebar & SessionList inline modals (zero window.prompt) + mobile auto-close on Needs attention
// 9. SessionItem valid HTML (zero <button> or <input> inside <a>) + Cmd/Ctrl+Click link preservation

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ─── Mocks ───────────────────────────────────────────────────────────────────

const wsSendSpy = vi.fn();
const submitPromptSpy = vi.fn();

vi.mock("../../../src/lib/frontend/stores/ws.svelte.js", async () => {
	const actual = await vi.importActual<
		typeof import("../../../src/lib/frontend/stores/ws.svelte.js")
	>("../../../src/lib/frontend/stores/ws.svelte.js");
	return {
		...actual,
		wsSend: (...args: unknown[]) => wsSendSpy(...args),
	};
});

vi.mock("../../../src/lib/frontend/stores/submissions.svelte.js", () => ({
	submissionState: { revision: 0 },
	submitPrompt: (...args: unknown[]) => submitPromptSpy(...args),
}));

vi.mock("../../../src/lib/frontend/utils/attachment-drafts.js", () => ({
	peekAttachmentDraft: () => [],
	loadAttachmentDraft: vi.fn(async () => []),
	saveAttachmentDraft: vi.fn(async () => true),
	clearAcceptedAttachmentDraft: vi.fn(async () => true),
}));

vi.mock("../../../src/lib/frontend/components/input/input-utils.js", () => ({
	detectMimeType: (file: File) => file.type || "application/octet-stream",
	fetchFileContent: vi.fn(),
	fetchDirectoryListing: vi.fn(),
	isImageMime: (mime: string) => mime.startsWith("image/"),
	MAX_ATTACHMENT_BYTES: 20 * 1024 * 1024,
	readFileAsDataUrl: vi.fn(
		async (file: File) =>
			`data:${file.type || "application/octet-stream"};base64,AAAA`,
	),
	resizeImageIfNeeded: vi.fn(async (dataUrl: string) => ({
		dataUrl,
		resized: false,
	})),
}));

// ─── Imports (after mocks) ───────────────────────────────────────────────────

import InputArea from "../../../src/lib/frontend/components/input/InputArea.svelte";
import Sidebar from "../../../src/lib/frontend/components/layout/Sidebar.svelte";
import AgentSelector from "../../../src/lib/frontend/components/model/AgentSelector.svelte";
import ModelSelector from "../../../src/lib/frontend/components/model/ModelSelector.svelte";
import SessionItem from "../../../src/lib/frontend/components/session/SessionItem.svelte";
import SessionList from "../../../src/lib/frontend/components/session/SessionList.svelte";
import { discoveryState } from "../../../src/lib/frontend/stores/discovery.svelte.js";
import {
	dispatch as dispatchNotif,
	resetNotifState,
} from "../../../src/lib/frontend/stores/notification-reducer.svelte.js";
import { sessionState } from "../../../src/lib/frontend/stores/session.svelte.js";
import { uiState } from "../../../src/lib/frontend/stores/ui.svelte.js";
import type { SessionInfo } from "../../../src/lib/frontend/types.js";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function mockPointerCoarse(coarse: boolean) {
	const listeners = new Set<(ev: MediaQueryListEvent) => void>();
	const mql = {
		matches: coarse,
		media: "(pointer: coarse)",
		onchange: null,
		addEventListener: vi.fn(
			(_type: string, cb: (ev: MediaQueryListEvent) => void) => {
				listeners.add(cb);
			},
		),
		removeEventListener: vi.fn(
			(_type: string, cb: (ev: MediaQueryListEvent) => void) => {
				listeners.delete(cb);
			},
		),
		addListener: vi.fn(),
		removeListener: vi.fn(),
		dispatchEvent: vi.fn(),
	};
	Object.defineProperty(window, "matchMedia", {
		configurable: true,
		writable: true,
		value: vi.fn(() => mql),
	});
	return {
		setCoarse(next: boolean) {
			mql.matches = next;
			for (const cb of listeners) {
				cb({
					matches: next,
					media: "(pointer: coarse)",
				} as MediaQueryListEvent);
			}
		},
	};
}

let sessionCounter = 0;

function resetStores() {
	sessionCounter += 1;
	sessionState.currentId = `ses_${sessionCounter}`;
	sessionState.rootSessions = [];
	sessionState.allSessions = [];
	sessionState.searchQuery = "";
	sessionState.searchResults = null;
	sessionState.searchCursor = null;
	discoveryState.agents = [];
	discoveryState.activeAgentId = null;
	discoveryState.providers = [];
	discoveryState.commands = [];
	discoveryState.skills = [];
	discoveryState.systemPrompt = "";
	discoveryState.currentVariant = "";
	uiState.mobileSidebarOpen = false;
	uiState.sidebarCollapsed = false;
	uiState.sidebarPanel = "sessions";
	uiState.contextPercent = 0;
	resetNotifState();
	localStorage.clear();
}

beforeEach(() => {
	vi.clearAllMocks();
	resetStores();
	mockPointerCoarse(false);
	submitPromptSpy.mockResolvedValue({
		requestId: "req_1",
		recovered: false,
		accepted: Promise.resolve(true),
	});
});

afterEach(() => {
	cleanup();
});

// ─── 1. InputArea Coarse-Pointer Enter & Typography Parity ───────────────────

describe("InputArea coarse-pointer Enter & typography parity", () => {
	it("uses explicit 16px mobile / 14px desktop typography and sends on fine-pointer Enter", async () => {
		mockPointerCoarse(false);
		render(InputArea);
		flushSync();
		await tick();

		const textarea = document.getElementById("input") as HTMLTextAreaElement;
		expect(textarea).toBeTruthy();
		expect(textarea.getAttribute("enterkeyhint")).toBe("send");
		expect(textarea.className).toContain("text-[16px]");
		expect(textarea.className).toContain("md:text-[14px]");

		await fireEvent.input(textarea, { target: { value: "Hello desktop" } });
		flushSync();

		const enterEvent = new KeyboardEvent("keydown", {
			key: "Enter",
			bubbles: true,
			cancelable: true,
		});
		textarea.dispatchEvent(enterEvent);
		flushSync();
		await tick();

		expect(enterEvent.defaultPrevented).toBe(true);
		expect(submitPromptSpy).toHaveBeenCalledTimes(1);
		expect(submitPromptSpy.mock.calls[0]?.[0]).toMatchObject({
			type: "message",
			text: "Hello desktop",
			delivery: "steer",
		});
	});

	it("allows newline on plain Enter on coarse-pointer devices and submits on Cmd/Ctrl+Enter", async () => {
		mockPointerCoarse(true);
		render(InputArea);
		flushSync();
		await tick();

		const textarea = document.getElementById("input") as HTMLTextAreaElement;
		expect(textarea.getAttribute("enterkeyhint")).toBe("enter");

		await fireEvent.input(textarea, { target: { value: "Line one" } });
		flushSync();

		// Plain Enter should NOT preventDefault and should NOT submit
		const plainEnter = new KeyboardEvent("keydown", {
			key: "Enter",
			bubbles: true,
			cancelable: true,
		});
		textarea.dispatchEvent(plainEnter);
		flushSync();
		await tick();

		expect(plainEnter.defaultPrevented).toBe(false);
		expect(submitPromptSpy).not.toHaveBeenCalled();

		// Cmd+Enter submits on coarse-pointer devices
		const cmdEnter = new KeyboardEvent("keydown", {
			key: "Enter",
			metaKey: true,
			bubbles: true,
			cancelable: true,
		});
		textarea.dispatchEvent(cmdEnter);
		flushSync();
		await tick();

		expect(cmdEnter.defaultPrevented).toBe(true);
		expect(submitPromptSpy).toHaveBeenCalledTimes(1);
		expect(submitPromptSpy.mock.calls[0]?.[0]).toMatchObject({
			type: "message",
			text: "Line one",
			delivery: "steer",
		});
	});

	it("submits on Ctrl+Enter on coarse-pointer devices", async () => {
		mockPointerCoarse(true);
		render(InputArea);
		flushSync();
		await tick();

		const textarea = document.getElementById("input") as HTMLTextAreaElement;
		await fireEvent.input(textarea, { target: { value: "Ctrl send" } });
		flushSync();

		const ctrlEnter = new KeyboardEvent("keydown", {
			key: "Enter",
			ctrlKey: true,
			bubbles: true,
			cancelable: true,
		});
		textarea.dispatchEvent(ctrlEnter);
		flushSync();
		await tick();

		expect(ctrlEnter.defaultPrevented).toBe(true);
		expect(submitPromptSpy).toHaveBeenCalledTimes(1);
	});
});

// ─── 2. Shared ChatDictation Lifecycle & Consolidated + Tools Popover ────────

describe("InputArea shared ChatDictation & consolidated + tools popover", () => {
	it("renders shared ChatDictation instead of ad-hoc #mic and preserves E2E attach IDs", async () => {
		discoveryState.systemPrompt = "Be concise.";
		discoveryState.skills = [
			{ id: "sk_1", name: "Code Review", description: "Review diffs" },
		];

		render(InputArea);
		flushSync();
		await tick();

		// Shared ChatDictation button is rendered; legacy #mic is removed
		expect(document.getElementById("mic")).toBeNull();
		expect(screen.getByRole("button", { name: /Dictate/i })).toBeTruthy();

		// Consolidated + button highlights when system prompt is active
		const attachBtn = document.getElementById(
			"attach-btn",
		) as HTMLButtonElement;
		const attachMenu = document.getElementById("attach-menu") as HTMLDivElement;
		expect(document.getElementById("attach-wrap")).toBeTruthy();
		expect(attachBtn).toBeTruthy();
		expect(attachBtn.className).toContain("border-accent");
		expect(attachMenu.classList.contains("hidden")).toBe(true);

		// Open popover and verify E2E attachment IDs + tools
		await fireEvent.click(attachBtn);
		flushSync();
		expect(attachMenu.classList.contains("hidden")).toBe(false);
		expect(document.getElementById("attach-camera")).toBeTruthy();
		expect(document.getElementById("attach-photos")).toBeTruthy();
		expect(document.getElementById("attach-files")).toBeTruthy();

		// System Prompt dispatches custom event and closes menu
		const sysPromptSpy = vi.fn();
		window.addEventListener("systemprompt:open", sysPromptSpy);
		const sysPromptBtn = document.getElementById(
			"system-prompt-btn",
		) as HTMLButtonElement;
		expect(sysPromptBtn).toBeTruthy();
		await fireEvent.click(sysPromptBtn);
		flushSync();
		window.removeEventListener("systemprompt:open", sysPromptSpy);
		expect(sysPromptSpy).toHaveBeenCalledTimes(1);
		expect(attachMenu.classList.contains("hidden")).toBe(true);

		// Re-open, expand Activate Skill, and click a skill
		await fireEvent.click(attachBtn);
		flushSync();
		const skillBtn = document.getElementById("skill-btn") as HTMLButtonElement;
		expect(skillBtn).toBeTruthy();
		await fireEvent.click(skillBtn);
		flushSync();
		const reviewSkillBtn = screen.getByRole("button", { name: /Code Review/i });
		await fireEvent.click(reviewSkillBtn);
		flushSync();
		expect(wsSendSpy).toHaveBeenCalledWith({
			type: "activate_skill",
			skillId: "sk_1",
			sessionId: sessionState.currentId,
		});
		expect(attachMenu.classList.contains("hidden")).toBe(true);
	});

	it("blocks sending while ChatDictation is active and resets dictation across session switch", async () => {
		const stopTrack = vi.fn();
		let resolveMic: ((stream: MediaStream) => void) | undefined;
		const getUserMedia = vi.fn(
			() =>
				new Promise<MediaStream>((resolveStream) => {
					resolveMic = resolveStream;
				}),
		);
		Object.defineProperty(navigator, "mediaDevices", {
			configurable: true,
			value: { getUserMedia },
		});

		class FakeMediaRecorder {
			static isTypeSupported = () => true;
			state = "inactive";
			mimeType = "audio/webm";
			ondataavailable: ((e: { data: Blob }) => void) | null = null;
			onerror: (() => void) | null = null;
			onstop: (() => void) | null = null;
			start() {
				this.state = "recording";
			}
			stop() {
				this.state = "inactive";
				this.ondataavailable?.({
					data: new Blob(["audio"], { type: "audio/webm" }),
				});
				this.onstop?.();
			}
		}
		vi.stubGlobal("MediaRecorder", FakeMediaRecorder);

		render(InputArea);
		flushSync();
		await tick();

		const textarea = document.getElementById("input") as HTMLTextAreaElement;
		const sendBtn = document.getElementById("send") as HTMLButtonElement;
		await fireEvent.input(textarea, { target: { value: "Existing draft" } });
		flushSync();
		expect(sendBtn.disabled).toBe(false);

		// Start dictation -> phase becomes "requesting" -> dictationActive = true -> send blocked
		const dictateBtn = screen.getByRole("button", { name: /Dictate/i });
		await fireEvent.click(dictateBtn);
		flushSync();
		expect(sendBtn.disabled).toBe(true);

		// Switching sessions remounts keyed ChatDictation and releases dictationActive
		sessionState.currentId = `${sessionState.currentId}_next`;
		flushSync();
		await tick();

		// Resolve late mic request from previous session -> track must be stopped and ignored
		resolveMic?.({
			getTracks: () => [{ stop: stopTrack, addEventListener: vi.fn() }],
		} as unknown as MediaStream);
		await tick();
		expect(stopTrack).toHaveBeenCalled();

		// New session draft can send again cleanly
		await fireEvent.input(textarea, {
			target: { value: "New session message" },
		});
		flushSync();
		expect(sendBtn.disabled).toBe(false);

		vi.unstubAllGlobals();
	});
});

// ─── 3. Clipboard Image Paste & Drag-and-Drop Attachments ────────────────────

describe("InputArea clipboard paste & drag-and-drop attachments", () => {
	it("creates an image attachment on clipboard paste and prevents default for pure image paste", async () => {
		render(InputArea);
		flushSync();
		await tick();

		const textarea = document.getElementById("input") as HTMLTextAreaElement;
		const pngFile = new File(["fake-png"], "screenshot.png", {
			type: "image/png",
		});
		const pasteEvent = new Event("paste", {
			bubbles: true,
			cancelable: true,
		}) as ClipboardEvent;
		Object.defineProperty(pasteEvent, "clipboardData", {
			value: {
				items: [
					{
						kind: "file",
						type: "image/png",
						getAsFile: () => pngFile,
					},
				],
				files: [pngFile],
				getData: () => "",
			},
		});

		textarea.dispatchEvent(pasteEvent);
		flushSync();

		expect(pasteEvent.defaultPrevented).toBe(true);
		await waitFor(() => {
			expect(screen.getAllByText("screenshot.png").length).toBeGreaterThan(0);
		});
	});

	it("shows drop highlight on dragover and attaches dropped files on drop", async () => {
		render(InputArea);
		flushSync();
		await tick();

		const inputRow = document.getElementById("input-row") as HTMLDivElement;
		const droppedFile = new File(["hello"], "notes.txt", {
			type: "text/plain",
		});

		const dragEnter = new Event("dragenter", {
			bubbles: true,
			cancelable: true,
		}) as DragEvent;
		Object.defineProperty(dragEnter, "dataTransfer", {
			value: { types: ["Files"], files: [droppedFile] },
		});
		inputRow.dispatchEvent(dragEnter);
		flushSync();

		expect(dragEnter.defaultPrevented).toBe(true);
		expect(inputRow.className).toContain("border-accent");
		expect(inputRow.className).toContain("bg-accent-bg/20");

		const dropEvent = new Event("drop", {
			bubbles: true,
			cancelable: true,
		}) as DragEvent;
		Object.defineProperty(dropEvent, "dataTransfer", {
			value: { types: ["Files"], files: [droppedFile] },
		});
		inputRow.dispatchEvent(dropEvent);
		flushSync();

		expect(dropEvent.defaultPrevented).toBe(true);
		expect(inputRow.className).not.toContain("bg-accent-bg/20");
		await waitFor(() => {
			expect(screen.getAllByText("notes.txt").length).toBeGreaterThan(0);
		});
	});
});

// ─── 4. Unique #command-menu ID & Parameterized Slash Commands ───────────────

describe("CommandMenu unique ID & parameterized slash commands", () => {
	beforeEach(() => {
		discoveryState.commands = [
			{ name: "compact", description: "Compact session" },
			{ name: "review", description: "Review PR", args: "<pr-url>" },
		];
	});

	it("renders exactly one #command-menu element in the DOM", async () => {
		render(InputArea);
		flushSync();
		await tick();

		const textarea = document.getElementById("input") as HTMLTextAreaElement;
		textarea.value = "/";
		textarea.selectionStart = 1;
		textarea.selectionEnd = 1;
		await fireEvent.input(textarea, { target: { value: "/" } });
		flushSync();
		await tick();

		expect(document.querySelectorAll("#command-menu")).toHaveLength(1);
		expect(document.getElementById("command-menu-wrap")).toBeTruthy();
	});

	it("inserts parameterized command into draft instead of immediately executing", async () => {
		render(InputArea);
		flushSync();
		await tick();

		const textarea = document.getElementById("input") as HTMLTextAreaElement;
		textarea.value = "/rev";
		textarea.selectionStart = 4;
		textarea.selectionEnd = 4;
		await fireEvent.input(textarea, { target: { value: "/rev" } });
		flushSync();
		await tick();

		const enterEvent = new KeyboardEvent("keydown", {
			key: "Enter",
			bubbles: true,
			cancelable: true,
		});
		textarea.dispatchEvent(enterEvent);
		flushSync();
		await tick();

		expect(textarea.value).toBe("/review ");
		expect(submitPromptSpy).not.toHaveBeenCalled();
	});

	it("inserts no-arg command on Tab without executing, and executes on Enter", async () => {
		render(InputArea);
		flushSync();
		await tick();

		const textarea = document.getElementById("input") as HTMLTextAreaElement;
		textarea.value = "/com";
		textarea.selectionStart = 4;
		textarea.selectionEnd = 4;
		await fireEvent.input(textarea, { target: { value: "/com" } });
		flushSync();
		await tick();

		// Tab inserts "/compact " without running it
		textarea.dispatchEvent(
			new KeyboardEvent("keydown", {
				key: "Tab",
				bubbles: true,
				cancelable: true,
			}),
		);
		flushSync();
		await tick();
		expect(textarea.value).toBe("/compact ");
		expect(submitPromptSpy).not.toHaveBeenCalled();

		// Re-open and press Enter -> executes immediately
		await fireEvent.input(textarea, { target: { value: "/com" } });
		textarea.selectionStart = 4;
		textarea.selectionEnd = 4;
		await fireEvent.keyUp(textarea);
		flushSync();
		await tick();

		expect(document.querySelectorAll("#command-menu")).toHaveLength(1);

		textarea.dispatchEvent(
			new KeyboardEvent("keydown", {
				key: "Enter",
				bubbles: true,
				cancelable: true,
			}),
		);
		flushSync();
		await tick();

		expect(submitPromptSpy).toHaveBeenCalledTimes(1);
		expect(submitPromptSpy.mock.calls[0]?.[0]).toMatchObject({
			type: "run_command",
			name: "compact",
			text: "",
		});
	});
});

// ─── 5. AgentSelector Declarative Dropdown (Zero innerHTML) ──────────────────

describe("AgentSelector declarative dropdown", () => {
	it("renders dropdown declaratively with viewport-clamped fixed coords and zero innerHTML", async () => {
		const source = readFileSync(
			resolve(
				process.cwd(),
				"src/lib/frontend/components/model/AgentSelector.svelte",
			),
			"utf8",
		);
		expect(source).not.toContain("innerHTML");
		expect(source).not.toContain("onmouseenter=");
		expect(source).not.toContain("document.createElement");

		discoveryState.agents = [
			{ id: "build", name: "Build", description: "Default coding agent" },
			{ id: "plan", name: "Plan", description: "Read-only planner" },
		];
		discoveryState.activeAgentId = "build";

		Object.defineProperty(window, "innerWidth", {
			configurable: true,
			value: 375,
		});
		Object.defineProperty(window, "innerHeight", {
			configurable: true,
			value: 667,
		});

		render(AgentSelector);
		flushSync();
		await tick();

		const trigger = screen.getByRole("button", { name: /Build/i });
		vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
			left: 300,
			right: 360,
			top: 600,
			bottom: 640,
			width: 60,
			height: 40,
			x: 300,
			y: 600,
			toJSON: () => {},
		});

		await fireEvent.click(trigger);
		flushSync();
		await tick();

		const panel = document.querySelector(
			".agent-dropdown-panel",
		) as HTMLDivElement;
		expect(panel).toBeTruthy();
		// Clamped within [8, 375 - 224 - 8 = 143]
		expect(panel.style.left).toBe("143px");
		expect(panel.style.bottom).toBe("71px");

		const planBtn = panel.querySelector(
			'[data-agent-id="plan"]',
		) as HTMLButtonElement;
		expect(planBtn).toBeTruthy();
		await fireEvent.click(planBtn);
		flushSync();

		expect(wsSendSpy).toHaveBeenCalledWith({
			type: "switch_agent",
			agentId: "plan",
			sessionId: sessionState.currentId,
		});
		expect(document.querySelector(".agent-dropdown-panel")).toBeNull();
	});
});

// ─── 6. ModelSelector Viewport-Bounded Popover & 16px Mobile Input ───────────

describe("ModelSelector viewport-bounded popover", () => {
	it("clamps model dropdown within viewport and uses 16px mobile search input", async () => {
		discoveryState.providers = [
			{
				id: "anthropic",
				name: "Anthropic",
				configured: true,
				models: [
					{
						id: "claude-sonnet-4",
						name: "Claude Sonnet 4",
						provider: "anthropic",
					},
				],
			},
		];
		discoveryState.currentModelId = "claude-sonnet-4";
		discoveryState.currentProviderId = "anthropic";

		Object.defineProperty(window, "innerWidth", {
			configurable: true,
			value: 375,
		});
		render(ModelSelector);
		flushSync();
		await tick();

		const trigger = document.querySelector(".model-btn") as HTMLButtonElement;
		vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
			left: 250,
			right: 350,
			top: 600,
			bottom: 644,
			width: 100,
			height: 44,
			x: 250,
			y: 600,
			toJSON: () => {},
		});

		await fireEvent.click(trigger);
		flushSync();
		await tick();

		const dropdown = document.querySelector(
			".model-dropdown",
		) as HTMLDivElement;
		expect(dropdown).toBeTruthy();
		expect(dropdown.className).toContain("max-w-[calc(100vw-1.5rem)]");
		// panelWidth = min(320, 375 - 24 = 351) = 320; max left = 375 - 320 - 12 = 43
		expect(dropdown.style.left).toBe("43px");

		const searchInput = screen.getByPlaceholderText("Search models…");
		expect(searchInput.className).toContain("text-[16px]");
		expect(searchInput.className).toContain("md:text-sm");
	});
});

// ─── 7. Sidebar & SessionList Inline Modals (Zero window.prompt) ─────────────

describe("Sidebar & SessionList inline modals and mobile auto-close", () => {
	it("Sidebar uses inline dialog instead of window.prompt for Resume with ID", async () => {
		const sidebarSource = readFileSync(
			resolve(
				process.cwd(),
				"src/lib/frontend/components/layout/Sidebar.svelte",
			),
			"utf8",
		);
		expect(sidebarSource).not.toMatch(/\bprompt\s*\(/);

		const promptSpy = vi
			.spyOn(window, "prompt")
			.mockReturnValue("should-not-be-called");
		render(Sidebar);
		flushSync();
		await tick();

		await fireEvent.click(
			document.getElementById("resume-session-btn") as HTMLButtonElement,
		);
		flushSync();
		await tick();

		expect(promptSpy).not.toHaveBeenCalled();
		const dialog = screen.getByRole("dialog");
		expect(dialog).toBeTruthy();

		const input = document.getElementById(
			"resume-session-input",
		) as HTMLInputElement;
		expect(input.className).toContain("text-[16px]");
		await fireEvent.input(input, { target: { value: "ses_resume_42" } });
		flushSync();

		await fireEvent.click(screen.getByRole("button", { name: /^Resume$/i }));
		flushSync();

		expect(wsSendSpy).toHaveBeenCalledWith({
			type: "switch_session",
			sessionId: "ses_resume_42",
		});
		expect(screen.queryByRole("dialog")).toBeNull();
		promptSpy.mockRestore();
	});

	it("SessionList uses inline dialog for Move, 16px mobile search input, and closes mobile sidebar on Needs attention click", async () => {
		const listSource = readFileSync(
			resolve(
				process.cwd(),
				"src/lib/frontend/components/session/SessionList.svelte",
			),
			"utf8",
		);
		expect(listSource).not.toMatch(/\bprompt\s*\(/);

		const sessions: SessionInfo[] = [
			{
				id: "ses_1",
				title: "Current Session",
				createdAt: Date.now(),
				updatedAt: Date.now(),
			},
			{
				id: "ses_attn",
				title: "Needs Help",
				createdAt: Date.now(),
				updatedAt: Date.now(),
			},
		];
		sessionState.currentId = "ses_1";
		sessionState.allSessions = sessions;
		sessionState.rootSessions = sessions;
		dispatchNotif({ type: "permission_appeared", sessionId: "ses_attn" });
		uiState.mobileSidebarOpen = true;

		render(SessionList);
		flushSync();
		await tick();

		// Search input uses text-[16px] md:text-sm
		await fireEvent.click(
			document.getElementById("search-session-btn") as HTMLButtonElement,
		);
		flushSync();
		const searchInput = document.getElementById(
			"session-search-input",
		) as HTMLInputElement;
		expect(searchInput.className).toContain("text-[16px]");
		expect(searchInput.className).toContain("md:text-sm");
		await fireEvent.keyDown(searchInput, { key: "Escape" });
		flushSync();

		// Clicking a "Needs attention" session closes mobile sidebar
		const attnBtn = screen.getByRole("button", { name: "Needs Help" });
		await fireEvent.click(attnBtn);
		flushSync();
		expect(uiState.mobileSidebarOpen).toBe(false);

		// Open context menu -> Move opens inline modal (zero window.prompt)
		const promptSpy = vi
			.spyOn(window, "prompt")
			.mockReturnValue("should-not-be-called");
		const moreBtn = document.querySelector(
			'[data-session-id="ses_1"] .session-more-btn',
		) as HTMLButtonElement;
		await fireEvent.click(moreBtn);
		flushSync();
		await tick();

		const moveMenuItem = screen.getByRole("button", { name: /Move/i });
		await fireEvent.click(moveMenuItem);
		flushSync();
		await tick();

		expect(promptSpy).not.toHaveBeenCalled();
		const dialog = screen.getByRole("dialog");
		expect(dialog).toBeTruthy();

		const dirInput = screen.getByPlaceholderText(
			"/path/to/directory",
		) as HTMLInputElement;
		await fireEvent.input(dirInput, { target: { value: "/tmp/target-dir" } });
		flushSync();

		await fireEvent.click(screen.getByRole("button", { name: /^Move$/i }));
		flushSync();

		expect(wsSendSpy).toHaveBeenCalledWith({
			type: "move_session",
			sessionId: "ses_1",
			directory: "/tmp/target-dir",
		});
		expect(screen.queryByRole("dialog")).toBeNull();
		promptSpy.mockRestore();
	});
});

// ─── 8. SessionItem Valid HTML (Zero <button>/<input> Inside <a>) ────────────

describe("SessionItem valid HTML & interaction preservation", () => {
	const sampleSession: SessionInfo = {
		id: "ses_item_1",
		title: "Refactor composer",
		createdAt: Date.now(),
		updatedAt: Date.now(),
		messageCount: 3,
	};

	it("renders zero <button> or <input> descendants inside <a> in normal, cleanup, and rename modes", async () => {
		const onswitch = vi.fn();
		const onctx = vi.fn();

		const { rerender } = render(SessionItem, {
			props: {
				session: sampleSession,
				href: "/p/demo/s/ses_item_1",
				active: true,
				onswitchsession: onswitch,
				oncontextmenu: onctx,
			},
		});
		flushSync();
		await tick();

		const item = document.querySelector(
			'[data-session-id="ses_item_1"]',
		) as HTMLElement;
		expect(item).toBeTruthy();
		expect(item.classList.contains("session-item")).toBe(true);
		expect(item.classList.contains("active")).toBe(true);
		expect(item.querySelector("a button")).toBeNull();
		expect(item.querySelector("a input")).toBeNull();
		expect(item.querySelector(".session-more-btn")).toBeTruthy();

		// Cmd+Click on <a> preserves native navigation (does not preventDefault or call onswitchsession)
		const link = item.querySelector("a") as HTMLAnchorElement;
		const cmdClick = new MouseEvent("click", {
			metaKey: true,
			bubbles: true,
			cancelable: true,
		});
		link.dispatchEvent(cmdClick);
		expect(cmdClick.defaultPrevented).toBe(false);
		expect(onswitch).not.toHaveBeenCalled();

		// Normal click switches session
		const normalClick = new MouseEvent("click", {
			bubbles: true,
			cancelable: true,
		});
		link.dispatchEvent(normalClick);
		expect(normalClick.defaultPrevented).toBe(true);
		expect(onswitch).toHaveBeenCalledWith("ses_item_1");

		// Cleanup mode: selection <button> is NOT inside <a>
		await rerender({
			session: sampleSession,
			href: "/p/demo/s/ses_item_1",
			cleanupMode: true,
			selected: false,
		});
		flushSync();
		expect(item.querySelector("a button")).toBeNull();
		expect(item.querySelectorAll("button").length).toBeGreaterThan(0);

		// Rename mode: rename <input> is NOT inside <a> and uses text-[16px] md:text-xs
		await rerender({
			session: sampleSession,
			href: "/p/demo/s/ses_item_1",
			renaming: true,
		});
		flushSync();
		expect(item.querySelector("a")).toBeNull();
		const renameInput = item.querySelector(
			".session-rename-input",
		) as HTMLInputElement;
		expect(renameInput).toBeTruthy();
		expect(renameInput.className).toContain("text-[16px]");
		expect(renameInput.className).toContain("md:text-xs");
	});
});
