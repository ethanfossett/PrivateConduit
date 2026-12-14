// ─── Model Handlers ──────────────────────────────────────────────────────────

import { formatErrorDetail } from "../errors.js";
import {
	loadRelaySettings,
	saveRelaySettings,
} from "../relay/relay-settings.js";
import { resolveSessionModel } from "../session/session-model.js";
import type { PayloadMap } from "./payloads.js";
import { resolveSession } from "./resolve-session.js";
import type { HandlerDeps } from "./types.js";

export async function handleGetModels(
	deps: HandlerDeps,
	clientId: string,
	_payload: PayloadMap["get_models"],
): Promise<void> {
	const providerResult = await deps.client.listProviders();
	const connectedSet = new Set(providerResult.connected);
	const providers = providerResult.providers
		.map((p) => ({
			id: p.id || p.name || "",
			name: p.name || p.id || "",
			configured: connectedSet.has(p.id) || connectedSet.has(p.name),
			...(p.location && { location: p.location }),
			...(p.endpointPort && { endpointPort: p.endpointPort }),
			models: (p.models ?? []).map((m) => ({
				id: m.id,
				name: m.name || m.id,
				provider: p.id || p.name || "",
				...(m.limit && { limit: m.limit }),
				...(m.variants &&
					Object.keys(m.variants).length > 0 && {
						variants: Object.keys(m.variants),
					}),
			})),
		}))
		.filter((p) => p.configured);
	deps.wsHandler.sendTo(clientId, { type: "model_list", providers });

	const activeId = resolveSession(deps, clientId);
	let activeModel = deps.overrides.defaultModel;
	if (activeId) {
		try {
			activeModel = await resolveSessionModel(deps, activeId);
		} catch (err) {
			deps.log.warn(
				`client=${clientId} session=${activeId} Failed to get session model info: ${formatErrorDetail(err)}`,
			);
		}
	}
	if (activeId || activeModel) {
		deps.wsHandler.sendTo(clientId, {
			type: "model_info",
			model: activeModel?.modelID ?? "",
			provider: activeModel?.providerID ?? "",
			...(activeId && { sessionId: activeId }),
		});
	}

	const currentVariant = activeId
		? deps.overrides.getVariant(activeId)
		: deps.overrides.defaultVariant;
	const modelForVariant = activeModel;
	let variantList: string[] = [];
	if (modelForVariant) {
		for (const p of providers) {
			if (p.id !== modelForVariant.providerID) continue;
			const m = p.models.find((mod) => mod.id === modelForVariant.modelID);
			if (m?.variants) {
				variantList = m.variants;
				break;
			}
		}
	}
	deps.wsHandler.sendTo(clientId, {
		type: "variant_info",
		variant: currentVariant,
		variants: variantList,
		...(activeId ? { sessionId: activeId } : {}),
	});
}

export async function handleSwitchModel(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["switch_model"],
): Promise<void> {
	const { modelId, providerId, sessionId: payloadSessionId } = payload;
	const sessionId =
		payloadSessionId ?? deps.wsHandler.getClientSession(clientId);
	if (!modelId || !providerId || !sessionId) return;

	// Keep the selection for the next prompt. Updating OpenCode here could
	// alter a turn that is already running in this session.
	const model = { providerID: providerId, modelID: modelId };
	const modelKey = `${providerId}/${modelId}`;
	let availableVariants: string[] = [];
	try {
		const result = await deps.client.listProviders();
		const entry = result.providers
			.find((p) => p.id === providerId)
			?.models?.find((m) => m.id === modelId);
		availableVariants = Object.keys(entry?.variants ?? {});
	} catch {
		// Variant discovery is best effort.
	}
	const settings = loadRelaySettings(deps.config.configDir);
	const defaultVariant = settings.defaultVariants?.[modelKey] ?? "";
	const variant = availableVariants.includes(defaultVariant)
		? defaultVariant
		: "";

	saveRelaySettings(
		{
			sessionModels: { [sessionId]: model },
			sessionVariants: { [sessionId]: variant },
		},
		deps.config.configDir,
	);
	deps.overrides.setModel(sessionId, model);
	deps.overrides.setVariant(sessionId, variant);
	deps.wsHandler.sendToSession(sessionId, {
		type: "model_info",
		model: modelId,
		provider: providerId,
		sessionId,
	});
	deps.wsHandler.sendToSession(sessionId, {
		type: "variant_info",
		variant,
		variants: availableVariants,
		sessionId,
	});
	deps.log.info(
		`client=${clientId} session=${sessionId} Switched to: ${modelId} (${providerId})`,
	);
}

export async function handleSetDefaultModel(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["set_default_model"],
): Promise<void> {
	const { provider, model } = payload;
	if (!provider || !model) return;

	const modelSpec = `${provider}/${model}`;
	const override = { providerID: provider, modelID: model };
	deps.overrides.setDefaultModel(override);
	saveRelaySettings({ defaultModel: modelSpec }, deps.config.configDir);

	deps.wsHandler.broadcast({ type: "model_info", model, provider });
	deps.wsHandler.broadcast({
		type: "default_model_info",
		model,
		provider,
	});
	deps.log.info(`client=${clientId} Set default: ${model} (${provider})`);

	// Send variant_info for the new default model
	try {
		const providerResult = await deps.client.listProviders();
		let availableVariants: string[] = [];
		for (const p of providerResult.providers) {
			const m = (p.models ?? []).find((mod) => mod.id === model);
			if (m?.variants) {
				availableVariants = Object.keys(m.variants);
				break;
			}
		}
		const settings = loadRelaySettings(deps.config.configDir);
		const modelKey = `${provider}/${model}`;
		const persistedVariant = settings.defaultVariants?.[modelKey] ?? "";
		const validVariant =
			persistedVariant && availableVariants.includes(persistedVariant)
				? persistedVariant
				: "";
		deps.overrides.defaultVariant = validVariant;
		deps.wsHandler.broadcast({
			type: "variant_info",
			variant: validVariant,
			variants: availableVariants,
		});
	} catch {
		// variant_info is best-effort
	}
}

export async function handleSwitchVariant(
	deps: HandlerDeps,
	clientId: string,
	payload: PayloadMap["switch_variant"],
): Promise<void> {
	const { variant } = payload;
	const sessionId = payload.sessionId ?? resolveSession(deps, clientId);

	// Resolve active model — per-session override first, then the OpenCode
	// session's own model, then the global default.
	let activeModel = deps.overrides.defaultModel;
	if (sessionId) {
		try {
			activeModel = await resolveSessionModel(deps, sessionId);
		} catch {
			activeModel = deps.overrides.getModel(sessionId);
		}
	}

	if (sessionId) {
		deps.overrides.setVariant(sessionId, variant);
		// Per-chat strength is independent: remember it for this session only.
		saveRelaySettings(
			{ sessionVariants: { [sessionId]: variant } },
			deps.config.configDir,
		);
	} else {
		// No session — set the global default variant so new sessions inherit it
		deps.overrides.defaultVariant = variant;
		// Model-level default is only updated from an explicit no-session change,
		// never as a side effect of one chat (that leaked across chats before).
		if (activeModel) {
			const modelKey = `${activeModel.providerID}/${activeModel.modelID}`;
			saveRelaySettings(
				{ defaultVariants: { [modelKey]: variant } },
				deps.config.configDir,
			);
		}
	}

	// Send variant_info to all clients viewing this session
	// so other tabs stay in sync
	let availableVariants: string[] = [];
	if (activeModel) {
		try {
			const providerResult = await deps.client.listProviders();
			for (const p of providerResult.providers) {
				if (p.id !== activeModel.providerID) continue;
				const m = (p.models ?? []).find(
					(mod) => mod.id === activeModel.modelID,
				);
				if (m?.variants) {
					availableVariants = Object.keys(m.variants);
					break;
				}
			}
		} catch (err) {
			deps.log.warn(
				`Failed to fetch variant list: ${err instanceof Error ? err.message : err}`,
			);
		}
	}
	if (sessionId) {
		deps.wsHandler.sendTo(clientId, {
			type: "variant_info",
			variant,
			variants: availableVariants,
			sessionId,
		});
		deps.wsHandler.sendToSession(sessionId, {
			type: "variant_info",
			variant,
			variants: availableVariants,
			sessionId,
		});
	} else {
		deps.wsHandler.sendTo(clientId, {
			type: "variant_info",
			variant,
			variants: availableVariants,
		});
	}
	deps.log.info(
		`client=${clientId} session=${sessionId ?? "?"} Switched variant to: ${variant || "default"}`,
	);
}
