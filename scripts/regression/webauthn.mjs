import { execFile } from 'node:child_process';
import { createECDH, createHash, createPrivateKey, sign } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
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

/**
 * An attestation key, as an authenticator holds one to vouch for the
 * credentials it creates: the private key of credential(`attestation ${seed}`)
 * and a self-signed X.509 certificate for it (DER, P-256, valid for two days),
 * for the x5c of a 'packed' or 'fido-u2f' registration(). The certificate is
 * made with the openssl command in a temporary directory that is removed again.
 * @returns {Promise<{ privateKey: import('node:crypto').KeyObject, certificate: Buffer }>}
 */
export async function attestationKey(seed) {
	const { privateKey } = credential(`attestation ${seed}`);
	const dir = await mkdtemp(join(tmpdir(), 'misskey-webauthn-attestation-'));
	try {
		const keyPath = join(dir, 'key.pem');
		const certificatePath = join(dir, 'certificate.der');
		await writeFile(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }));
		await run('openssl', ['req', '-new', '-x509', '-key', keyPath, '-sha256', '-days', '2', '-subj', '/CN=Misskey regression test authenticator', '-outform', 'DER', '-out', certificatePath]);
		return { privateKey, certificate: await readFile(certificatePath) };
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** COSE_Key of a credential: EC2 (1: 2), P-256 (-1: 1) and `algorithm` (3), ES256 (-7) by default. */
export const coseKey = ({ x, y }, algorithm = -7) => cbor(new Map([[1, 2], [3, algorithm], [-1, 1], [-2, x], [-3, y]]));

function authenticatorData(rpId, flags, counter, attested = Buffer.alloc(0)) {
	const fixed = Buffer.alloc(5);
	fixed[0] = flags;
	fixed.writeUInt32BE(counter, 1);
	return Buffer.concat([sha256(Buffer.from(rpId, 'utf8')), fixed, attested]);
}

/**
 * The attestation statement of `format` for authenticator data `authData`
 * and client data hash `clientDataHash` (WebAuthn Level 2, section 8).
 * 'packed' is signed by `attester` with its certificate in x5c, or without an
 * attester by the credential itself (self attestation). 'fido-u2f' needs an
 * attester. Other formats get an empty statement.
 */
function attestationStatement(format, { rpId, authData, clientDataHash, key, attester }) {
	if (format === 'packed') {
		const sig = sign('sha256', Buffer.concat([authData, clientDataHash]), (attester ?? key).privateKey);
		return attester ? { alg: -7, sig, x5c: [attester.certificate] } : { alg: -7, sig };
	}
	if (format === 'fido-u2f') {
		if (!attester) throw new TypeError('A fido-u2f attestation needs an attester');
		// The U2F registration signature: 0x00, the rpId hash, the client data hash, the key handle and the raw public key.
		const signed = Buffer.concat([Buffer.from([0]), sha256(Buffer.from(rpId, 'utf8')), clientDataHash, key.id, key.publicKey]);
		return { sig: sign('sha256', signed, attester.privateKey), x5c: [attester.certificate] };
	}
	return {};
}

/**
 * Parameters for i/2fa/key-done: an attestation of `credential` for the
 * challenge returned by i/2fa/register-key. `rpId` is the instance hostname and
 * `origin` its URL (scheme://host). clientDataJSON is a plain string and
 * attestationObject hex, as key-done reads them.
 *
 * `format` is the attestation statement format: 'none' (the default),
 * 'packed' (signed by `attester`, an attestationKey(), or without one by the
 * credential itself) or 'fido-u2f' (signed by `attester`); any other name is
 * sent with an empty statement. Entries of `statement` replace the generated
 * ones, and an undefined entry removes one. `type`, `flags` (user present and
 * attested credential data) and `algorithm` (the COSE key's) default to what
 * an authenticator sends.
 */
export function registration({ rpId, origin, challenge, credential: key, format = 'none', attester, statement = {}, type = 'webauthn.create', flags = 0x41, algorithm = -7 }) {
	const idLength = Buffer.alloc(2);
	idLength.writeUInt16BE(key.id.length);
	const authData = authenticatorData(rpId, flags, 0, Buffer.concat([Buffer.alloc(16), idLength, key.id, coseKey(key, algorithm)]));
	const clientDataJSON = JSON.stringify({ type, challenge, origin });
	const generated = attestationStatement(format, { rpId, authData, clientDataHash: sha256(Buffer.from(clientDataJSON, 'utf8')), key, attester });
	const attStmt = Object.fromEntries(Object.entries({ ...generated, ...statement }).filter(([, value]) => value !== undefined));
	return { clientDataJSON, attestationObject: cbor({ fmt: format, attStmt, authData }).toString('hex') };
}

/**
 * Parameters for a password-less or second-factor /api/signin with a security
 * key: an assertion signed by `credential` for the challenge the signin
 * returned. credentialId is base64url; the other values are hex, as signin
 * reads them. `type` is the client data type, 'webauthn.get' by default.
 */
export function assertion({ rpId, origin, challenge, credential: key, counter = 1, type = 'webauthn.get' }) {
	const data = authenticatorData(rpId, 0x01, counter);
	const clientDataJSON = Buffer.from(JSON.stringify({ type, challenge, origin }), 'utf8');
	const signature = sign('sha256', Buffer.concat([data, sha256(clientDataJSON)]), key.privateKey);
	return { credentialId: key.id.toString('base64url'), authenticatorData: data.toString('hex'), clientDataJSON: clientDataJSON.toString('hex'), signature: signature.toString('hex') };
}
