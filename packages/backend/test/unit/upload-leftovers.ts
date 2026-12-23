import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Router from '@koa/router';
import type Koa from 'koa';
import { ApiServerService } from '@/server/api/ApiServerService.js';
import { ApiCallService } from '@/server/api/ApiCallService.js';
import { AuthenticationError } from '@/server/api/AuthenticateService.js';

type Field = [name: string, value: string];

const boundary = 'uploadleftovers';

describe('An upload that is refused before its endpoint runs', () => {
	let server: Server;
	let apiCallService: ApiCallService;
	let rateLimited: boolean;
	let written: string[];
	let received: Record<string, string>[];

	beforeAll(async () => {
		apiCallService = new ApiCallService(
			{} as never,
			{ fetch: async () => ({ enableIpLogging: false }) } as never,
			{
				authenticate: async (token?: string | string[]) => {
					if (token == null) return [null, null];
					if (token === 'app') return [{ id: 'user' }, { permission: [] }];
					if (token !== 'valid') throw typeof token === 'string' ? new AuthenticationError('user not found') : new TypeError('no string');
					return [{ id: 'user' }, null];
				},
			} as never,
			{ limit: async () => { if (rateLimited) throw new Error('limited'); } } as never,
			{ logger: { error: () => {} } } as never,
		);
		const integration = { create: () => new Router() };
		const unused = {} as never;
		const service = new ApiServerService(
			{ get: () => ({ exec: async (params: Record<string, string>) => { received.push(params); return { id: 'file' }; } }) } as never,
			{} as never,
			unused, unused, unused, unused,
			{
				handleRequest: (endpoint: never, exec: never, ctx: Koa.Context) => {
					const path = (ctx.file as { path: string }).path;
					expect(existsSync(path)).toBe(true);
					written.push(path);
					return apiCallService.handleRequest(endpoint, exec, ctx);
				},
			} as never,
			unused, unused,
			integration as never, integration as never, integration as never,
		);
		const api: Koa = service.createApiServer();
		api.silent = true;
		server = createServer(api.callback());
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	});

	beforeEach(() => {
		rateLimited = false;
		written = [];
		received = [];
	});

	afterAll(async () => {
		apiCallService.onApplicationShutdown();
		await new Promise(resolve => server.close(resolve));
	});

	async function upload(...fields: Field[]): Promise<number> {
		const parts = fields.map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
		const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/drive/files/create`, {
			method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
			body: `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="upload.txt"\r\nContent-Type: text/plain\r\n\r\nupload body\r\n${parts.join('')}--${boundary}--\r\n`,
		});
		await response.arrayBuffer();
		return response.status;
	}

	it.each<[string, number, Field[]]>([
		['without a token', 401, []],
		['with an unknown token', 403, [['i', 'unknown']]],
		['with two tokens', 500, [['i', 'valid'], ['i', 'valid']]],
		['with an application token without the permission', 400, [['i', 'app']]],
		['with a value that is no boolean', 400, [['i', 'valid'], ['force', 'x']]],
	])('leaves no file: %s', async (_, status, fields) => {
		expect(await upload(...fields)).toBe(status);
		expect(written.map(path => existsSync(path))).toEqual([false]);
	});

	it('leaves no file: beyond the rate limit', async () => {
		rateLimited = true;
		expect(await upload(['i', 'valid'])).toBe(429);
		expect(written.map(path => existsSync(path))).toEqual([false]);
	});

	it('is not read further than a request may need', async () => {
		const others = (count: number, length = 1) => Array.from({ length: count }, (_, i): Field => [`other${i}`, 'x'.repeat(length)]);
		expect(await upload(['i', 'valid'], ...others(15, 65536))).toBe(200);
		expect(await upload(['i', 'valid'], ...others(16))).toBe(500);
		expect(await upload(['i', 'valid'], ...others(1, 65537))).toBe(500);
		expect(received).toHaveLength(1);
	});
});
