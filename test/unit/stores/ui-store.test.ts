// ─── UI Store Tests ──────────────────────────────────────────────────────────
import { beforeEach, describe, expect, it, vi } from "vitest";

// Must mock localStorage BEFORE the store module is loaded.
// vi.hoisted runs before any imports are resolved.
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
	// Must be set immediately (before import resolution)
	Object.defineProperty(globalThis, "localStorage", {
		value: mock,
		writable: true,
		configurable: true,
	});
	return mock;
});

import {
	collapseSidebar,
	confirm,
	dismissToast,
	expandSidebar,
	removeBanner,
	resetProjectUI,
	resolveConfirm,
	setSidebarPanel,
	showBanner,
	showToast,
	toggleSidebar,
	uiState,
} from "../../../src/lib/frontend/stores/ui.svelte.js";
import type { BannerConfig } from "../../../src/lib/frontend/types.js";

// ─── Reset state before each test ───────────────────────────────────────────

beforeEach(() => {
	// Reset UI state
	uiState.sidebarCollapsed = false;
	uiState.sidebarPanel = "sessions";
	uiState.mobileSidebarOpen = false;
	uiState.toasts = [];
	uiState.confirmDialog = null;
	uiState.banners = [];
	uiState.lightboxSrc = null;
	uiState.contextPercent = 0;
	uiState.clientCount = 0;

	localStorageMock.clear();
	vi.clearAllMocks();
	vi.useFakeTimers();
});

// ─── Sidebar actions ────────────────────────────────────────────────────────

describe("collapseSidebar", () => {
	it("sets sidebarCollapsed to true", () => {
		collapseSidebar();
		expect(uiState.sidebarCollapsed).toBe(true);
	});

	it("persists to localStorage", () => {
		collapseSidebar();
		expect(localStorageMock.setItem).toHaveBeenCalledWith(
			"sidebar-collapsed",
			"true",
		);
	});
});

describe("expandSidebar", () => {
	it("sets sidebarCollapsed to false", () => {
		uiState.sidebarCollapsed = true;
		expandSidebar();
		expect(uiState.sidebarCollapsed).toBe(false);
	});

	it("persists to localStorage", () => {
		expandSidebar();
		expect(localStorageMock.setItem).toHaveBeenCalledWith(
			"sidebar-collapsed",
			"false",
		);
	});
});

describe("toggleSidebar", () => {
	it("collapses when expanded", () => {
		uiState.sidebarCollapsed = false;
		toggleSidebar();
		expect(uiState.sidebarCollapsed).toBe(true);
	});

	it("expands when collapsed", () => {
		uiState.sidebarCollapsed = true;
		toggleSidebar();
		expect(uiState.sidebarCollapsed).toBe(false);
	});
});

// ─── Toast actions ──────────────────────────────────────────────────────────

describe("showToast", () => {
	it("adds a toast with default options", () => {
		showToast("Hello");
		expect(uiState.toasts).toHaveLength(1);
		// biome-ignore lint/style/noNonNullAssertion: safe — guarded by length check
		expect(uiState.toasts[0]!.message).toBe("Hello");
		// biome-ignore lint/style/noNonNullAssertion: safe — guarded by length check
		expect(uiState.toasts[0]!.variant).toBe("default");
		// biome-ignore lint/style/noNonNullAssertion: safe — guarded by length check
		expect(uiState.toasts[0]!.duration).toBe(7000);
	});

	it("accepts custom options", () => {
		showToast("Warning", { duration: 5000, variant: "warn" });
		// biome-ignore lint/style/noNonNullAssertion: safe — guarded by length check
		expect(uiState.toasts[0]!.variant).toBe("warn");
		// biome-ignore lint/style/noNonNullAssertion: safe — guarded by length check
		expect(uiState.toasts[0]!.duration).toBe(5000);
	});

	it("auto-dismisses after duration", () => {
		showToast("Temp", { duration: 1000 });
		expect(uiState.toasts).toHaveLength(1);
		vi.advanceTimersByTime(1000);
		expect(uiState.toasts).toHaveLength(0);
	});
});

describe("dismissToast", () => {
	it("removes toast by id", () => {
		showToast("A");
		showToast("B");
		// biome-ignore lint/style/noNonNullAssertion: safe — guarded by length check
		const idToRemove = uiState.toasts[0]!.id;
		dismissToast(idToRemove);
		expect(uiState.toasts).toHaveLength(1);
		// biome-ignore lint/style/noNonNullAssertion: safe — guarded by length check
		expect(uiState.toasts[0]!.message).toBe("B");
	});
});

// ─── Confirm dialog ─────────────────────────────────────────────────────────

describe("confirm", () => {
	it("sets confirmDialog state", () => {
		confirm("Are you sure?");
		expect(uiState.confirmDialog).not.toBeNull();
		expect(uiState.confirmDialog?.text).toBe("Are you sure?");
		expect(uiState.confirmDialog?.actionLabel).toBe("Confirm");
	});

	it("accepts custom action label", () => {
		confirm("Delete?", "Delete");
		expect(uiState.confirmDialog?.actionLabel).toBe("Delete");
	});
});

describe("resolveConfirm", () => {
	it("resolves the confirm promise with true", async () => {
		const p = confirm("Sure?");
		resolveConfirm(true);
		const result = await p;
		expect(result).toBe(true);
		expect(uiState.confirmDialog).toBeNull();
	});

	it("resolves the confirm promise with false", async () => {
		const p = confirm("Sure?");
		resolveConfirm(false);
		const result = await p;
		expect(result).toBe(false);
	});

	it("does nothing if no dialog is active", () => {
		resolveConfirm(true); // Should not throw
	});
});

// ─── Banner actions ─────────────────────────────────────────────────────────

describe("showBanner", () => {
	it("adds a banner", () => {
		const banner: BannerConfig = {
			id: "b1",
			variant: "update",
			icon: "arrow-up",
			text: "Update available",
			dismissible: true,
		};
		showBanner(banner);
		expect(uiState.banners).toHaveLength(1);
	});

	it("does not duplicate banners with same id", () => {
		const banner: BannerConfig = {
			id: "b1",
			variant: "update",
			icon: "arrow-up",
			text: "Update",
			dismissible: true,
		};
		showBanner(banner);
		showBanner(banner);
		expect(uiState.banners).toHaveLength(1);
	});
});

describe("removeBanner", () => {
	it("removes banner by id", () => {
		showBanner({
			id: "b1",
			variant: "update",
			icon: "i",
			text: "t",
			dismissible: true,
		});
		showBanner({
			id: "b2",
			variant: "onboarding",
			icon: "i",
			text: "t",
			dismissible: true,
		});
		removeBanner("b1");
		expect(uiState.banners).toHaveLength(1);
		// biome-ignore lint/style/noNonNullAssertion: safe — guarded by length check
		expect(uiState.banners[0]!.id).toBe("b2");
	});
});

// ─── Sidebar panel switching ────────────────────────────────────────────────

describe("setSidebarPanel", () => {
	it("switches from sessions to files", () => {
		setSidebarPanel("files");
		expect(uiState.sidebarPanel).toBe("files");
	});

	it("switches from files to sessions", () => {
		uiState.sidebarPanel = "files";
		setSidebarPanel("sessions");
		expect(uiState.sidebarPanel).toBe("sessions");
	});

	it("is idempotent", () => {
		setSidebarPanel("files");
		setSidebarPanel("files");
		expect(uiState.sidebarPanel).toBe("files");
	});
});

describe("fileBrowserOpen removal", () => {
	it("uiState does not have fileBrowserOpen property", () => {
		expect("fileBrowserOpen" in uiState).toBe(false);
	});
});

describe("resetProjectUI resets sidebarPanel", () => {
	it("resets sidebarPanel to sessions", () => {
		uiState.sidebarPanel = "files";
		resetProjectUI();
		expect(uiState.sidebarPanel).toBe("sessions");
	});
});
