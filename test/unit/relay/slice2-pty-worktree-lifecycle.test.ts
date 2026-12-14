// ─── Slice 2: PTY Viewer Scoping, 16ms Coalescing, Backpressure, Dedup & Worktree Rollback ───

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createDaemonRequestRouter,
	rollbackCodeWorktree,
} from "../../../src/lib/daemon/daemon-bootstrap.js";
import { ServiceRegistry } from "../../../src/lib/daemon/service-registry.js";
import { createCodeWorktree } from "../../../src/lib/daemon/workstation-git.js";
import { createSilentLogger } from "../../../src/lib/logger.js";
import {
	connectPtyUpstream,
	PTY_OUTPUT_COALESCE_MS,
	type PtyUpstreamDeps,
} from "../../../src/lib/relay/pty-upstream.js";
import { WebSocketHandler } from "../../../src/lib/server/ws-handler.js";
import type { RelayMessage } from "../../../src/lib/shared-types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

type Listener = (...args: unknown[]) => void;

class FakeUpstreamWebSocket {
	static instances: FakeUpstreamWebSocket[] = [];
	url: string;
	readyState = 1;
	listeners = new Map<string, Listener[]>();

	constructor(url: string) {
		this.url = url;
		FakeUpstreamWebSocket.instances.push(this);
	}

	on(event: string, fn: Listener): this {
		const list = this.listeners.get(event) ?? [];
		list.push(fn);
		this.listeners.set(event, list);
		return this;
	}

	send(): void {}
	close(): void {
		this.readyState = 3;
	}
	terminate(): void {
		this.readyState = 3;
	}
	emit(event: string, ...args: unknown[]): void {
		for (const fn of this.listeners.get(event) ?? []) fn(...args);
	}
}

afterEach(() => {
	FakeUpstreamWebSocket.instances = [];
	vi.useRealTimers();
	vi.unstubAllGlobals();
	while (tempDirs.length > 0) {
		const d = tempDirs.pop();
		if (d) rmSync(d, { recursive: true, force: true });
	}
});

describe("WebSocketHandler PTY viewer scoping & bufferedAmount backpressure (H8)", () => {
	it("delivers pty_output only to subscribed clients and drops frames on slow sockets with a single resync notice", () => {
		const registry = new ServiceRegistry();
		const wsHandler = new WebSocketHandler(registry, null);

		const fastSent: string[] = [];
		const slowSent: string[] = [];
		const unsubSent: string[] = [];

		const fastConn = {
			readyState: 1,
			bufferedAmount: 0,
			send: vi.fn((d: string) => fastSent.push(d)),
			close: vi.fn(),
		};
		const slowConn = {
			readyState: 1,
			bufferedAmount: 5 * 1024 * 1024, // 5 MiB > 4 MiB high-water mark
			send: vi.fn((d: string) => slowSent.push(d)),
			close: vi.fn(),
		};
		const unsubConn = {
			readyState: 1,
			bufferedAmount: 0,
			send: vi.fn((d: string) => unsubSent.push(d)),
			close: vi.fn(),
		};

		// Inject connected sockets into the handler's internal client map for isolated unit testing
		const clients = (wsHandler as unknown as { clients: Map<string, unknown> })
			.clients;
		clients.set("c_fast", fastConn);
		clients.set("c_slow", slowConn);
		clients.set("c_unsub", unsubConn);

		wsHandler.subscribePty("c_fast", "pty_1");
		wsHandler.subscribePty("c_slow", "pty_1");

		const msg1: RelayMessage = {
			type: "pty_output",
			ptyId: "pty_1",
			data: "chunk-1",
		};
		const msg2: RelayMessage = {
			type: "pty_output",
			ptyId: "pty_1",
			data: "chunk-2",
		};
		wsHandler.sendToPtySubscribers("pty_1", msg1);
		wsHandler.sendToPtySubscribers("pty_1", msg2);

		// Unsubscribed tab received zero PTY traffic
		expect(unsubSent).toHaveLength(0);

		// Fast viewer received both chunks
		expect(fastSent.map((s) => JSON.parse(s))).toEqual([msg1, msg2]);

		// Slow viewer dropped both pty_output chunks and received ONE resync notice
		expect(slowSent).toHaveLength(1);
		expect(JSON.parse(slowSent[0] ?? "{}")).toMatchObject({
			type: "error",
			code: "PTY_BACKPRESSURE",
			details: { ptyId: "pty_1" },
		});

		// Once slow socket drains below low-water mark, delivery resumes
		slowConn.bufferedAmount = 0;
		const msg3: RelayMessage = {
			type: "pty_output",
			ptyId: "pty_1",
			data: "chunk-3",
		};
		wsHandler.sendToPtySubscribers("pty_1", msg3);
		expect(JSON.parse(slowSent.at(-1) ?? "{}")).toEqual(msg3);

		wsHandler.close();
	});
});

describe("connectPtyUpstream 16ms coalescing & concurrent dedup (H8, M9)", () => {
	it("coalesces rapid pty_output chunks into a single frame per ~16ms tick and routes via sendToPtySubscribers", async () => {
		vi.useFakeTimers();
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) }),
		);

		const delivered: Array<{ ptyId: string; msg: RelayMessage }> = [];
		const deps: PtyUpstreamDeps = {
			ptyManager: {
				registerSession: vi.fn(),
				setAttachmentID: vi.fn(),
				closeSession: vi.fn(),
				appendScrollback: vi.fn(),
				markExited: vi.fn(),
				hasSession: vi.fn().mockReturnValue(true),
			},
			wsHandler: {
				broadcast: vi.fn(),
				sendToPtySubscribers: vi.fn((ptyId, msg) =>
					delivered.push({ ptyId, msg }),
				),
			},
			client: {
				getAuthHeaders: () => ({}),
				getApiBaseUrl: () => "http://127.0.0.1:4096/api",
			},
			opencodeUrl: "http://127.0.0.1:4096",
			log: createSilentLogger(),
			WebSocketClass:
				FakeUpstreamWebSocket as unknown as PtyUpstreamDeps["WebSocketClass"],
		};

		const connectPromise = connectPtyUpstream(deps, "pty_coalesce", {
			cursor: 0,
		});
		await Promise.resolve();
		await Promise.resolve();
		const ws = FakeUpstreamWebSocket.instances[0];
		expect(ws).toBeDefined();
		ws?.emit(
			"message",
			Buffer.from(
				'{"type":"attached","attachmentID":"att_1","inputProtocol":1}',
			),
		);
		await connectPromise;

		ws?.emit("message", Buffer.from("foo"));
		ws?.emit("message", Buffer.from("bar"));
		ws?.emit("message", Buffer.from("baz"));

		// Not yet flushed before 16ms tick
		expect(delivered).toHaveLength(0);

		await vi.advanceTimersByTimeAsync(PTY_OUTPUT_COALESCE_MS);
		expect(delivered).toEqual([
			{
				ptyId: "pty_coalesce",
				msg: { type: "pty_output", ptyId: "pty_coalesce", data: "foobarbaz" },
			},
		]);
		expect(deps.wsHandler.broadcast).not.toHaveBeenCalled();
	});

	it("deduplicates concurrent in-flight connectPtyUpstream calls for the same ptyId", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) }),
		);

		const deps: PtyUpstreamDeps = {
			ptyManager: {
				registerSession: vi.fn(),
				setAttachmentID: vi.fn(),
				closeSession: vi.fn(),
				appendScrollback: vi.fn(),
				markExited: vi.fn(),
				hasSession: vi.fn().mockReturnValue(true),
			},
			wsHandler: { broadcast: vi.fn() },
			client: {
				getAuthHeaders: () => ({}),
				getApiBaseUrl: () => "http://127.0.0.1:4096/api",
			},
			opencodeUrl: "http://127.0.0.1:4096",
			log: createSilentLogger(),
			WebSocketClass:
				FakeUpstreamWebSocket as unknown as PtyUpstreamDeps["WebSocketClass"],
		};

		const p1 = connectPtyUpstream(deps, "pty_dedup", { cursor: 0 });
		const p2 = connectPtyUpstream(deps, "pty_dedup", { cursor: 0 });
		expect(p1).toBe(p2);

		await Promise.resolve();
		await Promise.resolve();

		expect(FakeUpstreamWebSocket.instances).toHaveLength(1);
		FakeUpstreamWebSocket.instances[0]?.emit(
			"message",
			Buffer.from('{"type":"attached","attachmentID":"a1"}'),
		);
		await Promise.all([p1, p2]);
	});
});

describe("Worktree rollback on addProject failure (M9)", () => {
	function initRepo(): { root: string; repoDir: string; worktreeRoot: string } {
		const root = makeTempDir("conduit-wt-rollback-");
		const repoDir = join(root, "repo");
		const worktreeRoot = join(root, "worktrees");
		execFileSync("git", ["init", "-b", "main", repoDir]);
		execFileSync("git", ["-C", repoDir, "config", "user.email", "t@t.local"]);
		execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);
		writeFileSync(join(repoDir, "README.md"), "hello\n");
		execFileSync("git", ["-C", repoDir, "add", "README.md"]);
		execFileSync("git", ["-C", repoDir, "commit", "-m", "init"]);
		return { root, repoDir, worktreeRoot };
	}

	it("rollbackCodeWorktree removes worktree dir, metadata json, and created branch", async () => {
		const { repoDir, worktreeRoot } = initRepo();
		const wt = await createCodeWorktree(repoDir, worktreeRoot);
		expect(existsSync(wt.directory)).toBe(true);

		await rollbackCodeWorktree(repoDir, worktreeRoot, wt);

		expect(existsSync(wt.directory)).toBe(false);
		const branches = execFileSync("git", ["-C", repoDir, "branch", "--list"], {
			encoding: "utf8",
		});
		expect(branches).not.toContain(wt.branch);
	});

	it("rolls back newly created worktree and branch when addProject throws inside createDaemonRequestRouter", async () => {
		const { root, repoDir } = initRepo();
		const configDir = join(root, "cfg");
		const worktreeRoot = join(configDir, "worktrees");

		let createdDir = "";
		const router = createDaemonRequestRouter({
			chat: undefined,
			auth: {
				hasPin: () => false,
				validateCookie: () => true,
			} as unknown as Parameters<typeof createDaemonRequestRouter>[0]["auth"],
			staticDir: root,
			configDir,
			registry: {
				allProjects: () => [],
				get: (slug: string) =>
					slug === "repo"
						? {
								status: "ready",
								project: {
									slug: "repo",
									directory: repoDir,
									title: "Repo",
								},
							}
						: undefined,
			} as unknown as Parameters<
				typeof createDaemonRequestRouter
			>[0]["registry"],
			persistedSessionCounts: new Map(),
			port: 0,
			tlsEnabled: false,
			pushManager: null,
			tlsCerts: null,
			hasPin: () => false,
			getStatus: () => ({}) as never,
			addProject: async (dir: string) => {
				createdDir = dir;
				throw new Error("Simulated addProject failure");
			},
			removeProject: async () => undefined,
		});

		const createWorktree = (
			router as unknown as {
				createWorktree: (slug: string) => Promise<unknown>;
			}
		).createWorktree;

		await expect(createWorktree("repo")).rejects.toThrow(
			"Simulated addProject failure",
		);
		expect(createdDir).not.toBe("");
		expect(existsSync(createdDir)).toBe(false);
		expect(existsSync(`${createdDir}.json`)).toBe(false);

		const branches = execFileSync("git", ["-C", repoDir, "branch", "--list"], {
			encoding: "utf8",
		});
		expect(branches).not.toContain("conduit/task-");
		expect(existsSync(worktreeRoot)).toBe(true);
	});
});
