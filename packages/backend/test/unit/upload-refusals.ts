import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Router from '@koa/router';
import type Koa from 'koa';
import { ApiServerService } from '@/server/api/ApiServerService.js';
import { ApiCallService } from '@/server/api/ApiCallService.js';
import { AuthenticationError } from '@/server/api/AuthenticateService.js';
import DriveFilesCreate from '@/server/api/endpoints/drive/files/create.js';

type Field = [name: string, value: string];
type Upload = { path: string; content: string; name: string | null; comment: string | null };

const boundary = 'uploadrefusals';
const user = { id: 'uploader', isSuspended: false };
const suspended = { id: 'suspended', isSuspended: true };
const tokens = new Map<string, unknown>([
	['valid', [user, null]],
	['app-without-drive', [user, { permission: ['read:account'] }]],
	['suspended', [suspended, null]],
]);

/** drive/files/create behind the API server, with the drive replaced by a list of what it was given. */
describe('An upload to the drive', () => {
	let server: Server;
	let apiCallService: ApiCallService;
	let rateLimited: boolean;
	let uploads: Upload[];

	beforeAll(async () => {
		apiCallService = new ApiCallService(
			{} as never,
			{ fetch: async () => ({ enableIpLogging: false }) } as never,
			{
				authenticate: async (token?: string) => {
					if (token == null) return [null, null];
					if (!tokens.has(token)) throw new AuthenticationError('user not found');
					return tokens.get(token);
				},
			} as never,
			{ limit: async () => { if (rateLimited) throw new Error('limited'); } } as never,
			{ logger: { error: () => {} } } as never,
		);
		const create = new DriveFilesCreate(
			{} as never,
			{ validateFileName: (name: string) => !name.includes('/'), pack: async (file: unknown) => file } as never,
			{ fetch: async () => ({ enableIpLogging: false }) } as never,
			{
				addFile: async ({ path, name, comment }: Upload) => {
					uploads.push({ path, content: readFileSync(path, 'utf8'), name, comment });
					return { id: 'file' };
				},
			} as never,
		);
		const integration = { create: () => new Router() };
		const unused = {} as never;
		const service = new ApiServerService(
			{ get: (name: string) => name === 'ep:drive/files/create' ? create : { exec: async () => undefined } } as never,
			{} as never,
			unused, unused, unused, unused,
			apiCallService as never,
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
		uploads = [];
	});

	afterAll(async () => {
		apiCallService.onApplicationShutdown();
		await new Promise(resolve => server.close(resolve));
	});

	async function upload(fields: Field[], file = true): Promise<{ status: number; body: any }> {
		const parts = fields.map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
		if (file) parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="upload.txt"\r\nContent-Type: text/plain\r\n\r\nupload body\r\n`);
		const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/drive/files/create`, {
			method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, body: `${parts.join('')}--${boundary}--\r\n`,
		});
		const text = await response.text();
		return { status: response.status, body: response.headers.get('content-type')?.startsWith('application/json') ? JSON.parse(text) : text };
	}

	it('gives the drive the file, which is gone after the answer', async () => {
		expect(await upload([['i', 'valid'], ['name', 'name.txt'], ['comment', 'A comment'], ['isSensitive', 'true'], ['force', 'false'], ['folderId', 'folder1']])).toEqual({ status: 200, body: { id: 'file' } });
		expect(uploads).toEqual([{ path: expect.any(String), content: 'upload body', name: 'name.txt', comment: 'A comment' }]);
		await new Promise(resolve => setTimeout(resolve, 50));
		expect(existsSync(uploads[0].path)).toBe(false);
	});

	it.each<[string, number, string, Field[]]>([
		['without a token', 401, 'CREDENTIAL_REQUIRED', []],
		['with an unknown token', 403, 'AUTHENTICATION_FAILED', [['i', 'unknown']]],
		['of a suspended user', 403, 'YOUR_ACCOUNT_SUSPENDED', [['i', 'suspended']]],
		['with an application token without the permission', 400, 'PERMISSION_DENIED', [['i', 'app-without-drive']]],
		['with a value that is no boolean', 400, 'INVALID_PARAM', [['i', 'valid'], ['force', 'x']]],
		['with a comment that is too long', 400, 'INVALID_PARAM', [['i', 'valid'], ['comment', 'c'.repeat(513)]]],
		['with a name that is not allowed', 400, 'INVALID_FILE_NAME', [['i', 'valid'], ['name', 'a/b']]],
	])('%s is refused with %d %s', async (_, status, code, fields) => {
		const response = await upload(fields);
		expect([response.status, response.body.error?.code]).toEqual([status, code]);
		expect(uploads).toEqual([]);
	});

	it('beyond the rate limit is refused with 429 RATE_LIMIT_EXCEEDED', async () => {
		rateLimited = true;
		const response = await upload([['i', 'valid']]);
		expect([response.status, response.body.error?.code]).toEqual([429, 'RATE_LIMIT_EXCEEDED']);
	});

	it('without a file is refused with 400 FILE_REQUIRED', async () => {
		const response = await upload([['i', 'valid']], false);
		expect([response.status, response.body.error?.code]).toEqual([400, 'FILE_REQUIRED']);
	});

	it('may have more and longer fields than the endpoint reads', async () => {
		const others = Array.from({ length: 14 }, (_, i): Field => [`other${i}`, 'x'.repeat(65536)]);
		expect(await upload([['i', 'valid'], ['name', 'name.txt'], ...others])).toEqual({ status: 200, body: { id: 'file' } });
	});
});
