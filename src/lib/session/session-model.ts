import type { OpenCodeClient } from "../instance/opencode-client.js";
import { loadRelaySettings } from "../relay/relay-settings.js";
import type { SessionOverrides } from "./session-overrides.js";

export function getSelectedSessionModel(
	overrides: SessionOverrides,
	sessionId: string,
	configDir?: string,
) {
	return overrides.isModelUserSelected(sessionId)
		? overrides.getModel(sessionId)
		: loadRelaySettings(configDir).sessionModels?.[sessionId];
}

export async function resolveSessionModel(
	deps: {
		overrides: SessionOverrides;
		client: Pick<OpenCodeClient, "getSession">;
		config?: { configDir?: string };
	},
	sessionId: string,
	configDir = deps.config?.configDir,
) {
	const selected = () =>
		getSelectedSessionModel(deps.overrides, sessionId, configDir);
	const model = selected();
	if (model) return model;

	const session = await deps.client.getSession(sessionId);
	return (
		selected() ??
		(session.modelID && session.providerID
			? { modelID: session.modelID, providerID: session.providerID }
			: deps.overrides.getModel(sessionId))
	);
}
