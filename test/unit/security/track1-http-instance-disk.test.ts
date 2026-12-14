import { EventEmitter } from "node:events";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import {
	createServer,
	request as httpRequest,
	type IncomingMessage,
	type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthManager } from "../../../src/lib/auth.js";
import { ensureCerts, type TlsFs } from "../../../src/lib/cli/tls.js";
import {
	saveDaemonConfig,
	syncRecentProjects,
	writeCrashInfo,
} from "../../../src/lib/daemon/config-persistence.js";
import {
	closeIPCServer,
	closeOnboardingServer,
	type DaemonLifecycleContext,
	sanitizeRedirectHost,
	sanitizeRedirectPath,
	startIPCServer,
	startOnboardingServer,
} from "../../../src/lib/daemon/daemon-lifecycle.js";
import { saveForkMetadata } from "../../../src/lib/daemon/fork-metadata.js";
import { writePidFile } from "../../../src/lib/daemon/pid-manager.js";
import { ServiceRegistry } from "../../../src/lib/daemon/service-registry.js";
import {
	isVersionCheckEnabled,
	VersionChecker,
} from "../../../src/lib/daemon/version-check.js";
import { handleInstanceAdd } from "../../../src/lib/handlers/instance.js";
import type { HandlerDeps } from "../../../src/lib/handlers/types.js";
import {
	buildScrubbedSpawnEnv,
	InstanceManager,
	isLoopbackHostname,
	isLoopbackUrl,
	sanitizeInstanceForClient,
	validateInstanceEnv,
	validateInstanceUrl,
} from "../../../src/lib/instance/instance-manager.js";
import { createSilentLogger } from "../../../src/lib/logger.js";
import { saveRelaySettings } from "../../../src/lib/relay/relay-settings.js";
import { RequestRouter } from "../../../src/lib/server/http-router.js";
import {
	BodyTooLargeError,
	readBody,
} from "../../../src/lib/server/http-utils.js";
import {
	type DnsLookupFn,
	isPrivateOrReservedIp,
	PushNotificationManager,
	validatePushEndpoint,
	type WebPushModule,
} from "../../../src/lib/server/push.js";
import { createMockHandlerDeps } from "../../helpers/mock-factories.js";

function modeOf(path: string): number {
	return statSync(path).mode & 0o777;
}

describe("Track 1 Security — Instance Management Hardening", () => {
	describe("validateInstanceEnv", () => {
		it("accepts clean plain env objects", () => {
			const result = validateInstanceEnv({
				ANTHROPIC_API_KEY: "sk-ant-123",
				CUSTOM_FLAG_1: "true",
				_INTERNAL: "ok",
			});
			expect(result).toEqual({
				ANTHROPIC_API_KEY: "sk-ant-123",
				CUSTOM_FLAG_1: "true",
				_INTERNAL: "ok",
			});
		});

		it("rejects non-plain objects, invalid keys, non-strings, and NUL values", () => {
			expect(() =>
				validateInstanceEnv(null as unknown as Record<string, string>),
			).toThrow(/plain object/i);
			expect(() =>
				validateInstanceEnv([] as unknown as Record<string, string>),
			).toThrow(/plain object/i);
			expect(() =>
				validateInstanceEnv(new Date() as unknown as Record<string, string>),
			).toThrow(/plain object/i);
			expect(() => validateInstanceEnv({ "": "x" })).toThrow(/invalid/i);
			expect(() => validateInstanceEnv({ "1BAD": "x" })).toThrow(/invalid/i);
			expect(() => validateInstanceEnv({ "BAD-KEY": "x" })).toThrow(/invalid/i);
			expect(() =>
				validateInstanceEnv({ OK_KEY: 123 as unknown as string }),
			).toThrow(/string/i);
			expect(() => validateInstanceEnv({ OK_KEY: "abc\0def" })).toThrow(/NUL/i);
		});

		it("blocks dangerous prefixes case-insensitively", () => {
			const blocked = [
				"LD_PRELOAD",
				"ld_library_path",
				"DYLD_INSERT_LIBRARIES",
				"OPENCODE_CONFIG",
				"OPENCODE_CONFIG_DIR",
				"SSL_CERT_FILE",
				"ssl_cert_dir",
				"CONDUIT_PIN",
				"conduit_secret",
			];
			for (const key of blocked) {
				expect(() => validateInstanceEnv({ [key]: "evil" })).toThrow(
					new RegExp(key, "i"),
				);
			}
		});

		it("blocks dangerous exact keys case-insensitively", () => {
			const blocked = [
				"NODE_OPTIONS",
				"node_extra_ca_certs",
				"NODE_TLS_REJECT_UNAUTHORIZED",
				"PATH",
				"SHELL",
				"ENV",
				"BASH_ENV",
				"CDPATH",
				"IFS",
				"HOME",
				"USER",
				"LOGNAME",
				"XDG_CONFIG_HOME",
				"XDG_DATA_HOME",
				"HTTP_PROXY",
				"HTTPS_PROXY",
				"ALL_PROXY",
				"NO_PROXY",
				"GIT_SSH_COMMAND",
				"GIT_EXEC_PATH",
				"GIT_TEMPLATE_DIR",
				"GIT_CONFIG_GLOBAL",
				"GIT_CONFIG_SYSTEM",
				"EDITOR",
				"VISUAL",
				"PAGER",
				"PROMPT_COMMAND",
				"ZDOTDIR",
				"PYTHONPATH",
				"PYTHONSTARTUP",
				"PERL5OPT",
				"RUBYOPT",
			];
			for (const key of blocked) {
				expect(() => validateInstanceEnv({ [key]: "evil" })).toThrow(
					new RegExp(key, "i"),
				);
			}
		});
	});

	describe("isLoopbackHostname / isLoopbackUrl / validateInstanceUrl", () => {
		it("recognizes loopback hostnames and URLs", () => {
			expect(isLoopbackHostname("localhost")).toBe(true);
			expect(isLoopbackHostname("127.0.0.1")).toBe(true);
			expect(isLoopbackHostname("127.12.34.56")).toBe(true);
			expect(isLoopbackHostname("::1")).toBe(true);
			expect(isLoopbackHostname("[::1]")).toBe(true);

			expect(isLoopbackHostname("127.256.0.1")).toBe(false);
			expect(isLoopbackHostname("10.0.0.1")).toBe(false);
			expect(isLoopbackHostname("169.254.169.254")).toBe(false);
			expect(isLoopbackHostname("example.com")).toBe(false);

			expect(isLoopbackUrl("http://127.0.0.1:4096")).toBe(true);
			expect(isLoopbackUrl("https://[::1]:4096")).toBe(true);
			expect(isLoopbackUrl("ftp://127.0.0.1:21")).toBe(false);
			expect(isLoopbackUrl("http://example.com:4096")).toBe(false);
		});

		it("enforces protocol, no credentials, no metadata IPs, and loopback by default", () => {
			expect(validateInstanceUrl("http://127.0.0.1:4096", {})).toBe(
				"http://127.0.0.1:4096",
			);
			expect(validateInstanceUrl("http://localhost:4096", {})).toBe(
				"http://localhost:4096",
			);
			expect(validateInstanceUrl("http://[::1]:4096", {})).toBe(
				"http://[::1]:4096",
			);

			expect(() => validateInstanceUrl("not-a-url", {})).toThrow(
				/invalid url/i,
			);
			expect(() => validateInstanceUrl("file:///etc/passwd", {})).toThrow(
				/protocol/i,
			);
			expect(() =>
				validateInstanceUrl("http://user:pass@127.0.0.1:4096", {}),
			).toThrow(/credentials/i);
			expect(() =>
				validateInstanceUrl("https://remote.example:4096", {}),
			).toThrow(/CONDUIT_ALLOW_REMOTE_INSTANCES/i);

			// Remote allowed ONLY with explicit env opt-in
			expect(
				validateInstanceUrl("https://remote.example:4096", {
					CONDUIT_ALLOW_REMOTE_INSTANCES: "1",
				}),
			).toBe("https://remote.example:4096");

			// Cloud metadata IPs blocked even with CONDUIT_ALLOW_REMOTE_INSTANCES=1
			const allowRemote = { CONDUIT_ALLOW_REMOTE_INSTANCES: "1" };
			expect(() =>
				validateInstanceUrl("http://169.254.169.254/latest", allowRemote),
			).toThrow(/metadata/i);
			expect(() =>
				validateInstanceUrl("http://169.254.170.2/v2", allowRemote),
			).toThrow(/metadata/i);
			expect(() =>
				validateInstanceUrl("http://[fd00:ec2::254]/latest", allowRemote),
			).toThrow(/metadata/i);
		});
	});

	describe("sanitizeInstanceForClient, InstanceManager enforcement, and env scrubbing", () => {
		it("omits env values and exposes envKeys on client DTOs and WS broadcasts", async () => {
			const mgr = new InstanceManager(new ServiceRegistry());
			mgr.addInstance("dev", {
				name: "Dev",
				port: 4096,
				managed: true,
				env: { ANTHROPIC_API_KEY: "sk-secret-value", FOO: "bar" },
			});
			mgr.addInstance("plain", {
				name: "Plain",
				port: 4097,
				managed: true,
			});

			const sanitized = mgr.getSanitizedInstances();
			const devDto = sanitized.find((i) => i.id === "dev");
			const plainDto = sanitized.find((i) => i.id === "plain");
			expect(devDto).toBeDefined();
			expect("env" in (devDto ?? {})).toBe(false);
			expect(devDto?.envKeys).toEqual(["ANTHROPIC_API_KEY", "FOO"]);
			expect(plainDto?.envKeys).toBeUndefined();

			// Verify sanitizeInstanceForClient directly
			const raw = mgr.getInstance("dev");
			expect(raw?.env).toEqual({
				ANTHROPIC_API_KEY: "sk-secret-value",
				FOO: "bar",
			});
			const clean = sanitizeInstanceForClient(raw as NonNullable<typeof raw>);
			expect("env" in clean).toBe(false);
			expect(clean.envKeys).toEqual(["ANTHROPIC_API_KEY", "FOO"]);

			// Verify WS broadcastInstanceList never leaks env values
			const broadcasts: unknown[] = [];
			const deps: HandlerDeps = createMockHandlerDeps({
				wsHandler: {
					broadcast: (msg: unknown) => broadcasts.push(msg),
					sendTo: vi.fn(),
				} as unknown as HandlerDeps["wsHandler"],
				instanceMgmt: {
					getInstances: () => mgr.getInstances(),
					addInstance: (id, cfg) => mgr.addInstance(id, cfg),
					removeInstance: (id) => mgr.removeInstance(id),
					startInstance: (id) => mgr.startInstance(id),
					stopInstance: (id) => mgr.stopInstance(id),
					updateInstance: (id, u) => mgr.updateInstance(id, u),
					persistConfig: vi.fn(),
				},
				log: createSilentLogger(),
			});

			await handleInstanceAdd(deps, "c1", {
				name: "SecretInst",
				port: 4098,
				managed: true,
				env: { OPENAI_API_KEY: "sk-live-super-secret" },
			});
			expect(broadcasts).toHaveLength(1);
			const wire = JSON.stringify(broadcasts[0]);
			expect(wire).not.toContain("sk-live-super-secret");
			expect(wire).not.toContain("sk-secret-value");
			expect(wire).toContain("OPENAI_API_KEY");
		});

		it("rejects dangerous env in addInstance and updateInstance and remote URLs in addInstance", () => {
			const mgr = new InstanceManager(new ServiceRegistry());
			expect(() =>
				mgr.addInstance("bad-env", {
					name: "Bad",
					port: 4096,
					managed: true,
					env: { NODE_OPTIONS: "--require=/tmp/pwn.js" },
				}),
			).toThrow(/NODE_OPTIONS/);

			expect(() =>
				mgr.addInstance("remote", {
					name: "Remote",
					port: 4096,
					managed: false,
					url: "http://10.0.0.5:4096",
				}),
			).toThrow(/CONDUIT_ALLOW_REMOTE_INSTANCES/);

			mgr.addInstance("good", {
				name: "Good",
				port: 4096,
				managed: true,
			});
			expect(() =>
				mgr.updateInstance("good", {
					env: { LD_PRELOAD: "/tmp/evil.so" },
				}),
			).toThrow(/LD_PRELOAD/);
		});

		it("forwards only allowlisted base env vars and strips secrets/arbitrary host vars", () => {
			const scrubbed = buildScrubbedSpawnEnv(
				{
					PATH: "/usr/bin",
					HOME: "/home/tester",
					USER: "tester",
					LANG: "en_US.UTF-8",
					LC_ALL: "C.UTF-8",
					TERM: "xterm-256color",
					TMPDIR: "/tmp",
					SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
					CONDUIT_SANDBOX: "bwrap",
					CONDUIT_PIN: "123456",
					CONDUIT_PIN_HASH: "scrypt$abc",
					CONDUIT_CHAT_API_KEY: "chat-secret",
					NODECODE_API_KEY: "nodecode-secret",
					VAPID_PRIVATE_KEY: "vapid-secret",
					PRIVATECONDUIT_TOKEN: "pc-secret",
					AWS_SECRET_ACCESS_KEY: "aws-secret",
					ARBITRARY_HOST_VAR: "should-not-leak",
				},
				{ CUSTOM_KEY: "custom-val" },
			);

			expect(scrubbed["PATH"]).toBe("/usr/bin");
			expect(scrubbed["HOME"]).toBe("/home/tester");
			expect(scrubbed["USER"]).toBe("tester");
			expect(scrubbed["LANG"]).toBe("en_US.UTF-8");
			expect(scrubbed["LC_ALL"]).toBe("C.UTF-8");
			expect(scrubbed["TERM"]).toBe("xterm-256color");
			expect(scrubbed["TMPDIR"]).toBe("/tmp");
			expect(scrubbed["SSL_CERT_FILE"]).toBe(
				"/etc/ssl/certs/ca-certificates.crt",
			);
			expect(scrubbed["CONDUIT_SANDBOX"]).toBe("bwrap");
			expect(scrubbed["CUSTOM_KEY"]).toBe("custom-val");
			expect(scrubbed["ARBITRARY_HOST_VAR"]).toBeUndefined();
			expect(scrubbed["AWS_SECRET_ACCESS_KEY"]).toBeUndefined();
			expect(scrubbed["CONDUIT_PIN"]).toBeUndefined();
			expect(scrubbed["CONDUIT_PIN_HASH"]).toBeUndefined();
			expect(scrubbed["CONDUIT_CHAT_API_KEY"]).toBeUndefined();
			expect(scrubbed["NODECODE_API_KEY"]).toBeUndefined();
			expect(scrubbed["VAPID_PRIVATE_KEY"]).toBeUndefined();
			expect(scrubbed["PRIVATECONDUIT_TOKEN"]).toBeUndefined();
		});
	});
});

describe("Track 1 Security — Web Push SSRF & Privacy", () => {
	describe("isPrivateOrReservedIp", () => {
		it("detects private/reserved IPv4 and IPv6 addresses", () => {
			const privateIps = [
				"0.0.0.0",
				"10.0.0.1",
				"100.64.0.1",
				"100.127.255.254",
				"127.0.0.1",
				"169.254.169.254",
				"172.16.0.1",
				"172.31.255.255",
				"192.0.0.1",
				"192.168.1.1",
				"198.18.0.1",
				"198.19.255.255",
				"224.0.0.1",
				"240.0.0.1",
				"255.255.255.255",
				"::",
				"::1",
				"fc00::1",
				"fd00:ec2::254",
				"fe80::1",
				"ff02::1",
				"::ffff:127.0.0.1",
				"::ffff:7f00:1",
				"::ffff:169.254.169.254",
				"::ffff:a9fe:a9fe",
				"::ffff:10.0.0.1",
			];
			for (const ip of privateIps) {
				expect(isPrivateOrReservedIp(ip), `expected ${ip} to be private`).toBe(
					true,
				);
			}

			const publicIps = [
				"1.1.1.1",
				"8.8.8.8",
				"100.63.255.255",
				"100.128.0.1",
				"172.15.255.255",
				"172.32.0.1",
				"198.20.0.1",
				"2606:4700:4700::1111",
				"2001:4860:4860::8888",
				"::ffff:8.8.8.8",
			];
			for (const ip of publicIps) {
				expect(isPrivateOrReservedIp(ip), `expected ${ip} to be public`).toBe(
					false,
				);
			}
		});
	});

	describe("validatePushEndpoint", () => {
		const publicLookup: DnsLookupFn = async () => [
			{ address: "142.250.190.46", family: 4 },
		];

		it("accepts https public IP and hostname resolving to public IPs", async () => {
			expect(
				await validatePushEndpoint(
					"https://fcm.googleapis.com/fcm/send/abc",
					publicLookup,
				),
			).toEqual({ ok: true });
			expect(await validatePushEndpoint("https://8.8.8.8/push")).toEqual({
				ok: true,
			});
		});

		it("rejects non-https, credentials, local/internal hostnames, private IPs, and DNS failures", async () => {
			expect(
				(
					await validatePushEndpoint(
						"http://fcm.googleapis.com/x",
						publicLookup,
					)
				).ok,
			).toBe(false);
			expect(
				(await validatePushEndpoint("file:///etc/passwd", publicLookup)).ok,
			).toBe(false);
			expect(
				(
					await validatePushEndpoint(
						"https://user:pass@fcm.googleapis.com/x",
						publicLookup,
					)
				).ok,
			).toBe(false);
			expect(
				(await validatePushEndpoint("https://localhost/push", publicLookup)).ok,
			).toBe(false);
			expect(
				(await validatePushEndpoint("https://a.localhost/push", publicLookup))
					.ok,
			).toBe(false);
			expect(
				(await validatePushEndpoint("https://printer.local/push", publicLookup))
					.ok,
			).toBe(false);
			expect(
				(
					await validatePushEndpoint(
						"https://metadata.google.internal/push",
						publicLookup,
					)
				).ok,
			).toBe(false);
			expect((await validatePushEndpoint("https://127.0.0.1/push")).ok).toBe(
				false,
			);
			expect(
				(await validatePushEndpoint("https://169.254.169.254/latest")).ok,
			).toBe(false);
			expect((await validatePushEndpoint("https://[::1]/push")).ok).toBe(false);
			expect(
				(await validatePushEndpoint("https://[::ffff:127.0.0.1]/push")).ok,
			).toBe(false);

			// Fail closed on DNS error
			const failingLookup: DnsLookupFn = async () => {
				throw new Error("ENOTFOUND");
			};
			expect(
				(
					await validatePushEndpoint(
						"https://nonexistent.invalid/push",
						failingLookup,
					)
				).ok,
			).toBe(false);

			// Fail closed on empty DNS result
			const emptyLookup: DnsLookupFn = async () => [];
			expect(
				(await validatePushEndpoint("https://empty.example/push", emptyLookup))
					.ok,
			).toBe(false);

			// Fail closed if ANY resolved IP is private (dual-record rebinding defense)
			const mixedLookup: DnsLookupFn = async () => [
				{ address: "142.250.190.46", family: 4 },
				{ address: "10.0.0.1", family: 4 },
			];
			expect(
				(await validatePushEndpoint("https://rebind.example/push", mixedLookup))
					.ok,
			).toBe(false);
		});
	});

	describe("showDetails: false privacy, defense-in-depth, and route enforcement", () => {
		let tmpDir: string;

		beforeEach(() => {
			tmpDir = mkdtempSync(join(tmpdir(), "push-sec-test-"));
		});

		afterEach(() => {
			rmSync(tmpDir, { recursive: true, force: true });
		});

		it("redacts all sensitive fields when showDetails is false and enforces 0o700/0o600 disk modes", async () => {
			const sendNotification = vi.fn(async () => ({ statusCode: 201 }));
			const mockWp: WebPushModule = {
				generateVAPIDKeys: () => ({ publicKey: "pub", privateKey: "priv" }),
				sendNotification,
			};
			const configDir = join(tmpDir, "push-cfg");
			const mgr = new PushNotificationManager({
				configDir,
				_webpush: mockWp,
				dnsLookup: async () => [{ address: "142.250.190.46", family: 4 }],
			});
			await mgr.init();

			mgr.addSubscription("phone", {
				endpoint: "https://web.push.apple.com/abc",
				showDetails: false,
				keys: { p256dh: "k", auth: "a" },
			});

			await mgr.sendToAll({
				type: "permission_request",
				title: "Approve Bash",
				body: "rm -rf /secret-repo",
				tag: "perm-123",
				slug: "top-secret-project",
				sessionId: "ses_secret_999",
				toolName: "Bash",
			});

			expect(sendNotification).toHaveBeenCalledTimes(1);
			const sent = JSON.parse(
				(sendNotification.mock.calls[0] as unknown as [unknown, string])[1],
			);
			expect(sent).toEqual({
				type: "alert",
				title: "Conduit",
				body: "Open Conduit to view this alert.",
				tag: "conduit-alert",
			});
			expect(sent.slug).toBeUndefined();
			expect(sent.sessionId).toBeUndefined();
			expect(sent.toolName).toBeUndefined();

			// Verify disk permissions
			expect(modeOf(configDir)).toBe(0o700);
			expect(modeOf(join(configDir, "vapid.json"))).toBe(0o600);
			expect(modeOf(join(configDir, "push-subs.json"))).toBe(0o600);
			expect(modeOf(join(configDir, "notification-history.json"))).toBe(0o600);
		});

		it("blocks delivery as defense-in-depth when endpoint becomes unsafe at delivery time", async () => {
			const sendNotification = vi.fn(async () => ({ statusCode: 201 }));
			const mockWp: WebPushModule = {
				generateVAPIDKeys: () => ({ publicKey: "pub", privateKey: "priv" }),
				sendNotification,
			};
			let resolvedIp = "142.250.190.46";
			const mgr = new PushNotificationManager({
				configDir: tmpDir,
				_webpush: mockWp,
				dnsLookup: async () => [{ address: resolvedIp, family: 4 }],
			});
			await mgr.init();
			mgr.addSubscription("phone", {
				endpoint: "https://rebind.example/sub",
				showDetails: true,
			});

			// DNS rebinds to internal address before delivery
			resolvedIp = "169.254.169.254";
			const ok = await mgr.sendTo("phone", {
				title: "Test",
				body: "Secret",
			});
			expect(ok).toBe(false);
			expect(sendNotification).not.toHaveBeenCalled();
		});

		it("enforces SSRF checks and 413 body limits on /api/push/subscribe, /api/push/test, and /auth", async () => {
			const sendNotification = vi.fn(async () => ({ statusCode: 201 }));
			const mockWp: WebPushModule = {
				generateVAPIDKeys: () => ({ publicKey: "pub", privateKey: "priv" }),
				sendNotification,
			};
			const pushManager = new PushNotificationManager({
				configDir: tmpDir,
				_webpush: mockWp,
				dnsLookup: async (host) => {
					if (host === "fcm.googleapis.com") {
						return [{ address: "142.250.190.46", family: 4 }];
					}
					return [{ address: "127.0.0.1", family: 4 }];
				},
			});
			await pushManager.init();

			const auth = new AuthManager();
			const router = new RequestRouter({
				auth,
				staticDir: tmpDir,
				getProjects: () => [],
				port: 0,
				isTls: false,
				pushManager,
			});
			const server: Server = createServer((req, res) => {
				void router.handleRequest(req, res);
			});
			await new Promise<void>((resolve) =>
				server.listen(0, "127.0.0.1", resolve),
			);
			const port = (server.address() as AddressInfo).port;
			const url = (p: string) => `http://127.0.0.1:${port}${p}`;

			try {
				// Private endpoint rejected with 400 INVALID_ENDPOINT
				const badSub = await fetch(url("/api/push/subscribe"), {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						subscription: { endpoint: "http://127.0.0.1:4096/ssrf" },
					}),
				});
				expect(badSub.status).toBe(400);
				expect((await badSub.json()).error.code).toBe("INVALID_ENDPOINT");

				// Host resolving to private IP rejected on /api/push/test with 400 { ok: false }
				const badTest = await fetch(url("/api/push/test"), {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ endpoint: "https://internal.example/hook" }),
				});
				expect(badTest.status).toBe(400);
				expect(await badTest.json()).toEqual({ ok: false });

				// Valid public endpoint succeeds
				const goodSub = await fetch(url("/api/push/subscribe"), {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						subscription: {
							endpoint: "https://fcm.googleapis.com/fcm/send/1",
						},
					}),
				});
				expect(goodSub.status).toBe(200);

				// Oversized body (> 64 KiB) returns 413 on /auth and /api/push/subscribe
				const bigPayload = JSON.stringify({ pin: "x".repeat(70 * 1024) });
				const bigAuth = await fetch(url("/auth"), {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: bigPayload,
				});
				expect(bigAuth.status).toBe(413);
				expect((await bigAuth.json()).error.code).toBe("BODY_TOO_LARGE");

				const bigSub = await fetch(url("/api/push/subscribe"), {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: bigPayload,
				});
				expect(bigSub.status).toBe(413);
				expect((await bigSub.json()).error.code).toBe("BODY_TOO_LARGE");
			} finally {
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		});
	});
});

describe("Track 1 Security — Bounded readBody", () => {
	it("rejects with BodyTooLargeError and destroys stream when limit exceeded", async () => {
		const req = new EventEmitter() as unknown as IncomingMessage & {
			destroy: ReturnType<typeof vi.fn>;
			pause: ReturnType<typeof vi.fn>;
		};
		req.headers = {};
		req.destroy = vi.fn();
		req.pause = vi.fn();

		const promise = readBody(req, 16);
		req.emit("data", Buffer.from("0123456789"));
		req.emit("data", Buffer.from("abcdefghij"));

		await expect(promise).rejects.toBeInstanceOf(BodyTooLargeError);
		expect(req.destroy).toHaveBeenCalled();
	});
});

describe("Track 1 Security — Safe Host Redirects & IPC Socket Mode", () => {
	it("sanitizes Host headers and request paths against open redirects and header injection", () => {
		expect(sanitizeRedirectHost("localhost:2633")).toBe("localhost");
		expect(sanitizeRedirectHost("127.0.0.1:8443")).toBe("127.0.0.1");
		expect(sanitizeRedirectHost("desktop.tailnet.ts.net:8443")).toBe(
			"desktop.tailnet.ts.net",
		);
		expect(sanitizeRedirectHost("[::1]:8443")).toBe("[::1]");

		expect(sanitizeRedirectHost(undefined)).toBe("localhost");
		expect(sanitizeRedirectHost("evil.com@good.com")).toBe("localhost");
		expect(sanitizeRedirectHost("good.com/evil")).toBe("localhost");
		expect(sanitizeRedirectHost("good.com\\evil")).toBe("localhost");
		expect(sanitizeRedirectHost("good.com\r\nX-Injected: 1")).toBe("localhost");
		expect(sanitizeRedirectHost("good.com?foo=bar")).toBe("localhost");
		expect(sanitizeRedirectHost("good.com:99999")).toBe("localhost");
		expect(sanitizeRedirectHost("bad host")).toBe("localhost");

		expect(sanitizeRedirectPath("/p/app?x=1")).toBe("/p/app?x=1");
		expect(sanitizeRedirectPath("//evil.com/phish")).toBe("/");
		expect(sanitizeRedirectPath("/\\evil.com/phish")).toBe("/");
		expect(sanitizeRedirectPath("/ok\r\nSet-Cookie: a=b")).toBe("/");
		expect(sanitizeRedirectPath("https://evil.com")).toBe("/");
	});

	it("onboarding server sanitizes poisoned Host headers in redirects and sets 0o600 on IPC socket", async () => {
		const tmpDir = mkdtempSync(join(tmpdir(), "lifecycle-sec-"));
		const staticDir = join(tmpDir, "public");
		mkdirSync(staticDir, { recursive: true });
		writeFileSync(join(staticDir, "index.html"), "<html></html>", "utf-8");

		const socketPath = join(tmpDir, "relay.sock");
		const ctx: DaemonLifecycleContext = {
			port: 9443,
			host: "127.0.0.1",
			httpServer: null,
			onboardingServer: null,
			upgradeServer: null,
			ipcServer: null,
			ipcClients: new Set(),
			clientCount: 0,
			socketPath,
			router: null,
			tls: { key: Buffer.from("k"), cert: Buffer.from("c") },
		};

		try {
			await startOnboardingServer(ctx, {
				caRootPath: null,
				caCertDer: null,
				staticDir,
			});
			const onbPort = (ctx.onboardingServer?.address() as AddressInfo).port;
			const location = await new Promise<string | undefined>(
				(resolve, reject) => {
					const req = httpRequest(
						{
							hostname: "127.0.0.1",
							port: onbPort,
							path: "/unknown",
							method: "GET",
							headers: { Host: "evil.com@localhost:9444" },
						},
						(res) => {
							res.resume();
							resolve(res.headers.location);
						},
					);
					req.on("error", reject);
					req.end();
				},
			);
			expect(location).toBe("https://localhost:9443/setup");

			await startIPCServer(
				ctx,
				{
					addProject: vi.fn(),
					removeProject: vi.fn(),
					getProjects: () => [],
					setProjectTitle: vi.fn(),
					getPinHash: () => null,
					setPinHash: vi.fn(),
					getKeepAwake: () => false,
					setKeepAwake: () => ({ supported: false, active: false }),
					setKeepAwakeCommand: vi.fn(),
					persistConfig: vi.fn(),
					scheduleShutdown: vi.fn(),
					getInstances: () => [],
					getInstance: () => undefined,
					addInstance: vi.fn(),
					removeInstance: vi.fn(),
					startInstance: vi.fn(),
					stopInstance: vi.fn(),
					updateInstance: vi.fn(),
				},
				() => ({
					ok: true,
					uptime: 0,
					port: 9443,
					host: "127.0.0.1",
					projectCount: 0,
					sessionCount: 0,
					clientCount: 0,
					pinEnabled: false,
					tlsEnabled: true,
					keepAwake: false,
					projects: [],
				}),
			);
			expect(modeOf(socketPath)).toBe(0o600);
		} finally {
			await closeOnboardingServer(ctx);
			await closeIPCServer(ctx);
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

describe("Track 1 Security — TLS & Disk File Permissions (0o700 / 0o600)", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "disk-perms-"));
	});

	afterEach(() => {
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it("creates certs directory with 0o700 and chmods key.pem to 0o600", async () => {
		const mkdirSpy = vi.fn();
		const chmodSpy = vi.fn();
		const mockFs: TlsFs = {
			existsSync: vi.fn(() => false),
			readFileSync: vi.fn((p: unknown) => {
				if (String(p).endsWith("key.pem")) return Buffer.from("KEY");
				if (String(p).endsWith("cert.pem")) return Buffer.from("CERT");
				throw new Error("ENOENT");
			}) as unknown as TlsFs["readFileSync"],
			mkdirSync: mkdirSpy as unknown as TlsFs["mkdirSync"],
			chmodSync: chmodSpy as unknown as NonNullable<TlsFs["chmodSync"]>,
		};
		const exec = vi.fn((cmd: string) =>
			cmd === "mkcert -CAROOT" ? "/ca/root\n" : "ok",
		);

		const certs = await ensureCerts({
			configDir: join(tmpDir, "tls-cfg"),
			exec,
			fs: mockFs,
			networkInterfaces: () => ({}),
		});
		expect(certs).not.toBeNull();
		expect(mkdirSpy).toHaveBeenCalledWith(join(tmpDir, "tls-cfg", "certs"), {
			recursive: true,
			mode: 0o700,
		});
		expect(chmodSpy).toHaveBeenCalledWith(
			join(tmpDir, "tls-cfg", "certs", "key.pem"),
			0o600,
		);
	});

	it("writes daemon.json, crash.json, recent.json, settings.jsonc, fork-metadata.json, and daemon.pid with 0o700 dir / 0o600 file modes", async () => {
		const cfgDir = join(tmpDir, "conduit-home");
		await saveDaemonConfig(
			{
				pid: 123,
				port: 2633,
				pinHash: "hash",
				tls: false,
				debug: false,
				keepAwake: false,
				dangerouslySkipPermissions: false,
				projects: [],
			},
			cfgDir,
		);
		expect(modeOf(cfgDir)).toBe(0o700);
		expect(modeOf(join(cfgDir, "daemon.json"))).toBe(0o600);

		writeCrashInfo({ reason: "boom", timestamp: Date.now() }, cfgDir);
		expect(modeOf(join(cfgDir, "crash.json"))).toBe(0o600);

		syncRecentProjects([{ path: "/tmp/p", slug: "p" }], cfgDir);
		expect(modeOf(join(cfgDir, "recent.json"))).toBe(0o600);

		const settingsDir = join(tmpDir, "settings-home");
		saveRelaySettings(
			{ defaultModel: "anthropic/claude-opus-4-6" },
			settingsDir,
		);
		expect(modeOf(settingsDir)).toBe(0o700);
		expect(modeOf(join(settingsDir, "settings.jsonc"))).toBe(0o600);

		const forkDir = join(tmpDir, "fork-home");
		saveForkMetadata(
			new Map([["s1", { forkMessageId: "m1", parentID: "p1" }]]),
			forkDir,
		);
		expect(modeOf(forkDir)).toBe(0o700);
		expect(modeOf(join(forkDir, "fork-metadata.json"))).toBe(0o600);

		const pidDir = join(tmpDir, "pid-home");
		const pidPath = join(pidDir, "daemon.pid");
		writePidFile(pidDir, pidPath);
		expect(modeOf(pidDir)).toBe(0o700);
		expect(modeOf(pidPath)).toBe(0o600);
	});
});

describe("Track 1 Security — Version Check Default Off", () => {
	it("VersionChecker performs zero network fetches by default and respects isVersionCheckEnabled()", async () => {
		vi.useFakeTimers();
		try {
			const fetcher = vi.fn() as unknown as typeof globalThis.fetch;
			const checker = new VersionChecker(new ServiceRegistry(), {
				currentVersion: "1.0.0",
				checkInterval: 1_000,
				_fetch: fetcher,
			});
			checker.start();
			await vi.advanceTimersByTimeAsync(10_000);
			expect(fetcher).not.toHaveBeenCalled();

			expect(isVersionCheckEnabled(["node", "conduit"], {})).toBe(false);
			expect(
				isVersionCheckEnabled(["node", "conduit"], {
					CONDUIT_CHECK_UPDATES: "1",
				}),
			).toBe(true);
			expect(
				isVersionCheckEnabled(["node", "conduit", "--check-updates"], {}),
			).toBe(true);
			expect(
				isVersionCheckEnabled(
					["node", "conduit", "--check-updates", "--no-update"],
					{ CONDUIT_CHECK_UPDATES: "1" },
				),
			).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});
});
