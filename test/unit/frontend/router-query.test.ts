// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
	clearTransitionLog,
	getCurrentRoute,
	getTransitionLog,
	navigate,
	replaceRoute,
	routerState,
} from "../../../src/lib/frontend/stores/router.svelte.js";

describe("router.svelte.ts query-string navigation & popstate (H17)", () => {
	beforeEach(() => {
		clearTransitionLog();
		window.history.replaceState(null, "", "/");
		routerState.path = "/";
		routerState.search = "";
	});

	it("navigates between query strings on the same pathname (/chat?c=A -> /chat?c=B)", () => {
		navigate("/chat?c=chat-A");
		expect(routerState.path).toBe("/chat");
		expect(routerState.search).toBe("?c=chat-A");
		expect(window.location.search).toBe("?c=chat-A");
		expect(getCurrentRoute()).toEqual({ page: "conversation" });

		navigate("/chat?c=chat-B");
		expect(routerState.path).toBe("/chat");
		expect(routerState.search).toBe("?c=chat-B");
		expect(window.location.search).toBe("?c=chat-B");

		const log = getTransitionLog();
		expect(log.at(-1)).toMatchObject({
			from: "/chat?c=chat-A",
			to: "/chat?c=chat-B",
		});
	});

	it("skips duplicate navigation when both pathname and query match", () => {
		navigate("/chat?c=same");
		const before = getTransitionLog().length;
		navigate("/chat?c=same");
		expect(getTransitionLog().length).toBe(before);
	});

	it("updates search on replaceRoute and popstate", () => {
		replaceRoute("/auth?next=%2Fchat");
		expect(routerState.path).toBe("/auth");
		expect(routerState.search).toBe("?next=%2Fchat");

		window.history.replaceState(null, "", "/chat?c=from-history");
		window.dispatchEvent(new PopStateEvent("popstate"));
		expect(routerState.path).toBe("/chat");
		expect(routerState.search).toBe("?c=from-history");
	});
});
