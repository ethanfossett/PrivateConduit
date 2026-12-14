// ─── Permission & Question Handlers ──────────────────────────────────────────
//
// Questions use a bridge-less design: the frontend receives the question's
// `que_` ID via the `ask_user` WebSocket message and sends it back with the
// answer. The handler calls the OpenCode REST API directly — no in-memory
// bridge state is needed, so questions survive relay restarts.

import { isIP } from "node:net";
import { getPermissionReplyLockSet } from "../bridges/permission-bridge.js";
import { RelayError } from "../errors.js";
import type { OpenCodeClient } from "../instance/opencode-client.js";
import {
	checkCodeOutboundSecrets,
	classifySessionModelLocality,
} from "../privacy/code-outbound-guard.js";
import { isReadOnlySafeTool, isSessionReadOnly } from "../relay/sse-wiring.js";
import { getSelectedSessionModel } from "../session/session-model.js";
import type { PayloadMap } from "./payloads.js";
import { mergeProjectOverlay } from "./project-overlay.js";
import { resolveSession } from "./resolve-session.js";
import type { HandlerDeps } from "./types.js";

const PRIVATE_MULLVAD_PREFIX = "private_mullvad__";
const PRIVATE_MULLVAD_FETCH_TOOL = "private_mullvad__private_web_fetch";
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NUMERIC_OR_HEX_LABEL_RE = /^(?:0x[0-9a-f]+|\d+)$/i;
const BLOCKED_MULLVAD_HOST_SUFFIXES = [
	".local",
	".internal",
	".localhost",
	".home",
	".test",
	".invalid",
	".onion",
	".ts.net",
	".home.arpa",
	".lan",
	".arpa",
] as const;

function isPrivateMullvadTool(toolName: string): boolean {
	return toolName.trim().toLowerCase().startsWith(PRIVATE_MULLVAD_PREFIX);
}

function isPrivateMullvadFetchTool(toolName: string): boolean {
	return toolName.trim().toLowerCase() === PRIVATE_MULLVAD_FETCH_TOOL;
}

/**
 * Validate that a persistence pattern for `private_mullvad__private_web_fetch`
 * is strictly a single public FQDN (no wildcards, no IP literals, no scheme,
 * no path/port, no internal/Tailnet suffixes).
 */
export function isValidSinglePublicHostname(pattern: string): boolean {
	if (typeof pattern !== "string") return false;
	const normalized = pattern.trim().toLowerCase();
	if (normalized.length < 3 || normalized.length > 253) return false;
	if (/[\s*?/:@\\[\]]/.test(normalized)) return false;
	if (
		normalized.startsWith(".") ||
		normalized.endsWith(".") ||
		normalized.includes("..")
	) {
		return false;
	}
	if (isIP(normalized) !== 0) return false;

	const labels = normalized.split(".");
	if (labels.length < 2) return false;
	if (labels.every((label) => NUMERIC_OR_HEX_LABEL_RE.test(label))) {
		return false;
	}
	for (const label of labels) {
		if (!DNS_LABEL_RE.test(label)) return false;
	}
	const tld = labels[labels.length - 1] ?? "";
	if (/^\d+$/.test(tld)) return false;

	if (
		normalized === "localhost" ||
		BLOCKED_MULLVAD_HOST_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
	) {
		return false;
	}
	return true;
}

/**
 * After a question is answered or rejected, the model resumes processing.
 * Restart the inactivity timeout so we detect if the model stalls.
 * (The timeout was cleared when the question was asked — see event-pipeline.ts.)
 */
function restartProcessingTimeout(deps: HandlerDeps, sessionId: string): void {
	if (!sessionId) return;
	deps.overrides.startProcessingTimeout(sessionId, () => {
		deps.log.warn(
			`session=${sessionId} Processing timeout (120s) after question answered — broadcasting done`,
		);
		deps.wsHandler.sendToSession(
			sessionId,
			new RelayError(
				"No response received — the model may be unavailable or your usage quota may be exhausted. Try a different model.",
				{ code: "PROCESSING_TIMEOUT" },
			).toMessage(),
		);
		deps.wsHandler.sendToSession(sessionId, { type: "done", code: 1 });
	});
}

export async function handlePermissionResponse(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["permission_response"],
): Promise<void> {
	const {
		requestId,
		decision,
		persistScope,
		persistPattern,
		overrideReadOnly,
	} = payload;
	const inFlightReplies = getPermissionReplyLockSet(
		deps.permissionBridge,
		deps.inFlightPermissionReplies,
	);
	if (inFlightReplies.has(requestId)) return;

	inFlightReplies.add(requestId);
	try {
		const selectedSession = resolveSession(deps, clientId) ?? "";
		const result = deps.permissionBridge.onPermissionResponse(
			requestId,
			decision,
			false,
		);
		const sessionId = result?.sessionId || selectedSession;
		if (!result) return;

		const readOnlyRestricted = Boolean(
			sessionId &&
				isSessionReadOnly(sessionId, deps.overrides, () =>
					deps.sessionMgr?.getSessionParentMap?.(),
				) &&
				!isReadOnlySafeTool(result.toolName),
		);

		const isMullvadTool = isPrivateMullvadTool(result.toolName);
		const normalizedMullvadHost =
			isMullvadTool &&
			decision === "allow_always" &&
			isPrivateMullvadFetchTool(result.toolName) &&
			persistScope === "pattern" &&
			typeof persistPattern === "string" &&
			isValidSinglePublicHostname(persistPattern)
				? persistPattern.trim().toLowerCase()
				: undefined;

		// Narrow pattern-scoped approvals must NOT send "always" to OpenCode,
		// because OpenCode's "always" reply persists ALL `save` resources
		// project-wide. Reply "once" for this request and persist only the exact
		// chosen pattern below.
		const isNarrowPatternPersist =
			decision === "allow_always" &&
			persistScope === "pattern" &&
			Boolean(persistPattern);

		let upstreamDecision: "once" | "always" | "reject" =
			isNarrowPatternPersist || (isMullvadTool && result.mapped === "always")
				? "once"
				: result.mapped;
		let resolvedDecision: string = result.mapped;
		let allowPersist = decision === "allow_always" && Boolean(persistScope);
		let effectivePersistPattern = persistPattern;

		if (isMullvadTool && decision === "allow_always") {
			if (normalizedMullvadHost) {
				effectivePersistPattern = normalizedMullvadHost;
			} else {
				// Block wildcard `*` / tool-wide / non-FQDN persistence on private_mullvad__*
				// and downgrade cleanly to a one-time approval.
				upstreamDecision = "once";
				resolvedDecision = "once";
				allowPersist = false;
				deps.log.warn(
					`client=${clientId} session=${sessionId} Blocked broad/wildcard persistence for ${result.toolName} (scope=${persistScope ?? "none"}, pattern=${persistPattern ?? "*"}) — downgraded to once`,
				);
			}
		}

		if (readOnlyRestricted) {
			if (result.mapped !== "reject" && overrideReadOnly !== true) {
				upstreamDecision = "reject";
				resolvedDecision = "reject";
				allowPersist = false;
				deps.log.info(
					`client=${clientId} session=${sessionId} Read-Only mode blocked mutating permission for ${result.toolName}`,
				);
			} else if (upstreamDecision === "always") {
				// Never persist allow_always rules while Read-Only is active.
				upstreamDecision = "once";
				allowPersist = false;
			}
		}

		deps.log.info(
			`client=${clientId} session=${sessionId} ${result.toolName}: ${upstreamDecision}`,
		);
		try {
			await deps.client.replyPermission({
				id: requestId,
				sessionId,
				decision: upstreamDecision,
			});
		} catch (err) {
			deps.log.warn(
				`client=${clientId} session=${sessionId} replyPermission failed for ${requestId}: ${err}`,
			);
			deps.wsHandler.sendTo(clientId, {
				...RelayError.fromCaught(
					err,
					"HANDLER_ERROR",
					"Could not deliver permission decision",
				).toMessage(),
				code: "PERMISSION_REPLY_FAILED",
			});
			return;
		}

		deps.permissionBridge.onPermissionReplied(requestId);
		deps.wsHandler.broadcast({
			type: "permission_resolved",
			requestId,
			decision: resolvedDecision,
		});

		// Persist to OpenCode when the user chose "Always Allow" (never while Read-Only is active on mutating tools)
		if (allowPersist && persistScope && !readOnlyRestricted) {
			await persistPermissionRule(
				deps,
				sessionId,
				result.toolName,
				persistScope,
				effectivePersistPattern,
			);
		}
	} finally {
		inFlightReplies.delete(requestId);
	}
}

async function persistPermissionRule(
	deps: HandlerDeps,
	sessionId: string,
	toolName: string,
	scope: "tool" | "pattern",
	pattern?: string,
): Promise<void> {
	// Defense-in-depth: never persist wildcard/tool-wide rules or repo-overlay
	// entries for private_mullvad__* tools; only session-scoped single-hostname
	// rules for private_web_fetch are permitted.
	const isMullvadTool = isPrivateMullvadTool(toolName);
	if (isMullvadTool) {
		if (
			!isPrivateMullvadFetchTool(toolName) ||
			scope !== "pattern" ||
			!pattern ||
			!isValidSinglePublicHostname(pattern)
		) {
			deps.log.warn(
				`Refused disallowed persistence for ${toolName} (scope=${scope}, pattern=${pattern ?? "*"})`,
			);
			return;
		}
	}

	const resource =
		scope === "pattern" && pattern
			? isMullvadTool
				? pattern.trim().toLowerCase()
				: pattern
			: "*";

	// Preferred (v2): add a session-scoped allow rule via
	// PATCH /api/session/{id} { permissions: [...] }. This never writes the
	// project's .opencode/opencode.jsonc, and OpenCode additionally persists
	// project-wide saved permissions itself when the reply decision is
	// "always" (using the request's `save` resources).
	const client = deps.client as Partial<OpenCodeClient>;
	const addSessionPermission = client.addSessionPermission;
	if (sessionId && typeof addSessionPermission === "function") {
		try {
			await addSessionPermission.call(deps.client, sessionId, {
				action: toolName,
				resource,
				effect: "allow",
			});
			deps.log.info(
				`Persisted session permission: ${toolName} scope=${scope} resource=${resource}`,
			);
			return;
		} catch (err) {
			deps.log.warn(
				`Session permission persist failed, falling back to project config: ${err}`,
			);
		}
	}

	// Zero-repo-pollution: never fall back to writing `.opencode/opencode.json`
	// for private_mullvad__* tools.
	if (isMullvadTool) {
		return;
	}

	// Legacy fallback: write the project overlay for clients that don't expose
	// a session permission ruleset.
	try {
		const config = await deps.client.getConfig();
		const rawPermission = config["permission"];

		// Normalise: if permission is a simple string ("ask"/"allow"/"deny"),
		// expand to { "*": <value> } so we can add tool-level entries.
		let currentPermission: Record<string, unknown>;
		if (typeof rawPermission === "string") {
			currentPermission = { "*": rawPermission };
		} else if (
			rawPermission &&
			typeof rawPermission === "object" &&
			!Array.isArray(rawPermission)
		) {
			currentPermission = {
				...(rawPermission as Record<string, unknown>),
			};
		} else {
			currentPermission = {};
		}

		if (scope === "tool") {
			currentPermission[toolName] = "allow";
		} else if (scope === "pattern" && pattern) {
			const currentRule = currentPermission[toolName];
			const ruleObject =
				typeof currentRule === "object" &&
				currentRule !== null &&
				!Array.isArray(currentRule)
					? { ...(currentRule as Record<string, unknown>) }
					: {};
			ruleObject[pattern] = "allow";
			currentPermission[toolName] = ruleObject;
		} else {
			return;
		}

		await mergeProjectOverlay(
			deps.config.projectDir,
			{ permission: currentPermission },
			deps.log,
		);
		deps.log.info(`Persisted: ${toolName} ${scope}=${pattern ?? "*"}`);
	} catch (err) {
		deps.log.warn(`Config persist failed: ${err}`);
	}
}

/**
 * Convert the browser's answers object into OpenCode's positional `string[][]`
 * format. Answers are keyed by v2 form field key (or by field index for older
 * clients); the object is built in field order, so preserving insertion order
 * keeps each entry aligned with its field. A multiselect value may already be
 * an array of selected labels; single values are wrapped in a one-element array.
 * Empty/omitted answers become an empty array.
 */
function formatAnswers(
	rawAnswers: Record<string, string | string[]>,
): string[][] {
	return Object.values(rawAnswers).map((value) => {
		if (Array.isArray(value)) return value.map((v) => String(v));
		if (value === undefined || value === null || value === "") return [];
		return [String(value)];
	});
}

export async function handleAskUserResponse(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["ask_user_response"],
): Promise<void> {
	const { toolId, answers } = payload;
	const sessionId =
		deps.questionBridge?.getSessionId(toolId) ||
		resolveSession(deps, clientId) ||
		"";

	const formatted = formatAnswers(answers);
	const answerText = formatted.flat().filter(Boolean).join("\n");
	if (answerText) {
		const activeModel = sessionId
			? getSelectedSessionModel(
					deps.overrides,
					sessionId,
					deps.config?.configDir,
				)
			: undefined;
		const secretCheck = await checkCodeOutboundSecrets({
			text: answerText,
			providerLocality: classifySessionModelLocality(activeModel),
			allowSecretsOnce: payload.allowSecretsOnce === true,
		});
		if (secretCheck.blocked) {
			deps.log.warn(
				`client=${clientId} session=${sessionId} Blocked question answer containing secrets on hosted model`,
			);
			deps.wsHandler.sendTo(clientId, {
				type: "ask_user_error",
				toolId,
				message: secretCheck.summary,
			});
			deps.wsHandler.sendTo(clientId, {
				type: "error",
				code: "SECRET_DETECTED",
				message: secretCheck.summary,
				statusCode: 422,
				details: {
					matches: secretCheck.matches.map((m) => ({
						source: m.source,
						category: m.category,
						label: m.label,
						maskedPreview: m.maskedPreview,
					})),
				},
			});
			return;
		}
	}

	// Route to the question's owning session recorded by QuestionBridge
	// (falling back to the client's currently viewed session if unrecorded).
	deps.log.info(`client=${clientId} session=${sessionId} answering: ${toolId}`);

	try {
		await deps.client.replyQuestion({
			id: toolId,
			sessionId,
			answers: formatted,
		});
		deps.questionBridge?.resolveQuestion(toolId);
		deps.wsHandler.broadcast({ type: "ask_user_resolved", toolId, sessionId });
		if (sessionId)
			deps.sessionMgr.decrementPendingQuestionCount(sessionId, toolId);
		restartProcessingTimeout(deps, sessionId);
	} catch {
		deps.log.warn(
			`client=${clientId} session=${sessionId} replyQuestion failed for ${toolId}`,
		);

		// Notify the frontend so the QuestionCard can show an error
		// instead of silently reverting after 10s timeout.
		deps.wsHandler.sendTo(clientId, {
			type: "ask_user_error",
			toolId,
			message:
				"Could not deliver your answer to this question. Check that the question is still pending and try again.",
		});
	}
}

export async function handleQuestionReject(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["question_reject"],
): Promise<void> {
	const { toolId } = payload;
	if (!toolId) return;

	const sessionId =
		deps.questionBridge?.getSessionId(toolId) ||
		resolveSession(deps, clientId) ||
		"";

	deps.log.info(`client=${clientId} session=${sessionId} rejecting: ${toolId}`);

	try {
		await deps.client.rejectQuestion(toolId, sessionId);
		deps.questionBridge?.resolveQuestion(toolId);
		deps.wsHandler.broadcast({ type: "ask_user_resolved", toolId, sessionId });
		if (sessionId)
			deps.sessionMgr.decrementPendingQuestionCount(sessionId, toolId);
		restartProcessingTimeout(deps, sessionId);
	} catch {
		deps.log.warn(
			`client=${clientId} session=${sessionId} rejectQuestion failed for ${toolId}`,
		);

		// Notify the frontend so the QuestionCard can show an error
		deps.wsHandler.sendTo(clientId, {
			type: "ask_user_error",
			toolId,
			message:
				"Could not skip this question. Check that it is still pending and try again.",
		});
	}
}
