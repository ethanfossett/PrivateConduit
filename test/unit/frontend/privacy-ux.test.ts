import { render as renderSsr } from "svelte/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import PrivacySheet from "../../../src/lib/frontend/components/privacy/PrivacySheet.svelte";
import PrivacyStatusPill from "../../../src/lib/frontend/components/privacy/PrivacyStatusPill.svelte";
import {
	buildPrivacyViewModel,
	clearBrowserPrivacyData,
	lockAndLogout,
} from "../../../src/lib/frontend/components/privacy/privacy-model.js";
import {
	chatHandoff,
	codeToChatHandoff,
	stageChatHandoff,
	stageCodeToChatHandoff,
} from "../../../src/lib/frontend/stores/chat-handoff.svelte.js";
import {
	draftKey,
	loadDraft,
	saveDraft,
} from "../../../src/lib/frontend/utils/drafts.js";

function createMemoryStorage() {
	const map = new Map<string, string>();
	return {
		get length() {
			return map.size;
		},
		key(index: number) {
			return Array.from(map.keys())[index] ?? null;
		},
		getItem(key: string) {
			return map.has(key) ? (map.get(key) ?? null) : null;
		},
		setItem(key: string, value: string) {
			map.set(key, value);
		},
		removeItem(key: string) {
			map.delete(key);
		},
		clear() {
			map.clear();
		},
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("buildPrivacyViewModel (Plain-English Privacy UX)", () => {
	it("produces plain-English labels for Code on local model + Bubblewrap sandbox", () => {
		const vm = buildPrivacyViewModel({
			surface: "code",
			locality: "local",
			providerName: "Ollama",
			readOnly: false,
			sandboxed: true,
		});
		expect(vm.destinationLabel).toBe("On-Device Only");
		expect(vm.destinationTone).toBe("safe");
		expect(vm.accessLabel).toBe("Sandboxed Folder");
		expect(vm.overallTone).toBe("safe");
		expect(vm.secretScanActive).toBe(false);
	});

	it("produces plain-English labels for Code on proxy-hosted cloud + host runtime", () => {
		const vm = buildPrivacyViewModel({
			surface: "code",
			locality: "proxy-hosted",
			providerName: "Anthropic",
			readOnly: false,
			sandboxed: false,
		});
		expect(vm.destinationLabel).toBe("Local Proxy → Cloud");
		expect(vm.destinationTone).toBe("caution");
		expect(vm.accessLabel).toBe("Full Host Access");
		expect(vm.overallTone).toBe("caution");
		expect(vm.secretScanActive).toBe(true);
	});

	it("highlights Read-Only access in Code", () => {
		const vm = buildPrivacyViewModel({
			surface: "code",
			locality: "local",
			readOnly: true,
			sandboxed: false,
		});
		expect(vm.accessLabel).toBe("Read-Only");
		expect(vm.accessTone).toBe("info");
		expect(vm.overallTone).toBe("safe");
	});

	it("produces plain-English labels for Chat retention and Cloud provider", () => {
		const saved = buildPrivacyViewModel({
			surface: "chat",
			locality: "hosted",
			providerName: "Cyber v1",
			temporary: false,
		});
		expect(saved.destinationLabel).toBe("Cloud (Cyber v1)");
		expect(saved.retentionLabel).toBe("Saved Locally");
		expect(saved.secretScanActive).toBe(true);

		const temp = buildPrivacyViewModel({
			surface: "chat",
			locality: "local",
			temporary: true,
		});
		expect(temp.destinationLabel).toBe("On-Device Only");
		expect(temp.retentionLabel).toBe("Temporary (Not Saved)");
		expect(temp.overallTone).toBe("safe");
	});
});

describe("PrivacyStatusPill & PrivacySheet SSR rendering", () => {
	it("renders PrivacyStatusPill with stable testid and human labels (no raw bwrap/host jargon)", () => {
		const { body } = renderSsr(PrivacyStatusPill, {
			props: {
				surface: "code",
				locality: "hosted",
				providerName: "Anthropic",
				readOnly: false,
				sandboxed: true,
				onclick: vi.fn(),
			},
		});
		expect(body).toContain('data-testid="privacy-status-pill"');
		expect(body).toContain("Cloud (Anthropic)");
		expect(body).toContain("Sandboxed Folder");
		expect(body).not.toContain("bwrap");
	});

	it("renders PrivacySheet with all 3 plain-English sections and stable testids for Code", () => {
		const { body } = renderSsr(PrivacySheet, {
			props: {
				open: true,
				surface: "code",
				locality: "hosted",
				providerName: "Anthropic",
				readOnly: true,
				sandboxPosture: {
					sandboxed: false,
					sandboxMode: "host",
					networkIsolated: false,
				},
				onToggleReadOnly: vi.fn(),
				onClose: vi.fn(),
			},
		});
		expect(body).toContain('data-testid="privacy-sheet"');
		expect(body).toContain('data-testid="privacy-readonly-toggle"');
		expect(body).toContain('data-testid="privacy-clear-drafts"');
		expect(body).toContain('data-testid="privacy-logout-btn"');
		expect(body).toContain("Running directly on host");
		expect(body).toContain("deploy/code/run-opencode.sh");
		expect(body).toContain("Blocks file edits, git changes, terminal commands");
	});

	it("renders Chat PDF excerpt explanation and auto-delete toggle in PrivacySheet", () => {
		const { body } = renderSsr(PrivacySheet, {
			props: {
				open: true,
				surface: "chat",
				locality: "hosted",
				providerName: "Cyber v1",
				filesEnabled: true,
				deleteFilesOnEnd: true,
				onToggleDeleteFilesOnEnd: vi.fn(),
				onClose: vi.fn(),
			},
		});
		expect(body).toContain("Redactions apply to the model excerpt");
		expect(body).toContain("Auto-delete PDF when chat ends");
		expect(body).toContain('data-testid="privacy-auto-delete-pdf"');
	});
});

describe("clearBrowserPrivacyData & lockAndLogout", () => {
	it("clears drafts, :submitted receipts, and handoff payloads", async () => {
		vi.stubGlobal("localStorage", createMemoryStorage());
		const key = draftKey("conversation", "c1");
		saveDraft(key, "unsent secret");
		saveDraft(`${key}:submitted`, '{"requestId":"1"}');
		stageChatHandoff("proj", "handoff text");
		stageCodeToChatHandoff("code handoff");

		const result = await clearBrowserPrivacyData();
		expect(result.draftsCleared).toBeGreaterThanOrEqual(2);
		expect(loadDraft(key)).toBe("");
		expect(loadDraft(`${key}:submitted`)).toBe("");
		expect(chatHandoff.pending).toBeNull();
		expect(codeToChatHandoff.pending).toBeNull();
	});

	it("calls POST /api/auth/logout with x-conduit-request: 1 and navigates to /auth in PIN mode", async () => {
		vi.stubGlobal("localStorage", createMemoryStorage());
		const key = draftKey("proj", "ses-1");
		saveDraft(key, "draft to purge");

		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ ok: true }), { status: 200 }),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ pinEnabled: true }), { status: 200 }),
			);
		const navMock = vi.fn();

		const res = await lockAndLogout({
			fetchImpl: fetchMock,
			navigateFn: navMock,
		});

		expect(fetchMock).toHaveBeenNthCalledWith(
			1,
			"/api/auth/logout",
			expect.objectContaining({
				method: "POST",
				headers: expect.objectContaining({ "x-conduit-request": "1" }),
			}),
		);
		expect(res.ok).toBe(true);
		expect(res.navigatedToAuth).toBe(true);
		expect(navMock).toHaveBeenCalledWith("/auth");
		expect(loadDraft(key)).toBe("");
	});
});
