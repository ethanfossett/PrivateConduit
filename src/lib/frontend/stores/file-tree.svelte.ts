// ─── File Tree Store ─────────────────────────────────────────────────────────
// Background-preloaded file tree for @ autocomplete.
// Pure filtering functions + reactive state.

// ─── Types ──────────────────────────────────────────────────────────────────

export interface AtQuery {
	query: string;
	start: number;
	end: number;
}

// ─── State ──────────────────────────────────────────────────────────────────

export const fileTreeState = $state({
	entries: [] as string[],
	loading: false,
	loaded: false,
});

// ─── Pure helpers ───────────────────────────────────────────────────────────

/**
 * Extract @ query from input text at cursor position.
 * Returns null if no active @ trigger is found.
 * Triggers on @ at start of text or after whitespace.
 */
export function extractAtQuery(
	text: string,
	cursorPos: number,
): AtQuery | null {
	const before = text.slice(0, cursorPos);
	const match = before.match(/(?:^|[\s\n])@(\S*)$/);
	if (!match) return null;

	const query = match[1] ?? "";
	const matchStart = before.length - match[0].length;
	const atStart = match[0].startsWith("@") ? matchStart : matchStart + 1;

	return { query, start: atStart, end: cursorPos };
}

/**
 * Returns true if `relOrAbsPath` refers to a sensitive secret/credential file
 * (such as `.env`, private keys, SSH keys, `.git/config`, credential dotfiles,
 * or credential/secret config files) while avoiding false positives on source
 * code files (e.g. `secret-scanner.ts`, `credential-handler.ts`) and `.env.example`.
 *
 * Mirrors `isSensitiveFilePath` in `src/lib/server/path-containment.ts`.
 */
export function isSensitiveAutocompletePath(relOrAbsPath: string): boolean {
	if (typeof relOrAbsPath !== "string" || relOrAbsPath.length === 0) {
		return false;
	}

	const normalized = relOrAbsPath.replace(/\\/g, "/").replace(/\/+$/, "");
	if (!normalized) return false;

	// .git/config anywhere in the path
	if (/(^|\/)\.git\/config$/i.test(normalized)) {
		return true;
	}

	const base = normalized.split("/").pop() ?? "";
	if (!base) return false;
	const lowerBase = base.toLowerCase();

	// .env and .env.* except explicit safe templates
	if (/^\.env(\..+)?$/i.test(base)) {
		if (/^\.env\.(example|sample|template)$/i.test(base)) {
			return false;
		}
		return true;
	}

	// Key / certificate / keystore extensions
	if (/\.(pem|key|p12|pfx|jks|keystore)$/i.test(base)) {
		return true;
	}

	// SSH private/public identity keys
	if (/^id_(rsa|ed25519|ecdsa|dsa)(\..*)?$/i.test(base)) {
		return true;
	}

	// Package/network auth dotfiles & htpasswd
	if (
		lowerBase === ".npmrc" ||
		lowerBase === ".pypirc" ||
		lowerBase === ".netrc" ||
		lowerBase === "htpasswd" ||
		lowerBase === ".htpasswd"
	) {
		return true;
	}

	// Credential / secret data or config files (not source code like *.ts / *.js / *.svelte)
	if (/^(.*[-_.])?(credentials|secrets?)$/i.test(base)) {
		return true;
	}
	if (
		/^(.*[-_.])?(credentials|secrets?)\.(json|ya?ml|toml|ini|conf|cfg|env|txt|xml|properties|plist|dat|bak)$/i.test(
			base,
		)
	) {
		return true;
	}

	return false;
}

/**
 * Filter file entries by query string.
 * Case-insensitive substring match on full path and basename.
 * Basename matches are prioritized. Excludes sensitive secret/credential paths
 * by default unless `options.includeSensitive` is true. Limited to 20 results.
 */
export function filterFiles(
	entries: string[],
	query: string,
	options?: { includeSensitive?: boolean },
): string[] {
	const includeSensitive = options?.includeSensitive ?? false;
	const eligible = includeSensitive
		? entries
		: entries.filter((entry) => !isSensitiveAutocompletePath(entry));

	if (!query) return eligible.slice(0, 20);

	const lower = query.toLowerCase();

	type Scored = { entry: string; basenameMatch: boolean };
	const matches: Scored[] = [];

	for (const entry of eligible) {
		const entryLower = entry.toLowerCase();
		if (!entryLower.includes(lower)) continue;

		const lastSlash = entry.lastIndexOf(
			"/",
			entry.endsWith("/") ? entry.length - 2 : entry.length,
		);
		const basename = entry.slice(lastSlash + 1).toLowerCase();
		const basenameMatch = basename.includes(lower);

		matches.push({ entry, basenameMatch });
	}

	matches.sort((a, b) => {
		if (a.basenameMatch !== b.basenameMatch) {
			return a.basenameMatch ? -1 : 1;
		}
		return a.entry.localeCompare(b.entry);
	});

	return matches.slice(0, 20).map((m) => m.entry);
}

// ─── Message handlers ───────────────────────────────────────────────────────

export function handleFileTree(msg: {
	type: "file_tree";
	entries: unknown;
}): void {
	if (Array.isArray(msg.entries)) {
		fileTreeState.entries = msg.entries;
		fileTreeState.loaded = true;
		fileTreeState.loading = false;
	}
}

// ─── Actions ────────────────────────────────────────────────────────────────

export function requestFileTree(): void {
	fileTreeState.loading = true;
}

/** Clear file tree state (for project switch). */
export function clearFileTreeState(): void {
	fileTreeState.entries = [];
	fileTreeState.loading = false;
	fileTreeState.loaded = false;
}
