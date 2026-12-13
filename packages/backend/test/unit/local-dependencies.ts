import { jest } from '@jest/globals';
import { FileServerService } from '@/server/FileServerService.js';
import Chart from '@/core/chart/core.js';
import { UtilityService } from '@/core/UtilityService.js';
import { ApDbResolverService } from '@/core/remote/activitypub/ApDbResolverService.js';

it('unflattens chart series into sibling and nested properties', async () => {
	const chart = Object.assign(Object.create(Chart.prototype), {
		getChartRaw: async () => ({ count: [1], 'local.notes.new': [2], 'local.notes.old': [3], 'local.users': [4] }),
	});
	expect(await chart.getChart('day', 1, null)).toEqual({ count: [1], local: { notes: { new: [2], old: [3] }, users: [4] } });
});

it('converts international hostnames and matches literal local origins', () => {
	const config = { url: 'https://my.test+local' };
	const service = new UtilityService(config as any);
	expect(service.toPunyNullable('BÜCHER.Example')).toBe('xn--bcher-kva.example');
	expect(service.toPunyNullable(null)).toBeNull();
	expect(service.toPunyNullable(undefined)).toBeNull();
	expect(service.toPuny('例え.テスト')).toBe('xn--r8jz45g.xn--zckzah');
	const resolver = Object.assign(Object.create(ApDbResolverService.prototype), { config });
	expect(resolver.parseUri('https://MY.test+local/notes/123')).toMatchObject({ local: true, type: 'notes', id: '123' });
	expect(resolver.parseUri('https://myXtestlocal/notes/123')).toMatchObject({ local: false });
});

it.each([
	['thumb', 'old.file.jpeg', 'png', 'old.file-thumb.png'],
	['web', '.hidden', null, '.hidden-web'],
	['web', 'image', 'webp', 'image-web.webp'],
])('serves %s variants of %s with their detected extension', async (key, name, ext, expected) => {
	const query = {
		where: () => query, orWhere: () => query,
		getOne: async () => ({ name, storedInternal: true, thumbnailAccessKey: 'thumb', webpublicAccessKey: 'web' }),
	};
	const service = Object.assign(Object.create(FileServerService.prototype), {
		driveFilesRepository: { createQueryBuilder: () => query },
		fileInfoService: { detectType: async () => ({ mime: ext ? 'image/' + ext : 'application/octet-stream', ext }) },
		internalStorageService: { read() {}, resolvePath() {} },
	});
	const set = jest.fn();
	await service.sendDriveFile({ params: { key }, set });
	expect(set).toHaveBeenCalledWith('Content-Disposition', 'inline; filename="' + expected + '"');
});
