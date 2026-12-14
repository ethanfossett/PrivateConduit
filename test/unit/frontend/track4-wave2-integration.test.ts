// ─── Track 4 Wave 2 Integration Unit Tests ───────────────────────────────────
// Verifies cross-boundary wiring:
// 1. ws-router + validation.ts + MESSAGE_HANDLERS registration for VCS actions
// 2. resolvePromptAtReferences handling @path:L10-L40 inline quotes vs bare slices
//    while enforcing sensitive-file confirmation on @.env:L1-L5
// 3. scanAndRedactHostedPrompt catching secrets inside terminal output & diff comments

import { describe, expect, it, vi } from "vitest";
import {
	resolvePromptAtReferences,
	scanAndRedactHostedPrompt,
} from "../../../src/lib/frontend/components/input/composer-commands.js";
import * as inputUtils from "../../../src/lib/frontend/components/input/input-utils.js";
import { MESSAGE_HANDLERS } from "../../../src/lib/handlers/index.js";
import { validatePayload } from "../../../src/lib/handlers/validation.js";
import {
	isRouteError,
	routeMessage,
} from "../../../src/lib/server/ws-router.js";

describe("Track 4 Wave 2 — VCS Router & Payload Validation", () => {
	it("routes and validates vcs_stage, vcs_unstage, vcs_discard, vcs_commit, and vcs_branch_switch", () => {
		const validCases = [
			{ type: "get_vcs", sessionId: "ses_123" },
			{ type: "get_vcs_diff", mode: "staged", path: "src/app.ts", context: 3 },
			{ type: "get_vcs_diff", mode: "session", sessionId: "ses_123" },
			{ type: "vcs_stage", path: "src/app.ts" },
			{ type: "vcs_stage", all: true },
			{ type: "vcs_unstage", path: "src/app.ts" },
			{ type: "vcs_unstage", all: true },
			{ type: "vcs_discard", path: "src/app.ts" },
			{ type: "vcs_commit", message: "feat: ship Track 4 workspace" },
			{ type: "vcs_branch_switch", branch: "testing" },
		];

		for (const msg of validCases) {
			const routed = routeMessage(msg);
			expect(isRouteError(routed)).toBe(false);
			if (!isRouteError(routed)) {
				expect(
					(MESSAGE_HANDLERS as Record<string, unknown>)[routed.handler],
				).toBeTypeOf("function");
				expect(validatePayload(routed.handler, routed.payload)).toBeNull();
			}
		}
	});

	it("rejects malformed or NUL-byte VCS payloads at validation boundary", () => {
		expect(validatePayload("vcs_stage", {})).toContain('Either "path"');
		expect(validatePayload("vcs_stage", { path: "bad\0file.ts" })).toContain(
			"NUL",
		);
		expect(validatePayload("vcs_unstage", { all: false })).toContain(
			'Either "path"',
		);
		expect(validatePayload("vcs_discard", { path: "   " })).toContain(
			"must not be empty",
		);
		expect(validatePayload("vcs_commit", { message: "   " })).toContain(
			"must not be empty",
		);
		expect(
			validatePayload("vcs_branch_switch", { branch: "bad\0branch" }),
		).toContain("NUL");
		expect(validatePayload("get_vcs_diff", { mode: "unknown" })).toContain(
			"must be one of",
		);
	});
});

describe("Track 4 Wave 2 — Line-Range @file References & Hosted Secret Guardrails", () => {
	it("skips redundant file fetch when @path:L10-L12 already embeds an inline fenced quote", async () => {
		const fetchSpy = vi
			.spyOn(inputUtils, "fetchFileContent")
			.mockResolvedValue({ content: "unused", binary: false });

		const prompt = [
			"Explain this handler:",
			"",
			"@src/handlers/vcs.ts:L10-L12",
			"```ts",
			"export async function handleGetVcs() {",
			"  return true;",
			"}",
			"```",
		].join("\n");

		const res = await resolvePromptAtReferences(
			prompt,
			["src/handlers/vcs.ts"],
			[],
			async () => true,
			() => {},
		);

		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.messageText).toBe(prompt);
		}
		expect(fetchSpy).not.toHaveBeenCalled();
		fetchSpy.mockRestore();
	});

	it("fetches base file and slices exact line range when @path:L2-L3 is typed bare in prose", async () => {
		const fetchSpy = vi
			.spyOn(inputUtils, "fetchFileContent")
			.mockResolvedValue({
				content: "line1\nline2\nline3\nline4\nline5",
				binary: false,
			});

		const res = await resolvePromptAtReferences(
			"Please review @src/demo.ts:L2-L3 carefully.",
			["src/demo.ts"],
			[],
			async () => true,
			() => {},
		);

		expect(fetchSpy).toHaveBeenCalledWith("src/demo.ts");
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.messageText).toContain('<file path="src/demo.ts:L2-L3">');
			expect(res.messageText).toContain("line2\nline3");
			expect(res.messageText).not.toContain("line1");
			expect(res.messageText).not.toContain("line4");
		}
		fetchSpy.mockRestore();
	});

	it("enforces sensitive-file confirmation even on line-range references like @.env:L1-L2", async () => {
		const confirmSpy = vi.fn().mockResolvedValue(false);
		const fetchSpy = vi.spyOn(inputUtils, "fetchFileContent");

		const res = await resolvePromptAtReferences(
			"@.env:L1-L2\n```env\nFOO=bar\n```",
			[],
			[],
			confirmSpy,
			() => {},
		);

		expect(confirmSpy).toHaveBeenCalledWith(".env");
		expect(res.ok).toBe(false);
		expect(fetchSpy).not.toHaveBeenCalled();
		fetchSpy.mockRestore();
	});

	it("scans and redacts secrets inside terminal output and diff comments before hosted-model send", async () => {
		const leakedKey = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";
		const terminalSendPayload = [
			"Terminal output (Terminal 1, last 5 lines):",
			"```console",
			`$ env | grep OPENAI`,
			`OPENAI_API_KEY=${leakedKey}`,
			"```",
		].join("\n");

		const reviewSpy = vi.fn().mockResolvedValue("redact" as const);
		const scanned = await scanAndRedactHostedPrompt({
			messageText: terminalSendPayload,
			nonImageAttachments: [],
			originalAttachments: [],
			providerLabel: "Anthropic (Claude Sonnet)",
			localityLabel: "Hosted",
			requestReview: reviewSpy,
		});

		expect(reviewSpy).toHaveBeenCalledTimes(1);
		expect(scanned.ok).toBe(true);
		if (scanned.ok) {
			expect(scanned.messageText).toContain("[REDACTED:");
			expect(scanned.messageText).not.toContain(leakedKey);
		}
	});
});
