// ─── VCS Handlers ────────────────────────────────────────────────────────────
// Authoritative local git status/diff/mutations via workstation-git.ts with
// graceful fallback to OpenCode's /api/vcs endpoints for non-git workspaces
// (e.g. Playwright replay fixtures).

import {
	commitStaged,
	discardFile,
	getGitDiff,
	getGitStatus,
	isGitRepository,
	stageFiles,
	switchBranch,
	unstageFiles,
	VcsGitError,
} from "../daemon/workstation-git.js";
import { RelayError } from "../errors.js";
import { isSessionReadOnly } from "../relay/sse-wiring.js";
import {
	isSensitiveFilePath,
	resolveContainedPath,
} from "../server/path-containment.js";
import type { RelayMessage } from "../types.js";
import type {
	VcsActionName,
	VcsActionResultMessage,
	VcsDiffEntry,
	VcsDiffMessage,
	VcsInfoMessage,
	VcsPayloadMap,
} from "../vcs-types.js";
import { resolveSession } from "./resolve-session.js";
import type { HandlerDeps } from "./types.js";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function redactSensitiveDiffEntry(entry: VcsDiffEntry): VcsDiffEntry {
	if (
		process.env["CONDUIT_ALLOW_SENSITIVE_FILES"] === "1" ||
		!isSensitiveFilePath(entry.path)
	) {
		return entry;
	}
	return {
		...entry,
		diff: [
			`diff --git a/${entry.path} b/${entry.path}`,
			`--- a/${entry.path}`,
			`+++ b/${entry.path}`,
			"# Sensitive file preview suppressed",
		].join("\n"),
		additions: 0,
		deletions: 0,
	};
}

function redactSensitiveDiffs(diffs: VcsDiffEntry[]): VcsDiffEntry[] {
	if (process.env["CONDUIT_ALLOW_SENSITIVE_FILES"] === "1") return diffs;
	return diffs.map(redactSensitiveDiffEntry);
}

function assertNotReadOnlyForVcs(
	deps: HandlerDeps,
	clientId: string,
	action: VcsActionName,
): boolean {
	const activeSession = resolveSession(deps, clientId);
	if (
		isSessionReadOnly(activeSession, deps.overrides, () =>
			deps.sessionMgr?.getSessionParentMap?.(),
		)
	) {
		sendActionError(
			deps,
			clientId,
			action,
			new VcsGitError(
				"Read-Only mode is active for this session. Disable Read-Only mode to modify git state.",
				"READ_ONLY_BLOCKED",
				403,
			),
		);
		return false;
	}
	return true;
}

function summarizePatch(path: string, patch: string): VcsDiffEntry {
	let additions = 0;
	let deletions = 0;
	let status = "modified";

	for (const line of patch.split("\n")) {
		if (line.startsWith("new file mode")) {
			status = "added";
		} else if (line.startsWith("deleted file mode")) {
			status = "deleted";
		} else if (line.startsWith("rename from ")) {
			status = "renamed";
		} else if (line.startsWith("+") && !line.startsWith("+++ ")) {
			additions++;
		} else if (line.startsWith("-") && !line.startsWith("--- ")) {
			deletions++;
		}
	}

	return {
		path,
		diff: patch,
		additions,
		deletions,
		status,
	};
}

async function fetchSessionDiffs(
	deps: HandlerDeps,
	sessionId: string | undefined,
): Promise<Array<{ path: string; diff: string }>> {
	if (!sessionId) return [];
	if (typeof deps.client.getSessionDiff !== "function") return [];
	try {
		const res = await deps.client.getSessionDiff(sessionId);
		return Array.isArray(res?.diffs) ? res.diffs : [];
	} catch {
		return [];
	}
}

async function buildVcsInfo(
	deps: HandlerDeps,
	sessionId: string | undefined,
): Promise<VcsInfoMessage> {
	const projectDir = deps.config.projectDir;
	const [inGitRepo, sessionDiffs] = await Promise.all([
		isGitRepository(projectDir),
		fetchSessionDiffs(deps, sessionId),
	]);

	const sessionFiles = Array.from(
		new Set(sessionDiffs.map((d) => d.path).filter((p) => p.length > 0)),
	);

	if (inGitRepo) {
		const status = await getGitStatus(projectDir);
		return {
			type: "vcs_info",
			provider: "git",
			...(status.branch !== undefined && { branch: status.branch }),
			...(status.currentBranch !== undefined && {
				currentBranch: status.currentBranch,
			}),
			...(status.defaultBranch !== undefined && {
				defaultBranch: status.defaultBranch,
			}),
			branches: status.branches,
			...(status.ahead !== undefined && { ahead: status.ahead }),
			...(status.behind !== undefined && { behind: status.behind }),
			isGitRepo: true,
			files: status.files,
			stagedFiles: status.stagedFiles,
			unstagedFiles: status.unstagedFiles,
			sessionFiles,
		};
	}

	// Non-git fallback (e.g. Playwright replay mock fixtures)
	const [info, files] = await Promise.all([
		deps.client.getVcs().catch(
			(): {
				provider?: string;
				branch?: string;
				defaultBranch?: string;
			} => ({}),
		),
		deps.client.getFileStatus().catch(() => []),
	]);

	return {
		type: "vcs_info",
		...info,
		...(info.branch !== undefined && { currentBranch: info.branch }),
		isGitRepo: false,
		files,
		stagedFiles: [],
		unstagedFiles: files,
		sessionFiles,
	};
}

function sendActionError(
	deps: HandlerDeps,
	clientId: string,
	action: VcsActionName,
	err: unknown,
): void {
	const code = err instanceof VcsGitError ? err.code : "VCS_ACTION_FAILED";
	const message = err instanceof Error ? err.message : "VCS operation failed.";
	const msg: VcsActionResultMessage = {
		type: "vcs_action_result",
		action,
		ok: false,
		code,
		message,
	};
	deps.wsHandler.sendTo(clientId, msg as unknown as RelayMessage);
}

async function broadcastUpdatedVcsInfo(
	deps: HandlerDeps,
	clientId: string,
): Promise<void> {
	try {
		const sessionId = resolveSession(deps, clientId);
		const info = await buildVcsInfo(deps, sessionId);
		deps.wsHandler.broadcast(info as unknown as RelayMessage);
	} catch (err) {
		deps.log.warn(`Failed to refresh VCS info after mutation: ${err}`);
	}
}

// ─── Read Handlers ───────────────────────────────────────────────────────────

export async function handleGetVcs(
	deps: HandlerDeps,
	clientId: string,
	payload: VcsPayloadMap["get_vcs"],
): Promise<void> {
	try {
		const sessionId = payload.sessionId ?? resolveSession(deps, clientId);
		const info = await buildVcsInfo(deps, sessionId);
		deps.wsHandler.sendTo(clientId, info as unknown as RelayMessage);
	} catch (err) {
		deps.log.warn(`VCS info failed: ${err}`);
		deps.wsHandler.sendTo(
			clientId,
			RelayError.fromCaught(err, "VCS_FAILED").toMessage(),
		);
	}
}

export async function handleGetVcsDiff(
	deps: HandlerDeps,
	clientId: string,
	payload: VcsPayloadMap["get_vcs_diff"],
): Promise<void> {
	const mode = payload.mode ?? "working";
	const projectDir = deps.config.projectDir;

	try {
		// Validate path filter up front when provided
		let safeFilterPath: string | undefined;
		if (payload.path !== undefined) {
			if (
				payload.path.includes("\0") ||
				payload.path.startsWith("-") ||
				payload.path.trim() === "" ||
				payload.path.trim() === "."
			) {
				deps.wsHandler.sendTo(clientId, {
					type: "error",
					code: "FORBIDDEN_PATH",
					message: "Invalid repository file path.",
					statusCode: 403,
				});
				return;
			}
			const contained = resolveContainedPath(projectDir, payload.path, {
				allowMissing: true,
			});
			if (!contained.ok) {
				deps.wsHandler.sendTo(clientId, {
					type: "error",
					code: "FORBIDDEN_PATH",
					message: contained.reason,
					statusCode: 403,
				});
				return;
			}
			safeFilterPath = contained.relativePath.replace(/\\/g, "/");
		}

		if (mode === "session") {
			const sessionId = payload.sessionId ?? resolveSession(deps, clientId);
			const sessionDiffs = await fetchSessionDiffs(deps, sessionId);
			const nonEmptyPatchDiffs = sessionDiffs.filter(
				(d) => d.diff && d.diff.trim().length > 0,
			);

			let diffs: VcsDiffEntry[];
			if (nonEmptyPatchDiffs.length > 0) {
				diffs = nonEmptyPatchDiffs
					.filter((d) => !safeFilterPath || d.path === safeFilterPath)
					.map((d) => summarizePatch(d.path, d.diff));
			} else {
				const sessionPathSet = new Set(
					sessionDiffs.map((d) => d.path).filter((p) => p.length > 0),
				);
				if (sessionPathSet.size === 0) {
					diffs = [];
				} else {
					const workingDiffs = (await isGitRepository(projectDir))
						? await getGitDiff(projectDir, {
								mode: "working",
								...(payload.context !== undefined && {
									context: payload.context,
								}),
								...(safeFilterPath !== undefined && { path: safeFilterPath }),
							})
						: await deps.client
								.getVcsDiff({
									mode: "working",
									...(payload.context !== undefined && {
										context: payload.context,
									}),
								})
								.catch(() => []);
					diffs = workingDiffs.filter(
						(d) =>
							sessionPathSet.has(d.path) &&
							(!safeFilterPath || d.path === safeFilterPath),
					);
				}
			}

			const msg: VcsDiffMessage = {
				type: "vcs_diff",
				mode: "session",
				diffs: redactSensitiveDiffs(diffs),
			};
			deps.wsHandler.sendTo(clientId, msg as unknown as RelayMessage);
			return;
		}

		const inGitRepo = await isGitRepository(projectDir);
		if (inGitRepo) {
			const diffs = await getGitDiff(projectDir, {
				mode,
				...(payload.base !== undefined && { base: payload.base }),
				...(payload.context !== undefined && { context: payload.context }),
				...(safeFilterPath !== undefined && { path: safeFilterPath }),
			});
			const msg: VcsDiffMessage = {
				type: "vcs_diff",
				mode,
				diffs: redactSensitiveDiffs(diffs),
			};
			deps.wsHandler.sendTo(clientId, msg as unknown as RelayMessage);
			return;
		}

		// Non-git fallback (e.g. OpenCode replay mock)
		const clientMode: "working" | "branch" | "committed" | undefined =
			payload.mode === undefined
				? undefined
				: payload.mode === "branch" || payload.mode === "committed"
					? payload.mode
					: "working";
		const rawDiffs = await deps.client.getVcsDiff({
			...(clientMode !== undefined && { mode: clientMode }),
			...(payload.base !== undefined && { base: payload.base }),
			...(payload.context !== undefined && { context: payload.context }),
		});
		const diffs = redactSensitiveDiffs(
			safeFilterPath
				? rawDiffs.filter((d) => d.path === safeFilterPath)
				: rawDiffs,
		);
		const msg: VcsDiffMessage = { type: "vcs_diff", mode, diffs };
		deps.wsHandler.sendTo(clientId, msg as unknown as RelayMessage);
	} catch (err) {
		if (err instanceof VcsGitError) {
			deps.wsHandler.sendTo(clientId, {
				type: "error",
				code: err.code,
				message: err.message,
				statusCode: err.statusCode,
			});
			return;
		}
		deps.log.warn(`VCS diff failed: ${err}`);
		deps.wsHandler.sendTo(
			clientId,
			RelayError.fromCaught(err, "VCS_DIFF_FAILED").toMessage(),
		);
	}
}

// ─── Mutating Action Handlers ────────────────────────────────────────────────

export async function handleVcsStage(
	deps: HandlerDeps,
	clientId: string,
	payload: VcsPayloadMap["vcs_stage"],
): Promise<void> {
	if (!assertNotReadOnlyForVcs(deps, clientId, "vcs_stage")) return;
	const projectDir = deps.config.projectDir;
	try {
		if (!(await isGitRepository(projectDir))) {
			throw new VcsGitError(
				"Project directory is not a git repository.",
				"VCS_NOT_A_REPO",
				400,
			);
		}
		await stageFiles(projectDir, {
			...(payload.path !== undefined && { path: payload.path }),
			...(payload.all !== undefined && { all: payload.all }),
		});
		const ack: VcsActionResultMessage = {
			type: "vcs_action_result",
			action: "vcs_stage",
			ok: true,
			message: payload.all
				? "Staged all changes."
				: `Staged ${payload.path ?? "file"}.`,
		};
		deps.wsHandler.sendTo(clientId, ack as unknown as RelayMessage);
		await broadcastUpdatedVcsInfo(deps, clientId);
	} catch (err) {
		deps.log.warn(`VCS stage failed: ${err}`);
		sendActionError(deps, clientId, "vcs_stage", err);
	}
}

export async function handleVcsUnstage(
	deps: HandlerDeps,
	clientId: string,
	payload: VcsPayloadMap["vcs_unstage"],
): Promise<void> {
	if (!assertNotReadOnlyForVcs(deps, clientId, "vcs_unstage")) return;
	const projectDir = deps.config.projectDir;
	try {
		if (!(await isGitRepository(projectDir))) {
			throw new VcsGitError(
				"Project directory is not a git repository.",
				"VCS_NOT_A_REPO",
				400,
			);
		}
		await unstageFiles(projectDir, {
			...(payload.path !== undefined && { path: payload.path }),
			...(payload.all !== undefined && { all: payload.all }),
		});
		const ack: VcsActionResultMessage = {
			type: "vcs_action_result",
			action: "vcs_unstage",
			ok: true,
			message: payload.all
				? "Unstaged all changes."
				: `Unstaged ${payload.path ?? "file"}.`,
		};
		deps.wsHandler.sendTo(clientId, ack as unknown as RelayMessage);
		await broadcastUpdatedVcsInfo(deps, clientId);
	} catch (err) {
		deps.log.warn(`VCS unstage failed: ${err}`);
		sendActionError(deps, clientId, "vcs_unstage", err);
	}
}

export async function handleVcsDiscard(
	deps: HandlerDeps,
	clientId: string,
	payload: VcsPayloadMap["vcs_discard"],
): Promise<void> {
	if (!assertNotReadOnlyForVcs(deps, clientId, "vcs_discard")) return;
	const projectDir = deps.config.projectDir;
	try {
		if (!(await isGitRepository(projectDir))) {
			throw new VcsGitError(
				"Project directory is not a git repository.",
				"VCS_NOT_A_REPO",
				400,
			);
		}
		const result = await discardFile(projectDir, payload.path);
		const ack: VcsActionResultMessage = {
			type: "vcs_action_result",
			action: "vcs_discard",
			ok: true,
			message:
				result.discarded === "untracked"
					? `Removed untracked file ${result.path}.`
					: `Discarded changes in ${result.path}.`,
		};
		deps.wsHandler.sendTo(clientId, ack as unknown as RelayMessage);
		await broadcastUpdatedVcsInfo(deps, clientId);
	} catch (err) {
		deps.log.warn(`VCS discard failed: ${err}`);
		sendActionError(deps, clientId, "vcs_discard", err);
	}
}

export async function handleVcsCommit(
	deps: HandlerDeps,
	clientId: string,
	payload: VcsPayloadMap["vcs_commit"],
): Promise<void> {
	if (!assertNotReadOnlyForVcs(deps, clientId, "vcs_commit")) return;
	const projectDir = deps.config.projectDir;
	try {
		if (!(await isGitRepository(projectDir))) {
			throw new VcsGitError(
				"Project directory is not a git repository.",
				"VCS_NOT_A_REPO",
				400,
			);
		}
		const result = await commitStaged(projectDir, payload.message);
		const ack: VcsActionResultMessage = {
			type: "vcs_action_result",
			action: "vcs_commit",
			ok: true,
			commitSha: result.commitSha,
			message: `Committed ${result.commitSha.slice(0, 8)}.`,
		};
		deps.wsHandler.sendTo(clientId, ack as unknown as RelayMessage);
		await broadcastUpdatedVcsInfo(deps, clientId);
	} catch (err) {
		deps.log.warn(`VCS commit failed: ${err}`);
		sendActionError(deps, clientId, "vcs_commit", err);
	}
}

export async function handleVcsBranchSwitch(
	deps: HandlerDeps,
	clientId: string,
	payload: VcsPayloadMap["vcs_branch_switch"],
): Promise<void> {
	if (!assertNotReadOnlyForVcs(deps, clientId, "vcs_branch_switch")) return;
	const projectDir = deps.config.projectDir;
	try {
		if (!(await isGitRepository(projectDir))) {
			throw new VcsGitError(
				"Project directory is not a git repository.",
				"VCS_NOT_A_REPO",
				400,
			);
		}
		const result = await switchBranch(projectDir, payload.branch);
		const ack: VcsActionResultMessage = {
			type: "vcs_action_result",
			action: "vcs_branch_switch",
			ok: true,
			branch: result.branch,
			message: `Switched to branch ${result.branch}.`,
		};
		deps.wsHandler.sendTo(clientId, ack as unknown as RelayMessage);
		await broadcastUpdatedVcsInfo(deps, clientId);
	} catch (err) {
		deps.log.warn(`VCS branch switch failed: ${err}`);
		sendActionError(deps, clientId, "vcs_branch_switch", err);
	}
}
