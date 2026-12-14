// ─── AC4: Question/Form Flow Shape Validation (OpenCode v2) ────────────────
// v2 replaces `question` with session-scoped forms:
//   • GET  /api/form                                  → { location, data }
//   • POST /api/session/{sessionID}/form/{formID}/reply  body Form.Reply
//   • DELETE /api/session/{sessionID}/form/{formID}      (cancel)
// `form.created` SSE events carry the full Form.Info.

import { beforeAll, describe, expect, it } from "vitest";
import {
	apiGet,
	checkServerHealth,
	loadOpenApiSnapshot,
} from "./helpers/server-connection.js";

const initialHealth = await checkServerHealth();
const serverAvailable = initialHealth?.healthy === true;
const skipLiveTests = !serverAvailable && !process.env["CI"];

beforeAll(() => {
	if (!serverAvailable) {
		if (process.env["CI"]) {
			throw new Error(
				"OpenCode server not running (CI=true forbids skipping contract tests)",
			);
		}
		console.warn("⚠️  OpenCode server not running — skipping contract tests");
	}
});

describe("AC4 — Question/Form Flow Shape Validation (v2)", () => {
	describe("GET /api/form (empty state)", () => {
		it.skipIf(skipLiveTests)("returns { location, data: [] }", async () => {
			const res = await apiGet<{ location: unknown; data: unknown[] }>("/form");
			expect(res.location).toBeDefined();
			expect(Array.isArray(res.data)).toBe(true);
		});

		it.skipIf(skipLiveTests)(
			"data is empty when no forms are pending",
			async () => {
				const res = await apiGet<{ data: unknown[] }>("/form");
				expect(res.data.length).toBe(0);
			},
		);
	});

	describe("Form reply endpoint shape (from the v2 snapshot)", () => {
		it("POST /api/session/{sessionID}/form/{formID}/reply exists", () => {
			const spec = loadOpenApiSnapshot();
			const path = "/api/session/{sessionID}/form/{formID}/reply";
			expect(spec.paths).toHaveProperty(path);
			const endpoint = spec.paths[path] as Record<string, unknown>;
			expect(endpoint).toHaveProperty("post");
		});

		it("the reply endpoint has a request body", () => {
			const spec = loadOpenApiSnapshot();
			const post = (
				spec.paths["/api/session/{sessionID}/form/{formID}/reply"] as Record<
					string,
					Record<string, unknown>
				>
			)?.["post"];
			expect(post).toBeDefined();
			expect(post).toHaveProperty("requestBody");
		});
	});

	describe("Form cancel endpoint shape", () => {
		it("DELETE /api/session/{sessionID}/form/{formID} exists", () => {
			const spec = loadOpenApiSnapshot();
			const path = "/api/session/{sessionID}/form/{formID}";
			expect(spec.paths).toHaveProperty(path);
			const endpoint = spec.paths[path] as Record<string, unknown>;
			expect(endpoint).toHaveProperty("delete");
		});
	});

	describe("Form structure from the v2 snapshot", () => {
		it("Form.Info defines id, sessionID, title, fields", () => {
			const spec = loadOpenApiSnapshot();
			const schemas = spec.components?.schemas ?? {};
			expect(schemas).toHaveProperty("Form.Info");
			const info = schemas["Form.Info"] as Record<string, unknown>;
			const props = info["properties"] as Record<string, unknown>;
			for (const key of ["id", "sessionID", "title", "fields"]) {
				expect(props).toHaveProperty(key);
			}
		});

		it("Form.Reply defines an answer payload", () => {
			const spec = loadOpenApiSnapshot();
			const schemas = spec.components?.schemas ?? {};
			expect(schemas).toHaveProperty("Form.Reply");
			const reply = schemas["Form.Reply"] as Record<string, unknown>;
			const props = reply["properties"] as Record<string, unknown>;
			expect(props).toHaveProperty("answer");
		});
	});
});
