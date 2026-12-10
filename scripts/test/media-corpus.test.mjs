import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { crc32 } from '../regression/crc32.mjs';
import { imageFacts } from '../regression/image-facts.mjs';
import { corpus, corpusDir } from '../regression/media-corpus.mjs';
import { decodePng } from '../regression/png-pixels.mjs';

const read = file => readFile(resolve(corpusDir, file));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const noExif = { present: false, orientation: null, gps: false };

// Replacing a file changes the observations recorded with it; review those baselines too.
const digests = {
	'static.webp': '050ea588e776f9f35b8e793e11cb6c46e1821d0ec2da59217425379208ef2a98',
	'animated.webp': '141107a70cb642bec28cf1e5a2192ffacc08985e0391ac784751a69941c27d1e',
	'image.bmp': 'b62b1eaf18edfab985c9eefe1f62ab7ce1795c5b4a387f395e1b1602c49ef3e1',
	'image.tiff': 'd920c58fa412921a9d7c45f7a3e7a8b1543cbb1ec6c231b102341ea8adf7c8d3',
	'favicon.ico': '785fb0bc2c5c2003d40632c5c17e810ea029d44ab227d1f9a14132d4e61bb041',
	'image.avif': '8292d5da9572171ac12b71d4b8e784707ee403191aa03bf4b0823f175c6c3792',
	'clip.mp4': '2679a70e45c6246cc9b7ffeec1e6750e5a97e159e40f9e3936a9eea7144cd6e6',
	'clip.webm': 'c02c109874d5333ee1a92ca3171b96675eee8bf02a44c3826a1514d06feac88b',
	'tone.mp3': '3547d2e10aec4f4db81af669edef79637a348c96a89f0ed9d9a99cca0e312b24',
	'tone.ogg': '350cf0cd9e0db2d3796435545e10f76e05cef6c96c02cba7d0833dd304d318e0',
	'tone.wav': '89182a7819fd081a3a66165c9d6a2ce86b6a6e4c87cb5bc4e38b5214b6f304bb',
	'doc.pdf': '1aa496df6a7fc8cc9ad3e395d13eadecb0b1768dafd4559945c7098f10bdee88',
	'archive.zip': 'dcc6dd446f8dc072b7a718a5d5dfe9fe7a8d9bdf59447cab051ccf794db29572',
	'note.xml': '8992e44e474c473e415aec5e6192802f02287e8a6619670e2ac004ae7c9e7bd9',
	'broken-ihdr.png': '3ac06b0ec2117b7a1012420b5f9df647324bc5c79f894116b2a6b90ed7bbaa3e',
	'flat.png': '954044234e9de4cf78268fe448076ac6d5770ed6eb2a7c3a700c13b3ae9a22ea',
};

test('the corpus lists every file of its directory exactly once', async () => {
	const files = corpus.map(entry => entry.file);
	assert.equal(new Set(files).size, files.length, 'a file is listed twice');
	assert.deepEqual([...files].sort(), (await readdir(corpusDir)).sort());
	assert.equal(new Set(corpus.map(entry => entry.name)).size, corpus.length, 'two entries share an upload name');
});

test('each corpus entry names a plain file and a media type', () => {
	for (const entry of corpus) {
		assert.deepEqual(Object.keys(entry).sort(), ['declaredType', 'file', 'name'], entry.file);
		assert.match(entry.file, /^[a-z0-9-]+\.[a-z0-9]+$/, entry.file);
		assert.match(entry.name, /^[a-z0-9-]+\.[a-z0-9]+$/, entry.file);
		assert.match(entry.declaredType, /^(image|video|audio|application)\/[a-z0-9.+-]+$/, entry.file);
	}
	assert.ok(Object.isFrozen(corpus) && corpus.every(Object.isFrozen));
});

test('the corpus bytes are pinned', async () => {
	const actual = {};
	for (const { file } of corpus) actual[file] = sha256(await read(file));
	assert.deepEqual(actual, digests);
});

test('no two corpus files have the same bytes', () => {
	// Uploads of the same bytes by one user return the first drive file.
	assert.equal(new Set(Object.values(digests)).size, Object.keys(digests).length);
});

test('the corpus stays small', async () => {
	let total = 0;
	for (const { file } of corpus) {
		const { length } = await read(file);
		assert.ok(length > 0 && length <= 20 * 1024, `${file} is ${length} bytes`);
		total += length;
	}
	assert.ok(total <= 100 * 1024, `the corpus is ${total} bytes`);
});

test('container facts of the corpus images that imageFacts reads', async () => {
	assert.deepEqual(imageFacts(await read('static.webp')), {
		format: 'webp', width: 32, height: 32, alpha: false, chunks: ['VP8L'], exif: noExif, icc: false, xmp: false,
	});
	assert.deepEqual(imageFacts(await read('animated.webp')), {
		format: 'webp', width: 16, height: 16, alpha: false, chunks: ['VP8X', 'ANIM', 'ANMF', 'ANMF'], exif: noExif, icc: false, xmp: false,
	});
	assert.deepEqual(imageFacts(await read('flat.png')), {
		format: 'png', width: 64, height: 64, alpha: false, chunks: ['IHDR', 'pHYs', 'IEND'], exif: noExif, icc: false, xmp: false,
	});
	// imageFacts does not check CRCs, so the broken header is still read.
	assert.deepEqual(imageFacts(await read('broken-ihdr.png')), {
		format: 'png', width: 16, height: 16, alpha: false, chunks: ['IHDR', 'pHYs', 'IEND'], exif: noExif, icc: false, xmp: false,
	});
});

test('broken-ihdr.png has a well-formed IHDR whose CRC does not match', async () => {
	const bytes = await read('broken-ihdr.png');
	assert.equal(bytes.readUInt32BE(8), 13);
	assert.equal(bytes.toString('latin1', 12, 16), 'IHDR');
	assert.notEqual(crc32(bytes.subarray(12, 29)), bytes.readUInt32BE(29));
	assert.throws(() => decodePng(bytes), /Unsupported PNG: bad CRC in IHDR/);
});

test('flat.png has a single color', async () => {
	const { width, height, rgba } = decodePng(await read('flat.png'));
	assert.equal(width * height, 64 * 64);
	const first = rgba.subarray(0, 4).join();
	for (let i = 4; i < rgba.length; i += 4) assert.equal(rgba.subarray(i, i + 4).join(), first, `pixel ${i / 4}`);
});
