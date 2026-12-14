// ─── Push Notifications (Ticket 4.6) ──────────────────────────────────────────
// Server-side push notification delivery using the web-push library.
// Manages VAPID keys, browser subscriptions, and sending notifications.

import { randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import {
	chmodSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import https from "node:https";
import { createRequire } from "node:module";
import { isIP } from "node:net";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

import { DEFAULT_CONFIG_DIR } from "../env.js";
import { createLogger } from "../logger.js";
import { NOTIFICATION_HISTORY_TTL_MS } from "../notification-content.js";

export { NOTIFICATION_HISTORY_TTL_MS };

/** Maximum allowed length for a Web Push subscription endpoint URL. */
export const MAX_PUSH_ENDPOINT_LENGTH = 2048;

/** Maximum number of stored Web Push subscriptions (LRU eviction beyond cap). */
export const MAX_PUSH_SUBSCRIPTIONS = 32;

// ─── Push Endpoint SSRF Validation ────────────────────────────────────────────

export type DnsLookupFn = (
	hostname: string,
	options: { all: true },
) => Promise<Array<{ address: string; family: number }>>;

export type PushEndpointValidationResult =
	| { ok: true }
	| { ok: false; reason: string };

export type ResolvedPushEndpointResult =
	| { ok: true; hostname: string; address: string; family: 4 | 6 }
	| { ok: false; reason: string };

function isPrivateOrReservedIpv4Octets(
	a: number,
	b: number,
	c: number,
	_d: number,
): boolean {
	if (a === 0) return true; // 0.0.0.0/8
	if (a === 10) return true; // 10.0.0.0/8
	if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
	if (a === 127) return true; // 127.0.0.0/8 (loopback)
	if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / metadata)
	if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
	if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
	if (a === 192 && b === 168) return true; // 192.168.0.0/16
	if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
	if (a >= 224) return true; // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved/broadcast)
	return false;
}

function expandIpv6(addr: string): number[] | null {
	let normalized = addr.toLowerCase();

	// Handle dotted-quad IPv4 suffix (e.g. ::ffff:127.0.0.1 or 64:ff9b::127.0.0.1)
	const lastColon = normalized.lastIndexOf(":");
	if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
		const ipv4Part = normalized.slice(lastColon + 1);
		if (isIP(ipv4Part) !== 4) return null;
		const octets = ipv4Part.split(".").map((s) => Number.parseInt(s, 10));
		if (octets.length !== 4 || octets.some((n) => Number.isNaN(n))) return null;
		const [a, b, c, d] = octets;
		if (
			a === undefined ||
			b === undefined ||
			c === undefined ||
			d === undefined
		) {
			return null;
		}
		const hi = ((a << 8) | b).toString(16);
		const lo = ((c << 8) | d).toString(16);
		normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
	}

	const halves = normalized.split("::");
	if (halves.length > 2) return null;

	const leftParts = halves[0] ? halves[0].split(":").filter(Boolean) : [];
	const rightParts =
		halves.length === 2 && halves[1]
			? halves[1].split(":").filter(Boolean)
			: [];

	const missing = 8 - (leftParts.length + rightParts.length);
	if (halves.length === 1 && missing !== 0) return null;
	if (halves.length === 2 && missing < 0) return null;

	const allParts = [
		...leftParts,
		...Array<string>(Math.max(0, missing)).fill("0"),
		...rightParts,
	];
	if (allParts.length !== 8) return null;

	const groups: number[] = [];
	for (const part of allParts) {
		if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
		groups.push(Number.parseInt(part, 16));
	}
	return groups;
}

/**
 * Returns true if `ip` is a private, loopback, link-local, multicast,
 * CGNAT, IPv6 transition (NAT64/6to4/Teredo), or otherwise reserved IPv4/IPv6
 * address (including IPv4-mapped IPv6).
 */
export function isPrivateOrReservedIp(ip: string): boolean {
	const raw = ip.trim().toLowerCase();
	const stripped =
		raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
	const zoneIdx = stripped.indexOf("%");
	const clean = zoneIdx === -1 ? stripped : stripped.slice(0, zoneIdx);

	const family = isIP(clean);
	if (family === 4) {
		const parts = clean.split(".").map((s) => Number.parseInt(s, 10));
		const [a, b, c, d] = parts;
		if (
			parts.length !== 4 ||
			parts.some((n) => Number.isNaN(n)) ||
			a === undefined ||
			b === undefined ||
			c === undefined ||
			d === undefined
		) {
			return true;
		}
		return isPrivateOrReservedIpv4Octets(a, b, c, d);
	}

	if (family === 6) {
		const groups = expandIpv6(clean);
		const g0 = groups?.[0];
		const g1 = groups?.[1];
		if (!groups || g0 === undefined || g1 === undefined) return true;
		// :: (unspecified)
		if (groups.every((g) => g === 0)) return true;
		// ::1 (loopback)
		if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) {
			return true;
		}
		// fc00::/7 (ULA)
		if ((g0 & 0xfe00) === 0xfc00) return true;
		// fe80::/10 (link-local)
		if ((g0 & 0xffc0) === 0xfe80) return true;
		// ff00::/8 (multicast)
		if ((g0 & 0xff00) === 0xff00) return true;
		// 64:ff9b::/96 & 64:ff9b:1::/48 (NAT64)
		if (g0 === 0x0064 && g1 === 0xff9b) return true;
		// 2002::/16 (6to4)
		if (g0 === 0x2002) return true;
		// 2001:0000::/32 (Teredo)
		if (g0 === 0x2001 && g1 === 0x0000) return true;
		// ::ffff:0:0/96 (IPv4-mapped IPv6)
		const hi = groups[6];
		const lo = groups[7];
		if (
			groups[0] === 0 &&
			groups[1] === 0 &&
			groups[2] === 0 &&
			groups[3] === 0 &&
			groups[4] === 0 &&
			groups[5] === 0xffff &&
			hi !== undefined &&
			lo !== undefined
		) {
			return isPrivateOrReservedIpv4Octets(
				(hi >> 8) & 0xff,
				hi & 0xff,
				(lo >> 8) & 0xff,
				lo & 0xff,
			);
		}
		return false;
	}

	return false;
}

/**
 * Resolve and validate a Web Push subscription endpoint against SSRF attacks.
 * Enforces:
 * - length <= 2048
 * - `https:` scheme and port `443` (default or explicit)
 * - no embedded credentials
 * - no local/internal hostnames or private/reserved IPs (including NAT64/6to4/Teredo)
 * - fails closed if DNS resolution fails or returns ANY private/reserved IP
 * Returns the validated `{ hostname, address, family }` for IP-pinned outbound TLS delivery.
 */
export async function resolveAndValidatePushEndpoint(
	endpoint: string,
	lookupFn: DnsLookupFn = dnsLookup,
): Promise<ResolvedPushEndpointResult> {
	if (typeof endpoint !== "string" || endpoint.trim().length === 0) {
		return { ok: false, reason: "Missing push endpoint" };
	}

	if (endpoint.length > MAX_PUSH_ENDPOINT_LENGTH) {
		return {
			ok: false,
			reason: `Push endpoint exceeds maximum length of ${MAX_PUSH_ENDPOINT_LENGTH} characters`,
		};
	}

	let parsed: URL;
	try {
		parsed = new URL(endpoint);
	} catch {
		return { ok: false, reason: "Invalid push endpoint URL" };
	}

	if (parsed.protocol !== "https:") {
		return { ok: false, reason: "Push endpoint must use https:" };
	}

	// Restrict Web Push delivery strictly to HTTPS port 443 (WHATWG URL normalizes :443 to "")
	if (parsed.port !== "" && parsed.port !== "443") {
		return { ok: false, reason: "Push endpoint must use port 443" };
	}

	if (parsed.username || parsed.password) {
		return { ok: false, reason: "Push endpoint must not include credentials" };
	}

	const rawHost = parsed.hostname.toLowerCase();
	if (!rawHost) {
		return { ok: false, reason: "Push endpoint must include a hostname" };
	}

	const host =
		rawHost.startsWith("[") && rawHost.endsWith("]")
			? rawHost.slice(1, -1)
			: rawHost;
	const normHost = host.endsWith(".") ? host.slice(0, -1) : host;
	if (!normHost) {
		return { ok: false, reason: "Push endpoint must include a hostname" };
	}

	if (
		normHost === "localhost" ||
		normHost.endsWith(".localhost") ||
		normHost.endsWith(".local") ||
		normHost.endsWith(".internal")
	) {
		return {
			ok: false,
			reason: "Local and internal push endpoints are not allowed",
		};
	}

	const ipFamily = isIP(host);
	if (ipFamily === 4 || ipFamily === 6) {
		if (isPrivateOrReservedIp(host)) {
			return {
				ok: false,
				reason: "Private or reserved IP push endpoints are not allowed",
			};
		}
		return { ok: true, hostname: normHost, address: host, family: ipFamily };
	}

	let records: Array<{ address: string; family: number }>;
	try {
		records = await lookupFn(normHost, { all: true });
	} catch {
		return {
			ok: false,
			reason: "Push endpoint hostname could not be resolved",
		};
	}

	if (!Array.isArray(records) || records.length === 0) {
		return {
			ok: false,
			reason: "Push endpoint hostname returned no addresses",
		};
	}

	let firstValid: { address: string; family: 4 | 6 } | null = null;
	for (const record of records) {
		const fam = record?.address ? isIP(record.address) : 0;
		if (
			!record?.address ||
			(fam !== 4 && fam !== 6) ||
			isPrivateOrReservedIp(record.address)
		) {
			return {
				ok: false,
				reason: "Push endpoint resolves to a private or reserved IP address",
			};
		}
		if (!firstValid) {
			firstValid = { address: record.address, family: fam };
		}
	}

	if (!firstValid) {
		return {
			ok: false,
			reason: "Push endpoint hostname returned no valid addresses",
		};
	}

	return {
		ok: true,
		hostname: normHost,
		address: firstValid.address,
		family: firstValid.family,
	};
}

/**
 * Validate a Web Push subscription endpoint against SSRF attacks.
 * Requires https: on port 443, length <= 2048, rejects credentials,
 * local/internal hostnames, private/reserved IP literals, and fails closed if
 * DNS resolution fails or returns ANY private IP.
 */
export async function validatePushEndpoint(
	endpoint: string,
	lookupFn: DnsLookupFn = dnsLookup,
): Promise<PushEndpointValidationResult> {
	const resolved = await resolveAndValidatePushEndpoint(endpoint, lookupFn);
	return resolved.ok ? { ok: true } : resolved;
}

/**
 * Create a single-use `https.Agent` whose `lookup` callback pins outbound TLS
 * connections to the already-validated `(pinnedAddress, pinnedFamily)` for
 * `expectedHostname`, preventing DNS-rebinding TOCTOU between validation and
 * `web-push.sendNotification()`.
 */
export function createPinnedHttpsAgent(
	expectedHostname: string,
	pinnedAddress: string,
	pinnedFamily: 4 | 6,
): https.Agent {
	const normalizedExpected = expectedHostname.toLowerCase().replace(/\.$/, "");
	return new https.Agent({
		keepAlive: false,
		lookup: (hostname, options, callback) => {
			const cb = typeof options === "function" ? options : callback;
			const opts =
				typeof options === "object" && options !== null ? options : {};
			const reqHost = hostname.toLowerCase().replace(/\.$/, "");
			if (reqHost !== normalizedExpected) {
				cb(
					new Error(
						`Blocked unexpected push DNS lookup for "${hostname}" (expected "${expectedHostname}")`,
					),
					"",
					4,
				);
				return;
			}
			if ("all" in opts && opts.all) {
				(
					cb as unknown as (
						err: NodeJS.ErrnoException | null,
						addresses: Array<{ address: string; family: number }>,
					) => void
				)(null, [{ address: pinnedAddress, family: pinnedFamily }]);
			} else {
				cb(null, pinnedAddress, pinnedFamily);
			}
		},
	});
}

// web-push is CJS-only — use createRequire (same pattern as ws in ws-handler.ts)
const require = createRequire(import.meta.url);
const defaultWebpush = require("web-push") as WebPushModule;

// ─── web-push type shims (no @types/web-push available) ──────────────────────

/** Minimal interface matching web-push API surface */
export interface WebPushModule {
	generateVAPIDKeys(): { publicKey: string; privateKey: string };
	sendNotification(
		subscription: PushSubscriptionData,
		payload: string,
		options?: {
			TTL?: number;
			timeout?: number;
			vapidDetails?: VapidDetails;
			agent?: https.Agent;
		},
	): Promise<{ statusCode: number }>;
}

export interface VapidDetails {
	subject: string;
	publicKey: string;
	privateKey: string;
}

export interface PushSubscriptionData {
	endpoint: string;
	showDetails?: boolean;
	keys?: {
		p256dh?: string;
		auth?: string;
	};
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface PushManagerOptions {
	/** VAPID subject, e.g. "mailto:admin@example.com" */
	vapidSubject?: string;
	/** Override config directory (default: ~/.conduit) */
	configDir?: string;
	/** Override web-push module (for testing) */
	_webpush?: WebPushModule;
	/** Injectable DNS lookup for push endpoint SSRF validation (for testing) */
	dnsLookup?: DnsLookupFn;
	/** Custom push endpoint validator override (for testing) */
	validateEndpoint?: (
		endpoint: string,
	) => Promise<PushEndpointValidationResult>;
	/** Maximum number of stored subscriptions (default: 32, LRU eviction). */
	maxSubscriptions?: number;
	/** Notification history retention TTL in ms (default: 14 days). */
	historyTtlMs?: number;
	/** Injectable clock for testing. */
	now?: () => number;
}

export interface PushPayload {
	title: string;
	body: string;
	tag?: string;
	url?: string;
	type?: string;
	slug?: string;
	sessionId?: string;
	[key: string]: unknown;
}

interface NotificationEntry {
	id: string;
	createdAt: number;
	title: string;
	body: string;
	href: string;
}

// ─── PushNotificationManager ─────────────────────────────────────────────────

export class PushNotificationManager {
	private readonly vapidSubject: string;
	private readonly configDir: string;
	private readonly webpush: WebPushModule;
	private readonly dnsLookupFn: DnsLookupFn | undefined;
	private readonly customValidateEndpoint:
		| ((endpoint: string) => Promise<PushEndpointValidationResult>)
		| undefined;
	private readonly maxSubscriptions: number;
	private readonly historyTtlMs: number;
	private readonly now: () => number;
	private vapidKeys: { publicKey: string; privateKey: string } | null = null;
	private subscriptions = new Map<string, PushSubscriptionData>();
	private history: NotificationEntry[] = [];

	constructor(options?: PushManagerOptions) {
		this.vapidSubject = options?.vapidSubject ?? "mailto:admin@conduit.dev";
		this.configDir = options?.configDir ?? DEFAULT_CONFIG_DIR;
		this.webpush = options?._webpush ?? defaultWebpush;
		this.dnsLookupFn = options?.dnsLookup;
		this.customValidateEndpoint = options?.validateEndpoint;
		this.maxSubscriptions = Math.max(
			1,
			options?.maxSubscriptions ?? MAX_PUSH_SUBSCRIPTIONS,
		);
		this.historyTtlMs = options?.historyTtlMs ?? NOTIFICATION_HISTORY_TTL_MS;
		this.now = options?.now ?? Date.now;
	}

	/** Validate a push subscription endpoint using this manager's SSRF validator. */
	async validateEndpoint(
		endpoint: string,
	): Promise<PushEndpointValidationResult> {
		if (this.customValidateEndpoint) {
			return this.customValidateEndpoint(endpoint);
		}
		return validatePushEndpoint(endpoint, this.dnsLookupFn);
	}

	private async resolveValidatedEndpoint(
		endpoint: string,
	): Promise<
		{ ok: true; agent?: https.Agent } | { ok: false; reason: string }
	> {
		if (this.customValidateEndpoint) {
			const res = await this.customValidateEndpoint(endpoint);
			return res.ok ? { ok: true } : res;
		}
		const resolved = await resolveAndValidatePushEndpoint(
			endpoint,
			this.dnsLookupFn,
		);
		if (!resolved.ok) return resolved;
		return {
			ok: true,
			agent: createPinnedHttpsAgent(
				resolved.hostname,
				resolved.address,
				resolved.family,
			),
		};
	}

	// ─── Init: generate or load VAPID keys, restore subscriptions ──────

	/** Generate or load VAPID keys, restore persisted subscriptions. Returns public key for frontend. */
	async init(): Promise<{ publicKey: string }> {
		this.vapidKeys = this.loadOrCreateVapidKeys();
		this.loadSubscriptions();
		try {
			const saved: unknown = JSON.parse(
				readFileSync(join(this.configDir, "notification-history.json"), "utf8"),
			);
			if (Array.isArray(saved)) {
				this.history = saved.slice(0, 100);
				if (this.pruneExpiredHistory()) {
					try {
						this.persistNotificationHistory();
					} catch {
						this.log.warn("Could not save pruned notification history");
					}
				}
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT")
				this.log.warn("Could not load notification history");
		}
		return { publicKey: this.vapidKeys.publicKey };
	}

	/** Get the VAPID public key (null before init). */
	getPublicKey(): string | null {
		return this.vapidKeys?.publicKey ?? null;
	}

	// ─── Subscription management ────────────────────────────────────────

	/** Register a push subscription from a browser (LRU-evicting above maxSubscriptions). */
	addSubscription(clientId: string, subscription: PushSubscriptionData): void {
		if (
			!subscription?.endpoint ||
			subscription.endpoint.length > MAX_PUSH_ENDPOINT_LENGTH
		) {
			return;
		}
		// Refresh LRU recency by deleting before re-inserting
		if (this.subscriptions.has(clientId)) {
			this.subscriptions.delete(clientId);
		}
		this.subscriptions.set(clientId, subscription);
		while (this.subscriptions.size > this.maxSubscriptions) {
			const oldestKey = this.subscriptions.keys().next().value;
			if (oldestKey === undefined) break;
			this.subscriptions.delete(oldestKey);
		}
		this.saveSubscriptions();
	}

	/** Remove a subscription. */
	removeSubscription(clientId: string): void {
		this.subscriptions.delete(clientId);
		this.saveSubscriptions();
	}

	/** Number of active subscriptions. */
	getSubscriptionCount(): number {
		return this.subscriptions.size;
	}

	// ─── Push delivery ──────────────────────────────────────────────────

	private readonly log = createLogger("push");

	/** Send push notification to all subscribed clients. */
	async sendToAll(payload: PushPayload): Promise<void> {
		const vapidDetails = this.getVapidDetails();
		this.recordNotification(payload);
		await Promise.all(
			Array.from(this.subscriptions.keys(), (id) =>
				this.deliver(id, payload, vapidDetails),
			),
		);
	}

	listNotifications(): readonly NotificationEntry[] {
		if (this.pruneExpiredHistory()) {
			try {
				this.persistNotificationHistory();
			} catch {
				this.log.warn("Could not save pruned notification history");
			}
		}
		return this.history;
	}

	private pruneExpiredHistory(): boolean {
		const cutoff = this.now() - this.historyTtlMs;
		const before = this.history.length;
		this.history = this.history.filter(
			(entry) =>
				typeof entry?.createdAt === "number" && entry.createdAt >= cutoff,
		);
		return this.history.length !== before;
	}

	private recordNotification(payload: PushPayload): void {
		const project =
			typeof payload.slug === "string" && payload.slug
				? `/p/${encodeURIComponent(payload.slug)}/`
				: "/";
		const session =
			typeof payload.sessionId === "string" && payload.sessionId
				? `s/${encodeURIComponent(payload.sessionId)}`
				: "";
		const explicit =
			typeof payload.url === "string" &&
			/^\/chat\?c=[0-9a-f-]+$/.test(payload.url)
				? payload.url
				: undefined;
		this.pruneExpiredHistory();
		this.history = [
			{
				id: randomUUID(),
				createdAt: this.now(),
				title: payload.title,
				body: payload.body,
				href: explicit ?? (project === "/" ? project : project + session),
			},
			...this.history,
		].slice(0, 100);
		try {
			this.persistNotificationHistory();
		} catch {
			this.log.warn("Could not save notification history");
		}
	}

	clearNotificationHistory(): void {
		const previous = this.history;
		this.history = [];
		try {
			this.persistNotificationHistory();
		} catch (err) {
			this.history = previous;
			throw err;
		}
	}

	private persistNotificationHistory(): void {
		mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
		const destination = join(this.configDir, "notification-history.json");
		const staging = `${destination}.${randomUUID()}.tmp`;
		try {
			writeFileSync(staging, JSON.stringify(this.history), {
				mode: 0o600,
				flag: "wx",
			});
			renameSync(staging, destination);
		} finally {
			try {
				rmSync(staging, { force: true });
			} catch {
				/* Retry on the next event. */
			}
		}
	}

	/** Send a notification to one registered device and report gateway acceptance. */
	async sendTo(clientId: string, payload: PushPayload): Promise<boolean> {
		return this.deliver(clientId, payload, this.getVapidDetails());
	}

	private async deliver(
		clientId: string,
		payload: PushPayload,
		vapidDetails: VapidDetails,
	): Promise<boolean> {
		const sub = this.subscriptions.get(clientId);
		if (!sub) return false;
		const json = JSON.stringify(
			sub.showDetails === true || payload.type === "delivery_check"
				? payload
				: {
						type: "alert",
						title: "Private Conduit",
						body: "Open Private Conduit to view this alert.",
						tag: "conduit-alert",
					},
		);
		const TTL =
			payload.type === "permission_request" || payload.type === "ask_user"
				? 3600
				: 86400;
		for (const retry of [true, false]) {
			if (this.subscriptions.get(clientId) !== sub) return false;
			// Re-validate and re-pin DNS before every attempt (including retries)
			const endpointCheck = await this.resolveValidatedEndpoint(sub.endpoint);
			if (!endpointCheck.ok) {
				this.log.warn(
					`Blocked push delivery to unsafe endpoint: ${endpointCheck.reason}`,
				);
				return false;
			}
			const agent = endpointCheck.agent;
			try {
				await this.webpush.sendNotification(sub, json, {
					vapidDetails,
					TTL,
					timeout: 10_000,
					...(agent !== undefined && { agent }),
				});
				return true;
			} catch (err: unknown) {
				const status = (err as { statusCode?: number } | null)?.statusCode;
				if (
					(status === 404 || status === 410) &&
					this.subscriptions.get(clientId) === sub
				) {
					this.removeSubscription(clientId);
				} else if (
					retry &&
					(status === 429 || status === 502 || status === 503 || status === 504)
				) {
					await wait(1_000);
					continue;
				}
				this.log.warn(
					`Push gateway rejected ${payload.type ?? "notification"} (${status ?? "transport error"})`,
				);
				return false;
			} finally {
				agent?.destroy();
			}
		}
		return false;
	}

	// ─── Subscription persistence ───────────────────────────────────────

	/** Save current subscriptions to push-subs.json with the VAPID public key. */
	private saveSubscriptions(): void {
		if (!this.vapidKeys) return;
		const subFile = join(this.configDir, "push-subs.json");
		const entries = Array.from(this.subscriptions.entries()).map(
			([clientId, sub]) => ({ clientId, ...sub }),
		);
		try {
			mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
			writeFileSync(
				subFile,
				JSON.stringify(
					{ vapidKey: this.vapidKeys.publicKey, subs: entries },
					null,
					2,
				),
				{ encoding: "utf8", mode: 0o600 },
			);
			chmodSync(subFile, 0o600);
		} catch {
			// Best-effort — directory may not exist yet before init
		}
	}

	/** Load subscriptions from push-subs.json. Clears if VAPID key changed. */
	private loadSubscriptions(): void {
		if (!this.vapidKeys) return;
		const subFile = join(this.configDir, "push-subs.json");
		try {
			const data = readFileSync(subFile, "utf8");
			const saved = JSON.parse(data);
			// VAPID key mismatch — subscriptions are invalid
			if (saved.vapidKey && saved.vapidKey !== this.vapidKeys.publicKey) {
				return;
			}
			const subs = saved.subs;
			if (Array.isArray(subs)) {
				const validEntries = subs.filter(
					(entry) =>
						typeof entry?.clientId === "string" &&
						entry.clientId.length > 0 &&
						typeof entry?.endpoint === "string" &&
						entry.endpoint.length > 0 &&
						entry.endpoint.length <= MAX_PUSH_ENDPOINT_LENGTH,
				);
				const capped = validEntries.slice(-this.maxSubscriptions);
				for (const entry of capped) {
					this.subscriptions.set(entry.clientId, {
						endpoint: entry.endpoint,
						showDetails: entry.showDetails === true,
						keys: entry.keys,
					});
				}
			}
		} catch {
			// File doesn't exist or is corrupted — start fresh
		}
	}

	// ─── VAPID key management ──────────────────────────────────────────

	private loadOrCreateVapidKeys(): {
		publicKey: string;
		privateKey: string;
	} {
		const keyFile = join(this.configDir, "vapid.json");

		try {
			const data = readFileSync(keyFile, "utf8");
			const keys = JSON.parse(data);
			if (keys.publicKey && keys.privateKey) {
				return keys;
			}
		} catch {
			// Key file doesn't exist or is invalid — generate new keys
		}

		const keys = this.webpush.generateVAPIDKeys();
		mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
		writeFileSync(keyFile, JSON.stringify(keys, null, 2), {
			encoding: "utf8",
			mode: 0o600,
		});
		try {
			chmodSync(keyFile, 0o600);
		} catch {
			// Ignore chmod errors on unsupported filesystems
		}
		return keys;
	}

	private getVapidDetails(): VapidDetails {
		if (!this.vapidKeys) {
			throw new Error(
				"PushNotificationManager not initialized — call init() first",
			);
		}
		return {
			subject: this.vapidSubject,
			publicKey: this.vapidKeys.publicKey,
			privateKey: this.vapidKeys.privateKey,
		};
	}
}
