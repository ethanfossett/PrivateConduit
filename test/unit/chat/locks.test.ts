import { describe, expect, it } from "vitest";
import {
	AsyncMutex,
	KeyedLock,
	ReadWriteLock,
} from "../../../src/lib/chat/locks.js";

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

describe("AsyncMutex", () => {
	it("serializes concurrent callers in FIFO order and clears locked state on error", async () => {
		const mutex = new AsyncMutex();
		const order: string[] = [];
		const gate = deferred();

		expect(mutex.locked).toBe(false);
		const first = mutex.withLock(async () => {
			order.push("first:start");
			expect(mutex.locked).toBe(true);
			await gate.promise;
			order.push("first:end");
			return 1;
		});
		const second = mutex.withLock(async () => {
			order.push("second:start");
			throw new Error("boom");
		});
		const third = mutex.withLock(async () => {
			order.push("third:start");
			return 3;
		});

		expect(mutex.locked).toBe(true);
		gate.resolve();
		await expect(first).resolves.toBe(1);
		await expect(second).rejects.toThrow("boom");
		await expect(third).resolves.toBe(3);
		expect(mutex.locked).toBe(false);
		expect(order).toEqual([
			"first:start",
			"first:end",
			"second:start",
			"third:start",
		]);
	});
});

describe("KeyedLock", () => {
	it("allows parallel work across distinct keys while serializing same-key callers", async () => {
		const lock = new KeyedLock<string>();
		const gateA = deferred();
		const gateB = deferred();
		const events: string[] = [];

		const a1 = lock.withLock("a", async () => {
			events.push("a1:start");
			await gateA.promise;
			events.push("a1:end");
		});
		const b1 = lock.withLock("b", async () => {
			events.push("b1:start");
			await gateB.promise;
			events.push("b1:end");
		});
		const a2 = lock.withLock("a", async () => {
			events.push("a2:start");
		});

		await Promise.resolve();
		expect(lock.isLocked("a")).toBe(true);
		expect(lock.isLocked("b")).toBe(true);
		expect(events).toEqual(["a1:start", "b1:start"]);

		gateB.resolve();
		await b1;
		expect(lock.isLocked("b")).toBe(false);
		expect(lock.isLocked("a")).toBe(true);

		gateA.resolve();
		await Promise.all([a1, a2]);
		expect(lock.isLocked("a")).toBe(false);
		expect(events).toEqual([
			"a1:start",
			"b1:start",
			"b1:end",
			"a1:end",
			"a2:start",
		]);
	});
});

describe("ReadWriteLock", () => {
	it("supports non-blocking tryAcquireRead/tryAcquireWrite and writer preference", async () => {
		const rw = new ReadWriteLock();
		const r1 = rw.tryAcquireRead();
		const r2 = rw.tryAcquireRead();
		expect(r1).toBeDefined();
		expect(r2).toBeDefined();
		expect(rw.readers).toBe(2);
		expect(rw.isWriteLocked).toBe(false);
		expect(rw.tryAcquireWrite()).toBeUndefined();

		const events: string[] = [];
		const writer = rw.withWrite(async () => {
			events.push("writer");
		});
		// Writer is pending, so new readers must fail fast
		expect(rw.isWriteLocked).toBe(true);
		expect(rw.tryAcquireRead()).toBeUndefined();

		const blockedReader = rw.withRead(async () => {
			events.push("reader-after-writer");
		});

		r1?.();
		r1?.(); // idempotent release
		expect(rw.readers).toBe(1);
		r2?.();
		await Promise.all([writer, blockedReader]);
		expect(rw.readers).toBe(0);
		expect(rw.isWriteLocked).toBe(false);
		expect(events).toEqual(["writer", "reader-after-writer"]);

		const w = rw.tryAcquireWrite();
		expect(w).toBeDefined();
		expect(rw.tryAcquireRead()).toBeUndefined();
		expect(rw.tryAcquireWrite()).toBeUndefined();
		w?.();
		expect(rw.isWriteLocked).toBe(false);
	});
});
