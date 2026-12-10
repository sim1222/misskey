import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { crc32 } from '../regression/crc32.mjs';
import { alphaCoverage, decodePng, sampleGrid } from '../regression/png-pixels.mjs';

const resource = name => readFile(new URL(`../../packages/backend/test/resources/${name}`, import.meta.url));
const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type, data = Buffer.alloc(0)) {
	const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(body));
	return Buffer.concat([length, body, crc]);
}

/** A PNG whose IDAT holds `scanlines` (filter bytes included) as given, optionally split over several IDAT chunks. */
function png({ width = 2, height = 2, bitDepth = 8, colorType, interlace = 0 }, scanlines, { before = [], idatParts = 1, compressed } = {}) {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = bitDepth;
	header[9] = colorType;
	header[12] = interlace;
	const data = compressed ?? deflateSync(Buffer.from(scanlines));
	const size = Math.ceil(data.length / idatParts);
	const idat = Array.from({ length: idatParts }, (_, i) => pngChunk('IDAT', data.subarray(i * size, (i + 1) * size)));
	return Buffer.concat([signature, pngChunk('IHDR', header), ...before, ...idat, pngChunk('IEND')]);
}

const pixels = image => Array.from({ length: image.width * image.height }, (_, i) => [...image.rgba.subarray(i * 4, i * 4 + 4)]);

test('decodePng reverses filter 0 (None) on RGB', () => {
	const image = decodePng(png({ colorType: 2 }, [
		0, 10, 20, 30, 40, 50, 60,
		0, 70, 80, 90, 100, 110, 120,
	]));
	assert.equal(image.width, 2);
	assert.equal(image.height, 2);
	assert.ok(image.rgba instanceof Uint8Array);
	assert.deepEqual(pixels(image), [[10, 20, 30, 255], [40, 50, 60, 255], [70, 80, 90, 255], [100, 110, 120, 255]]);
});

test('decodePng reverses filter 1 (Sub) on gray, wrapping modulo 256', () => {
	// Row 0: 200, then 50 = (106 + 200) & 255. Row 1: 5, then 250 = 245 + 5.
	const image = decodePng(png({ colorType: 0 }, [
		1, 200, 106,
		1, 5, 245,
	]));
	assert.deepEqual(pixels(image), [[200, 200, 200, 255], [50, 50, 50, 255], [5, 5, 5, 255], [250, 250, 250, 255]]);
});

test('decodePng reverses filter 2 (Up) on gray + alpha, including the first row', () => {
	// Row 0 has no row above, so its bytes are the samples. Row 1: 90 = (246 + 100) & 255, 128 = (129 + 255) & 255, 200 = 170 + 30, 10 = 10 + 0.
	const image = decodePng(png({ colorType: 4 }, [
		2, 100, 255, 30, 0,
		2, 246, 129, 170, 10,
	]));
	assert.deepEqual(pixels(image), [[100, 100, 100, 255], [30, 30, 30, 0], [90, 90, 90, 128], [200, 200, 200, 10]]);
});

test('decodePng reverses filter 3 (Average) on RGBA without truncating left + up', () => {
	// Row 0 (up is 0): pixel 1 predictors are floor((200, 100, 0, 255) / 2) = (100, 50, 0, 127),
	//   so 10 = (166 + 100) & 255, 60 = 10 + 50, 255 = 255 + 0, 255 = 128 + 127.
	// Row 1 pixel 0 (left is 0): predictors floor((200, 100, 0, 255) / 2), so 250 = 150 + 100, 40 = (246 + 50) & 255, 20, 255 = 128 + 127.
	// Row 1 pixel 1: left (250, 40, 20, 255), up (10, 60, 255, 255); predictors floor(260 / 2) = 130, 50, floor(275 / 2) = 137, 255,
	//   so 0 = (126 + 130) & 255, 0 = (206 + 50) & 255, 128 = (247 + 137) & 255, 255 = 0 + 255.
	const image = decodePng(png({ colorType: 6 }, [
		3, 200, 100, 0, 255, 166, 10, 255, 128,
		3, 150, 246, 20, 128, 126, 206, 247, 0,
	]));
	assert.deepEqual(pixels(image), [[200, 100, 0, 255], [10, 60, 255, 255], [250, 40, 20, 255], [0, 0, 128, 255]]);
});

test('decodePng reverses filter 4 (Paeth) selecting left, up, upper-left and breaking ties', () => {
	// Row 0 (up and upper-left are 0) predicts from the left: pixel 1 = (0 + 110, (236 + 60) & 255, (211 + 55) & 255, (246 + 10) & 255).
	// Row 1 pixel 0 (left and upper-left are 0) predicts from up (110, 60, 55, 10): (236 + 110) & 255 = 90, 60, 100, 30.
	// Row 1 pixel 1, per channel (left a, up b, upper-left c; p = a + b - c):
	//   R a=90 b=110 c=110: p=90, nearest a -> 5 = (171 + 90) & 255
	//   G a=60 b=40 c=60: p=40, nearest b -> 250 = 210 + 40
	//   B a=100 b=10 c=55: p=55, nearest c -> 60 = 5 + 55
	//   A a=30 b=0 c=10: p=20, all three at distance 10, a wins -> 255 = 225 + 30
	const image = decodePng(png({ colorType: 6 }, [
		4, 110, 60, 55, 10, 0, 236, 211, 246,
		4, 236, 0, 45, 20, 171, 210, 5, 225,
	]));
	assert.deepEqual(pixels(image), [[110, 60, 55, 10], [110, 40, 10, 0], [90, 60, 100, 30], [5, 250, 60, 255]]);
	// Row 1 pixel 1: a=10 b=40 c=20, p=30; up and upper-left are both at distance 10, up wins -> 0 = (216 + 40) & 255.
	const tie = decodePng(png({ colorType: 0 }, [
		4, 20, 20,
		4, 246, 216,
	]));
	assert.deepEqual(pixels(tie).map(([gray]) => gray), [20, 40, 10, 0]);
});

test('decodePng joins split IDAT chunks and accepts a plain Uint8Array', () => {
	const bytes = png({ colorType: 2 }, [0, 1, 2, 3, 4, 5, 6, 2, 1, 1, 1, 1, 1, 1], { idatParts: 3 });
	assert.deepEqual(pixels(decodePng(new Uint8Array(bytes))), [[1, 2, 3, 255], [4, 5, 6, 255], [2, 3, 4, 255], [5, 6, 7, 255]]);
});

test('decodePng turns the tRNS color key of gray and RGB images into alpha 0', () => {
	const rgb = decodePng(png({ colorType: 2 }, [0, 10, 20, 30, 40, 50, 60, 0, 40, 50, 60, 40, 50, 61], { before: [pngChunk('tRNS', Buffer.from([0, 40, 0, 50, 0, 60]))] }));
	assert.deepEqual(pixels(rgb).map(pixel => pixel[3]), [255, 0, 0, 255]);
	const gray = decodePng(png({ colorType: 0 }, [0, 7, 8, 0, 8, 7], { before: [pngChunk('tRNS', Buffer.from([0, 7]))] }));
	assert.deepEqual(pixels(gray).map(pixel => pixel[3]), [0, 255, 255, 0]);
});

test('decodePng reads Lenna.png (8-bit RGB) as opaque RGBA', async () => {
	const image = decodePng(await resource('Lenna.png'));
	assert.equal(image.width, 512);
	assert.equal(image.height, 512);
	assert.equal(image.rgba.length, 512 * 512 * 4);
	assert.ok(pixels(image).every(pixel => pixel[3] === 255));
	assert.equal(alphaCoverage(image), 1);
	const { palette, grid } = sampleGrid(image, 4);
	assert.equal(grid.length, 4);
	assert.ok(grid.every(row => /^[0-9a-zA-Z]{4}$/.test(row)));
	assert.ok(palette.length >= 2 && palette.length <= 16);
	assert.ok(palette.every(color => /^[0-9a-f]{6}ff$/.test(color)));
});

test('decodePng refuses palette images, including the palette test resources', async () => {
	// with-alpha.png and anime.png are 8-bit palette images; 25000x25000.png is a 1-bit palette image refused before allocation.
	for (const name of ['with-alpha.png', 'anime.png', '25000x25000.png']) {
		const bytes = await resource(name);
		assert.throws(() => decodePng(bytes), /^Error: Unsupported PNG: palette/, name);
	}
	assert.throws(() => decodePng(png({ colorType: 3 }, [0, 0, 0, 0, 0, 0])), /Unsupported PNG: palette/);
});

test('decodePng refuses formats it does not read', () => {
	assert.throws(() => decodePng(png({ colorType: 2, interlace: 1 }, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])), /Unsupported PNG: interlace method 1/);
	assert.throws(() => decodePng(png({ colorType: 2, bitDepth: 16 }, [])), /Unsupported PNG: bit depth 16/);
	assert.throws(() => decodePng(png({ colorType: 0, bitDepth: 1 }, [])), /Unsupported PNG: bit depth 1/);
	assert.throws(() => decodePng(png({ colorType: 5 }, [])), /Unsupported PNG: color type 5/);
	assert.throws(() => decodePng(png({ colorType: 6 }, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], { before: [pngChunk('tRNS', Buffer.from([0, 0]))] })), /Unsupported PNG: tRNS with an alpha channel/);
	assert.throws(() => decodePng(png({ colorType: 0 }, [0, 0, 0, 0, 0, 0], { before: [pngChunk('XXXX')] })), /Unsupported PNG: unknown critical chunk XXXX/);
});

test('decodePng refuses truncated or corrupt input instead of misreading it', async () => {
	const lenna = await resource('Lenna.png');
	assert.throws(() => decodePng(lenna.subarray(0, lenna.length / 2)), /Unsupported PNG: truncated/);
	assert.throws(() => decodePng(lenna.subarray(0, lenna.length - 12)), /Unsupported PNG: truncated before IEND/);
	assert.throws(() => decodePng(Buffer.from('GIF89a')), /Unsupported PNG: not a PNG signature/);
	const flipped = Buffer.from(lenna);
	flipped[1000] ^= 0xff;
	assert.throws(() => decodePng(flipped), /Unsupported PNG: bad CRC in IDAT/);
	assert.throws(() => decodePng(png({ colorType: 0 }, [], { compressed: Buffer.from([1, 2, 3, 4]) })), /Unsupported PNG: corrupt image data/);
	assert.throws(() => decodePng(png({ colorType: 0 }, [0, 1, 2, 0, 3])), /Unsupported PNG: image data is 5 bytes, expected 6/);
	assert.throws(() => decodePng(png({ colorType: 0 }, [0, 1, 2, 0, 3, 4, 0])), /Unsupported PNG: image data is 7 bytes, expected 6/);
	assert.throws(() => decodePng(png({ colorType: 0 }, [0, 1, 2, 5, 3, 4])), /Unsupported PNG: filter type 5 on row 1/);
});

function image(width, height, colorAt) {
	const rgba = new Uint8Array(width * height * 4);
	for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rgba.set(colorAt(x, y), (y * width + x) * 4);
	return { width, height, rgba };
}

test('alphaCoverage rounds the share of non-transparent pixels down to the step', () => {
	const covered = (count, total = 10) => image(total, 1, x => [0, 0, 0, x < count ? 1 : 0]);
	assert.equal(alphaCoverage(covered(0)), 0);
	assert.equal(alphaCoverage(covered(3)), 0.3);
	assert.equal(alphaCoverage(covered(6)), 0.6);
	assert.equal(alphaCoverage(covered(7)), 0.7);
	assert.equal(alphaCoverage(covered(10)), 1);
	assert.equal(alphaCoverage(covered(29, 100)), 0.2);
	assert.equal(alphaCoverage(covered(3, 4)), 0.7);
	assert.equal(alphaCoverage(covered(3, 4), 0.25), 0.75);
	assert.equal(alphaCoverage(covered(99, 100), 0.5), 0.5);
	assert.throws(() => alphaCoverage(covered(3), 0.3), /step must divide 1/);
	assert.throws(() => alphaCoverage(covered(3), 0), /step must divide 1/);
});

test('sampleGrid labels cell centers by palette index in order of first appearance', () => {
	const red = [255, 0, 0, 255];
	const blue = [0, 0, 255, 255];
	const clear = [0, 0, 0, 0];
	// 4x4 quadrants: red, blue / blue, clear.
	const quadrants = image(4, 4, (x, y) => (x < 2) === (y < 2) ? (x < 2 ? red : clear) : blue);
	assert.deepEqual(sampleGrid(quadrants, 2), { palette: ['ff0000ff', '0000ffff', '00000000'], grid: ['01', '12'] });
	assert.deepEqual(sampleGrid(quadrants, 4).grid, ['0011', '0011', '1122', '1122']);
	assert.deepEqual(sampleGrid(quadrants, 1), { palette: ['00000000'], grid: ['0'] });
	// The same quadrants inside a 1-pixel green frame: the margin leaves the frame out.
	const framed = image(6, 6, (x, y) => x === 0 || y === 0 || x === 5 || y === 5 ? [0, 255, 0, 255] : (x < 3) === (y < 3) ? (x < 3 ? red : clear) : blue);
	assert.deepEqual(sampleGrid(framed, 2, { margin: 1 }), { palette: ['ff0000ff', '0000ffff', '00000000'], grid: ['01', '12'] });
});

test('sampleGrid refuses grids it cannot place or label', () => {
	const small = image(4, 4, () => [0, 0, 0, 255]);
	assert.throws(() => sampleGrid(small, 0), /positive integer grid size/);
	assert.throws(() => sampleGrid(small, 1.5), /positive integer grid size/);
	assert.throws(() => sampleGrid(small, 2, { margin: -1 }), /non-negative integer margin/);
	assert.throws(() => sampleGrid(small, 3, { margin: 1 }), /cannot place 3x3 cells/);
	const distinct = image(8, 8, (x, y) => [x * 8 + y, 0, 0, 255]);
	assert.equal(sampleGrid(distinct, 7).palette.length, 49);
	assert.throws(() => sampleGrid(distinct, 8), /more than 62 colors/);
});
