// ─── Shared VCS Types ────────────────────────────────────────────────────────
// Inbound WebSocket payload contracts, outbound VCS messages, and structured
// git status / diff types shared between server handlers and frontend panels.

export type VcsFileStatus =
	| "modified"
	| "added"
	| "deleted"
	| "renamed"
	| "copied"
	| "untracked"
	| "unmerged";

export interface VcsFileEntry {
	path: string;
	status: string;
	additions?: number;
	deletions?: number;
	staged?: boolean;
	oldPath?: string;
}

export interface VcsDiffEntry {
	path: string;
	diff: string;
	additions: number;
	deletions: number;
	status: string;
}

export type VcsDiffMode =
	| "working"
	| "staged"
	| "unstaged"
	| "session"
	| "branch"
	| "committed";

export interface VcsBranchInfo {
	name: string;
	current: boolean;
	upstream?: string;
	ahead?: number;
	behind?: number;
}

export type VcsActionName =
	| "vcs_stage"
	| "vcs_unstage"
	| "vcs_discard"
	| "vcs_commit"
	| "vcs_branch_switch";

// ─── Inbound WS Payloads ─────────────────────────────────────────────────────

export interface VcsPayloadMap {
	get_vcs: { sessionId?: string };
	get_vcs_diff: {
		mode?: VcsDiffMode;
		base?: string;
		context?: number;
		path?: string;
		sessionId?: string;
	};
	vcs_stage: { path?: string; all?: boolean };
	vcs_unstage: { path?: string; all?: boolean };
	vcs_discard: { path: string };
	vcs_commit: { message: string };
	vcs_branch_switch: { branch: string };
}

// ─── Outbound WS Messages ────────────────────────────────────────────────────

export interface VcsInfoMessage {
	type: "vcs_info";
	provider?: string;
	branch?: string;
	currentBranch?: string;
	defaultBranch?: string;
	branches?: VcsBranchInfo[];
	ahead?: number;
	behind?: number;
	isGitRepo?: boolean;
	files: VcsFileEntry[];
	stagedFiles?: VcsFileEntry[];
	unstagedFiles?: VcsFileEntry[];
	sessionFiles?: string[];
}

export interface VcsDiffMessage {
	type: "vcs_diff";
	mode?: VcsDiffMode;
	diffs: VcsDiffEntry[];
}

export interface VcsActionResultMessage {
	type: "vcs_action_result";
	action: VcsActionName;
	ok: boolean;
	message?: string;
	code?: string;
	commitSha?: string;
	branch?: string;
}

export type VcsOutboundMessage =
	| VcsInfoMessage
	| VcsDiffMessage
	| VcsActionResultMessage;
