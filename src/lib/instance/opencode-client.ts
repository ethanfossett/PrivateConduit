// ─── OpenCode v2 REST API Client (Facade) ───────────────────────────────────
// Thin public facade over decomposed OpenCode v2 domain sub-modules:
// - opencode-transport.ts    (HTTP transport, retries, timeouts, auth guard)
// - opencode-v2-mappers.ts   (wire shapes, DTO types, v2 → Conduit mappers)
// - opencode-sessions.ts     (sessions, messages, prompts, permissions, forms)
// - opencode-files-vcs.ts    (directory listing, bounded reads/writes, VCS)
// - opencode-pty.ts          (persistent & legacy ephemeral PTYs)
// - opencode-integrations.ts (MCP, credentials, integrations, plugins)
// - opencode-discovery.ts    (health, server info, agents, providers, config)
//
// All public methods remain real prototype methods on `OpenCodeClient` so
// `vi.spyOn(client, "<method>")` and `vi.spyOn(globalThis, "fetch")` work
// identically across all callers and tests.

import { DEFAULT_OPENCODE_URL } from "../constants.js";
import type {
	CredentialCreateInput,
	CredentialEntry,
	IntegrationAttempt,
	IntegrationAttemptStatus,
	IntegrationInfo,
	McpResourceCatalog,
	McpServerConfig,
	McpServerInfo,
	PluginInfo,
	ReferenceInfo,
	ServerInfo,
	SkillInfo,
} from "../shared-types.js";
import * as discovery from "./opencode-discovery.js";
import * as filesVcs from "./opencode-files-vcs.js";
import * as integrations from "./opencode-integrations.js";
import * as pty from "./opencode-pty.js";
import * as sessions from "./opencode-sessions.js";
import {
	API_PREFIX,
	atLocationPath,
	buildClientHeaders,
	executeRequest,
	extractAuthHeaders,
	type OpenCodeTransportContext,
} from "./opencode-transport.js";
import type {
	Agent,
	HealthResponse,
	Message,
	OpenCodeClientOptions,
	PermissionReplyOptions,
	PermissionRule,
	PersistentPtyCreateInput,
	PersistentPtyInfo,
	PersistentPtyReadResult,
	PersistentPtySnapshot,
	PromptOptions,
	ProviderListResult,
	PtyCreateOptions,
	QuestionReplyOptions,
	RunCommandOptions,
	SavedPermissionInfo,
	SessionCreateOptions,
	SessionDetail,
	SessionListOptions,
	SessionListPage,
	SessionStatus,
	V2InboxItem,
} from "./opencode-v2-mappers.js";

// ─── Public Re-exports ───────────────────────────────────────────────────────

export {
	MAX_FILE_READ_BYTES,
	MAX_INJECTED_SYSTEM_PROMPTS,
} from "./opencode-transport.js";
export {
	type Agent,
	type HealthResponse,
	type Message,
	mapMessages,
	type OpenCodeClientOptions,
	type PermissionReplyOptions,
	type PermissionRule,
	type PersistentPtyCreateInput,
	type PersistentPtyInfo,
	type PersistentPtyReadResult,
	type PersistentPtySnapshot,
	type PromptOptions,
	type Provider,
	type ProviderListResult,
	type PtyCreateOptions,
	type QuestionReplyOptions,
	type RunCommandOptions,
	type SavedPermissionInfo,
	type SessionCreateOptions,
	type SessionDetail,
	type SessionListOptions,
	type SessionListPage,
	type SessionOrder,
	type SessionStatus,
	type V2InboxItem,
} from "./opencode-v2-mappers.js";

// ─── Client ──────────────────────────────────────────────────────────────────

export class OpenCodeClient {
	private readonly baseUrl: string;
	private readonly headers: Record<string, string>;
	private readonly timeout: number;
	private readonly retries: number;
	private readonly retryDelay: number;
	/**
	 * Last custom system prompt injected as a synthetic input per session.
	 * Synthetic messages persist in OpenCode's history, so re-injecting an
	 * unchanged prompt on every turn would accumulate duplicates.
	 */
	private readonly injectedSystemPrompts = new Map<string, string>();
	private readonly transportCtx: OpenCodeTransportContext;
	private readonly sessionCtx: sessions.OpenCodeSessionContext;
	private readonly discoveryCtx: discovery.OpenCodeDiscoveryContext;

	constructor(options: OpenCodeClientOptions = {}) {
		this.baseUrl = (options.baseUrl ?? DEFAULT_OPENCODE_URL).replace(
			/\/+$/,
			"",
		);
		this.timeout = options.timeout ?? 10_000;
		this.retries = options.retries ?? 2;
		this.retryDelay = options.retryDelay ?? 1000;
		this.headers = buildClientHeaders(this.baseUrl, options);

		this.transportCtx = {
			baseUrl: this.baseUrl,
			headers: this.headers,
			timeout: this.timeout,
			retries: this.retries,
			retryDelay: this.retryDelay,
			request: (method, path, body, signal, retries) =>
				this.request(method, path, body, signal, retries),
			get: (path, signal) => this.get(path, signal),
			post: (path, body) => this.post(path, body),
			put: (path, body) => this.put(path, body),
			patch: (path, body) => this.patch(path, body),
			delete: (path) => this.delete(path),
			atLocation: (path) => this.atLocation(path),
			getAuthHeaders: () => this.getAuthHeaders(),
		};

		this.sessionCtx = {
			...this.transportCtx,
			injectedSystemPrompts: this.injectedSystemPrompts,
			getSession: (sessionId) => this.getSession(sessionId),
			switchModel: (sessionId, model) => this.switchModel(sessionId, model),
			switchAgent: (sessionId, agent) => this.switchAgent(sessionId, agent),
			getSessionPermissions: (sessionId) =>
				this.getSessionPermissions(sessionId),
			updateSessionPermissions: (sessionId, permissions) =>
				this.updateSessionPermissions(sessionId, permissions),
			listPendingQuestions: () => this.listPendingQuestions(),
		};

		this.discoveryCtx = {
			...this.transportCtx,
			getServerInfo: () => this.getServerInfo(),
		};
	}

	/** V2 location-aware provider routes accept an explicit directory query. */
	private atLocation(path: string): string {
		return atLocationPath(this.headers, path);
	}

	// ─── System & VCS ────────────────────────────────────────────────────────

	async getHealth(): Promise<HealthResponse> {
		return discovery.getHealth(this.discoveryCtx);
	}

	async getVcs(): Promise<{
		provider?: string;
		branch?: string;
		defaultBranch?: string;
	}> {
		return filesVcs.getVcs(this.transportCtx);
	}

	async listVcsBranches(options?: {
		search?: string;
		limit?: number;
	}): Promise<string[]> {
		return filesVcs.listVcsBranches(this.transportCtx, options);
	}

	async getVcsDiff(options?: {
		mode?: "working" | "branch" | "committed";
		base?: string;
		context?: number;
	}): Promise<
		Array<{
			path: string;
			diff: string;
			additions: number;
			deletions: number;
			status: string;
		}>
	> {
		return filesVcs.getVcsDiff(this.transportCtx, options);
	}

	// ─── Sessions ────────────────────────────────────────────────────────────

	async listSessions(options?: SessionListOptions): Promise<SessionDetail[]> {
		return (await this.listSessionsPage(options)).sessions;
	}

	async listSessionsPage(
		options?: SessionListOptions,
	): Promise<SessionListPage> {
		return sessions.listSessionsPage(this.transportCtx, options);
	}

	async getSession(sessionId: string): Promise<SessionDetail> {
		return sessions.getSession(this.transportCtx, sessionId);
	}

	async createSession(options?: SessionCreateOptions): Promise<SessionDetail> {
		return sessions.createSession(this.transportCtx, options);
	}

	async deleteSession(sessionId: string): Promise<void> {
		return sessions.deleteSession(this.sessionCtx, sessionId);
	}

	async updateSession(
		sessionId: string,
		updates: { title?: string; archived?: boolean },
	): Promise<SessionDetail> {
		return sessions.updateSession(this.sessionCtx, sessionId, updates);
	}

	async getSessionStatuses(): Promise<Record<string, SessionStatus>> {
		return sessions.getSessionStatuses(this.transportCtx);
	}

	// ─── Messages ────────────────────────────────────────────────────────────

	async getMessages(sessionId: string): Promise<Message[]> {
		return sessions.getMessages(this.transportCtx, sessionId);
	}

	async getMessage(sessionId: string, messageId: string): Promise<Message> {
		return sessions.getMessage(this.transportCtx, sessionId, messageId);
	}

	async getMessagesPage(
		sessionId: string,
		options?: { limit?: number; before?: string },
	): Promise<Message[]> {
		return sessions.getMessagesPage(this.transportCtx, sessionId, options);
	}

	async switchModel(
		sessionId: string,
		model: { providerID: string; modelID: string; variant?: string },
	): Promise<void> {
		return sessions.switchModel(this.transportCtx, sessionId, model);
	}

	async switchAgent(sessionId: string, agent: string): Promise<void> {
		return sessions.switchAgent(this.transportCtx, sessionId, agent);
	}

	async sendMessageAsync(
		sessionId: string,
		prompt: PromptOptions,
	): Promise<void> {
		return sessions.sendMessageAsync(this.sessionCtx, sessionId, prompt);
	}

	async abortSession(sessionId: string): Promise<void> {
		return sessions.abortSession(this.transportCtx, sessionId);
	}

	// ─── Permissions ─────────────────────────────────────────────────────────

	async listPendingPermissions(): Promise<
		Array<{ id: string; permission: string; [key: string]: unknown }>
	> {
		return sessions.listPendingPermissions(this.transportCtx);
	}

	async replyPermission(options: PermissionReplyOptions): Promise<void> {
		return sessions.replyPermission(this.transportCtx, options);
	}

	async listSavedPermissions(
		projectID?: string,
	): Promise<SavedPermissionInfo[]> {
		return sessions.listSavedPermissions(this.transportCtx, projectID);
	}

	async deleteSavedPermission(id: string): Promise<void> {
		return sessions.deleteSavedPermission(this.transportCtx, id);
	}

	async getSessionPermissions(sessionId: string): Promise<PermissionRule[]> {
		return sessions.getSessionPermissions(this.transportCtx, sessionId);
	}

	async updateSessionPermissions(
		sessionId: string,
		permissions: PermissionRule[],
	): Promise<void> {
		return sessions.updateSessionPermissions(
			this.transportCtx,
			sessionId,
			permissions,
		);
	}

	async addSessionPermission(
		sessionId: string,
		rule: PermissionRule,
	): Promise<void> {
		return sessions.addSessionPermission(this.sessionCtx, sessionId, rule);
	}

	// ─── Questions (v2 forms) ────────────────────────────────────────────────

	async listPendingQuestions(): Promise<
		Array<{ id: string; [key: string]: unknown }>
	> {
		return sessions.listPendingQuestions(this.transportCtx);
	}

	async replyQuestion(options: QuestionReplyOptions): Promise<void> {
		return sessions.replyQuestion(this.sessionCtx, options);
	}

	async rejectQuestion(id: string, sessionId?: string): Promise<void> {
		return sessions.rejectQuestion(this.transportCtx, id, sessionId);
	}

	// ─── Discovery ───────────────────────────────────────────────────────────

	async listAgents(): Promise<Agent[]> {
		return discovery.listAgents(this.transportCtx);
	}

	async listProviders(): Promise<ProviderListResult> {
		return discovery.listProviders(this.transportCtx);
	}

	async listCommands(
		directory?: string,
	): Promise<Array<{ name: string; description?: string }>> {
		return discovery.listCommands(this.transportCtx, directory);
	}

	async listSkills(directory?: string): Promise<SkillInfo[]> {
		return discovery.listSkills(this.transportCtx, directory);
	}

	async activateSkill(
		sessionId: string,
		skillId: string,
		options?: { resume?: boolean },
	): Promise<void> {
		return discovery.activateSkill(
			this.transportCtx,
			sessionId,
			skillId,
			options,
		);
	}

	async listProjects(): Promise<
		Array<{ id: string; name?: string; path?: string; worktree?: string }>
	> {
		return discovery.listProjects(this.transportCtx);
	}

	// ─── Session Advanced & Inbox ────────────────────────────────────────────

	async forkSession(
		sessionId: string,
		options: { messageID?: string; title?: string },
	): Promise<SessionDetail> {
		return sessions.forkSession(this.transportCtx, sessionId, options);
	}

	async revertSession(
		sessionId: string,
		messageId: string,
		options?: { files?: boolean },
	): Promise<void> {
		return sessions.revertSession(
			this.transportCtx,
			sessionId,
			messageId,
			options,
		);
	}

	async commitRevert(sessionId: string): Promise<void> {
		return sessions.commitRevert(this.sessionCtx, sessionId);
	}

	async clearRevert(sessionId: string): Promise<void> {
		return sessions.clearRevert(this.sessionCtx, sessionId);
	}

	async runCommand(
		sessionId: string,
		options: RunCommandOptions,
	): Promise<void> {
		return sessions.runCommand(this.transportCtx, sessionId, options);
	}

	async summarizeSession(sessionId: string): Promise<void> {
		return sessions.summarizeSession(this.transportCtx, sessionId);
	}

	async listSessionInbox(sessionId: string): Promise<V2InboxItem[]> {
		return sessions.listSessionInbox(this.transportCtx, sessionId);
	}

	async cancelInboxItem(sessionId: string, inboxId: string): Promise<void> {
		return sessions.cancelInboxItem(this.transportCtx, sessionId, inboxId);
	}

	async updateInboxItem(
		sessionId: string,
		inboxId: string,
		delivery: "steer" | "queue",
	): Promise<void> {
		return sessions.updateInboxItem(
			this.transportCtx,
			sessionId,
			inboxId,
			delivery,
		);
	}

	async moveSession(sessionId: string, directory: string): Promise<void> {
		return sessions.moveSession(this.transportCtx, sessionId, directory);
	}

	async getSessionDiff(
		sessionId: string,
		messageId?: string,
	): Promise<{ diffs: Array<{ path: string; diff: string }> }> {
		return sessions.getSessionDiff(this.transportCtx, sessionId, messageId);
	}

	// ─── PTY (persistent & legacy ephemeral) ─────────────────────────────────

	async listSessionTerminals(sessionId: string): Promise<PersistentPtyInfo[]> {
		return pty.listSessionTerminals(this.transportCtx, sessionId);
	}

	async createSessionTerminal(
		sessionId: string,
		input: PersistentPtyCreateInput,
	): Promise<PersistentPtyInfo> {
		return pty.createSessionTerminal(this.transportCtx, sessionId, input);
	}

	async getPersistentPty(ptyId: string): Promise<PersistentPtyInfo> {
		return pty.getPersistentPty(this.transportCtx, ptyId);
	}

	async updatePersistentPty(
		ptyId: string,
		size: { cols: number; rows: number },
		attachmentID?: string,
	): Promise<PersistentPtyInfo> {
		return pty.updatePersistentPty(
			this.transportCtx,
			ptyId,
			size,
			attachmentID,
		);
	}

	async deletePersistentPty(ptyId: string): Promise<void> {
		return pty.deletePersistentPty(this.transportCtx, ptyId);
	}

	async getPersistentPtySnapshot(
		ptyId: string,
	): Promise<PersistentPtySnapshot> {
		return pty.getPersistentPtySnapshot(this.transportCtx, ptyId);
	}

	async readSessionTerminal(
		sessionId: string,
		lines?: number,
	): Promise<PersistentPtyReadResult | null> {
		return pty.readSessionTerminal(this.transportCtx, sessionId, lines);
	}

	async listPtys(): Promise<Array<{ id: string; [key: string]: unknown }>> {
		return pty.listPtys(this.transportCtx);
	}

	async createPty(options?: PtyCreateOptions): Promise<{ id: string }> {
		return pty.createPty(this.transportCtx, options);
	}

	async deletePty(ptyId: string): Promise<void> {
		return pty.deletePty(this.transportCtx, ptyId);
	}

	async resizePty(ptyId: string, cols: number, rows: number): Promise<void> {
		return pty.resizePty(this.transportCtx, ptyId, cols, rows);
	}

	// ─── Files ───────────────────────────────────────────────────────────────

	async listDirectory(
		path?: string,
	): Promise<Array<{ name: string; type: string; size?: number }>> {
		return filesVcs.listDirectory(this.transportCtx, path);
	}

	async getFileContent(
		path: string,
	): Promise<{ content: string; binary?: boolean }> {
		return filesVcs.getFileContent(this.transportCtx, path);
	}

	async getFileStatus(): Promise<
		Array<{
			path: string;
			status: string;
			additions?: number;
			deletions?: number;
		}>
	> {
		return filesVcs.getFileStatus(this.transportCtx);
	}

	async writeFile(path: string, content: string): Promise<{ path: string }> {
		return filesVcs.writeFile(this.transportCtx, path, content);
	}

	// ─── Config, Server Info & References ────────────────────────────────────

	async getConfig(): Promise<Record<string, unknown>> {
		return discovery.getConfig(this.transportCtx);
	}

	async hasConfiguredProvider(providerID: string): Promise<boolean> {
		return discovery.hasConfiguredProvider(this.transportCtx, providerID);
	}

	async generateText(
		model: { providerID: string; modelID: string },
		prompt: string,
		signal?: AbortSignal,
	): Promise<string> {
		return discovery.generateText(this.transportCtx, model, prompt, signal);
	}

	async getServerInfo(): Promise<ServerInfo> {
		return discovery.getServerInfo(this.transportCtx);
	}

	async reloadConfig(): Promise<void> {
		return discovery.reloadConfig(this.transportCtx);
	}

	async listReferences(): Promise<ReferenceInfo[]> {
		return discovery.listReferences(this.transportCtx);
	}

	// ─── MCP Servers ─────────────────────────────────────────────────────────

	async listMcpServers(): Promise<McpServerInfo[]> {
		return integrations.listMcpServers(this.transportCtx);
	}

	async listMcpResources(): Promise<McpResourceCatalog> {
		return integrations.listMcpResources(this.transportCtx);
	}

	async addMcpServer(name: string, config: McpServerConfig): Promise<void> {
		return integrations.addMcpServer(this.transportCtx, name, config);
	}

	async removeMcpServer(name: string): Promise<void> {
		return integrations.removeMcpServer(this.transportCtx, name);
	}

	async connectMcpServer(name: string): Promise<void> {
		return integrations.connectMcpServer(this.transportCtx, name);
	}

	async disconnectMcpServer(name: string): Promise<void> {
		return integrations.disconnectMcpServer(this.transportCtx, name);
	}

	// ─── Integration Credentials ─────────────────────────────────────────────

	async listCredentials(): Promise<CredentialEntry[]> {
		return integrations.listCredentials(this.transportCtx);
	}

	async createCredential(
		input: CredentialCreateInput,
	): Promise<CredentialEntry> {
		return integrations.createCredential(this.transportCtx, input);
	}

	async updateCredential(id: string, label: string): Promise<void> {
		return integrations.updateCredential(this.transportCtx, id, label);
	}

	async deleteCredential(id: string): Promise<void> {
		return integrations.deleteCredential(this.transportCtx, id);
	}

	async activateCredential(id: string): Promise<void> {
		return integrations.activateCredential(this.transportCtx, id);
	}

	// ─── Integrations ────────────────────────────────────────────────────────

	async listIntegrations(): Promise<IntegrationInfo[]> {
		return integrations.listIntegrations(this.transportCtx);
	}

	async getIntegration(id: string): Promise<IntegrationInfo | undefined> {
		return integrations.getIntegration(this.transportCtx, id);
	}

	async integrationConnectKey(
		id: string,
		input: {
			key: string;
			label?: string;
			answer?: Record<string, unknown>;
		},
	): Promise<void> {
		return integrations.integrationConnectKey(this.transportCtx, id, input);
	}

	async integrationConnectOAuth(
		id: string,
		input: {
			methodID: string;
			label?: string;
			answer?: Record<string, unknown>;
		},
	): Promise<IntegrationAttempt> {
		return integrations.integrationConnectOAuth(this.transportCtx, id, input);
	}

	async integrationOAuthStatus(
		id: string,
		attemptID: string,
	): Promise<IntegrationAttemptStatus> {
		return integrations.integrationOAuthStatus(
			this.transportCtx,
			id,
			attemptID,
		);
	}

	async integrationOAuthComplete(
		id: string,
		attemptID: string,
		code?: string,
	): Promise<void> {
		return integrations.integrationOAuthComplete(
			this.transportCtx,
			id,
			attemptID,
			code,
		);
	}

	async integrationCancelOAuth(id: string, attemptID: string): Promise<void> {
		return integrations.integrationCancelOAuth(
			this.transportCtx,
			id,
			attemptID,
		);
	}

	async integrationConnectCommand(
		id: string,
		input: { methodID: string; label?: string },
	): Promise<IntegrationAttempt> {
		return integrations.integrationConnectCommand(this.transportCtx, id, input);
	}

	async integrationCommandStatus(
		id: string,
		attemptID: string,
	): Promise<IntegrationAttemptStatus> {
		return integrations.integrationCommandStatus(
			this.transportCtx,
			id,
			attemptID,
		);
	}

	async integrationCancelCommand(id: string, attemptID: string): Promise<void> {
		return integrations.integrationCancelCommand(
			this.transportCtx,
			id,
			attemptID,
		);
	}

	// ─── Plugins ─────────────────────────────────────────────────────────────

	async listPlugins(): Promise<PluginInfo[]> {
		return integrations.listPlugins(this.transportCtx);
	}

	async checkPlugins(target?: string): Promise<PluginInfo[]> {
		return integrations.checkPlugins(this.transportCtx, target);
	}

	async updatePlugins(targets: string[]): Promise<void> {
		return integrations.updatePlugins(this.transportCtx, targets);
	}

	// ─── Internal HTTP methods ───────────────────────────────────────────────

	private async request(
		method: string,
		path: string,
		body?: unknown,
		signal?: AbortSignal,
		retries = this.retries,
	): Promise<unknown> {
		return executeRequest(
			{
				baseUrl: this.baseUrl,
				headers: this.headers,
				timeout: this.timeout,
				retries: this.retries,
				retryDelay: this.retryDelay,
			},
			method,
			path,
			body,
			signal,
			retries,
		);
	}

	private get(path: string, signal?: AbortSignal): Promise<unknown> {
		return this.request("GET", path, undefined, signal);
	}

	private post(path: string, body: unknown): Promise<unknown> {
		return this.request("POST", path, body);
	}

	private put(path: string, body: unknown): Promise<unknown> {
		return this.request("PUT", path, body);
	}

	private patch(path: string, body: unknown): Promise<unknown> {
		return this.request("PATCH", path, body);
	}

	private delete(path: string): Promise<unknown> {
		return this.request("DELETE", path);
	}

	/** Expose the origin base URL (without the /api prefix). */
	getBaseUrl(): string {
		return this.baseUrl;
	}

	/** Expose the v2 API base URL for the SSE consumer. */
	getApiBaseUrl(): string {
		return `${this.baseUrl}${API_PREFIX}`;
	}

	/** Expose auth headers for SSE consumer and PTY upstream connections. */
	getAuthHeaders(): Record<string, string> {
		return extractAuthHeaders(this.headers);
	}
}
