// ─── OpenCode v2 PTY (Persistent & Legacy Ephemeral) ─────────────────────────
// Persistent PTY routes (/experimental/session/{id}/terminal and
// /experimental/persistent-pty/{id}) and legacy ephemeral /pty routes.

import { enc, type OpenCodeTransportContext } from "./opencode-transport.js";
import {
	type PersistentPtyCreateInput,
	type PersistentPtyInfo,
	type PersistentPtyReadResult,
	type PersistentPtySnapshot,
	type PtyCreateOptions,
	unwrapData,
	unwrapList,
	type V2PersistentPty,
	type V2Pty,
} from "./opencode-v2-mappers.js";

// ─── PTY (persistent, v2 experimental) ───────────────────────────────────────

export async function listSessionTerminals(
	ctx: OpenCodeTransportContext,
	sessionId: string,
): Promise<PersistentPtyInfo[]> {
	const res = await ctx.get(`/experimental/session/${enc(sessionId)}/terminal`);
	return unwrapList<V2PersistentPty>(res);
}

export async function createSessionTerminal(
	ctx: OpenCodeTransportContext,
	sessionId: string,
	input: PersistentPtyCreateInput,
): Promise<PersistentPtyInfo> {
	const res = await ctx.post(
		`/experimental/session/${enc(sessionId)}/terminal`,
		input,
	);
	return unwrapData<V2PersistentPty>(res);
}

export async function getPersistentPty(
	ctx: OpenCodeTransportContext,
	ptyId: string,
): Promise<PersistentPtyInfo> {
	const res = await ctx.get(`/experimental/persistent-pty/${enc(ptyId)}`);
	return unwrapData<V2PersistentPty>(res);
}

export async function updatePersistentPty(
	ctx: OpenCodeTransportContext,
	ptyId: string,
	size: { cols: number; rows: number },
	attachmentID?: string,
): Promise<PersistentPtyInfo> {
	const res = await ctx.put(`/experimental/persistent-pty/${enc(ptyId)}`, {
		size,
		...(attachmentID && { attachmentID }),
	});
	return unwrapData<V2PersistentPty>(res);
}

export async function deletePersistentPty(
	ctx: OpenCodeTransportContext,
	ptyId: string,
): Promise<void> {
	await ctx.delete(`/experimental/persistent-pty/${enc(ptyId)}`);
}

export async function getPersistentPtySnapshot(
	ctx: OpenCodeTransportContext,
	ptyId: string,
): Promise<PersistentPtySnapshot> {
	const res = await ctx.get(
		`/experimental/persistent-pty/${enc(ptyId)}/snapshot`,
	);
	return unwrapData<PersistentPtySnapshot>(res);
}

export async function readSessionTerminal(
	ctx: OpenCodeTransportContext,
	sessionId: string,
	lines?: number,
): Promise<PersistentPtyReadResult | null> {
	const query = lines !== undefined ? `?lines=${lines}` : "";
	const res = await ctx.get(
		`/experimental/session/${enc(sessionId)}/terminal/read${query}`,
	);
	const data = unwrapData<PersistentPtyReadResult | null>(res);
	return data ?? null;
}

// ─── PTY (legacy ephemeral v1 — retained for back-compat) ────────────────────

export async function listPtys(
	ctx: OpenCodeTransportContext,
): Promise<Array<{ id: string; [key: string]: unknown }>> {
	const res = await ctx.get("/pty");
	return unwrapList<V2Pty>(res) as Array<{
		id: string;
		[key: string]: unknown;
	}>;
}

export async function createPty(
	ctx: OpenCodeTransportContext,
	options?: PtyCreateOptions,
): Promise<{ id: string }> {
	const res = await ctx.post("/pty", options ?? {});
	return unwrapData<V2Pty>(res) as { id: string };
}

export async function deletePty(
	ctx: OpenCodeTransportContext,
	ptyId: string,
): Promise<void> {
	await ctx.delete(`/pty/${enc(ptyId)}`);
}

export async function resizePty(
	ctx: OpenCodeTransportContext,
	ptyId: string,
	cols: number,
	rows: number,
): Promise<void> {
	await ctx.put(`/pty/${enc(ptyId)}`, { size: { cols, rows } });
}
