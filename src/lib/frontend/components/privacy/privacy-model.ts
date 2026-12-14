// ─── Plain-English Privacy & Safety View Model + Hygiene Actions ──────────────
// Pure helpers powering PrivacyStatusPill & PrivacySheet across Chat and Code.

import {
	clearChatHandoff,
	clearCodeToChatHandoff,
} from "../../stores/chat-handoff.svelte.js";
import { navigate } from "../../stores/router.svelte.js";
import { clearAllAttachmentDrafts } from "../../utils/attachment-drafts.js";
import { clearAllLocalDrafts } from "../../utils/drafts.js";
import type { ProviderLocality } from "../../utils/provider-locality.js";

export type PrivacyTone = "safe" | "caution" | "info";

export interface PrivacySummaryInput {
	surface: "chat" | "code";
	locality: ProviderLocality;
	providerName?: string | undefined;
	modelLabel?: string | undefined;
	readOnly?: boolean | undefined;
	sandboxed?: boolean | null | undefined;
	networkIsolated?: boolean | undefined;
	temporary?: boolean | undefined;
}

export interface PrivacyPillViewModel {
	destinationLabel: string;
	destinationCompact: string;
	destinationTone: PrivacyTone;
	destinationExplanation: string;
	accessLabel: string;
	accessTone: PrivacyTone;
	retentionLabel: string;
	retentionTone: PrivacyTone;
	overallTone: PrivacyTone;
	secretScanActive: boolean;
	secretScanSummary: string;
	ariaLabel: string;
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

	const overallTone: PrivacyTone =
		destinationTone === "caution" ||
		(input.surface === "code" && !input.readOnly && input.sandboxed === false)
			? "caution"
			: "safe";

	const ariaParts = [destinationLabel];
	if (accessLabel) ariaParts.push(accessLabel);
	if (retentionLabel) ariaParts.push(retentionLabel);
	const ariaLabel = `Privacy & Safety: ${ariaParts.join(", ")}. Open details.`;

	return {
		destinationLabel,
		destinationCompact,
		destinationTone,
		destinationExplanation,
		accessLabel,
		accessTone,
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
