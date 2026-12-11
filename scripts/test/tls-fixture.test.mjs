import assert from 'node:assert/strict';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { once } from 'node:events';
import { access, readFile } from 'node:fs/promises';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import tls from 'node:tls';
import { startLoopback } from '../regression/loopback-server.mjs';
import { startSmtpSink } from '../regression/smtp-sink.mjs';
import { createTlsFixture } from '../regression/tls-fixture.mjs';

// The TLS fixture and the servers that take its certificate (loopback HTTPS,
// SMTP STARTTLS), with the SMTP sink's other opt-in options (AUTH, transcripts).

const twoDays = 2 * 24 * 60 * 60 * 1000;
const auth = { user: 'mailer', pass: 'secret pass' };
const plain = (user, pass) => Buffer.from(`\0${user}\0${pass}`).toString('base64');
const base64 = text => Buffer.from(text).toString('base64');

/** An SMTP client that sends one line at a time and can switch to TLS after STARTTLS. */
async function smtpClient(port) {
	const raw = net.connect(port, '127.0.0.1');
	let socket = raw;
	let received = '';
	const collect = data => { received += data; };
	raw.setEncoding('utf8');
	raw.on('data', collect);
	// Consumes one complete reply (its last line is "<code> text") from the front and returns it.
	const expect = async code => {
		const deadline = Date.now() + 2000;
		for (;;) {
			const match = /^(?:\d{3}-[^\r\n]*\r\n)*(\d{3}) [^\r\n]*\r\n/.exec(received);
			if (match) { received = received.slice(match[0].length); assert.equal(match[1], code, match[0]); return match[0]; }
			assert.ok(Date.now() < deadline, `no ${code} reply (got ${JSON.stringify(received)})`);
			await new Promise(done => setTimeout(done, 5));
		}
	};
	await expect('220');
	return {
		send(line, code) {
			socket.write(`${line}\r\n`);
			return expect(code);
		},
		async upgrade(ca) {
			raw.off('data', collect);
			socket = tls.connect({ socket: raw, ca, host: '127.0.0.1' });
			socket.on('error', () => {});
			await once(socket, 'secureConnect', { signal: AbortSignal.timeout(5000) });
			socket.setEncoding('utf8');
			socket.on('data', collect);
		},
		close() {
			socket.destroy();
			raw.destroy();
		},
	};
}

test('createTlsFixture makes a two-day CA and a server certificate for 127.0.0.1, and removes them', async () => {
	const fixture = await createTlsFixture();
	try {
		assert.ok(fixture.dir.startsWith(tmpdir()));
		assert.equal(await readFile(fixture.caPath, 'utf8'), fixture.caPem);
		const ca = new X509Certificate(fixture.caPem);
		const cert = new X509Certificate(fixture.certPem);
		assert.equal(ca.ca, true);
		assert.equal(cert.ca, false);
		assert.ok(cert.checkIssued(ca));
		assert.ok(cert.verify(ca.publicKey));
		assert.equal(cert.subjectAltName, 'IP Address:127.0.0.1');
		assert.equal(cert.checkIP('127.0.0.1'), '127.0.0.1');
		assert.equal(cert.checkHost('localhost'), undefined);
		assert.ok(cert.checkPrivateKey(createPrivateKey(fixture.keyPem)));
		for (const certificate of [ca, cert]) {
			assert.ok(certificate.validFromDate.getTime() <= Date.now() + 60000);
			assert.ok(Math.abs(certificate.validToDate - certificate.validFromDate - twoDays) <= 60000, certificate.validTo);
		}
	} finally { await fixture.cleanup(); }
	await assert.rejects(access(fixture.dir), { code: 'ENOENT' });
	await fixture.cleanup();
});

test('loopback serves HTTPS with the fixture certificate when asked', async () => {
	const fixture = await createTlsFixture();
	const loopback = await startLoopback({ tls: { key: fixture.keyPem, cert: fixture.certPem } });
	try {
		assert.match(loopback.origin, /^https:\/\/127\.0\.0\.1:\d+$/);
		assert.equal(loopback.host, loopback.origin.slice('https://'.length));
		loopback.route('GET', '/actor', { type: 'application/activity+json', body: { id: 'actor' } });
		const get = options => new Promise((done, reject) => {
			https.get(`${loopback.origin}/actor`, { headers: { accept: '*/*' }, agent: false, ...options }, response => {
				const chunks = [];
				response.on('data', chunk => chunks.push(chunk));
				response.on('end', () => done({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
			}).on('error', reject);
		});
		assert.deepEqual(await get({ ca: fixture.caPem }), { status: 200, body: '{"id":"actor"}' });
		await assert.rejects(get({}), error => ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'].includes(error.code));
		assert.deepEqual(JSON.parse(JSON.stringify(loopback.requests)), [{ method: 'GET', path: '/actor', headers: { accept: '*/*' }, body: null, status: 200 }]);
	} finally {
		await loopback.close();
		await fixture.cleanup();
	}
});

test('smtp sink without options offers neither STARTTLS nor AUTH and still records a transcript', async () => {
	const sink = await startSmtpSink();
	const client = await smtpClient(sink.port);
	try {
		assert.equal(await client.send('EHLO client.invalid', '250'), '250-smtp-sink.invalid\r\n250 8BITMIME\r\n');
		await client.send(`AUTH PLAIN ${plain(auth.user, auth.pass)}`, '502');
		await client.send('STARTTLS', '502');
		await client.send('MAIL FROM:<a@example.invalid>', '250');
		await client.send('QUIT', '221');
	} finally { client.close(); }
	try {
		assert.deepEqual(sink.transcripts, [[['EHLO', 250], ['AUTH PLAIN <response>', 502], ['STARTTLS', 502], ['MAIL FROM:<a@example.invalid>', 250], ['QUIT', 221]]]);
	} finally { await sink.close(); }
});

test('smtp sink checks AUTH PLAIN and LOGIN when asked and records only the mechanism and the reply', async () => {
	await assert.rejects(startSmtpSink({ auth: { ...auth, mechanisms: ['PLAIN', 'CRAM-MD5'] } }), /Unsupported AUTH mechanisms: CRAM-MD5/);
	const sink = await startSmtpSink({ auth });
	try {
		const client = await smtpClient(sink.port);
		try {
			assert.equal(await client.send('EHLO client.invalid', '250'), '250-smtp-sink.invalid\r\n250-8BITMIME\r\n250 AUTH PLAIN LOGIN\r\n');
			await client.send('MAIL FROM:<a@example.invalid>', '530');
			await client.send('AUTH CRAM-MD5', '504');
			await client.send(`AUTH PLAIN ${plain(auth.user, 'wrong')}`, '535');
			await client.send('AUTH LOGIN', '334');
			await client.send(base64(auth.user), '334');
			await client.send('*', '501');
			await client.send('AUTH LOGIN', '334');
			await client.send(base64(auth.user), '334');
			await client.send(base64(auth.pass), '235');
			await client.send('AUTH PLAIN', '503');
			await client.send('MAIL FROM:<a@example.invalid>', '250');
			await client.send('RCPT TO:<b@example.invalid>', '250');
			await client.send('DATA', '354');
			await client.send('Subject: s\r\n\r\nbody\r\n.', '250');
			await client.send('QUIT', '221');
		} finally { client.close(); }
		const [message] = await sink.waitFor(1);
		const transcript = [
			['EHLO', 250], ['MAIL FROM:<a@example.invalid>', 530], ['AUTH CRAM-MD5', 504], ['AUTH PLAIN <response>', 535],
			['AUTH LOGIN', 334], ['<response>', 334], ['*', 501],
			['AUTH LOGIN', 334], ['<response>', 334], ['<response>', 235], ['AUTH PLAIN', 503],
			['MAIL FROM:<a@example.invalid>', 250], ['RCPT TO:<b@example.invalid>', 250], ['DATA', 354], ['<message>', 250],
		];
		assert.deepEqual(message.transcript, transcript);
		assert.equal(Object.keys(message).includes('transcript'), false);
		assert.equal(message.subject, 's');
		// Another connection: PLAIN with the response after an empty challenge, and LOGIN with an initial response.
		const second = await smtpClient(sink.port);
		try {
			await second.send('EHLO client.invalid', '250');
			await second.send('AUTH PLAIN', '334');
			await second.send(plain(auth.user, auth.pass), '235');
		} finally { second.close(); }
		const third = await smtpClient(sink.port);
		try {
			await third.send('EHLO client.invalid', '250');
			await third.send(`AUTH LOGIN ${base64('someone')}`, '334');
			await third.send(base64(auth.pass), '535');
		} finally { third.close(); }
		assert.deepEqual(sink.transcripts, [
			[...transcript, ['QUIT', 221]],
			[['EHLO', 250], ['AUTH PLAIN', 334], ['<response>', 235]],
			[['EHLO', 250], ['AUTH LOGIN <response>', 334], ['<response>', 535]],
		]);
		const recorded = JSON.stringify(sink.transcripts);
		for (const secret of ['client.invalid', auth.user, auth.pass, base64(auth.user), base64(auth.pass), plain(auth.user, auth.pass), base64('someone')]) assert.equal(recorded.includes(secret), false, secret);
	} finally { await sink.close(); }
	const loginOnly = await startSmtpSink({ auth: { ...auth, mechanisms: ['login'] } });
	try {
		const client = await smtpClient(loginOnly.port);
		try {
			assert.equal(await client.send('EHLO client.invalid', '250'), '250-smtp-sink.invalid\r\n250-8BITMIME\r\n250 AUTH LOGIN\r\n');
			await client.send(`AUTH PLAIN ${plain(auth.user, auth.pass)}`, '504');
		} finally { client.close(); }
	} finally { await loginOnly.close(); }
});

test('smtp sink upgrades with STARTTLS when asked and forgets what came before', async () => {
	const fixture = await createTlsFixture();
	const sink = await startSmtpSink({ tls: { key: fixture.keyPem, cert: fixture.certPem }, auth });
	try {
		const client = await smtpClient(sink.port);
		try {
			assert.equal(await client.send('EHLO before.invalid', '250'), '250-smtp-sink.invalid\r\n250-8BITMIME\r\n250-STARTTLS\r\n250 AUTH PLAIN LOGIN\r\n');
			await client.send(`AUTH PLAIN ${plain(auth.user, auth.pass)}`, '235');
			// A command sent along with STARTTLS, before the handshake, is dropped.
			await client.send('STARTTLS\r\nNOOP', '220');
			await client.upgrade(fixture.caPem);
			assert.equal(await client.send('EHLO client.invalid', '250'), '250-smtp-sink.invalid\r\n250-8BITMIME\r\n250 AUTH PLAIN LOGIN\r\n');
			await client.send('STARTTLS', '503');
			await client.send('MAIL FROM:<a@example.invalid>', '530');
			await client.send(`AUTH PLAIN ${plain(auth.user, auth.pass)}`, '235');
			await client.send('MAIL FROM:<a@example.invalid>', '250');
			await client.send('RCPT TO:<b@example.invalid>', '250');
			await client.send('DATA', '354');
			await client.send('Subject: over TLS\r\n\r\nbody\r\n.', '250');
			await client.send('QUIT', '221');
		} finally { client.close(); }
		const [message] = await sink.waitFor(1);
		assert.equal(message.helo, 'client.invalid');
		assert.equal(message.subject, 'over TLS');
		assert.deepEqual(message.transcript, [
			['EHLO', 250], ['AUTH PLAIN <response>', 235], ['STARTTLS', 220],
			['EHLO', 250], ['STARTTLS', 503], ['MAIL FROM:<a@example.invalid>', 530], ['AUTH PLAIN <response>', 235],
			['MAIL FROM:<a@example.invalid>', 250], ['RCPT TO:<b@example.invalid>', 250], ['DATA', 354], ['<message>', 250],
		]);
	} finally {
		await sink.close();
		await fixture.cleanup();
	}
});

test('smtp sink with implicitTls speaks TLS from the first byte and offers no STARTTLS', async () => {
	const fixture = await createTlsFixture();
	const sink = await startSmtpSink({ tls: { key: fixture.keyPem, cert: fixture.certPem }, implicitTls: true, auth });
	try {
		const socket = tls.connect({ port: sink.port, host: '127.0.0.1', ca: fixture.caPem });
		socket.on('error', () => {});
		await once(socket, 'secureConnect', { signal: AbortSignal.timeout(5000) });
		let received = '';
		socket.setEncoding('utf8');
		socket.on('data', data => { received += data; });
		const reply = async (line, pattern) => {
			if (line !== null) socket.write(`${line}\r\n`);
			const deadline = Date.now() + 2000;
			while (!pattern.test(received)) {
				assert.ok(Date.now() < deadline, `no reply matching ${pattern} (got ${JSON.stringify(received)})`);
				await new Promise(done => setTimeout(done, 5));
			}
			const text = received;
			received = '';
			return text;
		};
		assert.equal(await reply(null, /^220 .*\r\n$/), '220 smtp-sink.invalid ESMTP\r\n');
		assert.equal(await reply('EHLO client.invalid', /^250 .*\r\n$/m), '250-smtp-sink.invalid\r\n250-8BITMIME\r\n250 AUTH PLAIN LOGIN\r\n');
		assert.match(await reply('STARTTLS', /\r\n$/), /^503 /);
		assert.match(await reply(`AUTH PLAIN ${plain(auth.user, auth.pass)}`, /\r\n$/), /^235 /);
		assert.match(await reply('QUIT', /\r\n$/), /^221 /);
		socket.destroy();
		await sink.settled();
		assert.deepEqual(sink.transcripts, [[['EHLO', 250], ['STARTTLS', 503], ['AUTH PLAIN <response>', 235], ['QUIT', 221]]]);
		// A plain client gets no greeting it can read: the server waits for a TLS handshake.
		const plainClient = net.connect(sink.port, '127.0.0.1');
		let plainReceived = '';
		plainClient.setEncoding('latin1');
		plainClient.on('data', data => { plainReceived += data; });
		plainClient.on('error', () => {});
		await once(plainClient, 'connect');
		await new Promise(done => setTimeout(done, 200));
		assert.equal(plainReceived.includes('220 '), false);
		plainClient.destroy();
	} finally {
		await sink.close();
		await fixture.cleanup();
	}
});
