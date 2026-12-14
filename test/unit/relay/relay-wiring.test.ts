import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSilentLogger } from "../../../src/lib/logger.js";
import { wireHandlerDeps } from "../../../src/lib/relay/handler-deps-wiring.js";
import { wireMonitoring } from "../../../src/lib/relay/monitoring-wiring.js";
import { PendingUserMessages } from "../../../src/lib/relay/pending-user-messages.js";
import { wirePollers } from "../../../src/lib/relay/poller-wiring.js";
import { createSessionSSETracker } from "../../../src/lib/relay/session-sse-tracker.js";
import { wireTimers } from "../../../src/lib/relay/timer-wiring.js";
import { ToolContentStore } from "../../../src/lib/relay/tool-content-store.js";
import type { PermissionId } from "../../../src/lib/shared-types.js";
import { createMockHandlerDeps } from "../../helpers/mock-factories.js";

const pid = (s: string) => s as PermissionId;

describe("relay wiring modules", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	// ─── monitoring-wiring.ts ────────────────────────────────────────────────

	describe("wireMonitoring", () => {
		function makeMonitoringHarness() {
			const base = createMockHandlerDeps();
			const statusPoller = Object.assign(new EventEmitter(), {
				start: vi.fn(),
				stop: vi.fn(),
				clearMessageActivity: vi.fn(),
				markMessageActivity: vi.fn(),
				isProcessing: vi.fn().mockReturnValue(false),
				getCurrentStatuses: vi.fn().mockReturnValue({}),
			});
			const pollerManager = {
				startPolling: vi.fn(),
				stopPolling: vi.fn(),
				isPolling: vi.fn().mockReturnValue(false),
				notifySSEEvent: vi.fn(),
			};
			const sseConsumer = {
				isConnected: vi.fn().mockReturnValue(false),
			};
			const result = wireMonitoring({
				client: base.client,
				wsHandler: base.wsHandler as never,
				sessionMgr: base.sessionMgr,
				overrides: base.overrides,
				toolContentStore: base.toolContentStore,
				messageCache: base.messageCache,
				statusPoller: statusPoller as never,
				pollerManager: pollerManager as never,
				registry: base.registry,
				sseConsumer: sseConsumer as never,
				config: {
					slug: "test-proj",
					pollerGatingConfig: { sseGracePeriodMs: -1 },
				},
				statusLog: createSilentLogger(),
				sseLog: createSilentLogger(),
				pipelineLog: createSilentLogger(),
			});
			return { base, statusPoller, pollerManager, sseConsumer, result };
		}

		it("starts statusPoller, seeds poller on busy, and stops poller on idle", async () => {
			const { base, statusPoller, pollerManager } = makeMonitoringHarness();
			vi.mocked(base.registry.hasViewers).mockReturnValue(true);
			vi.mocked(base.wsHandler.getClientsForSession).mockReturnValue(["c1"]);
			vi.mocked(base.client.getMessages).mockResolvedValue([
				{ id: "m1" } as never,
			]);

			expect(statusPoller.start).toHaveBeenCalledTimes(1);

			// Busy transition: first tick enters busy-grace, second tick starts poller
			statusPoller.emit("changed", { "ses-1": { type: "busy" } }, true);
			statusPoller.emit("changed", { "ses-1": { type: "busy" } }, false);
			await vi.waitFor(() => {
				expect(pollerManager.startPolling).toHaveBeenCalledWith("ses-1", [
					{ id: "m1" },
				]);
			});

			// Sparse v2 disappearance → idle transition stops poller & synthesizes done
			statusPoller.emit("changed", {}, true);
			expect(pollerManager.stopPolling).toHaveBeenCalledWith("ses-1");
			expect(base.overrides.clearProcessingTimeout).toHaveBeenCalledWith(
				"ses-1",
			);
			expect(base.wsHandler.sendToSession).toHaveBeenCalledWith("ses-1", {
				type: "done",
				code: 0,
			});
		});

		it("guards against stale startPoller completing after a newer stopPoller (generation/lock race)", async () => {
			const { base, statusPoller, pollerManager } = makeMonitoringHarness();
			vi.mocked(base.registry.hasViewers).mockReturnValue(true);

			let resolveMessages: ((msgs: never[]) => void) | undefined;
			vi.mocked(base.client.getMessages).mockImplementationOnce(
				() =>
					new Promise((res) => {
						resolveMessages = res;
					}),
			);

			// Busy enters grace, then second tick starts async getMessages
			statusPoller.emit("changed", { "ses-race": { type: "busy" } }, true);
			statusPoller.emit("changed", { "ses-race": { type: "busy" } }, false);
			await vi.waitFor(() => {
				expect(resolveMessages).toBeDefined();
			});
			// Idle arrives BEFORE getMessages resolves
			statusPoller.emit("changed", {}, true);
			expect(pollerManager.stopPolling).toHaveBeenCalledWith("ses-race");

			// Now stale getMessages resolves
			resolveMessages?.([]);
			await new Promise((r) => setTimeout(r, 10));

			expect(pollerManager.startPolling).not.toHaveBeenCalled();
		});

		it("deduplicates synthetic done when recordDoneDelivered was already called for the cycle", () => {
			const { base, statusPoller, result } = makeMonitoringHarness();
			vi.mocked(base.registry.hasViewers).mockReturnValue(true);

			statusPoller.emit("changed", { "ses-dedup": { type: "busy" } }, true);
			result.recordDoneDelivered("ses-dedup");
			statusPoller.emit("changed", {}, true);

			expect(base.wsHandler.sendToSession).not.toHaveBeenCalledWith(
				"ses-dedup",
				{ type: "done", code: 0 },
			);
		});

		it("reverts busy-polling back to busy-grace when getMessages seeding rejects", async () => {
			const { base, statusPoller, result } = makeMonitoringHarness();
			vi.mocked(base.registry.hasViewers).mockReturnValue(true);
			vi.mocked(base.client.getMessages).mockRejectedValueOnce(
				new Error("temporary 503"),
			);

			// Busy enters grace, second tick enters busy-polling and triggers failing getMessages
			statusPoller.emit("changed", { "ses-retry": { type: "busy" } }, true);
			statusPoller.emit("changed", { "ses-retry": { type: "busy" } }, false);

			await vi.waitFor(() => {
				expect(
					result.getMonitoringState().sessions.get("ses-retry")?.phase,
				).toBe("busy-grace");
			});
		});
	});

	// ─── poller-wiring.ts ────────────────────────────────────────────────────

	describe("wirePollers", () => {
		it("marks activity only for content events, suppresses echoed user_message, tracks done, and bridges SSE events", () => {
			const base = createMockHandlerDeps();
			const pollerManager = Object.assign(new EventEmitter(), {
				notifySSEEvent: vi.fn(),
			});
			const sseConsumer = new EventEmitter();
			const statusPoller = { markMessageActivity: vi.fn() };
			const pendingUserMessages = new PendingUserMessages();
			const sseTracker = createSessionSSETracker();
			const onDoneProcessed = vi.fn();

			wirePollers({
				pollerManager: pollerManager as never,
				sseConsumer: sseConsumer as never,
				statusPoller: statusPoller as never,
				pendingUserMessages,
				wsHandler: base.wsHandler as never,
				sessionMgr: base.sessionMgr,
				pipelineDeps: {
					toolContentStore: new ToolContentStore(),
					overrides: base.overrides,
					messageCache: base.messageCache,
					wsHandler: base.wsHandler as never,
					log: createSilentLogger(),
				},
				sseTracker,
				config: { slug: "test-proj" },
				pollerLog: createSilentLogger(),
				onDoneProcessed,
			});

			// Record an outgoing user message so poller echo is suppressed
			pendingUserMessages.record("ses-1", "hello world");

			// Content batch marks message activity and suppresses echoed user_message
			pollerManager.emit(
				"events",
				[
					{ type: "user_message", text: "hello world" },
					{ type: "delta", text: "hi" },
				],
				"ses-1",
			);
			expect(statusPoller.markMessageActivity).toHaveBeenCalledWith("ses-1");
			expect(base.messageCache.recordEvent).not.toHaveBeenCalledWith(
				"ses-1",
				expect.objectContaining({ type: "user_message" }),
			);

			// Metadata-only batch does NOT mark message activity
			statusPoller.markMessageActivity.mockClear();
			pollerManager.emit(
				"events",
				[{ type: "model_info", model: "gpt-4", provider: "openai" }],
				"ses-1",
			);
			expect(statusPoller.markMessageActivity).not.toHaveBeenCalled();

			// Done event invokes onDoneProcessed
			pollerManager.emit("events", [{ type: "done", code: 0 }], "ses-1");
			expect(onDoneProcessed).toHaveBeenCalledWith("ses-1");

			// SSE event notifies pollerManager and records in sseTracker
			sseConsumer.emit("event", {
				type: "session.message.part.updated",
				properties: { sessionID: "ses-sse" },
			});
			expect(pollerManager.notifySSEEvent).toHaveBeenCalledWith("ses-sse");
			expect(sseTracker.getLastEventAt("ses-sse")).toBeGreaterThan(0);
		});
	});

	// ─── timer-wiring.ts ─────────────────────────────────────────────────────

	describe("wireTimers", () => {
		it("sends fail-closed reject to OpenCode on permission timeout before broadcasting timeout and runs rate-limiter cleanup", async () => {
			vi.useFakeTimers();

			const permissionBridge = {
				checkTimeoutsDetailed: vi
					.fn()
					.mockReturnValue([{ requestId: pid("perm-t1"), sessionId: "ses-1" }]),
				checkTimeouts: vi.fn().mockReturnValue([]),
			};
			const rateLimiter = { cleanup: vi.fn() };
			const wsHandler = { broadcast: vi.fn() };
			const client = {
				replyPermission: vi.fn().mockResolvedValue(undefined),
			};
			const log = { warn: vi.fn() };

			const { timeoutTimer, rateLimitCleanupTimer } = wireTimers({
				permissionBridge: permissionBridge as never,
				rateLimiter: rateLimiter as never,
				wsHandler: wsHandler as never,
				client,
				log,
			});

			try {
				await vi.advanceTimersByTimeAsync(30_000);

				expect(client.replyPermission).toHaveBeenCalledWith({
					id: "perm-t1",
					sessionId: "ses-1",
					decision: "reject",
				});
				expect(wsHandler.broadcast).toHaveBeenCalledWith({
					type: "permission_resolved",
					requestId: "perm-t1",
					decision: "timeout",
				});
				expect(rateLimiter.cleanup).not.toHaveBeenCalled();

				// Advance to 60s → rate limiter cleanup fires
				await vi.advanceTimersByTimeAsync(30_000);
				expect(rateLimiter.cleanup).toHaveBeenCalledTimes(1);
			} finally {
				clearInterval(timeoutTimer);
				clearInterval(rateLimitCleanupTimer);
			}
		});

		it("logs warning and still broadcasts permission_resolved if fail-closed reject fails", async () => {
			vi.useFakeTimers();

			const permissionBridge = {
				checkTimeoutsDetailed: vi
					.fn()
					.mockReturnValue([{ requestId: pid("perm-t2"), sessionId: "ses-2" }]),
				checkTimeouts: vi.fn().mockReturnValue([]),
			};
			const rateLimiter = { cleanup: vi.fn() };
			const wsHandler = { broadcast: vi.fn() };
			const client = {
				replyPermission: vi.fn().mockRejectedValue(new Error("offline")),
			};
			const log = { warn: vi.fn() };

			const { timeoutTimer, rateLimitCleanupTimer } = wireTimers({
				permissionBridge: permissionBridge as never,
				rateLimiter: rateLimiter as never,
				wsHandler: wsHandler as never,
				client,
				log,
			});

			try {
				await vi.advanceTimersByTimeAsync(30_000);
				expect(wsHandler.broadcast).toHaveBeenCalledWith({
					type: "permission_resolved",
					requestId: "perm-t2",
					decision: "timeout",
				});
				expect(log.warn).toHaveBeenCalledWith(
					expect.stringContaining("Failed to reject timed-out permission"),
				);
			} finally {
				clearInterval(timeoutTimer);
				clearInterval(rateLimitCleanupTimer);
			}
		});
	});

	// ─── handler-deps-wiring.ts ──────────────────────────────────────────────

	describe("wireHandlerDeps", () => {
		function makeHandlerDepsHarness() {
			const base = createMockHandlerDeps();
			const wsHandler = Object.assign(new EventEmitter(), base.wsHandler);
			const wsLog = {
				...createSilentLogger(),
				warn: vi.fn(),
				info: vi.fn(),
				error: vi.fn(),
			};
			const sessionMgr = {
				...base.sessionMgr,
				clearClientState: vi.fn(),
				setForkEntry: vi.fn(),
				getForkEntry: vi.fn().mockReturnValue(undefined),
			};
			const config = {
				...base.config,
				getInstances: vi.fn().mockReturnValue([]),
				addInstance: vi.fn(),
				removeInstance: vi.fn(),
				startInstance: vi.fn(),
				stopInstance: vi.fn(),
				updateInstance: vi.fn(),
				persistConfig: vi.fn(),
				getProjects: vi.fn().mockReturnValue([]),
				setProjectInstance: vi.fn(),
				triggerScan: vi.fn(),
			};

			const wired = wireHandlerDeps({
				wsHandler: wsHandler as never,
				client: base.client,
				sessionMgr: sessionMgr as never,
				messageCache: base.messageCache,
				pendingUserMessages: base.pendingUserMessages,
				permissionBridge: base.permissionBridge,
				overrides: base.overrides,
				ptyManager: base.ptyManager,
				toolContentStore: base.toolContentStore,
				config: config as never,
				log: createSilentLogger(),
				wsLog: wsLog as never,
				statusPoller: base.statusPoller as never,
				registry: base.registry,
				pollerManager: base.pollerManager as never,
				ptyDeps: {} as never,
			});

			return { base, wsHandler, wsLog, sessionMgr, wired };
		}

		it("wires optional instanceMgmt, projectMgmt, and scanDeps onto handlerDeps", () => {
			const { wired } = makeHandlerDepsHarness();

			expect(wired.handlerDeps.instanceMgmt).toBeDefined();
			expect(wired.handlerDeps.projectMgmt).toBeDefined();
			expect(wired.handlerDeps.scanDeps).toBeDefined();
		});

		it("blocks client set_log_level requests with a warning and never dispatches", () => {
			const { wsHandler, wsLog } = makeHandlerDepsHarness();

			wsHandler.emit("message", {
				clientId: "c1",
				handler: "set_log_level",
				payload: { level: "debug" },
			});

			expect(wsLog.warn).toHaveBeenCalledWith(
				expect.stringContaining(
					"Ignoring client set_log_level request from c1",
				),
			);
		});

		it("enforces per-client rate limiting on chat messages", () => {
			const { wsHandler, wired } = makeHandlerDepsHarness();
			vi.spyOn(wired.rateLimiter, "check").mockReturnValue({
				allowed: false,
				retryAfterMs: 2500,
			});

			wsHandler.emit("message", {
				clientId: "c1",
				handler: "message",
				payload: { text: "spam" },
			});

			expect(wsHandler.sendTo).toHaveBeenCalledWith("c1", {
				type: "error",
				code: "RATE_LIMITED",
				message: "Rate limited. Try again in 3s",
			});
		});

		it("cleans up clientQueue and sessionMgr client state on client_disconnected", () => {
			const { wsHandler, sessionMgr, wired } = makeHandlerDepsHarness();
			const removeSpy = vi.spyOn(wired.clientQueue, "removeClient");

			wsHandler.emit("client_disconnected", {
				clientId: "c-gone",
				sessionId: "ses-1",
			});

			expect(removeSpy).toHaveBeenCalledWith("c-gone");
			expect(sessionMgr.clearClientState).toHaveBeenCalledWith("c-gone");
		});

		it("bypasses clientQueue for pty_input and forwards directly to ptyManager", async () => {
			const { base, wsHandler, wired } = makeHandlerDepsHarness();
			const enqueueSpy = vi.spyOn(wired.clientQueue, "enqueue");
			vi.mocked(base.ptyManager.sendInput).mockReturnValue(true);

			wsHandler.emit("message", {
				clientId: "c1",
				handler: "pty_input",
				payload: { ptyId: "pty-1", data: "echo hi\n" },
			});

			await vi.waitFor(() => {
				expect(base.ptyManager.sendInput).toHaveBeenCalledWith(
					"pty-1",
					"echo hi\n",
				);
			});
			expect(enqueueSpy).not.toHaveBeenCalled();
		});
	});
});
