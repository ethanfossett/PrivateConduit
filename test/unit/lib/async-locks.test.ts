import { describe, expect, it } from "vitest";
import {
	AsyncMutex,
	KeyedLock,
	ReadWriteLock,
} from "../../../src/lib/async-locks.js";
import {
	AsyncMutex as ChatAsyncMutex,
	KeyedLock as ChatKeyedLock,
	ReadWriteLock as ChatReadWriteLock,
} from "../../../src/lib/chat/locks.js";

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

describe("chat/locks barrel re-export", () => {
	it("re-exports the exact classes from src/lib/async-locks.ts", () => {
		expect(ChatAsyncMutex).toBe(AsyncMutex);
		expect(ChatKeyedLock).toBe(KeyedLock);
		expect(ChatReadWriteLock).toBe(ReadWriteLock);
	});
});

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
		const third = mutex.withLock(() => {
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

	it("handles synchronous throws without deadlocking subsequent callers", async () => {
		const mutex = new AsyncMutex();
		await expect(
			mutex.withLock(() => {
				throw new Error("sync-fail");
			}),
		).rejects.toThrow("sync-fail");
		expect(mutex.locked).toBe(false);
		await expect(mutex.withLock(() => "ok")).resolves.toBe("ok");
		expect(mutex.locked).toBe(false);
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
			return "a1";
		});
		const b1 = lock.withLock("b", async () => {
			events.push("b1:start");
			await gateB.promise;
			events.push("b1:end");
			return "b1";
		});
		const a2 = lock.withLock("a", async () => {
			events.push("a2:start");
			return "a2";
		});

		await Promise.resolve();
		expect(lock.isLocked("a")).toBe(true);
		expect(lock.isLocked("b")).toBe(true);
		expect(lock.isLocked("c")).toBe(false);
		expect(events).toEqual(["a1:start", "b1:start"]);

		gateB.resolve();
		await expect(b1).resolves.toBe("b1");
		expect(lock.isLocked("b")).toBe(false);
		expect(lock.isLocked("a")).toBe(true);

		gateA.resolve();
		await expect(Promise.all([a1, a2])).resolves.toEqual(["a1", "a2"]);
		expect(lock.isLocked("a")).toBe(false);
		expect(events).toEqual([
			"a1:start",
			"b1:start",
			"b1:end",
			"a1:end",
			"a2:start",
		]);
	});

	it("cleans up key lock state after errors and supports generic key types", async () => {
		const lock = new KeyedLock<number>();
		const gate = deferred();

		const failing = lock.withLock(42, async () => {
			await gate.promise;
			throw new Error("key-error");
		});
		const recovery = lock.withLock(42, () => "recovered");

		expect(lock.isLocked(42)).toBe(true);
		gate.resolve();
		await expect(failing).rejects.toThrow("key-error");
		await expect(recovery).resolves.toBe("recovered");
		expect(lock.isLocked(42)).toBe(false);
	});
});

describe("ReadWriteLock", () => {
	it("supports concurrent readers, non-blocking tryAcquire, and writer preference", async () => {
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
			return "w-done";
		});
		expect(rw.isWriteLocked).toBe(true);
		expect(rw.tryAcquireRead()).toBeUndefined();

		const blockedReader = rw.withRead(async () => {
			events.push("reader-after-writer");
			return "r-done";
		});

		r1?.();
		r1?.(); // idempotent release
		expect(rw.readers).toBe(1);
		r2?.();
		await expect(Promise.all([writer, blockedReader])).resolves.toEqual([
			"w-done",
			"r-done",
		]);
		expect(rw.readers).toBe(0);
		expect(rw.isWriteLocked).toBe(false);
		expect(events).toEqual(["writer", "reader-after-writer"]);

		const w = rw.tryAcquireWrite();
		expect(w).toBeDefined();
		expect(rw.tryAcquireRead()).toBeUndefined();
		expect(rw.tryAcquireWrite()).toBeUndefined();
		w?.();
		w?.(); // idempotent release
		expect(rw.isWriteLocked).toBe(false);
	});

	it("serializes multiple queued writers before waking queued readers and recovers from errors", async () => {
		const rw = new ReadWriteLock();
		const w1Gate = deferred();
		const order: string[] = [];

		const w1 = rw.withWrite(async () => {
			order.push("w1:start");
			await w1Gate.promise;
			order.push("w1:throw");
			throw new Error("w1-failed");
		});
		const w2 = rw.withWrite(async () => {
			order.push("w2");
		});
		const r1 = rw.withRead(async () => {
			order.push("r1");
		});
		const r2 = rw.withRead(async () => {
			order.push("r2");
			throw new Error("r2-failed");
		});

		w1Gate.resolve();
		await expect(w1).rejects.toThrow("w1-failed");
		await expect(w2).resolves.toBeUndefined();
		await expect(r1).resolves.toBeUndefined();
		await expect(r2).rejects.toThrow("r2-failed");
		expect(rw.readers).toBe(0);
		expect(rw.isWriteLocked).toBe(false);
		expect(order).toEqual(["w1:start", "w1:throw", "w2", "r1", "r2"]);
	});
});
