import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeBase32, totp } from '../regression/totp.mjs';

// The RFC 4226 / RFC 6238 test secret, the ASCII string "12345678901234567890".
const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

test('decodeBase32 matches the RFC 4648 test vectors', () => {
	const vectors = { '': '', MY: 'f', 'MY======': 'f', 'MZXQ====': 'fo', 'MZXW6===': 'foo', 'MZXW6YQ=': 'foob', MZXW6YTB: 'fooba', 'MZXW6YTBOI======': 'foobar' };
	for (const [encoded, decoded] of Object.entries(vectors)) assert.equal(decodeBase32(encoded).toString('latin1'), decoded, encoded);
	assert.equal(decodeBase32(secret).toString('latin1'), '12345678901234567890');
	assert.equal(decodeBase32('gezd gnbv gy3t qojq gezd gnbv gy3t qojq').toString('latin1'), '12345678901234567890');
	assert.throws(() => decodeBase32('MZXW1'), /Invalid base32 character/);
});

test('totp matches the RFC 6238 SHA-1 test vectors', () => {
	// Appendix B: Unix time in seconds and the printed 8-digit code.
	const vectors = [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130']];
	for (const [seconds, code] of vectors) {
		assert.equal(totp(secret, { now: seconds * 1000, digits: 8 }), code, `T=${seconds}`);
		assert.equal(totp(secret, { now: seconds * 1000 }), code.slice(-6), `T=${seconds}, 6 digits`);
		assert.equal(totp(secret, { now: new Date(seconds * 1000) }), code.slice(-6), `T=${seconds} as a Date`);
	}
});

test('totp counts 30-second steps from the epoch like RFC 4226 HOTP', () => {
	// RFC 4226 Appendix D: the 6-digit HOTP values for counters 0 to 9.
	const hotp = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
	hotp.forEach((code, counter) => {
		assert.equal(totp(secret, { now: counter * 30000 }), code, `counter ${counter}`);
		assert.equal(totp(secret, { now: counter * 30000 + 29999 }), code, `end of step ${counter}`);
	});
	assert.equal(totp(secret, { now: 0, stepOffset: 9 }), hotp[9]);
	assert.equal(totp(secret, { now: 5 * 30000, stepOffset: -2 }), hotp[3]);
	// 1111111109 and 1111111111 lie in neighbouring steps.
	assert.equal(totp(secret, { now: 1111111109000, stepOffset: 1 }), '050471');
	assert.equal(totp(secret, { now: 1111111111000, stepOffset: -1 }), '081804');
});

test('totp rejects invalid options', () => {
	assert.throws(() => totp(secret, { now: 0, stepOffset: -1 }), /negative/);
	assert.throws(() => totp(secret, { now: Number.NaN }), /now must be/);
	assert.throws(() => totp(secret, { stepOffset: 0.5 }), /stepOffset must be an integer/);
	assert.throws(() => totp(secret, { digits: 10 }), /digits must be/);
	assert.match(totp(secret), /^\d{6}$/);
});
