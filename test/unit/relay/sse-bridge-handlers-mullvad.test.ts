import { afterEach, describe, expect, it, vi } from "vitest";
import { PermissionBridge } from "../../../src/lib/bridges/permission-bridge.js";
import { ServiceRegistry } from "../../../src/lib/daemon/service-registry.js";
import { createSilentLogger } from "../../../src/lib/logger.js";
import {
	handlePermissionAskedEvent,
	isMullvadOnlyEgressActive,
	isReadOnlySafeTool,
	isSessionReadOnly,
} from "../../../src/lib/relay/sse-bridge-handlers.js";
import type { SSEWiringDeps } from "../../../src/lib/relay/sse-wiring.js";
import { SessionOverrides } from "../../../src/lib/session/session-overrides.js";
import type { RelayMessage } from "../../../src/lib/shared-types.js";

const ENV_KEYS = [
	"CONDUIT_SANDBOX_MULLVAD_ONLY",
	"CONDUIT_SANDBOX_NO_NET",
	"CONDUIT_MULLVAD_MCP_BRIDGE",
] as const;

afterEach(() => {
	for (const key of ENV_KEYS) {
		delete process.env[key];
	}
});

describe("sse-bridge-handlers Read-Only & Mullvad MCP tool gating", () => {
	it("allows private_mullvad web tools in Read-Only mode while excluding native webfetch/websearch when mullvadOnly is active", () => {
		expect(isReadOnlySafeTool("private_mullvad__private_web_search")).toBe(
			true,
		);
		expect(isReadOnlySafeTool("private_mullvad__private_web_fetch")).toBe(true);
		expect(
			isReadOnlySafeTool("private_mullvad__private_web_search", {
				mullvadOnly: true,
			}),
		).toBe(true);
		expect(
			isReadOnlySafeTool("private_mullvad__private_web_fetch", {
				mullvadOnly: true,
			}),
		).toBe(true);

		// Default (non-Mullvad-only): native web tools stay allowed
		expect(isReadOnlySafeTool("webfetch", { mullvadOnly: false })).toBe(true);
		expect(isReadOnlySafeTool("websearch", { mullvadOnly: false })).toBe(true);

		// Explicit mullvadOnly flag: native web tools excluded
		expect(isReadOnlySafeTool("webfetch", { mullvadOnly: true })).toBe(false);
		expect(isReadOnlySafeTool("websearch", { mullvadOnly: true })).toBe(false);

		// Environment-driven Mullvad-only detection
		process.env["CONDUIT_SANDBOX_MULLVAD_ONLY"] = "1";
		expect(isMullvadOnlyEgressActive()).toBe(true);
		expect(isReadOnlySafeTool("webfetch")).toBe(false);
		expect(isReadOnlySafeTool("websearch")).toBe(false);
		expect(isReadOnlySafeTool("private_mullvad__private_web_fetch")).toBe(true);

		// Mutating tools are ALWAYS unsafe
		expect(isReadOnlySafeTool("bash")).toBe(false);
		expect(isReadOnlySafeTool("edit")).toBe(false);
		expect(isReadOnlySafeTool("write")).toBe(false);
	});

	it("lets private_mullvad__* reach PermissionBridge (still prompting) in Read-Only mode while auto-rejecting native webfetch & child-subagent mutations", () => {
		process.env["CONDUIT_SANDBOX_MULLVAD_ONLY"] = "1";

		const registry = new ServiceRegistry();
		const overrides = new SessionOverrides(registry);
		overrides.setReadOnly("ses_parent", true);

		const parentMap = new Map<string, string>([["ses_child", "ses_parent"]]);
		expect(isSessionReadOnly("ses_child", overrides, () => parentMap)).toBe(
			true,
		);

		const permissionBridge = new PermissionBridge();
		const broadcasts: RelayMessage[] = [];
		const replyPermission = vi.fn().mockResolvedValue(undefined);

		const deps = {
			permissionBridge,
			overrides,
			wsHandler: {
				broadcast: vi.fn((msg: RelayMessage) => broadcasts.push(msg)),
				sendToSession: vi.fn(),
				getClientsForSession: vi.fn().mockReturnValue(["c1"]),
			},
			sessionMgr: {
				getSessionParentMap: () => parentMap,
			},
			getSessionParentMap: () => parentMap,
			replyPermission,
			log: createSilentLogger(),
		} as unknown as SSEWiringDeps;

		// 1. private_mullvad__private_web_search on Read-Only session reaches PermissionBridge (asks user)
		handlePermissionAskedEvent(
			deps,
			{
				type: "permission.asked",
				properties: {
					id: "perm_mullvad_1",
					sessionID: "ses_parent",
					action: "private_mullvad__private_web_search",
					resources: ["svelte 5 runes"],
					metadata: { query: "svelte 5 runes" },
				},
			},
			"ses_parent",
		);
		expect(replyPermission).not.toHaveBeenCalled();
		expect(broadcasts).toContainEqual(
			expect.objectContaining({
				type: "permission_request",
				requestId: "perm_mullvad_1",
				toolName: "private_mullvad__private_web_search",
			}),
		);

		// 2. Native webfetch on Read-Only session is auto-rejected under CONDUIT_SANDBOX_MULLVAD_ONLY=1
		handlePermissionAskedEvent(
			deps,
			{
				type: "permission.asked",
				properties: {
					id: "perm_native_web_1",
					sessionID: "ses_parent",
					action: "webfetch",
					resources: ["https://example.com"],
					metadata: { url: "https://example.com" },
				},
			},
			"ses_parent",
		);
		expect(replyPermission).toHaveBeenCalledWith({
			id: "perm_native_web_1",
			sessionId: "ses_parent",
			decision: "reject",
		});

		// 3. C3 invariant: mutating bash tool on child subagent of Read-Only parent is STILL auto-rejected
		handlePermissionAskedEvent(
			deps,
			{
				type: "permission.asked",
				properties: {
					id: "perm_child_bash_1",
					sessionID: "ses_child",
					action: "bash",
					resources: ["rm -rf src"],
					metadata: { command: "rm -rf src" },
				},
			},
			"ses_child",
		);
		expect(replyPermission).toHaveBeenCalledWith({
			id: "perm_child_bash_1",
			sessionId: "ses_child",
			decision: "reject",
		});
		overrides.dispose();
	});
});
