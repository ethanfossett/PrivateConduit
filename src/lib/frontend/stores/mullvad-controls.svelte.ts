// ─── Mullvad Privacy Control Center Store ────────────────────────────────────
// Lightweight Svelte 5 state & fetch actions for Mullvad live diagnostics,
// runtime surface toggles, excerpt budget / max results, and per-session
// allowed fetch domains. All mutations include `x-conduit-request: 1` + JSON.

import {
	discoveryState,
	type MullvadDiagnosticCode,
	type MullvadHealthPosture,
	type MullvadProvider,
	resolveCodeWebEgressMode,
	type WebBridgeKind,
	type WebEgressMode,
} from "./discovery.svelte.js";

export interface MullvadRuntimeSettings {
	interactiveChatEnabled: boolean;
	interactiveCodeEnabled: boolean;
	agentMcpEnabled: boolean;
	codeMaxChars: number;
	maxResults: number;
}

export interface MullvadCapabilities {
	workerConfigured: boolean;
	provider: MullvadProvider;
	mcpSocketConfigured: boolean;
	mcpServerRunning: boolean;
	mcpRegisteredCount: number;
	sandboxed: boolean;
	networkIsolated: boolean;
	webBridge: WebBridgeKind;
	egressMode: WebEgressMode;
}

export interface MullvadDiagnosticDescriptor {
	code: MullvadDiagnosticCode;
	tone: "safe" | "caution" | "error" | "muted";
	badge: string;
	summary: string;
	actionHint: string;
}

const DEFAULT_SETTINGS: MullvadRuntimeSettings = {
	interactiveChatEnabled: true,
	interactiveCodeEnabled: true,
	agentMcpEnabled: true,
	codeMaxChars: 2400,
	maxResults: 5,
};

const DEFAULT_CAPABILITIES: MullvadCapabilities = {
	workerConfigured: false,
	provider: "unknown",
	mcpSocketConfigured: false,
	mcpServerRunning: false,
	mcpRegisteredCount: 0,
	sandboxed: false,
	networkIsolated: false,
	webBridge: "none",
	egressMode: "direct_host",
};

const MUTATION_HEADERS: Record<string, string> = {
	"Content-Type": "application/json",
	"x-conduit-request": "1",
};

const BLOCKED_HOST_SUFFIXES = [
	".local",
	".internal",
	".localhost",
	".home",
	".test",
	".invalid",
	".onion",
	".ts.net",
	".home.arpa",
	".lan",
	".arpa",
] as const;

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NUMERIC_OR_HEX_LABEL_RE = /^(?:0x[0-9a-f]+|\d+)$/i;

/**
 * Client-side FQDN validator mirroring backend `isValidSinglePublicHostname()`.
 * Rejects wildcards, protocols, paths, ports, IP literals, and private suffixes.
 */
export function validatePublicFqdnInput(
	raw: string,
): { ok: true; host: string } | { ok: false; error: string } {
	const host = raw.trim().toLowerCase();
	if (!host) {
		return {
			ok: false,
			error: "Enter a public domain name (e.g. docs.svelte.dev).",
		};
	}
	if (host.length < 3 || host.length > 253) {
		return { ok: false, error: "Domain must be between 3 and 253 characters." };
	}
	if (/[\s*?/:@\\[\]]/.test(host)) {
		return {
			ok: false,
			error:
				"Enter a single hostname only — no wildcards (*), protocols (https://), ports, or paths.",
		};
	}
	if (host.startsWith(".") || host.endsWith(".") || host.includes("..")) {
		return { ok: false, error: "Malformed domain name." };
	}
	const labels = host.split(".");
	if (labels.length < 2) {
		return {
			ok: false,
			error: "Single-label and local hostnames are not allowed.",
		};
	}
	if (labels.every((label) => NUMERIC_OR_HEX_LABEL_RE.test(label))) {
		return { ok: false, error: "IP addresses are not allowed." };
	}
	for (const label of labels) {
		if (!DNS_LABEL_RE.test(label)) {
			return { ok: false, error: "Domain contains invalid characters." };
		}
	}
	const tld = labels[labels.length - 1] ?? "";
	if (/^\d+$/.test(tld)) {
		return { ok: false, error: "IP addresses are not allowed." };
	}
	if (
		host === "localhost" ||
		BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
	) {
		return {
			ok: false,
			error:
				"Local, private, and Tailnet domains (.ts.net, .local) are blocked.",
		};
	}
	return { ok: true, host };
}

export function formatProviderLabel(
	provider: MullvadProvider | undefined,
): string {
	if (provider === "searxng") return "SearXNG";
	if (provider === "brave") return "Brave Search";
	return "Not configured";
}

export function resolveDiagnosticCode(
	posture: MullvadHealthPosture | null | undefined,
): MullvadDiagnosticCode {
	if (!posture || !posture.configured || posture.status === "unconfigured") {
		return "unconfigured";
	}
	if (posture.diagnosticCode) return posture.diagnosticCode;
	if (posture.status === "verified") return "verified";
	if (posture.errorCode === "auth_mismatch") return "auth_mismatch";
	if (posture.errorCode === "search_backend_failed") {
		return "search_backend_failed";
	}
	if (
		posture.errorCode === "relay_unreachable" ||
		posture.errorCode === "network_error"
	) {
		return "relay_unreachable";
	}
	return "exit_unverified";
}

export function describeMullvadDiagnostic(
	code: MullvadDiagnosticCode,
	provider?: MullvadProvider,
): MullvadDiagnosticDescriptor {
	const providerName =
		provider === "searxng"
			? "SearXNG"
			: provider === "brave"
				? "Brave Search"
				: "search backend";
	switch (code) {
		case "verified":
			return {
				code,
				tone: "safe",
				badge: "Verified",
				summary:
					"Mullvad WireGuard exit verified via am.i.mullvad.net and search backend is healthy.",
				actionHint:
					"Web research and fetches leave exclusively through Mullvad VPN.",
			};
		case "unconfigured":
			return {
				code,
				tone: "muted",
				badge: "Not Configured",
				summary:
					"Private Mullvad search worker is not configured on this host.",
				actionHint:
					"Configure the loopback search worker environment on the host to enable private web research.",
			};
		case "relay_unreachable":
			return {
				code,
				tone: "error",
				badge: "Relay Unreachable",
				summary:
					"Cannot reach the local Mullvad search worker on host loopback (connection refused or timed out).",
				actionHint:
					"Check that the search stack service is running on the host, then tap Verify Tunnel Now.",
			};
		case "auth_mismatch":
			return {
				code,
				tone: "error",
				badge: "Auth Mismatch",
				summary:
					"The search worker rejected Private Conduit's Bearer token (HTTP 401).",
				actionHint:
					"Verify CONDUIT_MULLVAD_SEARCH_TOKEN / CONDUIT_CHAT_SEARCH_TOKEN matches the worker token on the host.",
			};
		case "exit_unverified":
			return {
				code,
				tone: "error",
				badge: "Exit Unverified",
				summary:
					"Mullvad VPN exit check failed — all private search and page fetches are blocked fail-closed.",
				actionHint:
					"Check the Gluetun/WireGuard tunnel on the host, then tap Verify Tunnel Now.",
			};
		case "search_backend_failed":
			return {
				code,
				tone: "error",
				badge: "Backend Failed",
				summary: `Mullvad tunnel exit is reachable, but the ${providerName} backend failed its health check.`,
				actionHint:
					provider === "brave"
						? "Verify BRAVE_SEARCH_API_KEY is configured in the search worker environment."
						: "Check the local SearXNG container health in the search stack.",
			};
	}
}

export const mullvadControls = $state({
	loading: false,
	loaded: false,
	verifying: false,
	saving: false,
	error: null as string | null,
	verifyFeedback: null as string | null,
	cooldownUntil: 0,
	posture: null as MullvadHealthPosture | null,
	settings: { ...DEFAULT_SETTINGS } as MullvadRuntimeSettings,
	capabilities: { ...DEFAULT_CAPABILITIES } as MullvadCapabilities,
	domains: [] as string[],
	domainsLoading: false,
	domainsSaving: false,
	domainsError: null as string | null,
	domainsScope: null as string | null,
});

function syncDiscoveryFromSnapshot(
	posture: MullvadHealthPosture | null,
	capabilities?: MullvadCapabilities,
): void {
	if (posture) {
		discoveryState.mullvadPosture = posture;
	}
	if (capabilities) {
		const nextSandbox = discoveryState.sandboxPosture
			? {
					...discoveryState.sandboxPosture,
					sandboxed: capabilities.sandboxed,
					networkIsolated: capabilities.networkIsolated,
					webBridge: capabilities.webBridge,
					egressMode: capabilities.egressMode,
					...(posture ? { mullvad: posture } : {}),
				}
			: null;
		if (nextSandbox) {
			discoveryState.sandboxPosture = nextSandbox;
		}
		discoveryState.webEgressMode =
			resolveCodeWebEgressMode(
				discoveryState.sandboxPosture,
				posture ?? discoveryState.mullvadPosture,
			) ?? capabilities.egressMode;
	} else if (posture) {
		discoveryState.webEgressMode = resolveCodeWebEgressMode(
			discoveryState.sandboxPosture,
			posture,
		);
	}
}

function applySnapshotPayload(data: {
	posture?: MullvadHealthPosture;
	settings?: Partial<MullvadRuntimeSettings>;
	capabilities?: Partial<MullvadCapabilities>;
}): void {
	if (data.posture) {
		mullvadControls.posture = data.posture;
	}
	if (data.settings) {
		mullvadControls.settings = {
			...mullvadControls.settings,
			...data.settings,
		};
	}
	if (data.capabilities) {
		mullvadControls.capabilities = {
			...mullvadControls.capabilities,
			...data.capabilities,
		};
	}
	syncDiscoveryFromSnapshot(
		mullvadControls.posture,
		data.capabilities ? mullvadControls.capabilities : undefined,
	);
}

export async function fetchMullvadControlState(): Promise<void> {
	if (mullvadControls.loading) return;
	mullvadControls.loading = true;
	mullvadControls.error = null;
	try {
		const res = await fetch("/api/privacy/mullvad", {
			credentials: "same-origin",
		});
		if (!res.ok) {
			mullvadControls.error = "Unable to load Mullvad status.";
			return;
		}
		const data = (await res.json()) as {
			posture?: MullvadHealthPosture;
			settings?: Partial<MullvadRuntimeSettings>;
			capabilities?: Partial<MullvadCapabilities>;
		};
		applySnapshotPayload(data);
		mullvadControls.loaded = true;
	} catch {
		mullvadControls.error = "Unable to reach Private Conduit daemon.";
	} finally {
		mullvadControls.loading = false;
	}
}

export async function updateMullvadSettings(
	patch: Partial<MullvadRuntimeSettings>,
): Promise<boolean> {
	if (mullvadControls.saving) return false;
	mullvadControls.saving = true;
	mullvadControls.error = null;
	try {
		const res = await fetch("/api/privacy/mullvad/settings", {
			method: "PATCH",
			credentials: "same-origin",
			headers: MUTATION_HEADERS,
			body: JSON.stringify(patch),
		});
		const data = (await res.json().catch(() => ({}))) as {
			message?: string;
			posture?: MullvadHealthPosture;
			settings?: Partial<MullvadRuntimeSettings>;
			capabilities?: Partial<MullvadCapabilities>;
		};
		if (!res.ok) {
			mullvadControls.error =
				data.message ?? "Could not update Mullvad settings.";
			return false;
		}
		applySnapshotPayload(data);
		return true;
	} catch {
		mullvadControls.error = "Could not update Mullvad settings.";
		return false;
	} finally {
		mullvadControls.saving = false;
	}
}

export async function verifyMullvadTunnelNow(): Promise<void> {
	if (mullvadControls.verifying) return;
	mullvadControls.verifying = true;
	mullvadControls.error = null;
	mullvadControls.verifyFeedback = null;
	try {
		const res = await fetch("/api/privacy/mullvad/verify", {
			method: "POST",
			credentials: "same-origin",
			headers: MUTATION_HEADERS,
			body: JSON.stringify({}),
		});
		const data = (await res.json().catch(() => ({}))) as {
			ok?: boolean;
			code?: string;
			message?: string;
			retryAfterSec?: number;
			posture?: MullvadHealthPosture;
			settings?: Partial<MullvadRuntimeSettings>;
			capabilities?: Partial<MullvadCapabilities>;
		};
		applySnapshotPayload(data);
		if (res.status === 429) {
			const retrySec =
				typeof data.retryAfterSec === "number" && data.retryAfterSec > 0
					? Math.ceil(data.retryAfterSec)
					: 5;
			mullvadControls.cooldownUntil = Date.now() + retrySec * 1000;
			mullvadControls.verifyFeedback = `Cooldown active — try again in ${retrySec}s.`;
			return;
		}
		if (!res.ok) {
			mullvadControls.error = data.message ?? "Verification probe failed.";
			return;
		}
		mullvadControls.cooldownUntil = Date.now() + 5_000;
		const diag = resolveDiagnosticCode(mullvadControls.posture);
		const desc = describeMullvadDiagnostic(
			diag,
			mullvadControls.posture?.provider ??
				mullvadControls.capabilities.provider,
		);
		mullvadControls.verifyFeedback = desc.summary;
	} catch {
		mullvadControls.error = "Verification probe failed — daemon unreachable.";
	} finally {
		mullvadControls.verifying = false;
	}
}

export async function fetchSessionMullvadDomains(
	slug: string,
	sessionId: string,
): Promise<void> {
	const scope = `${slug}:${sessionId}`;
	mullvadControls.domainsLoading = true;
	mullvadControls.domainsError = null;
	mullvadControls.domainsScope = scope;
	try {
		const res = await fetch(
			`/api/code/${encodeURIComponent(slug)}/sessions/${encodeURIComponent(sessionId)}/mullvad-domains`,
			{ credentials: "same-origin" },
		);
		if (!res.ok) {
			mullvadControls.domains = [];
			return;
		}
		const data = (await res.json()) as { domains?: string[] };
		if (mullvadControls.domainsScope === scope) {
			mullvadControls.domains = Array.isArray(data.domains) ? data.domains : [];
		}
	} catch {
		if (mullvadControls.domainsScope === scope) {
			mullvadControls.domainsError = "Could not load session allowed domains.";
		}
	} finally {
		if (mullvadControls.domainsScope === scope) {
			mullvadControls.domainsLoading = false;
		}
	}
}

export async function addSessionMullvadDomain(
	slug: string,
	sessionId: string,
	rawHost: string,
): Promise<boolean> {
	const validated = validatePublicFqdnInput(rawHost);
	if (!validated.ok) {
		mullvadControls.domainsError = validated.error;
		return false;
	}
	mullvadControls.domainsSaving = true;
	mullvadControls.domainsError = null;
	try {
		const res = await fetch(
			`/api/code/${encodeURIComponent(slug)}/sessions/${encodeURIComponent(sessionId)}/mullvad-domains`,
			{
				method: "POST",
				credentials: "same-origin",
				headers: MUTATION_HEADERS,
				body: JSON.stringify({ host: validated.host }),
			},
		);
		const data = (await res.json().catch(() => ({}))) as {
			domains?: string[];
			message?: string;
		};
		if (!res.ok) {
			mullvadControls.domainsError =
				data.message ?? "Could not add domain to session allowlist.";
			return false;
		}
		mullvadControls.domains = Array.isArray(data.domains) ? data.domains : [];
		return true;
	} catch {
		mullvadControls.domainsError = "Could not add domain to session allowlist.";
		return false;
	} finally {
		mullvadControls.domainsSaving = false;
	}
}

export async function removeSessionMullvadDomain(
	slug: string,
	sessionId: string,
	host: string,
): Promise<boolean> {
	mullvadControls.domainsSaving = true;
	mullvadControls.domainsError = null;
	try {
		const res = await fetch(
			`/api/code/${encodeURIComponent(slug)}/sessions/${encodeURIComponent(sessionId)}/mullvad-domains/${encodeURIComponent(host)}`,
			{
				method: "DELETE",
				credentials: "same-origin",
				headers: MUTATION_HEADERS,
			},
		);
		const data = (await res.json().catch(() => ({}))) as {
			domains?: string[];
			message?: string;
		};
		if (!res.ok) {
			mullvadControls.domainsError = data.message ?? "Could not remove domain.";
			return false;
		}
		mullvadControls.domains = Array.isArray(data.domains) ? data.domains : [];
		return true;
	} catch {
		mullvadControls.domainsError = "Could not remove domain.";
		return false;
	} finally {
		mullvadControls.domainsSaving = false;
	}
}

export async function clearSessionMullvadDomains(
	slug: string,
	sessionId: string,
): Promise<boolean> {
	mullvadControls.domainsSaving = true;
	mullvadControls.domainsError = null;
	try {
		const res = await fetch(
			`/api/code/${encodeURIComponent(slug)}/sessions/${encodeURIComponent(sessionId)}/mullvad-domains`,
			{
				method: "DELETE",
				credentials: "same-origin",
				headers: MUTATION_HEADERS,
			},
		);
		const data = (await res.json().catch(() => ({}))) as {
			domains?: string[];
			message?: string;
		};
		if (!res.ok) {
			mullvadControls.domainsError =
				data.message ?? "Could not clear allowed domains.";
			return false;
		}
		mullvadControls.domains = Array.isArray(data.domains) ? data.domains : [];
		return true;
	} catch {
		mullvadControls.domainsError = "Could not clear allowed domains.";
		return false;
	} finally {
		mullvadControls.domainsSaving = false;
	}
}
