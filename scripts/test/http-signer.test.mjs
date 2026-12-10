import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { test } from 'node:test';
import { signRequest } from '../regression/http-signer.mjs';
import { startLoopback, verifyHttpSignature } from '../regression/loopback-server.mjs';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
// 1796688000 seconds since the epoch.
const now = Date.UTC(2026, 11, 8);
const keyId = 'https://remote.invalid/users/a#main-key';
const body = JSON.stringify({ type: 'Create' });
const digest = 'SHA-256=JeE18werLvQnEoHViKDam+ZK1D8E27TBC2kIISI7pIY=';

// Reads the Signature header's parameters: quoted strings and bare numbers.
const parameters = header => Object.fromEntries([...header.matchAll(/([a-zA-Z]+)=(?:"([^"]*)"|(\d+))/g)].map(([, key, quoted, number]) => [key, quoted ?? Number(number)]));

// Checks the signature over a signing string rebuilt from the Signature header and the sent headers.
function verifies({ headers }, method, path) {
	const params = parameters(headers.signature);
	const signingString = params.headers.split(' ').map(name => {
		if (name === '(request-target)') return `(request-target): ${method} ${path}`;
		if (name === '(created)' || name === '(expires)') return `${name}: ${params[name.slice(1, -1)]}`;
		return `${name}: ${headers[name]}`;
	}).join('\n');
	return verify('sha256', Buffer.from(signingString), publicKey, Buffer.from(params.signature, 'base64'));
}

test('signRequest signs (request-target) host date digest by default and generates those headers', () => {
	const result = signRequest({ method: 'POST', url: 'https://remote.invalid:8443/inbox?a=1', headers: { 'Content-Type': 'application/activity+json' }, body }, { keyId, privateKey, now });
	assert.equal(result.signingString, `(request-target): post /inbox?a=1\nhost: remote.invalid:8443\ndate: Tue, 08 Dec 2026 00:00:00 GMT\ndigest: ${digest}`);
	assert.deepEqual(result.headers, {
		'content-type': 'application/activity+json',
		host: 'remote.invalid:8443',
		date: 'Tue, 08 Dec 2026 00:00:00 GMT',
		digest,
		signature: `keyId="${keyId}",headers="(request-target) host date digest",signature="${result.signature}"`,
	});
	assert.ok(verify('sha256', Buffer.from(result.signingString), publicKey, Buffer.from(result.signature, 'base64')));
	assert.ok(verifies(result, 'post', '/inbox?a=1'));
	assert.equal(verifies({ headers: { ...result.headers, digest: 'SHA-256=AAAA' } }, 'post', '/inbox?a=1'), false);
});

test('signRequest leaves digest out without a body and signs any listed header', () => {
	const plain = signRequest({ method: 'GET', url: 'https://remote.invalid/users/a', headers: { accept: 'application/activity+json' } }, { keyId, privateKey, now });
	assert.equal(plain.headers.digest, undefined);
	assert.equal(plain.headers.signature, `keyId="${keyId}",headers="(request-target) host date",signature="${plain.signature}"`);
	const withAccept = signRequest({ method: 'GET', url: 'https://remote.invalid/users/a', headers: { accept: 'application/activity+json' } }, { keyId, privateKey, now, headers: ['(request-target)', 'date', 'host', 'accept'] });
	assert.equal(withAccept.signingString, '(request-target): get /users/a\ndate: Tue, 08 Dec 2026 00:00:00 GMT\nhost: remote.invalid\naccept: application/activity+json');
	assert.ok(verifies(withAccept, 'get', '/users/a'));
});

test('signRequest labels the algorithm and adds (created) and (expires)', () => {
	for (const algorithm of ['rsa-sha256', 'hs2019']) {
		const result = signRequest({ method: 'POST', url: 'https://remote.invalid/inbox', body }, { keyId, privateKey, algorithm, now, expires: 1796688300, headers: ['(request-target)', '(created)', '(expires)', 'host', 'digest'] });
		assert.equal(result.headers.signature, `keyId="${keyId}",algorithm="${algorithm}",created=1796688000,expires=1796688300,headers="(request-target) (created) (expires) host digest",signature="${result.signature}"`);
		assert.equal(result.signingString, `(request-target): post /inbox\n(created): 1796688000\n(expires): 1796688300\nhost: remote.invalid\ndigest: ${digest}`);
		assert.equal(result.headers.date, undefined);
		assert.ok(verifies(result, 'post', '/inbox'), algorithm);
	}
	// A given created is used as is, and is sent even when (created) is not signed.
	const created = signRequest({ method: 'POST', url: 'https://remote.invalid/inbox', body }, { keyId, privateKey, algorithm: 'hs2019', now, created: 1796687000 });
	assert.equal(created.headers.signature, `keyId="${keyId}",algorithm="hs2019",created=1796687000,headers="(request-target) host date digest",signature="${created.signature}"`);
	assert.equal(created.signingString.includes('(created)'), false);
});

test('signRequest shifts generated dates and keeps given header values', () => {
	const skewed = signRequest({ method: 'POST', url: 'https://remote.invalid/inbox', body }, { keyId, privateKey, now: new Date(now), dateOffsetSec: -3600, headers: ['(request-target)', 'host', 'x-date', 'digest'] });
	assert.equal(skewed.headers['x-date'], 'Mon, 07 Dec 2026 23:00:00 GMT');
	assert.equal(skewed.headers.date, undefined);
	assert.ok(verifies(skewed, 'post', '/inbox'));
	const both = signRequest({ method: 'GET', url: 'https://remote.invalid/' }, { keyId, privateKey, now, dateOffsetSec: 90, headers: ['date', 'x-date'] });
	assert.equal(both.signingString, 'date: Tue, 08 Dec 2026 00:01:30 GMT\nx-date: Tue, 08 Dec 2026 00:01:30 GMT');
	const given = signRequest({ method: 'POST', url: 'https://remote.invalid/inbox', headers: { Date: 'Mon, 01 Jan 2024 00:00:00 GMT', Host: 'other.invalid', Digest: 'SHA-256=AAAA' }, body }, { keyId, privateKey, now, dateOffsetSec: 60 });
	assert.equal(given.signingString, '(request-target): post /inbox\nhost: other.invalid\ndate: Mon, 01 Jan 2024 00:00:00 GMT\ndigest: SHA-256=AAAA');
});

test('signRequest refuses to sign what it cannot fill in', () => {
	const request = { method: 'POST', url: 'https://remote.invalid/inbox', body };
	assert.throws(() => signRequest(request, { keyId, privateKey, now, headers: ['(request-target)', '(expires)'] }), /expires is not given/);
	assert.throws(() => signRequest(request, { keyId, privateKey, now, headers: ['(request-target)', 'content-type'] }), /Signed header content-type has no value/);
});

test('a signed request passes the loopback signature and digest check', async () => {
	const loopback = await startLoopback();
	try {
		loopback.route('POST', '/inbox', { status: 202 });
		const signed = signRequest({ method: 'POST', url: `${loopback.origin}/inbox?x=1`, headers: { 'content-type': 'application/activity+json' }, body }, { keyId, privateKey, algorithm: 'rsa-sha256' });
		const response = await fetch(`${loopback.origin}/inbox?x=1`, { method: 'POST', headers: signed.headers, body });
		assert.equal(response.status, 202);
		await response.arrayBuffer();
		assert.deepEqual(verifyHttpSignature(loopback.requests[0], publicKey), { keyId, headers: ['(request-target)', 'host', 'date', 'digest'], valid: true, digestValid: true });
	} finally { await loopback.close(); }
});
