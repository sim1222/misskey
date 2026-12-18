import { readFileSync, writeFileSync } from 'node:fs';
import unzipper from 'unzipper';
import { ExportCustomEmojisProcessorService } from '@/queue/processors/ExportCustomEmojisProcessorService.js';
import { FeedService } from '@/server/web/FeedService.js';
import { contentDisposition } from '@/misc/content-disposition.js';

it('preserves emoji ZIP entry names, metadata and bytes', async () => {
	const types = ['image/jpeg', 'image/png', 'image/svg+xml', 'image/gif', 'image/webp', 'image/avif', 'image/apng', null, 'unknown/test',
		'image/hsj2',
		' IMAGE/JPEG; charset=binary', 'application/mp4', 'text/markdown', 'application/pgp-signature', 'application/ecmascript', 'text/javascript'];
	const expected = ['0.jpeg', '1.png', '2.svg', '3.gif', '4.webp', '5.avif', '6.apng', '7.png', '8',
		'9.hsj2', '10.jpeg', '11.mp4s', '12.markdown', '13.asc', '14.es', '15'];
	// The old database had no extension for these types.
	for (const type of [
		'application/appinstaller',
		'application/appx',
		'application/appxbundle',
		'application/automationml-aml+xml',
		'application/automationml-amlx+zip',
		'application/cwl',
		'application/dicom',
		'application/fdf',
		'application/msix',
		'application/msixbundle',
		'application/prs.xsf+xml',
		'application/sql',
		'application/vnd.autodesk.fbx',
		'application/vnd.dcmp+xml',
		'application/vnd.geogebra.slides',
		'application/vnd.google-apps.drawing',
		'application/vnd.google-apps.form',
		'application/vnd.google-apps.jam',
		'application/vnd.google-apps.map',
		'application/vnd.google-apps.script',
		'application/vnd.google-apps.site',
		'application/vnd.gov.sk.xmldatacontainer+xml',
		'application/vnd.ms-visio.viewer',
		'application/vnd.nato.bindingdataobject+xml',
		'application/vnd.procrate.brushset',
		'application/vnd.procreate.brush',
		'application/vnd.procreate.dream',
		'application/vnd.pwg-xhtml-print+xml',
		'application/x-blender',
		'application/x-compressed',
		'application/x-ipynb+json',
		'application/x-zip-compressed',
		'application/xfdf',
		'application/zip+dotlottie',
		'audio/aac',
		'image/dpx',
		'image/jaii',
		'image/jais',
		'image/jxl',
		'image/pjpeg',
		'image/x-adobe-dng',
		'model/jt',
		'model/prc',
		'model/step',
		'model/u3d',
		'model/vnd.bary',
		'model/vnd.cld',
		'model/vnd.pytha.pyox',
		'model/vnd.usda',
		'text/wgsl',
	]) {
		expected.push(String(types.length));
		types.push(type);
	}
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
	expect(files.map(file => file.path).sort()).toEqual([...expected, 'meta.json'].sort());
	for (const file of files) {
		const data = (await file.buffer()).toString();
		if (file.path === 'meta.json') expect(JSON.parse(data).emojis.map((entry: { fileName: string }) => entry.fileName)).toEqual(expected);
		else expect(data).toBe('data' + file.path.split('.')[0]);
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
	expect(rss).toContain('<guid isPermaLink="true">https://example.test/notes/1</guid>');
	expect(rss).toContain('<enclosure url="https://example.test/image.png" length="0" type="image/png"');
	const atom = feed.atom1();
	expect(atom).toContain('<link rel="enclosure" href="https://example.test/image.png" type="image/png"/>');
	expect(atom).toContain('<id>https://example.test/notes/1</id>');
	for (const xml of [rss, atom]) {
		expect(xml).toContain('<![CDATA[a & b]]>');
		expect(xml).toContain('<![CDATA[cw]]>');
	}
	expect(JSON.parse(feed.json1())).toMatchObject({
		version: 'https://jsonfeed.org/version/1',
		items: [{ url: url + '/notes/1', content_html: 'a & b', summary: 'cw', image, date_modified: new Date(0).toISOString() }, { content_html: 'warning' }],
	});
});
