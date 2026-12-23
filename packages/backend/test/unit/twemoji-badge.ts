import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { createBoundedAsyncCache, renderTwemojiBadge } from '@/server/web/twemoji-badge.js';

const svgDir = fileURLToPath(new URL('../../node_modules/@discordapp/twemoji/dist/svg', import.meta.url));

describe('twemoji-badge rendering and cache', () => {
	it('renders bundled Twemoji SVGs to deterministic monochrome PNG buffers', async () => {
		const cache = createBoundedAsyncCache<Buffer>(2);
		const first = await cache.getOrCreate('2764.png', () => renderTwemojiBadge(svgDir, '2764.png'));
		const second = await cache.getOrCreate('2764.png', () => Promise.reject(new Error('should hit cache')));
		const seq = await cache.getOrCreate('2764-fe0f-200d-1f525.png', () => renderTwemojiBadge(svgDir, '2764-fe0f-200d-1f525.png'));

		expect(second.equals(first)).toBe(true);
		const meta1 = await sharp(first).metadata();
		const meta2 = await sharp(seq).metadata();
		expect({ format: meta1.format, width: meta1.width, height: meta1.height }).toEqual({ format: 'png', width: 512, height: 512 });
		expect({ format: meta2.format, width: meta2.width, height: meta2.height }).toEqual({ format: 'png', width: 512, height: 512 });
	});

	it('rejects missing emoji SVGs without caching the failure', async () => {
		const cache = createBoundedAsyncCache<Buffer>(2);
		let attempts = 0;
		const load = () => {
			attempts += 1;
			return renderTwemojiBadge(svgDir, 'fffff.png');
		};
		await expect(cache.getOrCreate('fffff.png', load)).rejects.toThrow();
		await expect(cache.getOrCreate('fffff.png', load)).rejects.toThrow();
		expect(attempts).toBe(2);
	});

	it('evicts the least-recently-used entry and keeps newer entries on stale rejection', async () => {
		const cache = createBoundedAsyncCache<string>(2);
		const calls: string[] = [];
		const load = (id: string) => () => {
			calls.push(id);
			return Promise.resolve(`v:${id}`);
		};

		expect(await cache.getOrCreate('a', load('a1'))).toBe('v:a1');
		expect(await cache.getOrCreate('b', load('b1'))).toBe('v:b1');
		// Refresh 'a' so 'b' becomes least-recently-used.
		expect(await cache.getOrCreate('a', load('a2'))).toBe('v:a1');
		expect(await cache.getOrCreate('c', load('c1'))).toBe('v:c1');
		expect(await cache.getOrCreate('b', load('b2'))).toBe('v:b2');
		expect(calls).toEqual(['a1', 'b1', 'c1', 'b2']);

		let rejectStale!: (err: Error) => void;
		const stale = cache.getOrCreate('x', () => new Promise<string>((_, reject) => { rejectStale = reject; }));
		// Evict 'x' by inserting two newer entries before 'x' rejects.
		await cache.getOrCreate('y', load('y1'));
		await cache.getOrCreate('z', load('z1'));
		rejectStale(new Error('stale failure'));
		await expect(stale).rejects.toThrow('stale failure');

		expect(await cache.getOrCreate('z', load('z2'))).toBe('v:z1');
	});
});
