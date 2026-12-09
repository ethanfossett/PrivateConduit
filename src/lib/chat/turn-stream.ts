import type { IncomingMessage, ServerResponse } from "node:http";
import { ChatError } from "./errors.js";
import type { ChatConversation } from "./types.js";

const DEFAULT_MAX_PER_CHAT = 4;
const DEFAULT_MAX_TOTAL = 24;
const DEFAULT_HEARTBEAT_MS = 15_000;
const COALESCE_MS = 50;
const VOICE_COALESCE_MS = 40;
const DRAIN_TIMEOUT_MS = 5_000;

export type TurnTerminalEvent = "done" | "stopped" | "failed";

export interface TurnStreamBrokerOptions {
	maxPerChat?: number;
	maxTotal?: number;
	heartbeatMs?: number;
	coalesceMs?: number;
	voiceCoalesceMs?: number;
}

interface TurnStreamSubscriber {
	chatId: string;
	turnId: string;
	voice: boolean;
	req: IncomingMessage;
	res: ServerResponse;
	seq: number;
	sentLength: number;
	latestReply: string;
	draining: boolean;
	closed: boolean;
	coalesceTimer?: ReturnType<typeof setTimeout> | undefined;
	heartbeatTimer?: ReturnType<typeof setInterval> | undefined;
	drainTimer?: ReturnType<typeof setTimeout> | undefined;
	pendingTerminal?:
		| { event: TurnTerminalEvent; chat: ChatConversation }
		| undefined;
	onCleanup: () => void;
	onDrain: () => void;
}

export function terminalEventName(chat: ChatConversation): TurnTerminalEvent {
	if (!chat.turn) return "done";
	return chat.turn.status === "stopped" ? "stopped" : "failed";
}

function formatEvent(id: number, event: string, data: unknown): string {
	return `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export class ChatTurnStreamBroker {
	private readonly byChat = new Map<string, Set<TurnStreamSubscriber>>();
	private total = 0;
	private readonly maxPerChat: number;
	private readonly maxTotal: number;
	private readonly heartbeatMs: number;
	private readonly coalesceMs: number;
	private readonly voiceCoalesceMs: number;

	constructor(options: TurnStreamBrokerOptions = {}) {
		this.maxPerChat = options.maxPerChat ?? DEFAULT_MAX_PER_CHAT;
		this.maxTotal = options.maxTotal ?? DEFAULT_MAX_TOTAL;
		this.heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
		this.coalesceMs = options.coalesceMs ?? COALESCE_MS;
		this.voiceCoalesceMs = options.voiceCoalesceMs ?? VOICE_COALESCE_MS;
	}

	subscriberCount(chatId?: string): number {
		if (chatId !== undefined) return this.byChat.get(chatId)?.size ?? 0;
		return this.total;
	}

	attach(chat: ChatConversation, req: IncomingMessage, res: ServerResponse) {
		const existing = this.byChat.get(chat.id);
		if (
			(existing?.size ?? 0) >= this.maxPerChat ||
			this.total >= this.maxTotal
		) {
			throw new ChatError(429, "Too many live stream connections.");
		}

		const headers: Record<string, string> = {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-cache, no-store, no-transform",
			"X-Accel-Buffering": "no",
			"X-Content-Type-Options": "nosniff",
		};
		if (req.httpVersionMajor < 2) {
			headers["Connection"] = "keep-alive";
		}
		res.writeHead(200, headers);
		req.setTimeout(0);
		res.setTimeout(0);
		req.socket?.setNoDelay(true);
		res.flushHeaders();

		if (chat.turn?.status !== "running") {
			const frame = formatEvent(1, terminalEventName(chat), { chat });
			res.end(frame);
			return;
		}

		const initialReply = chat.turn.reply ?? "";
		const subscriber: TurnStreamSubscriber = {
			chatId: chat.id,
			turnId: chat.turn.id,
			voice: chat.turn.prompt.voice === true,
			req,
			res,
			seq: 0,
			sentLength: initialReply.length,
			latestReply: initialReply,
			draining: false,
			closed: false,
			onCleanup: () => this.cleanup(subscriber),
			onDrain: () => this.handleDrain(subscriber),
		};

		let group = existing;
		if (!group) {
			group = new Set();
			this.byChat.set(chat.id, group);
		}
		group.add(subscriber);
		this.total++;

		req.once("close", subscriber.onCleanup);
		req.once("error", subscriber.onCleanup);
		res.once("close", subscriber.onCleanup);
		res.once("error", subscriber.onCleanup);

		subscriber.heartbeatTimer = setInterval(() => {
			if (
				subscriber.closed ||
				subscriber.draining ||
				res.destroyed ||
				res.writableEnded
			) {
				return;
			}
			const ok = res.write(": ping\n\n");
			if (!ok) this.pauseForDrain(subscriber);
		}, this.heartbeatMs);
		subscriber.heartbeatTimer.unref?.();

		this.writeFrame(subscriber, "snapshot", {
			turn: {
				id: chat.turn.id,
				status: "running",
				reply: initialReply,
			},
		});
	}

	publishProgress(chatId: string, turnId: string, reply: string) {
		const group = this.byChat.get(chatId);
		if (!group || group.size === 0) return;

		for (const subscriber of [...group]) {
			if (
				subscriber.closed ||
				subscriber.turnId !== turnId ||
				subscriber.pendingTerminal
			) {
				continue;
			}
			subscriber.latestReply = reply;
			if (reply.length <= subscriber.sentLength || subscriber.draining) {
				continue;
			}

			const unsent = reply.slice(subscriber.sentLength);
			const voiceSentence = subscriber.voice && /[.!?\n]/.test(unsent);
			if (!subscriber.coalesceTimer) {
				this.flushDelta(subscriber);
				this.armCoalesce(subscriber);
			} else if (voiceSentence) {
				clearTimeout(subscriber.coalesceTimer);
				subscriber.coalesceTimer = undefined;
				this.flushDelta(subscriber);
				this.armCoalesce(subscriber);
			}
		}
	}

	publishTerminal(chatId: string, turnId: string, updated: ChatConversation) {
		const group = this.byChat.get(chatId);
		if (!group || group.size === 0) return;
		const event = terminalEventName(updated);

		for (const subscriber of [...group]) {
			if (subscriber.closed || subscriber.turnId !== turnId) continue;
			this.clearTimers(subscriber);
			if (subscriber.draining) {
				subscriber.pendingTerminal = { event, chat: updated };
				this.armDrainTimeout(subscriber);
				continue;
			}
			this.finishSubscriber(subscriber, event, updated);
		}
	}

	closeChat(chatId: string) {
		const group = this.byChat.get(chatId);
		if (!group || group.size === 0) return;
		for (const subscriber of [...group]) {
			const { res } = subscriber;
			this.cleanup(subscriber);
			if (!res.destroyed && !res.writableEnded) {
				res.end();
			}
		}
	}

	closeAll() {
		for (const chatId of [...this.byChat.keys()]) {
			this.closeChat(chatId);
		}
	}

	private writeFrame(
		subscriber: TurnStreamSubscriber,
		event: string,
		data: unknown,
	): boolean {
		if (
			subscriber.closed ||
			subscriber.res.destroyed ||
			subscriber.res.writableEnded
		) {
			return false;
		}
		subscriber.seq++;
		const ok = subscriber.res.write(formatEvent(subscriber.seq, event, data));
		if (!ok) this.pauseForDrain(subscriber);
		return ok;
	}

	private flushDelta(subscriber: TurnStreamSubscriber) {
		if (
			subscriber.closed ||
			subscriber.draining ||
			subscriber.pendingTerminal ||
			subscriber.latestReply.length <= subscriber.sentLength
		) {
			return;
		}
		const offset = subscriber.sentLength;
		const delta = subscriber.latestReply.slice(offset);
		subscriber.sentLength = subscriber.latestReply.length;
		this.writeFrame(subscriber, "delta", {
			id: subscriber.turnId,
			offset,
			delta,
		});
	}

	private armCoalesce(subscriber: TurnStreamSubscriber) {
		if (subscriber.closed || subscriber.pendingTerminal) return;
		const delay = subscriber.voice ? this.voiceCoalesceMs : this.coalesceMs;
		subscriber.coalesceTimer = setTimeout(() => {
			subscriber.coalesceTimer = undefined;
			if (
				subscriber.closed ||
				subscriber.draining ||
				subscriber.pendingTerminal
			) {
				return;
			}
			if (subscriber.latestReply.length > subscriber.sentLength) {
				this.flushDelta(subscriber);
				this.armCoalesce(subscriber);
			}
		}, delay);
		subscriber.coalesceTimer.unref?.();
	}

	private pauseForDrain(subscriber: TurnStreamSubscriber) {
		if (subscriber.closed || subscriber.draining) return;
		subscriber.draining = true;
		subscriber.res.once("drain", subscriber.onDrain);
	}

	private armDrainTimeout(subscriber: TurnStreamSubscriber) {
		if (subscriber.drainTimer) return;
		subscriber.drainTimer = setTimeout(() => {
			subscriber.drainTimer = undefined;
			const { res } = subscriber;
			this.cleanup(subscriber);
			if (!res.destroyed) res.destroy();
		}, DRAIN_TIMEOUT_MS);
		subscriber.drainTimer.unref?.();
	}

	private handleDrain(subscriber: TurnStreamSubscriber) {
		if (subscriber.closed) return;
		subscriber.draining = false;
		if (subscriber.drainTimer) {
			clearTimeout(subscriber.drainTimer);
			subscriber.drainTimer = undefined;
		}
		if (subscriber.pendingTerminal) {
			const { event, chat } = subscriber.pendingTerminal;
			subscriber.pendingTerminal = undefined;
			this.finishSubscriber(subscriber, event, chat);
			return;
		}
		if (subscriber.latestReply.length > subscriber.sentLength) {
			this.flushDelta(subscriber);
			if (!subscriber.coalesceTimer) {
				this.armCoalesce(subscriber);
			}
		}
	}

	private finishSubscriber(
		subscriber: TurnStreamSubscriber,
		event: TurnTerminalEvent,
		chat: ChatConversation,
	) {
		const { res } = subscriber;
		subscriber.seq++;
		const frame = formatEvent(subscriber.seq, event, { chat });
		this.cleanup(subscriber);
		if (!res.destroyed && !res.writableEnded) {
			res.end(frame);
		}
	}

	private clearTimers(subscriber: TurnStreamSubscriber) {
		if (subscriber.coalesceTimer) {
			clearTimeout(subscriber.coalesceTimer);
			subscriber.coalesceTimer = undefined;
		}
		if (subscriber.heartbeatTimer) {
			clearInterval(subscriber.heartbeatTimer);
			subscriber.heartbeatTimer = undefined;
		}
		if (subscriber.drainTimer) {
			clearTimeout(subscriber.drainTimer);
			subscriber.drainTimer = undefined;
		}
	}

	private cleanup(subscriber: TurnStreamSubscriber) {
		if (subscriber.closed) return;
		subscriber.closed = true;
		this.clearTimers(subscriber);
		subscriber.req.removeListener("close", subscriber.onCleanup);
		subscriber.req.removeListener("error", subscriber.onCleanup);
		subscriber.res.removeListener("close", subscriber.onCleanup);
		subscriber.res.removeListener("error", subscriber.onCleanup);
		subscriber.res.removeListener("drain", subscriber.onDrain);

		const group = this.byChat.get(subscriber.chatId);
		if (group?.delete(subscriber)) {
			this.total = Math.max(0, this.total - 1);
			if (group.size === 0) {
				this.byChat.delete(subscriber.chatId);
			}
		}
	}
}
