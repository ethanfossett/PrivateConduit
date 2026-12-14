// ─── Track 3 Wave 2: Shared-Boundary Integration Tests ───────────────────────
// Verifies Carbon Wave 2 wiring across InputArea, SecretReviewModal,
// ModelSelector, and Header:
// 1. Hosted models gate outbound secrets with SecretReviewModal (Cancel, Redact & Send, Send anyway)
// 2. Local models send with zero SecretReviewModal friction even when text contains secret tokens
// 3. Manual sensitive @.env references require explicit confirmation before fetching
// 4. Read-Only / Plan composer pill toggles set_read_only + plan agent restore
// 5. ModelSelector classifies CCS loopback (127.0.0.1:8317) as Hosted (Proxy) and Ollama loopback as Local
// 6. Header surfaces Track 1 Sandbox posture (bwrap vs Host) and Read-Only badges

import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/svelte";
import { flushSync } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const wsSendSpy = vi.fn((..._args: unknown[]) => true);
const submitPromptSpy = vi.fn();
const fetchFileContentSpy = vi.fn();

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
	fetchFileContent: (...args: unknown[]) => fetchFileContentSpy(...args),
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

import InputArea from "../../../src/lib/frontend/components/input/InputArea.svelte";
import Header from "../../../src/lib/frontend/components/layout/Header.svelte";
import ModelSelector from "../../../src/lib/frontend/components/model/ModelSelector.svelte";
import {
	clearDiscoveryState,
	discoveryState,
	setActiveModel,
} from "../../../src/lib/frontend/stores/discovery.svelte.js";
import { fileTreeState } from "../../../src/lib/frontend/stores/file-tree.svelte.js";
import { sessionState } from "../../../src/lib/frontend/stores/session.svelte.js";
import {
	resolveConfirm,
	uiState,
} from "../../../src/lib/frontend/stores/ui.svelte.js";

describe("Track 3 Wave 2: Shared-Boundary Integration", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		clearDiscoveryState();
		sessionState.currentId = "ses-wave2";
		fileTreeState.entries = [".env", "src/index.ts"];
		uiState.confirmDialog = null;
		submitPromptSpy.mockResolvedValue({
			requestId: "req-1",
			recovered: false,
			accepted: Promise.resolve(true),
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => ({
				ok: true,
				json: async () => ({
					sandbox: {
						sandboxed: true,
						sandboxMode: "bwrap",
						networkIsolated: true,
					},
				}),
			})),
		);
	});

	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
	});

	it("opens SecretReviewModal on hosted models and supports Cancel, Redact & Send, and Send anyway", async () => {
		discoveryState.providers = [
			{
				id: "openai",
				name: "OpenAI",
				configured: true,
				models: [{ id: "gpt-4.1", name: "GPT-4.1", provider: "openai" }],
			},
		];
		setActiveModel("gpt-4.1", "openai");

		render(InputArea);
		const textarea = document.querySelector<HTMLTextAreaElement>("#input");
		expect(textarea).not.toBeNull();
		if (!textarea) return;

		const rawSecret = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";
		await fireEvent.input(textarea, {
			target: { value: `Check token ${rawSecret}` },
		});

		// 1. Attempt send -> SecretReviewModal blocks submitPrompt
		const sendBtn = document.querySelector<HTMLButtonElement>("#send");
		expect(sendBtn).not.toBeNull();
		if (!sendBtn) return;
		await fireEvent.click(sendBtn);

		await waitFor(() => {
			expect(screen.getByTestId("secret-review-modal")).toBeTruthy();
		});
		expect(submitPromptSpy).not.toHaveBeenCalled();

		// Cancel keeps draft intact without sending
		await fireEvent.click(screen.getByTestId("secret-cancel"));
		await waitFor(() => {
			expect(screen.queryByTestId("secret-review-modal")).toBeNull();
		});
		expect(submitPromptSpy).not.toHaveBeenCalled();
		expect(textarea.value).toContain(rawSecret);

		// 2. Redact matches & Send -> sends redacted token, never raw secret
		await fireEvent.click(sendBtn);
		await waitFor(() => {
			expect(screen.getByTestId("secret-redact-send")).toBeTruthy();
		});
		await fireEvent.click(screen.getByTestId("secret-redact-send"));

		await waitFor(() => {
			expect(submitPromptSpy).toHaveBeenCalledTimes(1);
		});
		const redactedPayload = submitPromptSpy.mock.calls[0]?.[0] as {
			text: string;
		};
		expect(redactedPayload.text).toContain("[REDACTED:provider_api_key]");
		expect(redactedPayload.text).not.toContain(rawSecret);

		// 3. Send anyway -> sends raw text when user explicitly overrides
		await fireEvent.input(textarea, {
			target: { value: `Override ${rawSecret}` },
		});
		await fireEvent.click(sendBtn);
		await waitFor(() => {
			expect(screen.getByTestId("secret-send-anyway")).toBeTruthy();
		});
		await fireEvent.click(screen.getByTestId("secret-send-anyway"));

		await waitFor(() => {
			expect(submitPromptSpy).toHaveBeenCalledTimes(2);
		});
		const unredactedPayload = submitPromptSpy.mock.calls[1]?.[0] as {
			text: string;
		};
		expect(unredactedPayload.text).toBe(`Override ${rawSecret}`);
	});

	it("sends immediately with zero SecretReviewModal friction on local models", async () => {
		discoveryState.providers = [
			{
				id: "ollama",
				name: "Ollama",
				configured: true,
				location: "loopback",
				endpointPort: 11434,
				models: [
					{
						id: "qwen2.5-coder:32b",
						name: "Qwen 2.5 Coder",
						provider: "ollama",
					},
				],
			},
		];
		setActiveModel("qwen2.5-coder:32b", "ollama");

		render(InputArea);
		const textarea = document.querySelector<HTMLTextAreaElement>("#input");
		const sendBtn = document.querySelector<HTMLButtonElement>("#send");
		if (!textarea || !sendBtn) throw new Error("Missing composer elements");

		const rawSecret = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";
		await fireEvent.input(textarea, {
			target: { value: `Local debug ${rawSecret}` },
		});
		await fireEvent.click(sendBtn);

		await waitFor(() => {
			expect(submitPromptSpy).toHaveBeenCalledTimes(1);
		});
		expect(screen.queryByTestId("secret-review-modal")).toBeNull();
	});

	it("prompts explicit confirmation when user manually types sensitive @.env reference", async () => {
		discoveryState.providers = [
			{
				id: "ollama",
				name: "Ollama",
				configured: true,
				location: "loopback",
				models: [{ id: "qwen2.5-coder", name: "Qwen", provider: "ollama" }],
			},
		];
		setActiveModel("qwen2.5-coder", "ollama");

		render(InputArea);
		const textarea = document.querySelector<HTMLTextAreaElement>("#input");
		const sendBtn = document.querySelector<HTMLButtonElement>("#send");
		if (!textarea || !sendBtn) throw new Error("Missing composer elements");

		await fireEvent.input(textarea, {
			target: { value: "Inspect @.env please" },
		});
		await fireEvent.click(sendBtn);

		await waitFor(() => {
			expect(uiState.confirmDialog).not.toBeNull();
		});
		expect(uiState.confirmDialog?.text).toContain("@.env");
		expect(fetchFileContentSpy).not.toHaveBeenCalled();

		// Decline confirmation -> aborts send without reading .env
		resolveConfirm(false);
		await waitFor(() => {
			expect(uiState.confirmDialog).toBeNull();
		});
		expect(fetchFileContentSpy).not.toHaveBeenCalled();
		expect(submitPromptSpy).not.toHaveBeenCalled();
	});

	it("wires Read-Only / Plan toggle pill in composer to set_read_only and plan agent", async () => {
		discoveryState.agents = [
			{ id: "build", name: "Build" },
			{ id: "plan", name: "Plan" },
		];
		discoveryState.activeAgentId = "build";

		render(InputArea);
		const toggleBtn = screen.getByTestId("readonly-toggle-btn");
		expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");

		await fireEvent.click(toggleBtn);
		flushSync();
		expect(toggleBtn.getAttribute("aria-pressed")).toBe("true");
		expect(wsSendSpy).toHaveBeenCalledWith({
			type: "set_read_only",
			enabled: true,
			sessionId: "ses-wave2",
		});
		expect(wsSendSpy).toHaveBeenCalledWith({
			type: "switch_agent",
			agentId: "plan",
			sessionId: "ses-wave2",
		});

		// Toggle off restores "build"
		await fireEvent.click(toggleBtn);
		flushSync();
		expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");
		expect(wsSendSpy).toHaveBeenCalledWith({
			type: "switch_agent",
			agentId: "build",
			sessionId: "ses-wave2",
		});
	});

	it("labels CCS loopback (127.0.0.1:8317) as Hosted (Proxy) and Ollama loopback as Local in ModelSelector", async () => {
		discoveryState.providers = [
			{
				id: "custom-local-proxy",
				name: "Local Endpoint",
				configured: true,
				location: "loopback",
				endpointPort: 8317,
				models: [
					{
						id: "claude-sonnet-4",
						name: "Claude Sonnet 4",
						provider: "custom-local-proxy",
					},
				],
			},
			{
				id: "ollama",
				name: "Ollama",
				configured: true,
				location: "loopback",
				endpointPort: 11434,
				models: [{ id: "llama3.3", name: "Llama 3.3", provider: "ollama" }],
			},
		];
		setActiveModel("claude-sonnet-4", "custom-local-proxy");

		render(ModelSelector);
		expect(screen.getByTestId("model-locality-label").textContent).toContain(
			"Hosted (Proxy)",
		);

		setActiveModel("llama3.3", "ollama");
		flushSync();
		expect(screen.getByTestId("model-locality-label").textContent).toContain(
			"Local",
		);
	});

	it("renders unified plain-English PrivacyStatusPill and PrivacySheet in Header", async () => {
		discoveryState.sessionReadOnly["ses-wave2"] = true;
		render(Header);

		await waitFor(() => {
			expect(screen.getByTestId("privacy-status-pill").textContent).toContain(
				"Read-Only",
			);
		});
		await fireEvent.click(screen.getByTestId("privacy-status-pill"));
		await waitFor(() => {
			expect(screen.getByTestId("privacy-sheet").textContent).toContain(
				"Isolated to this project via Bubblewrap",
			);
		});
	});
});
