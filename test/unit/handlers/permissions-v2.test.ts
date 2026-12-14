import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	handleAskUserResponse,
	handlePermissionResponse,
	handleQuestionReject,
	isValidSinglePublicHostname,
} from "../../../src/lib/handlers/permissions.js";
import type { PermissionId } from "../../../src/lib/shared-types.js";
import { createMockHandlerDeps } from "../../helpers/mock-factories.js";

const pid = (s: string) => s as PermissionId;

describe("handlers/permissions v2", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "conduit-perm-v2-"));
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	function makeDeps() {
		const deps = createMockHandlerDeps();
		deps.config = { ...deps.config, projectDir: tempDir };
		vi.mocked(deps.wsHandler.getClientSession).mockReturnValue("ses-1");
		// Attach v2 addSessionPermission stub
		(
			deps.client as unknown as {
				addSessionPermission: ReturnType<typeof vi.fn>;
			}
		).addSessionPermission = vi.fn().mockResolvedValue(undefined);
		return deps;
	}

	// ─── Narrow pattern-scoped allow_always ──────────────────────────────────

	it("narrow persistScope='pattern' replies 'once' and persists single pattern via addSessionPermission", async () => {
		const deps = makeDeps();
		vi.mocked(deps.permissionBridge.onPermissionResponse).mockReturnValue({
			requestId: pid("perm-narrow-1"),
			sessionId: "ses-1",
			toolName: "bash",
			mapped: "always",
		} as never);

		await handlePermissionResponse(deps, "c1", {
			requestId: pid("perm-narrow-1"),
			decision: "allow_always",
			persistScope: "pattern",
			persistPattern: "git status *",
		});

		expect(deps.client.replyPermission).toHaveBeenCalledWith({
			id: "perm-narrow-1",
			sessionId: "ses-1",
			decision: "once",
		});
		const addSessionPermission = (
			deps.client as unknown as {
				addSessionPermission: ReturnType<typeof vi.fn>;
			}
		).addSessionPermission;
		expect(addSessionPermission).toHaveBeenCalledWith("ses-1", {
			action: "bash",
			resource: "git status *",
			effect: "allow",
		});
		expect(deps.permissionBridge.onPermissionReplied).toHaveBeenCalledWith(
			"perm-narrow-1",
		);
		expect(deps.wsHandler.broadcast).toHaveBeenCalledWith({
			type: "permission_resolved",
			requestId: "perm-narrow-1",
			decision: "always",
		});
	});

	it("falls back to project overlay when addSessionPermission fails", async () => {
		const deps = makeDeps();
		vi.mocked(deps.permissionBridge.onPermissionResponse).mockReturnValue({
			requestId: pid("perm-fallback-1"),
			sessionId: "ses-1",
			toolName: "bash",
			mapped: "always",
		} as never);
		(
			deps.client as unknown as {
				addSessionPermission: ReturnType<typeof vi.fn>;
			}
		).addSessionPermission.mockRejectedValue(new Error("PATCH 404"));
		vi.mocked(deps.client.getConfig).mockResolvedValue({
			permission: "ask",
		});

		await handlePermissionResponse(deps, "c1", {
			requestId: pid("perm-fallback-1"),
			decision: "allow_always",
			persistScope: "pattern",
			persistPattern: "pnpm test*",
		});

		expect(deps.client.replyPermission).toHaveBeenCalledWith({
			id: "perm-fallback-1",
			sessionId: "ses-1",
			decision: "once",
		});
		expect(deps.client.getConfig).toHaveBeenCalledTimes(1);
		const overlay = JSON.parse(
			readFileSync(join(tempDir, ".opencode", "opencode.json"), "utf-8"),
		);
		expect(overlay.permission).toEqual({
			"*": "ask",
			bash: { "pnpm test*": "allow" },
		});
	});

	// ─── Tool-wide allow_always ──────────────────────────────────────────────

	it("tool-wide persistScope='tool' replies 'always' and persists '*' resource", async () => {
		const deps = makeDeps();
		vi.mocked(deps.permissionBridge.onPermissionResponse).mockReturnValue({
			requestId: pid("perm-tool-1"),
			sessionId: "ses-1",
			toolName: "edit",
			mapped: "always",
		} as never);

		await handlePermissionResponse(deps, "c1", {
			requestId: pid("perm-tool-1"),
			decision: "allow_always",
			persistScope: "tool",
		});

		expect(deps.client.replyPermission).toHaveBeenCalledWith({
			id: "perm-tool-1",
			sessionId: "ses-1",
			decision: "always",
		});
		const addSessionPermission = (
			deps.client as unknown as {
				addSessionPermission: ReturnType<typeof vi.fn>;
			}
		).addSessionPermission;
		expect(addSessionPermission).toHaveBeenCalledWith("ses-1", {
			action: "edit",
			resource: "*",
			effect: "allow",
		});
	});

	// ─── Deny ────────────────────────────────────────────────────────────────

	it("maps deny decision to 'reject' and does not persist any rule", async () => {
		const deps = makeDeps();
		vi.mocked(deps.permissionBridge.onPermissionResponse).mockReturnValue({
			requestId: pid("perm-deny-1"),
			sessionId: "ses-1",
			toolName: "bash",
			mapped: "reject",
		} as never);

		await handlePermissionResponse(deps, "c1", {
			requestId: pid("perm-deny-1"),
			decision: "deny",
		});

		expect(deps.client.replyPermission).toHaveBeenCalledWith({
			id: "perm-deny-1",
			sessionId: "ses-1",
			decision: "reject",
		});
		expect(deps.wsHandler.broadcast).toHaveBeenCalledWith({
			type: "permission_resolved",
			requestId: "perm-deny-1",
			decision: "reject",
		});
		const addSessionPermission = (
			deps.client as unknown as {
				addSessionPermission: ReturnType<typeof vi.fn>;
			}
		).addSessionPermission;
		expect(addSessionPermission).not.toHaveBeenCalled();
	});

	// ─── Read-Only mode enforcement ──────────────────────────────────────────

	it("blocks mutating tool approvals in Read-Only mode unless overrideReadOnly is set", async () => {
		const deps = makeDeps();
		deps.overrides.isReadOnly = vi.fn().mockReturnValue(true);
		vi.mocked(deps.permissionBridge.onPermissionResponse).mockReturnValue({
			requestId: pid("perm-ro-1"),
			sessionId: "ses-1",
			toolName: "bash",
			mapped: "once",
		} as never);

		await handlePermissionResponse(deps, "c1", {
			requestId: pid("perm-ro-1"),
			decision: "allow",
		});

		expect(deps.client.replyPermission).toHaveBeenCalledWith({
			id: "perm-ro-1",
			sessionId: "ses-1",
			decision: "reject",
		});
		expect(deps.wsHandler.broadcast).toHaveBeenCalledWith({
			type: "permission_resolved",
			requestId: "perm-ro-1",
			decision: "reject",
		});
	});

	it("downgrades allow_always to 'once' and skips persistence when overrideReadOnly is true", async () => {
		const deps = makeDeps();
		deps.overrides.isReadOnly = vi.fn().mockReturnValue(true);
		vi.mocked(deps.permissionBridge.onPermissionResponse).mockReturnValue({
			requestId: pid("perm-ro-2"),
			sessionId: "ses-1",
			toolName: "edit",
			mapped: "always",
		} as never);

		await handlePermissionResponse(deps, "c1", {
			requestId: pid("perm-ro-2"),
			decision: "allow_always",
			persistScope: "tool",
			overrideReadOnly: true,
		});

		expect(deps.client.replyPermission).toHaveBeenCalledWith({
			id: "perm-ro-2",
			sessionId: "ses-1",
			decision: "once",
		});
		const addSessionPermission = (
			deps.client as unknown as {
				addSessionPermission: ReturnType<typeof vi.fn>;
			}
		).addSessionPermission;
		expect(addSessionPermission).not.toHaveBeenCalled();
	});

	// ─── Atomic duplicate / concurrent reply lock ────────────────────────────

	it("prevents concurrent duplicate replies for the same requestId and releases lock afterward", async () => {
		const deps = makeDeps();
		let resolveReply!: () => void;
		vi.mocked(deps.client.replyPermission).mockImplementationOnce(
			() =>
				new Promise<void>((res) => {
					resolveReply = res;
				}),
		);
		vi.mocked(deps.permissionBridge.onPermissionResponse).mockReturnValue({
			requestId: pid("perm-dup-1"),
			sessionId: "ses-1",
			toolName: "bash",
			mapped: "once",
		} as never);

		const p1 = handlePermissionResponse(deps, "c1", {
			requestId: pid("perm-dup-1"),
			decision: "allow",
		});
		const p2 = handlePermissionResponse(deps, "c2", {
			requestId: pid("perm-dup-1"),
			decision: "allow",
		});

		resolveReply();
		await Promise.all([p1, p2]);

		expect(deps.client.replyPermission).toHaveBeenCalledTimes(1);
		expect(deps.wsHandler.broadcast).toHaveBeenCalledTimes(1);

		// Subsequent call after lock release is allowed again
		await handlePermissionResponse(deps, "c1", {
			requestId: pid("perm-dup-1"),
			decision: "allow",
		});
		expect(deps.client.replyPermission).toHaveBeenCalledTimes(2);
	});

	// ─── Unknown / expired requestId & reply failure ─────────────────────────

	it("silently ignores unknown or expired requestId", async () => {
		const deps = makeDeps();
		vi.mocked(deps.permissionBridge.onPermissionResponse).mockReturnValue(null);

		await handlePermissionResponse(deps, "c1", {
			requestId: pid("perm-expired"),
			decision: "allow",
		});

		expect(deps.client.replyPermission).not.toHaveBeenCalled();
		expect(deps.wsHandler.broadcast).not.toHaveBeenCalled();
		expect(deps.wsHandler.sendTo).not.toHaveBeenCalled();
	});

	it("sends PERMISSION_REPLY_FAILED and does not mark replied when replyPermission rejects", async () => {
		const deps = makeDeps();
		vi.mocked(deps.permissionBridge.onPermissionResponse).mockReturnValue({
			requestId: pid("perm-err-1"),
			sessionId: "ses-1",
			toolName: "bash",
			mapped: "once",
		} as never);
		vi.mocked(deps.client.replyPermission).mockRejectedValue(
			new Error("connection reset"),
		);

		await handlePermissionResponse(deps, "c1", {
			requestId: pid("perm-err-1"),
			decision: "allow",
		});

		expect(deps.permissionBridge.onPermissionReplied).not.toHaveBeenCalled();
		expect(deps.wsHandler.broadcast).not.toHaveBeenCalled();
		expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
			"c1",
			expect.objectContaining({
				type: "error",
				code: "PERMISSION_REPLY_FAILED",
			}),
		);
	});

	// ─── Question answer & reject handlers ───────────────────────────────────

	describe("handleAskUserResponse & handleQuestionReject", () => {
		it("formats single, multi-select, and empty answers into string[][] and restarts processing timeout", async () => {
			const deps = makeDeps();

			await handleAskUserResponse(deps, "c1", {
				toolId: "que_1",
				answers: {
					q1: "Option A",
					q2: ["Tag 1", "Tag 2"],
					q3: "",
				},
			});

			expect(deps.client.replyQuestion).toHaveBeenCalledWith({
				id: "que_1",
				sessionId: "ses-1",
				answers: [["Option A"], ["Tag 1", "Tag 2"], []],
			});
			expect(deps.wsHandler.broadcast).toHaveBeenCalledWith({
				type: "ask_user_resolved",
				toolId: "que_1",
				sessionId: "ses-1",
			});
			expect(
				deps.sessionMgr.decrementPendingQuestionCount,
			).toHaveBeenCalledWith("ses-1", "que_1");
			expect(deps.overrides.startProcessingTimeout).toHaveBeenCalledWith(
				"ses-1",
				expect.any(Function),
			);
		});

		it("sends ask_user_error when replyQuestion fails", async () => {
			const deps = makeDeps();
			vi.mocked(deps.client.replyQuestion).mockRejectedValue(new Error("410"));

			await handleAskUserResponse(deps, "c1", {
				toolId: "que_fail",
				answers: { q1: "yes" },
			});

			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
				"c1",
				expect.objectContaining({
					type: "ask_user_error",
					toolId: "que_fail",
				}),
			);
		});

		it("rejects a question, resolves UI, and handles rejection failure", async () => {
			const deps = makeDeps();

			await handleQuestionReject(deps, "c1", { toolId: "que_rej" });

			expect(deps.client.rejectQuestion).toHaveBeenCalledWith(
				"que_rej",
				"ses-1",
			);
			expect(deps.wsHandler.broadcast).toHaveBeenCalledWith({
				type: "ask_user_resolved",
				toolId: "que_rej",
				sessionId: "ses-1",
			});

			vi.mocked(deps.client.rejectQuestion).mockRejectedValueOnce(
				new Error("gone"),
			);
			await handleQuestionReject(deps, "c1", { toolId: "que_rej_err" });
			expect(deps.wsHandler.sendTo).toHaveBeenCalledWith(
				"c1",
				expect.objectContaining({
					type: "ask_user_error",
					toolId: "que_rej_err",
				}),
			);
		});

		it("no-ops handleQuestionReject when toolId is empty", async () => {
			const deps = makeDeps();

			await handleQuestionReject(deps, "c1", { toolId: "" });

			expect(deps.client.rejectQuestion).not.toHaveBeenCalled();
		});
	});

	// ─── Private Conduit Mullvad MCP permission guardrails ───────────────────

	describe("private_mullvad__* permission guardrails", () => {
		it("validates single public hostnames strictly (blocks wildcards, IPs, internal/Tailnet suffixes)", () => {
			expect(isValidSinglePublicHostname("docs.svelte.dev")).toBe(true);
			expect(isValidSinglePublicHostname("developer.mozilla.org")).toBe(true);

			for (const invalid of [
				"*",
				"**",
				"*.svelte.dev",
				"https://docs.svelte.dev",
				"docs.svelte.dev/path",
				"docs.svelte.dev:443",
				"127.0.0.1",
				"10.0.0.1",
				"8.8.8.8",
				"::1",
				"localhost",
				"printer.local",
				"api.internal",
				"node.tailnet.ts.net",
				"hidden.onion",
			]) {
				expect(isValidSinglePublicHostname(invalid), invalid).toBe(false);
			}
		});

		it("allows 'Allow Once' on both private_web_search and private_web_fetch", async () => {
			for (const toolName of [
				"private_mullvad__private_web_search",
				"private_mullvad__private_web_fetch",
			]) {
				const deps = makeDeps();
				vi.mocked(deps.permissionBridge.onPermissionResponse).mockReturnValue({
					requestId: pid(`perm-once-${toolName}`),
					sessionId: "ses-1",
					toolName,
					mapped: "once",
				} as never);

				await handlePermissionResponse(deps, "c1", {
					requestId: pid(`perm-once-${toolName}`),
					decision: "allow",
				});

				expect(deps.client.replyPermission).toHaveBeenCalledWith({
					id: `perm-once-${toolName}`,
					sessionId: "ses-1",
					decision: "once",
				});
				const addSessionPermission = (
					deps.client as unknown as {
						addSessionPermission: ReturnType<typeof vi.fn>;
					}
				).addSessionPermission;
				expect(addSessionPermission).not.toHaveBeenCalled();
			}
		});

		it("blocks wildcard '*' and tool-wide persistence on private_mullvad__* (downgrades to once, zero persist)", async () => {
			const cases: Array<{
				toolName: string;
				persistScope: "tool" | "pattern";
				persistPattern?: string;
			}> = [
				{
					toolName: "private_mullvad__private_web_fetch",
					persistScope: "pattern",
					persistPattern: "*",
				},
				{
					toolName: "private_mullvad__private_web_fetch",
					persistScope: "pattern",
					persistPattern: "*.svelte.dev",
				},
				{
					toolName: "private_mullvad__private_web_fetch",
					persistScope: "tool",
				},
				{
					toolName: "private_mullvad__private_web_fetch",
					persistScope: "pattern",
					persistPattern: "127.0.0.1",
				},
				{
					toolName: "private_mullvad__private_web_fetch",
					persistScope: "pattern",
					persistPattern: "box.tailnet.ts.net",
				},
				{
					toolName: "private_mullvad__private_web_search",
					persistScope: "pattern",
					persistPattern: "docs.svelte.dev",
				},
				{
					toolName: "private_mullvad__private_web_search",
					persistScope: "tool",
				},
			];

			for (const [idx, c] of cases.entries()) {
				const deps = makeDeps();
				const reqId = pid(`perm-mullvad-block-${idx}`);
				vi.mocked(deps.permissionBridge.onPermissionResponse).mockReturnValue({
					requestId: reqId,
					sessionId: "ses-1",
					toolName: c.toolName,
					mapped: "always",
				} as never);

				await handlePermissionResponse(deps, "c1", {
					requestId: reqId,
					decision: "allow_always",
					persistScope: c.persistScope,
					...(c.persistPattern !== undefined && {
						persistPattern: c.persistPattern,
					}),
				});

				expect(deps.client.replyPermission).toHaveBeenCalledWith({
					id: reqId,
					sessionId: "ses-1",
					decision: "once",
				});
				expect(deps.wsHandler.broadcast).toHaveBeenCalledWith({
					type: "permission_resolved",
					requestId: reqId,
					decision: "once",
				});
				const addSessionPermission = (
					deps.client as unknown as {
						addSessionPermission: ReturnType<typeof vi.fn>;
					}
				).addSessionPermission;
				expect(addSessionPermission).not.toHaveBeenCalled();
				expect(existsSync(join(tempDir, ".opencode", "opencode.json"))).toBe(
					false,
				);
			}
		});

		it("permits single public FQDN session persistence ONLY for private_web_fetch and never pollutes .opencode/opencode.json", async () => {
			const deps = makeDeps();
			const reqId = pid("perm-mullvad-host-ok");
			vi.mocked(deps.permissionBridge.onPermissionResponse).mockReturnValue({
				requestId: reqId,
				sessionId: "ses-1",
				toolName: "private_mullvad__private_web_fetch",
				mapped: "always",
			} as never);

			await handlePermissionResponse(deps, "c1", {
				requestId: reqId,
				decision: "allow_always",
				persistScope: "pattern",
				persistPattern: "Docs.Svelte.Dev",
			});

			expect(deps.client.replyPermission).toHaveBeenCalledWith({
				id: reqId,
				sessionId: "ses-1",
				decision: "once",
			});
			const addSessionPermission = (
				deps.client as unknown as {
					addSessionPermission: ReturnType<typeof vi.fn>;
				}
			).addSessionPermission;
			expect(addSessionPermission).toHaveBeenCalledWith("ses-1", {
				action: "private_mullvad__private_web_fetch",
				resource: "docs.svelte.dev",
				effect: "allow",
			});

			// Even if addSessionPermission rejects, never write .opencode/opencode.json
			const depsFail = makeDeps();
			const reqId2 = pid("perm-mullvad-host-nofallback");
			vi.mocked(depsFail.permissionBridge.onPermissionResponse).mockReturnValue(
				{
					requestId: reqId2,
					sessionId: "ses-1",
					toolName: "private_mullvad__private_web_fetch",
					mapped: "always",
				} as never,
			);
			(
				depsFail.client as unknown as {
					addSessionPermission: ReturnType<typeof vi.fn>;
				}
			).addSessionPermission.mockRejectedValue(new Error("404"));

			await handlePermissionResponse(depsFail, "c1", {
				requestId: reqId2,
				decision: "allow_always",
				persistScope: "pattern",
				persistPattern: "docs.svelte.dev",
			});
			expect(existsSync(join(tempDir, ".opencode", "opencode.json"))).toBe(
				false,
			);
		});
	});
});
