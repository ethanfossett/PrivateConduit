import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	createCodeWorktree,
	readCodeReview,
} from "../../../src/lib/daemon/workstation-git.js";

it("isolates work and makes the committed baseline available for review", async () => {
	const directory = await mkdtemp(join(tmpdir(), "conduit-workstation-"));
	const source = join(directory, "source");
	const root = join(directory, "worktrees");
	try {
		execFileSync("git", ["init", "--quiet", source]);
		const file = join(source, "notes.txt");
		await writeFile(file, "base");
		execFileSync("git", ["-C", source, "add", "notes.txt"]);
		execFileSync("git", [
			"-C",
			source,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.invalid",
			"commit",
			"--quiet",
			"-m",
			"Baseline",
		]);
		await writeFile(file, "existing edit");
		const task = await createCodeWorktree(source, root);
		expect(await readFile(join(task.directory, "notes.txt"), "utf8")).toBe(
			"base",
		);
		await writeFile(join(task.directory, "notes.txt"), "isolated edit");
		expect(await readFile(file, "utf8")).toBe("existing edit");
		expect(await readCodeReview(task.directory, root)).toMatchObject({
			branch: task.branch,
			subject: "Baseline",
			base: task.base,
			changed: expect.stringContaining("notes.txt"),
		});
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
