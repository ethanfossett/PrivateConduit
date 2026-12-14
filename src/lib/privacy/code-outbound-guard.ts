// ─── Server-Side Code Outbound Secret Guard ──────────────────────────────────
// Enforces outbound secret scanning on the server for Conduit Code prompts,
// slash commands, question answers, system prompts, and file attachments
// (including `data:` URIs and project-contained `file://` @references).

import { open } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolveContainedPath } from "../server/path-containment.js";
import {
	classifyProviderLocality,
	type ProviderLocality,
} from "./provider-locality.js";
import {
	decodeTextDataUrl,
	type SecretMatch,
	scanTextForSecrets,
} from "./secret-scanner.js";

const DEFAULT_MAX_FILE_BYTES = 512 * 1024;

export interface OutboundFileAttachment {
	url: string;
	mime?: string;
	filename?: string;
}

export interface CheckCodeOutboundSecretsInput {
	text?: string;
	files?: ReadonlyArray<OutboundFileAttachment>;
	projectDir?: string;
	providerLocality: ProviderLocality;
	allowSecretsOnce?: boolean;
	maxFileBytes?: number;
}

export type CodeOutboundSecretCheckResult =
	| { blocked: false }
	| {
			blocked: true;
			matches: SecretMatch[];
			summary: string;
	  };

/**
 * Derive provider locality for an active Conduit Code session model override.
 * Unknown or missing models fail-safe to `"hosted"`.
 */
export function classifySessionModelLocality(
	model: { providerID?: string; modelID?: string } | undefined,
): ProviderLocality {
	if (!model) return "hosted";
	return classifyProviderLocality({
		...(model.providerID !== undefined && { providerId: model.providerID }),
		...(model.modelID !== undefined && { modelId: model.modelID }),
	});
}

async function readSafeTextFileHead(
	filePath: string,
	maxBytes: number,
): Promise<string | null> {
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(filePath, "r");
		const buffer = Buffer.allocUnsafe(maxBytes);
		const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
		if (bytesRead === 0) return null;
		const slice = buffer.subarray(0, bytesRead);
		// Skip binary files containing NUL bytes
		if (slice.includes(0)) return null;
		return slice.toString("utf-8");
	} catch {
		return null;
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

export function formatSecretBlockSummary(matches: SecretMatch[]): string {
	const labels = [...new Set(matches.map((m) => m.label))];
	const preview =
		labels.length <= 3
			? labels.join(", ")
			: `${labels.slice(0, 3).join(", ")} (+${labels.length - 3} more)`;
	const noun = matches.length === 1 ? "potential secret" : "potential secrets";
	return `Blocked outbound request containing ${matches.length} ${noun} (${preview}) before sending to a hosted model. Redact secrets or confirm sending unmasked once.`;
}

/**
 * Scan outbound Code payload (`text`, scannable `data:` URIs, and
 * project-contained `file://` attachments) for secrets before dispatching to a
 * non-local model.
 */
export async function checkCodeOutboundSecrets(
	input: CheckCodeOutboundSecretsInput,
): Promise<CodeOutboundSecretCheckResult> {
	if (input.providerLocality === "local" || input.allowSecretsOnce === true) {
		return { blocked: false };
	}

	const maxBytes = input.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
	const allMatches: SecretMatch[] = [];

	if (input.text) {
		allMatches.push(...scanTextForSecrets(input.text, "Prompt"));
	}

	for (const file of input.files ?? []) {
		if (!file || typeof file.url !== "string") continue;

		if (file.url.startsWith("data:")) {
			const decoded = decodeTextDataUrl(file.url, file.mime, file.filename);
			if (decoded) {
				allMatches.push(
					...scanTextForSecrets(decoded.text, file.filename || "Attachment"),
				);
			}
			continue;
		}

		if (file.url.startsWith("file:") && input.projectDir) {
			let parsed: URL;
			try {
				parsed = new URL(file.url);
			} catch {
				continue;
			}
			if (
				parsed.protocol !== "file:" ||
				(parsed.hostname !== "" && parsed.hostname !== "localhost")
			) {
				continue;
			}
			let filePath: string;
			try {
				filePath = fileURLToPath(parsed);
			} catch {
				continue;
			}
			const contained = resolveContainedPath(input.projectDir, filePath);
			if (!contained.ok) continue;

			const text = await readSafeTextFileHead(contained.resolvedPath, maxBytes);
			if (text) {
				allMatches.push(
					...scanTextForSecrets(text, file.filename || contained.relativePath),
				);
			}
		}
	}

	if (allMatches.length === 0) {
		return { blocked: false };
	}

	return {
		blocked: true,
		matches: allMatches,
		summary: formatSecretBlockSummary(allMatches),
	};
}
