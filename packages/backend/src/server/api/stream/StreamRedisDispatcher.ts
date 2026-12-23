import type { EventEmitter } from 'node:events';

/**
 * Shallow-clones multi-subscriber payloads so per-user channel mutations
 * (top-level `note.reply` / `note.renote` / `data.body` and one-level nested
 * `data.body.note`) cannot leak across connections without paying the cost of
 * `structuredClone` or repeated `JSON.parse` calls.
 */
function cloneForSubscriber(message: unknown): unknown {
	if (message == null || typeof message !== 'object' || Array.isArray(message)) {
		return message;
	}
	const copy = { ...(message as Record<string, unknown>) };
	const body = copy.body;
	if (body != null && typeof body === 'object' && !Array.isArray(body)) {
		copy.body = { ...(body as Record<string, unknown>) };
	}
	return copy;
}

/**
 * Shares a single Redis `message` listener and JSON parse across WebSocket
 * connections, dispatching each parsed payload only to emitters subscribed to
 * that channel.
 */
export class StreamRedisDispatcher {
	private readonly channelSubscribers = new Map<string, Set<EventEmitter>>();

	private removeFromChannel(channel: string, ev: EventEmitter): void {
		const targets = this.channelSubscribers.get(channel);
		if (!targets) return;
		targets.delete(ev);
		if (targets.size === 0) {
			this.channelSubscribers.delete(channel);
		}
	}

	public register(ev: EventEmitter): () => void {
		const subscribed = new Set<string>();

		const onNewListener = (event: string | symbol) => {
			if (typeof event !== 'string' || event === 'newListener' || event === 'removeListener') return;
			subscribed.add(event);
			let targets = this.channelSubscribers.get(event);
			if (!targets) {
				targets = new Set();
				this.channelSubscribers.set(event, targets);
			}
			targets.add(ev);
		};

		const onRemoveListener = (event: string | symbol) => {
			if (typeof event !== 'string' || ev.listenerCount(event) > 0) return;
			subscribed.delete(event);
			this.removeFromChannel(event, ev);
		};

		ev.on('newListener', onNewListener);
		ev.on('removeListener', onRemoveListener);

		return () => {
			ev.off('newListener', onNewListener);
			ev.off('removeListener', onRemoveListener);
			for (const channel of subscribed) {
				this.removeFromChannel(channel, ev);
			}
			subscribed.clear();
		};
	}

	private emitTo(target: EventEmitter, channel: string, message: unknown): void {
		try {
			target.emit(channel, message);
		} catch (err) {
			// Match the prior async Redis listener, which turned synchronous listener throws into unhandled rejections.
			void Promise.reject(err);
		}
	}

	public dispatch(data: string): void {
		const parsed = JSON.parse(data);
		const targets = this.channelSubscribers.get(parsed.channel);
		if (!targets) return;
		if (targets.size === 1) {
			const target = targets.values().next().value!;
			this.emitTo(target, parsed.channel, parsed.message);
			return;
		}
		for (const target of [...targets]) {
			this.emitTo(target, parsed.channel, cloneForSubscriber(parsed.message));
		}
	}
}
