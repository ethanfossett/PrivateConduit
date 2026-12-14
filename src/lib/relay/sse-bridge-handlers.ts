// ─── SSE Bridge & Side-Effect Handlers ───────────────────────────────────────
// Permission/question bridge SSE interception, Read-Only safety mode auto-reject
// of non-safe tools, reference catalog refresh, and session-list refresh triggers.

import type { PermissionId } from "../shared-types.js";
import type { OpenCodeEvent, RelayMessage } from "../types.js";
import {
	hasSessionID,
	isFormCancelledEvent,
	isFormCreatedEvent,
	isFormRepliedEvent,
	isPermissionRepliedEvent,
	isSessionErrorEvent,
} from "./opencode-events.js";
import { buildPushContext, sendPushForEvent } from "./push-notifications.js";
import type { SSEWiringDeps } from "./sse-wiring.js";

// ─── Read-Only Safe Tools ────────────────────────────────────────────────────

const BASE_READ_ONLY_SAFE_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"glob",
	"grep",
	"list",
	"ls",
	"lsp",
	"todoread",
	"question",
	"ask_user",
	"private_mullvad__private_web_search",
	"private_mullvad__private_web_fetch",
]);

const NATIVE_WEB_TOOLS: ReadonlySet<string> = new Set([
	"webfetch",
	"websearch",
]);

export interface ReadOnlyToolOptions {
	/**
	 * When true, native `webfetch` and `websearch` are excluded from
	 * Read-Only safe tools so only Mullvad MCP web tools may reach
	 * PermissionBridge. Defaults to `isMullvadOnlyEgressActive()`.
	 */
	mullvadOnly?: boolean;
}

/**
 * Returns true when Mullvad-only egress isolation is active via environment
 * flags (`CONDUIT_SANDBOX_MULLVAD_ONLY=1`, `CONDUIT_SANDBOX_NO_NET=1`, or
 * `CONDUIT_MULLVAD_MCP_BRIDGE=1`).
 */
export function isMullvadOnlyEgressActive(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return (
		env["CONDUIT_SANDBOX_MULLVAD_ONLY"] === "1" ||
		env["CONDUIT_SANDBOX_NO_NET"] === "1" ||
		env["CONDUIT_MULLVAD_MCP_BRIDGE"] === "1"
	);
}

const MAX_READ_ONLY_ANCESTOR_DEPTH = 32;

/**
 * Returns true ONLY for read-only inspection/question tools (and Private
 * Conduit Mullvad read-only web tools, which still require `permission: "ask"`)
 * that are permitted to reach `PermissionBridge` while Read-Only / Plan Safety
 * Mode is enabled on a session.
 *
 * When Mullvad-only egress is active, native `webfetch` and `websearch` are
 * excluded and auto-rejected in Read-Only mode as well.
 */
export function isReadOnlySafeTool(
	toolName: string,
	options?: ReadOnlyToolOptions,
): boolean {
	const normalized = toolName.trim().toLowerCase();
	if (BASE_READ_ONLY_SAFE_TOOLS.has(normalized)) {
		return true;
	}
	const mullvadOnly = options?.mullvadOnly ?? isMullvadOnlyEgressActive();
	if (!mullvadOnly && NATIVE_WEB_TOOLS.has(normalized)) {
		return true;
	}
	return false;
}

/**
 * Check whether Read-Only safety mode is active for `sessionId` or any of its
 * ancestors in `parentMap` (bounded depth, cycle-safe). This ensures `task`
 * subagent children inherit their parent session's Read-Only enforcement.
 */
export function isSessionReadOnly(
	sessionId: string | undefined,
	overrides: { isReadOnly?: (sid: string) => boolean } | undefined,
	getParentMap?: () => ReadonlyMap<string, string> | undefined,
): boolean {
	if (!sessionId || !overrides?.isReadOnly) return false;
	if (overrides.isReadOnly(sessionId)) return true;

	const parentMap = getParentMap?.();
	if (!parentMap || parentMap.size === 0) return false;

	const visited = new Set<string>([sessionId]);
	let current = parentMap.get(sessionId);
	let depth = 0;
	while (current && depth < MAX_READ_ONLY_ANCESTOR_DEPTH) {
		if (visited.has(current)) break;
		visited.add(current);
		if (overrides.isReadOnly(current)) return true;
		current = parentMap.get(current);
		depth++;
	}
	return false;
}

// ─── Reference catalog refresh ───────────────────────────────────────────────
// `reference.updated` carries no payload — like OpenCode's own clients, conduit
// re-fetches the location's reference catalog and rebroadcasts it to browsers
// feeding the composer's @ menu. Throttled per relay deps object.

const REFERENCE_REFRESH_THROTTLE_MS = 750;
const lastReferenceRefresh = new WeakMap<object, number>();

/** Re-fetch + broadcast the reference catalog (best-effort). */
export function refreshReferences(deps: SSEWiringDeps): void {
	if (!deps.listReferences) return;
	const now = Date.now();
	const last = lastReferenceRefresh.get(deps) ?? 0;
	if (now - last < REFERENCE_REFRESH_THROTTLE_MS) return;
	lastReferenceRefresh.set(deps, now);
	deps
		.listReferences()
		.then((references) => {
			deps.wsHandler.broadcast({ type: "reference_list", references });
		})
		.catch((err: unknown) =>
			deps.log.warn(`Failed to refresh references: ${err}`),
		);
}

// ─── Session-list refresh triggers ───────────────────────────────────────────
// Any v2 session lifecycle mutation (whether triggered by Conduit, the TUI, or
// another client) should refresh the browser session list + parent map. The
// translator emits no relay message for these; sse-wiring performs the refresh.

export const SESSION_LIST_REFRESH_EVENTS: ReadonlySet<string> = new Set([
	"session.created",
	"session.updated",
	"session.renamed",
	"session.deleted",
	"session.moved",
]);

// ─── Bridge Event Handlers ───────────────────────────────────────────────────

/**
 * Handle `permission.asked` via PermissionBridge, enforcing Read-Only safety
 * mode auto-rejection for non-safe tools.
 */
export function handlePermissionAskedEvent(
	deps: SSEWiringDeps,
	event: OpenCodeEvent,
	eventSessionId: string | undefined,
): void {
	const {
		permissionBridge,
		overrides,
		wsHandler,
		pushManager,
		sessionMgr,
		log,
	} = deps;
	const pending = permissionBridge.onPermissionRequest(event);

	// Broadcast directly from bridge data — bypasses the translator so
	// permissions are delivered even when the SSE event lacks sessionID.
	if (pending) {
		// Prefer bridge's sessionId; fall back to the event-level
		// sessionId so the notification is never empty-string (which
		// getRemotePermissions filters out).
		const permSessionId = pending.sessionId || eventSessionId || "";
		if (
			permSessionId &&
			isSessionReadOnly(
				permSessionId,
				overrides,
				() =>
					deps.getSessionParentMap?.() ?? sessionMgr.getSessionParentMap?.(),
			) &&
			!isReadOnlySafeTool(pending.toolName)
		) {
			log.info(
				`session=${permSessionId} Read-Only mode blocking mutating tool permission: ${pending.toolName} (${pending.requestId})`,
			);
			if (deps.replyPermission) {
				permissionBridge.onPermissionReplied(pending.requestId);
				deps
					.replyPermission({
						id: pending.requestId,
						sessionId: permSessionId,
						decision: "reject",
					})
					.catch((err: unknown) =>
						log.warn(
							`Failed to auto-reject read-only permission ${pending.requestId}: ${err}`,
						),
					);
				wsHandler.broadcast({
					type: "permission_resolved",
					requestId: pending.requestId,
					decision: "reject",
				});
				return;
			}
		}
		const permMsg: RelayMessage = {
			type: "permission_request",
			sessionId: permSessionId,
			requestId: pending.requestId,
			toolName: pending.toolName,
			toolInput: pending.toolInput,
			always: pending.always ?? [],
		};
		wsHandler.broadcast(permMsg);
		if (pushManager) {
			sendPushForEvent(
				pushManager,
				permMsg,
				log,
				buildPushContext(
					deps.slug,
					permSessionId,
					sessionMgr.getCachedSessionTitle?.(permSessionId),
				),
			);
		}
	} else if (pushManager) {
		// Bridge rejected (missing id/permission) — still attempt push
		const props = event.properties;
		const id = typeof props["id"] === "string" ? props["id"] : "unknown";
		const tool =
			typeof props["action"] === "string" ? props["action"] : "A tool";
		sendPushForEvent(
			pushManager,
			{
				type: "permission_request",
				sessionId: eventSessionId ?? "",
				requestId: id as PermissionId,
				toolName: tool,
				toolInput: {},
			},
			log,
			buildPushContext(
				deps.slug,
				eventSessionId,
				sessionMgr.getCachedSessionTitle?.(eventSessionId),
			),
		);
	}
}

/**
 * Intercept bridge/lifecycle side-effect events before the main translator
 * pipeline. Returns `true` when the event is completely handled and must NOT
 * proceed to `translator.translate()` (currently `permission.asked`).
 */
export function handleBridgeAndLifecycleEvents(
	deps: SSEWiringDeps,
	event: OpenCodeEvent,
	eventSessionId: string | undefined,
): boolean {
	const { sessionMgr, permissionBridge, wsHandler, pushManager, log } = deps;

	// ── Permission / question bridge routing ──────────────────────────────
	if (event.type === "permission.asked") {
		handlePermissionAskedEvent(deps, event, eventSessionId);
		// Skip the translator to avoid double-broadcasting.
		return true;
	}

	if (event.type === "form.created") {
		log.debug(`form.created: event received`);
		if (eventSessionId) {
			if (isFormCreatedEvent(event)) {
				const formId = event.properties.form?.id;
				if (typeof formId === "string" && formId) {
					deps.questionBridge?.recordQuestion(formId, eventSessionId);
				}
			}
			sessionMgr.incrementPendingQuestionCount(eventSessionId);
		}
		if (pushManager) {
			sendPushForEvent(
				pushManager,
				{ type: "ask_user", toolId: "", questions: [] },
				log,
				buildPushContext(
					deps.slug,
					eventSessionId,
					sessionMgr.getCachedSessionTitle?.(eventSessionId),
				),
			);
		}
	}

	if (isFormRepliedEvent(event) || isFormCancelledEvent(event)) {
		const toolId = event.properties.id;
		const owningSessionId =
			deps.questionBridge?.resolveQuestion(toolId) || eventSessionId;
		if (owningSessionId) {
			sessionMgr.decrementPendingQuestionCount(owningSessionId, toolId);
		}
		wsHandler.broadcast({
			type: "ask_user_resolved",
			toolId,
			...(owningSessionId && { sessionId: owningSessionId }),
		});
	}

	if (isPermissionRepliedEvent(event)) {
		const { requestID, reply } = event.properties;
		permissionBridge.onPermissionReplied(requestID);
		if (typeof reply === "string") {
			wsHandler.broadcast({
				type: "permission_resolved",
				requestId: requestID as PermissionId,
				decision: reply,
			});
		}
	}

	// ── Session lifecycle → refresh session list ─────────────────────────
	if (SESSION_LIST_REFRESH_EVENTS.has(event.type)) {
		const props = event.properties;
		const childId = hasSessionID(props) ? props.sessionID : undefined;
		const parentId =
			typeof props["parentID"] === "string" ? props["parentID"] : undefined;
		if (childId && parentId) {
			sessionMgr.addToParentMap(childId, parentId);
		}

		const statuses = deps.getSessionStatuses?.();
		sessionMgr
			.sendDualSessionLists((msg) => wsHandler.broadcast(msg), { statuses })
			.catch((err) =>
				log.warn(`Failed to refresh sessions after ${event.type}: ${err}`),
			);
	}

	// ── Log session errors for debugging ──────────────────────────────────
	if (isSessionErrorEvent(event)) {
		const err = event.properties.error;
		log.warn(
			`event=${event.type} session=${eventSessionId ?? "?"} Session error: ${err?.type ?? "?"} — ${err?.message ?? "(no message)"}`,
		);
	}

	// ── SSE idle hint → status poller for fast transition detection ──────
	if (event.type === "session.idle" && eventSessionId && deps.statusPoller) {
		deps.statusPoller.notifySSEIdle(eventSessionId);
	}

	// ── Reference catalog refresh → @-mention menu ───────────────────────
	if (event.type === "reference.updated") {
		refreshReferences(deps);
	}

	return false;
}
