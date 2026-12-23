import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { StreamingApiServerService } from '@/server/api/StreamingApiServerService.js';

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

	it('delivers broadcast messages to connected clients and cleans up on close', async () => {
		const a = await connect('u1');
		const b = await connect('u2');

		redisSubscriber.emit('message', 'misskey', JSON.stringify({
			channel: 'broadcast',
			message: { type: 'testEvent', body: { ok: true } },
		}));
		redisSubscriber.emit('message', 'misskey', JSON.stringify({
			channel: 'internal',
			message: { type: 'ignored', body: {} },
		}));

		await new Promise(resolve => setTimeout(resolve, 50));
		expect(a.messages).toEqual([{ type: 'testEvent', body: { ok: true } }]);
		expect(b.messages).toEqual([{ type: 'testEvent', body: { ok: true } }]);

		await Promise.all([closeSocket(a.socket), closeSocket(b.socket)]);
	});
});
