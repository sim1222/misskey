import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { once } from 'node:events';
import net from 'node:net';
import { test } from 'node:test';
import { crc32, tableCrc32 } from '../regression/crc32.mjs';
import { zip } from '../regression/zip-writer.mjs';
import { withTextChunk } from '../regression/png-text.mjs';
import { assertion, cbor, coseKey, credential, registration } from '../regression/webauthn.mjs';
import { decodeHeader, parseMessage, startSmtpSink, wireView } from '../regression/smtp-sink.mjs';
import { startLoopback, verifyHttpSignature } from '../regression/loopback-server.mjs';
import { errorBody } from '../regression/observations.mjs';
import { capture, inject, release, remove } from '../regression/queue-tools.mjs';
import { embeddedAids } from '../regression/aid.mjs';

// Minimal reader for stored ZIP archives: walks the central directory.
function unzip(archive) {
	const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
	const count = archive.readUInt16LE(end + 10);
	let offset = archive.readUInt32LE(end + 16);
	const entries = [];
	for (let i = 0; i < count; i++) {
		assert.equal(archive.readUInt32LE(offset), 0x02014b50);
		const [method, crc, size, nameLength, extra, comment, local] = [archive.readUInt16LE(offset + 10), archive.readUInt32LE(offset + 16), archive.readUInt32LE(offset + 20), archive.readUInt16LE(offset + 28), archive.readUInt16LE(offset + 30), archive.readUInt16LE(offset + 32), archive.readUInt32LE(offset + 42)];
		const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
		assert.equal(archive.readUInt32LE(local), 0x04034b50);
		const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
		const data = archive.subarray(start, start + size);
		assert.equal(method, 0);
		assert.equal(crc32(data), crc);
		entries.push({ name, data: data.toString('utf8') });
		offset += 46 + nameLength + extra + comment;
	}
	return entries;
}

// Minimal CBOR decoder for the encoder's subset (no floats).
function decode(buffer, state = { offset: 0 }) {
	const initial = buffer[state.offset++];
	const major = initial >> 5;
	const info = initial & 31;
	if (major === 7) return { 20: false, 21: true, 22: null, 23: undefined }[info];
	let length = info;
	if (info === 24) length = buffer[state.offset++];
	else if (info === 25) { length = buffer.readUInt16BE(state.offset); state.offset += 2; }
	else if (info === 26) { length = buffer.readUInt32BE(state.offset); state.offset += 4; }
	else if (info === 27) { length = Number(buffer.readBigUInt64BE(state.offset)); state.offset += 8; }
	if (major === 0) return length;
	if (major === 1) return -1 - length;
	if (major === 2 || major === 3) {
		const bytes = buffer.subarray(state.offset, state.offset += length);
		return major === 2 ? Buffer.from(bytes) : bytes.toString('utf8');
	}
	if (major === 4) return Array.from({ length }, () => decode(buffer, state));
	const entries = Array.from({ length }, () => [decode(buffer, state), decode(buffer, state)]);
	return entries.every(([key]) => typeof key === 'string') ? Object.fromEntries(entries) : new Map(entries);
}

test('crc32 matches the table implementation and the known check value', () => {
	assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
	assert.equal(tableCrc32(Buffer.from('123456789')), 0xcbf43926);
	const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => (i * 37) & 0xff));
	assert.equal(tableCrc32(bytes), crc32(bytes));
});

test('zip writes stored entries readable through the central directory', () => {
	const entries = [{ name: 'meta.json', data: '{"emojis":[]}' }, { name: 'ｅｍｏｊｉ.png', data: Buffer.from('not really a png') }, { name: 'empty', data: '' }];
	const archive = zip(entries);
	assert.deepEqual(unzip(archive), entries.map(({ name, data }) => ({ name, data: data.toString() })));
	assert.deepEqual(zip(entries), archive, 'the archive does not depend on the wall clock');
});

test('a PNG text chunk changes the bytes but keeps a valid chunk sequence', () => {
	const ihdr = Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.from('IEND'), Buffer.alloc(4)]);
	ihdr.writeUInt32BE(crc32(Buffer.from('IEND')), 8);
	const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr]);
	const a = withTextChunk(png, 'a');
	assert.notDeepEqual(a, withTextChunk(png, 'b'));
	const length = a.readUInt32BE(8);
	assert.equal(a.subarray(12, 16).toString(), 'tEXt');
	assert.equal(a.subarray(16, 16 + length).toString('latin1'), 'Comment\0a');
	assert.equal(a.readUInt32BE(16 + length), crc32(a.subarray(12, 16 + length)));
	assert.deepEqual(a.subarray(-12), png.subarray(-12));
	assert.throws(() => withTextChunk(Buffer.alloc(20), 'x'), /IEND/);
});

test('cbor encodes the RFC 8949 examples', () => {
	const hex = value => cbor(value).toString('hex');
	for (const [value, expected] of [[0, '00'], [23, '17'], [24, '1818'], [100, '1864'], [1000, '1903e8'], [1000000, '1a000f4240'], [1000000000000, '1b000000e8d4a51000'],
		[-1, '20'], [-10, '29'], [-100, '3863'], [-1000, '3903e7'], [1.1, 'fb3ff199999999999a'], [false, 'f4'], [true, 'f5'], [null, 'f6'], [undefined, 'f7'],
		['', '60'], ['a', '6161'], ['IETF', '6449455446'], ['ü', '62c3bc'], [Buffer.from([1, 2, 3, 4]), '4401020304'], [[], '80'], [[1, [2, 3], [4, 5]], '8301820203820405'],
		[new Map([[1, 2], [3, 4]]), 'a201020304'], [{ a: 1, b: [2, 3] }, 'a26161016162820203'], [{}, 'a0']]) {
		assert.equal(hex(value), expected, String(value));
	}
	assert.equal(hex('x'.repeat(300)).slice(0, 6), '79012c');
});

test('webauthn registration carries a none attestation key-done accepts', () => {
	const key = credential('fixture');
	assert.deepEqual(credential('fixture').publicKey, key.publicKey, 'the credential is deterministic');
	assert.notDeepEqual(credential('other').publicKey, key.publicKey);
	const { clientDataJSON, attestationObject } = registration({ rpId: '127.0.0.1', origin: 'http://127.0.0.1:61812', challenge: 'abc_-', credential: key });
	assert.deepEqual(JSON.parse(clientDataJSON), { type: 'webauthn.create', challenge: 'abc_-', origin: 'http://127.0.0.1:61812' });
	const attestation = decode(Buffer.from(attestationObject, 'hex'));
	assert.equal(attestation.fmt, 'none');
	assert.deepEqual(attestation.attStmt, {});
	const authData = attestation.authData;
	assert.deepEqual(authData.subarray(0, 32), createHash('sha256').update('127.0.0.1').digest());
	assert.equal(authData[32] & 0x41, 0x41);
	const idLength = authData.readUInt16BE(53);
	assert.deepEqual(authData.subarray(55, 55 + idLength), key.id);
	const cose = decode(authData.subarray(55 + idLength));
	assert.equal(cose.get(3), -7);
	assert.deepEqual(Buffer.concat([Buffer.from([4]), cose.get(-2), cose.get(-3)]), key.publicKey);
	assert.deepEqual(authData.subarray(55 + idLength), coseKey(key));
});

test('webauthn assertion verifies as signin does with the stored public key', () => {
	const key = credential('signin');
	const result = assertion({ rpId: '127.0.0.1', origin: 'http://127.0.0.1:61812', challenge: 'c', credential: key });
	assert.equal(Buffer.from(result.credentialId, 'base64url').toString('hex'), key.id.toString('hex'));
	const clientDataJSON = Buffer.from(result.clientDataJSON, 'hex');
	assert.equal(JSON.parse(clientDataJSON).type, 'webauthn.get');
	const authenticatorData = Buffer.from(result.authenticatorData, 'hex');
	assert.deepEqual(authenticatorData.subarray(0, 32), createHash('sha256').update('127.0.0.1').digest());
	// TwoFactorAuthenticationService prefixes the raw point with the P-256 SPKI header.
	const spki = Buffer.concat([Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex'), key.publicKey]);
	const publicKey = createPublicKey({ key: spki, format: 'der', type: 'spki' });
	const data = Buffer.concat([authenticatorData, createHash('sha256').update(clientDataJSON).digest()]);
	assert.ok(verify('sha256', data, publicKey, Buffer.from(result.signature, 'hex')));
});

async function smtpSession(port, steps) {
	const socket = net.connect(port, '127.0.0.1');
	let received = '';
	socket.setEncoding('utf8');
	socket.on('data', data => { received += data; });
	// Consumes one complete reply (its last line is "<code> text") from the front.
	const expect = async code => {
		const deadline = Date.now() + 2000;
		for (;;) {
			const match = /^(?:\d{3}-[^\r\n]*\r\n)*(\d{3}) [^\r\n]*\r\n/.exec(received);
			if (match) { received = received.slice(match[0].length); assert.equal(match[1], code); return; }
			assert.ok(Date.now() < deadline, `no ${code} reply (got ${JSON.stringify(received)})`);
			await new Promise(done => setTimeout(done, 5));
		}
	};
	await expect('220');
	for (const [line, ...codes] of steps) {
		socket.write(line);
		for (const code of codes) await expect(code);
	}
	// After QUIT the server may already have closed the connection.
	if (!socket.closed) {
		socket.end();
		await once(socket, 'close');
	}
}

test('smtp sink speaks plain SMTP and parses a multipart message', async () => {
	const sink = await startSmtpSink();
	try {
		const mime = [
			'From: "Misskey" <wm@example.invalid>', 'To: user@example.invalid', 'Subject: =?UTF-8?Q?Caf=C3=A9_?= =?UTF-8?B?44GC?=', 'Date: Tue, 08 Dec 2026 00:00:00 +0000',
			'Message-ID: <random@example.invalid>', 'MIME-Version: 1.0', 'Content-Type: multipart/alternative;', ' boundary="--_b1"', '',
			'----_b1', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', '', 'Hello =E3=81=82 and a long=', ' line', '..dot first', '',
			'----_b1', 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '', Buffer.from('<p>Hello</p>').toString('base64'), '----_b1--', '',
		].join('\r\n');
		await smtpSession(sink.port, [['EHLO client.invalid\r\n', '250'], ['MAIL FROM:<wm@example.invalid> BODY=8BITMIME\r\n', '250'], ['RCPT TO:<user@example.invalid>\r\n', '250'],
			['DATA\r\n', '354'], [`${mime}.\r\n`, '250'], ['NOOP\r\n', '250'], ['STARTTLS\r\n', '502'], ['QUIT\r\n', '221']]);
		const [message] = await sink.waitFor(1);
		assert.deepEqual(message.envelope, { from: 'wm@example.invalid', to: ['user@example.invalid'] });
		assert.equal(message.helo, 'client.invalid');
		assert.equal(message.subject, 'Café あ');
		assert.equal(message.from, '"Misskey" <wm@example.invalid>');
		assert.equal(message.text, 'Hello あ and a long line\n.dot first\n');
		assert.equal(message.html, '<p>Hello</p>');
		const normalized = message.normalized;
		assert.deepEqual(normalized.headers.find(([name]) => name === 'date'), ['date', '<date>']);
		assert.deepEqual(normalized.headers.find(([name]) => name === 'message-id'), ['message-id', '<message-id>']);
		assert.match(normalized.headers.find(([name]) => name === 'content-type')[1], /boundary="<boundary>"/);
		assert.equal(JSON.stringify(normalized).includes('client.invalid'), false);
		// Commands out of order, and pipelined commands in one packet.
		await smtpSession(sink.port, [['HELO c\r\n', '250'], ['RCPT TO:<x@example.invalid>\r\n', '503'], ['DATA\r\n', '503'], ['MAIL FROM:<a@example.invalid>\r\nRCPT TO:<b@example.invalid>\r\n', '250', '250'], ['DATA\r\n', '354'], ['.\r\n', '250']]);
		const messages = await sink.waitFor(2);
		assert.deepEqual(messages[1].envelope, { from: 'a@example.invalid', to: ['b@example.invalid'] });
		assert.equal(messages[1].raw, '');
		await assert.rejects(sink.waitFor(3, 50), /Timed out waiting for 3 messages/);
	} finally { await sink.close(); }
});

test('smtp helpers decode headers and nested multiparts', () => {
	assert.equal(decodeHeader('plain'), 'plain');
	assert.equal(decodeHeader('=?utf-8?b?w6k=?= x'), 'é x');
	const parsed = parseMessage('Subject: s\r\nContent-Type: multipart/mixed; boundary=outer\r\n\r\n--outer\r\nContent-Type: multipart/alternative; boundary=inner\r\n\r\n--inner\r\nContent-Type: text/plain\r\n\r\ntext\r\n--inner--\r\n--outer--\r\n');
	assert.equal(parsed.text, 'text');
	assert.equal(parsed.html, null);
	assert.equal(parseMessage('Subject: only\r\n\r\nbody\r\n').text, 'body\n');
});

test('smtp sink refuses listed recipients at RCPT or at the end of the data and waits for closed connections', async () => {
	await assert.rejects(startSmtpSink({ refuse: { 'a@example.invalid': { at: 'MAIL', reply: '550 no' } } }), /Unsupported refusal for a@example.invalid/);
	await assert.rejects(startSmtpSink({ refuse: { 'a@example.invalid': { at: 'RCPT', reply: '250 OK' } } }), /Unsupported refusal/);
	await assert.rejects(startSmtpSink({ implicitTls: true }), /implicitTls needs tls/);
	const sink = await startSmtpSink({ refuse: { 'gone@example.invalid': { at: 'RCPT', reply: '550 5.1.1 Mailbox unavailable' }, 'spam@example.invalid': { at: 'message', reply: '554 5.7.1 Message rejected' } } });
	try {
		await smtpSession(sink.port, [['EHLO c\r\n', '250'], ['MAIL FROM:<a@example.invalid>\r\n', '250'], ['RCPT TO:<gone@example.invalid>\r\n', '550'], ['DATA\r\n', '503'],
			['RCPT TO:<spam@example.invalid>\r\n', '250'], ['DATA\r\n', '354'], ['Subject: s\r\n\r\nbody\r\n.\r\n', '554'],
			['MAIL FROM:<a@example.invalid>\r\n', '250'], ['RCPT TO:<ok@example.invalid>\r\n', '250'], ['DATA\r\n', '354'], ['Subject: kept\r\n\r\nbody\r\n.\r\n', '250'], ['QUIT\r\n', '221']]);
		await sink.settled();
		assert.deepEqual(sink.messages.map(message => message.subject), ['kept']);
		assert.deepEqual(sink.transcripts, [[
			['EHLO', 250], ['MAIL FROM:<a@example.invalid>', 250], ['RCPT TO:<gone@example.invalid>', 550], ['DATA', 503],
			['RCPT TO:<spam@example.invalid>', 250], ['DATA', 354], ['<message>', 554],
			['MAIL FROM:<a@example.invalid>', 250], ['RCPT TO:<ok@example.invalid>', 250], ['DATA', 354], ['<message>', 250], ['QUIT', 221],
		]]);
		const open = net.connect(sink.port, '127.0.0.1');
		await once(open, 'connect');
		await assert.rejects(sink.settled(50), /1 SMTP connections still open/);
		open.destroy();
		await sink.settled();
	} finally { await sink.close(); }
});

test('wireView keeps header lines and the MIME tree as sent and masks per-send values', () => {
	const outer = '--_NmP-0123456789abcdef-Part_1';
	const inner = '--_NmP-0123456789abcdef-Part_10';
	const raw = [
		'Content-Type: multipart/mixed;', ` boundary="${outer}"`, 'From: wm@example.invalid', 'Subject: =?UTF-8?Q?Caf=C3=A9?=', 'Message-ID: <0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0@example.invalid>',
		'Date: Fri, 11 Dec 2026 07:59:00 +0000', 'MIME-Version: 1.0', '',
		`--${outer}`, `Content-Type: multipart/alternative; boundary="${inner}"`, '',
		`--${inner}`, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', '', 'Caf=C3=A9 and a long=', ' line', '',
		`--${inner}`, 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '', Buffer.from('<p>x</p>').toString('base64'), `--${inner}--`, '',
		`--${outer}--`, '',
	].join('\r\n');
	assert.deepEqual(wireView(raw), {
		headers: [
			['Content-Type', 'multipart/mixed; boundary="<boundary-1:--_NmP-<hex>-Part_1>"'], ['From', 'wm@example.invalid'], ['Subject', '=?UTF-8?Q?Caf=C3=A9?='],
			['Message-ID', '<<uuid>@example.invalid>'], ['Date', '<date> +0000'], ['MIME-Version', '1.0'],
		],
		parts: [{
			headers: [['Content-Type', 'multipart/alternative; boundary="<boundary-2:--_NmP-<hex>-Part_10>"']],
			parts: [
				{ headers: [['Content-Type', 'text/plain; charset=utf-8'], ['Content-Transfer-Encoding', 'quoted-printable']], longestLine: 21, content: 'Café and a long line\n' },
				{ headers: [['Content-Type', 'text/html; charset=utf-8'], ['Content-Transfer-Encoding', 'base64']], longestLine: 12, content: '<p>x</p>' },
			],
		}],
	});
	const single = wireView('Message-ID: <random@example.invalid>\r\nDate: someday\r\n\r\nline one\r\nline two is longer\r\n');
	assert.deepEqual(single, { headers: [['Message-ID', '<<local-part>@example.invalid>'], ['Date', 'someday']], longestLine: 18, content: 'line one\nline two is longer' });
});

test('loopback routes requests, logs them and waits for them', async () => {
	const loopback = await startLoopback({ avoid: ['http://127.0.0.1:1'] });
	try {
		assert.match(loopback.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
		assert.equal(loopback.origin.startsWith('http://127.0.0.1:1'), false);
		loopback.route('GET', '/file.png', { type: 'image/png', body: Buffer.from([1, 2, 3]) });
		loopback.route('GET', '/actor', { type: 'application/activity+json', body: { id: 'actor' } });
		loopback.route('POST', /^\/inbox\/.+$/, request => ({ status: 202, body: { got: request.body.type, query: request.query.get('q') } }));
		loopback.route('GET', '/chunked.bin', { type: 'application/octet-stream', body: Buffer.from('chunked body'), chunked: true });
		const unroute = loopback.route('GET', '/gone', { status: 410 });
		unroute();
		const get = path => fetch(`${loopback.origin}${path}`, { headers: { accept: '*/*', 'user-agent': 'node' } });
		const file = await get('/file.png');
		assert.equal(file.headers.get('content-type'), 'image/png');
		assert.deepEqual(Buffer.from(await file.arrayBuffer()), Buffer.from([1, 2, 3]));
		assert.equal(file.headers.get('content-length'), '3');
		const streamed = await get('/chunked.bin');
		assert.equal(streamed.headers.get('content-length'), null);
		assert.equal(streamed.headers.get('transfer-encoding'), 'chunked');
		assert.equal(Buffer.from(await streamed.arrayBuffer()).toString(), 'chunked body');
		assert.deepEqual(await (await get('/actor')).json(), { id: 'actor' });
		const waiting = loopback.waitFor(entry => entry.method === 'POST');
		const inbox = await fetch(`${loopback.origin}/inbox/a?q=1`, { method: 'POST', headers: { accept: '*/*', 'content-type': 'application/activity+json', 'user-agent': 'test', date: 'x' }, body: JSON.stringify({ type: 'Follow' }) });
		assert.equal(inbox.status, 202);
		assert.deepEqual(await inbox.json(), { got: 'Follow', query: '1' });
		assert.equal((await waiting).path, '/inbox/a?q=1');
		assert.equal((await get('/gone')).status, 404);
		assert.deepEqual(JSON.parse(JSON.stringify(loopback.requests)), [
			{ method: 'GET', path: '/file.png', headers: { accept: '*/*', 'user-agent': 'node' }, body: null, status: 200 },
			{ method: 'GET', path: '/chunked.bin', headers: { accept: '*/*', 'user-agent': 'node' }, body: null, status: 200 },
			{ method: 'GET', path: '/actor', headers: { accept: '*/*', 'user-agent': 'node' }, body: null, status: 200 },
			{ method: 'POST', path: '/inbox/a?q=1', headers: { accept: '*/*', 'content-type': 'application/activity+json', 'user-agent': 'test' }, body: { type: 'Follow' }, status: 202 },
			{ method: 'GET', path: '/gone', headers: { accept: '*/*', 'user-agent': 'node' }, body: null, status: 404 },
		]);
		assert.equal((await loopback.waitFor(entry => entry.path === '/actor')).status, 200);
		await assert.rejects(loopback.waitFor(entry => entry.path === '/never', 50), /Timed out/);
	} finally { await loopback.close(); }
});

test('loopback verifies HTTP signatures and digests of logged requests', async () => {
	const loopback = await startLoopback();
	const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
	try {
		loopback.route('POST', '/inbox', { status: 202 });
		const body = JSON.stringify({ type: 'Create' });
		const headers = { host: loopback.host, date: 'Tue, 08 Dec 2026 00:00:00 GMT', digest: `SHA-256=${createHash('sha256').update(body).digest('base64')}`, 'content-type': 'application/activity+json' };
		const signingString = `(request-target): post /inbox\nhost: ${headers.host}\ndate: ${headers.date}\ndigest: ${headers.digest}`;
		const signature = sign('sha256', Buffer.from(signingString), privateKey).toString('base64');
		await fetch(`${loopback.origin}/inbox`, { method: 'POST', headers: { ...headers, signature: `keyId="https://a.invalid/users/x#main-key",algorithm="rsa-sha256",headers="(request-target) host date digest",signature="${signature}"` }, body });
		await fetch(`${loopback.origin}/inbox`, { method: 'POST', headers: { ...headers, digest: 'SHA-256=AAAA', signature: `keyId="k",headers="(request-target) host date",signature="${signature}"` }, body });
		const [good, bad] = loopback.requests;
		assert.deepEqual(verifyHttpSignature(good, publicKey), { keyId: 'https://a.invalid/users/x#main-key', headers: ['(request-target)', 'host', 'date', 'digest'], valid: true, digestValid: true });
		assert.deepEqual(verifyHttpSignature(bad, publicKey), { keyId: 'k', headers: ['(request-target)', 'host', 'date'], valid: false, digestValid: false });
	} finally { await loopback.close(); }
});

test('errorBody drops the stack and the fixture path but keeps codes', () => {
	const body = { error: { message: 'Internal error occurred.', code: 'INTERNAL_ERROR', id: '5d37dbcb', kind: 'server', info: { e: { message: 'ENOENT /tmp/fixture-x/files/a', code: 'Error', stack: 'Error: at /tmp/fixture-x/built/a.js:1:2' } } } };
	assert.deepEqual(errorBody(body, { directory: '/tmp/fixture-x' }), { error: { message: 'Internal error occurred.', code: 'INTERNAL_ERROR', id: '5d37dbcb', kind: 'server', info: { e: { message: 'ENOENT <fixture>/files/a', code: 'Error' } } } });
	const invalid = { error: { code: 'INVALID_PARAM', id: '0b5f', info: { param: 'x', reason: 'r' } } };
	assert.deepEqual(errorBody(invalid), invalid);
	assert.deepEqual(errorBody({ id: 'x' }), { id: 'x' });
	assert.equal(errorBody(null), null);
	assert.equal(errorBody(''), '');
});

// An in-memory stand-in for the parts of a Bull queue the queue tools use.
function fakeQueue(name, process) {
	const listeners = {};
	const jobs = new Map();
	let paused = false;
	let next = 1;
	const queue = {
		name,
		isReady: async () => queue,
		on(event, listener) { (listeners[event] ??= []).push(listener); return queue; },
		emit: (event, ...args) => (listeners[event] ?? []).forEach(listener => listener(...args)),
		async pause() { paused = true; },
		async resume() { paused = false; for (const job of jobs.values()) setImmediate(() => queue.run(job)); },
		async add(...args) {
			const [jobName, data, opts] = typeof args[0] === 'string' ? args : ['__default__', ...args];
			const job = { id: next++, name: jobName, data, opts, state: paused ? 'paused' : 'waiting', remove: async () => { jobs.delete(job.id); } };
			jobs.set(job.id, job);
			if (!paused) setImmediate(() => queue.run(job));
			return job;
		},
		run(job) {
			if (!jobs.has(job.id) || job.state === 'done') return;
			job.state = 'done';
			jobs.delete(job.id);
			const outcome = process(job);
			queue.emit(outcome.failed ? 'global:failed' : 'global:completed', String(job.id), outcome.failed ?? JSON.stringify(outcome.result));
		},
		async getJobs(types) { return [...jobs.values()].filter(job => types.includes(job.state)); },
		async getJob(id) { const job = jobs.get(Number(id)); return job && { ...job, getState: async () => job.state }; },
		get paused() { return paused; },
	};
	return queue;
}

test('queue tools capture jobs while paused, release them and inject jobs', async () => {
	const queue = fakeQueue('db', job => job.data.fail ? { failed: 'boom' } : { result: job.data.n * 2 });
	const captured = await capture(queue, async () => {
		await queue.add('a', { n: 1 });
		await queue.add('skip', { n: 0 });
		await queue.add('a', { n: 2, fail: true });
	}, { match: job => job.name === 'a', count: 2, timeout: 1000 });
	assert.equal(queue.paused, true);
	assert.deepEqual(JSON.parse(JSON.stringify(captured)), [{ id: '1', name: 'a', data: { n: 1 } }, { id: '3', name: 'a', data: { n: 2, fail: true } }]);
	const skipped = (await queue.getJobs(['paused'])).filter(job => job.name === 'skip').map(job => ({ ...captured[0], id: String(job.id) }));
	Object.defineProperty(skipped[0], 'queue', { value: queue });
	await remove(skipped);
	const results = await release(queue, captured, { timeout: 1000 });
	assert.equal(queue.paused, false);
	assert.deepEqual(results.map(({ id, status, result, reason }) => ({ id, status, result, reason })), [{ id: '1', status: 'completed', result: 2, reason: undefined }, { id: '3', status: 'failed', result: undefined, reason: 'boom' }]);
	const injected = await inject(queue, 'deleteDriveFiles', { n: 5 }, { timeout: 1000 });
	assert.equal(injected.status, 'completed');
	assert.equal(injected.result, 10);
	await assert.rejects(capture(queue, async () => {}, { timeout: 50 }), /Timed out capturing 1 db jobs/);
	assert.equal(queue.paused, false, 'a failed capture resumes the queue');
});

test('embeddedAids finds ids generated in a time window inside any string', () => {
	const aid = (time, noise) => (time - Date.UTC(2000, 0, 1)).toString(36).padStart(8, '0') + noise;
	const start = Date.UTC(2026, 11, 8, 5, 0, 0);
	const inside = aid(start + 60000, 'a1');
	const before = aid(start - 7 * 86400000, 'b2');
	const value = {
		message: `Could not find any entity matching: {\n    "id": "${inside}"\n}`,
		nested: [{ text: `{"hookId":"${inside}","other":"${before}"}` }],
		words: 'background processing identicon',
		alias: '<u:wm:x>',
	};
	assert.deepEqual(embeddedAids(value, start, start + 3600000), [inside]);
	assert.deepEqual(embeddedAids({ [inside]: 1 }, start, start + 3600000), [inside]);
	assert.deepEqual(embeddedAids({ id: `${inside}x` }, start, start + 3600000), []);
});
