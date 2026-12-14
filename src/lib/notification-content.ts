// ─── Notification Content ────────────────────────────────────────────────────
// Single source of truth for notification title/body/tag per event type.
// Used by both server-side push (sse-wiring.ts) and browser Notification API
// (ws-notifications.ts) so the copy stays consistent.

import type { RelayMessage } from "./shared-types.js";

/** Maximum retention age for persisted local notification history (14 days). */
export const NOTIFICATION_HISTORY_TTL_MS = 14 * 24 * 60 * 60 * 1000;

export interface NotificationContent {
	title: string;
	body: string;
	tag: string;
}

/**
 * Derive notification content from a relay message.
 * Returns `null` for message types that don't warrant a notification.
 */
export function notificationContent(
	msg: RelayMessage,
	context?: {
		slug?: string | undefined;
		sessionId?: string | undefined;
		sessionTitle?: string | undefined;
	},
): NotificationContent | null {
	const sessionId =
		context?.sessionId ?? ("sessionId" in msg ? msg.sessionId : undefined);
	const location = [context?.slug, context?.sessionTitle?.trim().slice(0, 100)]
		.filter(Boolean)
		.join(" · ");
	const describe = (body: string) => (location ? `${location}\n${body}` : body);
	const tag = (kind: string) =>
		[kind, context?.slug, sessionId].filter(Boolean).join(":");
	switch (msg.type) {
		case "done":
			return {
				title:
					msg.code === 0
						? "Private Conduit · Task complete"
						: "Private Conduit · Task ended",
				body: describe(
					msg.code === 0
						? "Your reply is ready. Tap to open the session."
						: "The run ended with an error. Tap to review the session.",
				),
				tag: tag("opencode-done"),
			};
		case "error":
			return {
				title: "Private Conduit · Task error",
				body: describe("OpenCode reported an error. Tap to see what happened."),
				tag: tag("opencode-error"),
			};
		case "permission_request":
			return {
				title: "Private Conduit · Approval needed",
				body: describe(
					`${msg.toolName.slice(0, 80) || "A tool"} is waiting for your approval.`,
				),
				tag: tag(`perm-${msg.requestId ?? "unknown"}`),
			};
		case "ask_user":
			return {
				title: "Private Conduit · Input needed",
				body: describe("OpenCode is waiting for your answer. Tap to respond."),
				tag: tag(msg.toolId ? `opencode-ask-${msg.toolId}` : "opencode-ask"),
			};
		default:
			return null;
	}
}
