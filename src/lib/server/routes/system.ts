import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createLogger } from "../../logger.js";
import type { MullvadSearchService } from "../../privacy/mullvad-search.js";
import type {
	ApiError,
	HealthResponse,
	InfoResponse,
	SetupInfoResponse,
	ThemesResponse,
} from "../../shared-types.js";
import { getVersion } from "../../version.js";
import { serveStaticFile } from "../static-files.js";

const log = createLogger("router");

export interface SystemRouteDeps {
	staticDir: string;
	port: number;
	isTls: boolean;
	projectCount: () => number;
	getHealthResponse?: (() => object) | undefined;
	getStatusResponse?: (() => object) | undefined;
	mullvadSearch?: MullvadSearchService | undefined;
}

export async function handleSystemRoutes(
	pathname: string,
	url: URL,
	req: IncomingMessage,
	res: ServerResponse,
	deps: SystemRouteDeps,
): Promise<boolean> {
	// Auth page (GET /auth — serves Svelte PinPage)
	if (pathname === "/auth" && req.method === "GET") {
		await serveStaticFile(deps.staticDir, res, "index.html");
		return true;
	}

	// Setup page (serves Svelte SetupPage)
	if (pathname === "/setup") {
		await serveStaticFile(deps.staticDir, res, "index.html");
		return true;
	}

	// Setup info API
	if (pathname === "/api/setup-info" && req.method === "GET") {
		const lanMode = url.searchParams.get("mode") === "lan";
		const host = req.headers.host ?? `localhost:${deps.port}`;
		const hostBase = host.replace(/:\d+$/, "");
		const httpsUrl = `https://${hostBase}:${deps.port}`;
		const httpUrl = `http://${hostBase}:${deps.port}`;
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				httpsUrl,
				httpUrl,
				hasCert: deps.isTls,
				lanMode,
			} satisfies SetupInfoResponse),
		);
		return true;
	}

	// Health check (/health)
	if (pathname === "/health") {
		const body = deps.getHealthResponse
			? deps.getHealthResponse()
			: ({
					ok: true,
					projects: deps.projectCount(),
					uptime: process.uptime(),
				} satisfies HealthResponse);
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify(body));
		return true;
	}

	// Status API (/api/status)
	if (pathname === "/api/status") {
		const mullvadHealth = deps.mullvadSearch
			? await deps.mullvadSearch.getHealthStatus({
					force: url.searchParams.get("fresh") === "1",
				})
			: undefined;
		const baseBody = deps.getStatusResponse
			? deps.getStatusResponse()
			: deps.getHealthResponse
				? deps.getHealthResponse()
				: ({
						ok: true,
						projects: deps.projectCount(),
						uptime: process.uptime(),
					} satisfies HealthResponse);
		const body = mullvadHealth
			? {
					...baseBody,
					mullvad: mullvadHealth,
				}
			: baseBody;
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify(body));
		return true;
	}

	// Info endpoint
	if (pathname === "/info") {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ version: getVersion() } satisfies InfoResponse));
		return true;
	}

	// Theme list API
	if (pathname === "/api/themes" && req.method === "GET") {
		try {
			const { loadThemeFiles } = await import("../theme-loader.js");
			const themes: ThemesResponse = await loadThemeFiles();
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(themes));
		} catch {
			res.writeHead(500, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: {
						code: "THEME_LOAD_FAILED",
						message: "Failed to load themes",
					},
				} satisfies ApiError),
			);
		}
		return true;
	}

	return false;
}

export async function handleCaDownload(
	res: ServerResponse,
	caCertDer: Buffer | undefined,
	caRootPath: string | undefined,
): Promise<void> {
	// Prefer DER-encoded .cer for reliable iOS profile installation.
	if (caCertDer) {
		res.writeHead(200, {
			"Content-Type": "application/x-x509-ca-cert",
			"Content-Disposition": 'attachment; filename="conduit-ca.cer"',
			"Content-Length": caCertDer.length,
		});
		res.end(caCertDer);
		return;
	}

	// Fallback to PEM from disk
	if (!caRootPath) {
		res.writeHead(404, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				error: {
					code: "NOT_FOUND",
					message: "No CA certificate available",
				},
			} satisfies ApiError),
		);
		return;
	}
	try {
		const pem = await readFile(caRootPath);
		res.writeHead(200, {
			"Content-Type": "application/x-pem-file",
			"Content-Disposition": 'attachment; filename="conduit-ca.pem"',
			"Content-Length": pem.length,
		});
		res.end(pem);
	} catch (err) {
		log.warn(
			{ path: caRootPath, error: err },
			"Failed to read CA certificate file",
		);
		res.writeHead(404, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				error: {
					code: "NOT_FOUND",
					message: "CA certificate file not found",
				},
			} satisfies ApiError),
		);
	}
}
