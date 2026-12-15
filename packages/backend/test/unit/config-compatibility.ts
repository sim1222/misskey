import { jest } from '@jest/globals';
import fs from 'node:fs';
import { genIdenticon } from '@/misc/gen-identicon.js';
import { createTemp } from '@/misc/create-temp.js';
import sharp from 'sharp';

it('keeps YAML merge keys, timestamps and string values in configuration', async () => {
	const read = fs.readFileSync;
	jest.unstable_mockModule('node:fs', () => ({ ...fs, readFileSync: (path: string, options: BufferEncoding) => {
		if (String(path).endsWith('/test.yml')) return [
			'url: https://example.test',
			'defaults: &defaults { host: cache, password: no }',
			'redis: { <<: *defaults, port: 6380 }',
			'date: 2024-02-29',
		].join('\n');
		return read(path, options);
	} }));
	try {
		expect((await import('@/config.js')).loadConfig()).toMatchObject({
			redis: { host: 'cache', password: 'no', port: 6380, prefix: 'example.test' },
			date: new Date('2024-02-29'),
		});
	} finally {
		jest.unstable_unmockModule('node:fs');
	}
});

it('encodes the seeded gradient and mirrored cells as a 128px identicon', async () => {
	const [path, cleanup] = await createTemp();
	try {
		await genIdenticon('regression-identicon-a', fs.createWriteStream(path));
		const { info, data } = await sharp(path).removeAlpha().raw().toBuffer({ resolveWithObject: true });
		expect(info).toMatchObject({ width: 128, height: 128 });
		const pixel = (x: number, y: number) => data.readUIntBE(3 * (128 * y + x), 3);
		expect(pixel(1, 1)).not.toEqual(pixel(126, 126));
		for (const y of [38, 51, 64, 76, 89]) expect(pixel(38, y) === 0xffffff).toBe(pixel(89, y) === 0xffffff);
	} finally {
		cleanup();
	}
});
