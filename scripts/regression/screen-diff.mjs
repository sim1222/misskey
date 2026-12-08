import { readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { changedTiles } from './screen-cases.mjs';

/**
 * Compares two screen-matrix outputs rendered on the same machine (the previous
 * and the current build). Screenshots are decoded in Chromium and compared per
 * tile (see changedTiles); element boxes from elements/ are compared exactly,
 * which also covers content below the fold and margins the style baseline skips.
 */
export async function compareScreens(before, after) {
	const pngs = async directory => (await readdir(resolve(directory, 'screenshots'))).filter(name => name.endsWith('.png')).sort();
	const [beforeNames, afterNames] = await Promise.all([pngs(before), pngs(after)]);
	const results = [];
	const browser = await chromium.launch({ ...(process.env.REGRESSION_CHROMIUM ? { executablePath: process.env.REGRESSION_CHROMIUM } : {}), headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
	try {
		const page = await browser.newPage();
		for (const name of new Set([...beforeNames, ...afterNames])) {
			if (!beforeNames.includes(name) || !afterNames.includes(name)) { results.push({ name, missing: beforeNames.includes(name) ? 'after' : 'before' }); continue; }
			const [a, b] = await Promise.all([before, after].map(async directory => `data:image/png;base64,${(await readFile(resolve(directory, 'screenshots', name))).toString('base64')}`));
			const picture = await page.evaluate(async ([a, b, tiles]) => {
				const load = src => new Promise((done, fail) => { const image = new Image(); image.onload = () => done(image); image.onerror = fail; image.src = src; });
				const [x, y] = await Promise.all([load(a), load(b)]);
				if (x.width !== y.width || x.height !== y.height) return { sizeChanged: [[x.width, x.height], [y.width, y.height]] };
				const pixels = image => { const canvas = new OffscreenCanvas(image.width, image.height); const context = canvas.getContext('2d'); context.drawImage(image, 0, 0); return context.getImageData(0, 0, image.width, image.height).data; };
				// eslint-disable-next-line no-new-func
				return { tiles: new Function(`return (${tiles})`)()(pixels(x), pixels(y), x.width, x.height) };
			}, [a, b, changedTiles.toString()]);
			const elements = name.replace(/\.png$/, '.json');
			// The page header's tab underline keeps the width measured at mount (see screen-matrix.mjs).
			const boxes = async directory => JSON.parse(await readFile(resolve(directory, 'elements', elements), 'utf8')).map(element => [element.path, element.tag, element.classes === 'highlight' ? null : element.rect]);
			const [x, y] = await Promise.all([boxes(before), boxes(after)]);
			const moved = x.length !== y.length ? [`element count ${x.length} -> ${y.length}`] : x.flatMap((row, index) => JSON.stringify(row) === JSON.stringify(y[index]) ? [] : [`${row[0]} ${row[1]} ${JSON.stringify(row[2])} -> ${JSON.stringify(y[index][2])}`]);
			results.push({ name, ...picture, moved });
		}
		return results;
	} finally { await browser.close(); }
}

/** Screens that differ: a missing screen, a changed page size, changed tiles or moved elements. */
export function significantChanges(results) {
	return results.filter(result => result.missing || result.sizeChanged || result.tiles?.length || result.moved?.length);
}

// Usage: screen-diff.mjs <before screen-matrix output> <after screen-matrix output> [--report file]
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const report = process.argv.includes('--report') ? process.argv[process.argv.indexOf('--report') + 1] : undefined;
	const changed = significantChanges(await compareScreens(process.argv[2], process.argv[3]));
	if (report) await writeFile(report, JSON.stringify(changed, null, 1) + '\n');
	console.log(JSON.stringify(changed.map(result => ({ ...result, moved: result.moved?.slice(0, 10) })), null, 1));
	if (changed.length) {
		console.error(`Screens changed: ${changed.map(result => result.name).join(', ')}`);
		process.exitCode = 1;
	}
}
