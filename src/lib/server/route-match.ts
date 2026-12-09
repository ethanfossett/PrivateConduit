type ExtractParams<Path extends string> =
	Path extends `${string}:${infer Param}/${infer Rest}`
		? Param | ExtractParams<`/${Rest}`>
		: Path extends `${string}:${infer Param}`
			? Param
			: never;

export type RouteParams<Path extends string> = Record<
	ExtractParams<Path>,
	string
>;

export type ParamValidator = RegExp | ((value: string) => boolean);

export interface MatchRouteOptions<K extends string = string> {
	validators?: Partial<Record<K, ParamValidator>> | undefined;
	decode?: boolean | undefined;
}

export type HttpMethod = "GET" | "POST" | "DELETE" | "PUT" | "PATCH" | "HEAD";

export type DispatchOutcome =
	| { status: "handled" }
	| { status: "method_not_allowed"; allow: HttpMethod[] }
	| { status: "not_found" };

export interface RouteEntry<Ctx> {
	method: HttpMethod;
	pattern: string;
	validators?: Partial<Record<string, ParamValidator>> | undefined;
	decode?: boolean | undefined;
	handler: (params: Record<string, string>, ctx: Ctx) => Promise<void> | void;
}

export const CHAT_ID_PATTERN = /^[0-9a-f-]{36}$/;
export const POSITIVE_INT_PATTERN = /^\d+$/;

const ENCODED_SLASH_PATTERN = /%2f|%5c/i;

function isValidParam(value: string, validator?: ParamValidator): boolean {
	if (!validator) return true;
	return validator instanceof RegExp ? validator.test(value) : validator(value);
}

export function matchRoute<Path extends string>(
	pathname: string,
	pattern: Path,
	options?: MatchRouteOptions<ExtractParams<Path>>,
): RouteParams<Path> | null {
	const pathSegments = pathname.split("/");
	const patternSegments = pattern.split("/");
	if (pathSegments.length !== patternSegments.length) {
		return null;
	}

	const params: Record<string, string> = {};
	const decode = options?.decode !== false;
	const validators = options?.validators as
		| Partial<Record<string, ParamValidator>>
		| undefined;

	for (let i = 0; i < patternSegments.length; i++) {
		const expected = patternSegments[i];
		const actual = pathSegments[i];
		if (expected === undefined || actual === undefined) return null;

		if (expected.startsWith(":")) {
			const name = expected.slice(1);
			if (!actual) return null;
			let value = actual;
			if (decode) {
				if (ENCODED_SLASH_PATTERN.test(actual)) return null;
				try {
					value = decodeURIComponent(actual);
				} catch {
					return null;
				}
				if (!value) return null;
			}
			if (!isValidParam(value, validators?.[name])) {
				return null;
			}
			params[name] = value;
		} else if (expected !== actual) {
			return null;
		}
	}

	return params as RouteParams<Path>;
}

export function route<Path extends string, Ctx>(
	method: HttpMethod,
	pattern: Path,
	handler: (params: RouteParams<Path>, ctx: Ctx) => Promise<void> | void,
	options?: MatchRouteOptions<ExtractParams<Path>>,
): RouteEntry<Ctx> {
	return {
		method,
		pattern,
		...(options?.validators && {
			validators: options.validators as Partial<Record<string, ParamValidator>>,
		}),
		...(options?.decode !== undefined && { decode: options.decode }),
		handler: (params, ctx) => handler(params as RouteParams<Path>, ctx),
	};
}

export async function dispatchRoutes<Ctx>(
	pathname: string,
	method: string | undefined,
	routes: readonly RouteEntry<Ctx>[],
	ctx: Ctx,
): Promise<DispatchOutcome> {
	const allowed = new Set<HttpMethod>();
	for (const entry of routes) {
		const params = matchRoute(pathname, entry.pattern, {
			validators: entry.validators,
			decode: entry.decode,
		});
		if (!params) continue;
		if (entry.method === method) {
			await entry.handler(params, ctx);
			return { status: "handled" };
		}
		allowed.add(entry.method);
	}
	if (allowed.size > 0) {
		return { status: "method_not_allowed", allow: [...allowed] };
	}
	return { status: "not_found" };
}
