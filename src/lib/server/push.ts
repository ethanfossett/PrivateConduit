// ─── Push Notifications (Ticket 4.6) ──────────────────────────────────────────
// Server-side push notification delivery using the web-push library.
// Manages VAPID keys, browser subscriptions, and sending notifications.

import { randomUUID } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

import { DEFAULT_CONFIG_DIR } from "../env.js";
import { createLogger } from "../logger.js";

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
		options?: { TTL?: number; timeout?: number; vapidDetails?: VapidDetails },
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
	private vapidKeys: { publicKey: string; privateKey: string } | null = null;
	private subscriptions = new Map<string, PushSubscriptionData>();
	private history: NotificationEntry[] = [];

	constructor(options?: PushManagerOptions) {
		this.vapidSubject = options?.vapidSubject ?? "mailto:admin@conduit.dev";
		this.configDir = options?.configDir ?? DEFAULT_CONFIG_DIR;
		this.webpush = options?._webpush ?? defaultWebpush;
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
			if (Array.isArray(saved)) this.history = saved.slice(0, 100);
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

	/** Register a push subscription from a browser. */
	addSubscription(clientId: string, subscription: PushSubscriptionData): void {
		if (!subscription?.endpoint) return;
		this.subscriptions.set(clientId, subscription);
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
		return this.history;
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
		this.history = [
			{
				id: randomUUID(),
				createdAt: Date.now(),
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
						...payload,
						title: "Conduit",
						body: "Open Conduit to view this alert.",
					},
		);
		const TTL =
			payload.type === "permission_request" || payload.type === "ask_user"
				? 3600
				: 86400;
		for (const retry of [true, false]) {
			if (this.subscriptions.get(clientId) !== sub) return false;
			try {
				await this.webpush.sendNotification(sub, json, {
					vapidDetails,
					TTL,
					timeout: 10_000,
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
			writeFileSync(
				subFile,
				JSON.stringify(
					{ vapidKey: this.vapidKeys.publicKey, subs: entries },
					null,
					2,
				),
			);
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
				for (const entry of subs) {
					if (entry?.clientId && entry?.endpoint) {
						this.subscriptions.set(entry.clientId, {
							endpoint: entry.endpoint,
							showDetails: entry.showDetails === true,
							keys: entry.keys,
						});
					}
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
		mkdirSync(this.configDir, { recursive: true });
		writeFileSync(keyFile, JSON.stringify(keys, null, 2));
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
