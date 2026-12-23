import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { jest } from '@jest/globals';
import { WebSocket } from 'ws';
import { StreamingApiServerService } from '@/server/api/StreamingApiServerService.js';
import { StreamRedisDispatcher } from '@/server/api/stream/StreamRedisDispatcher.js';

function createService(redisSubscriber: EventEmitter): StreamingApiServerService {
	const repository = { find: async () => [], findOneBy: async () => null };
	const authenticateService = {
		authenticate: async (token: string | null) => {
			if (token == null) return [null, null];
			return [{ id: token, isSuspended: false }, null];
		},
	};
	return new StreamingApiServerService(
		{} as never,
		redisSubscriber as never,
		{ update: async () => {} } as never,
		repository as never,
		repository as never,
		repository as never,
		repository as never,
		repository as never,
		{} as never,
		{} as never,
		authenticateService as never,
		{ getChannelService: () => ({}) } as never,
		{} as never,
		{ logger: { error: () => {} } } as never,
	);
}

describe('StreamingApiServerService Redis broadcast dispatch', () => {
	let server: Server;
	let port: number;
	let redisSubscriber: EventEmitter;
	let service: StreamingApiServerService;

	beforeAll(async () => {
		redisSubscriber = new EventEmitter();
		service = createService(redisSubscriber);
		service.attachStreamingApi(server = createServer());
		server.listen(0, '127.0.0.1');
		await new Promise(resolve => server.once('listening', resolve));
		port = (server.address() as AddressInfo).port;
	});

	afterAll(async () => {
		service.onApplicationShutdown();
		expect(redisSubscriber.listenerCount('message')).toBe(0);
		await new Promise(resolve => server.close(resolve));
	});

	function connect(token: string): Promise<{ socket: WebSocket; messages: any[] }> {
		return new Promise((resolve, reject) => {
			const socket = new WebSocket(`ws://127.0.0.1:${port}/streaming?i=${token}`);
			const messages: any[] = [];
			socket.on('message', raw => messages.push(JSON.parse(raw.toString())));
			socket.once('open', () => resolve({ socket, messages }));
			socket.once('error', reject);
		});
	}

	function closeSocket(socket: WebSocket): Promise<void> {
		return new Promise(resolve => {
			socket.once('close', () => resolve());
			socket.close();
		});
	}

	it('delivers broadcast messages with a single Redis listener and cleans up on close', async () => {
		const a = await connect('u1');
		const b = await connect('u2');
		expect(redisSubscriber.listenerCount('message')).toBe(1);

		const parseSpy = jest.spyOn(JSON, 'parse');
		try {
			redisSubscriber.emit('message', 'misskey', JSON.stringify({
				channel: 'broadcast',
				message: { type: 'testEvent', body: { ok: true } },
			}));
			redisSubscriber.emit('message', 'misskey', JSON.stringify({
				channel: 'internal',
				message: { type: 'ignored', body: {} },
			}));
			expect(parseSpy).toHaveBeenCalledTimes(2);
		} finally {
			parseSpy.mockRestore();
		}

		await new Promise(resolve => setTimeout(resolve, 50));
		expect(a.messages).toEqual([{ type: 'testEvent', body: { ok: true } }]);
		expect(b.messages).toEqual([{ type: 'testEvent', body: { ok: true } }]);

		await Promise.all([closeSocket(a.socket), closeSocket(b.socket)]);
		expect(redisSubscriber.listenerCount('message')).toBe(1);
	});
});

describe('StreamRedisDispatcher', () => {
	it('ignores unsubscribed channels, passes single-subscriber payloads directly, and isolates multi-subscriber mutations', () => {
		const dispatcher = new StreamRedisDispatcher();
		const ev1 = new EventEmitter();
		const ev2 = new EventEmitter();
		const unreg1 = dispatcher.register(ev1);
		const unreg2 = dispatcher.register(ev2);

		// Unsubscribed channel does nothing.
		dispatcher.dispatch(JSON.stringify({ channel: 'internal', message: { type: 'noop' } }));

		// Single subscriber receives the parsed message without cloning.
		const single: any[] = [];
		const onNote1 = (msg: any) => single.push(msg);
		ev1.on('notesStream', onNote1);
		dispatcher.dispatch(JSON.stringify({ channel: 'notesStream', message: { id: 'n1', reply: { id: 'r1' } } }));
		expect(single).toEqual([{ id: 'n1', reply: { id: 'r1' } }]);

		// Multiple subscribers receive isolated shallow copies for top-level and body fields.
		const received1: any[] = [];
		const received2: any[] = [];
		ev1.off('notesStream', onNote1);
		ev1.on('notesStream', (msg: any) => {
			if (msg && typeof msg === 'object' && !Array.isArray(msg)) {
				msg.reply = { id: 'mutated' };
				msg.renote = { id: 'mutated-rn' };
				if (msg.body && typeof msg.body === 'object' && !Array.isArray(msg.body)) {
					msg.body.note = { isHidden: false };
				}
			}
			received1.push(msg);
		});
		ev2.on('notesStream', (msg: any) => {
			received2.push(msg);
		});
		dispatcher.dispatch(JSON.stringify({
			channel: 'notesStream',
			message: { id: 'n2', reply: { id: 'orig' }, renote: null, body: { note: { isHidden: true } } },
		}));
		expect(received1[0].reply).toEqual({ id: 'mutated' });
		expect(received1[0].renote).toEqual({ id: 'mutated-rn' });
		expect(received2[0].reply).toEqual({ id: 'orig' });
		expect(received2[0].renote).toBeNull();
		expect(received2[0].body.note.isHidden).toBe(true);

		// Cover null, primitive, array, and non-object body payloads during multi-subscriber fan-out.
		dispatcher.dispatch(JSON.stringify({ channel: 'notesStream', message: null }));
		dispatcher.dispatch(JSON.stringify({ channel: 'notesStream', message: [1, 2] }));
		dispatcher.dispatch(JSON.stringify({ channel: 'notesStream', message: { type: 'p', body: 's' } }));
		dispatcher.dispatch(JSON.stringify({ channel: 'notesStream', message: { type: 'a', body: [1] } }));
		dispatcher.dispatch(JSON.stringify({ channel: 'notesStream', message: { id: 'n3' } }));
		expect(received2[1]).toBeNull();
		expect(received2[2]).toEqual([1, 2]);
		expect(received2[3].body).toBe('s');
		expect(received2[4].body).toEqual([1]);
		expect(received2[5]).toEqual({ id: 'n3' });

		unreg1();
		unreg2();
	});

	it('tracks listener additions, removals, symbol events, and unregister during dispatch', () => {
		const dispatcher = new StreamRedisDispatcher();
		const ev1 = new EventEmitter();
		const ev2 = new EventEmitter();
		const unreg1 = dispatcher.register(ev1);
		const unreg2 = dispatcher.register(ev2);

		// Symbol events and meta-events are ignored.
		const sym = Symbol('local');
		const symFn = () => {};
		ev1.on(sym, symFn);
		ev1.off(sym, symFn);

		// Multiple listeners on the same channel keep the emitter subscribed until the last is removed.
		const fnA = jest.fn();
		const fnB = jest.fn();
		ev1.on('ch', fnA);
		ev1.on('ch', fnB);
		ev1.off('ch', fnA);
		dispatcher.dispatch(JSON.stringify({ channel: 'ch', message: 'still-subscribed' }));
		expect(fnB).toHaveBeenCalledWith('still-subscribed');

		// Removing the last listener unsubscribes that emitter while keeping ev2 active.
		const fn2 = jest.fn();
		ev2.on('ch', fn2);
		ev1.off('ch', fnB);
		dispatcher.dispatch(JSON.stringify({ channel: 'ch', message: 'only-ev2' }));
		expect(fnB).toHaveBeenCalledTimes(1);
		expect(fn2).toHaveBeenCalledWith('only-ev2');

		// Unregistering ev1 during multi-subscriber dispatch still delivers to ev2.
		const afterUnreg: string[] = [];
		ev1.on('ch', () => unreg1());
		ev2.on('ch', (msg: string) => afterUnreg.push(msg));
		dispatcher.dispatch(JSON.stringify({ channel: 'ch', message: 'fanout' }));
		expect(afterUnreg).toEqual(['fanout']);

		// removeAllListeners triggers removeListener for meta-events without error.
		ev2.removeAllListeners();
		unreg2();

		// No subscriber remains.
		dispatcher.dispatch(JSON.stringify({ channel: 'ch', message: 'nobody' }));
		expect(fn2).toHaveBeenCalledTimes(2);
	});
});
