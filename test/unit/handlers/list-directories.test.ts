import * as fs from "node:fs/promises";
import * as os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleListDirectories } from "../../../src/lib/handlers/settings.js";
import { createMockHandlerDeps } from "../../helpers/mock-factories.js";

vi.mock("node:fs/promises");

// biome-ignore lint/suspicious/noExplicitAny: test helper returns untyped relay messages
function lastSent(deps: ReturnType<typeof createMockHandlerDeps>): any {
	const calls = vi.mocked(deps.wsHandler.sendTo).mock.calls;
	return calls[calls.length - 1]?.[1];
}

const origAllowedRoots = process.env["CONDUIT_ALLOWED_ROOTS"];

beforeEach(() => {
	vi.clearAllMocks();
	delete process.env["CONDUIT_ALLOWED_ROOTS"];
});

afterEach(() => {
	if (origAllowedRoots === undefined) {
		delete process.env["CONDUIT_ALLOWED_ROOTS"];
	} else {
		process.env["CONDUIT_ALLOWED_ROOTS"] = origAllowedRoots;
	}
});

describe("handleListDirectories", () => {
	it("returns directories matching prefix within an allowed root", async () => {
		process.env["CONDUIT_ALLOWED_ROOTS"] = "/Users/me";
		const deps = createMockHandlerDeps();
		vi.mocked(fs.readdir).mockResolvedValue([
			{ name: "personal", isDirectory: () => true, isFile: () => false },
			{ name: "work", isDirectory: () => true, isFile: () => false },
			{ name: "notes.txt", isDirectory: () => false, isFile: () => true },
			// biome-ignore lint/suspicious/noExplicitAny: mock Dirent objects
		] as any);

		await handleListDirectories(deps, "c1", { path: "/Users/me/p" });

		expect(fs.readdir).toHaveBeenCalledWith("/Users/me", {
			withFileTypes: true,
		});
		const msg = lastSent(deps);
		expect(msg.type).toBe("directory_list");
		expect(msg.entries).toEqual(["/Users/me/personal/"]);
	});

	it("returns all non-hidden directories when prefix is empty (trailing slash)", async () => {
		process.env["CONDUIT_ALLOWED_ROOTS"] = "/project";
		const deps = createMockHandlerDeps();
		vi.mocked(fs.readdir).mockResolvedValue([
			{ name: "src", isDirectory: () => true, isFile: () => false },
			{ name: "docs", isDirectory: () => true, isFile: () => false },
			{ name: ".git", isDirectory: () => true, isFile: () => false },
			// biome-ignore lint/suspicious/noExplicitAny: mock Dirent objects
		] as any);

		await handleListDirectories(deps, "c1", { path: "/project/" });

		const msg = lastSent(deps);
		expect(msg.entries).toEqual(["/project/src/", "/project/docs/"]);
	});

	it("includes hidden dirs when prefix starts with dot inside an allowed root", async () => {
		process.env["CONDUIT_ALLOWED_ROOTS"] = "/project";
		const deps = createMockHandlerDeps();
		vi.mocked(fs.readdir).mockResolvedValue([
			{ name: ".git", isDirectory: () => true, isFile: () => false },
			{ name: ".config", isDirectory: () => true, isFile: () => false },
			{ name: "src", isDirectory: () => true, isFile: () => false },
			// biome-ignore lint/suspicious/noExplicitAny: mock Dirent objects
		] as any);

		await handleListDirectories(deps, "c1", { path: "/project/." });

		const msg = lastSent(deps);
		expect(msg.entries).toEqual(["/project/.git/", "/project/.config/"]);
	});

	it("returns empty entries for non-existent/out-of-allowlist directory without calling readdir", async () => {
		process.env["CONDUIT_ALLOWED_ROOTS"] = "/project";
		const deps = createMockHandlerDeps();

		await handleListDirectories(deps, "c1", { path: "/nonexistent/foo" });

		expect(fs.readdir).not.toHaveBeenCalled();
		const msg = lastSent(deps);
		expect(msg.type).toBe("directory_list");
		expect(msg.entries).toEqual([]);
	});

	it("resolves ~ and returns only segments leading to allowed roots without calling readdir on $HOME", async () => {
		const home = os.homedir();
		process.env["CONDUIT_ALLOWED_ROOTS"] = `${home}/src:${home}/Projects`;
		const deps = createMockHandlerDeps();

		await handleListDirectories(deps, "c1", { path: "~/s" });

		expect(fs.readdir).not.toHaveBeenCalled();
		const msg = lastSent(deps);
		expect(msg.entries).toEqual([`${home}/src/`]);
	});

	it("never leaks sibling directories or dotfiles when browsing ~/", async () => {
		const home = os.homedir();
		process.env["CONDUIT_ALLOWED_ROOTS"] = `${home}/Projects`;
		const deps = createMockHandlerDeps();

		await handleListDirectories(deps, "c1", { path: "~/" });

		expect(fs.readdir).not.toHaveBeenCalled();
		const msg = lastSent(deps);
		expect(msg.entries).toEqual([`${home}/Projects/`]);
	});

	it("blocks hard-blocked system and sensitive directories without calling readdir", async () => {
		process.env["CONDUIT_ALLOWED_ROOTS"] = "/project";
		const deps = createMockHandlerDeps();

		for (const blocked of [
			"/etc/",
			"/root/",
			"/proc/",
			"~/.ssh/",
			"/var/run/",
		]) {
			vi.clearAllMocks();
			await handleListDirectories(deps, "c1", { path: blocked });
			expect(fs.readdir, blocked).not.toHaveBeenCalled();
			expect(lastSent(deps).entries, blocked).toEqual([]);
		}
	});

	it("caps results at 50", async () => {
		process.env["CONDUIT_ALLOWED_ROOTS"] = "/test";
		const deps = createMockHandlerDeps();
		const entries = Array.from({ length: 60 }, (_, i) => ({
			name: `dir${String(i).padStart(3, "0")}`,
			isDirectory: () => true,
			isFile: () => false,
		}));
		// biome-ignore lint/suspicious/noExplicitAny: mock Dirent objects
		vi.mocked(fs.readdir).mockResolvedValue(entries as any);

		await handleListDirectories(deps, "c1", { path: "/test/" });

		const msg = lastSent(deps);
		expect(msg.entries).toHaveLength(50);
	});

	it("returns empty for empty path or NUL bytes without calling readdir", async () => {
		process.env["CONDUIT_ALLOWED_ROOTS"] = "/project";
		const deps = createMockHandlerDeps();

		await handleListDirectories(deps, "c1", { path: "" });
		expect(fs.readdir).not.toHaveBeenCalled();
		expect(lastSent(deps).entries).toEqual([]);

		await handleListDirectories(deps, "c1", { path: "/project/\0bad" });
		expect(fs.readdir).not.toHaveBeenCalled();
		expect(lastSent(deps).entries).toEqual([]);
	});
});
