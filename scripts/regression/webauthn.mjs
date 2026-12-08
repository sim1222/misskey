import { createECDH, createHash, createPrivateKey, sign } from 'node:crypto';

const sha256 = data => createHash('sha256').update(data).digest();

function head(major, length) {
	if (length < 24) return Buffer.from([(major << 5) | length]);
	if (length < 0x100) return Buffer.from([(major << 5) | 24, length]);
	if (length < 0x10000) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(length, 1); return b; }
	if (length < 0x100000000) { const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(length, 1); return b; }
	const b = Buffer.alloc(9);
	b[0] = (major << 5) | 27;
	b.writeBigUInt64BE(BigInt(length), 1);
	return b;
}

/**
 * Encodes the CBOR subset WebAuthn needs: integers, byte strings (Buffer or
 * Uint8Array), text strings, arrays, maps (a Map for integer keys, a plain
 * object for text keys), booleans, null, undefined and float64 numbers.
 * @returns {Buffer}
 */
export function cbor(value) {
	if (value === false) return Buffer.from([0xf4]);
	if (value === true) return Buffer.from([0xf5]);
	if (value === null) return Buffer.from([0xf6]);
	if (value === undefined) return Buffer.from([0xf7]);
	if (typeof value === 'number' && Number.isSafeInteger(value)) return value >= 0 ? head(0, value) : head(1, -1 - value);
	if (typeof value === 'number') { const b = Buffer.alloc(9); b[0] = 0xfb; b.writeDoubleBE(value, 1); return b; }
	if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), value]);
	if (typeof value === 'string') { const bytes = Buffer.from(value, 'utf8'); return Buffer.concat([head(3, bytes.length), bytes]); }
	if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
	const entries = value instanceof Map ? [...value] : Object.entries(value);
	return Buffer.concat([head(5, entries.length), ...entries.flatMap(([key, item]) => [cbor(key), cbor(item)])]);
}

/**
 * A deterministic P-256 credential derived from `seed`: the same seed gives the
 * same credential id and public key in every run.
 * @returns {{ id: Buffer, publicKey: Buffer, x: Buffer, y: Buffer, privateKey: import('node:crypto').KeyObject }}
 */
export function credential(seed) {
	const d = sha256(`webauthn private key ${seed}`);
	const ecdh = createECDH('prime256v1');
	ecdh.setPrivateKey(d);
	const publicKey = ecdh.getPublicKey();
	const x = publicKey.subarray(1, 33);
	const y = publicKey.subarray(33, 65);
	const privateKey = createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: d.toString('base64url'), x: x.toString('base64url'), y: y.toString('base64url') }, format: 'jwk' });
	return { id: sha256(`webauthn credential ${seed}`).subarray(0, 16), publicKey, x, y, privateKey };
}

/** COSE_Key of a credential: EC2 (1: 2), ES256 (3: -7), P-256 (-1: 1). */
export const coseKey = ({ x, y }) => cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, x], [-3, y]]));

function authenticatorData(rpId, flags, counter, attested = Buffer.alloc(0)) {
	const fixed = Buffer.alloc(5);
	fixed[0] = flags;
	fixed.writeUInt32BE(counter, 1);
	return Buffer.concat([sha256(Buffer.from(rpId, 'utf8')), fixed, attested]);
}

/**
 * Parameters for i/2fa/key-done: a 'none' attestation of `credential` for the
 * challenge returned by i/2fa/register-key. `rpId` is the instance hostname and
 * `origin` its URL (scheme://host). clientDataJSON is a plain string and
 * attestationObject hex, as key-done reads them.
 */
export function registration({ rpId, origin, challenge, credential: key }) {
	const idLength = Buffer.alloc(2);
	idLength.writeUInt16BE(key.id.length);
	// Flags: user present (0x01) and attested credential data included (0x40).
	const authData = authenticatorData(rpId, 0x41, 0, Buffer.concat([Buffer.alloc(16), idLength, key.id, coseKey(key)]));
	const clientDataJSON = JSON.stringify({ type: 'webauthn.create', challenge, origin });
	return { clientDataJSON, attestationObject: cbor({ fmt: 'none', attStmt: {}, authData }).toString('hex') };
}

/**
 * Parameters for a password-less or second-factor /api/signin with a security
 * key: an assertion signed by `credential` for the challenge the signin
 * returned. credentialId is base64url; the other values are hex, as signin reads them.
 */
export function assertion({ rpId, origin, challenge, credential: key, counter = 1 }) {
	const data = authenticatorData(rpId, 0x01, counter);
	const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin }), 'utf8');
	const signature = sign('sha256', Buffer.concat([data, sha256(clientDataJSON)]), key.privateKey);
	return { credentialId: key.id.toString('base64url'), authenticatorData: data.toString('hex'), clientDataJSON: clientDataJSON.toString('hex'), signature: signature.toString('hex') };
}
