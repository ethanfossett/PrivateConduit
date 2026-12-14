// ─── OpenCode v2 Files & VCS ─────────────────────────────────────────────────
// Directory listing, bounded file reads (1 MiB cap + binary detection +
// path containment), file writes (containment + timeout), file status, and VCS.

import { OpenCodeApiError } from "../errors.js";
import { resolveContainedPath } from "../server/path-containment.js";
import {
	API_PREFIX,
	isBinaryBuffer,
	MAX_FILE_READ_BYTES,
	type OpenCodeTransportContext,
} from "./opencode-transport.js";
import {
	unwrapData,
	unwrapList,
	type V2FileDiff,
	type V2FileSystemEntry,
} from "./opencode-v2-mappers.js";

/** Validate that a file path is well-formed and contained within projectDir. */
export function assertContainedFilePath(
	ctx: OpenCodeTransportContext,
	path: string,
	endpoint: string,
	allowMissing = false,
): string {
	if (!path || path.includes("\0")) {
		throw new OpenCodeApiError("Invalid file path", {
			endpoint,
			responseStatus: 400,
		});
	}
	const projectDir = ctx.headers["x-opencode-directory"];
	if (!projectDir) return path;
	const check = resolveContainedPath(projectDir, path, { allowMissing });
	if (!check.ok) {
		throw new OpenCodeApiError(check.reason, {
			endpoint,
			responseStatus: 403,
		});
	}
	return check.relativePath;
}

// ─── Files ───────────────────────────────────────────────────────────────────

export async function listDirectory(
	ctx: OpenCodeTransportContext,
	path?: string,
): Promise<Array<{ name: string; type: string; size?: number }>> {
	const dirPath = assertContainedFilePath(ctx, path || ".", "/fs/list");
	const res = await ctx.get(`/fs/list?path=${encodeURIComponent(dirPath)}`);
	return unwrapList<V2FileSystemEntry>(res).map((e) => ({
		name: e.path.split("/").pop() ?? e.path,
		type: e.type,
	}));
}

export async function getFileContent(
	ctx: OpenCodeTransportContext,
	path: string,
): Promise<{ content: string; binary?: boolean }> {
	const safePath = assertContainedFilePath(ctx, path, "/fs/read");
	const url = `${ctx.baseUrl}${API_PREFIX}/fs/read/${safePath
		.split("/")
		.map(encodeURIComponent)
		.join("/")}`;
	const res = await fetch(url, {
		headers: ctx.headers,
		signal: AbortSignal.timeout(ctx.timeout),
	});
	if (!res.ok) {
		throw new OpenCodeApiError(
			`GET /api/fs/read/${safePath} failed with ${res.status}`,
			{
				endpoint: `/fs/read/${safePath}`,
				responseStatus: res.status,
			},
		);
	}
	const contentLengthHeader = res.headers?.get?.("content-length");
	if (contentLengthHeader) {
		const declaredBytes = Number.parseInt(contentLengthHeader, 10);
		if (Number.isFinite(declaredBytes) && declaredBytes > MAX_FILE_READ_BYTES) {
			await res.body?.cancel?.().catch(() => {});
			throw new OpenCodeApiError(
				`File exceeds maximum size limit (${MAX_FILE_READ_BYTES} bytes)`,
				{
					endpoint: `/fs/read/${safePath}`,
					responseStatus: 413,
				},
			);
		}
	}

	let bytes: Uint8Array;
	if (res.body && typeof res.body.getReader === "function") {
		const reader = res.body.getReader();
		const chunks: Uint8Array[] = [];
		let total = 0;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value) {
					total += value.byteLength;
					if (total > MAX_FILE_READ_BYTES) {
						await reader.cancel().catch(() => {});
						throw new OpenCodeApiError(
							`File exceeds maximum size limit (${MAX_FILE_READ_BYTES} bytes)`,
							{
								endpoint: `/fs/read/${safePath}`,
								responseStatus: 413,
							},
						);
					}
					chunks.push(value);
				}
			}
		} finally {
			reader.releaseLock();
		}
		const combined = new Uint8Array(total);
		let offset = 0;
		for (const c of chunks) {
			combined.set(c, offset);
			offset += c.byteLength;
		}
		bytes = combined;
	} else if (typeof res.arrayBuffer === "function") {
		const ab = await res.arrayBuffer();
		if (ab.byteLength > MAX_FILE_READ_BYTES) {
			throw new OpenCodeApiError(
				`File exceeds maximum size limit (${MAX_FILE_READ_BYTES} bytes)`,
				{
					endpoint: `/fs/read/${safePath}`,
					responseStatus: 413,
				},
			);
		}
		bytes = new Uint8Array(ab);
	} else {
		const text = await res.text();
		const encoded = Buffer.from(text, "utf-8");
		if (encoded.byteLength > MAX_FILE_READ_BYTES) {
			throw new OpenCodeApiError(
				`File exceeds maximum size limit (${MAX_FILE_READ_BYTES} bytes)`,
				{
					endpoint: `/fs/read/${safePath}`,
					responseStatus: 413,
				},
			);
		}
		bytes = encoded;
	}

	if (isBinaryBuffer(bytes)) {
		return { content: "", binary: true };
	}
	const content = Buffer.from(bytes).toString("utf-8");
	return { content, binary: false };
}

export async function getFileStatus(ctx: OpenCodeTransportContext): Promise<
	Array<{
		path: string;
		status: string;
		additions?: number;
		deletions?: number;
	}>
> {
	const res = await ctx.get("/vcs/status");
	return unwrapList<{
		file: string;
		status: string;
		additions: number;
		deletions: number;
	}>(res).map((s) => ({
		path: s.file,
		status: s.status,
		additions: s.additions,
		deletions: s.deletions,
	}));
}

export async function writeFile(
	ctx: OpenCodeTransportContext,
	path: string,
	content: string,
): Promise<{ path: string }> {
	const safePath = assertContainedFilePath(
		ctx,
		path,
		"/experimental/fs/write",
		true,
	);
	const url = `${ctx.baseUrl}${API_PREFIX}/experimental/fs/write?path=${encodeURIComponent(safePath)}`;
	const headers: Record<string, string> = {
		"Content-Type": "application/octet-stream",
		...ctx.getAuthHeaders(),
	};
	const res = await fetch(url, {
		method: "POST",
		headers,
		body: content,
		signal: AbortSignal.timeout(ctx.timeout),
	});
	if (!res.ok) {
		let responseBody: unknown;
		try {
			responseBody = await res.json();
		} catch {
			responseBody = await res.text().catch(() => "[body unreadable]");
		}
		throw new OpenCodeApiError(
			`POST /experimental/fs/write failed with ${res.status}`,
			{
				endpoint: "/experimental/fs/write",
				responseStatus: res.status,
				responseBody,
			},
		);
	}
	const data = unwrapData<{ path?: string }>(
		await res.json().catch(() => ({})),
	);
	return { path: data?.path ?? path };
}

// ─── VCS ─────────────────────────────────────────────────────────────────────

export async function getVcs(ctx: OpenCodeTransportContext): Promise<{
	provider?: string;
	branch?: string;
	defaultBranch?: string;
}> {
	const res = await ctx.get("/vcs");
	const data = unwrapData<{
		provider?: string;
		branch?: { current?: string; default?: string };
	}>(res);
	return {
		...(data?.provider !== undefined && { provider: data.provider }),
		...(data?.branch?.current !== undefined && {
			branch: data.branch.current,
		}),
		...(data?.branch?.default !== undefined && {
			defaultBranch: data.branch.default,
		}),
	};
}

export async function listVcsBranches(
	ctx: OpenCodeTransportContext,
	options?: { search?: string; limit?: number },
): Promise<string[]> {
	const params = new URLSearchParams();
	if (options?.search !== undefined) params.set("search", options.search);
	if (options?.limit !== undefined) params.set("limit", String(options.limit));
	const query = params.toString();
	const res = await ctx.get(`/vcs/branch${query ? `?${query}` : ""}`);
	return unwrapList<string>(res);
}

export async function getVcsDiff(
	ctx: OpenCodeTransportContext,
	options?: {
		mode?: "working" | "branch" | "committed";
		base?: string;
		context?: number;
	},
): Promise<
	Array<{
		path: string;
		diff: string;
		additions: number;
		deletions: number;
		status: string;
	}>
> {
	const params = new URLSearchParams();
	if (options?.mode !== undefined) params.set("mode", options.mode);
	if (options?.base !== undefined) params.set("base", options.base);
	if (options?.context !== undefined)
		params.set("context", String(options.context));
	const query = params.toString();
	const res = await ctx.get(`/vcs/diff${query ? `?${query}` : ""}`);
	return unwrapList<V2FileDiff>(res).map((d) => ({
		path: d.file,
		diff: d.patch,
		additions: d.additions,
		deletions: d.deletions,
		status: d.status,
	}));
}
