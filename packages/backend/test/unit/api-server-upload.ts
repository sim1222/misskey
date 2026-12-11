import { createServer, type Server } from 'node:http';
import { unlink } from 'node:fs/promises';
import Router from '@koa/router';
import type Koa from 'koa';
import { ApiServerService } from '@/server/api/ApiServerService.js';

/**
 * The upload middleware of the API server, with every endpoint handler
 * replaced by one that answers with the name of the uploaded file.
 */
describe('ApiServerService file uploads', () => {
	let server: Server;
	let base: string;
	const boundary = 'apiuploadboundary';

	beforeAll(async () => {
		const apiCallService = {
			async handleRequest(_endpoint: unknown, _handler: unknown, ctx: Koa.Context) {
				const file = (ctx as Koa.Context & { file?: { originalname: string; path: string } }).file;
				if (file) await unlink(file.path);
				ctx.body = { name: file?.originalname ?? null };
			},
		};
		const integration = { create: () => new Router() };
		const unused = {} as never;
		const service = new ApiServerService(
			{ get: () => ({ exec: async () => undefined }) } as never,
			{} as never,
			unused, unused, unused, unused,
			apiCallService as never,
			unused, unused,
			integration as never, integration as never, integration as never,
		);
		server = createServer(service.createApiServer().callback());
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
		base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	});

	afterAll(async () => {
		await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
	});

	async function upload(disposition: string): Promise<unknown> {
		const body = Buffer.concat([
			Buffer.from(`--${boundary}\r\nContent-Disposition: ${disposition}\r\nContent-Type: text/plain\r\n\r\n`, 'utf8'),
			Buffer.from('upload body\r\n'),
			Buffer.from(`--${boundary}--\r\n`),
		]);
		const response = await fetch(`${base}/drive/files/create`, { method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, body });
		expect(response.status).toBe(200);
		return (await response.json() as { name: unknown }).name;
	}

	it('reads a raw UTF-8 filename parameter as UTF-8', async () => {
		expect(await upload('form-data; name="file"; filename="wm-é-ワ.txt"')).toBe('wm-é-ワ.txt');
	});

	it('still decodes an RFC 5987 filename* parameter with its own charset', async () => {
		expect(await upload(`form-data; name="file"; filename*=UTF-8''${encodeURIComponent('wm-é-ワ')}-star.txt`)).toBe('wm-é-ワ-star.txt');
	});

	it('keeps an ASCII filename as it is', async () => {
		expect(await upload('form-data; name="file"; filename="wm-plain.txt"')).toBe('wm-plain.txt');
	});
});
