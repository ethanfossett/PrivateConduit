// ─── Daemon WebSocket Upgrade Router ─────────────────────────────────────────
// Routes HTTP `upgrade` requests for `/p/{slug}/ws` to the project relay's WSS,
// enforcing CSWSH origin validation, PIN authentication, lazy relay startup,
// and 503 Service Unavailable responses on failure.

import type { Server as HttpServer, IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { formatErrorDetail } from "../errors.js";
import type { Logger } from "../logger.js";
import type { ProjectRelay } from "../relay/relay-stack.js";
import { isAllowedWsOrigin } from "../server/origin.js";

export interface DaemonWsUpgradeDeps {
	isTlsEnabled: () => boolean;
	hasPin: () => boolean;
	checkAuth: (req: IncomingMessage) => boolean;
	isShuttingDown: () => boolean;
	ensureRelayStarted: (slug: string) => void;
	waitForRelay: (slug: string, timeoutMs: number) => Promise<ProjectRelay>;
	touchLastUsed: (slug: string) => void;
	log: Logger;
	relayWaitTimeoutMs?: number;
}

const DEFAULT_RELAY_WAIT_TIMEOUT_MS = 10_000;

/**
 * Handle a single HTTP `upgrade` event for `/p/{slug}/ws`.
 * Exported separately so unit tests can exercise origin checks, PIN gating,
 * lazy relay startup, and 503 error responses directly.
 */
export async function handleWsUpgradeRequest(
	req: IncomingMessage,
	socket: Duplex,
	head: Buffer,
	deps: DaemonWsUpgradeDeps,
): Promise<void> {
	if (!isAllowedWsOrigin(req, deps.isTlsEnabled())) {
		deps.log.warn(
			{ origin: req.headers.origin, url: req.url },
			"WS upgrade rejected: invalid origin",
		);
		socket.destroy();
		return;
	}

	const match = req.url?.match(/^\/p\/([^/]+)\/ws(?:\?|$)/);
	if (!match) {
		deps.log.debug(
			{ url: req.url },
			"WS upgrade rejected: URL does not match /p/{slug}/ws",
		);
		socket.destroy();
		return;
	}
	// biome-ignore lint/style/noNonNullAssertion: safe — regex capture group exists when match is truthy
	const slug = match[1]!;

	// Auth gate — check before waiting for relay (fail fast on bad credentials)
	if (deps.hasPin() && !deps.checkAuth(req)) {
		deps.log.warn({ slug }, "WS upgrade rejected: auth failed");
		socket.destroy();
		return;
	}

	try {
		// Lazy relay start: trigger creation on first WS connection
		deps.ensureRelayStarted(slug);
		const relay = await deps.waitForRelay(
			slug,
			deps.relayWaitTimeoutMs ?? DEFAULT_RELAY_WAIT_TIMEOUT_MS,
		);
		if (socket.destroyed || deps.isShuttingDown()) {
			if (!socket.destroyed) socket.destroy();
			return;
		}
		deps.log.debug({ slug }, "WS upgrade accepted");
		deps.touchLastUsed(slug);
		relay.wsHandler.handleUpgrade(req, socket, head);
	} catch (err) {
		const errMsg = err instanceof Error ? err.message : String(err);
		deps.log.warn(
			{ slug, error: formatErrorDetail(err) },
			`WS upgrade rejected: ${errMsg}`,
		);
		if (!socket.destroyed) {
			if (socket.writable) {
				socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
			}
			socket.destroy();
		}
	}
}

/**
 * Attach the `/p/{slug}/ws` WebSocket upgrade listener to the active HTTP/HTTPS server.
 */
export function attachWebSocketUpgradeHandler(
	wsServer: HttpServer,
	deps: DaemonWsUpgradeDeps,
): void {
	wsServer.on("upgrade", (req, socket, head) => {
		void handleWsUpgradeRequest(req, socket, head, deps);
	});
}
