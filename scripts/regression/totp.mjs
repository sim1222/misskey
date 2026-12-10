import { createHmac } from 'node:crypto';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/**
 * Decodes RFC 4648 base32. Case is ignored, and so are padding and whitespace.
 * @param {string} text
 * @returns {Buffer}
 */
export function decodeBase32(text) {
	const bytes = [];
	let value = 0;
	let bits = 0;
	for (const char of text.toUpperCase().replace(/[\s=]/g, '')) {
		const index = alphabet.indexOf(char);
		if (index === -1) throw new Error(`Invalid base32 character: ${JSON.stringify(char)}`);
		value = (value << 5) | index;
		bits += 5;
		if (bits >= 8) {
			bits -= 8;
			bytes.push((value >>> bits) & 0xff);
			value &= (1 << bits) - 1;
		}
	}
	return Buffer.from(bytes);
}

/**
 * The RFC 6238 TOTP code (HMAC-SHA1, 30-second steps) of a base32 secret, as an
 * authenticator app shows it. It does not use the library the application verifies with.
 * @param {string} secret base32, as stored by the application
 * @param {{ now?: number | Date, stepOffset?: number, digits?: number }} [options]
 *   `now` is the time in milliseconds since the epoch (or a Date); `stepOffset`
 *   moves the counter by whole 30-second steps (-1 is the previous code).
 * @returns {string} the code, zero-padded to `digits` (6 by default)
 */
export function totp(secret, { now = Date.now(), stepOffset = 0, digits = 6 } = {}) {
	const milliseconds = Number(now);
	if (!Number.isFinite(milliseconds)) throw new TypeError('now must be a time in milliseconds or a Date');
	if (!Number.isInteger(stepOffset)) throw new TypeError('stepOffset must be an integer');
	if (!Number.isInteger(digits) || digits < 1 || digits > 9) throw new RangeError('digits must be an integer from 1 to 9');
	const counter = Math.floor(milliseconds / 30000) + stepOffset;
	if (counter < 0) throw new RangeError('The TOTP counter is negative');
	const message = Buffer.alloc(8);
	message.writeBigUInt64BE(BigInt(counter));
	const mac = createHmac('sha1', decodeBase32(secret)).update(message).digest();
	const offset = mac[mac.length - 1] & 0x0f;
	const binary = mac.readUInt32BE(offset) & 0x7fffffff;
	return String(binary % 10 ** digits).padStart(digits, '0');
}
