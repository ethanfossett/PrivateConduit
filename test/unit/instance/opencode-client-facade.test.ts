import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	type MockInstance,
	vi,
} from "vitest";
import { ENV } from "../../../src/lib/env.js";
import { OpenCodeApiError } from "../../../src/lib/errors.js";
import {
	MAX_FILE_READ_BYTES,
	MAX_INJECTED_SYSTEM_PROMPTS,
	mapMessages,
	OpenCodeClient,
} from "../../../src/lib/instance/opencode-client.js";
import * as discovery from "../../../src/lib/instance/opencode-discovery.js";
import * as filesVcs from "../../../src/lib/instance/opencode-files-vcs.js";
import * as integrations from "../../../src/lib/instance/opencode-integrations.js";
import * as pty from "../../../src/lib/instance/opencode-pty.js";
import * as sessions from "../../../src/lib/instance/opencode-sessions.js";
import {
	API_PREFIX,
	buildClientHeaders,
	enc,
	isBinaryBuffer,
} from "../../../src/lib/instance/opencode-transport.js";
import {
	formatFormAnswer,
	mapSession,
	unwrapData,
	unwrapList,
} from "../../../src/lib/instance/opencode-v2-mappers.js";

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

describe("OpenCodeClient facade & decomposed sub-modules", () => {
	let fetchSpy: MockInstance<typeof fetch>;

	beforeEach(() => {
		fetchSpy = vi.spyOn(globalThis, "fetch");
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe("prototype method surface & spy compatibility", () => {
		it("exposes all facade methods on OpenCodeClient.prototype (no arrow properties)", () => {
			const expectedPrototypeMethods = [
				"getHealth",
				"getVcs",
				"listVcsBranches",
				"getVcsDiff",
				"listSessions",
				"listSessionsPage",
				"getSession",
				"createSession",
				"deleteSession",
				"updateSession",
				"getSessionStatuses",
				"getMessages",
				"getMessage",
				"getMessagesPage",
				"switchModel",
				"switchAgent",
				"sendMessageAsync",
				"abortSession",
				"listPendingPermissions",
				"replyPermission",
				"listSavedPermissions",
				"deleteSavedPermission",
				"getSessionPermissions",
				"updateSessionPermissions",
				"addSessionPermission",
				"listPendingQuestions",
				"replyQuestion",
				"rejectQuestion",
				"listAgents",
				"listProviders",
				"listCommands",
				"listSkills",
				"activateSkill",
				"listProjects",
				"forkSession",
				"revertSession",
				"commitRevert",
				"clearRevert",
				"runCommand",
				"summarizeSession",
				"listSessionInbox",
				"cancelInboxItem",
				"updateInboxItem",
				"moveSession",
				"getSessionDiff",
				"listSessionTerminals",
				"createSessionTerminal",
				"getPersistentPty",
				"updatePersistentPty",
				"deletePersistentPty",
				"getPersistentPtySnapshot",
				"readSessionTerminal",
				"listPtys",
				"createPty",
				"deletePty",
				"resizePty",
				"listDirectory",
				"getFileContent",
				"getFileStatus",
				"writeFile",
				"getConfig",
				"hasConfiguredProvider",
				"generateText",
				"getServerInfo",
				"reloadConfig",
				"listReferences",
				"listMcpServers",
				"listMcpResources",
				"addMcpServer",
				"removeMcpServer",
				"connectMcpServer",
				"disconnectMcpServer",
				"listCredentials",
				"createCredential",
				"updateCredential",
				"deleteCredential",
				"activateCredential",
				"listIntegrations",
				"getIntegration",
				"integrationConnectKey",
				"integrationConnectOAuth",
				"integrationOAuthStatus",
				"integrationOAuthComplete",
				"integrationCancelOAuth",
				"integrationConnectCommand",
				"integrationCommandStatus",
				"integrationCancelCommand",
				"listPlugins",
				"checkPlugins",
				"updatePlugins",
				"getBaseUrl",
				"getApiBaseUrl",
				"getAuthHeaders",
			] as const;

			const client = new OpenCodeClient({ baseUrl: "http://127.0.0.1:4096" });
			for (const name of expectedPrototypeMethods) {
				expect(typeof OpenCodeClient.prototype[name]).toBe("function");
				expect(Object.hasOwn(client, name)).toBe(false);
			}
		});

		it("supports vi.spyOn(client, 'updatePersistentPty') cleanly", async () => {
			const client = new OpenCodeClient({ baseUrl: "http://127.0.0.1:4096" });
			const spy = vi.spyOn(client, "updatePersistentPty").mockResolvedValue({
				id: "pty_1",
				title: "shell",
				command: "/bin/sh",
				args: [],
				cwd: "/tmp",
				status: "running",
				pid: 1234,
				sessionID: "ses_1",
				foregroundProcess: null,
				size: { cols: 100, rows: 30 },
				output: { head: 0, tail: 0 },
			});

			const res = await client.updatePersistentPty("pty_1", {
				cols: 100,
				rows: 30,
			});
			expect(spy).toHaveBeenCalledWith("pty_1", { cols: 100, rows: 30 });
			expect(res.size).toEqual({ cols: 100, rows: 30 });
			expect(fetchSpy).not.toHaveBeenCalled();
		});

		it("routes intra-client calls (sendMessageAsync -> getSession/switchModel) through prototype methods", async () => {
			fetchSpy.mockResolvedValue(jsonResponse({ data: {} }));
			const client = new OpenCodeClient({ baseUrl: "http://127.0.0.1:4096" });
			const getSessionSpy = vi.spyOn(client, "getSession").mockResolvedValue({
				id: "ses_1",
				providerID: "anthropic",
				modelID: "claude-3",
				variant: "default",
			});
			const switchModelSpy = vi
				.spyOn(client, "switchModel")
				.mockResolvedValue(undefined);

			await client.sendMessageAsync("ses_1", {
				text: "hello",
				model: { providerID: "openai", modelID: "gpt-5" },
			});

			expect(getSessionSpy).toHaveBeenCalledWith("ses_1");
			expect(switchModelSpy).toHaveBeenCalledWith("ses_1", {
				providerID: "openai",
				modelID: "gpt-5",
				variant: "default",
			});
		});

		it("routes all domain sub-modules through vi.spyOn(globalThis, 'fetch')", async () => {
			fetchSpy.mockImplementation(async () => jsonResponse({ data: [] }));
			const client = new OpenCodeClient({
				baseUrl: "http://127.0.0.1:4096",
				retries: 0,
			});

			await client.listSessions();
			await client.listPtys();
			await client.listMcpServers();
			await client.listAgents();
			await client.listVcsBranches();

			const urls = fetchSpy.mock.calls.map((c: unknown[]) => String(c[0]));
			expect(urls).toEqual([
				"http://127.0.0.1:4096/api/session",
				"http://127.0.0.1:4096/api/pty",
				"http://127.0.0.1:4096/api/mcp",
				"http://127.0.0.1:4096/api/agent",
				"http://127.0.0.1:4096/api/vcs/branch",
			]);
		});
	});

	describe("decomposed sub-module helpers", () => {
		it("exports transport helpers and constants cleanly", () => {
			expect(API_PREFIX).toBe("/api");
			expect(MAX_FILE_READ_BYTES).toBe(1024 * 1024);
			expect(MAX_INJECTED_SYSTEM_PROMPTS).toBe(500);
			expect(enc("a/b c")).toBe("a%2Fb%20c");
			expect(isBinaryBuffer(new Uint8Array([]))).toBe(false);
			expect(isBinaryBuffer(new TextEncoder().encode("hello\tworld\n"))).toBe(
				false,
			);
			expect(isBinaryBuffer(new Uint8Array([65, 0, 66]))).toBe(true);
		});

		it("maps v2 envelopes, sessions, messages, and form answers via opencode-v2-mappers", () => {
			expect(unwrapData({ data: { id: "1" } })).toEqual({ id: "1" });
			expect(unwrapList({ location: {}, data: [1, 2] })).toEqual([1, 2]);
			expect(
				mapSession({
					id: "ses_1",
					projectID: "proj_1",
					title: "Test",
					time: { created: 100, updated: 200 },
				}),
			).toMatchObject({ id: "ses_1", projectID: "proj_1", title: "Test" });

			const mapped = mapMessages(
				[
					{
						id: "m2",
						type: "assistant",
						content: [{ type: "text", text: "b" }],
					},
					{ id: "m1", type: "user", text: "a" },
				],
				"ses_1",
			);
			expect(mapped.map((m) => m.id)).toEqual(["m1", "m2"]);

			expect(
				formatFormAnswer(
					{
						fields: [
							{ key: "confirm", type: "boolean" },
							{ key: "count", type: "integer" },
						],
					},
					[["Yes"], ["42.9"]],
				),
			).toEqual({ confirm: true, count: 42 });
		});

		it("exports expected functions from each domain sub-module", () => {
			expect(typeof sessions.listSessionsPage).toBe("function");
			expect(typeof sessions.recordInjectedSystemPrompt).toBe("function");
			expect(typeof filesVcs.getFileContent).toBe("function");
			expect(typeof filesVcs.writeFile).toBe("function");
			expect(typeof pty.updatePersistentPty).toBe("function");
			expect(typeof integrations.listMcpServers).toBe("function");
			expect(typeof discovery.listProviders).toBe("function");
		});
	});

	describe("Track 1 security guards", () => {
		let tmpDir: string;

		beforeEach(() => {
			tmpDir = mkdtempSync(join(tmpdir(), "opencode-facade-test-"));
			writeFileSync(join(tmpDir, "hello.txt"), "hello world", "utf-8");
		});

		afterEach(() => {
			rmSync(tmpDir, { recursive: true, force: true });
		});

		it("enforces path containment on listDirectory, getFileContent, and writeFile", async () => {
			const client = new OpenCodeClient({
				baseUrl: "http://127.0.0.1:4096",
				directory: tmpDir,
			});

			await expect(client.listDirectory("../../etc")).rejects.toThrow(
				OpenCodeApiError,
			);
			await expect(client.getFileContent("../../etc/passwd")).rejects.toThrow(
				OpenCodeApiError,
			);
			await expect(
				client.writeFile("../../escape.txt", "nope"),
			).rejects.toThrow(OpenCodeApiError);
			await expect(client.getFileContent("bad\0path")).rejects.toThrow(
				OpenCodeApiError,
			);
			expect(fetchSpy).not.toHaveBeenCalled();
		});

		it("enforces 1 MiB cap and binary detection in getFileContent", async () => {
			const client = new OpenCodeClient({
				baseUrl: "http://127.0.0.1:4096",
				directory: tmpDir,
			});

			// Declared Content-Length > 1 MiB -> 413
			fetchSpy.mockResolvedValueOnce(
				new Response("x", {
					status: 200,
					headers: { "content-length": String(MAX_FILE_READ_BYTES + 1) },
				}),
			);
			await expect(client.getFileContent("hello.txt")).rejects.toMatchObject({
				responseStatus: 413,
			});

			// Binary payload -> { content: "", binary: true }
			fetchSpy.mockResolvedValueOnce(
				new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]), {
					status: 200,
				}),
			);
			await expect(client.getFileContent("hello.txt")).resolves.toEqual({
				content: "",
				binary: true,
			});
		});

		it("restricts env Basic auth password to loopback URLs while honoring explicit options.auth", () => {
			const mutableEnv = ENV as { opencodePassword: string | undefined };
			const prev = mutableEnv.opencodePassword;
			mutableEnv.opencodePassword = "host-secret";
			try {
				const loopbackHeaders = buildClientHeaders("http://127.0.0.1:4096", {});
				expect(loopbackHeaders["Authorization"]).toMatch(/^Basic /);

				const remoteHeaders = buildClientHeaders(
					"https://remote.example.com",
					{},
				);
				expect(remoteHeaders["Authorization"]).toBeUndefined();

				const explicitRemoteHeaders = buildClientHeaders(
					"https://remote.example.com",
					{ auth: { username: "u", password: "p" } },
				);
				expect(explicitRemoteHeaders["Authorization"]).toBe(
					`Basic ${Buffer.from("u:p").toString("base64")}`,
				);
			} finally {
				mutableEnv.opencodePassword = prev;
			}
		});
	});

	describe("Track 2 LRU & AbortSignal timeout guards", () => {
		it("bounds injectedSystemPrompts to MAX_INJECTED_SYSTEM_PROMPTS with LRU eviction", async () => {
			fetchSpy.mockImplementation(async () => jsonResponse({ data: {} }));
			const client = new OpenCodeClient({
				baseUrl: "http://127.0.0.1:4096",
				retries: 0,
			});

			// Seed MAX + 2 sessions; refresh ses_0 before overflow so ses_1 is evicted instead
			await client.sendMessageAsync("ses_0", { text: "hi", system: "sys-0" });
			for (let i = 1; i < MAX_INJECTED_SYSTEM_PROMPTS; i++) {
				await client.sendMessageAsync(`ses_${i}`, {
					text: "hi",
					system: `sys-${i}`,
				});
			}
			// Touch ses_0 so it becomes MRU (should NOT re-inject synthetic)
			const callsBeforeTouch = fetchSpy.mock.calls.length;
			await client.sendMessageAsync("ses_0", { text: "hi", system: "sys-0" });
			expect(fetchSpy.mock.calls.length - callsBeforeTouch).toBe(1); // prompt only

			// Add one more session -> evicts ses_1 (oldest), keeps ses_0
			await client.sendMessageAsync("ses_overflow", {
				text: "hi",
				system: "sys-overflow",
			});

			// ses_0 is still cached -> 1 call (prompt only)
			const callsBeforeSes0 = fetchSpy.mock.calls.length;
			await client.sendMessageAsync("ses_0", { text: "hi", system: "sys-0" });
			expect(fetchSpy.mock.calls.length - callsBeforeSes0).toBe(1);

			// ses_1 was evicted -> 2 calls (synthetic + prompt)
			const callsBeforeSes1 = fetchSpy.mock.calls.length;
			await client.sendMessageAsync("ses_1", { text: "hi", system: "sys-1" });
			expect(fetchSpy.mock.calls.length - callsBeforeSes1).toBe(2);
		});

		it("routes AbortSignal timeout on request, getFileContent, and writeFile", async () => {
			const tmpDir = mkdtempSync(join(tmpdir(), "opencode-signal-test-"));
			writeFileSync(join(tmpDir, "a.txt"), "abc", "utf-8");
			try {
				fetchSpy.mockImplementation(
					async () =>
						new Response(JSON.stringify({ data: { path: "a.txt" } }), {
							status: 200,
							headers: { "content-type": "application/json" },
						}),
				);
				const client = new OpenCodeClient({
					baseUrl: "http://127.0.0.1:4096",
					directory: tmpDir,
					timeout: 5000,
					retries: 0,
				});

				await client.getFileContent("a.txt");
				await client.writeFile("b.txt", "hello");
				await client.getServerInfo();

				expect(fetchSpy).toHaveBeenCalledTimes(3);
				for (const call of fetchSpy.mock.calls) {
					const init = call[1] as RequestInit | undefined;
					expect(init?.signal).toBeInstanceOf(AbortSignal);
				}
			} finally {
				rmSync(tmpDir, { recursive: true, force: true });
			}
		});
	});
});
