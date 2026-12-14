// ─── OpenCode v2 Sessions, Messages, Permissions & Forms ─────────────────────
// Session CRUD, pagination/search, messages, prompts (with LRU-bounded
// synthetic system prompt injection), commands, abort, fork, revert, diff,
// summarize, inbox, permissions, and questions (v2 forms).

import { KeyedLock } from "../async-locks.js";
import { OpenCodeApiError } from "../errors.js";
import { createLogger } from "../logger.js";
import { validatePromptFileUri } from "../server/path-containment.js";
import type { PromptFileAttachment } from "../shared-types.js";
import {
	enc,
	MAX_INJECTED_SYSTEM_PROMPTS,
	type OpenCodeTransportContext,
} from "./opencode-transport.js";
import {
	dataUrlFileName,
	formatFormAnswer,
	type Message,
	mapMessage,
	mapMessages,
	mapPendingForm,
	mapPendingPermission,
	mapSession,
	type PermissionReplyOptions,
	type PermissionRule,
	type PromptOptions,
	type QuestionReplyOptions,
	type RunCommandOptions,
	type SavedPermissionInfo,
	type SessionCreateOptions,
	type SessionDetail,
	type SessionListOptions,
	type SessionListPage,
	type SessionStatus,
	unwrapData,
	unwrapList,
	type V2FileDiff,
	type V2FormField,
	type V2FormInfo,
	type V2InboxItem,
	type V2Message,
	type V2ModelRef,
	type V2PermissionRequest,
	type V2SessionInfo,
} from "./opencode-v2-mappers.js";

const log = createLogger("opencode-client");

/**
 * Extended transport context for session operations.
 * Includes the client's `injectedSystemPrompts` LRU map and references to
 * public methods on `OpenCodeClient` so intra-client calls remain spyable.
 */
export interface OpenCodeSessionContext extends OpenCodeTransportContext {
	readonly injectedSystemPrompts: Map<string, string>;
	getSession(sessionId: string): Promise<SessionDetail>;
	switchModel(
		sessionId: string,
		model: { providerID: string; modelID: string; variant?: string },
	): Promise<void>;
	switchAgent(sessionId: string, agent: string): Promise<void>;
	getSessionPermissions(sessionId: string): Promise<PermissionRule[]>;
	updateSessionPermissions(
		sessionId: string,
		permissions: PermissionRule[],
	): Promise<void>;
	listPendingQuestions(): Promise<
		Array<{ id: string; [key: string]: unknown }>
	>;
}

/** Insert or refresh a session's injected system prompt with LRU eviction. */
export function recordInjectedSystemPrompt(
	cache: Map<string, string>,
	sessionId: string,
	prompt: string,
): void {
	if (cache.has(sessionId)) {
		cache.delete(sessionId);
	}
	cache.set(sessionId, prompt);
	while (cache.size > MAX_INJECTED_SYSTEM_PROMPTS) {
		const oldestKey = cache.keys().next().value;
		if (oldestKey === undefined) break;
		cache.delete(oldestKey);
	}
}

// ─── Sessions ────────────────────────────────────────────────────────────────

export async function listSessionsPage(
	ctx: OpenCodeTransportContext,
	options?: SessionListOptions,
): Promise<SessionListPage> {
	const params = new URLSearchParams();
	if (options?.limit !== undefined) params.set("limit", String(options.limit));
	if (options?.order !== undefined) params.set("order", options.order);
	if (options?.search !== undefined) params.set("search", options.search);
	// Explicit parentID wins; otherwise `roots` is sugar for parentID="null".
	if (options?.parentID !== undefined) {
		params.set("parentID", options.parentID);
	} else if (options?.roots) {
		params.set("parentID", "null");
	}
	if (options?.directory !== undefined)
		params.set("directory", options.directory);
	if (options?.project !== undefined) params.set("project", options.project);
	if (options?.subpath !== undefined) params.set("subpath", options.subpath);
	if (options?.cursor !== undefined) params.set("cursor", options.cursor);
	const query = params.toString();
	const path = `/session${query ? `?${query}` : ""}`;
	const res = await ctx.get(path, options?.signal);
	const rawCursor =
		res && typeof res === "object" && "cursor" in (res as object)
			? (
					res as {
						cursor?: { previous?: string | null; next?: string | null };
					}
				).cursor
			: undefined;
	return {
		sessions: unwrapList<V2SessionInfo>(res).map(mapSession),
		cursor: {
			previous: rawCursor?.previous ?? null,
			next: rawCursor?.next ?? null,
		},
	};
}

export async function getSession(
	ctx: OpenCodeTransportContext,
	sessionId: string,
): Promise<SessionDetail> {
	const res = await ctx.get(`/session/${enc(sessionId)}`);
	return mapSession(unwrapData<V2SessionInfo>(res));
}

export async function createSession(
	ctx: OpenCodeTransportContext,
	options?: SessionCreateOptions,
): Promise<SessionDetail> {
	const body: Record<string, unknown> = {};
	if (options?.title) body["title"] = options.title;
	if (options?.agentID) body["agent"] = options.agentID;
	if (options?.providerID && options?.modelID) {
		body["model"] = { providerID: options.providerID, id: options.modelID };
	}
	const res = await ctx.post("/session", body);
	return mapSession(unwrapData<V2SessionInfo>(res));
}

export async function deleteSession(
	ctx: OpenCodeSessionContext,
	sessionId: string,
): Promise<void> {
	await ctx.delete(`/session/${enc(sessionId)}`);
	ctx.injectedSystemPrompts.delete(sessionId);
}

export async function updateSession(
	ctx: OpenCodeSessionContext,
	sessionId: string,
	updates: { title?: string; archived?: boolean },
): Promise<SessionDetail> {
	const body: Record<string, unknown> = {};
	if (updates.title !== undefined) body["title"] = updates.title;
	if (updates.archived !== undefined) {
		body["metadata"] = { archived: updates.archived };
	}
	await ctx.patch(`/session/${enc(sessionId)}`, body);
	return ctx.getSession(sessionId);
}

export async function getSessionStatuses(
	ctx: OpenCodeTransportContext,
): Promise<Record<string, SessionStatus>> {
	const res = await ctx.get("/session/active");
	const data = unwrapData<Record<string, { type?: string }>>(res);
	const out: Record<string, SessionStatus> = {};
	if (data && typeof data === "object") {
		for (const [id, value] of Object.entries(data)) {
			out[id] = value?.type === "running" ? { type: "busy" } : { type: "idle" };
		}
	}
	return out;
}

// ─── Messages ────────────────────────────────────────────────────────────────

export async function getMessages(
	ctx: OpenCodeTransportContext,
	sessionId: string,
): Promise<Message[]> {
	const res = await ctx.get(`/session/${enc(sessionId)}/message`);
	return mapMessages(unwrapList<V2Message>(res), sessionId);
}

export async function getMessage(
	ctx: OpenCodeTransportContext,
	sessionId: string,
	messageId: string,
): Promise<Message> {
	const res = await ctx.get(
		`/session/${enc(sessionId)}/message/${enc(messageId)}`,
	);
	const msg = mapMessage(unwrapData<V2Message>(res), sessionId);
	if (!msg) {
		throw new OpenCodeApiError(
			`GET /api/session/${enc(sessionId)}/message/${enc(messageId)} returned malformed message`,
			{
				endpoint: `/session/${enc(sessionId)}/message/${enc(messageId)}`,
				responseStatus: 200,
			},
		);
	}
	return msg;
}

export async function getMessagesPage(
	ctx: OpenCodeTransportContext,
	sessionId: string,
	options?: { limit?: number; before?: string },
): Promise<Message[]> {
	const params = new URLSearchParams();
	if (options?.limit) params.set("limit", String(options.limit));
	if (options?.before) params.set("cursor", options.before);
	const query = params.toString();
	const path = `/session/${enc(sessionId)}/message${query ? `?${query}` : ""}`;
	const res = await ctx.get(path);
	return mapMessages(unwrapList<V2Message>(res), sessionId);
}

export async function switchModel(
	ctx: OpenCodeTransportContext,
	sessionId: string,
	model: { providerID: string; modelID: string; variant?: string },
): Promise<void> {
	const ref: V2ModelRef = { providerID: model.providerID, id: model.modelID };
	if (model.variant !== undefined) ref.variant = model.variant;
	await ctx.post(`/session/${enc(sessionId)}/model`, { model: ref });
}

export async function switchAgent(
	ctx: OpenCodeTransportContext,
	sessionId: string,
	agent: string,
): Promise<void> {
	await ctx.post(`/session/${enc(sessionId)}/agent`, { agent });
}

export async function sendMessageAsync(
	ctx: OpenCodeSessionContext,
	sessionId: string,
	prompt: PromptOptions,
): Promise<void> {
	if (prompt.model || prompt.variant || prompt.agent) {
		const session = await ctx.getSession(sessionId);
		const providerID = prompt.model?.providerID ?? session.providerID;
		const modelID = prompt.model?.modelID ?? session.modelID;
		const variant = prompt.variant ?? (prompt.model ? "default" : undefined);
		const modelChanged =
			providerID !== session.providerID || modelID !== session.modelID;
		const variantChanged =
			variant !== undefined && variant !== (session.variant ?? "default");
		// Avoid reconfiguring an existing run every time a prompt is queued.
		if (providerID && modelID && (modelChanged || variantChanged)) {
			await ctx.switchModel(sessionId, {
				providerID,
				modelID,
				...(variant !== undefined && { variant }),
			});
		}
		if (prompt.agent && prompt.agent !== session.agentID) {
			await ctx.switchAgent(sessionId, prompt.agent);
		}
	}
	// v2's prompt endpoint has no `system` field. Inject the custom system
	// prompt as a hidden synthetic input instead — the same mechanism
	// OpenCode's own UI uses for editor context. `resume: false` admits the
	// input without scheduling a separate run; the prompt below flushes it
	// into the same turn. Synthetic messages are not surfaced in conduit's
	// history (mapMessage skips them) and persist in OpenCode's context, so
	// only inject when the prompt actually changed.
	if (prompt.system) {
		if (ctx.injectedSystemPrompts.get(sessionId) === prompt.system) {
			// Refresh LRU position on hit
			recordInjectedSystemPrompt(
				ctx.injectedSystemPrompts,
				sessionId,
				prompt.system,
			);
		} else {
			await ctx.post(`/session/${enc(sessionId)}/synthetic`, {
				text: prompt.system,
				resume: false,
			});
			recordInjectedSystemPrompt(
				ctx.injectedSystemPrompts,
				sessionId,
				prompt.system,
			);
		}
	} else {
		ctx.injectedSystemPrompts.delete(sessionId);
	}

	// v2 prompt attachments are PromptInput.FileAttachment entries: an
	// `uri` (data: URI for inline bytes, file: URI for on-disk paths) plus
	// an optional display name. Legacy `images` data-URLs are folded into
	// the same list; entries are deduplicated by URI.
	const projectDir = ctx.headers["x-opencode-directory"];
	const files: PromptFileAttachment[] = [];
	const seenUris = new Set<string>();
	const pushFile = (file: PromptFileAttachment | undefined) => {
		if (!file?.uri || seenUris.has(file.uri)) return;
		if (projectDir) {
			const check = validatePromptFileUri(file.uri, projectDir);
			if (!check.ok) {
				throw new OpenCodeApiError(check.reason, {
					endpoint: `/session/${enc(sessionId)}/prompt`,
					responseStatus: 403,
				});
			}
		}
		seenUris.add(file.uri);
		files.push(file);
	};
	if (prompt.images) {
		for (const img of prompt.images) {
			const name = dataUrlFileName(img);
			pushFile({ uri: img, ...(name != null && { name }) });
		}
	}
	if (prompt.files) {
		for (const file of prompt.files) pushFile(file);
	}
	const body: Record<string, unknown> = { text: prompt.text ?? "" };
	if (files.length > 0) body["files"] = files;
	if (prompt.delivery) body["delivery"] = prompt.delivery;
	if (prompt.resume !== undefined) body["resume"] = prompt.resume;
	log.debug(
		{
			textLen: (prompt.text ?? "").length,
			files: files.length,
			delivery: prompt.delivery,
		},
		"sending prompt",
	);
	await ctx.post(`/session/${enc(sessionId)}/prompt`, body);
}

export async function abortSession(
	ctx: OpenCodeTransportContext,
	sessionId: string,
): Promise<void> {
	await ctx.post(`/session/${enc(sessionId)}/interrupt`, {});
}

// ─── Permissions ─────────────────────────────────────────────────────────────

export async function listPendingPermissions(
	ctx: OpenCodeTransportContext,
): Promise<Array<{ id: string; permission: string; [key: string]: unknown }>> {
	const res = await ctx.get("/permission/request");
	const list = unwrapList<V2PermissionRequest>(res);
	return list.map(mapPendingPermission);
}

export async function replyPermission(
	ctx: OpenCodeTransportContext,
	options: PermissionReplyOptions,
): Promise<void> {
	if (!options.sessionId) {
		throw new OpenCodeApiError(
			"Cannot reply to a v2 permission request without a sessionId",
			{ endpoint: "/permission", responseStatus: 400 },
		);
	}
	await ctx.post(
		`/session/${enc(options.sessionId)}/permission/${enc(options.id)}/reply`,
		{ decision: options.decision },
	);
}

export async function listSavedPermissions(
	ctx: OpenCodeTransportContext,
	projectID?: string,
): Promise<SavedPermissionInfo[]> {
	const query = projectID ? `?projectID=${encodeURIComponent(projectID)}` : "";
	const res = await ctx.get(`/permission/saved${query}`);
	return unwrapList<SavedPermissionInfo>(res);
}

export async function deleteSavedPermission(
	ctx: OpenCodeTransportContext,
	id: string,
): Promise<void> {
	await ctx.delete(`/permission/saved/${encodeURIComponent(id)}`);
}

export async function getSessionPermissions(
	ctx: OpenCodeTransportContext,
	sessionId: string,
): Promise<PermissionRule[]> {
	const res = await ctx.get(`/session/${enc(sessionId)}`);
	const data = unwrapData<{ permissions?: PermissionRule[] }>(res);
	return Array.isArray(data?.permissions) ? data.permissions : [];
}

export async function updateSessionPermissions(
	ctx: OpenCodeTransportContext,
	sessionId: string,
	permissions: PermissionRule[],
): Promise<void> {
	await ctx.patch(`/session/${enc(sessionId)}`, { permissions });
}

const permissionLocksByCtx = new WeakMap<object, KeyedLock<string>>();

function getSessionPermissionLock(ctx: object): KeyedLock<string> {
	let lock = permissionLocksByCtx.get(ctx);
	if (!lock) {
		lock = new KeyedLock<string>();
		permissionLocksByCtx.set(ctx, lock);
	}
	return lock;
}

export async function addSessionPermission(
	ctx: OpenCodeSessionContext,
	sessionId: string,
	rule: PermissionRule,
): Promise<void> {
	await getSessionPermissionLock(ctx).withLock(sessionId, async () => {
		const current = await ctx.getSessionPermissions(sessionId);
		const next = current.filter(
			(r) => !(r.action === rule.action && r.resource === rule.resource),
		);
		next.push(rule);
		await ctx.updateSessionPermissions(sessionId, next);
	});
}

// ─── Questions (v2 forms) ────────────────────────────────────────────────────

export async function listPendingQuestions(
	ctx: OpenCodeTransportContext,
): Promise<Array<{ id: string; [key: string]: unknown }>> {
	const res = await ctx.get("/form");
	const forms = unwrapList<V2FormInfo>(res);
	return forms.map(mapPendingForm);
}

export async function replyQuestion(
	ctx: OpenCodeSessionContext,
	options: QuestionReplyOptions,
): Promise<void> {
	if (!options.sessionId) {
		throw new OpenCodeApiError(
			"Cannot reply to a v2 form without a sessionId",
			{ endpoint: "/form", responseStatus: 400 },
		);
	}
	const pending = await ctx.listPendingQuestions().catch(() => []);
	const form = pending.find((f) => f.id === options.id);
	const answer = formatFormAnswer(
		form as { fields?: V2FormField[] } | undefined,
		options.answers,
	);
	await ctx.post(
		`/session/${enc(options.sessionId)}/form/${enc(options.id)}/reply`,
		{
			answer,
		},
	);
}

export async function rejectQuestion(
	ctx: OpenCodeTransportContext,
	id: string,
	sessionId?: string,
): Promise<void> {
	if (!sessionId) {
		throw new OpenCodeApiError("Cannot reject a v2 form without a sessionId", {
			endpoint: "/form",
			responseStatus: 400,
		});
	}
	await ctx.delete(`/session/${enc(sessionId)}/form/${enc(id)}`);
}

// ─── Session Advanced ────────────────────────────────────────────────────────

export async function forkSession(
	ctx: OpenCodeTransportContext,
	sessionId: string,
	options: { messageID?: string; title?: string },
): Promise<SessionDetail> {
	const body: Record<string, unknown> = {};
	if (options.messageID) body["before"] = options.messageID;
	const res = await ctx.post(`/session/${enc(sessionId)}/fork`, body);
	return mapSession(unwrapData<V2SessionInfo>(res));
}

export async function revertSession(
	ctx: OpenCodeTransportContext,
	sessionId: string,
	messageId: string,
	options?: { files?: boolean },
): Promise<void> {
	const body: Record<string, unknown> = { messageID: messageId };
	if (options?.files !== undefined) body["files"] = options.files;
	await ctx.post(`/session/${enc(sessionId)}/revert/stage`, body);
}

export async function commitRevert(
	ctx: OpenCodeSessionContext,
	sessionId: string,
): Promise<void> {
	await ctx.post(`/session/${enc(sessionId)}/revert/commit`, {});
	// The revert may have truncated the synthetic system-prompt input, so
	// allow it to be injected again on the next message.
	ctx.injectedSystemPrompts.delete(sessionId);
}

export async function clearRevert(
	ctx: OpenCodeSessionContext,
	sessionId: string,
): Promise<void> {
	await ctx.delete(`/session/${enc(sessionId)}/revert`);
	ctx.injectedSystemPrompts.delete(sessionId);
}

export async function runCommand(
	ctx: OpenCodeTransportContext,
	sessionId: string,
	options: RunCommandOptions,
): Promise<void> {
	const body: Record<string, unknown> = {
		name: options.name,
		text: options.text ?? "",
	};
	if (options.files && options.files.length > 0) body["files"] = options.files;
	if (options.agents && options.agents.length > 0)
		body["agents"] = options.agents;
	if (options.skills && options.skills.length > 0)
		body["skills"] = options.skills;
	if (options.delivery) body["delivery"] = options.delivery;
	await ctx.post(`/session/${enc(sessionId)}/command`, body);
}

export async function summarizeSession(
	ctx: OpenCodeTransportContext,
	sessionId: string,
): Promise<void> {
	await ctx.post(`/session/${enc(sessionId)}/compact`, {});
}

// ─── Session Inbox (queue vs steer) ──────────────────────────────────────────

export async function listSessionInbox(
	ctx: OpenCodeTransportContext,
	sessionId: string,
): Promise<V2InboxItem[]> {
	const res = await ctx.get(`/session/${enc(sessionId)}/inbox`);
	return unwrapList<V2InboxItem>(res);
}

export async function cancelInboxItem(
	ctx: OpenCodeTransportContext,
	sessionId: string,
	inboxId: string,
): Promise<void> {
	await ctx.delete(
		`/session/${enc(sessionId)}/inbox/${encodeURIComponent(inboxId)}`,
	);
}

export async function updateInboxItem(
	ctx: OpenCodeTransportContext,
	sessionId: string,
	inboxId: string,
	delivery: "steer" | "queue",
): Promise<void> {
	await ctx.patch(
		`/session/${enc(sessionId)}/inbox/${encodeURIComponent(inboxId)}`,
		{ delivery },
	);
}

export async function moveSession(
	ctx: OpenCodeTransportContext,
	sessionId: string,
	directory: string,
): Promise<void> {
	await ctx.post(`/session/${enc(sessionId)}/move`, { directory });
}

export async function getSessionDiff(
	ctx: OpenCodeTransportContext,
	sessionId: string,
	messageId?: string,
): Promise<{ diffs: Array<{ path: string; diff: string }> }> {
	const params = new URLSearchParams();
	if (messageId) params.set("from", messageId);
	const query = params.toString();
	const res = await ctx.get(
		`/session/${enc(sessionId)}/diff${query ? `?${query}` : ""}`,
	);
	const diffs = unwrapList<V2FileDiff>(res).map((d) => ({
		path: d.file,
		diff: d.patch,
	}));
	return { diffs };
}
