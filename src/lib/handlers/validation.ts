// ─── Inbound Payload Validation ──────────────────────────────────────────────
// Lightweight, hand-written runtime guards for messages arriving at the
// WebSocket dispatch boundary. No external dependencies.
//
// `validatePayload(handler, payload)` returns a human-readable error string
// when the payload is malformed, or null when it is acceptable. Handlers
// without a guard are passed through unchanged (forward-compatible: unknown
// extra fields are always tolerated).

import { isValidSessionId } from "../server/path-containment.js";
import type { PayloadMap } from "./payloads.js";

const MAX_DATA_URI_LENGTH = 20 * 1024 * 1024;
const MAX_PERSIST_PATTERN_LENGTH = 512;
const MIN_PTY_DIM = 1;
const MAX_PTY_DIM = 500;
const TRAVERSAL_SEGMENT_RE =
	/(^|[\\/]|%2f|%5c)(\.|%2e)(\.|%2e)([\\/]|%2f|%5c|$)/i;

type Payload = Record<string, unknown>;
/** Returns an error message, or null when the payload is valid. */
type Guard = (payload: Payload) => string | null;

const isString = (v: unknown): v is string => typeof v === "string";
const isNumber = (v: unknown): v is number =>
	typeof v === "number" && Number.isFinite(v);
const isObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

function requireString(payload: Payload, key: string): string | null {
	if (!isString(payload[key])) return `"${key}" must be a string`;
	return null;
}

function optionalString(payload: Payload, key: string): string | null {
	const v = payload[key];
	if (v !== undefined && !isString(v)) return `"${key}" must be a string`;
	return null;
}

function optionalStringNoNul(payload: Payload, key: string): string | null {
	const v = payload[key];
	if (v === undefined) return null;
	if (!isString(v)) return `"${key}" must be a string`;
	if (v.includes("\0")) return `"${key}" must not contain NUL bytes`;
	return null;
}

function requireStringNoNul(payload: Payload, key: string): string | null {
	const v = payload[key];
	if (!isString(v)) return `"${key}" must be a string`;
	if (v.includes("\0")) return `"${key}" must not contain NUL bytes`;
	return null;
}

function requireValidSessionId(
	payload: Payload,
	key = "sessionId",
): string | null {
	const v = payload[key];
	if (!isString(v)) return `"${key}" must be a string`;
	if (!isValidSessionId(v)) return `"${key}" must be a valid session ID`;
	return null;
}

function optionalValidSessionId(
	payload: Payload,
	key = "sessionId",
): string | null {
	const v = payload[key];
	if (v === undefined) return null;
	return requireValidSessionId(payload, key);
}

function optionalPtyDimension(payload: Payload, key: string): string | null {
	const v = payload[key];
	if (v === undefined) return null;
	if (
		!isNumber(v) ||
		!Number.isInteger(v) ||
		v < MIN_PTY_DIM ||
		v > MAX_PTY_DIM
	) {
		return `"${key}" must be an integer between ${MIN_PTY_DIM} and ${MAX_PTY_DIM}`;
	}
	return null;
}

function optionalOneOf(
	payload: Payload,
	key: string,
	values: readonly string[],
): string | null {
	const v = payload[key];
	if (v === undefined) return null;
	return requireOneOf(payload, key, values);
}

function requireNumber(payload: Payload, key: string): string | null {
	if (!isNumber(payload[key])) return `"${key}" must be a number`;
	return null;
}

function requireStringArray(payload: Payload, key: string): string | null {
	const v = payload[key];
	if (!Array.isArray(v) || !v.every(isString))
		return `"${key}" must be an array of strings`;
	return null;
}

/** Optional array of prompt file attachments ({uri, name?, description?}). */
function optionalFileAttachments(payload: Payload, key: string): string | null {
	const v = payload[key];
	if (v === undefined) return null;
	if (!Array.isArray(v)) return `"${key}" must be an array of objects`;
	for (const item of v) {
		if (!isObject(item) || !isString(item["uri"]) || item["uri"] === "") {
			return `"${key}" entries must be objects with a non-empty "uri"`;
		}
		if (item["name"] !== undefined && !isString(item["name"]))
			return `"${key}" entry "name" must be a string`;
		const uri = item["uri"];
		if (uri.includes("\0")) {
			return `"${key}" entry "uri" must not contain NUL bytes`;
		}
		if (uri.startsWith("data:")) {
			if (uri.length > MAX_DATA_URI_LENGTH || !uri.includes(",")) {
				return `"${key}" entry "uri" is an invalid data: URI`;
			}
		} else if (uri.startsWith("file:")) {
			let parsed: URL;
			try {
				parsed = new URL(uri);
			} catch {
				return `"${key}" entry "uri" is not a valid file: URL`;
			}
			if (
				parsed.protocol !== "file:" ||
				(parsed.hostname !== "" && parsed.hostname !== "localhost")
			) {
				return `"${key}" entry "uri" must be a local file: URL`;
			}
			let decodedPath: string;
			try {
				decodedPath = decodeURIComponent(parsed.pathname);
			} catch {
				return `"${key}" entry "uri" has invalid percent-encoding`;
			}
			if (
				decodedPath.includes("\0") ||
				TRAVERSAL_SEGMENT_RE.test(parsed.pathname) ||
				TRAVERSAL_SEGMENT_RE.test(decodedPath) ||
				TRAVERSAL_SEGMENT_RE.test(uri)
			) {
				return `"${key}" entry "uri" must not contain traversal segments`;
			}
		} else {
			return `"${key}" entry "uri" must start with "data:" or "file:"`;
		}
	}
	return null;
}

/** Optional plain object (used for form answers). */
function optionalObject(payload: Payload, key: string): string | null {
	const v = payload[key];
	if (v !== undefined && !isObject(v)) return `"${key}" must be an object`;
	return null;
}

function optionalBoolean(payload: Payload, key: string): string | null {
	const v = payload[key];
	if (v !== undefined && typeof v !== "boolean") {
		return `"${key}" must be a boolean`;
	}
	return null;
}

function optionalBoundedNonEmptyString(
	payload: Payload,
	key: string,
	maxLength: number,
): string | null {
	const v = payload[key];
	if (v === undefined) return null;
	if (!isString(v)) return `"${key}" must be a string`;
	if (v.includes("\0")) return `"${key}" must not contain NUL bytes`;
	if (v.trim().length === 0) return `"${key}" must not be empty`;
	if (v.length > maxLength) {
		return `"${key}" must be at most ${maxLength} characters`;
	}
	return null;
}

/** Run guards in order, returning the first error (or null). */
function first(
	payload: Payload,
	...guards: Array<(p: Payload) => string | null>
): string | null {
	for (const guard of guards) {
		const err = guard(payload);
		if (err) return err;
	}
	return null;
}

function requireOneOf(
	payload: Payload,
	key: string,
	values: readonly string[],
): string | null {
	const v = payload[key];
	if (!isString(v) || !values.includes(v))
		return `"${key}" must be one of ${values.map((x) => `"${x}"`).join(", ")}`;
	return null;
}

// ─── Guard table ─────────────────────────────────────────────────────────────

const VALIDATORS: Partial<Record<keyof PayloadMap | "set_log_level", Guard>> = {
	cancel: (p) => optionalValidSessionId(p, "sessionId"),
	message: (p) =>
		first(
			p,
			(q) => requireString(q, "text"),
			(q) => optionalValidSessionId(q, "sessionId"),
			(q) => optionalFileAttachments(q, "files"),
			(q) => optionalBoolean(q, "allowSecretsOnce"),
		),
	run_command: (p) =>
		first(
			p,
			(q) => requireString(q, "name"),
			(q) => optionalValidSessionId(q, "sessionId"),
			(q) => optionalBoolean(q, "allowSecretsOnce"),
		),
	permission_response: (p) =>
		first(
			p,
			(q) => requireString(q, "requestId"),
			(q) => requireString(q, "decision"),
			(q) => optionalBoolean(q, "overrideReadOnly"),
			(q) => optionalOneOf(q, "persistScope", ["tool", "pattern"]),
			(q) =>
				optionalBoundedNonEmptyString(
					q,
					"persistPattern",
					MAX_PERSIST_PATTERN_LENGTH,
				),
		),
	ask_user_response: (p) =>
		first(
			p,
			(q) => requireString(q, "toolId"),
			(q) => (isObject(q["answers"]) ? null : '"answers" must be an object'),
			(q) => optionalBoolean(q, "allowSecretsOnce"),
		),
	question_reject: (p) => requireString(p, "toolId"),
	new_session: (p) => {
		const model = p["model"];
		if (model === undefined) return null;
		if (!isObject(model)) return '"model" must be an object';
		return (
			requireString(model, "providerID") ?? requireString(model, "modelID")
		);
	},
	switch_session: (p) => requireValidSessionId(p, "sessionId"),
	view_session: (p) => requireValidSessionId(p, "sessionId"),
	delete_session: (p) => requireValidSessionId(p, "sessionId"),
	summarize_session: (p) => requireValidSessionId(p, "sessionId"),
	rename_session: (p) =>
		first(
			p,
			(q) => requireValidSessionId(q, "sessionId"),
			(q) => requireString(q, "title"),
		),
	fork_session: (p) =>
		first(
			p,
			(q) => optionalValidSessionId(q, "sessionId"),
			(q) => optionalString(q, "messageId"),
		),
	move_session: (p) =>
		first(
			p,
			(q) => requireValidSessionId(q, "sessionId"),
			(q) => requireStringNoNul(q, "directory"),
		),
	list_sessions: () => null,
	search_sessions: (p) => requireString(p, "query"),
	load_more_history: (p) =>
		first(
			p,
			(q) => requireNumber(q, "offset"),
			(q) => optionalValidSessionId(q, "sessionId"),
		),
	get_agents: () => null,
	switch_agent: (p) =>
		first(
			p,
			(q) => requireString(q, "agentId"),
			(q) => optionalValidSessionId(q, "sessionId"),
		),
	set_read_only: (p) =>
		first(
			p,
			(q) =>
				typeof q["enabled"] === "boolean"
					? null
					: '"enabled" must be a boolean',
			(q) => optionalValidSessionId(q, "sessionId"),
		),
	set_system_prompt: (p) =>
		first(
			p,
			(q) => requireString(q, "text"),
			(q) => optionalValidSessionId(q, "sessionId"),
			(q) => optionalBoolean(q, "allowSecretsOnce"),
		),
	list_agent_library: () => null,
	save_agent: (p) =>
		first(
			p,
			(q) => requireString(q, "name"),
			(q) =>
				isObject(q["definition"]) ? null : '"definition" must be an object',
		),
	delete_agent: (p) => requireString(p, "name"),
	import_agents: (p) =>
		first(
			p,
			(q) => (q["bundle"] !== undefined ? null : '"bundle" is required'),
			(q) =>
				q["overwrite"] === undefined || typeof q["overwrite"] === "boolean"
					? null
					: '"overwrite" must be a boolean',
		),
	export_agents: () => null,
	apply_agents: (p) => requireStringArray(p, "names"),
	remove_applied_agents: (p) => requireStringArray(p, "names"),
	get_models: () => null,
	switch_model: (p) =>
		first(
			p,
			(q) => requireString(q, "modelId"),
			(q) => requireString(q, "providerId"),
			(q) => optionalValidSessionId(q, "sessionId"),
		),
	set_default_model: (p) =>
		first(
			p,
			(q) => requireString(q, "provider"),
			(q) => requireString(q, "model"),
		),
	set_subagent_model: (p) =>
		first(
			p,
			(q) => requireString(q, "provider"),
			(q) => requireString(q, "model"),
		),
	set_model_default: (p) =>
		first(
			p,
			(q) => requireString(q, "provider"),
			(q) => requireString(q, "model"),
			(q) =>
				q["variant"] === null || isString(q["variant"])
					? null
					: '"variant" must be a string or null',
			(q) => optionalValidSessionId(q, "sessionId"),
		),
	set_variant_lock: (p) =>
		first(
			p,
			(q) => requireString(q, "provider"),
			(q) => requireString(q, "model"),
			(q) => requireOneOf(q, "scope", ["prime", "subagent"]),
			(q) =>
				typeof q["locked"] === "boolean" ? null : '"locked" must be a boolean',
			(q) => optionalValidSessionId(q, "sessionId"),
		),
	switch_variant: (p) =>
		first(
			p,
			(q) => requireString(q, "variant"),
			(q) => optionalValidSessionId(q, "sessionId"),
		),
	get_commands: () => null,
	get_projects: () => null,
	add_project: (p) => requireStringNoNul(p, "directory"),
	list_directories: (p) => requireStringNoNul(p, "path"),
	remove_project: (p) => requireString(p, "slug"),
	rename_project: (p) =>
		first(
			p,
			(q) => requireString(q, "slug"),
			(q) => requireString(q, "title"),
		),
	get_file_list: (p) => optionalStringNoNul(p, "path"),
	get_file_content: (p) => requireStringNoNul(p, "path"),
	get_file_tree: () => null,
	save_file: (p) =>
		first(
			p,
			(q) => requireStringNoNul(q, "path"),
			(q) => requireString(q, "content"),
		),
	get_vcs: (p) => optionalValidSessionId(p, "sessionId"),
	get_vcs_diff: (p) =>
		first(
			p,
			(q) =>
				optionalOneOf(q, "mode", [
					"working",
					"staged",
					"unstaged",
					"session",
					"branch",
					"committed",
				]),
			(q) => optionalStringNoNul(q, "base"),
			(q) => optionalStringNoNul(q, "path"),
			(q) => optionalValidSessionId(q, "sessionId"),
			(q) => {
				const ctx = q["context"];
				if (ctx === undefined) return null;
				if (!isNumber(ctx) || !Number.isInteger(ctx) || ctx < 0 || ctx > 1000) {
					return '"context" must be an integer between 0 and 1000';
				}
				return null;
			},
		),
	vcs_stage: (p) =>
		first(
			p,
			(q) => optionalStringNoNul(q, "path"),
			(q) =>
				q["all"] === undefined || typeof q["all"] === "boolean"
					? null
					: '"all" must be a boolean',
			(q) =>
				q["all"] === true ||
				(isString(q["path"]) && q["path"].trim().length > 0)
					? null
					: 'Either "path" or "all: true" is required',
		),
	vcs_unstage: (p) =>
		first(
			p,
			(q) => optionalStringNoNul(q, "path"),
			(q) =>
				q["all"] === undefined || typeof q["all"] === "boolean"
					? null
					: '"all" must be a boolean',
			(q) =>
				q["all"] === true ||
				(isString(q["path"]) && q["path"].trim().length > 0)
					? null
					: 'Either "path" or "all: true" is required',
		),
	vcs_discard: (p) =>
		first(
			p,
			(q) => requireStringNoNul(q, "path"),
			(q) =>
				isString(q["path"]) && q["path"].trim().length > 0
					? null
					: '"path" must not be empty',
		),
	vcs_commit: (p) =>
		first(
			p,
			(q) => requireStringNoNul(q, "message"),
			(q) =>
				isString(q["message"]) && q["message"].trim().length > 0
					? null
					: '"message" must not be empty',
		),
	vcs_branch_switch: (p) =>
		first(
			p,
			(q) => requireStringNoNul(q, "branch"),
			(q) =>
				isString(q["branch"]) && q["branch"].trim().length > 0
					? null
					: '"branch" must not be empty',
		),
	get_tool_content: (p) => requireString(p, "toolId"),
	terminal_command: (p) =>
		first(
			p,
			(q) => requireString(q, "action"),
			(q) => optionalString(q, "ptyId"),
		),
	pty_create: () => null,
	pty_input: (p) =>
		first(
			p,
			(q) => requireString(q, "ptyId"),
			(q) => requireString(q, "data"),
		),
	pty_resize: (p) =>
		first(
			p,
			(q) => requireString(q, "ptyId"),
			(q) => optionalPtyDimension(q, "cols"),
			(q) => optionalPtyDimension(q, "rows"),
		),
	pty_close: (p) => requireString(p, "ptyId"),
	rewind: (p) =>
		first(
			p,
			(q) => optionalString(q, "messageId"),
			(q) => optionalString(q, "uuid"),
			(q) => optionalString(q, "mode"),
			(q) =>
				q["files"] === undefined || typeof q["files"] === "boolean"
					? null
					: '"files" must be a boolean',
		),
	input_sync: (p) =>
		first(
			p,
			(q) => requireString(q, "text"),
			(q) => optionalValidSessionId(q, "sessionId"),
		),
	instance_add: (p) => requireString(p, "name"),
	instance_remove: (p) => requireString(p, "instanceId"),
	instance_start: (p) => requireString(p, "instanceId"),
	instance_stop: (p) => requireString(p, "instanceId"),
	instance_update: (p) => requireString(p, "instanceId"),
	instance_rename: (p) =>
		first(
			p,
			(q) => requireString(q, "instanceId"),
			(q) => requireString(q, "name"),
		),
	set_project_instance: (p) =>
		first(
			p,
			(q) => requireString(q, "slug"),
			(q) => requireString(q, "instanceId"),
		),
	proxy_detect: () => null,
	scan_now: () => null,
	list_inbox: (p) => optionalValidSessionId(p, "sessionId"),
	cancel_inbox: (p) =>
		first(
			p,
			(q) => requireString(q, "inboxId"),
			(q) => optionalValidSessionId(q, "sessionId"),
		),
	set_inbox_delivery: (p) =>
		first(
			p,
			(q) => requireString(q, "inboxId"),
			(q) => requireOneOf(q, "delivery", ["steer", "queue"]),
			(q) => optionalValidSessionId(q, "sessionId"),
		),
	get_skills: (p) => optionalStringNoNul(p, "directory"),
	activate_skill: (p) =>
		first(
			p,
			(q) => requireString(q, "skillId"),
			(q) => optionalValidSessionId(q, "sessionId"),
		),
	list_mcp: () => null,
	list_mcp_resources: () => null,
	mcp_add: (p) =>
		first(
			p,
			(q) => requireString(q, "server"),
			(q) => (isObject(q["config"]) ? null : '"config" must be an object'),
		),
	mcp_remove: (p) => requireString(p, "server"),
	mcp_connect: (p) => requireString(p, "server"),
	mcp_disconnect: (p) => requireString(p, "server"),
	list_credentials: () => null,
	create_credential: (p) =>
		first(
			p,
			(q) => requireString(q, "integrationID"),
			(q) => (isObject(q["value"]) ? null : '"value" must be an object'),
		),
	update_credential: (p) =>
		first(
			p,
			(q) => requireString(q, "credentialId"),
			(q) => requireString(q, "label"),
		),
	delete_credential: (p) => requireString(p, "credentialId"),
	activate_credential: (p) => requireString(p, "credentialId"),
	nodecode_setup: (p) => {
		const action = p["action"];
		if (action !== "status" && action !== "connect" && action !== "test") {
			return '"action" must be status, connect, or test';
		}
		return (
			requireString(p, "requestId") ??
			(action === "connect"
				? requireString(p, "key")
				: optionalString(p, "key"))
		);
	},
	list_integrations: () => null,
	integration_connect_key: (p) =>
		first(
			p,
			(q) => requireString(q, "integrationID"),
			(q) => requireString(q, "key"),
			(q) => optionalString(q, "label"),
			(q) => optionalObject(q, "answer"),
		),
	integration_connect_oauth: (p) =>
		first(
			p,
			(q) => requireString(q, "integrationID"),
			(q) => requireString(q, "methodID"),
			(q) => optionalString(q, "label"),
			(q) => optionalObject(q, "answer"),
		),
	integration_oauth_status: (p) =>
		first(
			p,
			(q) => requireString(q, "integrationID"),
			(q) => requireString(q, "attemptID"),
		),
	integration_oauth_complete: (p) =>
		first(
			p,
			(q) => requireString(q, "integrationID"),
			(q) => requireString(q, "attemptID"),
			(q) => optionalString(q, "code"),
		),
	integration_cancel_oauth: (p) =>
		first(
			p,
			(q) => requireString(q, "integrationID"),
			(q) => requireString(q, "attemptID"),
		),
	integration_connect_command: (p) =>
		first(
			p,
			(q) => requireString(q, "integrationID"),
			(q) => requireString(q, "methodID"),
			(q) => optionalString(q, "label"),
		),
	integration_command_status: (p) =>
		first(
			p,
			(q) => requireString(q, "integrationID"),
			(q) => requireString(q, "attemptID"),
		),
	integration_cancel_command: (p) =>
		first(
			p,
			(q) => requireString(q, "integrationID"),
			(q) => requireString(q, "attemptID"),
		),
	list_plugins: () => null,
	check_plugins: (p) => optionalString(p, "target"),
	update_plugins: (p) =>
		first(
			p,
			(q) => requireStringArray(q, "targets"),
			(q) =>
				Array.isArray(q["targets"]) && q["targets"].length > 0
					? null
					: '"targets" must not be empty',
		),
	get_references: () => null,
	get_server_info: () => null,
	reload_config: () => null,
	set_log_level: (p) =>
		requireOneOf(p, "level", ["debug", "verbose", "info", "warn", "error"]),
};

/**
 * Validate an inbound payload for a handler. Returns an error message when the
 * payload is malformed, or null when it is acceptable.
 */
export function validatePayload(
	handler: string,
	payload: Record<string, unknown>,
): string | null {
	const guard = VALIDATORS[handler as keyof PayloadMap];
	if (!guard) return null;
	return guard(payload);
}
