import zlib from 'node:zlib';

let table;
function tableCrc32(data) {
	table ??= Array.from({ length: 256 }, (_, n) => {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		return c >>> 0;
	});
	let crc = 0xffffffff;
	for (const byte of data) crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
	return (crc ^ 0xffffffff) >>> 0;
}

/** CRC-32 (IEEE) of a buffer, as used by ZIP and PNG. */
export const crc32 = data => (zlib.crc32 ? zlib.crc32(data) : tableCrc32(data)) >>> 0;
export { tableCrc32 };
