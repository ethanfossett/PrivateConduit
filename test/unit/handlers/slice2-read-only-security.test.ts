// ─── Slice 2: End-to-End Read-Only, .git/** Block, Session Diff Redaction, Validation ───

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleClientConnected } from "../../../src/lib/bridges/client-init.js";
import { PermissionBridge } from "../../../src/lib/bridges/permission-bridge.js";
import { ServiceRegistry } from "../../../src/lib/daemon/service-registry.js";
import { handleSetReadOnly } from "../../../src/lib/handlers/agent.js";
import { handleSaveFile } from "../../../src/lib/handlers/files.js";
import { handlePermissionResponse } from "../../../src/lib/handlers/permissions.js";
import {
	getSessionInputDraft,
	handleInputSync,
	handleRunCommand,
} from "../../../src/lib/handlers/prompt.js";
import {
	handleDeleteSession,
	handleForkSession,
} from "../../../src/lib/handlers/session.js";
import {
	handlePtyCreate,
	handlePtyInput,
	handleTerminalCommand,
} from "../../../src/lib/handlers/terminal.js";
import type { HandlerDeps } from "../../../src/lib/handlers/types.js";
import { validatePayload } from "../../../src/lib/handlers/validation.js";
import {
	handleGetVcsDiff,
	handleVcsBranchSwitch,
	handleVcsCommit,
	handleVcsDiscard,
	handleVcsStage,
	handleVcsUnstage,
} from "../../../src/lib/handlers/vcs.js";
import { createSilentLogger } from "../../../src/lib/logger.js";
import {
	handlePermissionAskedEvent,
	isSessionReadOnly,
} from "../../../src/lib/relay/sse-bridge-handlers.js";
import { rehydratePendingPermissions } from "../../../src/lib/relay/sse-rehydration.js";
import type { SSEWiringDeps } from "../../../src/lib/relay/sse-wiring.js";
import { SessionOverrides } from "../../../src/lib/session/session-overrides.js";
import type {
	PermissionId,
	RelayMessage,
} from "../../../src/lib/shared-types.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "conduit-slice2-ro-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const d = tempDirs.pop();
		if (d) rmSync(d, { recursive: true, force: true });
	}
	delete process.env["CONDUIT_ALLOW_SENSITIVE_FILES"];
});

function createMockHandlerDeps(options?: {
	projectDir?: string;
	configDir?: string;
	activeSession?: string;
	parentMap?: Map<string, string>;
	inputDrafts?: Map<string, string>;
}) {
	const registry = new ServiceRegistry();
	const overrides = new SessionOverrides(registry);
	const permissionBridge = new PermissionBridge();
	const sent: Array<{ clientId: string; msg: RelayMessage }> = [];
	const broadcast: RelayMessage[] = [];
	const sessionSent: Array<{ sessionId: string; msg: RelayMessage }> = [];
	const parentMap = options?.parentMap ?? new Map<string, string>();
	const activeSession = options?.activeSession ?? "ses_main";
	const projectDir = options?.projectDir ?? makeTempDir();
	const configDir = options?.configDir ?? makeTempDir();

	const deps = {
		wsHandler: {
			broadcast: vi.fn((msg: RelayMessage) => broadcast.push(msg)),
			sendTo: vi.fn((clientId: string, msg: RelayMessage) =>
				sent.push({ clientId, msg }),
			),
			setClientSession: vi.fn(),
			getClientSession: vi.fn().mockReturnValue(activeSession),
			getClientsForSession: vi.fn().mockReturnValue(["c1"]),
			sendToSession: vi.fn((sessionId: string, msg: RelayMessage) =>
				sessionSent.push({ sessionId, msg }),
			),
			subscribePty: vi.fn(),
			unsubscribePty: vi.fn(),
			clearPtySubscribers: vi.fn(),
		},
		client: {
			writeFile: vi.fn().mockResolvedValue({ path: "ok.txt" }),
			getSessionDiff: vi.fn().mockResolvedValue({ diffs: [] }),
			getVcsDiff: vi.fn().mockResolvedValue([]),
			getVcs: vi.fn().mockResolvedValue({}),
			getFileStatus: vi.fn().mockResolvedValue([]),
			runCommand: vi.fn().mockResolvedValue(undefined),
			revertSession: vi.fn().mockResolvedValue(undefined),
			commitRevert: vi.fn().mockResolvedValue(undefined),
			createSessionTerminal: vi.fn().mockResolvedValue({
				id: "pty_1",
				title: "Terminal",
				command: "bash",
				cwd: projectDir,
				status: "running",
				pid: 123,
			}),
			listSessionTerminals: vi.fn().mockResolvedValue([]),
			deletePersistentPty: vi.fn().mockResolvedValue(undefined),
			replyPermission: vi.fn().mockResolvedValue(undefined),
			listPendingPermissions: vi.fn().mockResolvedValue([]),
			listPendingQuestions: vi.fn().mockResolvedValue([]),
			getSessionPermissions: vi.fn().mockResolvedValue([]),
			updateSessionPermissions: vi.fn().mockResolvedValue(undefined),
			forkSession: vi.fn().mockResolvedValue({
				id: "ses_fork_1",
				title: "Forked",
				time: { created: 1000, updated: 1000 },
			}),
			getMessagesPage: vi.fn().mockResolvedValue([]),
			getMessage: vi.fn().mockResolvedValue(undefined),
			listProviders: vi.fn().mockResolvedValue({
				providers: [],
				connected: [],
				defaults: {},
			}),
		},
		sessionMgr: {
			getSessionParentMap: vi.fn().mockReturnValue(parentMap),
			recordMessageActivity: vi.fn(),
			clearPaginationCursor: vi.fn(),
			listSessions: vi
				.fn()
				.mockResolvedValue([{ id: "ses_other", title: "Other" }]),
			deleteSession: vi.fn().mockResolvedValue(undefined),
			sendDualSessionLists: vi.fn().mockResolvedValue(undefined),
			loadPreRenderedHistory: vi.fn().mockResolvedValue({
				messages: [],
				hasMore: false,
			}),
			seedPaginationCursor: vi.fn(),
			getLastMessageAtMap: vi.fn().mockReturnValue(new Map()),
			getForkEntry: vi.fn().mockReturnValue(undefined),
			setForkEntry: vi.fn(),
		},
		messageCache: {
			recordEvent: vi.fn(),
			remove: vi.fn(),
			getEvents: vi.fn().mockResolvedValue(null),
			getOpenCodeUpdatedAt: vi.fn().mockReturnValue(undefined),
			setOpenCodeUpdatedAt: vi.fn(),
		},
		pendingUserMessages: {
			record: vi.fn(),
			consume: vi.fn().mockReturnValue(false),
		},
		permissionBridge,
		...(options?.inputDrafts && { inputDrafts: options.inputDrafts }),
		overrides,
		ptyManager: {
			sendInput: vi.fn().mockReturnValue(true),
			closeSession: vi.fn(),
			hasSession: vi.fn().mockReturnValue(false),
			listSessions: vi.fn().mockReturnValue([]),
			getScrollback: vi.fn().mockReturnValue(""),
			getSession: vi.fn().mockReturnValue(undefined),
		},
		toolContentStore: {},
		config: {
			projectDir,
			configDir,
			slug: "proj",
		},
		log: createSilentLogger(),
		statusPoller: {
			isProcessing: vi.fn().mockReturnValue(false),
		},
		registry: {},
		pollerManager: {
			isPolling: vi.fn().mockReturnValue(false),
			startPolling: vi.fn(),
		},
		connectPtyUpstream: vi.fn().mockResolvedValue(undefined),
		forkMeta: {
			setForkEntry: vi.fn(),
			getForkEntry: vi.fn().mockReturnValue(undefined),
		},
	} as unknown as HandlerDeps;

	return { deps, overrides, permissionBridge, sent, broadcast, sessionSent };
}

describe("isSessionReadOnly ancestor walk (C3)", () => {
	it("walks parentMap to enforce Read-Only on nested task subagents and avoids cycles", () => {
		const registry = new ServiceRegistry();
		const overrides = new SessionOverrides(registry);
		overrides.setReadOnly("ses_root", true);

		const parentMap = new Map<string, string>([
			["ses_child", "ses_root"],
			["ses_grandchild", "ses_child"],
			// Cycle
			["ses_loop_a", "ses_loop_b"],
			["ses_loop_b", "ses_loop_a"],
		]);

		expect(isSessionReadOnly("ses_root", overrides, () => parentMap)).toBe(
			true,
		);
		expect(isSessionReadOnly("ses_child", overrides, () => parentMap)).toBe(
			true,
		);
		expect(
			isSessionReadOnly("ses_grandchild", overrides, () => parentMap),
		).toBe(true);
		expect(isSessionReadOnly("ses_unrelated", overrides, () => parentMap)).toBe(
			false,
		);
		expect(isSessionReadOnly("ses_loop_a", overrides, () => parentMap)).toBe(
			false,
		);
	});

	it("auto-rejects subagent mutating permissions across SSE arrival, user reply, rehydration, and client-init", async () => {
		const parentMap = new Map<string, string>([["ses_subagent", "ses_root"]]);
		const { deps, overrides, permissionBridge, broadcast } =
			createMockHandlerDeps({
				activeSession: "ses_subagent",
				parentMap,
			});
		overrides.setReadOnly("ses_root", true);

		// 1. SSE arrival for child subagent
		const replyPermission = vi.fn().mockResolvedValue(undefined);
		const sseDeps = {
			permissionBridge,
			overrides,
			wsHandler: deps.wsHandler,
			sessionMgr: deps.sessionMgr,
			log: deps.log,
			getSessionParentMap: () => parentMap,
			replyPermission,
			listPendingPermissions: vi.fn().mockResolvedValue([
				{
					id: "perm_rehyd",
					permission: "edit",
					sessionID: "ses_subagent",
				},
			]),
		} as unknown as SSEWiringDeps;

		handlePermissionAskedEvent(
			sseDeps,
			{
				type: "permission.asked",
				properties: {
					id: "perm_sse",
					sessionID: "ses_subagent",
					action: "bash",
					resources: ["rm -rf /tmp/x"],
				},
			},
			"ses_subagent",
		);
		expect(replyPermission).toHaveBeenCalledWith({
			id: "perm_sse",
			sessionId: "ses_subagent",
			decision: "reject",
		});
		expect(
			broadcast.some(
				(m) => m.type === "permission_request" && m.requestId === "perm_sse",
			),
		).toBe(false);

		// 2. Rehydration for child subagent
		rehydratePendingPermissions(sseDeps, () => true);
		await Promise.resolve();
		await Promise.resolve();
		expect(replyPermission).toHaveBeenCalledWith({
			id: "perm_rehyd",
			sessionId: "ses_subagent",
			decision: "reject",
		});

		// 3. Direct user reply without overrideReadOnly: true on subagent
		permissionBridge.onPermissionRequest({
			type: "permission.asked",
			properties: {
				id: "perm_reply",
				sessionID: "ses_subagent",
				action: "write",
				resources: ["foo.ts"],
			},
		});
		await handlePermissionResponse(deps, "c1", {
			requestId: "perm_reply" as PermissionId,
			decision: "allow",
		});
		expect(deps.client.replyPermission).toHaveBeenCalledWith({
			id: "perm_reply",
			sessionId: "ses_subagent",
			decision: "reject",
		});

		// 4. Client init replay auto-rejects subagent mutating permission
		permissionBridge.onPermissionRequest({
			type: "permission.asked",
			properties: {
				id: "perm_init",
				sessionID: "ses_subagent",
				action: "bash",
				resources: ["echo hi"],
			},
		});
		const clientInitSent: RelayMessage[] = [];
		await handleClientConnected(
			{
				wsHandler: {
					broadcast: deps.wsHandler.broadcast,
					sendTo: (_cid, msg) => clientInitSent.push(msg),
					setClientSession: vi.fn(),
				},
				client: {
					...deps.client,
					listAgents: vi.fn().mockResolvedValue([]),
					listPendingPermissions: vi.fn().mockResolvedValue([]),
					listPendingQuestions: vi.fn().mockResolvedValue([]),
				} as unknown as HandlerDeps["client"],
				sessionMgr: {
					...deps.sessionMgr,
					getDefaultSessionId: vi.fn().mockResolvedValue("ses_subagent"),
				} as unknown as HandlerDeps["sessionMgr"],
				messageCache: deps.messageCache,
				overrides,
				ptyManager: {
					sessionCount: 0,
					listSessions: () => [],
				} as unknown as HandlerDeps["ptyManager"],
				permissionBridge,
				log: deps.log,
			},
			"c_init",
			"ses_subagent",
		);
		expect(deps.client.replyPermission).toHaveBeenCalledWith({
			id: "perm_init",
			sessionId: "ses_subagent",
			decision: "reject",
		});
		expect(
			clientInitSent.some(
				(m) => m.type === "permission_request" && m.requestId === "perm_init",
			),
		).toBe(false);
	});
});

describe("handleSetReadOnly OpenCode ruleset sync & restore (C3)", () => {
	it("pushes explicit deny rules for mutating tools on enable and restores prior rules on disable", async () => {
		const { deps } = createMockHandlerDeps();
		const priorRules = [
			{ action: "read", resource: "*", effect: "allow" as const },
			{ action: "bash", resource: "git status*", effect: "allow" as const },
		];
		vi.mocked(deps.client.getSessionPermissions).mockResolvedValue(priorRules);

		await handleSetReadOnly(deps, "c1", {
			enabled: true,
			sessionId: "ses_main",
		});

		expect(deps.client.updateSessionPermissions).toHaveBeenCalledTimes(1);
		const firstCall = vi.mocked(deps.client.updateSessionPermissions).mock
			.calls[0];
		expect(firstCall).toBeDefined();
		const [sid, pushed] = firstCall ?? ["", []];
		expect(sid).toBe("ses_main");
		// Preserved non-mutating rule
		expect(pushed).toContainEqual({
			action: "read",
			resource: "*",
			effect: "allow",
		});
		// Explicit deny for all 6 mutating tools
		for (const tool of [
			"edit",
			"write",
			"bash",
			"patch",
			"multiedit",
			"notebook_edit",
		]) {
			expect(pushed).toContainEqual({
				action: tool,
				resource: "*",
				effect: "deny",
			});
		}
		// Previous bash allow rule replaced
		expect(
			pushed.some((r) => r.action === "bash" && r.effect === "allow"),
		).toBe(false);

		// Disabling restores the saved prior ruleset cleanly
		await handleSetReadOnly(deps, "c1", {
			enabled: false,
			sessionId: "ses_main",
		});
		expect(deps.client.updateSessionPermissions).toHaveBeenLastCalledWith(
			"ses_main",
			priorRules,
		);
	});

	it("handles upstream updateSessionPermissions failure gracefully", async () => {
		const { deps, overrides } = createMockHandlerDeps();
		vi.mocked(deps.client.updateSessionPermissions).mockRejectedValue(
			new Error("Not supported"),
		);

		await expect(
			handleSetReadOnly(deps, "c1", { enabled: true, sessionId: "ses_main" }),
		).resolves.toBeUndefined();
		expect(overrides.isReadOnly("ses_main")).toBe(true);
	});
});

describe("Read-Only gating of direct WS mutators & fork propagation (C3)", () => {
	it("blocks save_file, vcs_*, runCommand, and pty_create/pty_input with READ_ONLY_BLOCKED", async () => {
		const { deps, overrides, sent } = createMockHandlerDeps();
		overrides.setReadOnly("ses_main", true);

		// save_file
		await handleSaveFile(deps, "c1", { path: "app.ts", content: "x" });
		expect(sent.at(-1)?.msg).toMatchObject({
			type: "error",
			code: "READ_ONLY_BLOCKED",
		});
		expect(deps.client.writeFile).not.toHaveBeenCalled();

		// vcs_*
		await handleVcsStage(deps, "c1", { path: "app.ts" });
		expect(sent.at(-1)?.msg).toMatchObject({
			type: "vcs_action_result",
			action: "vcs_stage",
			ok: false,
			code: "READ_ONLY_BLOCKED",
		});
		await handleVcsUnstage(deps, "c1", { path: "app.ts" });
		expect(sent.at(-1)?.msg).toMatchObject({
			type: "vcs_action_result",
			action: "vcs_unstage",
			ok: false,
			code: "READ_ONLY_BLOCKED",
		});
		await handleVcsDiscard(deps, "c1", { path: "app.ts" });
		expect(sent.at(-1)?.msg).toMatchObject({
			type: "vcs_action_result",
			action: "vcs_discard",
			ok: false,
			code: "READ_ONLY_BLOCKED",
		});
		await handleVcsCommit(deps, "c1", { message: "msg" });
		expect(sent.at(-1)?.msg).toMatchObject({
			type: "vcs_action_result",
			action: "vcs_commit",
			ok: false,
			code: "READ_ONLY_BLOCKED",
		});
		await handleVcsBranchSwitch(deps, "c1", { branch: "main" });
		expect(sent.at(-1)?.msg).toMatchObject({
			type: "vcs_action_result",
			action: "vcs_branch_switch",
			ok: false,
			code: "READ_ONLY_BLOCKED",
		});

		// run_command
		await handleRunCommand(deps, "c1", { name: "fix", text: "now" });
		expect(
			sent.some(
				(s) => s.msg.type === "error" && s.msg.code === "READ_ONLY_BLOCKED",
			),
		).toBe(true);
		expect(deps.client.runCommand).not.toHaveBeenCalled();

		// pty_create / terminal_command:create / pty_input
		await handlePtyCreate(deps, "c1", {});
		expect(sent.at(-1)?.msg).toMatchObject({
			type: "error",
			code: "READ_ONLY_BLOCKED",
		});
		await handleTerminalCommand(deps, "c1", { action: "create" });
		expect(sent.at(-1)?.msg).toMatchObject({
			type: "error",
			code: "READ_ONLY_BLOCKED",
		});
		await handlePtyInput(deps, "c1", { ptyId: "pty_1", data: "ls\n" });
		expect(sent.at(-1)?.msg).toMatchObject({
			type: "error",
			code: "READ_ONLY_BLOCKED",
		});
		expect(deps.client.createSessionTerminal).not.toHaveBeenCalled();
		expect(deps.ptyManager.sendInput).not.toHaveBeenCalled();
	});

	it("propagates readOnly state onto forked sessions in handleForkSession", async () => {
		const { deps, overrides } = createMockHandlerDeps();
		overrides.setReadOnly("ses_main", true);

		await handleForkSession(deps, "c1", { sessionId: "ses_main" });

		expect(overrides.isReadOnly("ses_fork_1")).toBe(true);
		expect(overrides.isReadOnly("ses_main")).toBe(true);
		expect(deps.client.updateSessionPermissions).toHaveBeenCalledWith(
			"ses_fork_1",
			expect.arrayContaining([
				{ action: "bash", resource: "*", effect: "deny" },
			]),
		);
	});
});

describe(".git/** write block (M2) & session diff redaction (H3)", () => {
	it("blocks handleSaveFile writes to .git and .git/** paths even if CONDUIT_ALLOW_SENSITIVE_FILES=1", async () => {
		process.env["CONDUIT_ALLOW_SENSITIVE_FILES"] = "1";
		const { deps, sent } = createMockHandlerDeps();

		for (const badPath of [
			".git",
			".git/config",
			".git/hooks/pre-commit",
			"nested/.git/hooks/post-checkout",
		]) {
			await handleSaveFile(deps, "c1", { path: badPath, content: "pwned" });
			expect(sent.at(-1)?.msg).toMatchObject({
				type: "error",
				code: "FORBIDDEN_PATH",
			});
		}
		expect(deps.client.writeFile).not.toHaveBeenCalled();
	});

	it("redacts sensitive files in mode:'session' diffs unless CONDUIT_ALLOW_SENSITIVE_FILES=1", async () => {
		const { deps, sent } = createMockHandlerDeps();
		vi.mocked(deps.client.getSessionDiff).mockResolvedValue({
			diffs: [
				{
					path: ".env.production",
					diff: "@@ -0,0 +1,1 @@\n+API_KEY=super-secret-value\n",
				},
				{
					path: "src/app.ts",
					diff: "@@ -1 +1 @@\n-old\n+new\n",
				},
			],
		});

		await handleGetVcsDiff(deps, "c1", {
			mode: "session",
			sessionId: "ses_main",
		});

		const msg = sent.at(-1)?.msg as {
			type: string;
			diffs: Array<{ path: string; diff: string; additions: number }>;
		};
		expect(msg.type).toBe("vcs_diff");
		const envEntry = msg.diffs.find((d) => d.path === ".env.production");
		const appEntry = msg.diffs.find((d) => d.path === "src/app.ts");
		expect(envEntry?.diff).not.toContain("super-secret-value");
		expect(envEntry?.diff).toContain("Sensitive file preview suppressed");
		expect(envEntry?.additions).toBe(0);
		expect(appEntry?.diff).toContain("+new");

		// When CONDUIT_ALLOW_SENSITIVE_FILES=1, plaintext is allowed
		process.env["CONDUIT_ALLOW_SENSITIVE_FILES"] = "1";
		await handleGetVcsDiff(deps, "c1", {
			mode: "session",
			sessionId: "ses_main",
		});
		const unredacted = sent.at(-1)?.msg as {
			diffs: Array<{ path: string; diff: string }>;
		};
		expect(
			unredacted.diffs.find((d) => d.path === ".env.production")?.diff,
		).toContain("super-secret-value");
	});
});

describe("Payload validation & per-relay isolation (C3, M9, L4)", () => {
	it("strictly validates permission_response fields and optional allowSecretsOnce booleans", () => {
		expect(
			validatePayload("permission_response", {
				requestId: "p1",
				decision: "allow",
				overrideReadOnly: true,
				persistScope: "pattern",
				persistPattern: "git status*",
			}),
		).toBeNull();

		expect(
			validatePayload("permission_response", {
				requestId: "p1",
				decision: "allow",
				overrideReadOnly: "true",
			}),
		).toContain("overrideReadOnly");

		expect(
			validatePayload("permission_response", {
				requestId: "p1",
				decision: "allow",
				persistScope: "bogus",
			}),
		).toContain("persistScope");

		expect(
			validatePayload("permission_response", {
				requestId: "p1",
				decision: "allow",
				persistPattern: "   ",
			}),
		).toContain("persistPattern");

		expect(
			validatePayload("permission_response", {
				requestId: "p1",
				decision: "allow",
				persistPattern: "a".repeat(600),
			}),
		).toContain("persistPattern");

		// allowSecretsOnce accepted as boolean, rejected as non-boolean
		expect(
			validatePayload("message", { text: "hi", allowSecretsOnce: true }),
		).toBeNull();
		expect(
			validatePayload("message", { text: "hi", allowSecretsOnce: "yes" }),
		).toContain("allowSecretsOnce");
		expect(
			validatePayload("run_command", { name: "test", allowSecretsOnce: true }),
		).toBeNull();
		expect(
			validatePayload("ask_user_response", {
				toolId: "q1",
				answers: {},
				allowSecretsOnce: false,
			}),
		).toBeNull();
		expect(
			validatePayload("set_system_prompt", {
				text: "sys",
				allowSecretsOnce: "nope",
			}),
		).toContain("allowSecretsOnce");

		// v2 message researchId + researchSourceIndices validation
		expect(
			validatePayload("message", {
				text: "summarize docs",
				researchId: "search-123",
				researchSourceIndices: [0, 2, 4],
			}),
		).toBeNull();
		expect(
			validatePayload("message", {
				text: "summarize docs",
				researchId: "   ",
			}),
		).toContain("researchId");
		expect(
			validatePayload("message", {
				text: "summarize docs",
				researchSourceIndices: [0, 5],
			}),
		).toContain("researchSourceIndices");
		expect(
			validatePayload("message", {
				text: "summarize docs",
				researchSourceIndices: [1, 1],
			}),
		).toContain("duplicate");
		expect(
			validatePayload("message", {
				text: "summarize docs",
				researchSourceIndices: [-1],
			}),
		).toContain("researchSourceIndices");
	});

	it("isolates inputDrafts per relay and clears drafts + reaps persistent PTYs on handleDeleteSession", async () => {
		const draftsA = new Map<string, string>();
		const draftsB = new Map<string, string>();
		const { deps: depsA, broadcast } = createMockHandlerDeps({
			inputDrafts: draftsA,
		});
		const { deps: depsB } = createMockHandlerDeps({ inputDrafts: draftsB });

		await handleInputSync(depsA, "c1", {
			text: "relay-A draft",
			sessionId: "ses_shared",
		});
		await handleInputSync(depsB, "c2", {
			text: "relay-B draft",
			sessionId: "ses_other_only",
		});
		expect(getSessionInputDraft("ses_shared", draftsA)).toBe("relay-A draft");
		expect(getSessionInputDraft("ses_shared", draftsB)).toBe("");
		expect(getSessionInputDraft("ses_other_only", draftsA)).toBe("");

		vi.mocked(depsA.client.listSessionTerminals).mockResolvedValue([
			{
				id: "pty_orphan_1",
				title: "Term",
				command: "bash",
				args: [],
				cwd: "/tmp",
				status: "running",
				pid: 99,
				sessionID: "ses_shared",
				foregroundProcess: null,
				size: { cols: 80, rows: 24 },
				output: { head: 0, tail: 0 },
			},
		]);

		await handleDeleteSession(depsA, "c1", { sessionId: "ses_shared" });

		expect(getSessionInputDraft("ses_shared", draftsA)).toBe("");
		expect(depsA.ptyManager.closeSession).toHaveBeenCalledWith("pty_orphan_1");
		expect(depsA.client.deletePersistentPty).toHaveBeenCalledWith(
			"pty_orphan_1",
		);
		expect(broadcast).toContainEqual({
			type: "pty_deleted",
			ptyId: "pty_orphan_1",
		});
	});
});
