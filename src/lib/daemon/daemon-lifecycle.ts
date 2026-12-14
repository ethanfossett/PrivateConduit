// ─── Daemon Lifecycle (extracted from Daemon) ────────────────────────────────
// Standalone functions for HTTP and IPC server lifecycle management,
// parameterized by a DaemonLifecycleContext so they can be tested and
// composed independently.

import { chmodSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
	createServer,
	type Server as HttpServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import {
	createServer as createNetServer,
	isIP,
	type Server as NetServer,
	type Socket,
} from "node:net";

import { formatErrorDetail } from "../errors.js";
import { createLogger } from "../logger.js";
import { serveStaticFile, tryServeStatic } from "../server/static-files.js";
import type { SetupInfoResponse } from "../shared-types.js";
import type { DaemonStatus } from "./daemon.js";
import { buildIPCHandlers, type DaemonIPCContext } from "./daemon-ipc.js";
import {
	createCommandRouter,
	parseCommand,
	serializeResponse,
} from "./ipc-protocol.js";
import { removeSocketFile } from "./pid-manager.js";

// ─── Constants ──────────────────────────────────────────────────────────────

const SHUTDOWN_TIMEOUT_MS = 5_000;
/** Maximum allowed byte length of a single IPC JSON-line frame (64 KiB). */
export const MAX_IPC_LINE_BYTES = 64 * 1024;
const log = createLogger("daemon");

// ─── Redirect Sanitization ──────────────────────────────────────────────────

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional check for CR/LF and control characters
const UNSAFE_HOST_CHARS = /[\s\r\n@/\\?#\x00-\x1f\x7f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional check for CR/LF and control characters
const UNSAFE_PATH_CHARS = /[\r\n\x00-\x1f\x7f]/;
const HOST_LABEL_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

function isValidPortString(portStr: string | undefined): boolean {
	if (portStr === undefined) return true;
	if (!/^\d{1,5}$/.test(portStr)) return false;
	const n = Number.parseInt(portStr, 10);
	return n >= 1 && n <= 65535;
}

/**
 * Strictly validate an HTTP Host header and return a safe host (without port)
 * for use in redirect `Location` headers. Falls back to `"localhost"` if invalid.
 */
export function sanitizeRedirectHost(hostHeader: string | undefined): string {
	if (!hostHeader || typeof hostHeader !== "string") {
		return "localhost";
	}
	if (UNSAFE_HOST_CHARS.test(hostHeader)) {
		return "localhost";
	}

	// Bracketed IPv6 literal with optional port: [::1] or [::1]:8443
	const ipv6Match = /^(\[[0-9a-fA-F:]+\])(?::(\d{1,5}))?$/.exec(hostHeader);
	if (ipv6Match) {
		const bracketed = ipv6Match[1];
		const portStr = ipv6Match[2];
		if (
			bracketed &&
			isValidPortString(portStr) &&
			isIP(bracketed.slice(1, -1)) === 6
		) {
			return bracketed;
		}
		return "localhost";
	}

	// Hostname or IPv4 literal with optional port
	const hostMatch = /^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(hostHeader);
	if (!hostMatch) {
		return "localhost";
	}
	const host = hostMatch[1];
	const portStr = hostMatch[2];
	if (!host || host.length > 253 || !isValidPortString(portStr)) {
		return "localhost";
	}
	if (isIP(host) === 4) {
		return host;
	}
	const labels = host.split(".");
	if (labels.every((label) => HOST_LABEL_PATTERN.test(label))) {
		return host;
	}
	return "localhost";
}

/**
 * Strictly sanitize a request URL path for use in redirect `Location` headers.
 * Prevents CR/LF injection and protocol-relative redirects (`//evil.com`, `/\evil.com`).
 */
export function sanitizeRedirectPath(rawUrl: string | undefined): string {
	if (!rawUrl || typeof rawUrl !== "string") {
		return "/";
	}
	if (UNSAFE_PATH_CHARS.test(rawUrl)) {
		return "/";
	}
	if (
		!rawUrl.startsWith("/") ||
		rawUrl.startsWith("//") ||
		rawUrl.startsWith("/\\")
	) {
		return "/";
	}
	try {
		const parsed = new URL(rawUrl, "https://localhost");
		if (parsed.origin !== "https://localhost") {
			return "/";
		}
		const safePath = `${parsed.pathname}${parsed.search}`;
		if (safePath.startsWith("//") || safePath.startsWith("/\\")) {
			return "/";
		}
		return safePath;
	} catch {
		return "/";
	}
}

// ─── Context interface ──────────────────────────────────────────────────────
// Mutable context so lifecycle functions can store server references back.

export interface DaemonLifecycleContext {
	port: number;
	host: string;
	httpServer: HttpServer | null;
	/** HTTP-only onboarding server on port+1 (only when TLS is active). */
	onboardingServer: HttpServer | null;
	/**
	 * When protocol detection is active (TLS mode), a net.Server listens on
	 * the port and routes connections. The inner HTTPS server that handles
	 * WebSocket upgrades is stored here. Falls back to httpServer when null.
	 */
	upgradeServer: HttpServer | null;
	ipcServer: NetServer | null;
	ipcClients: Set<Socket>;
	clientCount: number;
	socketPath: string;
	router: {
		handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void>;
	} | null;
	/** When provided, the HTTP server is created as HTTPS with these certs. */
	tls?: { key: Buffer; cert: Buffer };
}

// ─── HTTP Server ────────────────────────────────────────────────────────────

/** Create and start the HTTP(S) server, storing it in ctx.httpServer. */
export function startHttpServer(ctx: DaemonLifecycleContext): Promise<void> {
	return new Promise((resolve, reject) => {
		const handler = (req: IncomingMessage, res: ServerResponse) => {
			// biome-ignore lint/style/noNonNullAssertion: safe — router set before startHttpServer
			ctx.router!.handleRequest(req, res).catch((err) => {
				log.error("Request error:", err);
				if (!res.headersSent) {
					res.writeHead(500, { "Content-Type": "text/plain" });
					res.end("Internal Server Error");
				}
			});
		};

		if (ctx.tls) {
			// ─── TLS mode: protocol detection ─────────────────────────────
			// A net.Server listens on the port. Each connection's first byte
			// is peeked: 0x16 (TLS ClientHello) → HTTPS server, otherwise →
			// plain HTTP redirect to https://.
			const httpsServer = createHttpsServer(
				{ key: ctx.tls.key, cert: ctx.tls.cert },
				handler,
			);
			ctx.upgradeServer = httpsServer;

			// Lightweight HTTP redirect handler for plain-HTTP connections
			const httpRedirect = createServer((req, res) => {
				const safeHost = sanitizeRedirectHost(req.headers.host);
				const safePath = sanitizeRedirectPath(req.url);
				res.writeHead(301, {
					Location: `https://${safeHost}:${ctx.port}${safePath}`,
				});
				res.end();
			});

			const netServer = createNetServer((socket) => {
				socket.once("readable", () => {
					const buf: Buffer | null = socket.read(1);
					if (buf === null) return;
					socket.unshift(buf);

					if (buf[0] === 0x16) {
						// TLS ClientHello → route to HTTPS
						httpsServer.emit("connection", socket);
					} else {
						// Plain HTTP → route to redirect handler
						httpRedirect.emit("connection", socket);
					}
				});
			});

			// Store the net.Server as httpServer for listen/close/address.
			// The upgrade-capable HTTPS server is in ctx.upgradeServer.
			ctx.httpServer = netServer as unknown as HttpServer;
		} else {
			// ─── Plain HTTP mode ──────────────────────────────────────────
			ctx.httpServer = createServer(handler);
			ctx.upgradeServer = null;
		}

		ctx.httpServer.on("error", (err) => {
			reject(err);
		});

		ctx.httpServer.listen(ctx.port, ctx.host, () => {
			// Resolve actual port (important when port 0 is used for OS-assigned ephemeral port)
			// biome-ignore lint/style/noNonNullAssertion: safe — inside listen callback
			const addr = ctx.httpServer!.address();
			if (addr && typeof addr !== "string") {
				ctx.port = addr.port;
			}
			resolve();
		});
	});
}

/** Gracefully close the HTTP server. */
export function closeHttpServer(
	ctx: DaemonLifecycleContext,
	timeoutMs = SHUTDOWN_TIMEOUT_MS,
): Promise<void> {
	return new Promise((resolve) => {
		const server = ctx.httpServer;
		if (!server) {
			resolve();
			return;
		}
		const upgradeServer = ctx.upgradeServer;

		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			ctx.httpServer = null;
			ctx.upgradeServer = null;
			resolve();
		};

		const timeout = setTimeout(() => {
			server.closeAllConnections?.();
			upgradeServer?.closeAllConnections?.();
			finish();
		}, timeoutMs);

		server.close(() => {
			finish();
		});
		// Close idle keep-alive sockets immediately so shutdown doesn't stall
		// for SHUTDOWN_TIMEOUT_MS waiting on idle browser/proxy pools.
		server.closeIdleConnections?.();
		upgradeServer?.closeIdleConnections?.();
	});
}

// ─── Onboarding Server (HTTP-only, port+1) ─────────────────────────────────

export interface OnboardingServerDeps {
	caRootPath: string | null;
	/** Pre-converted DER-encoded CA cert for iOS-friendly download. */
	caCertDer: Buffer | null;
	staticDir: string;
}

/**
 * Start an HTTP-only onboarding server on ctx.port + 1.
 * Only call when ctx.tls is present (TLS active).
 *
 * Serves: /ca/download, /setup (index.html), /api/setup-info, SPA static assets.
 * Everything else 302-redirects to the HTTPS main server.
 */
export function startOnboardingServer(
	ctx: DaemonLifecycleContext,
	deps: OnboardingServerDeps,
): Promise<void> {
	// Only start when TLS is active
	if (!ctx.tls) {
		return Promise.resolve();
	}

	// When ctx.port is 0 (OS-assigned), also use 0 for the onboarding server
	// so it gets its own ephemeral port. Otherwise use port+1.
	const listenPort = ctx.port === 0 ? 0 : ctx.port + 1;

	// Resolved after listen — may differ from listenPort when 0 is used.
	let actualPort = listenPort;

	// Pre-read CA cert (if available) so we don't hit disk per request.
	// DER format preferred (passed in from ensureCerts), PEM as fallback.
	const caCertDer = deps.caCertDer;
	let caCertPem: Buffer | null = null;
	const loadCaCert = deps.caRootPath
		? readFile(deps.caRootPath)
				.then((buf) => {
					caCertPem = buf;
				})
				.catch(() => {
					log.warn("Onboarding server: CA cert file not readable");
				})
		: Promise.resolve();

	return loadCaCert.then(
		() =>
			new Promise<void>((resolve, reject) => {
				const server = createServer(async (req, res) => {
					const safeHost = sanitizeRedirectHost(req.headers.host);
					const url = new URL(
						sanitizeRedirectPath(req.url),
						`http://${safeHost}`,
					);
					const pathname = url.pathname;

					try {
						// ─── /ca/download ───────────────────────────────────
						// Serve DER-encoded .cer with application/x-x509-ca-cert
						// for reliable iOS profile installation. Falls back to PEM.
						if (pathname === "/ca/download" && req.method === "GET") {
							if (caCertDer) {
								res.writeHead(200, {
									"Content-Type": "application/x-x509-ca-cert",
									"Content-Disposition":
										'attachment; filename="conduit-ca.cer"',
									"Content-Length": caCertDer.length,
								});
								res.end(caCertDer);
								return;
							}
							if (caCertPem) {
								res.writeHead(200, {
									"Content-Type": "application/x-pem-file",
									"Content-Disposition":
										'attachment; filename="conduit-ca.pem"',
									"Content-Length": caCertPem.length,
								});
								res.end(caCertPem);
								return;
							}
							res.writeHead(404, {
								"Content-Type": "application/json",
							});
							res.end(
								JSON.stringify({
									error: {
										code: "NOT_FOUND",
										message: "No CA certificate available",
									},
								}),
							);
							return;
						}

						// ─── /setup ─────────────────────────────────────────
						if (pathname === "/setup" && req.method === "GET") {
							await serveStaticFile(deps.staticDir, res, "index.html");
							return;
						}

						// ─── /api/setup-info ────────────────────────────────
						if (pathname === "/api/setup-info" && req.method === "GET") {
							const lanMode = url.searchParams.get("mode") === "lan";
							// httpsUrl uses the MAIN port, httpUrl uses the ONBOARDING port
							const httpsUrl = `https://${safeHost}:${ctx.port}`;
							const httpUrl = `http://${safeHost}:${actualPort}`;
							res.writeHead(200, {
								"Content-Type": "application/json",
							});
							res.end(
								JSON.stringify({
									httpsUrl,
									httpUrl,
									hasCert: true,
									lanMode,
								} satisfies SetupInfoResponse),
							);
							return;
						}

						// ─── Static assets (JS, CSS, etc. for SPA) ─────────
						const filePath = pathname.startsWith("/")
							? pathname.slice(1)
							: pathname;
						if (
							filePath &&
							(await tryServeStatic(deps.staticDir, res, filePath))
						) {
							return;
						}

						// ─── Catch-all: 302 redirect to HTTPS /setup ───────
						res.writeHead(302, {
							Location: `https://${safeHost}:${ctx.port}/setup`,
						});
						res.end();
					} catch (err) {
						log.error("Onboarding server request error:", err);
						if (!res.headersSent) {
							res.writeHead(500, {
								"Content-Type": "text/plain",
							});
							res.end("Internal Server Error");
						}
					}
				});

				server.on("error", (err: NodeJS.ErrnoException) => {
					if (err.code === "EADDRINUSE") {
						log.warn(
							`Onboarding server: port ${listenPort} already in use — skipping`,
						);
						server.close();
						resolve();
						return;
					}
					reject(err);
				});

				server.listen(listenPort, ctx.host, () => {
					// Resolve actual port (important when listenPort is 0)
					const addr = server.address();
					if (addr && typeof addr !== "string") {
						actualPort = addr.port;
					}
					ctx.onboardingServer = server;
					log.info(
						`Onboarding HTTP server listening on ${ctx.host}:${actualPort}`,
					);
					resolve();
				});
			}),
	);
}

/** Gracefully close the onboarding server. */
export function closeOnboardingServer(
	ctx: DaemonLifecycleContext,
	timeoutMs = SHUTDOWN_TIMEOUT_MS,
): Promise<void> {
	return new Promise((resolve) => {
		const server = ctx.onboardingServer;
		if (!server) {
			resolve();
			return;
		}

		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			ctx.onboardingServer = null;
			resolve();
		};

		const timeout = setTimeout(() => {
			server.closeAllConnections?.();
			finish();
		}, timeoutMs);

		server.close(() => {
			finish();
		});
		server.closeIdleConnections?.();
	});
}

// ─── IPC Server ─────────────────────────────────────────────────────────────

/** Create and start the IPC (Unix socket) server with command routing. */
export function startIPCServer(
	ctx: DaemonLifecycleContext,
	ipcContext: DaemonIPCContext,
	getStatus: () => DaemonStatus,
): Promise<void> {
	return new Promise((resolve, reject) => {
		// Remove stale socket file if it exists
		removeSocketFile(ctx.socketPath);

		const handlers = buildIPCHandlers(ipcContext, getStatus);
		const router = createCommandRouter(handlers);

		ctx.ipcServer = createNetServer((socket: Socket) => {
			ctx.ipcClients.add(socket);
			ctx.clientCount++;

			let buffer = "";
			let cleaned = false;
			let oversized = false;
			let queue: Promise<void> = Promise.resolve();

			const cleanup = () => {
				if (cleaned) return;
				cleaned = true;
				buffer = "";
				ctx.ipcClients.delete(socket);
				ctx.clientCount--;
			};

			const rejectOversized = () => {
				oversized = true;
				buffer = "";
				if (!cleaned && !socket.destroyed) {
					socket.pause();
					socket.end(
						serializeResponse({
							ok: false,
							error: "IPC message too large",
						}),
						() => {
							if (!socket.destroyed) socket.destroy();
						},
					);
				}
			};

			const enqueueLine = (line: string) => {
				queue = queue.then(async () => {
					if (cleaned || socket.destroyed || oversized) return;

					const cmd = parseCommand(line);
					if (!cmd) {
						if (!cleaned && !socket.destroyed) {
							socket.write(
								serializeResponse({
									ok: false,
									error: "Invalid JSON",
								}),
							);
						}
						return;
					}

					const ipcT0 = Date.now();
					try {
						const response = await router(cmd);
						const ipcMs = Date.now() - ipcT0;
						if (ipcMs > 100) {
							log.warn(`[ipc] ${cmd.cmd} took ${ipcMs}ms`);
						} else {
							log.debug(`[ipc] ${cmd.cmd} ${ipcMs}ms`);
						}
						if (!cleaned && !socket.destroyed) {
							socket.write(serializeResponse(response));
						}
					} catch (err) {
						const ipcMs = Date.now() - ipcT0;
						log.warn(
							`[ipc] ${cmd.cmd} failed after ${ipcMs}ms: ${formatErrorDetail(err)}`,
						);
						if (!cleaned && !socket.destroyed) {
							socket.write(
								serializeResponse({
									ok: false,
									error: formatErrorDetail(err),
								}),
							);
						}
					}
				});
			};

			socket.on("data", (chunk: Buffer) => {
				if (cleaned || socket.destroyed || oversized) return;

				// Fast-path cap check before decoding when chunk contains no newline
				if (
					!chunk.includes(0x0a) &&
					Buffer.byteLength(buffer, "utf-8") + chunk.byteLength >
						MAX_IPC_LINE_BYTES
				) {
					rejectOversized();
					return;
				}

				buffer += chunk.toString("utf-8");

				// Process complete lines (JSON-lines protocol) synchronously for framing
				let newlineIndex: number;
				while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
					const rawLine = buffer.slice(0, newlineIndex);
					buffer = buffer.slice(newlineIndex + 1);

					if (Buffer.byteLength(rawLine, "utf-8") > MAX_IPC_LINE_BYTES) {
						rejectOversized();
						return;
					}

					const line = rawLine.trim();
					if (line.length === 0) continue;

					enqueueLine(line);
				}

				// Reject unbounded incomplete line accumulation without "\n"
				if (Buffer.byteLength(buffer, "utf-8") > MAX_IPC_LINE_BYTES) {
					rejectOversized();
				}
			});

			socket.on("close", () => {
				cleanup();
			});

			socket.on("error", () => {
				cleanup();
			});
		});

		ctx.ipcServer.on("error", (err) => {
			reject(err);
		});

		ctx.ipcServer.listen(ctx.socketPath, () => {
			try {
				chmodSync(ctx.socketPath, 0o600);
			} catch {
				// Non-Unix / mock socket path — ignore
			}
			resolve();
		});
	});
}

/** Close the IPC server. */
export function closeIPCServer(ctx: DaemonLifecycleContext): Promise<void> {
	return new Promise((resolve) => {
		if (!ctx.ipcServer) {
			resolve();
			return;
		}

		ctx.ipcServer.close(() => {
			ctx.ipcServer = null;
			resolve();
		});
	});
}
