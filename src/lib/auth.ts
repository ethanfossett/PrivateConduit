// ─── PIN Authentication & Rate Limiting (Ticket 2.4, 8.4) ───────────────────

import {
	createHash,
	randomBytes,
	scryptSync,
	timingSafeEqual,
} from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_CONFIG_DIR } from "./env.js";

export interface AuthResult {
	ok: boolean;
	cookie?: string;
	locked?: boolean;
	retryAfter?: number;
}

interface AttemptRecord {
	count: number;
	firstAttemptAt: number;
	lockedUntil: number | null;
}

export interface AuthManagerOptions {
	maxAttempts?: number;
	lockoutMinutes?: number;
	cookieExpiryMs?: number;
	/** Where issued cookies are persisted so restarts do not force a PIN re-entry. */
	statePath?: string;
	/** Injectable clock for testing */
	now?: () => number;
	/** @internal Override PIN hashing in high-iteration property tests. Defaults to scrypt hashPin. */
	hashPin?: (pin: string) => string;
	/** @internal Override PIN verification in high-iteration property tests. Defaults to verifyPin. */
	verifyPin?: (pin: string, hash: string) => boolean;
}

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_KEY_BYTES = 32;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const MAX_PIN_LENGTH = 128;

/** Hash a PIN with a random 128-bit salt using scryptSync. */
export function hashPin(pin: string): string {
	const salt = randomBytes(SCRYPT_SALT_BYTES);
	const key = scryptSync(pin, salt, SCRYPT_KEY_BYTES, {
		N: SCRYPT_N,
		r: SCRYPT_R,
		p: SCRYPT_P,
		maxmem: SCRYPT_MAXMEM,
	});
	return `scrypt:${SCRYPT_N}:${SCRYPT_R}:${SCRYPT_P}:${salt.toString("hex")}:${key.toString("hex")}`;
}

/**
 * Verify a raw PIN against a stored hash in constant time.
 * Supports `scrypt:<N>:<r>:<p>:<saltHex>:<keyHex>` and legacy 64-char hex
 * unsalted SHA-256 (`conduit:<pin>`) hashes for backwards compatibility.
 */
export function verifyPin(pin: string, storedHash: string): boolean {
	if (
		typeof pin !== "string" ||
		typeof storedHash !== "string" ||
		pin.length > MAX_PIN_LENGTH
	) {
		return false;
	}

	if (storedHash.startsWith("scrypt:")) {
		const parts = storedHash.split(":");
		if (parts.length !== 6) return false;
		const [, nStr, rStr, pStr, saltHex, keyHex] = parts;
		if (
			!nStr ||
			!rStr ||
			!pStr ||
			!saltHex ||
			!keyHex ||
			!/^\d+$/.test(nStr) ||
			!/^\d+$/.test(rStr) ||
			!/^\d+$/.test(pStr) ||
			!/^[0-9a-f]{32}$/.test(saltHex) ||
			!/^[0-9a-f]{64}$/.test(keyHex)
		) {
			return false;
		}
		const N = Number(nStr);
		const r = Number(rStr);
		const p = Number(pStr);
		if (
			!Number.isSafeInteger(N) ||
			!Number.isSafeInteger(r) ||
			!Number.isSafeInteger(p) ||
			N < SCRYPT_N ||
			N > 131072 ||
			(N & (N - 1)) !== 0 ||
			r < 1 ||
			r > 16 ||
			p < 1 ||
			p > 4 ||
			128 * N * r * p > SCRYPT_MAXMEM
		) {
			return false;
		}
		try {
			const actual = scryptSync(
				pin,
				Buffer.from(saltHex, "hex"),
				SCRYPT_KEY_BYTES,
				{ N, r, p, maxmem: SCRYPT_MAXMEM },
			);
			const expected = Buffer.from(keyHex, "hex");
			return (
				actual.length === expected.length && timingSafeEqual(actual, expected)
			);
		} catch {
			return false;
		}
	}

	// Legacy unsalted SHA-256 hex hash (backwards-compatible verification)
	if (/^[0-9a-f]{64}$/.test(storedHash)) {
		const actual = createHash("sha256").update(`conduit:${pin}`).digest();
		const expected = Buffer.from(storedHash, "hex");
		return (
			actual.length === expected.length && timingSafeEqual(actual, expected)
		);
	}

	return false;
}

export class AuthManager {
	private pin: string | null = null;
	private attempts: Map<string, AttemptRecord> = new Map();
	private cookies: Map<string, number> = new Map(); // cookie → expiry timestamp
	private readonly maxAttempts: number;
	private readonly lockoutMs: number;
	private readonly cookieExpiryMs: number;
	private readonly now: () => number;
	private readonly statePath: string;
	private readonly hashPinFn: (pin: string) => string;
	private readonly verifyPinFn: (pin: string, hash: string) => boolean;

	constructor(options: AuthManagerOptions = {}) {
		this.maxAttempts = options.maxAttempts ?? 5;
		this.lockoutMs = (options.lockoutMinutes ?? 15) * 60_000;
		this.cookieExpiryMs = options.cookieExpiryMs ?? 24 * 60 * 60_000; // 24 hours
		this.now = options.now ?? Date.now;
		this.statePath =
			options.statePath ?? join(DEFAULT_CONFIG_DIR, "auth-cookies.json");
		this.hashPinFn = options.hashPin ?? hashPin;
		this.verifyPinFn = options.verifyPin ?? verifyPin;
		this.loadCookies();
	}

	/** Load persisted cookies, dropping any that already expired. */
	private loadCookies(): void {
		try {
			const raw = JSON.parse(readFileSync(this.statePath, "utf-8")) as Record<
				string,
				number
			>;
			for (const [cookie, expiry] of Object.entries(raw)) {
				if (typeof expiry === "number" && expiry > this.now())
					this.cookies.set(cookie, expiry);
			}
		} catch {
			// No persisted state yet.
		}
	}

	/** Persist cookies atomically (mode 600) so a restart keeps clients signed in. */
	private saveCookies(): void {
		try {
			mkdirSync(dirname(this.statePath), { recursive: true });
			const entries: Record<string, number> = {};
			for (const [cookie, expiry] of this.cookies) {
				if (expiry > this.now()) entries[cookie] = expiry;
			}
			const tmp = `${this.statePath}.tmp`;
			writeFileSync(tmp, JSON.stringify(entries), { mode: 0o600 });
			renameSync(tmp, this.statePath);
		} catch {
			// Persistence is best-effort; in-memory cookies still work.
		}
	}

	/** Set or update the PIN. Validates 4-8 digit format. Stores as scrypt hash. */
	setPin(pin: string): boolean {
		if (!/^\d{4,8}$/.test(pin)) return false;
		this.pin = this.hashPinFn(pin);
		return true;
	}

	/**
	 * Get the stored PIN hash.
	 * @deprecated Use getPinHash() instead — this now returns a hash, not the raw PIN.
	 */
	getPin(): string | null {
		return this.pin;
	}

	/** Get the stored PIN hash (for saving to config). */
	getPinHash(): string | null {
		return this.pin;
	}

	/** Set a pre-hashed PIN directly (e.g. loaded from config). No re-hashing. */
	setPinHash(hash: string): void {
		this.pin = hash;
	}

	/** Whether a PIN is set */
	hasPin(): boolean {
		return this.pin !== null;
	}

	/** Authenticate a PIN attempt from an IP address */
	authenticate(pin: string, ip: string): AuthResult {
		if (!this.pin) {
			// No PIN mode — always succeed
			return { ok: true, cookie: this.createCookie() };
		}

		const currentTime = this.now();

		// Check lockout
		const record = this.attempts.get(ip);
		if (record?.lockedUntil && currentTime < record.lockedUntil) {
			return {
				ok: false,
				locked: true,
				retryAfter: Math.ceil((record.lockedUntil - currentTime) / 1000),
			};
		}

		// Reset expired lockout
		if (record?.lockedUntil && currentTime >= record.lockedUntil) {
			this.attempts.delete(ip);
		}

		// Check PIN in constant time (supports scrypt and legacy SHA-256 hashes)
		if (this.verifyPinFn(pin, this.pin)) {
			// Correct — reset attempts and issue cookie
			this.attempts.delete(ip);
			return { ok: true, cookie: this.createCookie() };
		}

		// Incorrect — record attempt
		const existing = this.attempts.get(ip) ?? {
			count: 0,
			firstAttemptAt: currentTime,
			lockedUntil: null,
		};
		existing.count += 1;

		if (existing.count >= this.maxAttempts) {
			existing.lockedUntil = currentTime + this.lockoutMs;
		}

		this.attempts.set(ip, existing);

		if (existing.lockedUntil) {
			return {
				ok: false,
				locked: true,
				retryAfter: Math.ceil(this.lockoutMs / 1000),
			};
		}

		return { ok: false };
	}

	/** Validate a session cookie */
	validateCookie(cookie: string): boolean {
		const expiry = this.cookies.get(cookie);
		if (expiry === undefined) return false;
		if (this.now() >= expiry) {
			this.cookies.delete(cookie);
			return false;
		}
		return true;
	}

	/** Check if an IP is currently locked out */
	isLocked(ip: string): boolean {
		const record = this.attempts.get(ip);
		if (!record?.lockedUntil) return false;
		if (this.now() >= record.lockedUntil) {
			this.attempts.delete(ip);
			return false;
		}
		return true;
	}

	/** Get remaining attempts for an IP */
	getRemainingAttempts(ip: string): number {
		const record = this.attempts.get(ip);
		if (!record) return this.maxAttempts;
		return Math.max(0, this.maxAttempts - record.count);
	}

	private createCookie(): string {
		const cookie = randomBytes(32).toString("hex");
		this.cookies.set(cookie, this.now() + this.cookieExpiryMs);
		this.saveCookies();
		return cookie;
	}
}
