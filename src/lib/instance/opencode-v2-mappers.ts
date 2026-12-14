// ─── OpenCode v2 Wire Types, DTOs & Normalizers ──────────────────────────────
// Conduit-facing DTO interfaces, OpenCode v2 wire shapes, envelope unwrappers,
// and v2 → Conduit mappers for sessions, messages, forms, permissions, agents,
// providers, skills, and diffs.

import { createLogger } from "../logger.js";
import type { PromptFileAttachment, SkillInfo } from "../shared-types.js";

const log = createLogger("opencode-client");

// ─── Types (conduit-facing, unchanged) ───────────────────────────────────────

export interface OpenCodeClientOptions {
	baseUrl?: string;
	auth?: { username: string; password: string };
	timeout?: number;
	retries?: number;
	retryDelay?: number;
	/** Absolute directory path for per-project scoping via x-opencode-directory header. */
	directory?: string;
}

export interface SessionCreateOptions {
	title?: string;
	agentID?: string;
	providerID?: string;
	modelID?: string;
}

/** v2 session list sort order. */
export type SessionOrder = "asc" | "desc";

export interface SessionListOptions {
	archived?: boolean;
	/** Convenience for parentID="null" (root sessions only). */
	roots?: boolean;
	limit?: number;
	/** Sort order for the first page (v2 `order`). */
	order?: SessionOrder;
	/** Server-side full-text search (v2 `search`). */
	search?: string;
	/**
	 * Filter by parent session: the literal string "null" returns root sessions
	 * only, or a `ses_...` ID returns that session's direct children.
	 */
	parentID?: string;
	/** Location filter (v2 `directory`). */
	directory?: string;
	/** Project filter (v2 `project`). */
	project?: string;
	/** Subpath filter (v2 `subpath`). */
	subpath?: string;
	/** Opaque pagination cursor from a previous page's `cursor.next`. */
	cursor?: string;
	/** Abort signal — cancels the request (used to supersede stale searches). */
	signal?: AbortSignal;
}

/** A page of sessions plus the opaque cursors for neighbouring pages. */
export interface SessionListPage {
	sessions: SessionDetail[];
	cursor: { previous?: string | null; next?: string | null };
}

export type SessionStatus = { type: "idle" } | { type: "busy" };

export interface PromptOptions {
	text: string;
	/** Legacy image data-URLs; normalised into `files` when sent. */
	images?: string[];
	/**
	 * Arbitrary file attachments (v2 PromptInput.FileAttachment). Inline bytes
	 * are passed as `data:` URIs; on-disk files as `file:` URIs.
	 */
	files?: PromptFileAttachment[];
	agent?: string;
	model?: { providerID: string; modelID: string };
	variant?: string;
	/**
	 * Custom system prompt appended to OpenCode's own system prompt for this
	 * message only. Used to give each chat a user-defined system prompt.
	 *
	 * NOTE(v2): the v2 prompt endpoint has no `system` field, so this is
	 * delivered as a hidden synthetic input (see sendMessageAsync).
	 */
	system?: string;
	/**
	 * Inbox delivery mode for this prompt (Session.Inbox.Delivery):
	 * "steer" interrupts/wakes the running turn, "queue" waits its turn.
	 * Omitted → OpenCode's default ("steer").
	 */
	delivery?: "steer" | "queue";
	/** Whether to resume execution after enqueueing (v2 `resume`). */
	resume?: boolean;
}

/** Options for running a slash command (v2 POST /session/{id}/command). */
export interface RunCommandOptions {
	/** Command name without the leading slash, e.g. "init". */
	name: string;
	/** Command arguments (the text after the command name). */
	text?: string;
	files?: Array<Record<string, unknown>>;
	agents?: Array<Record<string, unknown>>;
	skills?: Array<Record<string, unknown>>;
	/** Inbox delivery mode: "steer" (default) or "queue". */
	delivery?: string;
}

/** A single permission rule in a v2 Permission.Ruleset. */
export interface PermissionRule {
	action: string;
	resource: string;
	effect: "allow" | "deny" | "ask";
}

/** A v2 saved permission (GET /api/permission/saved). */
export interface SavedPermissionInfo {
	id: string;
	projectID: string;
	action: string;
	resource: string;
	time: { created: number; updated: number };
}

export interface PermissionReplyOptions {
	id: string;
	/** Session that owns the permission request (v2 permissions are session-scoped). */
	sessionId?: string;
	decision: "once" | "always" | "reject";
}

export interface QuestionReplyOptions {
	id: string;
	/** Session that owns the form (v2 questions are session-scoped forms). */
	sessionId?: string;
	answers: string[][];
}

export interface Agent {
	id: string;
	name: string;
	description?: string;
	/** Agent mode: "primary" (user-facing), "subagent" (task tool), or "all" */
	mode?: string;
	/** Whether the agent is hidden from user selection */
	hidden?: boolean;
}

export interface Provider {
	id: string;
	name: string;
	location?: "loopback" | "network";
	endpointPort?: number;
	models?: Array<{
		id: string;
		name: string;
		limit?: { context?: number; output?: number };
		variants?: Record<string, Record<string, unknown>>;
	}>;
}

export interface ProviderListResult {
	providers: Provider[];
	defaults: Record<string, string>;
	connected: string[];
}

export interface PtyCreateOptions {
	command?: string;
	args?: string[];
	cwd?: string;
}

export interface HealthResponse {
	ok: boolean;
	version?: string;
}

export interface SessionDetail {
	id: string;
	slug?: string;
	title?: string;
	version?: string;
	projectID?: string;
	directory?: string;
	parentID?: string;
	time?: {
		created?: number;
		updated?: number;
		compacting?: number;
		archived?: number;
	};
	/** @deprecated Use time.archived instead */
	archived?: boolean;
	agentID?: string;
	providerID?: string;
	modelID?: string;
	variant?: string;
}

export interface Message {
	id: string;
	role: string;
	sessionID: string;
	parts?: Array<{
		id: string;
		type: string;
		[key: string]: unknown;
	}>;
	cost?: number;
	tokens?: {
		input?: number;
		output?: number;
		cache?: { read?: number; write?: number };
	};
	time?: { created?: number; completed?: number };
}

/** Public shape exposed to the relay — mirrors PersistentPty.Info. */
export interface PersistentPtyInfo {
	id: string;
	title: string;
	command: string;
	args: string[];
	cwd: string;
	status: "running" | "exited";
	pid: number;
	exitCode?: number;
	sessionID: string;
	foregroundProcess: string | null;
	size: { cols: number; rows: number };
	output: { head: number; tail: number };
}

/** Input for creating a persistent terminal (PersistentPty.CreateInput). */
export interface PersistentPtyCreateInput {
	command?: string;
	args: string[];
	title: string;
	cwd?: string;
	env: Record<string, string>;
	size?: { cols: number; rows: number };
}

/** A persistent PTY snapshot (PersistentPty.Snapshot). */
export interface PersistentPtySnapshot {
	info: PersistentPtyInfo;
	text: string;
	checkpoint: string;
	cursor: { x: number; y: number };
}

/** The last screen of a session's most recently controlled terminal. */
export interface PersistentPtyReadResult {
	ptyID: string;
	title: string;
	cwd: string;
	foregroundProcess: string | null;
	screen: {
		text: string;
		cols: number;
		rows: number;
		cursor: { x: number; y: number };
	};
}

/** Wire shape of a Session.Inbox.Info entry. */
export interface V2InboxItem {
	id: string;
	sessionID: string;
	time: { created: number };
	type: string;
	delivery: "steer" | "queue";
	payload?: { text?: string; [key: string]: unknown };
}

// ─── Types (OpenCode v2 wire shapes) ─────────────────────────────────────────

export interface V2ModelRef {
	id: string;
	providerID: string;
	variant?: string;
}

export interface V2TokenUsage {
	input: number;
	output: number;
	reasoning?: number;
	cache?: { read: number; write: number };
}

export interface V2SessionInfo {
	id: string;
	parentID?: string;
	projectID: string;
	agent?: string;
	model?: V2ModelRef;
	cost?: number;
	tokens?: V2TokenUsage;
	outcome?: string;
	time: { created: number; updated: number; idle?: number; archived?: number };
	title?: string;
	subpath?: string;
	location?: { directory?: string };
}

export interface V2StructuredError {
	type?: string;
	message: string;
	status?: number;
	response?: { body: string };
}

export type V2ToolContent =
	| { type: "text"; text: string }
	| { type: "file"; uri: string; mime: string; name?: string | null };

export type V2ToolState =
	| { status: "streaming"; input: string }
	| { status: "running"; input: unknown; metadata: unknown }
	| {
			status: "completed";
			input: unknown;
			content: V2ToolContent[];
			metadata?: unknown;
	  }
	| {
			status: "error";
			input: unknown;
			error: V2StructuredError;
			content?: V2ToolContent[];
			metadata?: unknown;
	  };

export type V2AssistantContent =
	| { type: "text"; text: string; state?: unknown }
	| {
			type: "reasoning";
			text: string;
			state?: unknown;
			time?: { created: number; completed?: number };
	  }
	| {
			type: "tool";
			id: string;
			name: string;
			executed?: boolean;
			state: V2ToolState;
			time?: { created?: number; ran?: number; completed?: number };
	  };

export interface V2MessageBase {
	id: string;
	time?: { created?: number; completed?: number; streamed?: number };
}

export interface V2MessageUser extends V2MessageBase {
	type: "user";
	text: string;
}

export interface V2MessageAssistant extends V2MessageBase {
	type: "assistant";
	agent?: string;
	model?: V2ModelRef;
	content?: V2AssistantContent[];
	cost?: number;
	tokens?: V2TokenUsage;
	error?: V2StructuredError;
}

export interface V2MessageCompaction extends V2MessageBase {
	type: "compaction";
	summary?: string;
	status?: string;
}

export type V2Message =
	| V2MessageUser
	| V2MessageAssistant
	| V2MessageCompaction
	| (V2MessageBase & { type: string; [key: string]: unknown });

export interface V2PermissionRequest {
	id: string;
	sessionID: string;
	action: string;
	resources?: string[];
	save?: string[];
	metadata?: Record<string, unknown>;
	message?: string;
}

export interface V2FormField {
	key?: string;
	type?: string;
	title?: string;
	description?: string;
	required?: boolean;
	options?: Array<{ value: unknown; label: string; description?: string }>;
	[key: string]: unknown;
}

export interface V2FormInfo {
	id: string;
	sessionID?: string;
	title?: string;
	metadata?: Record<string, unknown>;
	fields?: Record<string, V2FormField> | V2FormField[];
}

export interface V2Pty {
	id: string;
	title?: string;
	command?: string;
	args?: string[];
	cwd?: string;
	status?: string;
	pid?: number;
	exitCode?: number;
}

export interface V2Skill {
	id: string;
	name: string;
	description?: string;
	autoinvoke?: boolean;
	path?: string;
	content?: string;
}

export interface V2PersistentPty {
	id: string;
	title: string;
	command: string;
	args: string[];
	cwd: string;
	status: "running" | "exited";
	pid: number;
	exitCode?: number;
	sessionID: string;
	foregroundProcess: string | null;
	size: { cols: number; rows: number };
	output: { head: number; tail: number };
}

export interface V2FileSystemEntry {
	path: string;
	type: "file" | "directory";
}

export interface V2FileDiff {
	file: string;
	patch: string;
	additions: number;
	deletions: number;
	status: string;
}

export interface V2Agent {
	id: string;
	name: string;
	description?: string;
	mode?: string;
	hidden?: boolean;
}

export interface V2ModelInfo {
	id: string;
	modelID: string;
	providerID: string;
	name?: string;
	variants?: Array<{ id: string }>;
	limit?: { context?: number; input?: number; output?: number };
	enabled?: boolean;
}

export interface V2ProviderInfo {
	id: string;
	name: string;
	activation?: string;
	settings?: { baseURL?: string };
}

// ─── Wire helpers ────────────────────────────────────────────────────────────

/** Unwrap a single-object v2 response envelope (`{ data }`). */
export function unwrapData<T>(res: unknown): T {
	if (res && typeof res === "object" && "data" in (res as object)) {
		return (res as { data: T }).data;
	}
	return res as T;
}

/** Unwrap a list v2 response envelope (`{ location, data }` or `{ data }`). */
export function unwrapList<T>(res: unknown): T[] {
	if (Array.isArray(res)) return res as T[];
	if (res && typeof res === "object") {
		const data = (res as { data?: unknown }).data;
		if (Array.isArray(data)) return data as T[];
	}
	return [];
}

/** Best-effort display name for an inline `data:` URI attachment. */
export function dataUrlFileName(
	uri: string,
	fallback = "image",
): string | undefined {
	const match = uri.match(/^data:([^;,]+)/);
	if (!match?.[1]) return undefined;
	const subtype = match[1].split("/")[1]?.split("+")[0];
	if (!subtype) return undefined;
	return `${fallback}.${subtype === "jpeg" ? "jpg" : subtype}`;
}

// ─── v2 → conduit mapping ────────────────────────────────────────────────────

export function mapSession(s: V2SessionInfo): SessionDetail {
	const detail: SessionDetail = {
		id: s.id,
		projectID: s.projectID,
	};
	if (s.title !== undefined) detail.title = s.title;
	if (s.parentID !== undefined) detail.parentID = s.parentID;
	if (s.agent !== undefined) detail.agentID = s.agent;
	if (s.model) {
		detail.providerID = s.model.providerID;
		detail.modelID = s.model.id;
		if (s.model.variant !== undefined) detail.variant = s.model.variant;
	}
	if (s.location?.directory !== undefined)
		detail.directory = s.location.directory;
	detail.time = {
		...(s.time?.created !== undefined && { created: s.time.created }),
		...(s.time?.updated !== undefined && { updated: s.time.updated }),
		...(s.time?.archived !== undefined && { archived: s.time.archived }),
	};
	return detail;
}

/** Collapse a v2 tool `content` array into a display string. */
export function toolContentToText(
	content: V2ToolContent[] | undefined,
): string {
	if (!content || content.length === 0) return "";
	return content
		.map((c) => {
			if (c.type === "text") return c.text;
			return `[file: ${c.name ?? c.uri}]`;
		})
		.join("\n");
}

export function mapToolState(state: V2ToolState): {
	status: string;
	input?: unknown;
	output?: string;
	error?: unknown;
	metadata?: unknown;
} {
	switch (state.status) {
		case "streaming":
			return { status: "pending", input: state.input };
		case "running":
			return {
				status: "running",
				input: state.input,
				metadata: state.metadata,
			};
		case "completed":
			return {
				status: "completed",
				input: state.input,
				output: toolContentToText(state.content),
				...(state.metadata !== undefined && { metadata: state.metadata }),
			};
		case "error":
			return {
				status: "error",
				input: state.input,
				output: toolContentToText(state.content),
				error: state.error?.message ?? state.error,
				...(state.metadata !== undefined && { metadata: state.metadata }),
			};
	}
}

export function mapMessage(raw: unknown, sessionId: string): Message | null {
	if (!raw || typeof raw !== "object") return null;
	const msg = raw as V2Message;
	if (typeof msg.id !== "string") {
		log.warn("Dropping malformed v2 message:", (msg as { id?: unknown }).id);
		return null;
	}

	const parts: Array<{ id: string; type: string; [key: string]: unknown }> = [];
	const base: Message = {
		id: msg.id,
		role: "assistant",
		sessionID: sessionId,
		parts,
	};
	if (msg.time?.created !== undefined || msg.time?.completed !== undefined) {
		base.time = {
			...(msg.time?.created !== undefined && { created: msg.time.created }),
			...(msg.time?.completed !== undefined && {
				completed: msg.time.completed,
			}),
		};
	}

	switch (msg.type) {
		case "user": {
			base.role = "user";
			const user = msg as V2MessageUser;
			parts.push({
				id: `${msg.id}-text`,
				type: "text",
				text: user.text ?? "",
			});
			return base;
		}
		case "assistant": {
			const a = msg as V2MessageAssistant;
			base.role = "assistant";
			if (a.cost !== undefined) base.cost = a.cost;
			if (a.tokens) {
				base.tokens = {
					input: a.tokens.input,
					output: a.tokens.output,
					...(a.tokens.cache && { cache: a.tokens.cache }),
				};
			}
			let idx = 0;
			for (const c of a.content ?? []) {
				if (c.type === "text") {
					parts.push({ id: `${msg.id}-t${idx++}`, type: "text", text: c.text });
				} else if (c.type === "reasoning") {
					parts.push({
						id: `${msg.id}-r${idx++}`,
						type: "reasoning",
						text: c.text,
						...(c.time && {
							time: { start: c.time.created, end: c.time.completed },
						}),
					});
				} else if (c.type === "tool") {
					parts.push({
						id: c.id,
						type: "tool",
						callID: c.id,
						tool: c.name,
						state: mapToolState(c.state),
						...(c.time && {
							time: { start: c.time.created, end: c.time.completed },
						}),
					});
				}
			}
			return base;
		}
		case "compaction": {
			const c = msg as V2MessageCompaction;
			base.role = "assistant";
			parts.push({
				id: msg.id,
				type: "compaction",
				summary: c.summary,
				status: c.status,
			});
			return base;
		}
		default:
			// shell / synthetic / system / skill / idle / agentSelected /
			// modelSelected / locationSwitched are not part of conduit's
			// history protocol and are skipped.
			return null;
	}
}

/**
 * Normalise a v2 message list into conduit's internal chronological order.
 *
 * OpenCode v2 returns messages NEWEST-FIRST (the list cursor encodes
 * `"order":"desc"`). Conduit's `Message[]` contract is the opposite — session
 * history, pagination cursors, the message poller and the frontend all assume
 * oldest-first. Reversing here restores that contract at the API boundary so
 * session_switched history is not delivered upside-down (which previously
 * rendered the newest reply at the top and the oldest turn at the bottom).
 */
export function mapMessages(raw: unknown, sessionId: string): Message[] {
	if (!Array.isArray(raw)) return [];
	return raw
		.map((m) => mapMessage(m, sessionId))
		.filter((m): m is Message => m !== null)
		.reverse();
}

export function mapAgent(a: V2Agent): Agent {
	return {
		id: a.id,
		name: a.name,
		...(a.description !== undefined && { description: a.description }),
		...(a.mode !== undefined && { mode: a.mode }),
		...(a.hidden !== undefined && { hidden: a.hidden }),
	};
}

export function mapSkill(s: V2Skill): SkillInfo {
	return {
		id: s.id,
		name: s.name || s.id,
		...(s.description != null && { description: s.description }),
		...(s.autoinvoke != null && { autoinvoke: s.autoinvoke }),
		...(s.path != null && { path: s.path }),
	};
}

export function mapProviders(
	providers: V2ProviderInfo[],
	models: V2ModelInfo[],
	defaultModel: V2ModelInfo | undefined,
): ProviderListResult {
	// Group models by provider (v2 keeps models separate from providers).
	const modelsByProvider = new Map<string, Provider["models"]>();
	for (const m of models) {
		const list = modelsByProvider.get(m.providerID) ?? [];
		const variants: Record<string, Record<string, unknown>> = {};
		for (const v of m.variants ?? []) variants[v.id] = {};
		list?.push({
			id: m.id,
			name: m.name ?? m.modelID,
			...(m.limit && {
				limit: {
					...(m.limit.context !== undefined && {
						context: m.limit.context,
					}),
					...(m.limit.output !== undefined && { output: m.limit.output }),
				},
			}),
			...(Object.keys(variants).length > 0 && { variants }),
		});
		modelsByProvider.set(m.providerID, list);
	}

	const result: Provider[] = providers.map((p) => {
		const endpoint = p.settings?.baseURL ? URL.parse(p.settings.baseURL) : null;
		const location = endpoint
			? ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)
				? ("loopback" as const)
				: ("network" as const)
			: undefined;
		const endpointPort = endpoint?.port
			? Number.parseInt(endpoint.port, 10)
			: undefined;
		return {
			id: p.id,
			name: p.name ?? p.id,
			...(location && { location }),
			...(endpointPort && Number.isFinite(endpointPort) && { endpointPort }),
			models: modelsByProvider.get(p.id) ?? [],
		};
	});
	const defaults: Record<string, string> = {};
	if (defaultModel) defaults[defaultModel.providerID] = defaultModel.id;

	const connected = providers
		.filter((p) => p.activation !== "disabled")
		.map((p) => p.id);

	return { providers: result, defaults, connected };
}

export function mapPendingPermission(p: V2PermissionRequest): {
	id: string;
	permission: string;
	[key: string]: unknown;
} {
	return {
		id: p.id,
		sessionID: p.sessionID,
		sessionId: p.sessionID,
		permission: p.action,
		patterns: p.resources ?? [],
		metadata: p.metadata,
		always: p.save,
	};
}

export function mapPendingForm(f: V2FormInfo): {
	id: string;
	[key: string]: unknown;
} {
	const rawFields = f.fields ?? {};
	const fields: V2FormField[] = Array.isArray(rawFields)
		? rawFields
		: Object.entries(rawFields).map(([key, value]) => ({
				key,
				...value,
			}));
	const questions = fields.map((field) => ({
		question: field.title ?? field.key ?? "",
		header: field.title ?? field.key ?? "",
		options:
			field.type === "boolean"
				? [{ label: "Yes" }, { label: "No" }]
				: (field.options ?? []).map((o) => ({
						label: String(o.label),
						description: o.description,
					})),
		multiple: field.type === "multiselect",
		custom: field.type === "boolean" ? false : (field["custom"] ?? true),
		key: field.key,
		fieldType: field.type,
	}));
	return {
		id: f.id,
		sessionID: f.sessionID,
		sessionId: f.sessionID,
		title: f.title,
		questions,
		fields,
	};
}

/**
 * Normalise a v2 form's `fields` (array or keyed object) into an ordered array.
 * Object-keyed forms get their key injected so every field carries one.
 */
export function normalizeFormFields(
	fields: V2FormField[] | Record<string, V2FormField> | undefined,
): V2FormField[] {
	if (!fields) return [];
	if (Array.isArray(fields)) return fields;
	return Object.entries(fields).map(([key, value]) => ({ key, ...value }));
}

/**
 * Convert conduit's positional `answers: string[][]` (one array of selected
 * values per field, in field order) into the v2 `Form.Reply.answer` object
 * keyed by each field's `key`. Values are coerced according to the field type
 * so String / Number / Integer / Boolean / Multiselect / External all round-trip.
 */
export function formatFormAnswer(
	form: { fields?: V2FormField[] | Record<string, V2FormField> } | undefined,
	answers: string[][],
): Record<string, unknown> {
	const fields = normalizeFormFields(form?.fields);
	const answer: Record<string, unknown> = {};
	if (fields.length === 0) {
		// No form metadata available — fall back to keying by field index.
		answers.forEach((values, i) => {
			answer[`q${i}`] = values.length <= 1 ? (values[0] ?? "") : values;
		});
		return answer;
	}
	fields.forEach((field, i) => {
		const key = field.key ?? `q${i}`;
		const values = (answers[i] ?? []).map((value) => {
			const option = field.options?.find((entry) => entry.label === value);
			return typeof option?.value === "string" ? option.value : value;
		});
		const type = (field.type ?? "string").toLowerCase();
		switch (type) {
			case "multiselect":
				answer[key] = values;
				break;
			case "boolean":
				answer[key] = ["true", "1", "yes"].includes(
					values[0]?.toLowerCase() ?? "",
				);
				break;
			case "number":
			case "integer": {
				const raw = values[0];
				if (raw === undefined || raw === "") break;
				const n = Number(raw);
				if (Number.isNaN(n)) break;
				answer[key] = type === "integer" ? Math.trunc(n) : n;
				break;
			}
			// "string", "external" (and any unknown type) pass through as text.
			default:
				answer[key] = values[0] ?? "";
		}
	});
	return answer;
}
