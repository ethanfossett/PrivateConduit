// ─── Inbound payload validation ──────────────────────────────────────────────

import { describe, expect, it } from "vitest";
import { validatePayload } from "../../../src/lib/handlers/validation.js";

describe("validatePayload", () => {
	it("accepts a well-formed message", () => {
		expect(validatePayload("message", { text: "hello" })).toBeNull();
	});

	it("rejects a message without string text", () => {
		expect(validatePayload("message", {})).toMatch(/text/);
		expect(validatePayload("message", { text: 42 })).toMatch(/text/);
	});

	it("rejects pty_input without ptyId or data", () => {
		expect(validatePayload("pty_input", { ptyId: "pty-1" })).toMatch(/data/);
		expect(validatePayload("pty_input", { data: "ls" })).toMatch(/ptyId/);
		expect(validatePayload("pty_input", { ptyId: "p", data: "ls" })).toBeNull();
	});

	it("allows optional pty_resize numbers but rejects wrong types", () => {
		expect(validatePayload("pty_resize", { ptyId: "p" })).toBeNull();
		expect(validatePayload("pty_resize", { ptyId: "p", cols: "80" })).toMatch(
			/cols/,
		);
		expect(
			validatePayload("pty_resize", { ptyId: "p", cols: 80, rows: 24 }),
		).toBeNull();
	});

	it("validates permission_response required fields", () => {
		expect(
			validatePayload("permission_response", {
				requestId: "per_1",
				decision: "once",
			}),
		).toBeNull();
		expect(
			validatePayload("permission_response", { requestId: "per_1" }),
		).toMatch(/decision/);
	});

	it("validates ask_user_response answers object", () => {
		expect(
			validatePayload("ask_user_response", {
				toolId: "t1",
				answers: { q1: "a" },
			}),
		).toBeNull();
		expect(
			validatePayload("ask_user_response", { toolId: "t1", answers: "nope" }),
		).toMatch(/answers/);
	});

	it("enforces the inbox delivery enum", () => {
		expect(
			validatePayload("set_inbox_delivery", {
				inboxId: "msg_1",
				delivery: "queue",
			}),
		).toBeNull();
		expect(
			validatePayload("set_inbox_delivery", {
				inboxId: "msg_1",
				delivery: "later",
			}),
		).toMatch(/delivery/);
	});

	it("validates activate_skill skillId", () => {
		expect(validatePayload("activate_skill", { skillId: "s1" })).toBeNull();
		expect(validatePayload("activate_skill", {})).toMatch(/skillId/);
	});

	it("validates MCP server payloads", () => {
		expect(validatePayload("mcp_connect", { server: "github" })).toBeNull();
		expect(validatePayload("mcp_connect", {})).toMatch(/server/);
		expect(validatePayload("mcp_disconnect", { server: "github" })).toBeNull();
		expect(validatePayload("mcp_disconnect", {})).toMatch(/server/);
	});

	it("passes through handlers without a guard", () => {
		expect(validatePayload("cancel", {})).toBeNull();
		expect(validatePayload("list_sessions", {})).toBeNull();
		expect(validatePayload("unknown_handler", { anything: true })).toBeNull();
	});

	it("validates message file attachments", () => {
		expect(
			validatePayload("message", {
				text: "hi",
				files: [
					{ uri: "data:text/plain;base64,aGk=", name: "a.txt" },
					{ uri: "file:///x" },
				],
			}),
		).toBeNull();
		expect(validatePayload("message", { text: "hi", files: "nope" })).toMatch(
			/files/,
		);
		expect(
			validatePayload("message", { text: "hi", files: [{ name: "a.txt" }] }),
		).toMatch(/uri/);
		expect(
			validatePayload("message", { text: "hi", files: [{ uri: "" }] }),
		).toMatch(/uri/);
		expect(
			validatePayload("message", {
				text: "hi",
				files: [{ uri: "x", name: 1 }],
			}),
		).toMatch(/name/);
	});

	it("validates message Private Research fields", () => {
		expect(
			validatePayload("message", {
				text: "hi",
				researchId: "res_123",
				researchSourceIndices: [0, 1, 4],
			}),
		).toBeNull();
		expect(validatePayload("message", { text: "hi", researchId: "" })).toMatch(
			/researchId/,
		);
		expect(
			validatePayload("message", {
				text: "hi",
				researchSourceIndices: [0, 0],
			}),
		).toMatch(/duplicate/);
		expect(
			validatePayload("message", {
				text: "hi",
				researchSourceIndices: [5],
			}),
		).toMatch(/researchSourceIndices/);
		expect(
			validatePayload("message", {
				text: "hi",
				researchSourceIndices: [1.5],
			}),
		).toMatch(/researchSourceIndices/);
	});

	it("tolerates extra unknown fields", () => {
		expect(
			validatePayload("message", { text: "hi", extra: { nested: true } }),
		).toBeNull();
	});
});
