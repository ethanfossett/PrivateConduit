// ─── PTY Upstream Connection ──────────────────────────────────────────────────
// Connects a PTY session to the upstream OpenCode v2 persistent-PTY WebSocket
// endpoint (`/api/experimental/persistent-pty/{ptyID}/connect`).
//
// Persistent PTYs live on the OpenCode server, so a relay restart does not kill
// them: the relay re-lists a session's terminals and reconnects with a cursor to
// replay buffered output (see handlers/terminal.ts).
//
// The connect stream uses WebSocket opcodes to separate data and control:
//   - BINARY frames (`isBinary === true`) → raw terminal stdout/replay bytes
//     (never JSON-parsed; forwarded to browsers as pty_output)
//   - TEXT frames (`isBinary === false`) → JSON control envelopes (`attached`,
//     `replay_complete`, `controller_changed`, `resized`, `exited`,
//     `title_changed`, `foreground_process_changed`, …) consumed by the relay
//     and never forwarded verbatim into xterm
// Binary frames beginning with 0x00 are legacy cursor metadata and are dropped.

import type { Logger } from "../logger.js";
import type { RelayMessage } from "../types.js";

// ─── Dependencies ────────────────────────────────────────────────────────────

export interface PtyUpstreamDeps {
	ptyManager: {
		registerSession(ptyId: string, upstream: unknown): void;
		setAttachmentID(
			ptyId: string,
			attachmentID: string,
			inputProtocol?: number,
		): void;
		closeSession(ptyId: string): void;
		appendScrollback(ptyId: string, text: string): void;
		markExited(ptyId: string, exitCode: number): void;
		hasSession(ptyId: string): boolean;
		setTitle?(ptyId: string, title: string): void;
	};
	wsHandler: {
		broadcast(msg: RelayMessage): void;
		sendToPtySubscribers?: (
			ptyId: string,
			msg: RelayMessage,
			options?: { highWaterMarkBytes?: number },
		) => void;
		clearPtySubscribers?: (ptyId: string) => void;
	};
	client: {
		getAuthHeaders(): Record<string, string>;
		getApiBaseUrl(): string;
	};
	opencodeUrl: string;
	log: Logger;
	WebSocketClass: typeof import("ws").WebSocket;
}

// ─── Connect options ─────────────────────────────────────────────────────────

export interface PtyConnectOptions {
	/**
	 * Stream cursor to replay from. `0` replays the full buffered output
	 * (used for new terminals and for reattach after a relay restart); omitted
	 * lets the server pick its default.
	 */
	cursor?: number;
	/** Attach role ("controller" | "observer"). Defaults to controller. */
	role?: string;
	/** Take over the controller role from any existing attachment. */
	takeover?: boolean;
}

// ─── Connect PTY Upstream ────────────────────────────────────────────────────

type RawData = import("ws").RawData;

/** Coalescing tick window for outbound `pty_output` frames (~60 fps). */
export const PTY_OUTPUT_COALESCE_MS = 16;

/** Flush coalesced PTY output immediately once buffered text reaches 64 KiB. */
const PTY_OUTPUT_FLUSH_MAX_CHARS = 64 * 1024;

/** Deduplicates concurrent in-flight connectPtyUpstream() calls per (ptyManager, ptyId). */
const inFlightPtyConnectsByManager = new WeakMap<
	object,
	Map<string, Promise<void>>
>();

function getInFlightPtyConnects(
	ptyManager: object,
): Map<string, Promise<void>> {
	let map = inFlightPtyConnectsByManager.get(ptyManager);
	if (!map) {
		map = new Map<string, Promise<void>>();
		inFlightPtyConnectsByManager.set(ptyManager, map);
	}
	return map;
}

/**
 * Control frame types emitted by the persistent-PTY connect stream.
 * Used as the conservative fallback when `isBinary` is unavailable (legacy/test
 * callers). On live WebSocket TEXT frames (`isBinary === false`), ANY JSON
 * object with a string `type` is classified as a control frame so future
 * upstream control envelopes never leak into terminal output.
 */
export const PTY_CONTROL_TYPES: ReadonlySet<string> = new Set([
	"attached",
	"replay_complete",
	"controller_changed",
	"resized",
	"exited",
	"detached",
	"error",
	"ready",
	"title_changed",
	"foreground_process_changed",
	"cwd_changed",
	"bell",
	"pong",
	"status",
	"exit",
]);

/** Maximum allowed length for a sanitized PTY title. */
const MAX_PTY_TITLE_LENGTH = 120;

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional sanitization of terminal title control bytes
const PTY_TITLE_CONTROL_RE = /[\x00-\x1f\x7f]/g;

/**
 * Sanitize an upstream `title_changed` title string: strip ASCII control
 * characters (`0x00–0x1f`, `0x7f`), trim whitespace, and cap at 120 chars.
 * Returns `""` when the title is missing or empty after sanitization.
 */
export function sanitizePtyTitle(raw: unknown): string {
	if (typeof raw !== "string") return "";
	return raw
		.replace(PTY_TITLE_CONTROL_RE, "")
		.trim()
		.slice(0, MAX_PTY_TITLE_LENGTH)
		.trim();
}

/** A parsed persistent-PTY control frame. */
export interface PtyControlFrame {
	type: string;
	exitCode?: number;
	endOffset?: number;
	title?: string;
	[key: string]: unknown;
}

/**
 * Classify an incoming frame from the persistent-PTY connect stream using
 * opcode-first framing:
 *
 * - Empty frames or legacy `0x00`-prefixed cursor metadata → `null`.
 * - `isBinary === true` (OpenCode v2 terminal stdout/replay) → ALWAYS
 *   `{ kind: "output", text }` (never JSON-parsed, preventing stdout from
 *   spoofing control frames like `exited` and preserving `curl | jq` / JSON).
 * - `isBinary === false` (OpenCode v2 control channel, WS TEXT frame) →
 *   parse JSON object; if `typeof parsed.type === "string"`, return
 *   `{ kind: "control", frame }` for ALL types (known & unknown/future) so
 *   raw JSON never leaks into `xterm.write()` or scrollback.
 * - `isBinary === undefined` (legacy/unit-test callers) → conservative
 *   fallback checking `PTY_CONTROL_TYPES`.
 */
export function classifyPtyFrame(
	data: RawData,
	isBinary?: boolean,
):
	| { kind: "control"; frame: PtyControlFrame }
	| { kind: "output"; text: string }
	| null {
	let buf: Buffer;
	if (Buffer.isBuffer(data)) {
		buf = data;
	} else if (typeof data === "string") {
		buf = Buffer.from(data);
	} else if (Array.isArray(data)) {
		buf = Buffer.concat(data);
	} else {
		buf = Buffer.from(data as ArrayBuffer);
	}

	if (buf.length === 0) return null;
	// Legacy cursor metadata: 0x00-prefixed binary frame.
	if (buf[0] === 0x00) return null;

	const text = buf.toString("utf8");
	if (!text) return null;

	// Binary WebSocket frames carry raw terminal output/replay only — never
	// interpret them as JSON control frames.
	if (isBinary === true) {
		return { kind: "output", text };
	}

	// Only look at frames that could be JSON objects.
	const first = text.charCodeAt(0);
	if (first === 0x7b /* { */) {
		try {
			const parsed: unknown = JSON.parse(text);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const type = (parsed as { type?: unknown }).type;
				if (typeof type === "string") {
					if (isBinary === false || PTY_CONTROL_TYPES.has(type)) {
						return { kind: "control", frame: parsed as PtyControlFrame };
					}
				}
			}
		} catch {
			// Not JSON — treat as terminal output below.
		}
	}

	return { kind: "output", text };
}

/**
 * Fetch a short-lived connection ticket for a PTY (v2 requirement). Returns
 * undefined (never throws) so callers can fall back to an unticketed connect.
 */
async function fetchPtyTicket(
	apiBase: string,
	ptyId: string,
	headers: Record<string, string>,
	log: Logger,
): Promise<string | undefined> {
	try {
		const res = await fetch(
			`${apiBase}/experimental/persistent-pty/${ptyId}/connect-token`,
			{ method: "POST", headers },
		);
		if (!res.ok) return undefined;
		const body: unknown = await res.json();
		if (typeof body === "string") return body;
		if (body && typeof body === "object") {
			const obj = body as Record<string, unknown>;
			const data = obj["data"];
			if (typeof data === "string") return data;
			const container: Record<string, unknown> =
				data && typeof data === "object"
					? (data as Record<string, unknown>)
					: obj;
			for (const key of ["ticket", "token", "value", "id"]) {
				const value = container[key];
				if (typeof value === "string") return value;
			}
		}
		return undefined;
	} catch (err) {
		log.warn(
			`PTY ticket fetch failed for ${ptyId}: ${err instanceof Error ? err.message : err}`,
		);
		return undefined;
	}
}

/**
 * Open an upstream WebSocket to OpenCode's persistent-PTY `/connect` endpoint
 * and wire it to the relay's PTY manager + browser broadcast.
 *
 * @param deps    - Explicit dependencies (ptyManager, wsHandler, client, etc.)
 * @param ptyId   - The persistent PTY identifier (`pty_…`)
 * @param options - Connection options (cursor, role, takeover)
 */
export function connectPtyUpstream(
	deps: PtyUpstreamDeps,
	ptyId: string,
	options: PtyConnectOptions = {},
): Promise<void> {
	const inFlightMap = getInFlightPtyConnects(deps.ptyManager);
	const existing = inFlightMap.get(ptyId);
	if (existing) {
		return existing;
	}

	const promise = connectPtyUpstreamOnce(deps, ptyId, options).finally(() => {
		if (inFlightMap.get(ptyId) === promise) {
			inFlightMap.delete(ptyId);
		}
	});
	inFlightMap.set(ptyId, promise);
	return promise;
}

async function connectPtyUpstreamOnce(
	deps: PtyUpstreamDeps,
	ptyId: string,
	options: PtyConnectOptions = {},
): Promise<void> {
	const { ptyManager, wsHandler, client, opencodeUrl, log, WebSocketClass } =
		deps;

	const headers = client.getAuthHeaders();
	const apiBase = client.getApiBaseUrl();

	// v2 may require a short-lived ticket for the PTY WebSocket. Fetch one first
	// (best-effort — fall back to connecting without a ticket on failure).
	const ticket = await fetchPtyTicket(apiBase, ptyId, headers, log);

	const httpUrl = new URL(
		`${apiBase}/experimental/persistent-pty/${ptyId}/connect`,
	);
	if (options.cursor !== undefined) {
		httpUrl.searchParams.set("cursor", String(options.cursor));
	}
	httpUrl.searchParams.set("role", options.role ?? "controller");
	httpUrl.searchParams.set("input_protocol", "1");
	if (options.takeover) httpUrl.searchParams.set("takeover", "true");
	if (ticket) httpUrl.searchParams.set("ticket", ticket);
	const directory = headers["x-opencode-directory"];
	if (directory) httpUrl.searchParams.set("location[directory]", directory);
	// opencodeUrl is retained as a fallback origin if apiBase is relative.
	if (!httpUrl.host) {
		const fallback = new URL(
			`/api/experimental/persistent-pty/${ptyId}/connect`,
			opencodeUrl,
		);
		httpUrl.protocol = fallback.protocol;
		httpUrl.host = fallback.host;
	}
	const wsUrl = httpUrl.toString().replace(/^http/, "ws");

	return new Promise<void>((resolve, reject) => {
		const upstream = new WebSocketClass(wsUrl, {
			headers,
			// Disable per-message compression for PTY connections.
			// Bun's WS may negotiate permessage-deflate with Node's ws, and
			// decompression bugs or flush mismatches can corrupt binary PTY data.
			perMessageDeflate: false,
			// Skip UTF-8 validation for TEXT frames. Terminal data can contain
			// 8-bit characters (C1 control codes) that are valid in terminal
			// protocols but technically invalid in strict UTF-8. Without this,
			// the ws library would close the connection on such frames.
			skipUTF8Validation: true,
		});

		// Register session BEFORE any events can fire. This mirrors the
		// original pattern where the PtySession object was created before
		// the WebSocket — prevents the race condition where OpenCode sends
		// replay data in the same TCP segment as the upgrade response
		// (Node.js ws processes both synchronously).
		ptyManager.registerSession(ptyId, upstream);
		let connected = false;
		let exitBroadcast = false;

		// Coalesce rapid PTY chunks on a ~16 ms tick and scope delivery to
		// subscribed viewers with per-socket backpressure when available.
		let pendingChunks: string[] = [];
		let pendingChars = 0;
		let flushTimer: ReturnType<typeof setTimeout> | null = null;

		const flushPendingOutput = () => {
			if (flushTimer) {
				clearTimeout(flushTimer);
				flushTimer = null;
			}
			if (pendingChunks.length === 0) return;
			const data =
				pendingChunks.length === 1
					? // biome-ignore lint/style/noNonNullAssertion: safe — guarded by length === 1
						pendingChunks[0]!
					: pendingChunks.join("");
			pendingChunks = [];
			pendingChars = 0;
			const outMsg: RelayMessage = { type: "pty_output", ptyId, data };
			if (typeof wsHandler.sendToPtySubscribers === "function") {
				wsHandler.sendToPtySubscribers(ptyId, outMsg);
			} else {
				wsHandler.broadcast(outMsg);
			}
		};

		const queueOutput = (text: string) => {
			pendingChunks.push(text);
			pendingChars += text.length;
			if (pendingChars >= PTY_OUTPUT_FLUSH_MAX_CHARS) {
				flushPendingOutput();
				return;
			}
			if (!flushTimer) {
				flushTimer = setTimeout(flushPendingOutput, PTY_OUTPUT_COALESCE_MS);
				if (
					flushTimer &&
					typeof flushTimer === "object" &&
					"unref" in flushTimer
				) {
					flushTimer.unref();
				}
			}
		};

		const broadcastExit = (exitCode: number) => {
			flushPendingOutput();
			if (exitBroadcast) return;
			exitBroadcast = true;
			ptyManager.markExited(ptyId, exitCode);
			if (ptyManager.hasSession(ptyId)) {
				wsHandler.broadcast({ type: "pty_exited", ptyId, exitCode });
			}
		};

		const connectTimeout = setTimeout(() => {
			flushPendingOutput();
			// Remove the session on timeout — it was never successfully opened
			ptyManager.closeSession(ptyId);
			reject(new Error(`Timed out connecting to PTY ${ptyId}`));
		}, 10_000);

		// Install message handler BEFORE "open" fires.
		upstream.on("message", (data: RawData, isBinary?: boolean) => {
			const classified = classifyPtyFrame(data, isBinary);
			if (classified === null) return;

			if (classified.kind === "control") {
				const { frame } = classified;
				if (frame.type === "attached") {
					const attachmentID = frame["attachmentID"];
					if (typeof attachmentID === "string") {
						ptyManager.setAttachmentID(
							ptyId,
							attachmentID,
							frame["inputProtocol"] === 1 ? 1 : 0,
						);
					}
					connected = true;
					clearTimeout(connectTimeout);
					resolve();
					return;
				}
				if (frame.type === "exited") {
					const code = typeof frame.exitCode === "number" ? frame.exitCode : 0;
					broadcastExit(code);
					return;
				}
				if (frame.type === "title_changed") {
					const title = sanitizePtyTitle(frame.title);
					if (title) {
						ptyManager.setTitle?.(ptyId, title);
						wsHandler.broadcast({ type: "pty_title", ptyId, title });
					}
					return;
				}
				if (
					frame.type === "foreground_process_changed" ||
					!PTY_CONTROL_TYPES.has(frame.type)
				) {
					log.debug(`PTY control frame (${ptyId}): ${frame.type}`);
				}
				return;
			}

			const text = classified.text;
			// Buffer scrollback via PtyManager (FIFO, 50 KB cap)
			ptyManager.appendScrollback(ptyId, text);

			// Coalesce & deliver to subscribed PTY viewers (with backpressure)
			queueOutput(text);
		});

		upstream.on("close", () => {
			flushPendingOutput();
			// Only broadcast pty_exited if the session is still tracked.
			// closeSession deletes + broadcasts pty_deleted, so we must
			// not also broadcast pty_exited for the same PTY.  Similarly,
			// if connectPtyUpstream failed the session was never stored.
			if (ptyManager.hasSession(ptyId)) {
				broadcastExit(0);
			} else {
				ptyManager.markExited(ptyId, 0);
			}
			log.info(`Upstream closed: ${ptyId}`);
		});

		upstream.on("error", (err: Error) => {
			flushPendingOutput();
			if (!connected) {
				clearTimeout(connectTimeout);
				// Remove the failed session
				ptyManager.closeSession(ptyId);
				reject(err);
			}
			log.warn(`Upstream error ${ptyId}: ${err.message}`);
		});

		// The upgrade alone is not readiness: wait for `attached` so queued
		// resizes have the controller's attachment ID and input can be accepted.
	});
}
