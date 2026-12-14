// ─── AC2: REST Endpoint Shape Validation (OpenCode v2) ─────────────────────
// Validates that OpenCode v2's REST API responses match our expected shapes.
// v2 mounts every endpoint under /api/* and wraps responses:
//   • single objects in `{ data }`
//   • module-level lists in `{ location, data }`
//   • `/api/config` and `/api/project` return raw arrays
// Tests check shape (typeof, hasProperty), not content.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	apiGet,
	apiPatch,
	apiPost,
	checkServerHealth,
} from "./helpers/server-connection.js";
import {
	createTestSession,
	deleteTestSession,
	type TestSession,
} from "./helpers/session-helpers.js";

const initialHealth = await checkServerHealth();
const serverAvailable = initialHealth?.healthy === true;
const skipLiveTests = !serverAvailable && !process.env["CI"];
let testSession: TestSession | null = null;

beforeAll(async () => {
	if (!serverAvailable) {
		if (process.env["CI"]) {
			throw new Error(
				"OpenCode server not running (CI=true forbids skipping contract tests)",
			);
		}
		console.warn("⚠️  OpenCode server not running — skipping contract tests");
		return;
	}
	testSession = await createTestSession("contract-rest-endpoints");
});

afterAll(async () => {
	if (testSession) {
		await deleteTestSession(testSession.id);
	}
});

describe("AC2 — REST Endpoint Shape Validation (v2)", () => {
	// ─── Location (health probe) ────────────────────────────────────────────

	describe("GET /api/location", () => {
		it.skipIf(skipLiveTests)("returns { directory, project }", async () => {
			const loc = await apiGet<Record<string, unknown>>("/location");
			expect(typeof loc["directory"]).toBe("string");
			const project = loc["project"] as Record<string, unknown>;
			expect(typeof project["id"]).toBe("string");
			expect(typeof project["directory"]).toBe("string");
			expect(typeof project["canonical"]).toBe("string");
		});
	});

	describe("GET /api/info", () => {
		it.skipIf(skipLiveTests)(
			"returns ServerInfo with version, pid, urls, paths",
			async () => {
				const info = await apiGet<Record<string, unknown>>("/info");
				expect(typeof info["version"]).toBe("string");
				expect(typeof info["pid"]).toBe("number");
				expect(Array.isArray(info["urls"])).toBe(true);
				expect(typeof info["paths"]).toBe("object");
			},
		);
	});

	// ─── Sessions ───────────────────────────────────────────────────────────

	describe("GET /api/session", () => {
		it.skipIf(skipLiveTests)(
			"returns { data: Session.Info[], cursor }",
			async () => {
				const res = await apiGet<Record<string, unknown>>("/session");
				expect(Array.isArray(res["data"])).toBe(true);
				expect(res["cursor"]).toBeDefined();
			},
		);

		it.skipIf(skipLiveTests)(
			"each session has { id, projectID, cost, tokens, time, location }",
			async () => {
				const res = await apiGet<{ data: Array<Record<string, unknown>> }>(
					"/session",
				);
				expect(res.data.length).toBeGreaterThanOrEqual(1);
				for (const session of res.data) {
					expect(typeof session["id"]).toBe("string");
					expect(typeof session["projectID"]).toBe("string");
					expect(typeof session["cost"]).toBe("number");
					expect(session["tokens"]).toBeDefined();
					const time = session["time"] as Record<string, unknown>;
					expect(typeof time["created"]).toBe("number");
					expect(typeof time["updated"]).toBe("number");
					const location = session["location"] as Record<string, unknown>;
					expect(typeof location["directory"]).toBe("string");
				}
			},
		);
	});

	describe("POST /api/session", () => {
		let createdId: string | null = null;

		afterAll(async () => {
			if (createdId) await deleteTestSession(createdId);
		});

		it.skipIf(skipLiveTests)(
			"creates a session and returns { data: Session.Info }",
			async () => {
				const res = await apiPost<{ data: Record<string, unknown> }>(
					"/session",
					{
						title: "contract-test-create",
					},
				);
				const session = res.data;
				expect(typeof session["id"]).toBe("string");
				expect(session["id"]).toBeTruthy();
				createdId = session["id"] as string;
				expect(typeof session["projectID"]).toBe("string");
				expect(session["time"]).toBeDefined();
			},
		);
	});

	describe("GET /api/session/:id", () => {
		it.skipIf(skipLiveTests)("returns { data: Session.Info }", async () => {
			expect(testSession).not.toBeNull();
			// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
			const sessionRef = testSession!;
			const res = await apiGet<{ data: Record<string, unknown> }>(
				`/session/${sessionRef.id}`,
			);
			const session = res.data;
			expect(session["id"]).toBe(sessionRef.id);
			expect(typeof session["projectID"]).toBe("string");
			expect(session["time"]).toBeDefined();
		});
	});

	describe("PATCH /api/session/:id", () => {
		it.skipIf(skipLiveTests)("updates session title", async () => {
			expect(testSession).not.toBeNull();
			// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
			const sessionRef = testSession!;
			await apiPatch(`/session/${sessionRef.id}`, {
				title: "contract-rest-endpoints-updated",
			});
			const res = await apiGet<{ data: Record<string, unknown> }>(
				`/session/${sessionRef.id}`,
			);
			expect(res.data["id"]).toBe(sessionRef.id);
			expect(res.data["title"]).toBe("contract-rest-endpoints-updated");
		});
	});

	describe("GET /api/session/:id/message", () => {
		it.skipIf(skipLiveTests)(
			"returns { data: Message[], cursor }",
			async () => {
				expect(testSession).not.toBeNull();
				// biome-ignore lint/style/noNonNullAssertion: guarded by expect above
				const sessionRef = testSession!;
				const res = await apiGet<Record<string, unknown>>(
					`/session/${sessionRef.id}/message`,
				);
				expect(Array.isArray(res["data"])).toBe(true);
				expect(res["cursor"]).toBeDefined();
			},
		);
	});

	// ─── Discovery Endpoints ────────────────────────────────────────────────

	describe("GET /api/agent", () => {
		it.skipIf(skipLiveTests)(
			"returns { location, data: Agent.Info[] }",
			async () => {
				const res = await apiGet<{ location: unknown; data: unknown[] }>(
					"/agent",
				);
				expect(res.location).toBeDefined();
				expect(Array.isArray(res.data)).toBe(true);
				expect(res.data.length).toBeGreaterThanOrEqual(1);
				for (const agent of res.data as Array<Record<string, unknown>>) {
					expect(typeof agent["id"]).toBe("string");
					expect(typeof agent["name"]).toBe("string");
					expect(typeof agent["mode"]).toBe("string");
				}
			},
		);
	});

	describe("GET /api/provider", () => {
		it.skipIf(skipLiveTests)(
			"returns { location, data: Provider.Info[] }",
			async () => {
				const res = await apiGet<{ location: unknown; data: unknown[] }>(
					"/provider",
				);
				expect(res.location).toBeDefined();
				expect(Array.isArray(res.data)).toBe(true);
				for (const provider of res.data as Array<Record<string, unknown>>) {
					expect(typeof provider["id"]).toBe("string");
					expect(typeof provider["name"]).toBe("string");
					expect(typeof provider["activation"]).toBe("string");
				}
			},
		);
	});

	describe("GET /api/model", () => {
		it.skipIf(skipLiveTests)(
			"returns { location, data: Model.Info[] }",
			async () => {
				const res = await apiGet<{ location: unknown; data: unknown[] }>(
					"/model",
				);
				expect(res.location).toBeDefined();
				expect(Array.isArray(res.data)).toBe(true);
				for (const model of res.data as Array<Record<string, unknown>>) {
					expect(typeof model["id"]).toBe("string");
					expect(typeof model["providerID"]).toBe("string");
				}
			},
		);
	});

	describe("GET /api/command", () => {
		it.skipIf(skipLiveTests)(
			"returns { location, data: Command.Info[] }",
			async () => {
				const res = await apiGet<{ location: unknown; data: unknown[] }>(
					"/command",
				);
				expect(res.location).toBeDefined();
				expect(Array.isArray(res.data)).toBe(true);
			},
		);
	});

	// ─── Permission & Form (empty state) ────────────────────────────────────

	describe("GET /api/permission/request", () => {
		it.skipIf(skipLiveTests)(
			"returns { location, data } (empty when none pending)",
			async () => {
				const res = await apiGet<{ location: unknown; data: unknown[] }>(
					"/permission/request",
				);
				expect(res.location).toBeDefined();
				expect(Array.isArray(res.data)).toBe(true);
			},
		);
	});

	describe("GET /api/form", () => {
		it.skipIf(skipLiveTests)(
			"returns { location, data } (empty when none pending)",
			async () => {
				const res = await apiGet<{ location: unknown; data: unknown[] }>(
					"/form",
				);
				expect(res.location).toBeDefined();
				expect(Array.isArray(res.data)).toBe(true);
			},
		);
	});

	// ─── Config & Project (raw arrays) ──────────────────────────────────────

	describe("GET /api/config", () => {
		it.skipIf(skipLiveTests)(
			"returns a raw array of Config.Entry",
			async () => {
				const config = await apiGet<unknown>("/config");
				expect(Array.isArray(config)).toBe(true);
			},
		);
	});

	describe("GET /api/project", () => {
		it.skipIf(skipLiveTests)("returns a raw array of projects", async () => {
			const projects = await apiGet<unknown>("/project");
			expect(Array.isArray(projects)).toBe(true);
			expect((projects as unknown[]).length).toBeGreaterThanOrEqual(1);
			for (const project of projects as Array<Record<string, unknown>>) {
				expect(typeof project["id"]).toBe("string");
				expect(typeof project["canonical"]).toBe("string");
				expect(project["time"]).toBeDefined();
			}
		});
	});

	// ─── PTY ────────────────────────────────────────────────────────────────

	describe("GET /api/pty", () => {
		it.skipIf(skipLiveTests)("returns { location, data }", async () => {
			const res = await apiGet<{ location: unknown; data: unknown[] }>("/pty");
			expect(res.location).toBeDefined();
			expect(Array.isArray(res.data)).toBe(true);
		});
	});

	// ─── VCS ────────────────────────────────────────────────────────────────

	describe("GET /api/vcs", () => {
		it.skipIf(skipLiveTests)("returns { location, data }", async () => {
			const res = await apiGet<Record<string, unknown>>("/vcs");
			expect(res["location"]).toBeDefined();
			expect(res["data"]).toBeDefined();
		});
	});

	// ─── Session active (v2 replacement for /session/status) ────────────────

	describe("GET /api/session/active", () => {
		it.skipIf(skipLiveTests)(
			"returns { data: { <sessionID>: { type: 'running' } } }",
			async () => {
				const res = await apiGet<Record<string, unknown>>("/session/active");
				expect(typeof res["data"]).toBe("object");
				expect(res["data"]).not.toBeNull();
				for (const value of Object.values(
					res["data"] as Record<string, { type?: string }>,
				)) {
					expect(value.type).toBe("running");
				}
			},
		);
	});
});
