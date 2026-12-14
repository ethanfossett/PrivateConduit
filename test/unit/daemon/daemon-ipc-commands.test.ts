import { describe, expect, it, vi } from "vitest";
import { verifyPin } from "../../../src/lib/auth.js";
import {
	buildIPCHandlers,
	type DaemonIPCContext,
} from "../../../src/lib/daemon/daemon-ipc.js";
import type {
	InstanceConfig,
	OpenCodeInstance,
	StoredProject,
} from "../../../src/lib/types.js";

function makeContext(
	overrides: Partial<DaemonIPCContext> = {},
): DaemonIPCContext {
	const instances = new Map<string, OpenCodeInstance>();

	return {
		addProject: vi.fn().mockResolvedValue({
			slug: "my-app",
			directory: "/work/my-app",
			title: "My App",
		} satisfies StoredProject),
		removeProject: vi.fn().mockResolvedValue(undefined),
		getProjects: vi.fn().mockReturnValue([
			{
				slug: "my-app",
				directory: "/work/my-app",
				title: "My App",
				sessions: 2,
				clients: 1,
				isProcessing: false,
			},
		]),
		setProjectTitle: vi.fn(),
		getPinHash: vi.fn().mockReturnValue(null),
		setPinHash: vi.fn(),
		getKeepAwake: vi.fn().mockReturnValue(false),
		setKeepAwake: vi.fn().mockReturnValue({ supported: true, active: true }),
		setKeepAwakeCommand: vi.fn(),
		persistConfig: vi.fn(),
		scheduleShutdown: vi.fn(),
		getInstances: vi.fn().mockImplementation(() => [...instances.values()]),
		getInstance: vi.fn().mockImplementation((id: string) => instances.get(id)),
		addInstance: vi
			.fn()
			.mockImplementation((id: string, config: InstanceConfig) => {
				const inst: OpenCodeInstance = {
					id,
					name: config.name,
					port: config.port,
					managed: config.managed,
					status: "stopped",
					restartCount: 0,
					createdAt: 1000,
					...(config.env != null && { env: config.env }),
					...(config.url != null && { url: config.url }),
				};
				instances.set(id, inst);
				return inst;
			}),
		removeInstance: vi.fn().mockImplementation((id: string) => {
			if (!instances.has(id)) throw new Error(`Instance "${id}" not found`);
			instances.delete(id);
		}),
		startInstance: vi.fn().mockResolvedValue(undefined),
		stopInstance: vi.fn(),
		updateInstance: vi.fn().mockImplementation((id, updates) => {
			const existing = instances.get(id);
			if (!existing) throw new Error(`Instance "${id}" not found`);
			const updated = { ...existing, ...updates };
			instances.set(id, updated);
			return updated;
		}),
		...overrides,
	};
}

function makeHandlers(ctx: DaemonIPCContext) {
	return buildIPCHandlers(ctx, () => ({
		ok: true,
		uptime: 123,
		port: 2633,
		host: "127.0.0.1",
		projectCount: 1,
		sessionCount: 2,
		clientCount: 1,
		pinEnabled: false,
		tlsEnabled: false,
		keepAwake: false,
		projects: [],
	}));
}

describe("daemon/daemon-ipc — buildIPCHandlers (full command coverage)", () => {
	// ─── Project commands ────────────────────────────────────────────────────

	it("addProject returns slug and directory on success, and formats errors on failure", async () => {
		const ctx = makeContext();
		const h = makeHandlers(ctx);

		expect(await h.addProject("/work/my-app")).toEqual({
			ok: true,
			slug: "my-app",
			directory: "/work/my-app",
		});

		vi.mocked(ctx.addProject).mockRejectedValueOnce(
			new Error("Directory outside allowed workspace roots"),
		);
		expect(await h.addProject("/etc")).toEqual({
			ok: false,
			error: "Directory outside allowed workspace roots",
		});
	});

	it("removeProject succeeds and maps errors when slug is missing", async () => {
		const ctx = makeContext();
		const h = makeHandlers(ctx);

		expect(await h.removeProject("my-app")).toEqual({ ok: true });
		expect(ctx.removeProject).toHaveBeenCalledWith("my-app");

		vi.mocked(ctx.removeProject).mockRejectedValueOnce(
			new Error('Project "nope" not found'),
		);
		expect(await h.removeProject("nope")).toEqual({
			ok: false,
			error: 'Project "nope" not found',
		});
	});

	it("listProjects returns current projects from context", async () => {
		const ctx = makeContext();
		const h = makeHandlers(ctx);

		const res = await h.listProjects();
		expect(res).toEqual({
			ok: true,
			projects: [
				expect.objectContaining({
					slug: "my-app",
					sessions: 2,
					clients: 1,
				}),
			],
		});
	});

	it("setProjectTitle updates title and catches errors", async () => {
		const ctx = makeContext();
		const h = makeHandlers(ctx);

		expect(await h.setProjectTitle("my-app", "Renamed")).toEqual({ ok: true });
		expect(ctx.setProjectTitle).toHaveBeenCalledWith("my-app", "Renamed");

		vi.mocked(ctx.setProjectTitle).mockImplementationOnce(() => {
			throw new Error("Unknown slug");
		});
		expect(await h.setProjectTitle("bad", "X")).toEqual({
			ok: false,
			error: "Unknown slug",
		});
	});

	// ─── Daemon status, PIN, keep-awake, lifecycle ───────────────────────────

	it("getStatus returns full DaemonStatus snapshot", async () => {
		const ctx = makeContext();
		const h = makeHandlers(ctx);

		expect(await h.getStatus()).toEqual(
			expect.objectContaining({
				ok: true,
				uptime: 123,
				port: 2633,
				host: "127.0.0.1",
				projectCount: 1,
			}),
		);
	});

	it("setPin hashes the PIN and stores it via setPinHash", async () => {
		const ctx = makeContext();
		const h = makeHandlers(ctx);

		const res = await h.setPin("4242");
		expect(res).toEqual({ ok: true });
		expect(ctx.setPinHash).toHaveBeenCalledTimes(1);
		const storedHash = vi.mocked(ctx.setPinHash).mock.calls[0]?.[0] ?? "";
		expect(storedHash).not.toBe("4242");
		expect(verifyPin("4242", storedHash)).toBe(true);
		expect(verifyPin("9999", storedHash)).toBe(false);
	});

	it("setKeepAwake forwards enabled flag and returns supported/active state", async () => {
		const ctx = makeContext({
			setKeepAwake: vi.fn().mockReturnValue({ supported: true, active: false }),
		});
		const h = makeHandlers(ctx);

		expect(await h.setKeepAwake(false)).toEqual({
			ok: true,
			supported: true,
			active: false,
		});
		expect(ctx.setKeepAwake).toHaveBeenCalledWith(false);
	});

	it("setKeepAwakeCommand forwards command/args and returns error on rejection", async () => {
		const ctx = makeContext();
		const h = makeHandlers(ctx);

		expect(await h.setKeepAwakeCommand("caffeinate", ["-i"])).toEqual({
			ok: true,
		});
		expect(ctx.setKeepAwakeCommand).toHaveBeenCalledWith("caffeinate", ["-i"]);

		vi.mocked(ctx.setKeepAwakeCommand).mockImplementationOnce(() => {
			throw new Error("Disallowed keep-awake command");
		});
		expect(await h.setKeepAwakeCommand("rm", ["-rf"])).toEqual({
			ok: false,
			error: "Disallowed keep-awake command",
		});
	});

	it("shutdown, restartWithConfig, setAgent, and setModel behave as expected", async () => {
		const ctx = makeContext();
		const h = makeHandlers(ctx);

		expect(await h.shutdown()).toEqual({ ok: true });
		expect(await h.restartWithConfig()).toEqual({ ok: true });
		expect(ctx.scheduleShutdown).toHaveBeenCalledTimes(2);
		expect(await h.setAgent("my-app", "coder")).toEqual({ ok: true });
		expect(await h.setModel("my-app", "anthropic", "claude-sonnet")).toEqual({
			ok: true,
		});
	});

	// ─── Instance commands ───────────────────────────────────────────────────

	it("instanceAdd generates unique slugs, forwards options, persists config, and handles errors", async () => {
		const ctx = makeContext();
		const h = makeHandlers(ctx);

		const r1 = await h.instanceAdd(
			"My Worker!",
			4100,
			true,
			{ FOO: "bar" },
			"http://127.0.0.1:4100",
		);
		expect(r1).toEqual({
			ok: true,
			instance: expect.objectContaining({
				id: "my-worker",
				name: "My Worker!",
				port: 4100,
				managed: true,
				env: { FOO: "bar" },
				url: "http://127.0.0.1:4100",
			}),
		});

		// Duplicate name gets -2 suffix
		const r2 = await h.instanceAdd("My Worker!");
		expect(r2).toEqual({
			ok: true,
			instance: expect.objectContaining({ id: "my-worker-2", port: 0 }),
		});

		// Blank/symbol-only name falls back to "instance"
		const r3 = await h.instanceAdd("!!!");
		expect(r3).toEqual({
			ok: true,
			instance: expect.objectContaining({ id: "instance" }),
		});
		expect(ctx.persistConfig).toHaveBeenCalledTimes(3);

		// Error from addInstance (e.g. blocked env var or non-loopback URL)
		vi.mocked(ctx.addInstance).mockImplementationOnce(() => {
			throw new Error("Blocked environment variable: LD_PRELOAD");
		});
		const rErr = await h.instanceAdd("Bad", 4200, true, {
			LD_PRELOAD: "/evil.so",
		});
		expect(rErr).toEqual({
			ok: false,
			error: "Blocked environment variable: LD_PRELOAD",
		});
		expect(ctx.persistConfig).toHaveBeenCalledTimes(3);
	});

	it("instanceList, instanceStatus, instanceStart, instanceStop, instanceUpdate, and instanceRemove work end-to-end", async () => {
		const ctx = makeContext();
		const h = makeHandlers(ctx);

		await h.instanceAdd("Alpha", 4096, true);

		// instanceList
		const listRes = await h.instanceList();
		expect(listRes).toEqual({
			ok: true,
			instances: [expect.objectContaining({ id: "alpha" })],
		});

		// instanceStatus — found & not found
		expect(await h.instanceStatus("alpha")).toEqual({
			ok: true,
			instance: expect.objectContaining({ id: "alpha" }),
		});
		expect(await h.instanceStatus("missing")).toEqual({
			ok: false,
			error: 'Instance "missing" not found',
		});

		// instanceStart & error
		expect(await h.instanceStart("alpha")).toEqual({ ok: true });
		expect(ctx.startInstance).toHaveBeenCalledWith("alpha");
		vi.mocked(ctx.startInstance).mockRejectedValueOnce(
			new Error("Port already in use"),
		);
		expect(await h.instanceStart("alpha")).toEqual({
			ok: false,
			error: "Port already in use",
		});

		// instanceStop & error
		expect(await h.instanceStop("alpha")).toEqual({ ok: true });
		expect(ctx.stopInstance).toHaveBeenCalledWith("alpha");
		vi.mocked(ctx.stopInstance).mockImplementationOnce(() => {
			throw new Error("Not running");
		});
		expect(await h.instanceStop("alpha")).toEqual({
			ok: false,
			error: "Not running",
		});

		// instanceUpdate — missing id, valid partial update, error
		expect(await h.instanceUpdate("", "New")).toEqual({
			ok: false,
			error: "instanceId required",
		});
		expect(await h.instanceUpdate("alpha", "Alpha 2", undefined, 4097)).toEqual(
			{ ok: true },
		);
		expect(ctx.updateInstance).toHaveBeenCalledWith("alpha", {
			name: "Alpha 2",
			port: 4097,
		});
		expect(await h.instanceUpdate("missing", "X")).toEqual({
			ok: false,
			error: 'Instance "missing" not found',
		});

		// instanceRemove — success & error
		expect(await h.instanceRemove("alpha")).toEqual({ ok: true });
		expect(await h.instanceRemove("alpha")).toEqual({
			ok: false,
			error: 'Instance "alpha" not found',
		});
	});
});
