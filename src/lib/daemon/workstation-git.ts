import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

async function git(directory: string, ...args: string[]): Promise<string> {
	const { stdout } = await exec(
		"git",
		["--no-optional-locks", "-C", directory, ...args],
		{
			timeout: 15_000,
			maxBuffer: 1024 * 1024,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		},
	);
	return stdout.trim();
}

export async function createCodeWorktree(source: string, root: string) {
	const name = `task-${randomUUID().slice(0, 12)}`;
	const directory = join(root, name);
	const branch = `conduit/${name}`;
	const base = await git(source, "rev-parse", "HEAD");
	await mkdir(root, { recursive: true, mode: 0o700 });
	// Use the committed base and leave all changes in the source checkout alone.
	await git(
		source,
		"-c",
		"core.hooksPath=/dev/null",
		"worktree",
		"add",
		"-b",
		branch,
		directory,
		base,
	);
	await writeFile(
		join(root, `${name}.json`),
		JSON.stringify({ base, source }),
		{ mode: 0o600, flag: "wx" },
	);
	return { directory, branch, base };
}

export async function readCodeReview(directory: string, root: string) {
	const [branch, head, subject, upstream] = await Promise.all([
		git(directory, "branch", "--show-current"),
		git(directory, "rev-parse", "HEAD"),
		git(directory, "log", "-1", "--format=%s"),
		git(directory, "rev-parse", "--abbrev-ref", "@{upstream}").catch(() => ""),
	]);
	let base: string | undefined;
	if (
		dirname(directory) === root &&
		/^task-[0-9a-f-]+$/.test(basename(directory))
	) {
		const metadata: unknown = await readFile(
			join(root, `${basename(directory)}.json`),
			"utf8",
		)
			.then(JSON.parse)
			.catch(() => null);
		if (
			metadata &&
			typeof metadata === "object" &&
			"base" in metadata &&
			typeof metadata.base === "string" &&
			/^[0-9a-f]{40,64}$/.test(metadata.base)
		)
			base = metadata.base;
	}
	const [divergence, changed] = await Promise.all([
		upstream
			? git(
					directory,
					"rev-list",
					"--left-right",
					"--count",
					"HEAD...@{upstream}",
				).catch(() => "")
			: "",
		base
			? git(directory, "diff", "--name-status", base, "--").catch(() => "")
			: "",
	]);
	const [ahead, behind] = divergence ? divergence.split(/\s+/).map(Number) : [];
	return {
		directory,
		branch,
		head,
		subject,
		upstream,
		ahead,
		behind,
		base,
		changed,
	};
}
