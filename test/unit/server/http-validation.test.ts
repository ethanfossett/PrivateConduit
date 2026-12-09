import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
	HttpValidationError,
	parseObject,
	readJsonObject,
	v,
} from "../../../src/lib/server/http-validation.js";

function fakeRequest(
	body: string,
	headers: Record<string, string> = {},
): IncomingMessage {
	const req = Readable.from([Buffer.from(body, "utf8")]) as IncomingMessage;
	req.headers = headers;
	return req;
}

describe("readJsonObject", () => {
	it("parses JSON objects and enforces content-type and object shape", async () => {
		const obj = await readJsonObject(
			fakeRequest('{"ok":true}', {
				"content-type": "application/json; charset=utf-8",
			}),
			{
				requireJsonContentType: { status: 415, message: "JSON required" },
			},
		);
		expect(obj).toEqual({ ok: true });

		await expect(
			readJsonObject(
				fakeRequest('{"ok":true}', { "content-type": "text/plain" }),
				{
					requireJsonContentType: { status: 415, message: "JSON required" },
				},
			),
		).rejects.toMatchObject({ status: 415, message: "JSON required" });

		await expect(
			readJsonObject(fakeRequest("[1,2,3]"), {
				invalidJsonMessage: "Bad body",
			}),
		).rejects.toMatchObject({ status: 400, message: "Bad body" });
	});
});

describe("parseObject", () => {
	const schema = {
		errorMessage: "Invalid payload",
		minKeys: 1,
		fields: {
			id: v.uuid().required(),
			count: v.int({ min: 0, max: 10 }).optional(),
			action: v.enumOf(["pin", "unpin"] as const).optional(),
		},
	};

	it("accepts valid objects and omits undefined optional keys", () => {
		const id = "a0000000-0000-4000-8000-000000000001";
		const parsed = parseObject({ id }, schema);
		expect(parsed).toEqual({ id });
		expect("count" in parsed).toBe(false);
	});

	it("rejects unknown keys, prototype keys, out-of-range ints, and missing required keys", () => {
		const id = "a0000000-0000-4000-8000-000000000001";
		expect(() => parseObject({ id, extra: 1 }, schema)).toThrow(
			HttpValidationError,
		);
		expect(() =>
			parseObject(JSON.parse(`{"id":"${id}","__proto__":{}}`), schema),
		).toThrow(HttpValidationError);
		expect(() => parseObject({ id, count: 11 }, schema)).toThrow(
			HttpValidationError,
		);
		expect(() => parseObject({ count: 1 }, schema)).toThrow(
			HttpValidationError,
		);
		expect(() => parseObject({}, schema)).toThrow(HttpValidationError);
	});

	it("preserves custom nested HttpValidationError messages", () => {
		const nestedSchema = {
			errorMessage: "Generic error",
			fields: {
				prompt: v.string().required(),
				items: v
					.custom(() => {
						throw new HttpValidationError(400, "Specific nested error");
					})
					.required(),
			},
		};
		expect(() => parseObject({ items: [] }, nestedSchema)).toThrow(
			"Generic error",
		);
		expect(() =>
			parseObject({ prompt: "hi", items: [] }, nestedSchema),
		).toThrow("Specific nested error");
	});
});
