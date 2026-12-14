import { describe, expect, it, vi } from "vitest";
import {
	handlePtyClose,
	handlePtyCreate,
	handlePtyInput,
	handlePtyResize,
	handleTerminalCommand,
	toPtyInfo,
} from "../../../src/lib/handlers/terminal.js";
import type { PersistentPtyInfo } from "../../../src/lib/instance/opencode-client.js";
import { createMockHandlerDeps } from "../../helpers/mock-factories.js";

function makePersistentPty(
	overrides: Partial<PersistentPtyInfo> = {},
): PersistentPtyInfo {
	return {
		id: "pty-1",
		title: "Shell",
		command: "zsh",
		args: [],
		cwd: "/repo",
		status: "running",
		pid: 1234,
		sessionID: "ses-1",
		foregroundProcess: null,
		size: { cols: 80, rows: 24 },
		output: { head: 0, tail: 0 },
		...overrides,
	};
}

describe("handlers/terminal edge cases", () => {
	// ─── toPtyInfo ───────────────────────────────────────────────────────────

	describe("toPtyInfo", () => {
		it("maps PersistentPtyInfo fields and preserves exited status", () => {
			const info = toPtyInfo(
				makePersistentPty({
					id: "pty-9",
					title: "Build",
					command: "bash",
					cwd: "/work",
					status: "exited",
					pid: 777,
				}),
			);
			expect(info).toEqual({
				id: "pty-9",
				title: "Build",
				command: "bash",
				cwd: "/work",
				status: "exited",
				pid: 777,
			});
		});

		it("applies safe defaults when optional fields are blank or missing", () => {
			const info = toPtyInfo(
				makePersistentPty({
					title: "",
					command: "",
					cwd: "",
					status: "running",
					pid: undefined as unknown as number,
				}),
			);
			expect(info).toEqual({
				id: "pty-1",
				title: "Terminal",
				command: "bash",
				cwd: "",
				status: "running",
				pid: 0,
			});
		});
	});

	// ─── handlePtyCreate ─────────────────────────────────────────────────────

	describe("handlePtyCreate", () => {
		it("sends NO_SESSION error when client has no active session", async () => {
			const deps = createMockHandlerDeps();
			vi.mocked(deps.wsHandler.getClientSession).mockReturnValue(undefined);

			await handlePtyCreate(deps, "c1", {});

			expect(deps.client.createSessionTerminal).not.toHaveBeenCalled();
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
				"c1",
				expect.objectContaining({
					type: "error",
					code: "NO_SESSION",
				}),
			);
		});

		it("sends PTY_CREATE_FAILED when createSessionTerminal throws", async () => {
			const deps = createMockHandlerDeps();
			vi.mocked(deps.wsHandler.getClientSession).mockReturnValue("ses-1");
			vi.mocked(deps.client.createSessionTerminal).mockRejectedValue(
				new Error("spawn failed"),
			);

			await handlePtyCreate(deps, "c1", {});

			expect(deps.wsHandler.broadcast).not.toHaveBeenCalled();
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
				"c1",
				expect.objectContaining({
					type: "error",
					code: "PTY_CREATE_FAILED",
				}),
			);
		});

		it("sends PTY_CREATE_FAILED when createSessionTerminal returns no id", async () => {
			const deps = createMockHandlerDeps();
			vi.mocked(deps.wsHandler.getClientSession).mockReturnValue("ses-1");
			vi.mocked(deps.client.createSessionTerminal).mockResolvedValue(
				makePersistentPty({ id: "" }),
			);

			await handlePtyCreate(deps, "c1", {});

			expect(deps.wsHandler.broadcast).not.toHaveBeenCalled();
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
				"c1",
				expect.objectContaining({
					type: "error",
					code: "PTY_CREATE_FAILED",
				}),
			);
		});

		it("reaps orphaned persistent PTY and broadcasts pty_deleted on upstream connect failure", async () => {
			const deps = createMockHandlerDeps();
			vi.mocked(deps.wsHandler.getClientSession).mockReturnValue("ses-1");
			vi.mocked(deps.client.createSessionTerminal).mockResolvedValue(
				makePersistentPty({ id: "pty-orphan" }),
			);
			vi.mocked(deps.connectPtyUpstream).mockRejectedValue(
				new Error("WS handshake rejected"),
			);

			await handlePtyCreate(deps, "c1", {});

			expect(deps.wsHandler.broadcast).toHaveBeenNthCalledWith(1, {
				type: "pty_created",
				pty: expect.objectContaining({ id: "pty-orphan" }),
			});
			expect(deps.connectPtyUpstream).toHaveBeenCalledWith("pty-orphan", {
				cursor: 0,
			});
			expect(deps.ptyManager.closeSession).toHaveBeenCalledWith("pty-orphan");
			expect(deps.client.deletePersistentPty).toHaveBeenCalledWith(
				"pty-orphan",
			);
			expect(deps.wsHandler.broadcast).toHaveBeenNthCalledWith(2, {
				type: "pty_deleted",
				ptyId: "pty-orphan",
			});
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
				"c1",
				expect.objectContaining({
					type: "error",
					code: "PTY_CONNECT_FAILED",
				}),
			);
		});

		it("still cleans up ghost tab and reports PTY_CONNECT_FAILED if reaping deletePersistentPty fails", async () => {
			const deps = createMockHandlerDeps();
			vi.mocked(deps.wsHandler.getClientSession).mockReturnValue("ses-1");
			vi.mocked(deps.client.createSessionTerminal).mockResolvedValue(
				makePersistentPty({ id: "pty-orphan-2" }),
			);
			vi.mocked(deps.connectPtyUpstream).mockRejectedValue(
				new Error("connect timeout"),
			);
			vi.mocked(deps.client.deletePersistentPty).mockRejectedValue(
				new Error("already gone"),
			);

			await handlePtyCreate(deps, "c1", {});

			expect(deps.wsHandler.broadcast).toHaveBeenCalledWith({
				type: "pty_deleted",
				ptyId: "pty-orphan-2",
			});
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
				"c1",
				expect.objectContaining({
					type: "error",
					code: "PTY_CONNECT_FAILED",
				}),
			);
		});
	});

	// ─── handlePtyInput ──────────────────────────────────────────────────────

	describe("handlePtyInput", () => {
		it("sends PTY_CONNECT_FAILED when ptyManager.sendInput returns false", async () => {
			const deps = createMockHandlerDeps();
			vi.mocked(deps.ptyManager.sendInput).mockReturnValue(false);

			await handlePtyInput(deps, "c1", { ptyId: "pty-1", data: "ls\n" });

			expect(deps.ptyManager.sendInput).toHaveBeenCalledWith("pty-1", "ls\n");
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith("c1", {
				type: "error",
				code: "PTY_CONNECT_FAILED",
				message: "Terminal connection is unavailable. Input was not sent.",
			});
		});

		it("does not send an error when sendInput succeeds", async () => {
			const deps = createMockHandlerDeps();
			vi.mocked(deps.ptyManager.sendInput).mockReturnValue(true);

			await handlePtyInput(deps, "c1", { ptyId: "pty-1", data: "pwd\n" });

			expect(deps.wsHandler.sendTo).not.toHaveBeenCalled();
		});

		it("ignores empty ptyId or empty data", async () => {
			const deps = createMockHandlerDeps();

			await handlePtyInput(deps, "c1", { ptyId: "", data: "a" });
			await handlePtyInput(deps, "c1", { ptyId: "pty-1", data: "" });

			expect(deps.ptyManager.sendInput).not.toHaveBeenCalled();
			expect(deps.wsHandler.sendTo).not.toHaveBeenCalled();
		});
	});

	// ─── handlePtyResize ─────────────────────────────────────────────────────

	describe("handlePtyResize", () => {
		it("forwards attachmentID when session has one", async () => {
			const deps = createMockHandlerDeps();
			vi.mocked(deps.ptyManager.getSession).mockReturnValue({
				attachmentID: "att-42",
			} as never);

			await handlePtyResize(deps, "c1", {
				ptyId: "pty-1",
				cols: 120,
				rows: 40,
			});

			expect(deps.ptyManager.setDimensions).toHaveBeenCalledWith(
				"pty-1",
				120,
				40,
			);
			expect(deps.client.updatePersistentPty).toHaveBeenCalledWith(
				"pty-1",
				{ cols: 120, rows: 40 },
				"att-42",
			);
		});

		it("uses default 80x24 and omits attachmentID when absent", async () => {
			const deps = createMockHandlerDeps();
			vi.mocked(deps.ptyManager.getSession).mockReturnValue(undefined);

			await handlePtyResize(deps, "c1", { ptyId: "pty-1" });

			expect(deps.ptyManager.setDimensions).toHaveBeenCalledWith(
				"pty-1",
				80,
				24,
			);
			expect(deps.client.updatePersistentPty).toHaveBeenCalledWith("pty-1", {
				cols: 80,
				rows: 24,
			});
		});

		it("swallows non-fatal resize errors without sending error to client", async () => {
			const deps = createMockHandlerDeps();
			vi.mocked(deps.client.updatePersistentPty).mockRejectedValue(
				new Error("404 PTY exited"),
			);

			await expect(
				handlePtyResize(deps, "c1", { ptyId: "pty-1", cols: 100, rows: 30 }),
			).resolves.toBeUndefined();

			expect(deps.wsHandler.sendTo).not.toHaveBeenCalled();
		});
	});

	// ─── handlePtyClose ──────────────────────────────────────────────────────

	describe("handlePtyClose", () => {
		it("deletes upstream PTY, closes local session, and broadcasts pty_deleted", async () => {
			const deps = createMockHandlerDeps();

			await handlePtyClose(deps, "c1", { ptyId: "pty-1" });

			expect(deps.client.deletePersistentPty).toHaveBeenCalledWith("pty-1");
			expect(deps.ptyManager.closeSession).toHaveBeenCalledWith("pty-1");
			expect(deps.wsHandler.broadcast).toHaveBeenCalledWith({
				type: "pty_deleted",
				ptyId: "pty-1",
			});
		});

		it("sends TERMINAL_CLOSE_FAILED and does not broadcast pty_deleted when delete fails", async () => {
			const deps = createMockHandlerDeps();
			vi.mocked(deps.client.deletePersistentPty).mockRejectedValue(
				new Error("500 upstream error"),
			);

			await handlePtyClose(deps, "c1", { ptyId: "pty-1" });

			expect(deps.ptyManager.closeSession).not.toHaveBeenCalled();
			expect(deps.wsHandler.broadcast).not.toHaveBeenCalled();
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith("c1", {
				type: "error",
				code: "TERMINAL_CLOSE_FAILED",
				message: "Could not close terminal. Try again.",
			});
		});
	});

	// ─── handleTerminalCommand ───────────────────────────────────────────────

	describe("handleTerminalCommand", () => {
		it("create delegates to createAndConnectPty and connects with cursor: 0", async () => {
			const deps = createMockHandlerDeps();
			vi.mocked(deps.wsHandler.getClientSession).mockReturnValue("ses-1");
			vi.mocked(deps.client.createSessionTerminal).mockResolvedValue(
				makePersistentPty({ id: "pty-cmd-1" }),
			);

			await handleTerminalCommand(deps, "c1", { action: "create" });

			expect(deps.wsHandler.broadcast).toHaveBeenCalledWith({
				type: "pty_created",
				pty: expect.objectContaining({ id: "pty-cmd-1" }),
			});
			expect(deps.connectPtyUpstream).toHaveBeenCalledWith("pty-cmd-1", {
				cursor: 0,
			});
		});

		it("close and delete close local session, delete upstream, and still broadcast pty_deleted on upstream error", async () => {
			const deps = createMockHandlerDeps();
			vi.mocked(deps.client.deletePersistentPty).mockRejectedValueOnce(
				new Error("not found"),
			);

			await handleTerminalCommand(deps, "c1", {
				action: "close",
				ptyId: "pty-a",
			});
			await handleTerminalCommand(deps, "c1", {
				action: "delete",
				ptyId: "pty-b",
			});

			expect(deps.ptyManager.closeSession).toHaveBeenCalledWith("pty-a");
			expect(deps.ptyManager.closeSession).toHaveBeenCalledWith("pty-b");
			expect(deps.wsHandler.broadcast).toHaveBeenCalledWith({
				type: "pty_deleted",
				ptyId: "pty-a",
			});
			expect(deps.wsHandler.broadcast).toHaveBeenCalledWith({
				type: "pty_deleted",
				ptyId: "pty-b",
			});
		});

		it("list merges persistent and tracked PTYs, reattaches untracked running PTYs with cursor: 0, and tolerates reattach errors", async () => {
			const deps = createMockHandlerDeps();
			vi.mocked(deps.wsHandler.getClientSession).mockReturnValue("ses-1");
			vi.mocked(deps.client.listSessionTerminals).mockResolvedValue([
				makePersistentPty({ id: "pty-run-1", status: "running" }),
				makePersistentPty({ id: "pty-run-2", status: "running" }),
				makePersistentPty({ id: "pty-exited", status: "exited" }),
			]);
			vi.mocked(deps.ptyManager.listSessions).mockReturnValue([
				{ id: "pty-other-ses", status: "running" },
			] as never);
			vi.mocked(deps.ptyManager.hasSession).mockImplementation(
				(id) => id === "pty-other-ses",
			);
			vi.mocked(deps.connectPtyUpstream)
				.mockRejectedValueOnce(new Error("reattach failed"))
				.mockResolvedValueOnce(undefined);

			await handleTerminalCommand(deps, "c1", { action: "list" });

			// Only untracked running PTYs are reattached
			expect(deps.connectPtyUpstream).toHaveBeenCalledTimes(2);
			expect(deps.connectPtyUpstream).toHaveBeenCalledWith("pty-run-1", {
				cursor: 0,
			});
			expect(deps.connectPtyUpstream).toHaveBeenCalledWith("pty-run-2", {
				cursor: 0,
			});
			// Sends full merged pty_list even though pty-run-1 reattach threw
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith("c1", {
				type: "pty_list",
				ptys: expect.arrayContaining([
					expect.objectContaining({ id: "pty-run-1", status: "running" }),
					expect.objectContaining({ id: "pty-run-2", status: "running" }),
					expect.objectContaining({ id: "pty-exited", status: "exited" }),
					expect.objectContaining({ id: "pty-other-ses", status: "running" }),
				]),
			});
		});

		it("list still returns locally tracked PTYs when listSessionTerminals rejects", async () => {
			const deps = createMockHandlerDeps();
			vi.mocked(deps.wsHandler.getClientSession).mockReturnValue("ses-1");
			vi.mocked(deps.client.listSessionTerminals).mockRejectedValue(
				new Error("upstream 503"),
			);
			vi.mocked(deps.ptyManager.listSessions).mockReturnValue([
				{ id: "pty-local", status: "running" },
			] as never);
			vi.mocked(deps.ptyManager.hasSession).mockReturnValue(true);

			await handleTerminalCommand(deps, "c1", { action: "list" });

			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith("c1", {
				type: "pty_list",
				ptys: [
					{
						id: "pty-local",
						title: "Terminal",
						command: "bash",
						cwd: "",
						status: "running",
						pid: 0,
					},
				],
			});
		});
	});
});
