// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ChatHeaderBar from "../../../src/lib/frontend/components/chat/ChatHeaderBar.svelte";
import Header from "../../../src/lib/frontend/components/layout/Header.svelte";
import PermissionCard from "../../../src/lib/frontend/components/permissions/PermissionCard.svelte";
import PrivacySheet from "../../../src/lib/frontend/components/privacy/PrivacySheet.svelte";
import PrivacyStatusPill from "../../../src/lib/frontend/components/privacy/PrivacyStatusPill.svelte";
import {
	clearDiscoveryState,
	discoveryState,
	type WebEgressMode,
} from "../../../src/lib/frontend/stores/discovery.svelte.js";
import {
	navigate,
	routerState,
	syncSlugState,
} from "../../../src/lib/frontend/stores/router.svelte.js";
import { sessionState } from "../../../src/lib/frontend/stores/session.svelte.js";
import * as wsStore from "../../../src/lib/frontend/stores/ws.svelte.js";
import type { PermissionRequest } from "../../../src/lib/frontend/types.js";
import type { PermissionId } from "../../../src/lib/shared-types.js";

function makePermission(
	overrides: Partial<PermissionRequest> & {
		toolName: string;
	},
): PermissionRequest {
	return {
		requestId: "per_mullvad_1" as PermissionId,
		sessionId: "ses_privacy_1",
		toolInput: {},
		...overrides,
	};
}

beforeEach(() => {
	clearDiscoveryState();
	sessionState.currentId = "ses_privacy_1";
	routerState.path = "/p/demo-repo/s/ses_privacy_1";
	syncSlugState(routerState.path);
	// Polyfill HTMLDialogElement.showModal/close in jsdom if missing
	if (typeof HTMLDialogElement !== "undefined") {
		if (!HTMLDialogElement.prototype.showModal) {
			HTMLDialogElement.prototype.showModal = function showModal() {
				this.setAttribute("open", "");
			};
		}
		if (!HTMLDialogElement.prototype.close) {
			HTMLDialogElement.prototype.close = function close() {
				this.removeAttribute("open");
			};
		}
	}
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("PrivacyStatusPill & PrivacySheet — 4 WebEgressMode states + Liquid Glass", () => {
	const cases: Array<{
		mode: WebEgressMode;
		label: string;
		title: string;
		toneClass: string;
	}> = [
		{
			mode: "mullvad_verified",
			label: "Mullvad VPN",
			title: "Mullvad VPN Only (Kill-Switch Verified)",
			toneClass: "text-success",
		},
		{
			mode: "offline",
			label: "Offline Sandbox",
			title: "Offline / No Network",
			toneClass: "text-success",
		},
		{
			mode: "mullvad_blocked",
			label: "Mullvad Blocked",
			title: "Mullvad Blocked (Fail-Closed)",
			toneClass: "text-error",
		},
		{
			mode: "direct_host",
			label: "Direct Network",
			title: "Direct Host Network",
			toneClass: "text-warning",
		},
	];

	for (const c of cases) {
		it(`renders ${c.mode} honestly on PrivacyStatusPill and PrivacySheet`, () => {
			const pill = render(PrivacyStatusPill, {
				props: {
					surface: "code",
					locality: "local",
					sandboxed: c.mode !== "direct_host",
					networkIsolated: c.mode !== "direct_host",
					egressMode: c.mode,
					onclick: vi.fn(),
				},
			});

			const btn = pill.getByTestId("privacy-status-pill");
			expect(btn.className).toContain("glass-pill");
			expect(btn.className).toContain(c.toneClass);
			expect(btn.getAttribute("data-egress-mode")).toBe(c.mode);
			expect(pill.getByTestId("privacy-pill-egress").textContent).toContain(
				c.label,
			);
			expect(btn.textContent).not.toContain("bwrap");
			cleanup();

			const sheet = render(PrivacySheet, {
				props: {
					open: true,
					surface: "code",
					locality: "local",
					sandboxPosture: {
						sandboxed: c.mode !== "direct_host",
						sandboxMode: c.mode !== "direct_host" ? "bwrap" : "host",
						networkIsolated: c.mode !== "direct_host",
						webBridge:
							c.mode === "mullvad_verified" || c.mode === "mullvad_blocked"
								? "mullvad-mcp"
								: "none",
						egressMode: c.mode,
					},
					mullvad: {
						configured: true,
						status: c.mode === "mullvad_verified" ? "verified" : "blocked",
						checkedAt: Date.now() - 8_000,
					},
					onClose: vi.fn(),
				},
			});

			const dialog = sheet.getByTestId("privacy-sheet");
			expect(dialog.className).toContain("glass-dialog");
			expect(dialog.className).not.toContain("rgba(var(--overlay-rgb)");
			const egressCard = sheet.getByTestId("privacy-egress-card");
			expect(egressCard.getAttribute("data-egress-mode")).toBe(c.mode);
			expect(egressCard.textContent).toContain("Web & Network Egress");
			expect(egressCard.textContent).toContain(c.label);
			expect(egressCard.textContent).toContain(c.title);
			expect(sheet.getByTestId("privacy-reverify-mullvad").className).toContain(
				"min-h-[44px]",
			);
		});
	}

	it("1-tap Re-verify Mullvad calls GET /api/privacy/research/status?fresh=1 and updates posture live", async () => {
		const now = Date.now();
		discoveryState.sandboxPosture = {
			sandboxed: true,
			sandboxMode: "bwrap",
			networkIsolated: true,
			webBridge: "mullvad-mcp",
			egressMode: "mullvad_blocked",
		};
		discoveryState.mullvadPosture = {
			configured: true,
			status: "blocked",
			checkedAt: now - 15_000,
			errorCode: "exit_unverified",
		};
		discoveryState.webEgressMode = "mullvad_blocked";

		const fetchSpy = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => ({
				mullvad: true,
				configured: true,
				status: "verified",
				checkedAt: now,
				ttlMs: 15_000,
			}),
		});
		vi.stubGlobal("fetch", fetchSpy);

		const { getByTestId } = render(PrivacySheet, {
			props: {
				open: true,
				surface: "code",
				locality: "local",
				onClose: vi.fn(),
			},
		});

		expect(getByTestId("privacy-egress-badge").textContent).toContain(
			"Mullvad Blocked",
		);
		expect(getByTestId("privacy-mullvad-age").textContent).toMatch(
			/Checked \d+s ago/,
		);

		await fireEvent.click(getByTestId("privacy-reverify-mullvad"));

		await waitFor(() => {
			expect(fetchSpy).toHaveBeenCalledWith(
				"/api/privacy/research/status?fresh=1",
				{ credentials: "same-origin" },
			);
			expect(getByTestId("privacy-egress-badge").textContent).toContain(
				"Mullvad VPN",
			);
			expect(getByTestId("privacy-mullvad-age").textContent).toMatch(
				/Verified \d+s ago/,
			);
		});
	});

	it("renders Web & Network Egress card inside Section 1 for Chat surface", () => {
		const { getByTestId } = render(PrivacySheet, {
			props: {
				open: true,
				surface: "chat",
				locality: "local",
				mullvad: {
					configured: true,
					status: "verified",
					checkedAt: Date.now() - 8_000,
				},
				onClose: vi.fn(),
			},
		});

		const card = getByTestId("privacy-egress-card");
		expect(card.getAttribute("data-egress-mode")).toBe("mullvad_verified");
		expect(card.textContent).toContain("Mullvad VPN");
		expect(getByTestId("privacy-mullvad-age").textContent).toContain(
			"Verified 8s ago",
		);
	});
});

describe("Liquid Glass Header & ChatHeaderBar chrome + live posture wiring", () => {
	it("Header uses .glass-bar, Workspace modes switcher, Private Conduit fallback, and live Mullvad posture", async () => {
		routerState.path = "/";
		syncSlugState("/");

		const fetchSpy = vi.fn().mockResolvedValue({
			ok: true,
			json: async () => ({
				sandbox: {
					sandboxed: true,
					sandboxMode: "bwrap",
					networkIsolated: true,
					webBridge: "mullvad-mcp",
					egressMode: "mullvad_verified",
				},
				mullvad: {
					configured: true,
					status: "verified",
					checkedAt: Date.now(),
					ttlMs: 15_000,
				},
			}),
		});
		vi.stubGlobal("fetch", fetchSpy);

		const { container, getByRole, getByTestId } = render(Header);
		const header = container.querySelector("#header");
		expect(header?.className).toContain("glass-bar");
		expect(container.querySelector("#project-name")?.textContent).toContain(
			"Private Conduit",
		);
		expect(getByRole("navigation", { name: "Workspace modes" })).toBeTruthy();

		await waitFor(() => {
			expect(getByTestId("privacy-status-pill").textContent).toContain(
				"Mullvad VPN",
			);
		});
	});

	it("ChatHeaderBar keeps backwards-compatible props, uses .glass-bar, Workspace modes, and renders live Mullvad posture", () => {
		navigate("/chat");
		const { container, getByRole, getByTestId } = render(ChatHeaderBar, {
			props: {
				enabled: true,
				chat: null,
				modelChoice: { id: "local", label: "Qwen Local", local: true },
				busy: false,
				sending: false,
				drawerOpen: false,
				contextEnabled: false,
				showContext: false,
				filesEnabled: false,
				mullvadPosture: {
					configured: true,
					status: "blocked",
					checkedAt: Date.now() - 5_000,
				},
				onOpenPrivacy: vi.fn(),
				onToggleDrawer: vi.fn(),
				onToggleContext: vi.fn(),
				onOpenFiles: vi.fn(),
				onUpdateMetadata: vi.fn(),
				onExport: vi.fn(),
				onDelete: vi.fn(),
			},
		});

		const header = container.querySelector("header");
		expect(header?.className).toContain("glass-bar");
		expect(getByRole("navigation", { name: "Workspace modes" })).toBeTruthy();
		const pill = getByTestId("privacy-status-pill");
		expect(pill.getAttribute("data-egress-mode")).toBe("mullvad_blocked");
		expect(pill.textContent).toContain("Mullvad Blocked");
	});
});

describe("PermissionCard — Mullvad MCP approval UX (no wildcard *)", () => {
	it("shows Via Mullvad VPN badge and Allow Once ONLY (no Always Allow) for private_web_search", async () => {
		const sendSpy = vi.spyOn(wsStore, "wsSend").mockReturnValue(true);

		const { getByTestId, getByRole, queryByText, container } = render(
			PermissionCard,
			{
				props: {
					request: makePermission({
						toolName: "private_mullvad__private_web_search",
						toolInput: {
							metadata: { query: "svelte 5 dialog showModal" },
						},
						always: ["*"],
					}),
				},
			},
		);

		expect(getByTestId("permission-mullvad-badge").textContent).toContain(
			"Via Mullvad VPN",
		);
		expect(container.textContent).toContain(
			"Mullvad Web Search: svelte 5 dialog showModal",
		);
		expect(queryByText(/Always Allow/i)).toBeNull();
		expect(queryByText(/All private_mullvad/i)).toBeNull();

		await fireEvent.click(getByRole("button", { name: "Allow Once" }));
		expect(sendSpy).toHaveBeenCalledWith({
			type: "permission_response",
			requestId: "per_mullvad_1",
			decision: "allow",
		});
	});

	it("shows Allow Once + single-hostname Always allow <host> (and hides wildcard *) for private_web_fetch", async () => {
		const sendSpy = vi.spyOn(wsStore, "wsSend").mockReturnValue(true);

		const { getByTestId, queryByText, container } = render(PermissionCard, {
			props: {
				request: makePermission({
					requestId: "per_mullvad_fetch" as PermissionId,
					toolName: "private_mullvad__private_web_fetch",
					toolInput: {
						metadata: { url: "https://docs.svelte.dev/docs/svelte/overview" },
					},
					always: ["*", "docs.svelte.dev"],
				}),
			},
		});

		expect(getByTestId("permission-mullvad-badge").textContent).toContain(
			"Via Mullvad VPN",
		);
		expect(container.textContent).toContain(
			"Mullvad Web Fetch: docs.svelte.dev",
		);
		expect(queryByText(/All private_mullvad/i)).toBeNull();

		const hostBtn = getByTestId("permission-allow-mullvad-host");
		expect(hostBtn.textContent).toContain("Always allow docs.svelte.dev");
		await fireEvent.click(hostBtn);
		expect(sendSpy).toHaveBeenCalledWith({
			type: "permission_response",
			requestId: "per_mullvad_fetch",
			decision: "allow_always",
			persistScope: "pattern",
			persistPattern: "docs.svelte.dev",
		});
	});

	it("omits single-host persistence when fetch target is wildcard or blocked Tailnet/internal host", () => {
		const { queryByTestId } = render(PermissionCard, {
			props: {
				request: makePermission({
					toolName: "private_mullvad__private_web_fetch",
					toolInput: { metadata: { url: "https://workstation.ts.net/secret" } },
					always: ["*.ts.net", "*"],
				}),
			},
		});

		expect(queryByTestId("permission-allow-mullvad-host")).toBeNull();
	});

	it("highlights high-risk warning when a secret is flagged in a Mullvad query", () => {
		const { getByTestId } = render(PermissionCard, {
			props: {
				request: makePermission({
					toolName: "private_mullvad__private_web_search",
					toolInput: {
						metadata: {
							query: "debug sk-ant-api03-secretvalue1234567890abcdef",
						},
					},
				}),
			},
		});

		expect(getByTestId("permission-mullvad-badge").textContent).toContain(
			"Via Mullvad VPN",
		);
		expect(getByTestId("permission-high-risk-badge").textContent).toContain(
			"High Risk",
		);
		expect(getByTestId("permission-risk-reasons").textContent).toContain(
			"Potential secret in request",
		);
	});
});
