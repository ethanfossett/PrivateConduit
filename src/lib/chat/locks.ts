export class AsyncMutex {
	private tail: Promise<void> = Promise.resolve();
	private pending = 0;

	get locked(): boolean {
		return this.pending > 0;
	}

	async withLock<T>(fn: () => Promise<T> | T): Promise<T> {
		this.pending++;
		const previous = this.tail;
		let release!: () => void;
		const next = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.tail = previous.then(() => next);
		await previous;
		try {
			return await fn();
		} finally {
			this.pending--;
			release();
		}
	}
}

export class KeyedLock<K = string> {
	private readonly queues = new Map<K, Promise<void>>();

	isLocked(key: K): boolean {
		return this.queues.has(key);
	}

	async withLock<T>(key: K, fn: () => Promise<T> | T): Promise<T> {
		const previous = this.queues.get(key) ?? Promise.resolve();
		let release!: () => void;
		const next = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tail = previous.then(() => next);
		this.queues.set(key, tail);
		await previous;
		try {
			return await fn();
		} finally {
			release();
			if (this.queues.get(key) === tail) {
				this.queues.delete(key);
			}
		}
	}
}

export class ReadWriteLock {
	private activeReaders = 0;
	private writerActive = false;
	private readonly pendingWriters: Array<() => void> = [];
	private readonly pendingReaders: Array<() => void> = [];

	get readers(): number {
		return this.activeReaders;
	}

	get isWriteLocked(): boolean {
		return this.writerActive || this.pendingWriters.length > 0;
	}

	tryAcquireRead(): (() => void) | undefined {
		if (this.writerActive || this.pendingWriters.length > 0) {
			return undefined;
		}
		this.activeReaders++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.activeReaders--;
			this.dispatch();
		};
	}

	tryAcquireWrite(): (() => void) | undefined {
		if (
			this.writerActive ||
			this.activeReaders > 0 ||
			this.pendingWriters.length > 0
		) {
			return undefined;
		}
		this.writerActive = true;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.writerActive = false;
			this.dispatch();
		};
	}

	async withRead<T>(fn: () => Promise<T> | T): Promise<T> {
		const release = await this.acquireRead();
		try {
			return await fn();
		} finally {
			release();
		}
	}

	async withWrite<T>(fn: () => Promise<T> | T): Promise<T> {
		const release = await this.acquireWrite();
		try {
			return await fn();
		} finally {
			release();
		}
	}

	private acquireRead(): Promise<() => void> {
		const immediate = this.tryAcquireRead();
		if (immediate) return Promise.resolve(immediate);
		return new Promise<() => void>((resolve) => {
			this.pendingReaders.push(() => {
				this.activeReaders++;
				let released = false;
				resolve(() => {
					if (released) return;
					released = true;
					this.activeReaders--;
					this.dispatch();
				});
			});
		});
	}

	private acquireWrite(): Promise<() => void> {
		const immediate = this.tryAcquireWrite();
		if (immediate) return Promise.resolve(immediate);
		return new Promise<() => void>((resolve) => {
			this.pendingWriters.push(() => {
				this.writerActive = true;
				let released = false;
				resolve(() => {
					if (released) return;
					released = true;
					this.writerActive = false;
					this.dispatch();
				});
			});
		});
	}

	private dispatch(): void {
		if (this.writerActive) return;
		if (this.pendingWriters.length > 0) {
			if (this.activeReaders === 0) {
				const nextWriter = this.pendingWriters.shift();
				nextWriter?.();
			}
			return;
		}
		while (this.pendingReaders.length > 0) {
			const nextReader = this.pendingReaders.shift();
			nextReader?.();
		}
	}
}
