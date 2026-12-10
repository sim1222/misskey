import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { crc32 } from '../regression/crc32.mjs';
import { imageFacts } from '../regression/image-facts.mjs';
import { withChunk, withTextChunk } from '../regression/png-text.mjs';

const resource = name => readFile(new URL(`../../packages/backend/test/resources/${name}`, import.meta.url));
const fixture = name => readFile(new URL(`../regression/fixtures/images/${name}`, import.meta.url));
const noExif = { present: false, orientation: null, gps: false };

function pngChunk(type, data = Buffer.alloc(0)) {
	const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(body));
	return Buffer.concat([length, body, crc]);
}

function minimalPng({ width = 3, height = 2, colorType = 2 } = {}) {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8;
	header[9] = colorType;
	return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', header), pngChunk('IDAT', Buffer.from([1, 2, 3])), pngChunk('IEND')]);
}

// A TIFF structure with an IFD0 holding Orientation and, optionally, a GPS IFD pointer.
function tiff({ little = false, orientation, gps = false, prefix = false }) {
	const entries = [];
	if (orientation !== undefined) entries.push({ tag: 0x0112, type: 3, value: orientation });
	if (gps) entries.push({ tag: 0x8825, type: 4, value: 0 });
	const ifdLength = 2 + entries.length * 12 + 4;
	const gpsOffset = 8 + ifdLength;
	const out = Buffer.alloc(gpsOffset + (gps ? 6 : 0));
	const u16 = (value, offset) => little ? out.writeUInt16LE(value, offset) : out.writeUInt16BE(value, offset);
	const u32 = (value, offset) => little ? out.writeUInt32LE(value, offset) : out.writeUInt32BE(value, offset);
	out.write(little ? 'II' : 'MM', 0, 'latin1');
	u16(42, 2);
	u32(8, 4);
	u16(entries.length, 8);
	entries.forEach(({ tag, type, value }, i) => {
		const entry = 10 + i * 12;
		u16(tag, entry);
		u16(type, entry + 2);
		u32(1, entry + 4);
		if (type === 3) u16(value, entry + 8);
		else u32(gpsOffset, entry + 8);
	});
	return prefix ? Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), out]) : out;
}

const jpegSegment = (marker, data) => {
	const header = Buffer.from([0xff, marker, 0, 0]);
	header.writeUInt16BE(data.length + 2, 2);
	return Buffer.concat([header, data]);
};

function sof0(width, height) {
	const data = Buffer.from([8, 0, 0, 0, 0, 1, 1, 0x11, 0]);
	data.writeUInt16BE(height, 1);
	data.writeUInt16BE(width, 3);
	return jpegSegment(0xc0, data);
}

const webpChunk = (type, data) => {
	const header = Buffer.alloc(8);
	header.write(type, 0, 'latin1');
	header.writeUInt32LE(data.length, 4);
	return Buffer.concat([header, data, Buffer.alloc(data.length & 1)]);
};

function webp(...chunks) {
	const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...chunks]);
	const header = Buffer.from('RIFF\0\0\0\0', 'latin1');
	header.writeUInt32LE(body.length, 4);
	return Buffer.concat([header, body]);
}

function vp8(width, height) {
	const data = Buffer.from([0x30, 0x01, 0x00, 0x9d, 0x01, 0x2a, 0, 0, 0, 0, 0]);
	// The upper two bits hold the scale and are not part of the dimension.
	data.writeUInt16LE(width | 0x4000, 6);
	data.writeUInt16LE(height | 0x8000, 8);
	return webpChunk('VP8 ', data);
}

test('PNG resources report their header, alpha source and chunks', async () => {
	assert.deepEqual(imageFacts(await resource('with-alpha.png')), {
		format: 'png', width: 256, height: 256, alpha: true, chunks: ['IHDR', 'PLTE', 'tRNS', 'IEND'], exif: noExif, icc: false, xmp: false,
	});
	assert.deepEqual(imageFacts(await resource('Lenna.png')), {
		format: 'png', width: 512, height: 512, alpha: false, chunks: ['IHDR', 'sRGB', 'IEND'], exif: noExif, icc: false, xmp: false,
	});
	assert.deepEqual(imageFacts(await resource('anime.png')), {
		format: 'png', width: 256, height: 256, alpha: true, chunks: ['IHDR', 'acTL', 'PLTE', 'tRNS', 'fcTL', 'fcTL', 'fdAT', 'tEXt', 'IEND'], exif: noExif, icc: false, xmp: false,
	});
});

test('JPEG resources report SOF dimensions, Exif Orientation and the ICC profile', async () => {
	assert.deepEqual(imageFacts(await resource('Lenna.jpg')), {
		format: 'jpeg', width: 512, height: 512, alpha: false,
		segments: ['APP0', 'APP2', 'DQT', 'DQT', 'SOF0', 'DHT', 'DHT', 'DHT', 'DHT', 'SOS'],
		exif: noExif, icc: true, xmp: false,
	});
	assert.deepEqual(imageFacts(await resource('rotate.jpg')), {
		format: 'jpeg', width: 512, height: 256, alpha: false,
		segments: ['APP0', 'APP1', 'DQT', 'DQT', 'SOF0', 'DHT', 'DHT', 'DHT', 'DHT', 'SOS'],
		exif: { present: true, orientation: 8, gps: false }, icc: false, xmp: false,
	});
});

test('GIF resource reports the logical screen and the transparent color of a later GCE', async () => {
	assert.deepEqual(imageFacts(await resource('anime.gif')), {
		format: 'gif', width: 256, height: 256, alpha: true, exif: noExif, icc: false, xmp: false,
	});
});

test('withChunk inserts a framed chunk before IEND and withTextChunk keeps its bytes', () => {
	const png = minimalPng();
	assert.deepEqual(pngChunk('IEND'), Buffer.from('0000000049454e44ae426082', 'hex'));
	const data = Buffer.from([0, 1, 2]);
	assert.deepEqual(withChunk(png, 'zzZz', data), Buffer.concat([png.subarray(0, -12), pngChunk('zzZz', data), png.subarray(-12)]));
	assert.deepEqual(withTextChunk(png, 'é1'), Buffer.concat([png.subarray(0, -12), pngChunk('tEXt', Buffer.from('Comment\0é1', 'latin1')), png.subarray(-12)]));
	assert.throws(() => withChunk(png, 'eXI', data), /Invalid PNG chunk type/);
	assert.throws(() => withChunk(png.subarray(0, -1), 'eXIf', data), /IEND/);
});

test('PNG eXIf, iCCP and iTXt XMP chunks are reported', () => {
	let png = withChunk(minimalPng({ colorType: 6 }), 'eXIf', tiff({ orientation: 6, gps: true }));
	png = withChunk(png, 'iCCP', Buffer.from('profile\0\0', 'latin1'));
	png = withChunk(png, 'iTXt', Buffer.from('XML:com.adobe.xmp\0\0\0\0\0<x:xmpmeta/>', 'latin1'));
	assert.deepEqual(imageFacts(png), {
		format: 'png', width: 3, height: 2, alpha: true, chunks: ['IHDR', 'eXIf', 'iCCP', 'iTXt', 'IEND'],
		exif: { present: true, orientation: 6, gps: true }, icc: true, xmp: true,
	});
	const other = withChunk(minimalPng({ colorType: 4 }), 'iTXt', Buffer.from('Comment\0\0\0\0\0XML:com.adobe.xmp', 'latin1'));
	assert.deepEqual(imageFacts(other), { format: 'png', width: 3, height: 2, alpha: true, chunks: ['IHDR', 'iTXt', 'IEND'], exif: noExif, icc: false, xmp: false });
	assert.equal(imageFacts(withChunk(minimalPng(), 'eXIf', tiff({ little: true }))).exif.orientation, null);
	assert.throws(() => imageFacts(withChunk(minimalPng(), 'eXIf', Buffer.from('XX\0*\0\0\0\x08', 'latin1'))), /TIFF byte order/);
});

test('synthetic JPEG reports little-endian Exif with GPS, XMP and fill bytes before markers', () => {
	const jpeg = Buffer.concat([
		Buffer.from([0xff, 0xd8]),
		jpegSegment(0xe1, tiff({ little: true, orientation: 6, gps: true, prefix: true })),
		jpegSegment(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta/>', 'latin1')),
		jpegSegment(0xfe, Buffer.from('comment', 'latin1')),
		Buffer.from([0xff, 0xff]),
		sof0(40, 30),
		jpegSegment(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])),
		Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd9]),
	]);
	assert.deepEqual(imageFacts(jpeg), {
		format: 'jpeg', width: 40, height: 30, alpha: false, segments: ['APP1', 'APP1', 'COM', 'SOF0', 'SOS'],
		exif: { present: true, orientation: 6, gps: true }, icc: false, xmp: true,
	});
	const progressive = Buffer.concat([Buffer.from([0xff, 0xd8]), jpegSegment(0xc4, Buffer.alloc(3)), jpegSegment(0xc2, sof0(7, 5).subarray(4)), jpegSegment(0xda, Buffer.alloc(6))]);
	assert.deepEqual(imageFacts(progressive), { format: 'jpeg', width: 7, height: 5, alpha: false, segments: ['DHT', 'SOF2', 'SOS'], exif: noExif, icc: false, xmp: false });
	assert.throws(() => imageFacts(Buffer.concat([Buffer.from([0xff, 0xd8]), jpegSegment(0xda, Buffer.alloc(6))])), /no SOF/);
});

test('simple WebP reports VP8 and VP8L dimensions and the VP8L alpha bit', () => {
	assert.deepEqual(imageFacts(webp(vp8(300, 200))), { format: 'webp', width: 300, height: 200, alpha: false, chunks: ['VP8 '], exif: noExif, icc: false, xmp: false });
	const lossless = (width, height, alpha) => {
		const data = Buffer.alloc(5);
		data[0] = 0x2f;
		data.writeUInt32LE(((width - 1) | ((height - 1) << 14) | (alpha ? 1 << 28 : 0)) >>> 0, 1);
		return webp(webpChunk('VP8L', data));
	};
	assert.deepEqual(imageFacts(lossless(16384, 3, true)), { format: 'webp', width: 16384, height: 3, alpha: true, chunks: ['VP8L'], exif: noExif, icc: false, xmp: false });
	assert.equal(imageFacts(lossless(5, 5, false)).alpha, false);
});

test('extended WebP reports the canvas, alpha flag and padded metadata chunks', () => {
	const header = Buffer.alloc(10);
	header[0] = 0x10 | 0x20 | 0x08 | 0x04;
	header.writeUIntLE(20000 - 1, 4, 3);
	header.writeUIntLE(10 - 1, 7, 3);
	const image = webp(
		webpChunk('VP8X', header),
		webpChunk('ICCP', Buffer.from('abc', 'latin1')),
		webpChunk('ALPH', Buffer.alloc(1)),
		vp8(1, 1),
		webpChunk('EXIF', tiff({ orientation: 3, gps: true })),
		webpChunk('XMP ', Buffer.from('<x/>!', 'latin1')),
	);
	assert.deepEqual(imageFacts(image), {
		format: 'webp', width: 20000, height: 10, alpha: true, chunks: ['VP8X', 'ICCP', 'ALPH', 'VP8 ', 'EXIF', 'XMP '],
		exif: { present: true, orientation: 3, gps: true }, icc: true, xmp: true,
	});
	const prefixed = webp(webpChunk('VP8X', Buffer.alloc(10)), vp8(1, 1), webpChunk('EXIF', tiff({ little: true, orientation: 6, prefix: true })));
	assert.deepEqual(imageFacts(prefixed), {
		format: 'webp', width: 1, height: 1, alpha: false, chunks: ['VP8X', 'VP8 ', 'EXIF'], exif: { present: true, orientation: 6, gps: false }, icc: false, xmp: false,
	});
});

test('synthetic GIF reports alpha only for a transparent color and finds XMP', () => {
	const image = (version, ...blocks) => Buffer.concat([Buffer.from(version, 'latin1'), Buffer.from([3, 0, 2, 0, 0, 0, 0]), ...blocks, Buffer.from([0x3b])]);
	const frame = Buffer.from([0x2c, 0, 0, 0, 0, 3, 0, 2, 0, 0, 2, 2, 0x4c, 0x01, 0]);
	assert.deepEqual(imageFacts(image('GIF87a', frame)), { format: 'gif', width: 3, height: 2, alpha: false, exif: noExif, icc: false, xmp: false });
	const opaque = Buffer.from([0x21, 0xf9, 4, 0x04, 0, 0, 0, 0]);
	const xmp = Buffer.concat([Buffer.from([0x21, 0xff, 11]), Buffer.from('XMP DataXMP', 'latin1'), Buffer.from([3, 0x3c, 0x78, 0x2f, 0])]);
	assert.deepEqual(imageFacts(image('GIF89a', xmp, opaque, frame)), { format: 'gif', width: 3, height: 2, alpha: false, exif: noExif, icc: false, xmp: true });
	const transparent = Buffer.from([0x21, 0xf9, 4, 0x01, 0, 0, 0, 0]);
	assert.equal(imageFacts(image('GIF89a', opaque, frame, transparent, frame)).alpha, true);
});

test('unsupported, truncated and malformed containers throw instead of guessing', async () => {
	assert.throws(() => imageFacts(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), /Unsupported image container/);
	assert.throws(() => imageFacts(Buffer.alloc(0)), /Unsupported image container/);
	for (const [name, length] of [['with-alpha.png', 40], ['Lenna.jpg', 100], ['rotate.jpg', 60], ['anime.gif', 30]]) {
		const bytes = await resource(name);
		assert.throws(() => imageFacts(bytes.subarray(0, length)), /Truncated/, name);
	}
	assert.throws(() => imageFacts(webp(vp8(2, 2)).subarray(0, 24)), /Truncated/);
	assert.throws(() => imageFacts(webp(webpChunk('VP8 ', Buffer.alloc(10)))), /VP8 start code/);
	assert.throws(() => imageFacts(Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0, 0, 0x00])), /Invalid GIF block/);
});

test('a Uint8Array view is read like a Buffer', async () => {
	const bytes = await resource('rotate.jpg');
	const padded = new Uint8Array(bytes.length + 4);
	padded.set(bytes, 4);
	assert.deepEqual(imageFacts(padded.subarray(4)), imageFacts(bytes));
});

test('committed image fixtures keep their bytes and container facts', async () => {
	const expected = {
		'quadrants.png': ['726666efe438651949f80bdf1d5050865880fcff53b9a5073c835b37a8ce37cf', {
			format: 'png', width: 64, height: 64, alpha: false, chunks: ['IHDR', 'pHYs', 'IEND'], exif: noExif, icc: false, xmp: false,
		}],
		'quadrants-orient6-gps.jpg': ['9a692ae85815facc28d1635bd4c888b2a359bc71663f9711677e01f93a9cc570', {
			format: 'jpeg', width: 64, height: 64, alpha: false,
			segments: ['APP1', 'DQT', 'DQT', 'SOF0', 'DHT', 'DHT', 'DHT', 'DHT', 'SOS'],
			exif: { present: true, orientation: 6, gps: true }, icc: false, xmp: false,
		}],
		'exif-chunk.png': ['0820551dd8e47b1819ef068561c7e025740b532a134335e2dc9994e53da9c858', {
			format: 'png', width: 64, height: 64, alpha: false, chunks: ['IHDR', 'pHYs', 'eXIf', 'IEND'],
			exif: { present: true, orientation: 1, gps: false }, icc: false, xmp: false,
		}],
		'wide-2049.png': ['8f1e174d9f75934a96bb1e756c3d156eee980d2a3d8ea0ffa5f5ac2e89b85ea9', {
			format: 'png', width: 2049, height: 32, alpha: false, chunks: ['IHDR', 'pHYs', 'IEND'], exif: noExif, icc: false, xmp: false,
		}],
		'static.webp': ['1950026e2118da6a0a7aeb6be1e76ea704b08fccd910600fe6523efeddff2810', {
			format: 'webp', width: 64, height: 64, alpha: false, chunks: ['VP8L'], exif: noExif, icc: false, xmp: false,
		}],
	};
	for (const [name, [digest, facts]] of Object.entries(expected)) {
		const bytes = await fixture(name);
		assert.equal(createHash('sha256').update(bytes).digest('hex'), digest, name);
		assert.deepEqual(imageFacts(bytes), facts, name);
	}
});

test('exif-chunk.png is quadrants.png with a little-endian eXIf chunk before IDAT holding only Orientation 1', async () => {
	const base = await fixture('quadrants.png');
	const idat = base.indexOf(Buffer.from('IDAT', 'latin1')) - 4;
	const expected = Buffer.concat([base.subarray(0, idat), pngChunk('eXIf', tiff({ little: true, orientation: 1 })), base.subarray(idat)]);
	assert.deepEqual(await fixture('exif-chunk.png'), expected);
});
