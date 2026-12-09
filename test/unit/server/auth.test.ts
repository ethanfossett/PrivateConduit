// ─── PIN Hashing Tests (Ticket 8.4 & Track 2 scrypt upgrade) ─────────────────

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AuthManager, hashPin, verifyPin } from "../../../src/lib/auth.js";

const SCRYPT_RE = /^scrypt:16384:8:1:[0-9a-f]{32}:[0-9a-f]{64}$/;

describe("PIN hashing", () => {
	it("hashPin produces unique random-salted scrypt hashes", () => {
		const hash1 = hashPin("1234");
		const hash2 = hashPin("1234");
		expect(hash1).toMatch(SCRYPT_RE);
		expect(hash2).toMatch(SCRYPT_RE);
		expect(hash1).not.toBe(hash2);
		expect(verifyPin("1234", hash1)).toBe(true);
		expect(verifyPin("1234", hash2)).toBe(true);
		expect(verifyPin("5678", hash1)).toBe(false);
	});

	it("hashPin returns different hashes for different PINs", () => {
		const hash1 = hashPin("1234");
		const hash2 = hashPin("5678");
		expect(hash1).not.toBe(hash2);
		expect(verifyPin("1234", hash2)).toBe(false);
		expect(verifyPin("5678", hash1)).toBe(false);
	});

	it("verifyPin supports legacy unsalted SHA-256 hashes for backwards compatibility", () => {
		const legacyHash = createHash("sha256")
			.update("conduit:123456")
			.digest("hex");
		expect(legacyHash).toMatch(/^[0-9a-f]{64}$/);
		expect(verifyPin("123456", legacyHash)).toBe(true);
		expect(verifyPin("654321", legacyHash)).toBe(false);

		const auth = new AuthManager({ now: () => 1_000_000 });
		auth.setPinHash(legacyHash);
		expect(auth.authenticate("123456", "10.0.0.1").ok).toBe(true);
		expect(auth.authenticate("654321", "10.0.0.1").ok).toBe(false);
	});

	it("verifyPin rejects malformed, raw, weak-parameter, and overlong inputs", () => {
		const validSalt = "a".repeat(32);
		const validKey = "b".repeat(64);
		expect(verifyPin("1234", "1234")).toBe(false);
		expect(verifyPin("1234", "")).toBe(false);
		expect(verifyPin("1234", "scrypt:bad")).toBe(false);
		expect(verifyPin("1234", `scrypt:1024:8:1:${validSalt}:${validKey}`)).toBe(
			false,
		);
		expect(verifyPin("1234", `scrypt:12345:8:1:${validSalt}:${validKey}`)).toBe(
			false,
		);
		expect(verifyPin("1234", `scrypt:16384:8:1:short:${validKey}`)).toBe(false);
		expect(
			verifyPin("1234", `scrypt:16384:8:1:${"Z".repeat(32)}:${validKey}`),
		).toBe(false);
		expect(verifyPin("1".repeat(200), hashPin("1234"))).toBe(false);
	});

	it("authenticate works with hashed storage", () => {
		const auth = new AuthManager({ now: () => 1_000_000 });
		auth.setPin("123456");
		const result = auth.authenticate("123456", "10.0.0.1");
		expect(result.ok).toBe(true);
		expect(result.cookie).toBeDefined();
	});

	it("authenticate rejects wrong PIN with hashed storage", () => {
		const auth = new AuthManager({ now: () => 1_000_000 });
		auth.setPin("123456");
		const result = auth.authenticate("654321", "10.0.0.1");
		expect(result.ok).toBe(false);
		expect(result.cookie).toBeUndefined();
	});

	it("setPinHash accepts pre-hashed scrypt value", () => {
		const auth = new AuthManager({ now: () => 1_000_000 });
		const hash = hashPin("1234");
		auth.setPinHash(hash);
		const result = auth.authenticate("1234", "10.0.0.1");
		expect(result.ok).toBe(true);
		expect(result.cookie).toBeDefined();
	});

	it("getPinHash returns stored scrypt hash", () => {
		const auth = new AuthManager();
		auth.setPin("5678");
		const hash = auth.getPinHash();
		expect(hash).toMatch(SCRYPT_RE);
		// biome-ignore lint/style/noNonNullAssertion: safe — guarded by prior assertion
		expect(verifyPin("5678", hash!)).toBe(true);
	});

	it("round-trip: hashPin → setPinHash → authenticate", () => {
		const auth = new AuthManager({ now: () => 1_000_000 });
		const pin = "99887766";
		const hash = hashPin(pin);

		// Load pre-hashed PIN (as if read from config)
		auth.setPinHash(hash);

		// Authenticate with the original raw PIN
		const result = auth.authenticate(pin, "192.168.1.1");
		expect(result.ok).toBe(true);
		expect(result.cookie).toBeDefined();

		// Wrong PIN should still fail
		const bad = auth.authenticate("11111111", "192.168.1.1");
		expect(bad.ok).toBe(false);

		// getPinHash should return the same hash
		expect(auth.getPinHash()).toBe(hash);
	});
});
