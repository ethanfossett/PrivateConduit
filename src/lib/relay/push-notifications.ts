// ─── Push Notification Dispatch ──────────────────────────────────────────────
// Extracted from sse-wiring.ts so both handleSSEEvent (SSE path) and
// relay-stack.ts (status/message poller paths) can fire push notifications
// for done/error/permission/question events.

import type { Logger } from "../logger.js";
import { notificationContent } from "../notification-content.js";
import type { RelayMessage } from "../types.js";

/** Minimal push manager interface for sendPushForEvent (avoids full PushNotificationManager import). */
export interface PushSender {
	sendToAll(payload: {
		type: string;
		title: string;
		body: string;
		tag: string;
		[key: string]: unknown;
	}): Promise<void>;
}

/** Session routing context for push notifications. */
export interface PushEventContext {
	sessionTitle?: string | undefined;
	slug?: string;
	sessionId?: string;
}

/**
 * Build a PushEventContext from optional values.
 * Avoids setting keys to `undefined` (required by exactOptionalPropertyTypes).
 */
export function buildPushContext(
	slug?: string,
	sessionId?: string,
	sessionTitle?: string,
): PushEventContext {
	const ctx: PushEventContext = { sessionTitle };
	if (slug != null) ctx.slug = slug;
	if (sessionId != null) ctx.sessionId = sessionId;
	return ctx;
}

/**
 * Send a push notification for notable relay messages (done, error, etc.).
 * No-op for message types that don't warrant a notification.
 * Safe to call with any RelayMessage.
 *
 * When `context` is provided, `slug` and `sessionId` are included in the
 * payload so the service worker click handler can navigate directly to the
 * originating session.
 */
export function sendPushForEvent(
	pushManager: PushSender,
	msg: RelayMessage,
	log: Logger,
	context?: PushEventContext,
): void {
	const content = notificationContent(msg, context);
	if (!content) return;
	pushManager
		.sendToAll({
			type: msg.type,
			...content,
			...(context?.slug != null && { slug: context.slug }),
			...(context?.sessionId != null && { sessionId: context.sessionId }),
		})
		.catch((err: unknown) =>
			log.warn(`Push send failed (${msg.type}): ${err}`),
		);
}
