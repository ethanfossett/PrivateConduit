export interface ChatErrorOptions {
	code?: string;
	details?: Record<string, unknown>;
}

export class ChatError extends Error {
	readonly code?: string;
	readonly details?: Record<string, unknown>;

	constructor(
		readonly status: number,
		message: string,
		options?: ChatErrorOptions,
	) {
		super(message);
		if (options?.code !== undefined) this.code = options.code;
		if (options?.details !== undefined) this.details = options.details;
	}
}
