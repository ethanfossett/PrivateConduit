import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PermissionBridge } from "../../../src/lib/bridges/permission-bridge.js";
import { handlePermissionResponse } from "../../../src/lib/handlers/permissions.js";
import {
	handleMessage,
	handleRunCommand,
} from "../../../src/lib/handlers/prompt.js";
import {
	createSilentLogger,
	getLogLevel,
	setLogLevel,
} from "../../../src/lib/logger.js";
import { wireHandlerDeps } from "../../../src/lib/relay/handler-deps-wiring.js";
import { wireTimers } from "../../../src/lib/relay/timer-wiring.js";
import { RateLimiter } from "../../../src/lib/server/rate-limiter.js";
import type { PermissionId } from "../../../src/lib/shared-types.js";
import { createMockHandlerDeps } from "../../helpers/mock-factories.js";

// Mock localStorage before loading frontend Svelte stores
vi.hoisted(() => {
	const storage = new Map<string, string>();
	Object.defineProperty(globalThis, "localStorage", {
		value: {
			getItem: (k: string) => storage.get(k) ?? null,
			setItem: (k: string, v: string) => storage.set(k, v),
			removeItem: (k: string) => storage.delete(k),
			clear: () => storage.clear(),
			get length() {
				return storage.size;
			},
			key: () => null,
		},
		writable: true,
		configurable: true,
	});
});

vi.mock("dompurify", () => ({
	default: {
		sanitize: (html: string) => html.replace(/<script[\s\S]*?<\/script>/gi, ""),
	},
}));

vi.mock("../../../src/lib/handlers/project-overlay.js", () => ({
	mergeProjectOverlay: vi.fn().mockResolvedValue(undefined),
}));

import {
	chatState,
	clearMessages,
	handleDelta,
	handleDone,
	renderDeferredMarkdown,
} from "../../../src/lib/frontend/stores/chat.svelte.js";
import { featureFlags } from "../../../src/lib/frontend/stores/feature-flags.svelte.js";
import {
	clearDebugLog,
	getDebugEvents,
	getDebugSnapshot,
	redactDebugValue,
	wsDebugLog,
	wsDebugLogMessage,
} from "../../../src/lib/frontend/stores/ws-debug.svelte.js";
import type { AssistantMessage } from "../../../src/lib/frontend/types.js";

const pid = (s: string) => s as PermissionId;

// ─── 1. Permission Timeout Fail-Closed ───────────────────────────────────────

describe("Track 1C: Permission timeout fail-closed", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("checkTimeoutsDetailed returns { requestId, sessionId } and removes expired entries", () => {
		let now = 1_000;
		const bridge = new PermissionBridge({ timeoutMs: 60_000, now: () => now });
		bridge.onPermissionRequest({
			type: "permission.asked",
			properties: {
				id: "perm-a",
				sessionID: "sess-1",
				action: "bash",
				resources: ["rm -rf /tmp/x"],
				metadata: {},
				save: [],
			},
		});
		bridge.onPermissionRequest({
			type: "permission.asked",
			properties: {
				id: "perm-b",
				sessionID: "sess-2",
				action: "edit",
				resources: ["src/a.ts"],
				metadata: {},
				save: [],
			},
		});

		now = 50_000;
		expect(bridge.checkTimeoutsDetailed()).toEqual([]);
		expect(bridge.size).toBe(2);

		now = 61_000;
		expect(bridge.checkTimeoutsDetailed()).toEqual([
			{ requestId: "perm-a", sessionId: "sess-1" },
			{ requestId: "perm-b", sessionId: "sess-2" },
		]);
		expect(bridge.size).toBe(0);
	});

	it("wireTimers sends fail-closed reject to OpenCode BEFORE broadcasting timeout", async () => {
		vi.useFakeTimers();
		let now = 0;
		const permissionBridge = new PermissionBridge({
			timeoutMs: 30_000,
			now: () => now,
		});
		permissionBridge.onPermissionRequest({
			type: "permission.asked",
			properties: {
				id: "perm-timeout-1",
				sessionID: "sess-42",
				action: "bash",
				resources: ["ls"],
				metadata: {},
				save: [],
			},
		});

		const callOrder: string[] = [];
		const client = {
			replyPermission: vi.fn().mockImplementation(async () => {
				callOrder.push("replyPermission");
			}),
		};
		const wsHandler = {
			broadcast: vi.fn().mockImplementation(() => {
				callOrder.push("broadcast");
			}),
		};
		const log = { warn: vi.fn() };
		const rateLimiter = new RateLimiter();

		const { timeoutTimer, rateLimitCleanupTimer } = wireTimers({
			permissionBridge,
			rateLimiter,
			wsHandler: wsHandler as unknown as Parameters<
				typeof wireTimers
			>[0]["wsHandler"],
			client,
			log,
		});

		try {
			now = 35_000;
			vi.advanceTimersByTime(30_000);
			await Promise.resolve();

			expect(client.replyPermission).toHaveBeenCalledWith({
				id: "perm-timeout-1",
				sessionId: "sess-42",
				decision: "reject",
			});
			expect(wsHandler.broadcast).toHaveBeenCalledWith({
				type: "permission_resolved",
				requestId: "perm-timeout-1",
				decision: "timeout",
			});
			expect(callOrder).toEqual(["replyPermission", "broadcast"]);
			expect(log.warn).not.toHaveBeenCalled();
		} finally {
			clearInterval(timeoutTimer);
			clearInterval(rateLimitCleanupTimer);
		}
	});

	it("wireTimers logs warning if upstream reject fails and still broadcasts timeout", async () => {
		vi.useFakeTimers();
		let now = 0;
		const permissionBridge = new PermissionBridge({
			timeoutMs: 10_000,
			now: () => now,
		});
		permissionBridge.onPermissionRequest({
			type: "permission.asked",
			properties: {
				id: "perm-timeout-err",
				sessionID: "sess-99",
				action: "bash",
				resources: [],
				metadata: {},
				save: [],
			},
		});

		const client = {
			replyPermission: vi.fn().mockRejectedValue(new Error("upstream down")),
		};
		const wsHandler = { broadcast: vi.fn() };
		const log = { warn: vi.fn() };
		const rateLimiter = new RateLimiter();

		const { timeoutTimer, rateLimitCleanupTimer } = wireTimers({
			permissionBridge,
			rateLimiter,
			wsHandler: wsHandler as unknown as Parameters<
				typeof wireTimers
			>[0]["wsHandler"],
			client,
			log,
		});

		try {
			now = 15_000;
			vi.advanceTimersByTime(30_000);
			await Promise.resolve();
			await Promise.resolve();

			expect(wsHandler.broadcast).toHaveBeenCalledWith({
				type: "permission_resolved",
				requestId: "perm-timeout-err",
				decision: "timeout",
			});
			expect(log.warn).toHaveBeenCalledWith(
				expect.stringContaining("perm-timeout-err"),
			);
		} finally {
			clearInterval(timeoutTimer);
			clearInterval(rateLimitCleanupTimer);
		}
	});
});

// ─── 2. Permission Reply Hardening ───────────────────────────────────────────

describe("Track 1C: Permission reply hardening", () => {
	it("deduplicates concurrent in-flight permission_response calls atomically", async () => {
		let resolveReply!: () => void;
		const replyPromise = new Promise<void>((r) => {
			resolveReply = r;
		});
		const deps = createMockHandlerDeps();
		deps.permissionBridge.onPermissionResponse = vi.fn().mockReturnValue({
			mapped: "once",
			toolName: "bash",
			sessionId: "sess-1",
		});
		deps.client.replyPermission = vi.fn().mockReturnValue(replyPromise);

		const p1 = handlePermissionResponse(deps, "client-1", {
			requestId: pid("perm-race"),
			decision: "allow",
		});
		const p2 = handlePermissionResponse(deps, "client-2", {
			requestId: pid("perm-race"),
			decision: "allow",
		});

		resolveReply();
		await Promise.all([p1, p2]);

		expect(deps.client.replyPermission).toHaveBeenCalledTimes(1);
		expect(deps.wsHandler.broadcast).toHaveBeenCalledTimes(1);
	});

	it("sends 'once' (NOT 'always') to OpenCode when persistScope='pattern' and persists only that pattern", async () => {
		const deps = createMockHandlerDeps();
		const addSessionPermission = vi.fn().mockResolvedValue(undefined);
		(deps.client as unknown as Record<string, unknown>)[
			"addSessionPermission"
		] = addSessionPermission;
		deps.permissionBridge.onPermissionResponse = vi.fn().mockReturnValue({
			mapped: "always",
			toolName: "bash",
			sessionId: "sess-narrow",
		});

		await handlePermissionResponse(deps, "client-1", {
			requestId: pid("perm-pattern"),
			decision: "allow_always",
			persistScope: "pattern",
			persistPattern: "git status *",
		});

		// Upstream reply MUST be "once" so OpenCode does not persist all resources project-wide
		expect(deps.client.replyPermission).toHaveBeenCalledWith({
			id: "perm-pattern",
			sessionId: "sess-narrow",
			decision: "once",
		});
		expect(addSessionPermission).toHaveBeenCalledWith("sess-narrow", {
			action: "bash",
			resource: "git status *",
			effect: "allow",
		});
	});

	it("sends PERMISSION_REPLY_FAILED and preserves bridge entry on reply failure, allowing retry", async () => {
		const warnSpy = vi.fn();
		const deps = createMockHandlerDeps({
			log: { ...createSilentLogger(), warn: warnSpy },
		});
		const bridge = new PermissionBridge();
		bridge.onPermissionRequest({
			type: "permission.asked",
			properties: {
				id: "perm-retry",
				sessionID: "sess-1",
				action: "bash",
				resources: ["echo ok"],
				metadata: {},
				save: [],
			},
		});
		deps.permissionBridge = bridge;

		vi.mocked(deps.client.replyPermission)
			.mockRejectedValueOnce(new Error("temporary 503"))
			.mockResolvedValueOnce(undefined);

		// First attempt fails
		await handlePermissionResponse(deps, "client-1", {
			requestId: pid("perm-retry"),
			decision: "allow",
		});

		expect(warnSpy).toHaveBeenCalled();
		expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
			"client-1",
			expect.objectContaining({
				type: "error",
				code: "PERMISSION_REPLY_FAILED",
			}),
		);
		expect(deps.wsHandler.broadcast).not.toHaveBeenCalled();
		expect(bridge.size).toBe(1); // Still pending for retry!

		// Second attempt succeeds after in-flight lock released in finally
		await handlePermissionResponse(deps, "client-1", {
			requestId: pid("perm-retry"),
			decision: "allow",
		});

		expect(deps.client.replyPermission).toHaveBeenCalledTimes(2);
		expect(deps.wsHandler.broadcast).toHaveBeenCalledWith({
			type: "permission_resolved",
			requestId: pid("perm-retry"),
			decision: "once",
		});
		expect(bridge.size).toBe(0);
	});
});

// ─── 3. Zero-Leak Logging & Debug ────────────────────────────────────────────

describe("Track 1C: Zero-leak prompt/command logging & set_log_level lock", () => {
	it("logs metadata only (never prompt text) in handleMessage", async () => {
		const infoSpy = vi.fn();
		const deps = createMockHandlerDeps({
			log: { ...createSilentLogger(), info: infoSpy },
		});
		vi.mocked(deps.wsHandler.getClientSession).mockReturnValue("session-1");

		const secretText = "MY_SUPER_SECRET_API_KEY_12345";
		await handleMessage(deps, "client-1", {
			text: secretText,
			images: ["img1"],
		});

		const logged = infoSpy.mock.calls.map((c) => c.join(" ")).join("\n");
		expect(logged).not.toContain(secretText);
		expect(logged).toContain(`prompt len=${secretText.length}`);
		expect(logged).toContain("images=1");
		expect(logged).toContain("files=0");
	});

	it("logs metadata only (never command args) in handleRunCommand", async () => {
		const infoSpy = vi.fn();
		const deps = createMockHandlerDeps({
			log: { ...createSilentLogger(), info: infoSpy },
		});
		deps.client.runCommand = vi.fn().mockResolvedValue(undefined);
		vi.mocked(deps.wsHandler.getClientSession).mockReturnValue("session-1");

		const secretArgs = "Bearer super-secret-token-999";
		await handleRunCommand(deps, "client-1", {
			name: "/deploy",
			text: secretArgs,
		});

		const logged = infoSpy.mock.calls.map((c) => c.join(" ")).join("\n");
		expect(logged).not.toContain(secretArgs);
		expect(logged).toContain("command /deploy");
		expect(logged).toContain(`argsLen=${secretArgs.length}`);
	});

	it("ignores client set_log_level WS message without mutating global log level", () => {
		const prevLevel = getLogLevel();
		setLogLevel("info");
		try {
			const wsEmitter = new EventEmitter();
			const wsLog = { ...createSilentLogger(), warn: vi.fn(), info: vi.fn() };
			const mockDeps = createMockHandlerDeps();

			wireHandlerDeps({
				wsHandler: Object.assign(wsEmitter, {
					sendTo: vi.fn(),
					broadcast: vi.fn(),
					setClientSession: vi.fn(),
					getClientSession: vi.fn(),
					getClientsForSession: vi.fn().mockReturnValue([]),
					sendToSession: vi.fn(),
				}) as unknown as Parameters<typeof wireHandlerDeps>[0]["wsHandler"],
				client: mockDeps.client,
				sessionMgr: mockDeps.sessionMgr,
				messageCache: mockDeps.messageCache,
				pendingUserMessages: mockDeps.pendingUserMessages,
				permissionBridge: mockDeps.permissionBridge,
				overrides: mockDeps.overrides,
				ptyManager: mockDeps.ptyManager,
				toolContentStore: mockDeps.toolContentStore,
				config: mockDeps.config,
				log: mockDeps.log,
				wsLog,
				statusPoller: mockDeps.statusPoller as unknown as Parameters<
					typeof wireHandlerDeps
				>[0]["statusPoller"],
				registry: mockDeps.registry,
				pollerManager: mockDeps.pollerManager as unknown as Parameters<
					typeof wireHandlerDeps
				>[0]["pollerManager"],
				ptyDeps: {} as Parameters<typeof wireHandlerDeps>[0]["ptyDeps"],
			});

			wsEmitter.emit("message", {
				clientId: "client-attacker",
				handler: "set_log_level",
				payload: { level: "debug" },
			});

			expect(getLogLevel()).toBe("info");
			expect(wsLog.warn).toHaveBeenCalledWith(
				expect.stringContaining("Ignoring client set_log_level"),
			);
		} finally {
			setLogLevel(prevLevel);
		}
	});

	it("gates ws-debug capture on featureFlags.debug and redacts sensitive fields", () => {
		clearDebugLog();
		featureFlags.debug = false;

		wsDebugLog("ws:open", "connected", "info");
		wsDebugLogMessage("connected", "delta", {
			type: "delta",
			text: "classified",
			token: "tok-123",
		});
		expect(getDebugEvents()).toHaveLength(0);
		expect(getDebugSnapshot().events).toHaveLength(0);

		// Verify deep redaction + depth cap
		const deep = {
			a: { b: { c: { d: { e: { f: { g: "too-deep" } } } } } },
			api_key: "sk-secret",
			authorization: "Bearer xyz",
			pinHash: "hash",
			diff: "+secret line",
			safe: "ok",
		};
		const redacted = redactDebugValue(deep) as Record<string, unknown>;
		expect(redacted["api_key"]).toBe("[REDACTED]");
		expect(redacted["authorization"]).toBe("[REDACTED]");
		expect(redacted["pinHash"]).toBe("[REDACTED]");
		expect(redacted["diff"]).toBe("[REDACTED]");
		expect(redacted["safe"]).toBe("ok");
		const nested = redacted["a"] as Record<string, unknown>;
		expect(
			(
				(
					(
						(nested["b"] as Record<string, unknown>)["c"] as Record<
							string,
							unknown
						>
					)["d"] as Record<string, unknown>
				)["e"] as Record<string, unknown>
			)["f"],
		).toBe("[MAX_DEPTH]");
	});
});

// ─── 4. Replay DOM XSS & OAuth URL Scheme XSS ────────────────────────────────

describe("Track 1C: Replay DOM XSS & OAuth URL scheme validation", () => {
	beforeEach(() => {
		clearMessages();
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("never stores unescaped rawText in message.html during replay", () => {
		const payload = '<img src=x onerror="alert(1)"><script>evil()</script>';
		chatState.loadLifecycle = "loading";

		handleDelta({ type: "delta", text: payload });
		handleDone({ type: "done", code: 0 });

		const msg = chatState.messages.find(
			(m): m is AssistantMessage => m.type === "assistant",
		);
		expect(msg).toBeDefined();
		expect(msg?.needsRender).toBe(true);
		expect(msg?.rawText).toBe(payload);
		expect(msg?.html).toBe("");
		expect(msg?.html).not.toContain("<img");
		expect(msg?.html).not.toContain("<script");

		// After deferred rendering runs, renderMarkdown sanitizes and populates html
		chatState.loadLifecycle = "committed";
		renderDeferredMarkdown();
		vi.runAllTimers();

		const rendered = chatState.messages.find(
			(m): m is AssistantMessage => m.type === "assistant",
		);
		expect(rendered?.needsRender).toBeUndefined();
		expect(rendered?.html).not.toContain("<script");
	});

	it("isSafeHttpUrl allows only http: and https: URLs and rejects dangerous schemes", async () => {
		const { isSafeHttpUrl } = await import(
			"../../../src/lib/frontend/utils/safe-url.js"
		);

		expect(isSafeHttpUrl("https://oauth.example.com/authorize?code=1")).toBe(
			true,
		);
		expect(isSafeHttpUrl("http://localhost:8080/callback")).toBe(true);

		expect(isSafeHttpUrl("javascript:alert(1)")).toBe(false);
		expect(isSafeHttpUrl("JAVASCRIPT:alert(1)")).toBe(false);
		expect(isSafeHttpUrl("  javascript:alert(1)  ")).toBe(false);
		expect(isSafeHttpUrl("data:text/html,<script>alert(1)</script>")).toBe(
			false,
		);
		expect(isSafeHttpUrl("vbscript:msgbox(1)")).toBe(false);
		expect(isSafeHttpUrl("file:///etc/passwd")).toBe(false);
		expect(isSafeHttpUrl("")).toBe(false);
		expect(isSafeHttpUrl(undefined)).toBe(false);
		expect(isSafeHttpUrl("not a url")).toBe(false);
	});
});
