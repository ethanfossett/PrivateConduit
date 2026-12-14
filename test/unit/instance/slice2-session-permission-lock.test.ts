// ─── Slice 2: Per-Session Permission Serialization (H9) ──────────────────────

import { describe, expect, it } from "vitest";
import {
	addSessionPermission,
	type OpenCodeSessionContext,
} from "../../../src/lib/instance/opencode-sessions.js";
import type { PermissionRule } from "../../../src/lib/instance/opencode-v2-mappers.js";

describe("addSessionPermission KeyedLock serialization (H9)", () => {
	it("serializes concurrent addSessionPermission calls for the same sessionId without lost updates", async () => {
		let stored: PermissionRule[] = [];

		const ctx = {
			getSessionPermissions: async () => {
				// Snapshot current rules, then yield so concurrent callers would race without a lock
				const snap = stored.map((r) => ({ ...r }));
				await new Promise((r) => setTimeout(r, 10));
				return snap;
			},
			updateSessionPermissions: async (
				_sid: string,
				next: PermissionRule[],
			) => {
				await new Promise((r) => setTimeout(r, 5));
				stored = next.map((r) => ({ ...r }));
			},
		} as unknown as OpenCodeSessionContext;

		await Promise.all([
			addSessionPermission(ctx, "ses_1", {
				action: "bash",
				resource: "git status*",
				effect: "allow",
			}),
			addSessionPermission(ctx, "ses_1", {
				action: "edit",
				resource: "src/*",
				effect: "allow",
			}),
			addSessionPermission(ctx, "ses_1", {
				action: "write",
				resource: "test/*",
				effect: "allow",
			}),
		]);

		expect(stored).toHaveLength(3);
		expect(stored).toContainEqual({
			action: "bash",
			resource: "git status*",
			effect: "allow",
		});
		expect(stored).toContainEqual({
			action: "edit",
			resource: "src/*",
			effect: "allow",
		});
		expect(stored).toContainEqual({
			action: "write",
			resource: "test/*",
			effect: "allow",
		});
	});
});
