import type { IncomingMessage } from "node:http";
import { readRawBody } from "./http-utils.js";

export class HttpValidationError extends Error {
	constructor(
		readonly status: number,
		message: string,
		readonly code = "BAD_REQUEST",
	) {
		super(message);
		this.name = "HttpValidationError";
	}
}

class FieldInvalidError extends Error {
	constructor() {
		super("Invalid field");
		this.name = "FieldInvalidError";
	}
}

export interface ReadJsonOptions {
	maxBytes?: number | undefined;
	invalidJsonMessage?: string | undefined;
	requireJsonContentType?: { status: number; message: string } | undefined;
}

export async function readJsonObject(
	req: IncomingMessage,
	options?: ReadJsonOptions,
): Promise<Record<string, unknown>> {
	if (options?.requireJsonContentType) {
		const contentType = req.headers["content-type"]?.split(";")[0]?.trim();
		if (contentType !== "application/json") {
			throw new HttpValidationError(
				options.requireJsonContentType.status,
				options.requireJsonContentType.message,
			);
		}
	}
	const maxBytes = options?.maxBytes ?? 256 * 1024;
	const invalidMessage = options?.invalidJsonMessage ?? "Invalid JSON";
	let raw: Buffer;
	try {
		raw = await readRawBody(req, maxBytes);
	} catch {
		throw new HttpValidationError(400, invalidMessage);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw.toString("utf8"));
	} catch {
		throw new HttpValidationError(400, invalidMessage);
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new HttpValidationError(400, invalidMessage);
	}
	return parsed as Record<string, unknown>;
}

export interface FieldSpec<T, Required extends boolean = boolean> {
	required?: Required;
	parse: (value: unknown) => T;
}

type InferField<S> = S extends FieldSpec<infer T, boolean> ? T : never;
type RequiredFieldKeys<F extends Record<string, FieldSpec<unknown, boolean>>> =
	{
		[K in keyof F]: F[K] extends FieldSpec<unknown, true> ? K : never;
	}[keyof F];
type OptionalFieldKeys<F extends Record<string, FieldSpec<unknown, boolean>>> =
	Exclude<keyof F, RequiredFieldKeys<F>>;

export type InferObject<F extends Record<string, FieldSpec<unknown, boolean>>> =
	{
		[K in RequiredFieldKeys<F>]: InferField<F[K]>;
	} & {
		[K in OptionalFieldKeys<F>]?: InferField<F[K]>;
	};

export interface ObjectSchema<
	F extends Record<string, FieldSpec<unknown, boolean>>,
> {
	fields: F;
	errorMessage: string;
	minKeys?: number | undefined;
	refine?:
		| ((parsed: InferObject<F>, raw: Record<string, unknown>) => boolean)
		| undefined;
}

function hasHttpStatus(error: unknown): boolean {
	return (
		error instanceof Error &&
		typeof (error as { status?: unknown }).status === "number"
	);
}

export function parseObject<
	F extends Record<string, FieldSpec<unknown, boolean>>,
>(raw: Record<string, unknown>, schema: ObjectSchema<F>): InferObject<F> {
	const keys = Object.keys(raw);
	if (schema.minKeys !== undefined && keys.length < schema.minKeys) {
		throw new HttpValidationError(400, schema.errorMessage);
	}

	// Reject any unknown keys (including prototype-polluting names)
	for (const key of keys) {
		if (!Object.hasOwn(schema.fields, key)) {
			throw new HttpValidationError(400, schema.errorMessage);
		}
	}

	// Enforce required keys before running nested custom field parsers
	for (const [key, spec] of Object.entries(schema.fields)) {
		if (spec.required && raw[key] === undefined) {
			throw new HttpValidationError(400, schema.errorMessage);
		}
	}

	const result: Record<string, unknown> = {};
	for (const [key, spec] of Object.entries(schema.fields)) {
		const value = raw[key];
		if (value === undefined) continue;
		try {
			result[key] = spec.parse(value);
		} catch (err) {
			if (err instanceof FieldInvalidError) {
				throw new HttpValidationError(400, schema.errorMessage);
			}
			if (err instanceof HttpValidationError || hasHttpStatus(err)) {
				throw err;
			}
			throw new HttpValidationError(400, schema.errorMessage);
		}
	}

	const typed = result as InferObject<F>;
	if (schema.refine && !schema.refine(typed, raw)) {
		throw new HttpValidationError(400, schema.errorMessage);
	}
	return typed;
}

export const UUID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function isUuid(value: unknown): value is string {
	return typeof value === "string" && UUID_PATTERN.test(value);
}

function makeField<T>(parse: (value: unknown) => T) {
	return {
		required: (): FieldSpec<T, true> => ({ required: true, parse }),
		optional: (): FieldSpec<T, false> => ({ required: false, parse }),
		parse,
	};
}

export const v = {
	string(options?: {
		maxLength?: number;
		nonEmptyTrimmed?: boolean;
		pattern?: RegExp;
		startsWith?: string;
	}) {
		return makeField<string>((value) => {
			if (typeof value !== "string") throw new FieldInvalidError();
			if (options?.nonEmptyTrimmed && !value.trim()) {
				throw new FieldInvalidError();
			}
			if (
				options?.maxLength !== undefined &&
				value.length > options.maxLength
			) {
				throw new FieldInvalidError();
			}
			if (options?.pattern && !options.pattern.test(value)) {
				throw new FieldInvalidError();
			}
			if (options?.startsWith && !value.startsWith(options.startsWith)) {
				throw new FieldInvalidError();
			}
			return value;
		});
	},

	uuid() {
		return makeField<string>((value) => {
			if (!isUuid(value)) throw new FieldInvalidError();
			return value;
		});
	},

	boolean() {
		return makeField<boolean>((value) => {
			if (typeof value !== "boolean") throw new FieldInvalidError();
			return value;
		});
	},

	literal<const T extends string | number | boolean>(expected: T) {
		return makeField<T>((value) => {
			if (value !== expected) throw new FieldInvalidError();
			return expected;
		});
	},

	int(options?: { min?: number; max?: number; safe?: boolean }) {
		return makeField<number>((value) => {
			if (typeof value !== "number") throw new FieldInvalidError();
			if (
				options?.safe ? !Number.isSafeInteger(value) : !Number.isInteger(value)
			) {
				throw new FieldInvalidError();
			}
			if (options?.min !== undefined && value < options.min) {
				throw new FieldInvalidError();
			}
			if (options?.max !== undefined && value > options.max) {
				throw new FieldInvalidError();
			}
			return value;
		});
	},

	enumOf<const T extends readonly string[]>(values: T) {
		return makeField<T[number]>((value) => {
			if (typeof value !== "string" || !values.includes(value)) {
				throw new FieldInvalidError();
			}
			return value as T[number];
		});
	},

	array<T>(
		itemFn: (item: unknown) => T,
		options?: { minLength?: number; maxLength?: number },
	) {
		return makeField<T[]>((value) => {
			if (!Array.isArray(value)) throw new FieldInvalidError();
			if (
				options?.minLength !== undefined &&
				value.length < options.minLength
			) {
				throw new FieldInvalidError();
			}
			if (
				options?.maxLength !== undefined &&
				value.length > options.maxLength
			) {
				throw new FieldInvalidError();
			}
			return value.map(itemFn);
		});
	},

	custom<T>(parse: (value: unknown) => T) {
		return makeField<T>(parse);
	},
};
