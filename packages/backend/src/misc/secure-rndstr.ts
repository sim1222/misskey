import crypto from 'node:crypto';

const L_CHARS = '0123456789abcdefghijklmnopqrstuvwxyz';
const LU_CHARS = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** Use mixed-case alphanumerics by default, false for lowercase, or a literal alphabet. */
export function secureRndstr(length = 32, alphabet: boolean | string = true): string {
	if (!Number.isSafeInteger(length) || length < 0) {
		throw new RangeError('Length must be a non-negative safe integer');
	}

	const chars = typeof alphabet === 'string' ? Array.from(alphabet) : alphabet ? LU_CHARS : L_CHARS;
	if (chars.length === 0) {
		throw new RangeError('Alphabet must not be empty');
	}

	let str = '';
	for (let i = 0; i < length; i++) {
		str += chars[crypto.randomInt(chars.length)];
	}

	return str;
}
