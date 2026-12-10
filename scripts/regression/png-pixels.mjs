import { inflateSync } from 'node:zlib';
import { crc32 } from './crc32.mjs';

const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Samples per pixel of each supported color type (bit depth 8 only). */
const channels = { 0: 1, 2: 3, 4: 2, 6: 4 };
const knownCriticalChunks = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND']);
// Larger images are never produced by the observations; refusing them keeps a bad header from allocating gigabytes.
const maxPixels = 1 << 26;
const gridAlphabet = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

function unsupported(reason, cause) {
	return new Error(`Unsupported PNG: ${reason}`, cause ? { cause } : undefined);
}

function readChunks(bytes) {
	if (bytes.length < signature.length || !bytes.subarray(0, signature.length).equals(signature)) throw unsupported('not a PNG signature');
	const chunks = [];
	let offset = signature.length;
	for (;;) {
		if (offset + 12 > bytes.length) throw unsupported('truncated before IEND');
		const length = bytes.readUInt32BE(offset);
		const end = offset + 12 + length;
		if (length > 0x7fffffff || end > bytes.length) throw unsupported('truncated chunk');
		const typeAndData = bytes.subarray(offset + 4, offset + 8 + length);
		const type = typeAndData.subarray(0, 4).toString('latin1');
		if (!/^[A-Za-z]{4}$/.test(type)) throw unsupported(`invalid chunk type ${JSON.stringify(type)}`);
		if (crc32(typeAndData) !== bytes.readUInt32BE(offset + 8 + length)) throw unsupported(`bad CRC in ${type}`);
		chunks.push({ type, data: typeAndData.subarray(4) });
		offset = end;
		if (type === 'IEND') return chunks;
	}
}

function readHeader(chunks) {
	const [first] = chunks;
	if (first.type !== 'IHDR' || first.data.length !== 13) throw unsupported('missing or malformed IHDR');
	const data = first.data;
	const header = {
		width: data.readUInt32BE(0),
		height: data.readUInt32BE(4),
		bitDepth: data[8],
		colorType: data[9],
		compression: data[10],
		filterMethod: data[11],
		interlace: data[12],
	};
	if (header.width === 0 || header.height === 0) throw unsupported('empty image');
	if (header.colorType === 3) throw unsupported('palette color type 3');
	if (!(header.colorType in channels)) throw unsupported(`color type ${header.colorType}`);
	if (header.bitDepth !== 8) throw unsupported(`bit depth ${header.bitDepth}`);
	if (header.compression !== 0 || header.filterMethod !== 0) throw unsupported('unknown compression or filter method');
	if (header.interlace !== 0) throw unsupported(`interlace method ${header.interlace} (Adam7)`);
	if (header.width * header.height > maxPixels) throw unsupported(`${header.width}x${header.height} is too large`);
	return header;
}

function paeth(a, b, c) {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	if (pa <= pb && pa <= pc) return a;
	return pb <= pc ? b : c;
}

/** Reverses the per-scanline filters, returning `height * stride` raw samples. */
function unfilter(data, height, stride, bpp) {
	if (data.length !== height * (stride + 1)) throw unsupported(`image data is ${data.length} bytes, expected ${height * (stride + 1)}`);
	const raw = new Uint8Array(height * stride);
	for (let y = 0; y < height; y++) {
		const filter = data[y * (stride + 1)];
		const line = data.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
		const row = y * stride;
		const previous = row - stride;
		for (let x = 0; x < stride; x++) {
			const a = x >= bpp ? raw[row + x - bpp] : 0;
			const b = y > 0 ? raw[previous + x] : 0;
			const c = x >= bpp && y > 0 ? raw[previous + x - bpp] : 0;
			let predictor;
			switch (filter) {
				case 0: predictor = 0; break;
				case 1: predictor = a; break;
				case 2: predictor = b; break;
				case 3: predictor = (a + b) >> 1; break;
				case 4: predictor = paeth(a, b, c); break;
				default: throw unsupported(`filter type ${filter} on row ${y}`);
			}
			raw[row + x] = (line[x] + predictor) & 0xff;
		}
	}
	return raw;
}

/** The tRNS color key of a grayscale or RGB image, as 8-bit samples, or null. */
function transparentKey(chunks, colorType) {
	const trns = chunks.find(chunk => chunk.type === 'tRNS');
	if (!trns) return null;
	if (colorType === 4 || colorType === 6) throw unsupported('tRNS with an alpha channel');
	const samples = colorType === 0 ? 1 : 3;
	if (trns.data.length !== samples * 2) throw unsupported('malformed tRNS');
	return Array.from({ length: samples }, (_, i) => trns.data.readUInt16BE(i * 2));
}

/**
 * Decodes an 8-bit, non-interlaced PNG of color type 0 (gray), 2 (RGB),
 * 4 (gray + alpha) or 6 (RGBA) into RGBA samples, row by row.
 *
 * Samples are returned as stored: gamma, color profiles and other ancillary
 * chunks are ignored, except tRNS, whose color key becomes alpha 0. Any other
 * format (palette, 16-bit, Adam7) and any truncated or corrupt input throws an
 * `Error` whose message starts with `Unsupported PNG`.
 * @param {Uint8Array} bytes
 * @returns {{ width: number, height: number, rgba: Uint8Array }}
 */
export function decodePng(bytes) {
	const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const chunks = readChunks(buffer);
	const { width, height, colorType } = readHeader(chunks);
	const unknown = chunks.find(chunk => /^[A-Z]/.test(chunk.type) && !knownCriticalChunks.has(chunk.type));
	if (unknown) throw unsupported(`unknown critical chunk ${unknown.type}`);
	const idat = chunks.filter(chunk => chunk.type === 'IDAT');
	if (idat.length === 0) throw unsupported('no IDAT');
	let data;
	try {
		data = inflateSync(Buffer.concat(idat.map(chunk => chunk.data)));
	} catch (error) {
		throw unsupported('corrupt image data', error);
	}
	const bpp = channels[colorType];
	const raw = unfilter(data, height, width * bpp, bpp);
	const key = transparentKey(chunks, colorType);
	const rgba = new Uint8Array(width * height * 4);
	for (let i = 0; i < width * height; i++) {
		const s = raw.subarray(i * bpp, (i + 1) * bpp);
		const [r, g, b, a] = colorType === 0 ? [s[0], s[0], s[0], 255]
			: colorType === 2 ? [s[0], s[1], s[2], 255]
			: colorType === 4 ? [s[0], s[0], s[0], s[1]]
			: [s[0], s[1], s[2], s[3]];
		const keyed = key !== null && key.every((value, k) => value === s[k]);
		rgba.set([r, g, b, keyed ? 0 : a], i * 4);
	}
	return { width, height, rgba };
}

/**
 * The fraction of pixels with alpha > 0, rounded down to a multiple of `step`
 * (for example 0.3 with the default step). `1 / step` must be an integer.
 * @param {{ width: number, height: number, rgba: Uint8Array }} image
 * @param {number} [step]
 * @returns {number}
 */
export function alphaCoverage(image, step = 0.1) {
	const steps = Math.round(1 / step);
	if (!(step > 0 && step <= 1) || Math.abs(steps * step - 1) > 1e-9) throw new Error(`alphaCoverage step must divide 1, got ${step}`);
	const total = image.width * image.height;
	let covered = 0;
	for (let i = 3; i < image.rgba.length; i += 4) if (image.rgba[i] > 0) covered++;
	return Math.floor(covered * steps / total) / steps;
}

/**
 * Samples the center pixel of each cell of an `n` × `n` grid laid over the
 * image, leaving `margin` pixels out on every side. `palette` lists the
 * sampled colors as `rrggbbaa` hex in order of first appearance (row by row);
 * `grid` has one string per grid row with one character per cell, the
 * palette index in base 62 (`0`–`9`, `a`–`z`, `A`–`Z`). More than 62
 * distinct colors throw.
 * @param {{ width: number, height: number, rgba: Uint8Array }} image
 * @param {number} n
 * @param {{ margin?: number }} [options]
 * @returns {{ palette: string[], grid: string[] }}
 */
export function sampleGrid(image, n, { margin = 0 } = {}) {
	if (!Number.isInteger(n) || n < 1) throw new Error(`sampleGrid needs a positive integer grid size, got ${n}`);
	if (!Number.isInteger(margin) || margin < 0) throw new Error(`sampleGrid needs a non-negative integer margin, got ${margin}`);
	const innerWidth = image.width - 2 * margin;
	const innerHeight = image.height - 2 * margin;
	if (innerWidth < n || innerHeight < n) throw new Error(`sampleGrid cannot place ${n}x${n} cells in ${image.width}x${image.height} with margin ${margin}`);
	const center = (size, i) => margin + Math.floor((i + 0.5) * size / n);
	const palette = [];
	const grid = [];
	for (let row = 0; row < n; row++) {
		let line = '';
		for (let column = 0; column < n; column++) {
			const offset = (center(innerHeight, row) * image.width + center(innerWidth, column)) * 4;
			const color = Buffer.from(image.rgba.subarray(offset, offset + 4)).toString('hex');
			let index = palette.indexOf(color);
			if (index < 0) {
				if (palette.length === gridAlphabet.length) throw new Error(`sampleGrid found more than ${gridAlphabet.length} colors`);
				index = palette.push(color) - 1;
			}
			line += gridAlphabet[index];
		}
		grid.push(line);
	}
	return { palette, grid };
}
