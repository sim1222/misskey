import { readFileSync, writeFileSync } from 'node:fs';
import unzipper from 'unzipper';
import { ExportCustomEmojisProcessorService } from '@/queue/processors/ExportCustomEmojisProcessorService.js';
import { FeedService } from '@/server/web/FeedService.js';
import { contentDisposition } from '@/misc/content-disposition.js';

it('preserves emoji ZIP entry names, metadata and bytes', async () => {
	const types = ['image/jpeg', 'image/png', 'image/svg+xml', 'image/gif', 'image/webp', 'image/avif', 'image/apng', null, 'unknown/test'];
	const expected = ['0.jpeg', '1.png', '2.svg', '3.gif', '4.webp', '5.avif', '6.apng', '7.png', '8'];
	let archive: Buffer;
	const service = new ExportCustomEmojisProcessorService(
		{ host: 'example.test' } as any, { findOneBy: async () => ({ id: '1' }) } as any,
		{ find: async () => types.map((type, i) => ({ type, name: String(i), originalUrl: 'data' + i })) } as any,
		{ addFile: async ({ path }: { path: string }) => { archive = readFileSync(path); return { id: '2' }; } } as any,
		{ downloadUrl: async (url: string, path: string) => writeFileSync(path, url) } as any,
		{ logger: { createSubLogger: () => ({ info() {}, succ() {} }) } } as any,
	);
	const done = Promise.withResolvers<void>();
	await Promise.all([service.process({ data: { user: { id: '1' } } } as any, done.resolve), done.promise]);
	const { files } = await unzipper.Open.buffer(archive!);
	expect(files.map(file => file.path).sort()).toEqual([...expected, 'meta.json']);
	for (const file of files) {
		const data = (await file.buffer()).toString();
		if (file.path === 'meta.json') expect(JSON.parse(data).emojis.map((entry: { fileName: string }) => entry.fileName)).toEqual(expected);
		else expect(data).toBe('data' + file.path[0]);
	}
});

it('keeps the ASCII fallback and UTF-8 form of download names', () => {
	expect(contentDisposition('attachment', 'path/a.txt')).toBe("attachment; filename=\"path_a.txt\"; filename*=UTF-8''a.txt");
	expect(contentDisposition('inline', '')).toBe("inline; filename*=UTF-8''");
	expect(contentDisposition('inline', 'file.jpg')).toBe('inline; filename="file.jpg"');
	expect(contentDisposition('attachment', '猫 a.jpg')).toBe("attachment; filename=\"__a.jpg\"; filename*=UTF-8''%E7%8C%AB%20a.jpg");
});

it('publishes note text, warning, URL and image in feed formats', async () => {
	const url = 'https://example.test';
	const image = url + '/image.png';
	const feedService = new FeedService(
		{ url, host: 'example.test' } as any, {} as any,
		{ findOneByOrFail: async () => ({ ffVisibility: 'public' }) } as any,
		{ find: async () => [{ id: '1', text: 'a & b', cw: 'cw', createdAt: new Date(0), fileIds: ['2'] }, { id: '2', text: null, cw: 'warning', createdAt: new Date(0), fileIds: [] }] } as any,
		{ findBy: async () => [{ type: 'image/png' }] } as any,
		{ getAvatarUrl: async () => url + '/avatar.png' } as any,
		{ getPublicUrl: () => image } as any,
	);
	const feed = await feedService.packFeed({ id: '3', username: 'alice', notesCount: 1, followingCount: 0, followersCount: 0 } as any);
	const rss = feed.rss2();
	expect(rss).toContain('<guid>https://example.test/notes/1</guid>');
	expect(rss).toContain('<enclosure url="https://example.test/image.png" length="0" type="image/png"');
	const atom = feed.atom1();
	expect(atom).not.toContain('rel="enclosure"');
	expect(atom).toContain('<id>https://example.test/notes/1</id>');
	for (const xml of [rss, atom]) {
		expect(xml).toContain('<![CDATA[a & b]]>');
		expect(xml).toContain('<![CDATA[cw]]>');
	}
	expect(JSON.parse(feed.json1())).toMatchObject({
		version: 'https://jsonfeed.org/version/1',
		items: [{ url: url + '/notes/1', content_html: 'a & b', summary: 'cw', image, date_modified: new Date(0).toISOString() }, { summary: 'warning' }],
	});
});
