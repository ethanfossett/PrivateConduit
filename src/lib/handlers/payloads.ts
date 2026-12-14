import type {
	PermissionId,
	PromptFileAttachment,
	RequestId,
} from "../shared-types.js";
import type { VcsPayloadMap } from "../vcs-types.js";

// ─── Payload Type Map ────────────────────────────────────────────────────────

/**
 * Type map for all incoming WebSocket message payloads.
 * Each key corresponds to an IncomingMessageType, and the value
 * is the expected shape of the payload for that message type.
 *
 * NOTE: At the dispatch boundary, raw JSON is cast to these types.
 * Phase 2 (Valibot) will add runtime validation.
 */
export interface PayloadMap {
	message: {
		requestId?: string;
		text: string;
		/** Bind prepared submissions to the intended session. */
		sessionId?: string;
		/** Legacy image data-URLs (kept for older clients). */
		images?: string[];
		/** Arbitrary file attachments (v2 PromptInput.FileAttachment). */
		files?: PromptFileAttachment[];
		/** Inbox delivery mode: "steer" (send now) or "queue". */
		delivery?: "steer" | "queue";
		/** Explicit one-time override for server-side outbound secret scanning. */
		allowSecretsOnce?: boolean;
		/** Optional pending Private Research search ID to attach to this turn. */
		researchId?: string;
		/** Selected source indices (unique integers 0..4) from the pending research search. */
		researchSourceIndices?: number[];
	};
	cancel: { sessionId?: string };
	input_sync: { text: string; sessionId?: string };
	permission_response: {
		requestId: PermissionId;
		decision: string;
		persistScope?: "tool" | "pattern";
		persistPattern?: string;
		overrideReadOnly?: boolean;
	};
	ask_user_response: {
		toolId: string;
		/** Answer values keyed by v2 form field key (string or multiselect array). */
		answers: Record<string, string | string[]>;
		/** Explicit one-time override for server-side outbound secret scanning. */
		allowSecretsOnce?: boolean;
	};
	question_reject: { toolId: string };
	run_command: {
		requestId?: string;
		name: string;
		text?: string;
		sessionId?: string;
		delivery?: "steer" | "queue";
		/** Explicit one-time override for server-side outbound secret scanning. */
		allowSecretsOnce?: boolean;
	};
	new_session: {
		title?: string;
		requestId?: RequestId;
		model?: { providerID: string; modelID: string };
	};
	switch_session: { sessionId: string };
	view_session: { sessionId: string };
	delete_session: { sessionId: string };
	rename_session: { sessionId: string; title: string };
	fork_session: { sessionId: string; messageId?: string };
	summarize_session: { sessionId: string };
	list_sessions: Record<string, never>;
	search_sessions: {
		query: string;
		roots?: boolean;
		/** Opaque cursor from a previous search page (for "load more"). */
		cursor?: string;
		/** Max results per page. */
		limit?: number;
	};
	load_more_history: { sessionId?: string; offset: number };
	get_agents: Record<string, never>;
	switch_agent: { agentId: string; sessionId?: string };
	set_read_only: { enabled: boolean; sessionId?: string };
	set_system_prompt: {
		text: string;
		sessionId?: string;
		/** Explicit one-time override for server-side outbound secret scanning. */
		allowSecretsOnce?: boolean;
	};
	get_models: Record<string, never>;
	switch_model: { modelId: string; providerId: string; sessionId?: string };
	set_default_model: { provider: string; model: string };
	switch_variant: { variant: string; sessionId?: string };
	get_commands: Record<string, never>;
	list_inbox: { sessionId?: string };
	cancel_inbox: { inboxId: string; sessionId?: string };
	set_inbox_delivery: {
		inboxId: string;
		delivery: "steer" | "queue";
		sessionId?: string;
	};
	get_skills: { directory?: string };
	activate_skill: { skillId: string; sessionId?: string; resume?: boolean };
	get_projects: Record<string, never>;
	add_project: { directory: string; instanceId?: string };
	list_directories: { path: string };
	remove_project: { slug: string };
	rename_project: { slug: string; title: string };
	get_file_list: { path?: string };
	get_file_content: { path: string };
	get_file_tree: Record<string, never>;
	save_file: { path: string; content: string };
	get_vcs: VcsPayloadMap["get_vcs"];
	get_vcs_diff: VcsPayloadMap["get_vcs_diff"];
	vcs_stage: VcsPayloadMap["vcs_stage"];
	vcs_unstage: VcsPayloadMap["vcs_unstage"];
	vcs_discard: VcsPayloadMap["vcs_discard"];
	vcs_commit: VcsPayloadMap["vcs_commit"];
	vcs_branch_switch: VcsPayloadMap["vcs_branch_switch"];
	get_tool_content: { toolId: string };
	terminal_command: { action: string; ptyId?: string };
	pty_create: Record<string, never>;
	pty_input: { ptyId: string; data: string };
	pty_resize: { ptyId: string; cols?: number; rows?: number };
	pty_close: { ptyId: string };
	// ── MCP servers ──────────────────────────────────────────────────────────
	list_mcp: Record<string, never>;
	list_mcp_resources: Record<string, never>;
	mcp_connect: { server: string };
	mcp_disconnect: { server: string };
	// ── Server-provided references ────────────────────────────────────────────
	get_references: Record<string, never>;
	// ── Server info / config ──────────────────────────────────────────────────
	get_server_info: Record<string, never>;
	reload_config: Record<string, never>;
}
