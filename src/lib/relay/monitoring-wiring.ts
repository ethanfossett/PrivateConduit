// ─── Monitoring Wiring (G2) ──────────────────────────────────────────────────
// Constructs PipelineDeps, EffectDeps, monitoring reducer state, SSE tracker,
// poller gating config, and wires the statusPoller "changed" handler.
//
// Extracted from createProjectRelay() — all closure captures are explicit params.

import { KeyedLock } from "../async-locks.js";
import type { OpenCodeClient } from "../instance/opencode-client.js";
import type { Logger } from "../logger.js";
import type { PushNotificationManager } from "../server/push.js";
import type { WebSocketHandler } from "../server/ws-handler.js";
import type { SessionManager } from "../session/session-manager.js";
import type { SessionOverrides } from "../session/session-overrides.js";
import type { SessionRegistry } from "../session/session-registry.js";
import type { SessionStatusPoller } from "../session/session-status-poller.js";
import type { RelayMessage } from "../shared-types.js";
import { type EffectDeps, executeEffects } from "./effect-executor.js";
import {
	applyPipelineResult,
	type PipelineDeps,
	processEvent,
} from "./event-pipeline.js";
import type { MessageCache } from "./message-cache.js";
import type { MessagePollerManager } from "./message-poller-manager.js";
import {
	assembleContext,
	evaluateAll,
	initialMonitoringState,
} from "./monitoring-reducer.js";
import type {
	MonitoringState,
	PollerGatingConfig,
	SessionEvalContext,
} from "./monitoring-types.js";
import { DEFAULT_POLLER_GATING_CONFIG } from "./monitoring-types.js";
import { resolveNotifications } from "./notification-policy.js";
import { createSessionSSETracker } from "./session-sse-tracker.js";
import type { SSEConsumer } from "./sse-consumer.js";
import { sendPushForEvent } from "./sse-wiring.js";
import type { ToolContentStore } from "./tool-content-store.js";

// ─── Deps interface ──────────────────────────────────────────────────────────

export interface MonitoringWiringDeps {
	client: OpenCodeClient;
	wsHandler: WebSocketHandler;
	sessionMgr: SessionManager;
	overrides: SessionOverrides;
	toolContentStore: ToolContentStore;
	messageCache: MessageCache;
	statusPoller: SessionStatusPoller;
	pollerManager: MessagePollerManager;
	registry: SessionRegistry;
	sseConsumer: SSEConsumer;
	config: {
		pollerGatingConfig?: Partial<PollerGatingConfig>;
		pushManager?: PushNotificationManager;
		slug: string;
	};
	statusLog: Logger;
	sseLog: Logger;
	pipelineLog: Logger;
}

// ─── Return type ─────────────────────────────────────────────────────────────

export interface MonitoringWiringResult {
	pipelineDeps: PipelineDeps;
	sseTracker: ReturnType<typeof createSessionSSETracker>;
	pollerGatingCfg: PollerGatingConfig;
	getMonitoringState: () => MonitoringState;
	setMonitoringState: (state: MonitoringState) => void;
	/**
	 * Record that a "done" event was delivered via SSE or message poller.
	 * Prevents the status-poller's processAndApplyDone from synthesizing
	 * a duplicate "done" for the same busy→idle cycle.
	 */
	recordDoneDelivered: (sessionId: string) => void;
}

// ─── Wiring function ─────────────────────────────────────────────────────────

export function wireMonitoring(
	deps: MonitoringWiringDeps,
): MonitoringWiringResult {
	const {
		client,
		wsHandler,
		sessionMgr,
		overrides,
		toolContentStore,
		messageCache,
		statusPoller,
		pollerManager,
		registry,
		sseConsumer,
		config,
		statusLog,
		sseLog,
		pipelineLog,
	} = deps;

	// ── Monitoring reducer state ──────────────────────────────────────────────
	const sseTracker = createSessionSSETracker();
	let monitoringState: MonitoringState = initialMonitoringState();
	const pollerGatingCfg: PollerGatingConfig = {
		...DEFAULT_POLLER_GATING_CONFIG,
		...config.pollerGatingConfig,
	};

	// ── Done dedup tracking ──────────────────────────────────────────────────
	// Tracks sessions that received a "done" via SSE or message poller in the
	// current busy cycle. processAndApplyDone consumes (check + delete) entries
	// to avoid synthesizing a duplicate "done" when SSE already delivered one.
	// Bounded FIFO so orphaned entries never accumulate unboundedly.
	const MAX_DONE_DELIVERED = 512;
	const doneDeliveredByPrimary = new Set<string>();
	function addDoneDelivered(sessionId: string): void {
		doneDeliveredByPrimary.delete(sessionId);
		doneDeliveredByPrimary.add(sessionId);
		while (doneDeliveredByPrimary.size > MAX_DONE_DELIVERED) {
			const oldest = doneDeliveredByPrimary.values().next().value;
			if (oldest === undefined) break;
			doneDeliveredByPrimary.delete(oldest);
		}
	}

	// ── Poller start/stop serialization ─────────────────────────────────────
	// Guards async client.getMessages() seeding in startPoller against
	// interleaving stopPoller / repeated startPoller calls for the same session.
	const pollerLock = new KeyedLock<string>();
	const pollerDesiredState = new Map<
		string,
		{ gen: number; active: boolean }
	>();
	const MAX_POLLER_STATE_ENTRIES = 512;
	function prunePollerStateIfNeeded(): void {
		if (pollerDesiredState.size <= MAX_POLLER_STATE_ENTRIES) return;
		for (const [sid, entry] of pollerDesiredState) {
			if (!entry.active && !pollerLock.isLocked(sid)) {
				pollerDesiredState.delete(sid);
				if (pollerDesiredState.size <= MAX_POLLER_STATE_ENTRIES) break;
			}
		}
	}

	// ── Shared pipeline deps (used by status poller + message poller) ──────
	const pipelineDeps: PipelineDeps = {
		toolContentStore,
		overrides,
		messageCache,
		wsHandler,
		log: pipelineLog,
	};

	// ── Effect executor deps (used by monitoring reducer effects) ─────────
	const effectDeps: EffectDeps = {
		startPoller: (sessionId) => {
			const prev = pollerDesiredState.get(sessionId);
			const myGen = (prev?.gen ?? 0) + 1;
			pollerDesiredState.set(sessionId, { gen: myGen, active: true });
			prunePollerStateIfNeeded();

			void pollerLock.withLock(sessionId, async () => {
				const beforeState = pollerDesiredState.get(sessionId);
				if (!beforeState || beforeState.gen !== myGen || !beforeState.active) {
					return;
				}
				try {
					const msgs = await client.getMessages(sessionId);
					const afterState = pollerDesiredState.get(sessionId);
					if (!afterState || afterState.gen !== myGen || !afterState.active) {
						return;
					}
					pollerManager.startPolling(sessionId, msgs);
				} catch (err) {
					statusLog.warn(
						`Failed to seed poller for ${sessionId.slice(0, 12)}, will retry: ${err instanceof Error ? err.message : err}`,
					);
					const afterErrState = pollerDesiredState.get(sessionId);
					if (
						afterErrState &&
						afterErrState.gen === myGen &&
						afterErrState.active
					) {
						const currentPhase = monitoringState.sessions.get(sessionId);
						if (currentPhase?.phase === "busy-polling") {
							const sessions = new Map(monitoringState.sessions);
							sessions.set(sessionId, {
								phase: "busy-grace",
								busySince: currentPhase.busySince,
							});
							monitoringState = { sessions };
						}
					}
				} finally {
					const finalState = pollerDesiredState.get(sessionId);
					if (finalState && !finalState.active) {
						pollerDesiredState.delete(sessionId);
					}
				}
			});
		},
		stopPoller: (sessionId) => {
			const prev = pollerDesiredState.get(sessionId);
			const nextGen = (prev?.gen ?? 0) + 1;
			if (pollerLock.isLocked(sessionId)) {
				pollerDesiredState.set(sessionId, { gen: nextGen, active: false });
			} else {
				pollerDesiredState.delete(sessionId);
			}
			pollerManager.stopPolling(sessionId);
		},
		sendStatusToSession: (sessionId, msg) =>
			wsHandler.sendToSession(sessionId, msg),
		processAndApplyDone: (sessionId, isSubagent) => {
			// Dedup: if SSE or message poller already delivered a "done" for
			// this session in the current busy cycle, skip the synthetic
			// safety-net done. Consume the entry so the next cycle works.
			if (doneDeliveredByPrimary.has(sessionId)) {
				doneDeliveredByPrimary.delete(sessionId);
				statusLog.info(
					`Skipping synthetic done for ${sessionId.slice(0, 12)} — already delivered by primary path`,
				);
				return;
			}

			const doneMsg = { type: "done" as const, code: 0 };
			const doneViewers = wsHandler.getClientsForSession(sessionId);
			const doneResult = processEvent(
				doneMsg,
				sessionId,
				doneViewers,
				"status-poller",
			);
			applyPipelineResult(doneResult, sessionId, pipelineDeps);

			const notification = resolveNotifications(
				doneMsg,
				doneResult.route,
				isSubagent,
				sessionId,
			);
			if (notification.sendPush && config.pushManager) {
				sendPushForEvent(config.pushManager, doneMsg, sseLog, {
					sessionTitle: sessionMgr.getCachedSessionTitle?.(sessionId),
					slug: config.slug,
					sessionId,
				});
			}
			if (
				notification.broadcastCrossSession &&
				notification.crossSessionPayload
			) {
				wsHandler.broadcast(notification.crossSessionPayload as RelayMessage);
			}
		},
		clearProcessingTimeout: (sessionId) =>
			overrides.clearProcessingTimeout(sessionId),
		clearMessageActivity: (sessionId) =>
			statusPoller.clearMessageActivity(sessionId),
		log: statusLog,
	};

	// ── Session status poller wiring ────────────────────────────────────────

	statusPoller.on("changed", (statuses, statusesChanged) => {
		// List I/O must not delay state transitions: a slower old response can
		// otherwise apply busy after a newer idle cycle has already completed.
		if (statusesChanged) {
			void sessionMgr
				.sendDualSessionLists((msg) => wsHandler.broadcast(msg), { statuses })
				.catch((err: unknown) => {
					statusLog.warn(
						`Failed to broadcast session list: ${err instanceof Error ? err.message : err}`,
					);
				});
		}

		// ── Monitoring reducer: evaluate all sessions ──────────────────────
		const parentMap = sessionMgr.getSessionParentMap();
		const now = Date.now();
		const contexts = new Map<string, SessionEvalContext>();
		for (const [sessionId, status] of Object.entries(statuses)) {
			if (status == null) continue;
			contexts.set(
				sessionId,
				assembleContext(
					sessionId,
					status,
					{ connected: sseConsumer.isConnected() },
					sseTracker,
					parentMap,
					(sid) => registry.hasViewers(sid),
					now,
				),
			);
		}

		// v2 /session/active is sparse: disappearing from it means idle, not
		// deleted. Preserve parent identity for the final idle transition so
		// subagent completions cannot become root-session notifications.
		for (const [sessionId, phase] of monitoringState.sessions) {
			if (phase.phase !== "idle" && !contexts.has(sessionId)) {
				contexts.set(
					sessionId,
					assembleContext(
						sessionId,
						{ type: "idle" },
						{ connected: sseConsumer.isConnected() },
						sseTracker,
						parentMap,
						(sid) => registry.hasViewers(sid),
						now,
					),
				);
			}
		}

		const prevState = monitoringState;
		const result = evaluateAll(prevState, contexts, pollerGatingCfg);
		monitoringState = result.state;

		if (result.effects.length > 0) {
			executeEffects(result.effects, effectDeps);
		}

		// Log sessions that newly hit the safety cap
		for (const [sessionId, phase] of result.state.sessions) {
			if (
				phase.phase === "busy-capped" &&
				prevState.sessions.get(sessionId)?.phase !== "busy-capped"
			) {
				statusLog.warn(
					`Session ${sessionId.slice(0, 12)} capped — max ${DEFAULT_POLLER_GATING_CONFIG.maxPollers} concurrent pollers reached`,
				);
			}
		}
	});

	statusPoller.start();

	return {
		pipelineDeps,
		sseTracker,
		pollerGatingCfg,
		getMonitoringState: () => monitoringState,
		setMonitoringState: (state: MonitoringState) => {
			monitoringState = state;
		},
		recordDoneDelivered: (sessionId: string) => {
			addDoneDelivered(sessionId);
		},
	};
}
