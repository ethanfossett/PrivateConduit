// ─── Path Containment & Workspace Allowlist ──────────────────────────────────
// Shared filesystem security primitives used across handlers, static serving,
// message caching, and daemon project/session management.

import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// ─── Constants ───────────────────────────────────────────────────────────────

/** System directories that are always blocked (exact or descendant). */
const HARD_BLOCKED_SYSTEM_DIRS: readonly string[] = [
	"/etc",
	"/proc",
	"/sys",
	"/dev",
	"/root",
	"/boot",
	"/var/run",
	"/run",
];

/** Sensitive home-directory subtrees that are always blocked (exact or descendant). */
const HARD_BLOCKED_HOME_SUBTREES: readonly string[] = [
	".ssh",
	".aws",
	".gnupg",
	".kube",
	".config/privateconduit",
	".config/gh",
	".config/gcloud",
	".local/share/opencode",
	".local/state/privateconduit",
	".conduit",
	".docker",
	".netrc",
	".npmrc",
	".pypirc",
];

/** Default workspace root directories under $HOME (included only if they exist on disk). */
const DEFAULT_WORKSPACE_ROOT_NAMES: readonly string[] = [
	"Projects",
	"Code",
	"src",
	"workspace",
];

/** Maximum data: URI length (20 MiB). */
const MAX_DATA_URI_LENGTH = 20 * 1024 * 1024;

/** Maximum symlink expansion hops to guard against circular symlinks. */
const MAX_SYMLINK_DEPTH = 40;

/** Strict session ID format: 1–128 chars, starts alphanumeric, safe chars only, no `..`. */
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

// ─── Internal Helpers ────────────────────────────────────────────────────────

function expandTilde(rawPath: string, homeDir: string): string {
	if (rawPath === "~") return homeDir;
	if (rawPath.startsWith("~/")) return join(homeDir, rawPath.slice(2));
	return rawPath;
}

function isSameOrDescendant(candidate: string, base: string): boolean {
	if (candidate === base) return true;
	const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
	return candidate.startsWith(prefix);
}

function isStrictAncestor(ancestor: string, descendant: string): boolean {
	return ancestor !== descendant && isSameOrDescendant(descendant, ancestor);
}

/**
 * Resolve a normalized absolute path to its canonical real path.
 * - If the path exists, returns `realpathSync(absPath)`.
 * - If it does not exist, walks up to the nearest existing ancestor (following
 *   dangling symlinks along the way) and re-joins the remaining segments.
 * Returns `null` if a circular symlink loop is detected.
 */
function resolveCanonicalPath(absPath: string, depth = 0): string | null {
	if (depth > MAX_SYMLINK_DEPTH) return null;

	try {
		return realpathSync(absPath);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ELOOP") return null;
	}

	const tail: string[] = [];
	let current = absPath;

	while (true) {
		try {
			const realCur = realpathSync(current);
			return tail.length > 0 ? resolve(realCur, ...tail) : realCur;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === "ELOOP") return null;
		}

		// Detect dangling symlinks (lstat succeeds where realpath failed with ENOENT)
		try {
			const lst = lstatSync(current);
			if (lst.isSymbolicLink()) {
				const linkTarget = readlinkSync(current);
				const nextAbs = resolve(dirname(current), linkTarget);
				const combined = tail.length > 0 ? resolve(nextAbs, ...tail) : nextAbs;
				return resolveCanonicalPath(combined, depth + 1);
			}
		} catch {
			// Path component genuinely does not exist — continue walking up
		}

		const parent = dirname(current);
		if (parent === current) {
			// Reached filesystem root without realpath succeeding (unusual)
			return tail.length > 0 ? resolve(current, ...tail) : current;
		}
		tail.unshift(
			current.slice(parent.endsWith(sep) ? parent.length : parent.length + 1),
		);
		current = parent;
	}
}

function normalizeRoot(raw: string, homeDir: string): string | null {
	if (!raw || raw.includes("\0")) return null;
	const expanded = expandTilde(raw, homeDir);
	const abs = resolve(expanded);
	const canonical = resolveCanonicalPath(abs) ?? abs;
	if (isHardBlockedPath(canonical, homeDir)) return null;
	return canonical;
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Returns true if `targetPath` is a hard-blocked system path, `/` itself,
 * `$HOME` itself, a sensitive home subtree, or contains NUL bytes.
 */
export function isHardBlockedPath(
	targetPath: string,
	homeDir: string = homedir(),
): boolean {
	if (
		typeof targetPath !== "string" ||
		targetPath.length === 0 ||
		targetPath.includes("\0")
	) {
		return true;
	}

	const normalizedHome = resolve(homeDir);
	const expanded = expandTilde(targetPath, normalizedHome);
	const resolved = resolve(expanded);

	// Block filesystem root and $HOME itself (exact match)
	if (resolved === sep || resolved === "/" || resolved === normalizedHome) {
		return true;
	}

	// Block system directories (exact or descendant)
	for (const sysDir of HARD_BLOCKED_SYSTEM_DIRS) {
		if (isSameOrDescendant(resolved, resolve(sysDir))) {
			return true;
		}
	}

	// Block sensitive home subtrees (exact or descendant)
	for (const sub of HARD_BLOCKED_HOME_SUBTREES) {
		if (isSameOrDescendant(resolved, resolve(normalizedHome, sub))) {
			return true;
		}
	}

	// Block any ~/.local/state/privateconduit* (e.g. privateconduit-testing, privateconduit-prod)
	const localStateDir = resolve(normalizedHome, ".local/state");
	if (isStrictAncestor(localStateDir, resolved)) {
		const rel = relative(localStateDir, resolved);
		const firstSeg = rel.split(sep)[0] ?? "";
		if (firstSeg.startsWith("privateconduit")) {
			return true;
		}
	}

	return false;
}

/**
 * Compute the deduplicated list of allowed workspace root directories.
 *
 * - When `env["CONDUIT_ALLOWED_ROOTS"]` is set and non-empty, ONLY those
 *   delimiter-separated roots are used (after tilde expansion, realpath
 *   resolution, and hard-block filtering).
 * - Otherwise returns the deduplicated union of `registeredDirs` and any
 *   standard workspace directories under `homeDir` (`Projects`, `Code`, `src`,
 *   `workspace`) that currently exist on disk.
 */
export function getAllowedWorkspaceRoots(
	registeredDirs?: Iterable<string>,
	env: NodeJS.ProcessEnv = process.env,
	homeDir: string = homedir(),
): string[] {
	const roots = new Set<string>();
	const envRoots = env["CONDUIT_ALLOWED_ROOTS"];

	if (typeof envRoots === "string" && envRoots.trim().length > 0) {
		for (const rawEntry of envRoots.split(delimiter)) {
			const trimmed = rawEntry.trim();
			if (!trimmed) continue;
			const normalized = normalizeRoot(trimmed, homeDir);
			if (normalized) roots.add(normalized);
		}
		return Array.from(roots);
	}

	if (registeredDirs) {
		for (const dir of registeredDirs) {
			if (typeof dir !== "string" || !dir.trim()) continue;
			const normalized = normalizeRoot(dir, homeDir);
			if (normalized) roots.add(normalized);
		}
	}

	const normalizedHome = resolve(homeDir);
	for (const name of DEFAULT_WORKSPACE_ROOT_NAMES) {
		const candidate = resolve(normalizedHome, name);
		try {
			if (statSync(candidate).isDirectory()) {
				const normalized = normalizeRoot(candidate, normalizedHome);
				if (normalized) roots.add(normalized);
			}
		} catch {
			// Directory does not exist or is unreadable — skip
		}
	}

	return Array.from(roots);
}

export interface WorkspaceValidationOptions {
	registeredDirs?: Iterable<string>;
	env?: NodeJS.ProcessEnv;
	homeDir?: string;
	mustExist?: boolean;
}

/**
 * Validate that a workspace directory is not hard-blocked and is strictly
 * contained within an allowed workspace root. Fails closed when no allowed
 * roots exist.
 */
export function validateWorkspaceDirectory(
	rawPath: string,
	options?: WorkspaceValidationOptions,
): { ok: true; resolvedPath: string } | { ok: false; reason: string } {
	if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
		return { ok: false, reason: "Directory path must be a non-empty string" };
	}
	if (rawPath.includes("\0")) {
		return { ok: false, reason: "Directory path contains NUL byte" };
	}

	const homeDir = options?.homeDir ?? homedir();
	const env = options?.env ?? process.env;
	const expanded = expandTilde(rawPath, homeDir);
	const abs = resolve(expanded);

	if (options?.mustExist) {
		try {
			const st = statSync(abs);
			if (!st.isDirectory()) {
				return { ok: false, reason: "Path is not a directory" };
			}
		} catch {
			return { ok: false, reason: "Directory does not exist" };
		}
	}

	const canonical = resolveCanonicalPath(abs);
	if (canonical === null) {
		return { ok: false, reason: "Path contains a circular symbolic link" };
	}

	if (isHardBlockedPath(canonical, homeDir)) {
		return {
			ok: false,
			reason: "Access to restricted system or sensitive directory is blocked",
		};
	}

	const allowedRoots = getAllowedWorkspaceRoots(
		options?.registeredDirs,
		env,
		homeDir,
	);
	if (allowedRoots.length === 0) {
		return {
			ok: false,
			reason:
				"No allowed workspace roots configured; set CONDUIT_ALLOWED_ROOTS to enable",
		};
	}

	const insideAllowedRoot = allowedRoots.some((root) =>
		isSameOrDescendant(canonical, root),
	);
	if (!insideAllowedRoot) {
		return {
			ok: false,
			reason: "Directory is outside allowed workspace roots",
		};
	}

	return { ok: true, resolvedPath: canonical };
}

export interface BrowsingOptions {
	registeredDirs?: Iterable<string>;
	env?: NodeJS.ProcessEnv;
	homeDir?: string;
}

/**
 * Determine whether `parentDir` can be listed directly (`allowed: true`), or
 * whether it is a strict ancestor of one or more allowed roots (in which case
 * callers should return ONLY the immediate segments leading to `ancestorOfRoots`
 * without calling `readdir` on `parentDir`).
 */
export function isPathAllowedForBrowsing(
	parentDir: string,
	options?: BrowsingOptions,
): { allowed: boolean; ancestorOfRoots: string[] } {
	if (
		typeof parentDir !== "string" ||
		parentDir.length === 0 ||
		parentDir.includes("\0")
	) {
		return { allowed: false, ancestorOfRoots: [] };
	}

	const homeDir = options?.homeDir ?? homedir();
	const env = options?.env ?? process.env;
	const expanded = expandTilde(parentDir, homeDir);
	const canonical = resolveCanonicalPath(resolve(expanded));
	if (canonical === null) {
		return { allowed: false, ancestorOfRoots: [] };
	}

	const allowedRoots = getAllowedWorkspaceRoots(
		options?.registeredDirs,
		env,
		homeDir,
	);

	if (
		!isHardBlockedPath(canonical, homeDir) &&
		allowedRoots.some((root) => isSameOrDescendant(canonical, root))
	) {
		return { allowed: true, ancestorOfRoots: [] };
	}

	// Strict ancestor of allowed roots (e.g. $HOME when $HOME/Projects is allowed).
	// Because getAllowedWorkspaceRoots already excludes hard-blocked paths,
	// hard-blocked system/sensitive subtrees like /etc or ~/.ssh will have no
	// matching descendant roots here.
	const ancestorOfRoots = allowedRoots.filter((root) =>
		isStrictAncestor(canonical, root),
	);
	return { allowed: false, ancestorOfRoots };
}

/**
 * Resolve `userPath` relative to `projectDir` and enforce strict containment
 * against lexical traversal, symlinks, dangling symlinks, and hard-blocked paths.
 */
export function resolveContainedPath(
	projectDir: string,
	userPath: string,
	options?: { allowMissing?: boolean },
):
	| { ok: true; resolvedPath: string; relativePath: string }
	| { ok: false; reason: string } {
	if (
		typeof projectDir !== "string" ||
		projectDir.length === 0 ||
		projectDir.includes("\0")
	) {
		return { ok: false, reason: "Invalid project directory" };
	}
	if (
		typeof userPath !== "string" ||
		userPath.length === 0 ||
		userPath.includes("\0")
	) {
		return {
			ok: false,
			reason: "Path must be a non-empty string without NUL bytes",
		};
	}

	let projectRoot: string;
	let projectDirExists = false;
	try {
		projectRoot = realpathSync(projectDir);
		projectDirExists = true;
	} catch {
		projectRoot = resolve(projectDir);
	}

	const candidate = resolve(projectRoot, userPath);

	// 1. Lexical containment check
	if (!isSameOrDescendant(candidate, projectRoot)) {
		return { ok: false, reason: "Path escapes project directory" };
	}

	// 2. If projectDir doesn't exist on disk (e.g. mock unit tests), rely on
	//    lexical containment + hard-block checks.
	if (!projectDirExists) {
		if (isHardBlockedPath(candidate)) {
			return { ok: false, reason: "Access to restricted path is blocked" };
		}
		return {
			ok: true,
			resolvedPath: candidate,
			relativePath: relative(projectRoot, candidate) || ".",
		};
	}

	// 3. Real filesystem symlink check
	let real: string | null = null;
	let exists = false;
	try {
		real = realpathSync(candidate);
		exists = true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ELOOP") {
			return { ok: false, reason: "Path contains a circular symbolic link" };
		}
		real = resolveCanonicalPath(candidate);
		if (real === null) {
			return { ok: false, reason: "Path contains a circular symbolic link" };
		}
	}

	// Always verify canonical containment (blocks symlink escapes and symlinked parents)
	if (!isSameOrDescendant(real, projectRoot)) {
		return { ok: false, reason: "Path escapes project directory" };
	}

	if (isHardBlockedPath(real)) {
		return { ok: false, reason: "Access to restricted path is blocked" };
	}

	if (!exists && !options?.allowMissing) {
		return { ok: false, reason: "Path does not exist" };
	}

	return {
		ok: true,
		resolvedPath: real,
		relativePath: relative(projectRoot, real) || ".",
	};
}

/**
 * Returns true if `filePath` is `.git` or inside a `.git/` directory
 * (at the repository root or any nested path segment).
 */
export function isGitInternalPath(filePath: string): boolean {
	if (typeof filePath !== "string" || filePath.length === 0) {
		return false;
	}
	const normalized = filePath.replace(/\\/g, "/");
	return /(^|\/)\.git(\/|$)/i.test(normalized);
}

/**
 * Returns true if `relOrAbsPath` refers to a sensitive secret/credential file
 * (such as `.env`, private keys, SSH keys, `.git/config`, `.git/hooks/**`,
 * `.git/credentials`, credential dotfiles, or credential/secret config files)
 * while avoiding false positives on source code files (e.g. `secret-scanner.ts`,
 * `credential-handler.ts`).
 */
export function isSensitiveFilePath(relOrAbsPath: string): boolean {
	if (typeof relOrAbsPath !== "string" || relOrAbsPath.length === 0) {
		return false;
	}

	const normalized = relOrAbsPath.replace(/\\/g, "/");

	// .git/config, .git/credentials, and .git/hooks/** anywhere in the path
	if (
		/(^|\/)\.git\/(config|credentials)$/i.test(normalized) ||
		/(^|\/)\.git\/hooks(\/|$)/i.test(normalized)
	) {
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

	// Key / certificate / keystore / Terraform variable extensions
	if (/\.(pem|key|p12|pfx|jks|keystore|tfvars|kubeconfig)$/i.test(base)) {
		return true;
	}
	if (/\.tfvars\.json$/i.test(base)) {
		return true;
	}

	// SSH private/public identity keys
	if (/^id_(rsa|ed25519|ecdsa|dsa)(\..*)?$/i.test(base)) {
		return true;
	}

	// Package/network/git/env auth dotfiles, htpasswd, kubeconfig
	if (
		lowerBase === ".npmrc" ||
		lowerBase === ".pypirc" ||
		lowerBase === ".netrc" ||
		lowerBase === ".git-credentials" ||
		lowerBase === ".envrc" ||
		lowerBase === "htpasswd" ||
		lowerBase === ".htpasswd" ||
		/^kubeconfig(\.(ya?ml|json|conf|cfg|txt))?$/i.test(base)
	) {
		return true;
	}

	// Cloud service-account JSON key files
	if (/^service[-_]?account.*\.json$/i.test(base)) {
		return true;
	}

	// Credential / secret data or config files (not source code like *.ts / *.js)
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
 * Validate a prompt file attachment URI.
 * - Allows `data:` URIs up to 20 MiB with no NUL bytes.
 * - Allows `file:` URIs only when strictly contained within `projectDir`
 *   (and not pointing to sensitive files unless `CONDUIT_ALLOW_SENSITIVE_FILES=1`).
 * - Rejects all other schemes (`http:`, `https:`, `javascript:`, `ftp:`, etc.).
 */
export function validatePromptFileUri(
	uri: string,
	projectDir: string,
): { ok: true; uri: string } | { ok: false; reason: string } {
	if (typeof uri !== "string" || uri.length === 0) {
		return { ok: false, reason: "Attachment URI must be a non-empty string" };
	}
	if (uri.includes("\0")) {
		return { ok: false, reason: "Attachment URI contains NUL byte" };
	}

	if (uri.startsWith("data:")) {
		if (uri.length > MAX_DATA_URI_LENGTH) {
			return {
				ok: false,
				reason: "Inline data: attachment exceeds maximum allowed size",
			};
		}
		if (!uri.includes(",")) {
			return { ok: false, reason: "Malformed data: URI" };
		}
		return { ok: true, uri };
	}

	if (uri.startsWith("file:")) {
		let parsed: URL;
		try {
			parsed = new URL(uri);
		} catch {
			return { ok: false, reason: "Malformed file: URI" };
		}
		if (parsed.protocol !== "file:") {
			return { ok: false, reason: "Unsupported URI scheme" };
		}
		if (parsed.hostname !== "" && parsed.hostname !== "localhost") {
			return { ok: false, reason: "Remote file: URIs are not allowed" };
		}

		let filePath: string;
		try {
			filePath = fileURLToPath(parsed);
		} catch {
			return { ok: false, reason: "Invalid file: URI path" };
		}

		const contained = resolveContainedPath(projectDir, filePath);
		if (!contained.ok) {
			return { ok: false, reason: contained.reason };
		}

		if (
			process.env["CONDUIT_ALLOW_SENSITIVE_FILES"] !== "1" &&
			isSensitiveFilePath(contained.relativePath)
		) {
			return { ok: false, reason: "Access to sensitive file is blocked" };
		}

		return { ok: true, uri };
	}

	return {
		ok: false,
		reason: "Unsupported URI scheme; only data: and file: URIs are allowed",
	};
}

/**
 * Validate a session ID for safe use in filenames, URLs, and maps.
 * Rejects empty strings, NUL bytes, path separators, `..`, whitespace, and
 * lengths > 128.
 */
export function isValidSessionId(sessionId: string): boolean {
	if (typeof sessionId !== "string" || sessionId.length === 0) return false;
	if (sessionId.includes("\0") || sessionId.includes("..")) return false;
	return SESSION_ID_RE.test(sessionId);
}
