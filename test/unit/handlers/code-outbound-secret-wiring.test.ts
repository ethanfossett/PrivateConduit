// ─── Server-Side Code Outbound Secret Guard Wiring Tests ─────────────────────
// Verifies end-to-end server-side secret scanning across handleMessage (prompt
// text, file:// @references, SVG images), handleRunCommand, and
// handleAskUserResponse (C4, H4).

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QuestionBridge } from "../../../src/lib/bridges/question-bridge.js";
import { ServiceRegistry } from "../../../src/lib/daemon/service-registry.js";
import { handleAskUserResponse } from "../../../src/lib/handlers/permissions.js";
import {
	handleMessage,
	handleRunCommand,
} from "../../../src/lib/handlers/prompt.js";
import type { HandlerDeps } from "../../../src/lib/handlers/types.js";
import { SessionOverrides } from "../../../src/lib/session/session-overrides.js";
import { createMockHandlerDeps } from "../../helpers/mock-factories.js";

const FAKE_ANTHROPIC_KEY = [
	"sk-ant-api03-",
	"AbCdEfGhIjKlMnOpQrStUvWxYz123456",
].join("");

describe("server-side Code outbound secret guard wiring", () => {
	let projectDir: string;
	let configDir: string;
	let overrides: SessionOverrides;
	let sendToCalls: Array<{ clientId: string; msg: Record<string, unknown> }>;
	let deps: HandlerDeps;

	beforeEach(() => {
		projectDir = mkdtempSync(join(tmpdir(), "conduit-secret-proj-"));
		configDir = mkdtempSync(join(tmpdir(), "conduit-secret-cfg-"));
		overrides = new SessionOverrides(new ServiceRegistry());
		sendToCalls = [];
		const questionBridge = new QuestionBridge();
		questionBridge.recordQuestion("que_1", "sess-1");

		deps = createMockHandlerDeps({
			overrides,
			questionBridge,
			config: {
				configDir,
				projectDir,
			} as unknown as HandlerDeps["config"],
			wsHandler: {
				broadcast: vi.fn(),
				sendTo: (clientId: string, msg: Record<string, unknown>) => {
					sendToCalls.push({ clientId, msg });
				},
				setClientSession: vi.fn(),
				getClientSession: vi.fn().mockReturnValue("sess-1"),
				getClientsForSession: vi.fn().mockReturnValue(["client-1"]),
				sendToSession: vi.fn(),
			} as unknown as HandlerDeps["wsHandler"],
		});
		deps.client.runCommand = vi.fn().mockResolvedValue(undefined);

		overrides.setModel("sess-1", {
			providerID: "anthropic",
			modelID: "claude-sonnet-4",
		});
	});

	afterEach(() => {
		rmSync(projectDir, { recursive: true, force: true });
		rmSync(configDir, { recursive: true, force: true });
	});

	it("blocks prompt text containing secrets on hosted models unless allowSecretsOnce is true", async () => {
		await handleMessage(deps, "client-1", {
			text: `Please debug with ${FAKE_ANTHROPIC_KEY}`,
		});

		expect(deps.client.sendMessageAsync).not.toHaveBeenCalled();
		expect(sendToCalls).toContainEqual(
			expect.objectContaining({
				clientId: "client-1",
				msg: expect.objectContaining({
					type: "error",
					code: "SECRET_DETECTED",
					statusCode: 422,
				}),
			}),
		);

		sendToCalls = [];
		await handleMessage(deps, "client-1", {
			text: `Please debug with ${FAKE_ANTHROPIC_KEY}`,
			allowSecretsOnce: true,
		});
		expect(deps.client.sendMessageAsync).toHaveBeenCalledTimes(1);
	});

	it("reads and blocks project-contained file:// @reference containing hardcoded secrets on hosted models", async () => {
		const cfgPath = join(projectDir, "config.ts");
		writeFileSync(cfgPath, `export const key = "${FAKE_ANTHROPIC_KEY}";\n`);

		await handleMessage(deps, "client-1", {
			text: "Check @config.ts",
			files: [{ uri: pathToFileURL(cfgPath).href, name: "config.ts" }],
		});

		expect(deps.client.sendMessageAsync).not.toHaveBeenCalled();
		expect(sendToCalls).toContainEqual(
			expect.objectContaining({
				clientId: "client-1",
				msg: expect.objectContaining({
					type: "error",
					code: "SECRET_DETECTED",
					statusCode: 422,
				}),
			}),
		);

		// Local runtime allows frictionlessly
		sendToCalls = [];
		overrides.setModel("sess-1", {
			providerID: "ollama",
			modelID: "qwen2.5-coder",
		});
		await handleMessage(deps, "client-1", {
			text: "Check @config.ts",
			files: [{ uri: pathToFileURL(cfgPath).href, name: "config.ts" }],
		});
		expect(deps.client.sendMessageAsync).toHaveBeenCalledTimes(1);
	});

	it("blocks slash command arguments containing secrets on hosted models", async () => {
		await handleRunCommand(deps, "client-1", {
			name: "review",
			text: `TOKEN=${FAKE_ANTHROPIC_KEY}`,
		});

		expect(deps.client.runCommand).not.toHaveBeenCalled();
		expect(sendToCalls).toContainEqual(
			expect.objectContaining({
				clientId: "client-1",
				msg: expect.objectContaining({
					type: "error",
					code: "SECRET_DETECTED",
					statusCode: 422,
				}),
			}),
		);

		sendToCalls = [];
		await handleRunCommand(deps, "client-1", {
			name: "review",
			text: `TOKEN=${FAKE_ANTHROPIC_KEY}`,
			allowSecretsOnce: true,
		});
		expect(deps.client.runCommand).toHaveBeenCalledTimes(1);
	});

	it("blocks ask_user_response answers containing secrets on hosted models unless allowSecretsOnce is true", async () => {
		await handleAskUserResponse(deps, "client-1", {
			toolId: "que_1",
			answers: { token: FAKE_ANTHROPIC_KEY },
		});

		expect(deps.client.replyQuestion).not.toHaveBeenCalled();
		expect(sendToCalls).toContainEqual(
			expect.objectContaining({
				clientId: "client-1",
				msg: expect.objectContaining({
					type: "ask_user_error",
					toolId: "que_1",
				}),
			}),
		);
		expect(sendToCalls).toContainEqual(
			expect.objectContaining({
				clientId: "client-1",
				msg: expect.objectContaining({
					type: "error",
					code: "SECRET_DETECTED",
					statusCode: 422,
				}),
			}),
		);

		sendToCalls = [];
		await handleAskUserResponse(deps, "client-1", {
			toolId: "que_1",
			answers: { token: FAKE_ANTHROPIC_KEY },
			allowSecretsOnce: true,
		});
		expect(deps.client.replyQuestion).toHaveBeenCalledTimes(1);
	});
});
