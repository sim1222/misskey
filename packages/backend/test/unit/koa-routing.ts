import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type Koa from 'koa';
import { FileServerService } from '@/server/FileServerService.js';
import { MediaProxyServerService } from '@/server/MediaProxyServerService.js';

async function requests(app: Koa, paths: string[], status = 200) {
	const server = app.listen(0, '127.0.0.1');
	try {
		await once(server, 'listening');
		const { port } = server.address() as AddressInfo;
		for (const path of paths) {
			const response = await fetch('http://127.0.0.1:' + port + path);
			await response.text();
			expect(response.status).toBe(status);
		}
	} finally {
		await new Promise<void>(resolve => server.close(() => resolve()));
	}
}

it('captures only the file key before empty and multi-segment suffixes', async () => {
	const keys: string[] = [];
	const service = Object.assign(Object.create(FileServerService.prototype), {
		sendDriveFile: (ctx: Koa.Context) => {
			keys.push(ctx.params.key);
			ctx.body = 'file';
		},
	});
	await requests(service.createServer(), ['/key', '/key/', '/key/a/b', '/a%2Fb/image.png']);
	expect(keys).toEqual(['key', 'key', 'key', 'a/b']);
});

it('passes decoded wildcard paths and explicit query URLs to the media proxy', async () => {
	const urls: string[] = [];
	const service = Object.assign(Object.create(MediaProxyServerService.prototype), {
		downloadService: { downloadUrl: async (url: string) => { urls.push(url); } },
		fileInfoService: { detectType: async () => ({ mime: 'image/png', ext: 'png' }) },
		logger: { error: () => {} },
	});
	await requests(service.createServer(), ['/example.test/a/b', '/example.test/a%2Fb', '/example.test/a/', '/example.test/a%2F', '/?url=https://cdn.test/a']);
	await requests(service.createServer(), ['/a//b', '/a//', '//'], 404);
	const app = service.createServer();
	app.use((ctx: Koa.Context) => { ctx.status = 418; });
	await requests(app, ['/a//b'], 418);
	expect(urls).toEqual(['https://example.test/a/b', 'https://example.test/a/b', 'https://example.test/a', 'https://example.test/a/', 'https://cdn.test/a']);
});
