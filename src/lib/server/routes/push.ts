import type { IncomingMessage, ServerResponse } from "node:http";
import type {
	ApiError,
	PushOkResponse,
	VapidKeyResponse,
} from "../../shared-types.js";
import { BodyTooLargeError, readBody } from "../http-utils.js";
import {
	MAX_PUSH_ENDPOINT_LENGTH,
	type PushNotificationManager,
	validatePushEndpoint,
} from "../push.js";

function sendBodyTooLarge(res: ServerResponse): void {
	res.writeHead(413, {
		"Content-Type": "application/json",
		Connection: "close",
	});
	res.end(
		JSON.stringify({
			error: {
				code: "BODY_TOO_LARGE",
				message: "Request body too large",
			},
		} satisfies ApiError),
	);
}

export async function handlePushRoutes(
	pathname: string,
	req: IncomingMessage,
	res: ServerResponse,
	pushManager: PushNotificationManager | undefined,
): Promise<boolean> {
	if (pathname === "/api/push/vapid-key" && req.method === "GET") {
		const publicKey = pushManager?.getPublicKey();
		if (!publicKey) {
			res.writeHead(404, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: {
						code: "NOT_AVAILABLE",
						message: "Push notifications not available",
					},
				} satisfies ApiError),
			);
		} else {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ publicKey } satisfies VapidKeyResponse));
		}
		return true;
	}

	if (pathname === "/api/push/subscribe" && req.method === "POST") {
		if (!pushManager) {
			res.writeHead(404, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: {
						code: "NOT_AVAILABLE",
						message: "Push notifications not available",
					},
				} satisfies ApiError),
			);
			return true;
		}
		let body: string;
		try {
			body = await readBody(req);
		} catch (err) {
			if (err instanceof BodyTooLargeError) {
				sendBodyTooLarge(res);
				return true;
			}
			throw err;
		}
		let parsed: {
			subscription?: {
				endpoint?: unknown;
				keys?: { p256dh?: string; auth?: string };
			};
			showDetails?: unknown;
		};
		try {
			parsed = JSON.parse(body);
		} catch {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: { code: "BAD_REQUEST", message: "Invalid JSON" },
				} satisfies ApiError),
			);
			return true;
		}

		const { subscription, showDetails } = parsed ?? {};
		if (typeof subscription?.endpoint !== "string" || !subscription.endpoint) {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: {
						code: "BAD_REQUEST",
						message: "Missing subscription endpoint",
					},
				} satisfies ApiError),
			);
			return true;
		}
		if (subscription.endpoint.length > MAX_PUSH_ENDPOINT_LENGTH) {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: {
						code: "INVALID_ENDPOINT",
						message: `Push endpoint exceeds maximum length of ${MAX_PUSH_ENDPOINT_LENGTH} characters`,
					},
				} satisfies ApiError),
			);
			return true;
		}
		if (
			subscription.keys != null &&
			((subscription.keys.p256dh !== undefined &&
				(typeof subscription.keys.p256dh !== "string" ||
					subscription.keys.p256dh.length > 512)) ||
				(subscription.keys.auth !== undefined &&
					(typeof subscription.keys.auth !== "string" ||
						subscription.keys.auth.length > 512)))
		) {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: {
						code: "BAD_REQUEST",
						message: "Invalid subscription keys",
					},
				} satisfies ApiError),
			);
			return true;
		}

		const endpointCheck = await pushManager.validateEndpoint(
			subscription.endpoint,
		);
		if (!endpointCheck.ok) {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: {
						code: "INVALID_ENDPOINT",
						message: endpointCheck.reason,
					},
				} satisfies ApiError),
			);
			return true;
		}

		pushManager.addSubscription(subscription.endpoint, {
			endpoint: subscription.endpoint,
			...(subscription.keys != null && { keys: subscription.keys }),
			showDetails: showDetails === true,
		});
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ ok: true } satisfies PushOkResponse));
		return true;
	}

	if (pathname === "/api/push/history" && req.method === "GET") {
		res.writeHead(200, {
			"Content-Type": "application/json",
			"Cache-Control": "no-store",
		});
		res.end(
			JSON.stringify({
				entries: pushManager?.listNotifications() ?? [],
			}),
		);
		return true;
	}

	if (pathname === "/api/push/history" && req.method === "DELETE") {
		pushManager?.clearNotificationHistory();
		res.writeHead(204, { "Cache-Control": "no-store" });
		res.end();
		return true;
	}

	if (pathname === "/api/push/test" && req.method === "POST") {
		let body: string;
		try {
			body = await readBody(req);
		} catch (err) {
			if (err instanceof BodyTooLargeError) {
				sendBodyTooLarge(res);
				return true;
			}
			throw err;
		}
		let endpoint: unknown;
		try {
			endpoint = JSON.parse(body)?.endpoint;
		} catch {
			// Report malformed and missing endpoints with the same error below.
		}
		if (typeof endpoint !== "string" || !endpoint) {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ ok: false }));
			return true;
		}
		const endpointCheck = pushManager
			? await pushManager.validateEndpoint(endpoint)
			: await validatePushEndpoint(endpoint);
		if (!endpointCheck.ok) {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ ok: false }));
			return true;
		}
		const accepted = await pushManager?.sendTo(endpoint, {
			type: "delivery_check",
			title: "Private Conduit · Push delivery check",
			body: "This notification came from your Private Conduit server.",
			tag: "conduit-delivery-check",
		});
		res.writeHead(accepted ? 200 : 503, {
			"Content-Type": "application/json",
		});
		res.end(JSON.stringify({ ok: accepted === true }));
		return true;
	}

	if (pathname === "/api/push/unsubscribe" && req.method === "POST") {
		if (!pushManager) {
			res.writeHead(404, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: {
						code: "NOT_AVAILABLE",
						message: "Push notifications not available",
					},
				} satisfies ApiError),
			);
			return true;
		}
		let body: string;
		try {
			body = await readBody(req);
		} catch (err) {
			if (err instanceof BodyTooLargeError) {
				sendBodyTooLarge(res);
				return true;
			}
			throw err;
		}
		try {
			const { endpoint } = JSON.parse(body);
			if (!endpoint) {
				res.writeHead(400, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						error: {
							code: "BAD_REQUEST",
							message: "Missing endpoint",
						},
					} satisfies ApiError),
				);
				return true;
			}
			pushManager.removeSubscription(endpoint);
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ ok: true } satisfies PushOkResponse));
		} catch {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: { code: "BAD_REQUEST", message: "Invalid JSON" },
				} satisfies ApiError),
			);
		}
		return true;
	}

	return false;
}
