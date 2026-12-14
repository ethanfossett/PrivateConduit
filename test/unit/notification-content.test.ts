import { describe, expect, it } from "vitest";
import { notificationContent } from "../../src/lib/notification-content.js";
import type { PermissionId, RelayMessage } from "../../src/lib/shared-types.js";

describe("notificationContent", () => {
	it("generates completion notification for done with code 0", () => {
		const res = notificationContent(
			{ type: "done", code: 0 },
			{ slug: "my-app", sessionId: "ses-1", sessionTitle: "Fix auth" },
		);

		expect(res).toEqual({
			title: "Private Conduit · Task complete",
			body: "my-app · Fix auth\nYour reply is ready. Tap to open the session.",
			tag: "opencode-done:my-app:ses-1",
		});
	});

	it("generates error-ended notification for done with non-zero code", () => {
		const res = notificationContent({ type: "done", code: 1 });

		expect(res).toEqual({
			title: "Private Conduit · Task ended",
			body: "The run ended with an error. Tap to review the session.",
			tag: "opencode-done",
		});
	});

	it("generates error notification without leaking raw error message text", () => {
		const res = notificationContent(
			{ type: "error", code: "INTERNAL", message: "secret token sk-123" },
			{ slug: "repo", sessionId: "ses-2" },
		);

		expect(res).toEqual({
			title: "Private Conduit · Task error",
			body: "repo\nOpenCode reported an error. Tap to see what happened.",
			tag: "opencode-error:repo:ses-2",
		});
		expect(res?.body).not.toContain("sk-123");
	});

	it("generates permission_request notification with truncation and fallbacks", () => {
		const longTool = "x".repeat(120);
		const truncated = notificationContent(
			{
				type: "permission_request",
				requestId: "perm-9" as PermissionId,
				sessionId: "ses-from-msg",
				toolName: longTool,
				toolInput: {},
			},
			{ slug: "proj" },
		);
		expect(truncated).toEqual({
			title: "Private Conduit · Approval needed",
			body: `proj\n${"x".repeat(80)} is waiting for your approval.`,
			tag: "perm-perm-9:proj:ses-from-msg",
		});

		const fallback = notificationContent({
			type: "permission_request",
			sessionId: "",
			requestId: undefined as unknown as PermissionId,
			toolName: "",
			toolInput: {},
		});
		expect(fallback).toEqual({
			title: "Private Conduit · Approval needed",
			body: "A tool is waiting for your approval.",
			tag: "perm-unknown",
		});
	});

	it("generates ask_user notification with and without toolId", () => {
		const withId = notificationContent(
			{ type: "ask_user", toolId: "que_42", questions: [] },
			{ slug: "proj", sessionId: "ses-3" },
		);
		expect(withId).toEqual({
			title: "Private Conduit · Input needed",
			body: "proj\nOpenCode is waiting for your answer. Tap to respond.",
			tag: "opencode-ask-que_42:proj:ses-3",
		});

		const withoutId = notificationContent({
			type: "ask_user",
			toolId: "",
			questions: [],
		});
		expect(withoutId).toEqual({
			title: "Private Conduit · Input needed",
			body: "OpenCode is waiting for your answer. Tap to respond.",
			tag: "opencode-ask",
		});
	});

	it("trims and truncates sessionTitle to 100 characters", () => {
		const longTitle = `   ${"a".repeat(150)}   `;
		const res = notificationContent(
			{ type: "done", code: 0 },
			{ slug: "app", sessionTitle: longTitle },
		);

		expect(res?.body).toBe(
			`app · ${"a".repeat(100)}\nYour reply is ready. Tap to open the session.`,
		);
	});

	it("returns null for non-notifiable relay message types", () => {
		const nonNotifiable: RelayMessage[] = [
			{ type: "delta", text: "hi" },
			{ type: "status", status: "processing" },
			{ type: "session_list", sessions: [], roots: true },
		];
		for (const msg of nonNotifiable) {
			expect(notificationContent(msg)).toBeNull();
		}
	});
});
