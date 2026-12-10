import type { IncomingMessage, ServerResponse } from "node:http";
import type { AuthManager } from "../../auth.js";
import type {
	ApiError,
	AuthResponse,
	AuthStatusResponse,
} from "../../shared-types.js";
import {
	BodyTooLargeError,
	getClientIp,
	parseCookies,
	readBody,
} from "../http-utils.js";
import { isHttpsRequest } from "../origin.js";

export function getSessionCookieName(): string {
	return process.env["CONDUIT_DEPLOYMENT_CHANNEL"] === "testing"
		? "relay_testing_session"
		: "relay_session";
}

export function checkRequestAuth(
	req: IncomingMessage,
	auth: AuthManager,
	sessionCookieName: string,
): boolean {
	const cookies = parseCookies(req.headers.cookie ?? "");
	const sessionCookie = cookies[sessionCookieName];
	if (sessionCookie && auth.validateCookie(sessionCookie)) {
		return true;
	}

	const pinHeader = req.headers["x-relay-pin"];
	if (typeof pinHeader === "string") {
		const ip = getClientIp(req);
		const result = auth.authenticate(pinHeader, ip);
		return result.ok;
	}

	return false;
}

export async function handleAuthLogin(
	req: IncomingMessage,
	res: ServerResponse,
	auth: AuthManager,
	sessionCookieName: string,
	isTls: boolean,
): Promise<void> {
	let body: string;
	try {
		body = await readBody(req);
	} catch (err) {
		if (err instanceof BodyTooLargeError) {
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
			return;
		}
		throw err;
	}
	let pin: string;

	try {
		const data = JSON.parse(body);
		pin = String(data.pin ?? "");
	} catch {
		res.writeHead(400, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				error: { code: "BAD_REQUEST", message: "Invalid JSON" },
			} satisfies ApiError),
		);
		return;
	}

	const ip = getClientIp(req);
	const result = auth.authenticate(pin, ip);

	// TODO(B10): Auth error responses use { ok, locked, retryAfter } / { ok, attemptsLeft }
	// shape, inconsistent with the standard { error: { code, message } } used elsewhere.
	// Unifying requires a breaking API change. Track in a future API versioning pass.
	if (result.ok) {
		const secureAttr = isHttpsRequest(req, isTls) ? "; Secure" : "";
		res.writeHead(200, {
			"Content-Type": "application/json",
			"Set-Cookie": `${sessionCookieName}=${result.cookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400${secureAttr}`,
		});
		res.end(JSON.stringify({ ok: true } satisfies AuthResponse));
	} else if (result.locked) {
		res.writeHead(429, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				ok: false,
				locked: true,
				retryAfter: result.retryAfter ?? 0,
			} satisfies AuthResponse),
		);
	} else {
		const attemptsLeft = auth.getRemainingAttempts(ip);
		res.writeHead(401, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ ok: false, attemptsLeft } satisfies AuthResponse));
	}
}

export function handleAuthStatus(
	req: IncomingMessage,
	res: ServerResponse,
	auth: AuthManager,
	sessionCookieName: string,
): void {
	const hasPin = auth.hasPin();
	const authenticated = hasPin
		? checkRequestAuth(req, auth, sessionCookieName)
		: true;
	res.writeHead(200, { "Content-Type": "application/json" });
	res.end(
		JSON.stringify({
			hasPin,
			authenticated,
		} satisfies AuthStatusResponse),
	);
}
