// Reads PNG, JPEG, WebP and GIF containers and returns their format, dimensions,
// alpha, metadata presence and Exif Orientation. Pixels are never decoded, so the
// facts do not depend on an image library or codec version.

/**
 * @typedef {{ present: boolean, orientation: number | null, gps: boolean }} ExifFacts
 * @typedef {{
 *   format: 'png' | 'jpeg' | 'webp' | 'gif',
 *   width: number,
 *   height: number,
 *   alpha: boolean,
 *   chunks?: string[],
 *   segments?: string[],
 *   exif: ExifFacts,
 *   icc: boolean,
 *   xmp: boolean,
 * }} ImageFacts
 */

const noExif = () => ({ present: false, orientation: null, gps: false });
const exifHeader = Buffer.from('Exif\0\0', 'latin1');
const startsWith = (data, prefix) => data.length >= prefix.length && data.subarray(0, prefix.length).equals(prefix);

function need(bytes, end, what) {
	if (end > bytes.length) throw new Error(`Truncated ${what}`);
}

/**
 * Container facts of an image.
 * PNG lists its chunk types except IDAT, WebP its chunk FourCCs and JPEG its marker
 * names up to the first SOS; GIF lists neither.
 * @param {Uint8Array} bytes
 * @returns {ImageFacts}
 * @throws {Error} for an unsupported or truncated container
 */
export function imageFacts(bytes) {
	const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return pngFacts(b);
	if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return jpegFacts(b);
	if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return webpFacts(b);
	if (b.length >= 6 && ['GIF87a', 'GIF89a'].includes(b.toString('latin1', 0, 6))) return gifFacts(b);
	throw new Error('Unsupported image container');
}

/**
 * Orientation (tag 0x0112) and whether a GPS IFD pointer (tag 0x8825) is present
 * in IFD0 of a TIFF structure, optionally prefixed with `Exif\0\0`.
 * @param {Buffer} data
 * @returns {ExifFacts}
 */
function tiffFacts(data) {
	const tiff = startsWith(data, exifHeader) ? data.subarray(6) : data;
	need(tiff, 8, 'TIFF header');
	const order = tiff.toString('latin1', 0, 2);
	if (order !== 'II' && order !== 'MM') throw new Error('Invalid TIFF byte order');
	const little = order === 'II';
	const u16 = offset => little ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset);
	const u32 = offset => little ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset);
	if (u16(2) !== 42) throw new Error('Invalid TIFF magic');
	const ifd = u32(4);
	need(tiff, ifd + 2, 'TIFF IFD0');
	const count = u16(ifd);
	need(tiff, ifd + 2 + count * 12, 'TIFF IFD0 entries');
	let orientation = null;
	let gps = false;
	for (let i = 0; i < count; i++) {
		const entry = ifd + 2 + i * 12;
		const tag = u16(entry);
		// Orientation is a single SHORT stored inline in the value field.
		if (tag === 0x0112 && u16(entry + 2) === 3 && u32(entry + 4) >= 1) orientation = u16(entry + 8);
		if (tag === 0x8825) gps = true;
	}
	return { present: true, orientation, gps };
}

const xmpKeyword = Buffer.from('XML:com.adobe.xmp\0', 'latin1');

function pngFacts(b) {
	const chunks = [];
	let header;
	let exif = noExif();
	let transparency = false;
	let icc = false;
	let xmp = false;
	let offset = 8;
	while (offset < b.length) {
		need(b, offset + 8, 'PNG chunk header');
		const length = b.readUInt32BE(offset);
		const type = b.toString('latin1', offset + 4, offset + 8);
		const start = offset + 8;
		need(b, start + length + 4, `PNG ${type} chunk`);
		const data = b.subarray(start, start + length);
		if (chunks.length === 0 && type !== 'IHDR') throw new Error('PNG does not start with IHDR');
		if (type !== 'IDAT') chunks.push(type);
		if (type === 'IHDR') {
			need(data, 13, 'PNG IHDR');
			header = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), colorType: data[9] };
		}
		if (type === 'tRNS') transparency = true;
		if (type === 'eXIf') exif = tiffFacts(data);
		if (type === 'iCCP') icc = true;
		if (type === 'iTXt' && startsWith(data, xmpKeyword)) xmp = true;
		offset = start + length + 4;
		if (type === 'IEND') break;
	}
	if (!header) throw new Error('Truncated PNG IHDR');
	const alpha = header.colorType === 4 || header.colorType === 6 || transparency;
	return { format: 'png', width: header.width, height: header.height, alpha, chunks, exif, icc, xmp };
}

const jpegMarkerNames = { 0xc4: 'DHT', 0xc8: 'JPG', 0xcc: 'DAC', 0xd8: 'SOI', 0xd9: 'EOI', 0xda: 'SOS', 0xdb: 'DQT', 0xdc: 'DNL', 0xdd: 'DRI', 0xde: 'DHP', 0xdf: 'EXP', 0xfe: 'COM', 0x01: 'TEM' };
const isSof = marker => marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);

function jpegMarkerName(marker) {
	if (isSof(marker)) return `SOF${marker - 0xc0}`;
	if (marker >= 0xe0 && marker <= 0xef) return `APP${marker - 0xe0}`;
	if (marker >= 0xd0 && marker <= 0xd7) return `RST${marker - 0xd0}`;
	return jpegMarkerNames[marker] ?? `0x${marker.toString(16).padStart(2, '0')}`;
}

const xmpSignatures = ['http://ns.adobe.com/xap/1.0/\0', 'http://ns.adobe.com/xmp/extension/\0'].map(s => Buffer.from(s, 'latin1'));
const iccSignature = Buffer.from('ICC_PROFILE\0', 'latin1');

function jpegFacts(b) {
	const segments = [];
	let size;
	let exif = noExif();
	let icc = false;
	let xmp = false;
	let offset = 2;
	for (;;) {
		need(b, offset + 2, 'JPEG marker');
		if (b[offset] !== 0xff) throw new Error(`Invalid JPEG marker at ${offset}`);
		// Any number of 0xFF fill bytes may precede a marker.
		while (b[offset + 1] === 0xff) {
			offset++;
			need(b, offset + 2, 'JPEG marker');
		}
		const marker = b[offset + 1];
		segments.push(jpegMarkerName(marker));
		offset += 2;
		if (marker === 0xd9 || marker === 0xda) break;
		if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) continue;
		need(b, offset + 2, 'JPEG segment length');
		const length = b.readUInt16BE(offset);
		if (length < 2) throw new Error(`Invalid JPEG segment length at ${offset}`);
		need(b, offset + length, `JPEG ${jpegMarkerName(marker)} segment`);
		const data = b.subarray(offset + 2, offset + length);
		if (isSof(marker) && size === undefined) {
			need(data, 5, 'JPEG SOF');
			size = { height: data.readUInt16BE(1), width: data.readUInt16BE(3) };
		}
		if (marker === 0xe1 && startsWith(data, exifHeader)) exif = tiffFacts(data);
		if (marker === 0xe1 && xmpSignatures.some(signature => startsWith(data, signature))) xmp = true;
		if (marker === 0xe2 && startsWith(data, iccSignature)) icc = true;
		offset += length;
	}
	if (!size) throw new Error('JPEG has no SOF segment before SOS');
	return { format: 'jpeg', width: size.width, height: size.height, alpha: false, segments, exif, icc, xmp };
}

function webpFacts(b) {
	const chunks = [];
	let size;
	let alpha = false;
	let extended = false;
	let exif = noExif();
	let icc = false;
	let xmp = false;
	const end = Math.min(b.length, 8 + b.readUInt32LE(4));
	let offset = 12;
	while (offset < end) {
		need(b, offset + 8, 'WebP chunk header');
		const type = b.toString('latin1', offset, offset + 4);
		const length = b.readUInt32LE(offset + 4);
		const start = offset + 8;
		need(b, start + length, `WebP ${type} chunk`);
		const data = b.subarray(start, start + length);
		chunks.push(type);
		if (type === 'VP8X') {
			need(data, 10, 'WebP VP8X chunk');
			extended = true;
			alpha = (data[0] & 0x10) !== 0;
			size = { width: data.readUIntLE(4, 3) + 1, height: data.readUIntLE(7, 3) + 1 };
		}
		if (type === 'VP8 ' && !extended) {
			need(data, 10, 'WebP VP8 frame header');
			if (data[3] !== 0x9d || data[4] !== 0x01 || data[5] !== 0x2a) throw new Error('Invalid WebP VP8 start code');
			size = { width: data.readUInt16LE(6) & 0x3fff, height: data.readUInt16LE(8) & 0x3fff };
		}
		if (type === 'VP8L' && !extended) {
			need(data, 5, 'WebP VP8L header');
			if (data[0] !== 0x2f) throw new Error('Invalid WebP VP8L signature');
			const bits = data.readUInt32LE(1);
			size = { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
			alpha = ((bits >>> 28) & 1) === 1;
		}
		if (type === 'EXIF') exif = tiffFacts(data);
		if (type === 'ICCP') icc = true;
		if (type === 'XMP ') xmp = true;
		// Chunks are padded to an even length.
		offset = start + length + (length & 1);
	}
	if (!size) throw new Error('WebP has no VP8, VP8L or VP8X chunk');
	return { format: 'webp', width: size.width, height: size.height, alpha, chunks, exif, icc, xmp };
}

function gifFacts(b) {
	need(b, 13, 'GIF logical screen descriptor');
	const width = b.readUInt16LE(6);
	const height = b.readUInt16LE(8);
	const colorTable = flags => (flags & 0x80) ? 3 * 2 ** ((flags & 0x07) + 1) : 0;
	let alpha = false;
	let icc = false;
	let xmp = false;
	const skipSubBlocks = offset => {
		for (;;) {
			need(b, offset + 1, 'GIF data sub-block');
			const length = b[offset];
			offset += 1 + length;
			if (length === 0) return offset;
		}
	};
	let offset = 13 + colorTable(b[10]);
	for (;;) {
		need(b, offset + 1, 'GIF block');
		const introducer = b[offset];
		if (introducer === 0x3b) break;
		if (introducer === 0x21) {
			need(b, offset + 2, 'GIF extension');
			const label = b[offset + 1];
			if (label === 0xf9) {
				need(b, offset + 4, 'GIF graphic control extension');
				if ((b[offset + 3] & 0x01) !== 0) alpha = true;
			}
			if (label === 0xff) {
				need(b, offset + 14, 'GIF application extension');
				const application = b.toString('latin1', offset + 3, offset + 14);
				if (application === 'ICCRGBG1012') icc = true;
				if (application === 'XMP DataXMP') xmp = true;
			}
			offset = skipSubBlocks(offset + 2);
		} else if (introducer === 0x2c) {
			need(b, offset + 10, 'GIF image descriptor');
			// Skip the local color table and the LZW minimum code size before the data.
			offset = skipSubBlocks(offset + 10 + colorTable(b[offset + 9]) + 1);
		} else {
			throw new Error(`Invalid GIF block 0x${introducer.toString(16)} at ${offset}`);
		}
	}
	return { format: 'gif', width, height, alpha, exif: noExif(), icc, xmp };
}
