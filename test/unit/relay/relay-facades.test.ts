import { describe, expect, it, vi } from "vitest";
import type { PermissionBridge } from "../../../src/lib/bridges/permission-bridge.js";
import type { Message } from "../../../src/lib/instance/opencode-client.js";
import { createSilentLogger } from "../../../src/lib/logger.js";
import * as eventTranslatorFacade from "../../../src/lib/relay/event-translator.js";
import type { MessageCache } from "../../../src/lib/relay/message-cache.js";
import * as messageDiff from "../../../src/lib/relay/message-diff.js";
import * as messagePollerFacade from "../../../src/lib/relay/message-poller.js";
import type { PendingUserMessages } from "../../../src/lib/relay/pending-user-messages.js";
import {
	buildPushContext,
	sendPushForEvent,
} from "../../../src/lib/relay/push-notifications.js";
import {
	handleBridgeAndLifecycleEvents,
	isReadOnlySafeTool,
	refreshReferences,
} from "../../../src/lib/relay/sse-bridge-handlers.js";
import {
	rehydratePendingPermissions,
	rehydratePendingQuestions,
} from "../../../src/lib/relay/sse-rehydration.js";
import * as sseWiringFacade from "../../../src/lib/relay/sse-wiring.js";
import type { ToolContentStore } from "../../../src/lib/relay/tool-content-store.js";
import {
	createTranslatorState,
	MAX_TRACKED_SESSIONS,
	ordinalKey,
} from "../../../src/lib/relay/translator-state.js";
import * as sessionTranslators from "../../../src/lib/relay/translators/session-translators.js";
import * as systemTranslators from "../../../src/lib/relay/translators/system-translators.js";
import type { SessionManager } from "../../../src/lib/session/session-manager.js";
import type { SessionOverrides } from "../../../src/lib/session/session-overrides.js";
import type { PermissionId } from "../../../src/lib/shared-types.js";
import type { RelayMessage } from "../../../src/lib/types.js";

describe("event-translator facade & extracted sub-modules", () => {
	it("re-exports all session and system translator functions identically", () => {
		expect(eventTranslatorFacade.mapToolName).toBe(
			sessionTranslators.mapToolName,
		);
		expect(eventTranslatorFacade.flattenToolContent).toBe(
			sessionTranslators.flattenToolContent,
		);
		expect(eventTranslatorFacade.translateTextDelta).toBe(
			sessionTranslators.translateTextDelta,
		);
		expect(eventTranslatorFacade.translateTextEnded).toBe(
			sessionTranslators.translateTextEnded,
		);
		expect(eventTranslatorFacade.translateReasoningStarted).toBe(
			sessionTranslators.translateReasoningStarted,
		);
		expect(eventTranslatorFacade.translateReasoningDelta).toBe(
			sessionTranslators.translateReasoningDelta,
		);
		expect(eventTranslatorFacade.translateReasoningEnded).toBe(
			sessionTranslators.translateReasoningEnded,
		);
		expect(eventTranslatorFacade.translateToolInputStarted).toBe(
			sessionTranslators.translateToolInputStarted,
		);
		expect(eventTranslatorFacade.translateToolCalled).toBe(
			sessionTranslators.translateToolCalled,
		);
		expect(eventTranslatorFacade.translateToolProgress).toBe(
			sessionTranslators.translateToolProgress,
		);
		expect(eventTranslatorFacade.translateToolSuccess).toBe(
			sessionTranslators.translateToolSuccess,
		);
		expect(eventTranslatorFacade.translateToolFailed).toBe(
			sessionTranslators.translateToolFailed,
		);
		expect(eventTranslatorFacade.translateStepEnded).toBe(
			sessionTranslators.translateStepEnded,
		);
		expect(eventTranslatorFacade.translateExecutionFailed).toBe(
			sessionTranslators.translateExecutionFailed,
		);
		expect(eventTranslatorFacade.translateIdle).toBe(
			sessionTranslators.translateIdle,
		);
		expect(eventTranslatorFacade.translateSessionError).toBe(
			sessionTranslators.translateSessionError,
		);
		expect(eventTranslatorFacade.translatePermission).toBe(
			systemTranslators.translatePermission,
		);
		expect(eventTranslatorFacade.mapFormField).toBe(
			systemTranslators.mapFormField,
		);
		expect(eventTranslatorFacade.translateForm).toBe(
			systemTranslators.translateForm,
		);
		expect(eventTranslatorFacade.translatePtyEvent).toBe(
			systemTranslators.translatePtyEvent,
		);
		expect(eventTranslatorFacade.translateFileChanged).toBe(
			systemTranslators.translateFileChanged,
		);
		expect(eventTranslatorFacade.translateInstallationUpdate).toBe(
			systemTranslators.translateInstallationUpdate,
		);
		expect(eventTranslatorFacade.translateTodoUpdated).toBe(
			systemTranslators.translateTodoUpdated,
		);
	});

	it("enforces 256-session LRU eviction in translator-state", () => {
		const state = createTranslatorState();
		for (let i = 0; i < MAX_TRACKED_SESSIONS + 5; i++) {
			const parts = state.getOrCreateSessionParts(`sess-${i}`);
			state.track(parts, `p-${i}`, "text");
		}
		// Oldest 5 sessions were evicted
		expect(state.getSeenParts("sess-0")).toBeUndefined();
		expect(state.getSeenParts("sess-4")).toBeUndefined();
		expect(state.getSeenParts("sess-5")).toBeDefined();
		expect(
			state.getSeenParts(`sess-${MAX_TRACKED_SESSIONS + 4}`),
		).toBeDefined();
	});

	it("builds ordinalKey and preserves tool names across track updates", () => {
		expect(ordinalKey({ assistantMessageID: "m1", ordinal: 2 })).toBe("m1:2");
		expect(ordinalKey({})).toBeUndefined();

		const state = createTranslatorState();
		const parts = state.getOrCreateSessionParts("s1");
		state.track(parts, "t1", "tool", "pending", "bash");
		state.track(parts, "t1", "tool", "running");
		expect(parts.get("t1")).toEqual({
			type: "tool",
			status: "running",
			name: "bash",
		});
	});
});

describe("sse-wiring facade & extracted sub-modules", () => {
	it("re-exports isReadOnlySafeTool, refreshReferences, and sendPushForEvent", () => {
		expect(sseWiringFacade.isReadOnlySafeTool).toBe(isReadOnlySafeTool);
		expect(sseWiringFacade.refreshReferences).toBe(refreshReferences);
		expect(sseWiringFacade.sendPushForEvent).toBe(sendPushForEvent);
	});

	it("enforces Read-Only auto-reject for mutating tools in sse-bridge-handlers", () => {
		expect(isReadOnlySafeTool("read")).toBe(true);
		expect(isReadOnlySafeTool("Read")).toBe(true);
		expect(isReadOnlySafeTool("bash")).toBe(false);
		expect(isReadOnlySafeTool("edit")).toBe(false);

		const broadcast = vi.fn();
		const replyPermission = vi.fn().mockResolvedValue(undefined);
		const onPermissionReplied = vi.fn();

		const deps = {
			translator: eventTranslatorFacade.createTranslator(),
			sessionMgr: {} as SessionManager,
			messageCache: {} as MessageCache,
			pendingUserMessages: {} as PendingUserMessages,
			permissionBridge: {
				onPermissionRequest: () => ({
					requestId: "perm-1" as PermissionId,
					sessionId: "sess-1",
					toolName: "bash",
					toolInput: { command: "rm -rf /" },
				}),
				onPermissionReplied,
			} as unknown as PermissionBridge,
			overrides: {
				isReadOnly: (sid: string) => sid === "sess-1",
			} as unknown as SessionOverrides,
			toolContentStore: {} as ToolContentStore,
			wsHandler: {
				broadcast,
				sendToSession: vi.fn(),
				getClientsForSession: () => [],
			},
			replyPermission,
			log: createSilentLogger(),
			pipelineLog: createSilentLogger(),
		} satisfies sseWiringFacade.SSEWiringDeps;

		const handled = handleBridgeAndLifecycleEvents(
			deps,
			{ type: "permission.asked", properties: { id: "perm-1" } },
			"sess-1",
		);

		expect(handled).toBe(true);
		expect(onPermissionReplied).toHaveBeenCalledWith("perm-1");
		expect(replyPermission).toHaveBeenCalledWith({
			id: "perm-1",
			sessionId: "sess-1",
			decision: "reject",
		});
		expect(broadcast).toHaveBeenCalledWith({
			type: "permission_resolved",
			requestId: "perm-1",
			decision: "reject",
		});
	});

	it("dispatches push notifications with routing context", async () => {
		const sendToAll = vi.fn().mockResolvedValue(undefined);
		const ctx = buildPushContext("my-slug", "sess-42", "Build App");
		sendPushForEvent(
			{ sendToAll },
			{ type: "done", code: 0 },
			createSilentLogger(),
			ctx,
		);
		expect(sendToAll).toHaveBeenCalledTimes(1);
		expect(sendToAll.mock.calls[0]?.[0]).toMatchObject({
			type: "done",
			slug: "my-slug",
			sessionId: "sess-42",
		});
	});

	it("rehydrates pending permissions and questions unless superseded by newer generation", async () => {
		const broadcast = vi.fn();
		const sendToSession = vi.fn();
		const setPendingQuestionCounts = vi.fn();
		const recoverPending = vi.fn().mockReturnValue([
			{
				requestId: "p-1" as PermissionId,
				sessionId: "s-1",
				toolName: "Bash",
				toolInput: {},
				always: [],
			},
		]);

		const deps = {
			translator: eventTranslatorFacade.createTranslator(),
			sessionMgr: { setPendingQuestionCounts } as unknown as SessionManager,
			messageCache: {} as MessageCache,
			pendingUserMessages: {} as PendingUserMessages,
			permissionBridge: { recoverPending } as unknown as PermissionBridge,
			overrides: {} as SessionOverrides,
			toolContentStore: {} as ToolContentStore,
			wsHandler: {
				broadcast,
				sendToSession,
				getClientsForSession: () => [],
			},
			listPendingPermissions: async () => [
				{ id: "p-1", permission: "bash", sessionID: "s-1" },
			],
			listPendingQuestions: async () => [
				{
					id: "q-1",
					sessionID: "s-1",
					questions: [{ question: "Proceed?", header: "Confirm", options: [] }],
				},
			],
			log: createSilentLogger(),
			pipelineLog: createSilentLogger(),
		} satisfies sseWiringFacade.SSEWiringDeps;

		// Superseded generation does nothing
		rehydratePendingPermissions(deps, () => false);
		rehydratePendingQuestions(deps, () => false);
		await Promise.resolve();
		await Promise.resolve();
		expect(broadcast).not.toHaveBeenCalled();
		expect(sendToSession).not.toHaveBeenCalled();

		// Current generation rehydrates both
		rehydratePendingPermissions(deps, () => true);
		rehydratePendingQuestions(deps, () => true);
		await Promise.resolve();
		await Promise.resolve();

		expect(broadcast).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "permission_request",
				requestId: "p-1",
			}),
		);
		expect(setPendingQuestionCounts).toHaveBeenCalledWith(
			new Map([["s-1", 1]]),
		);
		expect(sendToSession).toHaveBeenCalledWith(
			"s-1",
			expect.objectContaining({ type: "ask_user", toolId: "q-1" }),
		);
	});
});

describe("message-poller facade & message-diff", () => {
	it("re-exports all diff and snapshot functions identically", () => {
		expect(messagePollerFacade.synthesizeTextPart).toBe(
			messageDiff.synthesizeTextPart,
		);
		expect(messagePollerFacade.synthesizeToolPart).toBe(
			messageDiff.synthesizeToolPart,
		);
		expect(messagePollerFacade.synthesizePartEvents).toBe(
			messageDiff.synthesizePartEvents,
		);
		expect(messagePollerFacade.diffAndSynthesize).toBe(
			messageDiff.diffAndSynthesize,
		);
		expect(messagePollerFacade.buildSeedSnapshot).toBe(
			messageDiff.buildSeedSnapshot,
		);
	});

	it("builds seed snapshots and synthesizes only incremental deltas on diff", () => {
		const initialMessages: Message[] = [
			{
				id: "m1",
				role: "assistant",
				sessionID: "s1",
				parts: [{ id: "p1", type: "text", text: "Hello" }],
			} as unknown as Message,
		];
		const seed = messageDiff.buildSeedSnapshot(initialMessages);

		const updatedMessages: Message[] = [
			{
				id: "m1",
				role: "assistant",
				sessionID: "s1",
				parts: [{ id: "p1", type: "text", text: "Hello world!" }],
			} as unknown as Message,
		];
		const { events } = messageDiff.diffAndSynthesize(seed, updatedMessages);
		expect(events).toEqual<RelayMessage[]>([
			{ type: "delta", text: " world!", messageId: "m1" },
		]);
	});
});
