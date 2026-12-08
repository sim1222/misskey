import { crc32 } from './crc32.mjs';

/**
 * Inserts a tEXt chunk (keyword `Comment`) before IEND. The image is unchanged,
 * but the bytes (and their md5) differ for every text, so the drive never
 * de-duplicates the upload into an existing file.
 * @param {Buffer} png
 * @param {string} text
 * @returns {Buffer}
 */
export function withTextChunk(png, text) {
	const chunk = Buffer.concat([Buffer.from('tEXt'), Buffer.from(`Comment\0${text}`, 'latin1')]);
	const length = Buffer.alloc(4);
	length.writeUInt32BE(chunk.length - 4);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(chunk));
	const iend = png.length - 12;
	if (png.subarray(iend + 4, iend + 8).toString('latin1') !== 'IEND') throw new Error('PNG does not end with IEND');
	return Buffer.concat([png.subarray(0, iend), length, chunk, crc, png.subarray(iend)]);
}
