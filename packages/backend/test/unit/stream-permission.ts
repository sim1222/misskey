import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { StreamingApiServerService } from '@/server/api/StreamingApiServerService.js';
import { AuthenticationError } from '@/server/api/AuthenticateService.js';

const user = { id: 'streamer', isSuspended: false };

/** Native tokens carry no permission list; application tokens carry the ones the application was granted. */
const tokens = new Map<string, { permission: string[] } | null>([
	['native', null],
	['read-account', { permission: ['read:account', 'write:notes'] }],
	['without-permissions', { permission: [] }],
]);

const failure = new Error('The database is away');
const loggedErrors: unknown[] = [];

function streamingService(): StreamingApiServerService {
	const repository = { find: async () => [], findOneBy: async () => null };
	const authenticateService = {
		authenticate: async (token: string | null) => {
			if (token == null) return [null, null];
			if (token === 'failing') throw failure;
			const accessToken = tokens.get(token);
			if (accessToken === undefined) throw new AuthenticationError('user not found');
			return [user, accessToken];
		},
	};
	return new StreamingApiServerService(
		{} as never,
		new EventEmitter() as never,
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
		{ logger: { error: (error: unknown) => loggedErrors.push(error) } } as never,
	);
}

type Handshake = { opened: boolean; status: number | null };

describe('Streaming API access token boundary', () => {
	let server: Server;
	let port: number;

	beforeAll(async () => {
		streamingService().attachStreamingApi(server = createServer());
		server.listen(0, '127.0.0.1');
		await new Promise(resolve => server.once('listening', resolve));
		port = (server.address() as AddressInfo).port;
	});

	afterAll(async () => {
		await new Promise(resolve => server.close(resolve));
	});

	/** How the server answers the upgrade: it opens the stream, or refuses it with an HTTP status. */
	const handshake = (token?: string) => new Promise<Handshake>(done => {
		const socket = new WebSocket(`ws://127.0.0.1:${port}/streaming${token == null ? '' : `?i=${token}`}`);
		let settled = false;
		const timer = setTimeout(() => finish({ opened: false, status: null }), 10000);
		function finish(result: Handshake) {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			// Closing a socket and aborting a pending handshake both emit an error.
			socket.on('error', () => {});
			if (socket.readyState === WebSocket.OPEN) {
				socket.once('close', () => done(result));
				socket.close();
			} else {
				socket.terminate();
				done(result);
			}
		}
		socket.once('open', () => finish({ opened: true, status: null }));
		socket.once('unexpected-response', (_request, response) => finish({ opened: false, status: response.statusCode ?? null }));
		socket.once('error', () => finish({ opened: false, status: null }));
	});

	it('accepts a native token and an anonymous connection', async () => {
		expect(await handshake('native')).toEqual({ opened: true, status: null });
		expect(await handshake()).toEqual({ opened: true, status: null });
	});

	it('accepts an application token that was granted account read access', async () => {
		expect(await handshake('read-account')).toEqual({ opened: true, status: null });
	});

	it('refuses an application token without account read access', async () => {
		expect(await handshake('without-permissions')).toEqual({ opened: false, status: 400 });
	});

	it('refuses a token of no one like the API does', async () => {
		expect(await handshake('unknown')).toEqual({ opened: false, status: 403 });
	});

	it('refuses a request with more than one token', async () => {
		expect(await handshake('native&i=native')).toEqual({ opened: false, status: 400 });
		expect(loggedErrors).toEqual([]);
	});

	it('answers and logs a failure of the authentication itself', async () => {
		expect(await handshake('failing')).toEqual({ opened: false, status: 500 });
		expect(loggedErrors).toEqual([failure]);
	});
});
