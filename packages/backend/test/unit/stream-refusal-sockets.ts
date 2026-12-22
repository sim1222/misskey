import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import type { Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { StreamingApiServerService } from '@/server/api/StreamingApiServerService.js';
import { AuthenticationError } from '@/server/api/AuthenticateService.js';

const outcomes: Record<string, () => unknown> = {
	unknown: () => { throw new AuthenticationError('user not found'); },
	failing: () => { throw new Error('The database is away'); },
	suspended: () => [{ id: 'suspended', isSuspended: true }, null],
	'without-permissions': () => [{ id: 'user', isSuspended: false }, { permission: [] }],
};

describe('A refused stream', () => {
	let server: Server;
	const sockets: Socket[] = [];

	beforeEach(async () => {
		const authenticateService = {
			authenticate: async (token: string) => {
				await wait(50);
				return outcomes[token]();
			},
		};
		const nothing = {} as never;
		new StreamingApiServerService(
			nothing, new EventEmitter() as never, nothing, nothing, nothing, nothing, nothing, nothing, nothing, nothing,
			authenticateService as never, nothing, nothing, { logger: { error: () => {} } } as never,
		).attachStreamingApi(server = createServer());
		server.on('connection', socket => sockets.push(socket));
		server.listen(0, '127.0.0.1');
		await new Promise(resolve => server.once('listening', resolve));
	});

	afterEach(async () => {
		for (const socket of sockets.splice(0)) socket.destroy();
		await new Promise(resolve => server.close(resolve));
	});

	/** Asks for a stream and returns what the server has answered and how many connections it holds after a while. */
	async function request(token: string, act: (client: Socket) => void): Promise<{ status: string | undefined; left: number }> {
		const client = connect({ port: (server.address() as AddressInfo).port, host: '127.0.0.1', allowHalfOpen: true });
		sockets.push(client);
		let answer = '';
		client.on('error', () => {});
		client.on('data', data => { answer += data; });
		client.write(`GET /streaming?i=${token} HTTP/1.1\r\nHost: local.test\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
		await wait(20);
		act(client);
		await wait(300);
		const left = await new Promise<number>(resolve => server.getConnections((_, count) => resolve(count)));
		return { status: answer.split(' ')[1], left };
	}

	it.each([['unknown', '403'], ['failing', '500'], ['suspended', '400'], ['without-permissions', '400'], ['a&i=b', '400']])('leaves no connection when the client keeps its side open: %s', async (token, status) => {
		expect(await request(token, () => {})).toEqual({ status, left: 0 });
	});

	it.each(['unknown', 'failing', 'suspended'])('leaves no connection and no error when the client goes away first: %s', async token => {
		expect((await request(token, client => client.end())).left).toBe(0);
		expect((await request(token, client => client.resetAndDestroy())).left).toBe(0);
		expect((await request(token, client => { client.end(); setImmediate(() => client.resetAndDestroy()); })).left).toBe(0);
	});
});
