import { describe, expect, it } from "vitest";
import {
	CHAT_ID_PATTERN,
	dispatchRoutes,
	matchRoute,
	POSITIVE_INT_PATTERN,
	route,
} from "../../../src/lib/server/route-match.js";

describe("matchRoute", () => {
	it("extracts typed parameters and validates patterns", () => {
		const id = "11111111-2222-3333-4444-555555555555";
		expect(
			matchRoute(`/api/chat/${id}/turns/stream`, "/api/chat/:id/turns/stream", {
				validators: { id: CHAT_ID_PATTERN },
			}),
		).toEqual({ id });

		expect(
			matchRoute(
				"/api/chat/terminal/turns/stream",
				"/api/chat/:id/turns/stream",
				{
					validators: { id: CHAT_ID_PATTERN },
				},
			),
		).toBeNull();

		expect(
			matchRoute(
				`/api/chat/files/${id}/page/12`,
				"/api/chat/files/:id/page/:page",
				{
					validators: { id: CHAT_ID_PATTERN, page: POSITIVE_INT_PATTERN },
				},
			),
		).toEqual({ id, page: "12" });
	});

	it("rejects encoded slashes, malformed percent encodings, and mismatched segment counts", () => {
		expect(
			matchRoute("/api/projects/foo%2Fbar", "/api/projects/:slug"),
		).toBeNull();
		expect(
			matchRoute("/api/projects/foo%5cbar", "/api/projects/:slug"),
		).toBeNull();
		expect(
			matchRoute("/api/projects/%E0%A4%A", "/api/projects/:slug"),
		).toBeNull();
		expect(matchRoute("/api/projects/my%20app", "/api/projects/:slug")).toEqual(
			{
				slug: "my app",
			},
		);
		expect(
			matchRoute("/api/projects/a/extra", "/api/projects/:slug"),
		).toBeNull();
	});
});

describe("dispatchRoutes", () => {
	it("distinguishes handled, method_not_allowed, and not_found cleanly", async () => {
		const calls: string[] = [];
		const routes = [
			route("GET", "/items/:id", ({ id }) => {
				calls.push(`GET:${id}`);
			}),
			route("DELETE", "/items/:id", ({ id }) => {
				calls.push(`DELETE:${id}`);
			}),
		];

		expect(await dispatchRoutes("/items/42", "GET", routes, undefined)).toEqual(
			{
				status: "handled",
			},
		);
		expect(calls).toEqual(["GET:42"]);

		expect(await dispatchRoutes("/items/42", "PUT", routes, undefined)).toEqual(
			{
				status: "method_not_allowed",
				allow: ["GET", "DELETE"],
			},
		);

		expect(await dispatchRoutes("/other/42", "GET", routes, undefined)).toEqual(
			{
				status: "not_found",
			},
		);
	});
});
