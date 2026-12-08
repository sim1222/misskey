import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changedTiles, maskDates, maskUuids, rawSeedPaths, styleProperties } from '../regression/screen-cases.mjs';

test('dates and clock times are masked in rendered text', () => {
	assert.equal(maskDates('Joined 2026/12/08 at 12:34:56'), 'Joined <date> at <date>');
	assert.equal(maskDates('2026-1-5 / 9:05'), '<date> / <date>');
	assert.equal(maskDates('2026年12月8日'), '<date>');
	assert.equal(maskDates('12/8/2026, 11:16:00 AM'), '<date>, <date>', 'en-US toLocaleString');
	assert.equal(maskDates('3:05 PM'), '<date>');
	assert.equal(maskDates('ratio 12:34:567x'), 'ratio 12:34:567x', 'not a clock time');
	assert.equal(maskDates('poll 12 votes'), 'poll 12 votes');
});

test('raw seed ids left in links are found', () => {
	assert.deepEqual(rawSeedPaths(['/notes/<n:followee/public>', '/notes/9zx8y7w6v5', '/@mxfollowee', 42]), ['/notes/9zx8y7w6v5']);
	assert.deepEqual(rawSeedPaths(['/notes/9zx8y7w6v5?x=1', '/channels/abcdefghij']), ['/notes/9zx8y7w6v5?x=1', '/channels/abcdefghij']);
});

test('styles that follow text metrics are not compared', () => {
	for (const metric of ['width', 'height', 'top', 'left', 'inline-size', 'margin-left', 'margin-top', 'grid-template-rows', 'grid-template-columns']) assert.ok(!styleProperties.includes(metric), metric);
});

test('a screen counts as changed when it is missing, resized, has changed tiles or moved elements', async () => {
	const { significantChanges } = await import('../regression/screen-diff.mjs');
	const results = [{ name: 'a.png', tiles: [], moved: [] }, { name: 'b.png', tiles: [[1, 0]], moved: [] }, { name: 'c.png', tiles: [], moved: ['0.1 div'] }, { name: 'd.png', missing: 'after' }, { name: 'e.png', sizeChanged: [[1, 1], [1, 2]] }];
	assert.deepEqual(significantChanges(results).map(result => result.name), ['b.png', 'c.png', 'd.png', 'e.png']);
});

test('visible changes are counted per tile above the jitter threshold', () => {
	const width = 64, height = 32, blank = () => new Uint8ClampedArray(width * height * 4).fill(255);
	const a = blank(), jitter = blank(), glyph = blank();
	for (let i = 0; i < 40; i++) jitter[(i * 37 % (width * height)) * 4] = 240; // faint, under the threshold
	for (let y = 4; y < 8; y++) for (let x = 40; x < 44; x++) glyph[(y * width + x) * 4 + 1] = 0; // 16 strong pixels in tile (1, 0)
	assert.deepEqual(changedTiles(a, jitter, width, height), []);
	assert.deepEqual(changedTiles(a, glyph, width, height), [[1, 0]]);
	assert.deepEqual(changedTiles(a, glyph, width, height, { perTile: 16 }), [], 'at most perTile pixels per tile is tolerated');
});

test('per-render random ids are masked', () => {
	assert.equal(maskUuids('url("#f3748329-e1ab-4c6d-8aa6-015119b26dea")'), 'url("#<uuid>")');
	assert.equal(maskUuids('rgb(0, 0, 0)'), 'rgb(0, 0, 0)');
});
