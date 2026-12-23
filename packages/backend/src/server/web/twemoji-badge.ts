import sharp from 'sharp';

/**
 * Bounded LRU cache for async values. Rejected promises are evicted so transient
 * or missing-resource errors are never cached; in-flight hits coalesce onto the
 * same promise.
 */
export function createBoundedAsyncCache<V>(maxEntries: number) {
	const entries = new Map<string, Promise<V>>();

	return {
		getOrCreate(key: string, create: () => Promise<V>): Promise<V> {
			const cached = entries.get(key);
			if (cached !== undefined) {
				entries.delete(key);
				entries.set(key, cached);
				return cached;
			}

			const pending = create().catch(err => {
				if (entries.get(key) === pending) {
					entries.delete(key);
				}
				throw err;
			});

			if (entries.size >= maxEntries) {
				const oldestKey = entries.keys().next().value!;
				entries.delete(oldestKey);
			}
			entries.set(key, pending);
			return pending;
		},
	};
}

/** Rasterizes a bundled Twemoji SVG into the monochrome badge PNG. */
export async function renderTwemojiBadge(svgDir: string, pngPath: string): Promise<Buffer> {
	const mask = await sharp(
		`${svgDir}/${pngPath.replace('.png', '')}.svg`,
		{ density: 1000 },
	)
		.resize(488, 488)
		.greyscale()
		.normalise()
		.linear(1.75, -(128 * 1.75) + 128) // 1.75x contrast
		.flatten({ background: '#000' })
		.extend({
			top: 12,
			bottom: 12,
			left: 12,
			right: 12,
			background: '#000',
		})
		.toColorspace('b-w')
		.png()
		.toBuffer();

	return sharp({
		create: { width: 512, height: 512, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
	})
		.pipelineColorspace('b-w')
		.boolean(mask, 'eor')
		.resize(96, 96)
		.png()
		.toBuffer();
}
