// ─── Unit Tests: Daemon Lifecycle Shutdown Drain (H23) ──────────────────────
import {
	Agent,
	createServer,
	type Server as HttpServer,
	request as httpRequest,
} from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
	closeHttpServer,
	closeOnboardingServer,
	type DaemonLifecycleContext,
} from "../../../src/lib/daemon/daemon-lifecycle.js";

function makeCtx(
	overrides: Partial<DaemonLifecycleContext> = {},
): DaemonLifecycleContext {
	return {
		port: 0,
		host: "127.0.0.1",
		httpServer: null,
		onboardingServer: null,
		upgradeServer: null,
		ipcServer: null,
		ipcClients: new Set(),
		clientCount: 0,
		socketPath: "/tmp/unused.sock",
		router: null,
		...overrides,
	};
}

describe("daemon-lifecycle shutdown drain (H23)", () => {
	it("drains idle HTTP keep-alive sockets immediately via closeIdleConnections()", async () => {
		const server = createServer((_req, res) => {
			res.writeHead(200, { "Content-Type": "text/plain" });
			res.end("ok");
		});
		const closeIdleSpy = vi.spyOn(server, "closeIdleConnections");
		const closeAllSpy = vi.spyOn(server, "closeAllConnections");

		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		const port = (server.address() as AddressInfo).port;

		// Open a persistent HTTP/1.1 keep-alive connection and leave it idle
		const agent = new Agent({ keepAlive: true, keepAliveMsecs: 30_000 });
		try {
			await new Promise<void>((resolve, reject) => {
				const req = httpRequest(
					{ host: "127.0.0.1", port, path: "/health", agent },
					(res) => {
						res.resume();
						res.on("end", resolve);
					},
				);
				req.on("error", reject);
				req.end();
			});

			const ctx = makeCtx({ httpServer: server });
			const start = Date.now();
			await closeHttpServer(ctx, 5_000);
			const elapsed = Date.now() - start;

			expect(closeIdleSpy).toHaveBeenCalled();
			expect(closeAllSpy).not.toHaveBeenCalled();
			expect(ctx.httpServer).toBeNull();
			// Must drain promptly rather than stalling for SHUTDOWN_TIMEOUT_MS (5000ms)
			expect(elapsed).toBeLessThan(1_000);
		} finally {
			agent.destroy();
		}
	});

	it("calls closeAllConnections() only on timeout fallback when an active socket stalls close", async () => {
		let closeCallback: (() => void) | undefined;
		const fakeServer = {
			close: vi.fn((cb: () => void) => {
				closeCallback = cb;
			}),
			closeIdleConnections: vi.fn(),
			closeAllConnections: vi.fn(),
		} as unknown as HttpServer;
		const fakeUpgradeServer = {
			close: vi.fn(),
			closeIdleConnections: vi.fn(),
			closeAllConnections: vi.fn(),
		} as unknown as HttpServer;

		const ctx = makeCtx({
			httpServer: fakeServer,
			upgradeServer: fakeUpgradeServer,
		});

		const start = Date.now();
		await closeHttpServer(ctx, 40);
		const elapsed = Date.now() - start;

		expect(fakeServer.closeIdleConnections).toHaveBeenCalledTimes(1);
		expect(fakeUpgradeServer.closeIdleConnections).toHaveBeenCalledTimes(1);
		expect(fakeServer.closeAllConnections).toHaveBeenCalledTimes(1);
		expect(fakeUpgradeServer.closeAllConnections).toHaveBeenCalledTimes(1);
		expect(ctx.httpServer).toBeNull();
		expect(ctx.upgradeServer).toBeNull();
		expect(elapsed).toBeGreaterThanOrEqual(30);

		// Calling late close callback after timeout must not throw
		expect(() => closeCallback?.()).not.toThrow();
	});

	it("drains onboardingServer with closeIdleConnections() and timeout fallback", async () => {
		const fakeOnboarding = {
			close: vi.fn((cb: () => void) => cb()),
			closeIdleConnections: vi.fn(),
			closeAllConnections: vi.fn(),
		} as unknown as HttpServer;

		const ctx = makeCtx({ onboardingServer: fakeOnboarding });
		await closeOnboardingServer(ctx, 50);

		expect(fakeOnboarding.closeIdleConnections).toHaveBeenCalledTimes(1);
		expect(fakeOnboarding.closeAllConnections).not.toHaveBeenCalled();
		expect(ctx.onboardingServer).toBeNull();
	});
});
