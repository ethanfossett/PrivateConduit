// ─── Plain-English Privacy & Safety View Model + Hygiene Actions ──────────────
// Pure helpers powering PrivacyStatusPill & PrivacySheet across Chat and Code.

import {
	clearChatHandoff,
	clearCodeToChatHandoff,
} from "../../stores/chat-handoff.svelte.js";
import type {
	MullvadHealthPosture,
	WebBridgeKind,
	WebEgressMode,
} from "../../stores/discovery.svelte.js";
import { navigate } from "../../stores/router.svelte.js";
import { clearAllAttachmentDrafts } from "../../utils/attachment-drafts.js";
import { clearAllLocalDrafts } from "../../utils/drafts.js";
import type { ProviderLocality } from "../../utils/provider-locality.js";

export type { MullvadHealthPosture, WebBridgeKind, WebEgressMode };

export type PrivacyTone = "safe" | "caution" | "info";

export interface PrivacySummaryInput {
	surface: "chat" | "code";
	locality: ProviderLocality;
	providerName?: string | undefined;
	modelLabel?: string | undefined;
	readOnly?: boolean | undefined;
	sandboxed?: boolean | null | undefined;
	networkIsolated?: boolean | undefined;
	webBridge?: WebBridgeKind | undefined;
	egressMode?: WebEgressMode | null | undefined;
	mullvad?: MullvadHealthPosture | null | undefined;
	temporary?: boolean | undefined;
}

export interface WebEgressDescriptor {
	mode: WebEgressMode;
	label: string;
	compact: string;
	tone: PrivacyTone;
	title: string;
	explanation: string;
}

export interface PrivacyPillViewModel {
	destinationLabel: string;
	destinationCompact: string;
	destinationTone: PrivacyTone;
	destinationExplanation: string;
	accessLabel: string;
	accessTone: PrivacyTone;
	egressMode: WebEgressMode | null;
	egressLabel: string;
	egressCompact: string;
	egressTone: PrivacyTone;
	egressTitle: string;
	egressExplanation: string;
	retentionLabel: string;
	retentionTone: PrivacyTone;
	overallTone: PrivacyTone;
	secretScanActive: boolean;
	secretScanSummary: string;
	ariaLabel: string;
}

/**
 * Pure fail-closed Code `WebEgressMode` derivation (mirrors backend `sandbox-posture.ts`).
 */
export function deriveCodeEgressMode(
	posture: {
		sandboxed?: boolean | null | undefined;
		networkIsolated?: boolean | undefined;
		webBridge?: WebBridgeKind | undefined;
	},
	mullvad?: MullvadHealthPosture | null | undefined,
): WebEgressMode {
	if (posture.sandboxed !== true || posture.networkIsolated !== true) {
		return "direct_host";
	}
	if (posture.webBridge === "mullvad-mcp") {
		return mullvad?.status === "verified"
			? "mullvad_verified"
			: "mullvad_blocked";
	}
	return "offline";
}

/**
 * Pure fail-closed Chat `WebEgressMode` derivation from Mullvad health posture.
 */
export function deriveChatEgressMode(
	mullvad?: MullvadHealthPosture | null | undefined,
): WebEgressMode {
	if (!mullvad || mullvad.status === "unconfigured") {
		return "offline";
	}
	return mullvad.status === "verified" ? "mullvad_verified" : "mullvad_blocked";
}

/**
 * Plain-English labels, tones, and explanations for all 4 `WebEgressMode` states.
 */
export function describeWebEgressMode(
	mode: WebEgressMode,
): WebEgressDescriptor {
	switch (mode) {
		case "mullvad_verified":
			return {
				mode,
				label: "Mullvad VPN",
				compact: "Mullvad",
				tone: "safe",
				title: "Mullvad VPN Only (Kill-Switch Verified)",
				explanation:
					"Web searches and page fetches leave only through Mullvad WireGuard (am.i.mullvad.net verified). Direct host internet, LAN, and Tailnet access are blocked.",
			};
		case "offline":
			return {
				mode,
				label: "Offline Sandbox",
				compact: "Offline",
				tone: "safe",
				title: "Offline / No Network",
				explanation:
					"The coding sandbox runs with no network interface (bwrap --unshare-net) and no agent web bridge. You can still run user-reviewed Private Research from the host if Mullvad is configured.",
			};
		case "mullvad_blocked":
			return {
				mode,
				label: "Mullvad Blocked",
				compact: "VPN Blocked",
				tone: "caution",
				title: "Mullvad Blocked (Fail-Closed)",
				explanation:
					"The Mullvad tunnel could not be verified. All web search and fetch requests are refused with zero fallback to your direct network.",
			};
		case "direct_host":
			return {
				mode,
				label: "Direct Network",
				compact: "Direct Net",
				tone: "caution",
				title: "Direct Host Network",
				explanation:
					"The coding runtime shares the host network namespace (CONDUIT_SANDBOX_NO_NET=0 or host mode). Commands and tools can reach the internet directly without Mullvad.",
			};
	}
}

/**
 * Format last-verified age for the Mullvad health indicator (e.g. `"Verified 8s ago"`).
 */
export function formatMullvadCheckedAge(
	mullvad: MullvadHealthPosture | null | undefined,
	nowMs = Date.now(),
): string {
	if (!mullvad || mullvad.status === "unconfigured") {
		return "Not configured";
	}
	if (!mullvad.checkedAt || mullvad.checkedAt <= 0) {
		return mullvad.status === "verified"
			? "Verified just now"
			: "Not yet verified";
	}
	const ageSec = Math.max(0, Math.floor((nowMs - mullvad.checkedAt) / 1000));
	let relative: string;
	if (ageSec < 60) {
		relative = `${ageSec}s ago`;
	} else if (ageSec < 3600) {
		relative = `${Math.floor(ageSec / 60)}m ago`;
	} else {
		relative = `${Math.floor(ageSec / 3600)}h ago`;
	}
	return mullvad.status === "verified"
		? `Verified ${relative}`
		: `Checked ${relative}`;
}

export function buildPrivacyViewModel(
	input: PrivacySummaryInput,
): PrivacyPillViewModel {
	const cleanProvider = input.providerName?.trim() || "";

	let destinationLabel: string;
	let destinationCompact: string;
	let destinationTone: PrivacyTone;
	let destinationExplanation: string;

	if (input.locality === "local") {
		destinationLabel = "On-Device Only";
		destinationCompact = "On-Device";
		destinationTone = "safe";
		destinationExplanation =
			"Prompts and replies run locally on your workstation — nothing is sent to a cloud AI provider.";
	} else if (input.locality === "proxy-hosted") {
		destinationLabel = "Local Proxy → Cloud";
		destinationCompact = "Proxy → Cloud";
		destinationTone = "caution";
		destinationExplanation = cleanProvider
			? `Traffic goes through a local proxy before reaching ${cleanProvider} in the cloud.`
			: "Traffic goes through a local proxy before reaching a cloud AI provider.";
	} else {
		destinationLabel = cleanProvider ? `Cloud (${cleanProvider})` : "Cloud";
		destinationCompact = cleanProvider ? `Cloud · ${cleanProvider}` : "Cloud";
		destinationTone = "caution";
		destinationExplanation = cleanProvider
			? `Prompts, selected context, and attached text are sent to ${cleanProvider}.`
			: "Prompts, selected context, and attached text are sent to a cloud AI provider.";
	}

	let accessLabel = "";
	let accessTone: PrivacyTone = "info";
	if (input.surface === "code") {
		if (input.readOnly) {
			accessLabel = "Read-Only";
			accessTone = "info";
		} else if (input.sandboxed === true) {
			accessLabel = "Sandboxed Folder";
			accessTone = "safe";
		} else if (input.sandboxed === false) {
			accessLabel = "Full Host Access";
			accessTone = "caution";
		}
	}

	let egressMode: WebEgressMode | null = null;
	if (input.egressMode) {
		egressMode = input.egressMode;
	} else if (input.surface === "chat") {
		if (input.mullvad !== undefined && input.mullvad !== null) {
			egressMode = deriveChatEgressMode(input.mullvad);
		}
	} else if (
		input.networkIsolated !== undefined ||
		input.webBridge !== undefined ||
		input.mullvad !== undefined
	) {
		egressMode = deriveCodeEgressMode(
			{
				sandboxed: input.sandboxed,
				networkIsolated: input.networkIsolated,
				webBridge: input.webBridge,
			},
			input.mullvad,
		);
	}

	const egressDescriptor = egressMode
		? describeWebEgressMode(egressMode)
		: null;
	const egressLabel = egressDescriptor?.label ?? "";
	const egressCompact = egressDescriptor?.compact ?? "";
	const egressTone: PrivacyTone = egressDescriptor?.tone ?? "info";
	const egressTitle = egressDescriptor?.title ?? "";
	const egressExplanation = egressDescriptor?.explanation ?? "";

	let retentionLabel = "";
	let retentionTone: PrivacyTone = "info";
	if (input.surface === "chat") {
		if (input.temporary) {
			retentionLabel = "Temporary (Not Saved)";
			retentionTone = "safe";
		} else {
			retentionLabel = "Saved Locally";
			retentionTone = "info";
		}
	}

	const secretScanActive = input.locality !== "local";
	const secretScanSummary = secretScanActive
		? "Active — scans prompts, files, terminal snippets & handoffs before sending to Cloud models."
		: "Standby — your current model runs on-device. Automatic scanning activates if you switch to a Cloud model.";

	const egressCaution =
		egressMode === "direct_host" || egressMode === "mullvad_blocked";
	const overallTone: PrivacyTone =
		destinationTone === "caution" ||
		egressCaution ||
		(input.surface === "code" && !input.readOnly && input.sandboxed === false)
			? "caution"
			: "safe";

	const ariaParts = [destinationLabel];
	if (accessLabel) ariaParts.push(accessLabel);
	if (egressLabel) ariaParts.push(egressLabel);
	if (retentionLabel) ariaParts.push(retentionLabel);
	const ariaLabel = `Privacy & Safety: ${ariaParts.join(", ")}. Open details.`;

	return {
		destinationLabel,
		destinationCompact,
		destinationTone,
		destinationExplanation,
		accessLabel,
		accessTone,
		egressMode,
		egressLabel,
		egressCompact,
		egressTone,
		egressTitle,
		egressExplanation,
		retentionLabel,
		retentionTone,
		overallTone,
		secretScanActive,
		secretScanSummary,
		ariaLabel,
	};
}

/** Purge all localStorage drafts, `:submitted` keys, handoffs, and IndexedDB attachments. */
export async function clearBrowserPrivacyData(): Promise<{
	draftsCleared: number;
}> {
	const draftsCleared = clearAllLocalDrafts();
	clearChatHandoff();
	clearCodeToChatHandoff();
	await clearAllAttachmentDrafts();
	return { draftsCleared };
}

export interface LockLogoutOptions {
	fetchImpl?: typeof fetch;
	navigateFn?: (path: string) => void;
}

export interface LockLogoutResult {
	ok: boolean;
	navigatedToAuth: boolean;
	draftsCleared: number;
}

/**
 * Call `POST /api/auth/logout` with `x-conduit-request: 1`, purge all browser
 * drafts/handoffs/IndexedDB attachment blobs, and navigate to `/auth` when PIN
 * authentication is enabled.
 */
export async function lockAndLogout(
	options: LockLogoutOptions = {},
): Promise<LockLogoutResult> {
	const doFetch = options.fetchImpl ?? fetch;
	const doNavigate = options.navigateFn ?? navigate;

	const { draftsCleared } = await clearBrowserPrivacyData();

	let ok = false;
	try {
		const res = await doFetch("/api/auth/logout", {
			method: "POST",
			credentials: "same-origin",
			headers: { "x-conduit-request": "1" },
		});
		ok = res.ok;
	} catch {
		ok = false;
	}

	let pinMode = false;
	try {
		const statusRes = await doFetch("/api/auth/status", {
			credentials: "same-origin",
		});
		if (statusRes.ok) {
			const status = (await statusRes.json()) as {
				pinEnabled?: boolean;
				authRequired?: boolean;
				authenticated?: boolean;
			};
			pinMode = Boolean(
				status.pinEnabled ||
					(status.authRequired && status.authenticated === false),
			);
		} else if (statusRes.status === 401) {
			pinMode = true;
		}
	} catch {
		// Ignore status check error — fallback to inline locked confirmation
	}

	if (pinMode) {
		doNavigate("/auth");
		return { ok, navigatedToAuth: true, draftsCleared };
	}

	return { ok, navigatedToAuth: false, draftsCleared };
}
