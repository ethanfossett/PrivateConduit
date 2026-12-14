// ─── OpenCode v2 Discovery, System, Config & Generation ──────────────────────
// Health/server info, agents, providers/models, commands, skills, projects,
// references, config inspection/reload, and one-shot text generation.

import { setTimeout as wait } from "node:timers/promises";
import { OpenCodeApiError } from "../errors.js";
import type { ReferenceInfo, ServerInfo, SkillInfo } from "../shared-types.js";
import { enc, type OpenCodeTransportContext } from "./opencode-transport.js";
import {
	type Agent,
	type HealthResponse,
	mapAgent,
	mapProviders,
	mapSkill,
	type ProviderListResult,
	unwrapData,
	unwrapList,
	type V2Agent,
	type V2ModelInfo,
	type V2ProviderInfo,
	type V2Skill,
} from "./opencode-v2-mappers.js";

/** Extended transport context for discovery operations that call `getServerInfo`. */
export interface OpenCodeDiscoveryContext extends OpenCodeTransportContext {
	getServerInfo(): Promise<ServerInfo>;
}

// ─── System / Server Info ────────────────────────────────────────────────────

export async function getHealth(
	ctx: OpenCodeDiscoveryContext,
): Promise<HealthResponse> {
	// Prefer /api/info (identity + readiness). Fall back to the cheap
	// authenticated /api/location probe when /info is unavailable.
	try {
		const info = await ctx.getServerInfo();
		return {
			ok: true,
			...(info.version ? { version: info.version } : {}),
		} as HealthResponse;
	} catch {
		await ctx.get("/location");
		return { ok: true } as HealthResponse;
	}
}

export async function getServerInfo(
	ctx: OpenCodeTransportContext,
): Promise<ServerInfo> {
	const res = await ctx.get("/info");
	return unwrapData<ServerInfo>(res);
}

export async function reloadConfig(
	ctx: OpenCodeTransportContext,
): Promise<void> {
	await ctx.post("/location/reload", {});
}

// ─── Discovery ───────────────────────────────────────────────────────────────

export async function listAgents(
	ctx: OpenCodeTransportContext,
): Promise<Agent[]> {
	const res = await ctx.get("/agent");
	return unwrapList<V2Agent>(res).map(mapAgent);
}

export async function listProviders(
	ctx: OpenCodeTransportContext,
): Promise<ProviderListResult> {
	const [providerRes, modelRes, defaultRes] = await Promise.all([
		ctx.get(ctx.atLocation("/provider")),
		ctx.get(ctx.atLocation("/model")),
		ctx.get(ctx.atLocation("/model/default")).catch(() => undefined),
	]);
	const providers = unwrapList<V2ProviderInfo>(providerRes);
	const models = unwrapList<V2ModelInfo>(modelRes);
	const defaultModel =
		defaultRes === undefined
			? undefined
			: (unwrapData<V2ModelInfo | null>(defaultRes) ?? undefined);
	return mapProviders(providers, models, defaultModel);
}

export async function listCommands(
	ctx: OpenCodeTransportContext,
	_directory?: string,
): Promise<Array<{ name: string; description?: string }>> {
	const res = await ctx.get("/command");
	return unwrapList<{ name: string; description?: string }>(res);
}

export async function listSkills(
	ctx: OpenCodeTransportContext,
	directory?: string,
): Promise<SkillInfo[]> {
	const query =
		directory != null
			? `?location[directory]=${encodeURIComponent(directory)}`
			: "";
	const res = await ctx.get(`/skill${query}`);
	return unwrapList<V2Skill>(res).map(mapSkill);
}

export async function activateSkill(
	ctx: OpenCodeTransportContext,
	sessionId: string,
	skillId: string,
	options?: { resume?: boolean },
): Promise<void> {
	const body: Record<string, unknown> = { id: skillId };
	if (options?.resume !== undefined) body["resume"] = options.resume;
	await ctx.post(`/experimental/session/${enc(sessionId)}/skill`, body);
}

export async function listProjects(
	ctx: OpenCodeTransportContext,
): Promise<
	Array<{ id: string; name?: string; path?: string; worktree?: string }>
> {
	const res = await ctx.get("/project");
	const list = Array.isArray(res) ? res : unwrapList<unknown>(res);
	return (list as Array<{ id?: string; canonical?: string; name?: string }>)
		.filter((p) => typeof p?.id === "string")
		.map((p) => ({
			id: p.id as string,
			...(p.name !== undefined && { name: p.name }),
			...(p.canonical !== undefined && {
				path: p.canonical,
				worktree: p.canonical,
			}),
		}));
}

export async function listReferences(
	ctx: OpenCodeTransportContext,
): Promise<ReferenceInfo[]> {
	const res = await ctx.get("/reference");
	return unwrapList<ReferenceInfo>(res);
}

// ─── Config & Generation ─────────────────────────────────────────────────────

export async function getConfig(
	ctx: OpenCodeTransportContext,
): Promise<Record<string, unknown>> {
	const res = await ctx.get("/config");
	const entries = Array.isArray(res)
		? res
		: unwrapList<Record<string, unknown>>(res);
	// Merge document config entries into a single effective config object.
	const merged: Record<string, unknown> = {};
	for (const entry of entries) {
		if (!entry || typeof entry !== "object") continue;
		if ((entry as { type?: string }).type !== "document") continue;
		const info = (entry as { info?: unknown }).info;
		if (info && typeof info === "object") {
			const cfg = (info as { config?: unknown }).config ?? info;
			if (cfg && typeof cfg === "object" && !Array.isArray(cfg)) {
				Object.assign(merged, cfg as Record<string, unknown>);
			}
		}
	}
	return merged;
}

export async function hasConfiguredProvider(
	ctx: OpenCodeTransportContext,
	providerID: string,
): Promise<boolean> {
	const res = await ctx.get(ctx.atLocation("/config"));
	const entries = Array.isArray(res) ? res : unwrapList<unknown>(res);
	return entries.some((entry) => {
		const document = entry as {
			type?: string;
			info?: {
				providers?: Record<string, unknown>;
				config?: { providers?: Record<string, unknown> };
			};
		} | null;
		if (document?.type !== "document") return false;
		const providers =
			document.info?.config?.providers ?? document.info?.providers;
		return !!providers && Object.hasOwn(providers, providerID);
	});
}

export async function generateText(
	ctx: OpenCodeTransportContext,
	model: { providerID: string; modelID: string },
	prompt: string,
	signal?: AbortSignal,
): Promise<string> {
	for (const delay of [250, 750, 1500, 0]) {
		try {
			const res = await ctx.request(
				"POST",
				"/experimental/generate",
				{
					model: { providerID: model.providerID, id: model.modelID },
					prompt,
				},
				signal,
				0,
			);
			return unwrapData<{ text?: string }>(res)?.text ?? "";
		} catch (err) {
			// OpenCode can report healthy before its provider plugins load.
			// This typed rejection happens before submission to the provider.
			if (
				!delay ||
				!(err instanceof OpenCodeApiError) ||
				err.responseStatus !== 404 ||
				(err.responseBody as { _tag?: string } | null)?._tag !==
					"ModelNotFoundError"
			)
				throw err;
			await wait(delay, undefined, signal ? { signal } : undefined);
		}
	}
	throw new Error("OpenCode model did not become available.");
}
