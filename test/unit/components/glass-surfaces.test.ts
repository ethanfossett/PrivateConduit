// ─── Track 1 Glass Surfaces, <dialog> Migrations & Rebrand Tests ─────────────
// Verifies Wave 2 Track 1 upgrades:
// 1. SettingsPanel migrated to native <dialog>.showModal() with .glass-dialog
// 2. SettingsAppearanceTab featured Dark/Light Glass cards + system/transparency toggles
// 3. VcsPanel migrated to native <dialog>.showModal() with .glass-dialog
// 4. DashboardPage & PinPage Liquid Glass chrome, BrandMark, accessible status pills
// 5. AssistantMessage removes scrolling backdrop-blur-sm GPU trap
// 6. SecretReviewModal, Sidebar, SessionItem, ProjectSwitcher rebrand & neon-pink removal

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { flushSync, tick } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/lib/frontend/stores/ws.svelte.js", async () => {
	const actual = await vi.importActual<
		typeof import("../../../src/lib/frontend/stores/ws.svelte.js")
	>("../../../src/lib/frontend/stores/ws.svelte.js");
	return {
		...actual,
		wsSend: vi.fn(() => true),
		onFileBrowser: vi.fn(() => () => {}),
	};
});

import AssistantMessage from "../../../src/lib/frontend/components/chat/AssistantMessage.svelte";
import VcsPanel from "../../../src/lib/frontend/components/file/VcsPanel.svelte";
import SecretReviewModal from "../../../src/lib/frontend/components/input/SecretReviewModal.svelte";
import Sidebar from "../../../src/lib/frontend/components/layout/Sidebar.svelte";
import SettingsPanel from "../../../src/lib/frontend/components/overlays/SettingsPanel.svelte";
import SettingsAppearanceTab from "../../../src/lib/frontend/components/overlays/settings/SettingsAppearanceTab.svelte";
import DashboardPage from "../../../src/lib/frontend/pages/DashboardPage.svelte";
import PinPage from "../../../src/lib/frontend/pages/PinPage.svelte";
import {
	DEFAULT_LIGHT_THEME_ID,
	DEFAULT_THEME_ID,
	type ThemeDefinition,
	themeState,
} from "../../../src/lib/frontend/stores/theme.svelte.js";
import { uiState } from "../../../src/lib/frontend/stores/ui.svelte.js";
import { versionState } from "../../../src/lib/frontend/stores/version.svelte.js";

const DARK_GLASS_THEME: ThemeDefinition = {
	name: "Private Conduit Dark Glass",
	author: "Private Conduit",
	variant: "dark",
	surface: "glass",
	base00: "0b0f17",
	base01: "131a28",
	base02: "182133",
	base03: "7c8ba1",
	base04: "94a3b8",
	base05: "f1f5f9",
	base06: "f8fafc",
	base07: "ffffff",
	base08: "f87171",
	base09: "fbbf24",
	base0A: "fbbf24",
	base0B: "34d399",
	base0C: "38bdf8",
	base0D: "60a5fa",
	base0E: "a78bfa",
	base0F: "f472b6",
};

const LIGHT_GLASS_THEME: ThemeDefinition = {
	name: "Private Conduit Light Glass",
	author: "Private Conduit",
	variant: "light",
	surface: "glass",
	base00: "eef2f7",
	base01: "ffffff",
	base02: "f6f8fb",
	base03: "526074",
	base04: "475569",
	base05: "0f172a",
	base06: "090d14",
	base07: "020617",
	base08: "b91c1c",
	base09: "9a4306",
	base0A: "9a4306",
	base0B: "047857",
	base0C: "0369a1",
	base0D: "1d4ed8",
	base0E: "6d28d9",
	base0F: "be185d",
};

const CLASSIC_SOLID_THEME: ThemeDefinition = {
	name: "Nord",
	author: "Nord",
	variant: "dark",
	surface: "solid",
	base00: "2e3440",
	base01: "3b4252",
	base02: "434c5e",
	base03: "4c566a",
	base04: "d8dee9",
	base05: "e5e9f0",
	base06: "eceff4",
	base07: "8fbcbb",
	base08: "bf616a",
	base09: "d08770",
	base0A: "ebcb8b",
	base0B: "a3be8c",
	base0C: "88c0d0",
	base0D: "81a1c1",
	base0E: "b48ead",
	base0F: "5e81ac",
};

describe("Track 1 Liquid Glass surfaces, native <dialog> migrations, and Private Conduit rebrand", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		Object.defineProperty(window, "matchMedia", {
			configurable: true,
			writable: true,
			value: vi.fn(() => ({
				matches: false,
				media: "",
				onchange: null,
				addEventListener: vi.fn(),
				removeEventListener: vi.fn(),
				addListener: vi.fn(),
				removeListener: vi.fn(),
				dispatchEvent: vi.fn(),
			})),
		});
		themeState.themes = {
			[DEFAULT_THEME_ID]: DARK_GLASS_THEME,
			[DEFAULT_LIGHT_THEME_ID]: LIGHT_GLASS_THEME,
			nord: CLASSIC_SOLID_THEME,
		};
		themeState.customThemeIds = [];
		themeState.currentThemeId = DEFAULT_THEME_ID;
		themeState.themesLoaded = true;
		themeState.followSystemTheme = false;
		themeState.reducedTransparency = false;
		uiState.confirmDialog = null;
		uiState.mobileSidebarOpen = false;
		versionState.current = "2.0.0";
		versionState.latest = "2.1.0";
	});

	afterEach(() => {
		cleanup();
		document.documentElement.classList.remove(
			"reduced-transparency",
			"theme-glass",
			"light-theme",
			"dark-theme",
		);
	});

	it("renders SettingsPanel as a native <dialog class='glass-dialog'> with Escape and backdrop close", async () => {
		const onClose = vi.fn();
		const { container } = render(SettingsPanel, {
			props: { visible: true, initialTab: "appearance", onClose },
		});
		flushSync();
		await tick();

		const dialog = container.querySelector("dialog#settings-panel");
		expect(dialog).not.toBeNull();
		expect(dialog?.className).toContain("glass-dialog");

		await fireEvent.keyDown(dialog as Element, { key: "Escape" });
		expect(onClose).toHaveBeenCalledTimes(1);

		await fireEvent.click(dialog as Element);
		expect(onClose).toHaveBeenCalledTimes(2);
	});

	it("renders SettingsAppearanceTab with Featured Liquid Glass cards, toggles, and collapsible Classic Solid themes", async () => {
		render(SettingsAppearanceTab);
		flushSync();
		await tick();

		expect(
			screen.getByTestId(`featured-theme-${DEFAULT_THEME_ID}`),
		).toBeTruthy();
		expect(
			screen.getByTestId(`featured-theme-${DEFAULT_LIGHT_THEME_ID}`),
		).toBeTruthy();

		// Switch to Light Glass
		await fireEvent.click(
			screen.getByTestId(`featured-theme-${DEFAULT_LIGHT_THEME_ID}`),
		);
		expect(themeState.currentThemeId).toBe(DEFAULT_LIGHT_THEME_ID);

		// Toggle Reduce transparency
		const reduceToggle = screen.getByRole("switch", {
			name: /Reduce transparency/i,
		});
		await fireEvent.click(reduceToggle);
		expect(themeState.reducedTransparency).toBe(true);
		expect(
			document.documentElement.classList.contains("reduced-transparency"),
		).toBe(true);

		// Toggle Follow system appearance
		const followToggle = screen.getByRole("switch", {
			name: /Follow system appearance/i,
		});
		await fireEvent.click(followToggle);
		expect(themeState.followSystemTheme).toBe(true);

		// Expand Classic Solid Themes
		expect(screen.queryByText("Nord")).toBeNull();
		await fireEvent.click(screen.getByTestId("classic-themes-toggle"));
		expect(screen.getByText("Nord")).toBeTruthy();
	});

	it("renders VcsPanel on native <dialog> with .glass-dialog", async () => {
		const onClose = vi.fn();
		const { container } = render(VcsPanel, {
			props: { visible: true, onClose },
		});
		flushSync();
		await tick();

		const dialog = container.querySelector('dialog[data-testid="vcs-panel"]');
		expect(dialog).not.toBeNull();
		expect(dialog?.className).toContain("glass-dialog");

		await fireEvent.keyDown(dialog as Element, { key: "Escape" });
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("renders DashboardPage with Private Conduit branding, Workspace modes nav, and accessible status labels (zero raw emojis)", () => {
		const { container } = render(DashboardPage, {
			props: {
				initialProjects: [
					{
						slug: "demo",
						title: "Demo App",
						path: "/srv/demo",
						status: "ready",
						isProcessing: true,
						sessions: 2,
						clients: 1,
					},
					{
						slug: "broken",
						title: "Broken App",
						path: "/srv/broken",
						status: "error",
						error: "Disconnected",
						isProcessing: false,
						sessions: 0,
						clients: 0,
					},
				],
				initialVersion: "2.0.0",
			},
		});

		expect(
			screen.getByRole("heading", { name: "Private Conduit" }),
		).toBeTruthy();
		expect(
			screen.getByRole("navigation", { name: "Workspace modes" }),
		).toBeTruthy();
		expect(screen.getByText("Working")).toBeTruthy();
		expect(screen.getByText("Error")).toBeTruthy();
		expect(container.textContent).not.toMatch(/[⏳❌⚡🟢⏸]/u);
	});

	it("renders PinPage inside .glass-modal over .glass-canvas with safe-area-inset-top and Private Conduit heading", () => {
		const { container } = render(PinPage);
		expect(
			screen.getByRole("heading", { name: "Private Conduit" }),
		).toBeTruthy();
		const canvas = container.querySelector(".glass-canvas");
		expect(canvas?.className).toContain("safe-area-inset-top");
		expect(container.querySelector(".glass-modal")).not.toBeNull();
	});

	it("removes all backdrop-blur-sm classes from AssistantMessage scrolling action buttons", () => {
		const { container } = render(AssistantMessage, {
			props: {
				message: {
					type: "assistant",
					uuid: "msg-1",
					messageId: "m-1",
					rawText: "Hello",
					html: "<p>Hello</p>",
					finalized: true,
				},
			},
		});

		const buttons = container.querySelectorAll(".msg-actions button");
		expect(buttons.length).toBe(3);
		for (const btn of buttons) {
			expect(btn.className).not.toContain("backdrop-blur");
		}
	});

	it("renders SecretReviewModal with .glass-dialog and Private Conduit copy", () => {
		const { container } = render(SecretReviewModal, {
			props: {
				open: true,
				providerLabel: "OpenAI",
				matches: [
					{
						id: "m1",
						kind: "provider_api_key",
						label: "API Key",
						source: "prompt",
						maskedPreview: "sk-••••1234",
						rawValue: "sk-test-1234",
						start: 0,
						end: 12,
					},
				],
				onRedactAndSend: vi.fn(),
				onSendAnyway: vi.fn(),
				onCancel: vi.fn(),
			},
		});

		const dialog = container.querySelector(
			'dialog[data-testid="secret-review-modal"]',
		);
		expect(dialog?.className).toContain("glass-dialog");
		expect(container.textContent).toContain("Private Conduit paused this send");
	});

	it("renders Sidebar with Private Conduit brand, version, no external npm link, and calm sapphire active styles", () => {
		const { container } = render(Sidebar);
		expect(container.textContent).toContain("Private Conduit");
		expect(container.textContent).toContain("Private Conduit v2.0.0");
		expect(container.querySelector('a[href*="npmjs.com"]')).toBeNull();

		const overlay = container.querySelector("#sidebar-overlay");
		expect(overlay?.className).toContain("var(--glass-scrim)");
		expect(overlay?.className).not.toContain("overlay-rgb");

		// Verify neon pink active bars are eliminated from SessionItem and ProjectSwitcher
		const sessionItemSrc = readFileSync(
			resolve(
				process.cwd(),
				"src/lib/frontend/components/session/SessionItem.svelte",
			),
			"utf8",
		);
		const projectSwitcherSrc = readFileSync(
			resolve(
				process.cwd(),
				"src/lib/frontend/components/project/ProjectSwitcher.svelte",
			),
			"utf8",
		);
		expect(sessionItemSrc).not.toContain("255,45,123");
		expect(projectSwitcherSrc).not.toContain("255,45,123");
	});
});
