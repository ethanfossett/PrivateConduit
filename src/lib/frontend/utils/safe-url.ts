/**
 * Validate that a URL string uses a safe HTTP(S) scheme.
 * Blocks `javascript:`, `data:`, `vbscript:`, `file:`, and malformed URLs.
 */
export function isSafeHttpUrl(raw: string | undefined): boolean {
	if (!raw) return false;
	try {
		const parsed = new URL(raw.trim());
		return parsed.protocol === "https:" || parsed.protocol === "http:";
	} catch {
		return false;
	}
}
