// ─── Private Research Panel, Chat Adapter, Composer & Secret Guard Tests ─────
// Verifies:
// 1. Shared PrivateResearchPanel desktop (<section>) & mobile (<dialog>.showModal())
// 2. Fail-closed Mullvad banner & disabled search submission
// 3. >= 16px query input floor (no md:text-[14px] downgrade) & >= 44px touch targets
// 4. Client-side secret pre-check triggering SecretReviewModal (redact / allow-once / cancel)
// 5. ChatResearchPanel thin adapter with dynamic provider label (no hardcoded "NodeCode")
// 6. InputArea + ComposerToolbar Liquid Glass dock, Research button, removable chip,
//    and outgoing WS `researchId` / `researchSourceIndices` payload
// 7. Conversation controller 422 SECRET_DETECTED search handling

import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

import ChatResearchPanel from "../../../src/lib/frontend/components/chat/ChatResearchPanel.svelte";
import InputArea from "../../../src/lib/frontend/components/input/InputArea.svelte";
import PrivateResearchPanel from "../../../src/lib/frontend/components/privacy/PrivateResearchPanel.svelte";
import { createConversationController } from "../../../src/lib/frontend/stores/conversation.svelte.js";
import { discoveryState } from "../../../src/lib/frontend/stores/discovery.svelte.js";
import { sessionState } from "../../../src/lib/frontend/stores/session.svelte.js";
import {
	type ChatApiClient,
	ChatApiError,
} from "../../../src/lib/frontend/utils/chat-api.js";

const FAKE_ANTHROPIC_KEY = [
	"sk-ant-api03-",
	"AbCdEfGhIjKlMnOpQrStUvWxYz123456",
].join("");

function mockMatchMedia(matchesMobile: boolean) {
	const mql = {
		matches: matchesMobile,
		media: "(max-width: 767px), (pointer: coarse)",
		onchange: null,
		addEventListener: vi.fn(),
		removeEventListener: vi.fn(),
		addListener: vi.fn(),
		removeListener: vi.fn(),
		dispatchEvent: vi.fn(),
	};
	Object.defineProperty(window, "matchMedia", {
		configurable: true,
		writable: true,
		value: vi.fn(() => mql),
	});
}

const sampleResult = {
	id: "search-123",
	query: "svelte runes",
	sources: [
		{
			url: "https://svelte.dev/docs/svelte/what-are-runes",
			title: "What are runes?",
			snippet: "Runes are symbols that control the Svelte compiler.",
		},
		{
			url: "https://vitest.dev/guide/mocking",
			title: "Vitest Mocking Guide",
			snippet: "Mock modules and functions reliably.",
		},
	],
};

beforeEach(() => {
	mockMatchMedia(false);
	wsSendSpy.mockReset();
	submitPromptSpy.mockReset();
	sessionState.currentId = "ses_research_test";
	discoveryState.providers = [];
	discoveryState.commands = [];
	discoveryState.skills = [];
	localStorage.clear();
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("PrivateResearchPanel", () => {
	it("renders desktop frosted section with 16px input floor and Code selection/attach flow", async () => {
		const onSearch = vi.fn();
		const onReadSource = vi.fn();
		const onToggleSource = vi.fn();
		const onAttach = vi.fn();
		const onClose = vi.fn();

		render(PrivateResearchPanel, {
			props: {
				mode: "code",
				targetLabel: "Attach 1 source to next message",
				query: "svelte runes",
				searchResult: sampleResult,
				busy: false,
				mullvadAvailable: true,
				mullvadBlocked: false,
				selectedIndices: [0],
				onSearch,
				onReadSource,
				onToggleSource,
				onAttach,
				onClose,
			},
		});

		const panel = screen.getByTestId("private-research-panel");
		expect(panel.tagName).toBe("SECTION");
		expect(panel.className).toContain("glass-bar");

		const input = screen.getByTestId("research-query-input");
		expect(input.className).toContain("text-[16px]");
		expect(input.className).not.toContain("md:text-[14px]");

		const runBtn = screen.getByTestId("research-run-btn");
		expect(runBtn.className).toContain("min-h-[44px]");
		await fireEvent.click(runBtn);
		expect(onSearch).toHaveBeenCalledWith("svelte runes");

		const readBtns = screen.getAllByTestId("research-read-btn");
		expect(readBtns).toHaveLength(2);
		const firstReadBtn = readBtns[0];
		if (!firstReadBtn) throw new Error("Missing first read button");
		await fireEvent.click(firstReadBtn);
		expect(onReadSource).toHaveBeenCalledWith(0);

		const attachBtn = screen.getByTestId("research-attach-btn");
		await fireEvent.click(attachBtn);
		expect(onAttach).toHaveBeenCalledWith([0]);
	});

	it("renders native <dialog>.showModal() bottom sheet with .glass-dialog on mobile/coarse pointer", () => {
		mockMatchMedia(true);
		const showModalSpy = vi.fn(function (this: HTMLDialogElement) {
			this.setAttribute("open", "");
		});
		HTMLDialogElement.prototype.showModal = showModalSpy;

		render(PrivateResearchPanel, {
			props: {
				mode: "code",
				targetLabel: "Attach selected sources to next message",
				searchResult: null,
				busy: false,
				mullvadAvailable: true,
				mullvadBlocked: false,
				onSearch: vi.fn(),
				onReadSource: vi.fn(),
				onClose: vi.fn(),
			},
		});

		const panel = screen.getByTestId("private-research-panel");
		expect(panel.tagName).toBe("DIALOG");
		expect(panel.className).toContain("glass-dialog");
		expect(showModalSpy).toHaveBeenCalledTimes(1);
	});

	it("shows fail-closed banner and disables search submission when Mullvad is blocked", () => {
		const onSearch = vi.fn();

		render(PrivateResearchPanel, {
			props: {
				mode: "code",
				targetLabel: "Attach selected sources to next message",
				query: "test query",
				searchResult: null,
				busy: false,
				mullvadAvailable: false,
				mullvadBlocked: true,
				onSearch,
				onReadSource: vi.fn(),
				onClose: vi.fn(),
			},
		});

		const banner = screen.getByTestId("research-blocked-banner");
		expect(banner.textContent).toContain(
			"Mullvad tunnel unverified — web search blocked (fail-closed)",
		);
		expect(
			(screen.getByTestId("research-run-btn") as HTMLButtonElement).disabled,
		).toBe(true);
		expect(
			(screen.getByTestId("research-query-input") as HTMLInputElement).disabled,
		).toBe(true);
	});

	it("runs client-side secret pre-check and opens SecretReviewModal before dispatching search", async () => {
		const onSearch = vi.fn();

		render(PrivateResearchPanel, {
			props: {
				mode: "code",
				targetLabel: "Attach selected sources to next message",
				query: `how to rotate ${FAKE_ANTHROPIC_KEY}`,
				searchResult: null,
				busy: false,
				mullvadAvailable: true,
				mullvadBlocked: false,
				onSearch,
				onReadSource: vi.fn(),
				onClose: vi.fn(),
			},
		});

		await fireEvent.click(screen.getByTestId("research-run-btn"));
		expect(onSearch).not.toHaveBeenCalled();
		expect(screen.getByTestId("secret-review-modal")).toBeTruthy();

		// Click "Mask secrets & send"
		await fireEvent.click(screen.getByTestId("secret-redact-send"));
		expect(onSearch).toHaveBeenCalledTimes(1);
		const sentQuery = onSearch.mock.calls[0]?.[0] as string;
		expect(sentQuery).not.toContain(FAKE_ANTHROPIC_KEY);
		expect(sentQuery).toContain("[REDACTED:");
	});
});

describe("ChatResearchPanel adapter", () => {
	it("passes dynamic providerLabel into targetLabel with zero hardcoded NodeCode copy", () => {
		render(ChatResearchPanel, {
			props: {
				researchExit: "verified",
				query: "svelte runes",
				result: sampleResult,
				includeSources: false,
				busy: false,
				providerLabel: "Claude Sonnet",
				onQueryInput: vi.fn(),
				onSearch: vi.fn(),
				onReadSource: vi.fn(),
				onClose: vi.fn(),
			},
		});

		const panel = screen.getByTestId("private-research-panel");
		expect(panel.textContent).toContain(
			"Send reviewed excerpts to Claude Sonnet with my next message",
		);
		expect(panel.textContent).not.toContain("NodeCode");
	});
});

describe("Code InputArea glass dock & research chip", () => {
	it("renders Liquid Glass dock, research trigger, removable chip, and includes researchId on send", async () => {
		const onToggleResearch = vi.fn();
		const onClearResearch = vi.fn();
		submitPromptSpy.mockResolvedValue({
			requestId: "req-1",
			accepted: Promise.resolve(true),
			recovered: false,
		});

		const { container } = render(InputArea, {
			props: {
				researchOpen: false,
				attachedResearch: {
					searchId: "search-123",
					sourceIndices: [0, 1],
					query: "svelte runes",
				},
				onToggleResearch,
				onClearResearch,
			},
		});

		const inputRow = container.querySelector("#input-row");
		expect(inputRow?.className).toContain("glass-bar");

		const textarea = container.querySelector("#input") as HTMLTextAreaElement;
		expect(textarea.placeholder).not.toContain("OpenCode");

		const researchBtn = screen.getByTestId("code-research-btn");
		await fireEvent.click(researchBtn);
		expect(onToggleResearch).toHaveBeenCalledTimes(1);

		const chip = screen.getByTestId("attached-research-chip");
		expect(chip.textContent).toContain("Research (2 sources)");

		// Type and send a prompt — verify outgoing WS payload includes researchId + researchSourceIndices
		await fireEvent.input(textarea, {
			target: { value: "Summarize the attached docs" },
		});
		const sendBtn = container.querySelector("#send") as HTMLButtonElement;
		await fireEvent.click(sendBtn);

		await waitFor(() => {
			expect(submitPromptSpy).toHaveBeenCalledTimes(1);
		});
		expect(submitPromptSpy.mock.calls[0]?.[0]).toMatchObject({
			type: "message",
			text: "Summarize the attached docs",
			researchId: "search-123",
			researchSourceIndices: [0, 1],
		});
		await waitFor(() => {
			expect(onClearResearch).toHaveBeenCalledTimes(1);
		});
	});

	it("allows removing attached research chip directly", async () => {
		const onClearResearch = vi.fn();
		render(InputArea, {
			props: {
				attachedResearch: {
					searchId: "search-999",
					sourceIndices: [0],
				},
				onClearResearch,
			},
		});

		expect(screen.getByTestId("attached-research-chip").textContent).toContain(
			"Research (1 source)",
		);
		await fireEvent.click(screen.getByTestId("remove-research-chip-btn"));
		expect(onClearResearch).toHaveBeenCalledTimes(1);
	});
});

describe("conversation controller 422 SECRET_DETECTED search handling", () => {
	it("opens SecretReviewModal on 422 SECRET_DETECTED and retries with allowSecretsOnce on send_anyway", async () => {
		const searchWeb = vi
			.fn()
			.mockRejectedValueOnce(
				new ChatApiError(
					422,
					"Blocked outbound research request containing 1 potential secret.",
					"SECRET_DETECTED",
					{
						matches: [
							{
								source: "Research Query",
								category: "provider_api_key",
								label: "API Key",
								maskedPreview: "sk-ant-***",
							},
						],
					},
				),
			)
			.mockResolvedValueOnce(sampleResult);

		const mockApi = {
			searchWeb,
		} as unknown as ChatApiClient;

		const controller = createConversationController({ api: mockApi });
		controller.state.chat = {
			id: "11111111-1111-4111-8111-111111111111",
			title: "Research Chat",
			updatedAt: Date.now(),
			temporary: false,
			messages: [],
		};
		controller.state.searchQuery = "encoded secret query";

		controller.search("encoded secret query");

		await waitFor(() => {
			expect(controller.state.secretReview).not.toBeNull();
		});
		expect(controller.state.secretReview?.matches).toHaveLength(1);
		expect(controller.state.secretReview?.localModelHint).toBeUndefined();

		controller.resolveSecretReview("send_anyway");
		flushSync();

		await waitFor(() => {
			expect(searchWeb).toHaveBeenCalledTimes(2);
		});
		expect(searchWeb).toHaveBeenLastCalledWith(
			"11111111-1111-4111-8111-111111111111",
			"encoded secret query",
			{ allowSecretsOnce: true },
		);
		expect(controller.state.searchResult).toEqual(sampleResult);
	});
});
