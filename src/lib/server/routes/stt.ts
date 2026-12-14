import type { IncomingMessage, ServerResponse } from "node:http";
import type { ApiError } from "../../shared-types.js";
import { BodyTooLargeError, readRawBody } from "../http-utils.js";

const MAX_STT_BYTES = 8 * 1024 * 1024;

// Forwards recorded audio to a local whisper.cpp server (loopback only).
// Configure with CONDUIT_STT_URL (default http://127.0.0.1:8178/inference).
export async function handleSttRoute(
	pathname: string,
	req: IncomingMessage,
	res: ServerResponse,
): Promise<boolean> {
	if (pathname !== "/api/stt" || req.method !== "POST") return false;

	const sttUrl =
		process.env["CONDUIT_STT_URL"] ?? "http://127.0.0.1:8178/inference";
	res.setHeader("Cache-Control", "no-store");

	if (req.headers["x-conduit-local-dictation"] !== "1") {
		res.writeHead(403, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				error: {
					code: "FORBIDDEN",
					message: "Local dictation header required.",
				},
			} satisfies ApiError),
		);
		return true;
	}

	const contentTypeHeader = req.headers["content-type"];
	const contentType =
		typeof contentTypeHeader === "string"
			? (contentTypeHeader.split(";")[0]?.trim().toLowerCase() ?? "")
			: "";
	if (!contentType.startsWith("audio/")) {
		res.writeHead(415, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				error: {
					code: "UNSUPPORTED_MEDIA_TYPE",
					message: "Audio Content-Type is required.",
				},
			} satisfies ApiError),
		);
		return true;
	}

	const declaredLength = Number(req.headers["content-length"]);
	if (Number.isFinite(declaredLength) && declaredLength > MAX_STT_BYTES) {
		res.writeHead(413, {
			"Content-Type": "application/json",
			Connection: "close",
		});
		res.end(
			JSON.stringify({
				error: {
					code: "PAYLOAD_TOO_LARGE",
					message: "Audio recording exceeds the 8 MB limit.",
				},
			} satisfies ApiError),
		);
		return true;
	}

	try {
		const endpoint = new URL(sttUrl);
		// Dictation recordings must stay on this host, including redirects.
		if (endpoint.hostname === "localhost") endpoint.hostname = "127.0.0.1";
		if (
			!["127.0.0.1", "[::1]"].includes(endpoint.hostname) ||
			!["http:", "https:"].includes(endpoint.protocol) ||
			endpoint.username ||
			endpoint.password
		) {
			throw new Error("Local dictation is unavailable.");
		}
		const audio = await readRawBody(req, MAX_STT_BYTES);
		if (audio.length === 0) {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: { code: "BAD_REQUEST", message: "Empty audio body" },
				} satisfies ApiError),
			);
			return true;
		}

		const extension = contentType.includes("mp4")
			? "m4a"
			: contentType.includes("wav")
				? "wav"
				: contentType.includes("ogg")
					? "ogg"
					: "webm";

		const form = new FormData();
		form.append(
			"file",
			new Blob([Uint8Array.from(audio)], { type: contentType }),
			`audio.${extension}`,
		);
		form.append("temperature", "0");
		form.append("response_format", "json");

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 120_000);
		const onClose = () => controller.abort();
		res.once("close", onClose);
		let payload: { text?: string };
		try {
			const upstream = await fetch(endpoint, {
				method: "POST",
				body: form,
				signal: controller.signal,
				redirect: "error",
			});
			if (!upstream.ok)
				throw new Error(`stt server responded ${upstream.status}`);
			payload = (await upstream.json()) as { text?: string };
		} finally {
			clearTimeout(timer);
			res.off("close", onClose);
		}
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ text: (payload.text ?? "").trim() }));
	} catch (err) {
		if (res.destroyed) return true;
		if (
			err instanceof BodyTooLargeError ||
			(err instanceof Error && /too large/i.test(err.message))
		) {
			res.writeHead(413, {
				"Content-Type": "application/json",
				Connection: "close",
			});
			res.end(
				JSON.stringify({
					error: {
						code: "PAYLOAD_TOO_LARGE",
						message: "Audio recording exceeds the 8 MB limit.",
					},
				} satisfies ApiError),
			);
			return true;
		}
		res.writeHead(503, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				error: {
					code: "STT_UNAVAILABLE",
					message: "Local dictation is unavailable.",
				},
			} satisfies ApiError),
		);
	}
	return true;
}
