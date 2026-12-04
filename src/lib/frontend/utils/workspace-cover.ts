const storageKey = "conduit-cover-when-away";

export function coverWhenAway(): boolean {
	try {
		return localStorage.getItem(storageKey) === "true";
	} catch {
		return false;
	}
}

export function setCoverWhenAway(enabled: boolean): void {
	localStorage.setItem(storageKey, String(enabled));
}
