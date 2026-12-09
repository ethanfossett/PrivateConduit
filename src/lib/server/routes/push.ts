import type { IncomingMessage, ServerResponse } from "node:http";
import type {
	ApiError,
	PushOkResponse,
	VapidKeyResponse,
} from "../../shared-types.js";
import { readBody } from "../http-utils.js";
import type { PushNotificationManager } from "../push.js";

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
		const body = await readBody(req);
		try {
			const { subscription, showDetails } = JSON.parse(body);
			if (!subscription?.endpoint) {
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
			pushManager.addSubscription(subscription.endpoint, {
				endpoint: subscription.endpoint,
				keys: subscription.keys,
				showDetails: showDetails === true,
			});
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
		const body = await readBody(req);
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
		const accepted = await pushManager?.sendTo(endpoint, {
			type: "delivery_check",
			title: "Conduit · Push delivery check",
			body: "This notification came from your Conduit server.",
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
		const body = await readBody(req);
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
