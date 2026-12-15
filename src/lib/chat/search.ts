import {
	createConfiguredMullvadSearch,
	type MullvadHealthPosture,
	MullvadSearchService,
	parseSources,
} from "../privacy/mullvad-search.js";
import type { ChatSearchResult, ChatSource } from "./types.js";

export { parseSources };

const CHAT_MAX_SEARCHES = 40;

export class ChatSearch {
	private service: MullvadSearchService;
	readonly verifyMullvad?: () => Promise<boolean>;

	constructor(service: MullvadSearchService);
	constructor(
		lookup: (query: string) => Promise<ChatSource[]>,
		readPage: (url: string) => Promise<string>,
		verifyMullvad?: () => Promise<boolean>,
	);
	constructor(
		lookupOrService:
			| MullvadSearchService
			| ((query: string) => Promise<ChatSource[]>),
		readPage?: (url: string) => Promise<string>,
		verifyMullvad?: () => Promise<boolean>,
	) {
		if (lookupOrService instanceof MullvadSearchService) {
			this.service = lookupOrService;
			this.verifyMullvad = async () =>
				(await this.service.getHealthStatus({ force: true })).status ===
				"verified";
		} else {
			if (!readPage) {
				throw new TypeError("ChatSearch requires a readPage handler.");
			}
			this.service = new MullvadSearchService({
				backend: {
					lookup: lookupOrService,
					readPage,
					verifyMullvad,
				},
				maxPendingEntries: CHAT_MAX_SEARCHES,
			});
			if (verifyMullvad) {
				this.verifyMullvad = async () =>
					(await this.service.getHealthStatus({ force: true })).status ===
					"verified";
			}
		}
	}

	private scopeKey(chatId: string): string {
		return `chat:${chatId}`;
	}

	/**
	 * Rebind this ChatSearch wrapper to the daemon-owned shared MullvadSearchService
	 * without replacing the ChatSearch object reference held by ChatTurnRunner.
	 */
	rebindService(service: MullvadSearchService): void {
		this.service = service;
	}

	getHealthStatus(options?: {
		force?: boolean | undefined;
	}): Promise<MullvadHealthPosture> {
		return this.service.getHealthStatus(options);
	}

	async search(
		chatId: string,
		query: string,
		options?: {
			allowSecretsOnce?: boolean | undefined;
			maxResults?: number | undefined;
		},
	): Promise<ChatSearchResult> {
		return this.service.search(this.scopeKey(chatId), query, options);
	}

	async read(
		chatId: string,
		searchId: string,
		index: number,
	): Promise<ChatSearchResult | undefined> {
		return this.service.readSource(this.scopeKey(chatId), searchId, index);
	}

	get(chatId: string, searchId: string): ChatSearchResult | undefined {
		return this.service.get(this.scopeKey(chatId), searchId);
	}

	clear(chatId: string): void {
		this.service.clear(this.scopeKey(chatId));
	}
}

export function createConfiguredSearch(
	mullvadService?: MullvadSearchService,
): ChatSearch | undefined {
	if (mullvadService) {
		return mullvadService.configured
			? new ChatSearch(mullvadService)
			: undefined;
	}
	const service = createConfiguredMullvadSearch();
	return service ? new ChatSearch(service) : undefined;
}
