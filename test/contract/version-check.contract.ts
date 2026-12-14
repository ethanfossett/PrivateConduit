// ─── AC7: Version Pinning Validation ──────────────────────────────────────
// Verifies that the pinned OpenCode version (`.opencode-version`) matches the
// running server. v2 exposes reachability via GET /api/location and identity
// (version) via GET /api/info.

import { beforeAll, describe, expect, it } from "vitest";
import {
	checkServerHealth,
	getPinnedVersion,
} from "./helpers/server-connection.js";

const serverHealth = await checkServerHealth();
const serverAvailable = serverHealth?.healthy === true;
const skipLiveTests = !serverAvailable && !process.env["CI"];

describe("AC7 — Version Pinning", () => {
	let pinnedVersion: string;

	beforeAll(() => {
		pinnedVersion = getPinnedVersion();
		if (!serverAvailable) {
			if (process.env["CI"]) {
				throw new Error(
					"OpenCode server not running (CI=true forbids skipping contract tests)",
				);
			}
			console.warn("⚠️  OpenCode server not running — skipping contract tests");
		}
	});

	it("should have a .opencode-version file with a valid semver-like version", () => {
		expect(pinnedVersion).toBeTruthy();
		expect(pinnedVersion).toMatch(/^\d+\.\d+\.\d+/);
	});

	it.skipIf(skipLiveTests)(
		"should connect to a running OpenCode server",
		() => {
			expect(serverHealth).not.toBeNull();
			expect(serverHealth?.healthy).toBe(true);
			expect(typeof serverHealth?.version).toBe("string");
		},
	);

	it.skipIf(skipLiveTests)("should match the pinned version", () => {
		expect(serverHealth).not.toBeNull();
		if (serverHealth && serverHealth.version !== pinnedVersion) {
			console.warn(
				`⚠️  Version mismatch: server=${serverHealth.version}, pinned=${pinnedVersion}`,
			);
		}
		expect(serverHealth?.version).toBe(pinnedVersion);
	});

	it.skipIf(skipLiveTests)(
		"health probe returns { healthy: boolean, version: string }",
		() => {
			expect(serverHealth).not.toBeNull();
			expect(serverHealth).toHaveProperty("healthy");
			expect(serverHealth).toHaveProperty("version");
			expect(typeof serverHealth?.healthy).toBe("boolean");
			expect(typeof serverHealth?.version).toBe("string");
			// Should NOT have the old v1 "ok" field
			expect(serverHealth).not.toHaveProperty("ok");
		},
	);
});
