import { EventEmitter, once } from 'node:events';
import net from 'node:net';
import { TLSSocket, createSecureContext } from 'node:tls';

const crlf = Buffer.from('\r\n');
const dataEnd = Buffer.from('\r\n.\r\n');

function splitHeaders(text) {
	const separator = /\r?\n\r?\n/.exec(text);
	const head = separator ? text.slice(0, separator.index) : text;
	const body = separator ? text.slice(separator.index + separator[0].length) : '';
	const headers = [];
	for (const line of head.split(/\r?\n/)) {
		if (/^[ \t]/.test(line) && headers.length) headers.at(-1)[1] += ` ${line.trim()}`;
		else if (line.includes(':')) headers.push([line.slice(0, line.indexOf(':')).trim().toLowerCase(), line.slice(line.indexOf(':') + 1).trim()]);
	}
	return { headers, body };
}

const headerOf = (headers, name) => headers.find(([key]) => key === name)?.[1];
const parameterOf = (value = '', name) => new RegExp(`;\\s*${name}="?([^";]+)"?`, 'i').exec(value)?.[1];

function decodeQuotedPrintable(text) {
	const bytes = [];
	const source = text.replace(/=\r?\n/g, '');
	for (let i = 0; i < source.length; i++) {
		if (source[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(source.slice(i + 1, i + 3))) { bytes.push(parseInt(source.slice(i + 1, i + 3), 16)); i += 2; }
		else bytes.push(...Buffer.from(source[i], 'utf8'));
	}
	return Buffer.from(bytes).toString('utf8');
}

/** Decodes RFC 2047 encoded words (UTF-8, B or Q) in a header value. */
export function decodeHeader(value = '') {
	return value.replace(/(=\?[^?]+\?[bBqQ]\?[^?]*\?=)\s+(?==\?)/g, '$1').replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_, _charset, encoding, text) =>
		encoding.toUpperCase() === 'B' ? Buffer.from(text, 'base64').toString('utf8') : decodeQuotedPrintable(text.replaceAll('_', ' ')));
}

function decodePart(headers, body) {
	const encoding = (headerOf(headers, 'content-transfer-encoding') ?? '7bit').toLowerCase();
	if (encoding === 'quoted-printable') return decodeQuotedPrintable(body);
	if (encoding === 'base64') return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
	return body;
}

function collectParts(headers, body, parts) {
	const type = headerOf(headers, 'content-type') ?? 'text/plain';
	const boundary = parameterOf(type, 'boundary');
	if (/^multipart\//i.test(type) && boundary) {
		const sections = body.split(new RegExp(`(?:^|\\r?\\n)--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?[ \\t]*(?:\\r?\\n|$)`));
		for (const section of sections.slice(1, -1)) {
			const part = splitHeaders(section);
			collectParts(part.headers, part.body, parts);
		}
		return parts;
	}
	parts.push({ type: type.split(';')[0].trim().toLowerCase(), content: decodePart(headers, body).replace(/\r\n/g, '\n') });
	return parts;
}

/**
 * Parses a (simple) MIME message: headers, decoded Subject/From/To and the first
 * text/plain and text/html parts. Quoted-printable and base64 are decoded.
 */
export function parseMessage(raw) {
	const { headers, body } = splitHeaders(raw);
	const parts = collectParts(headers, body, []);
	return {
		headers,
		subject: decodeHeader(headerOf(headers, 'subject')),
		from: decodeHeader(headerOf(headers, 'from')),
		to: decodeHeader(headerOf(headers, 'to')),
		text: parts.find(part => part.type === 'text/plain')?.content ?? null,
		html: parts.find(part => part.type === 'text/html')?.content ?? null,
	};
}

/**
 * A view of a received message without per-send values: Date and Message-ID
 * headers and MIME boundaries are masked, the client's EHLO name is left out.
 */
export function normalizeMessage({ envelope, raw }) {
	const parsed = parseMessage(raw);
	const boundaries = [...raw.matchAll(/boundary="?([^";\r\n]+)"?/gi)].map(([, boundary]) => boundary);
	const mask = value => boundaries.reduce((text, boundary) => text.replaceAll(boundary, '<boundary>'), value);
	return {
		envelope,
		headers: parsed.headers.map(([name, value]) => [name, name === 'date' ? '<date>' : name === 'message-id' ? '<message-id>' : mask(decodeHeader(value))]),
		subject: parsed.subject,
		from: parsed.from,
		to: parsed.to,
		text: parsed.text,
		html: parsed.html,
	};
}

/** Header lines `[name as sent, value]`, continuation lines unfolded, encoded words kept. */
function headerLines(head) {
	const lines = [];
	for (const line of head.split(/\r?\n/)) {
		if (/^[ \t]/.test(line) && lines.length) lines.at(-1)[1] += ` ${line.trim()}`;
		else if (line.includes(':')) lines.push([line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()]);
	}
	return lines;
}

const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const wireHeaderValue = (name, value) => {
	const key = name.toLowerCase();
	if (key === 'date') return value.replace(/^[A-Z][a-z]{2}, \d{1,2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2}(?= )/, '<date>');
	if (key === 'message-id') return value.replace(/^<([^@>]*)@/, (_, local) => `<${uuid.test(local) ? '<uuid>' : '<local-part>'}@`);
	return value;
};

function wirePart(text) {
	const separator = /\r?\n\r?\n/.exec(text);
	const { headers, body } = splitHeaders(text);
	const view = { headers: headerLines(separator ? text.slice(0, separator.index) : text).map(([name, value]) => [name, wireHeaderValue(name, value)]) };
	const type = headerOf(headers, 'content-type') ?? 'text/plain';
	const boundary = parameterOf(type, 'boundary');
	if (/^multipart\//i.test(type) && boundary) {
		const sections = body.split(new RegExp(`(?:^|\\r?\\n)--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?[ \\t]*(?:\\r?\\n|$)`));
		view.parts = sections.slice(1, -1).map(wirePart);
		return view;
	}
	view.longestLine = Math.max(...body.replace(/\r?\n$/, '').split(/\r?\n/).map(line => line.length));
	view.content = decodePart(headers, body).replace(/\r\n/g, '\n');
	return view;
}

/**
 * The wire form of a received message without per-send values: the header
 * lines of the message and of every MIME part as sent (names in their case,
 * continuation lines unfolded, RFC 2047 encoded words kept), the parts in
 * order, and for each leaf part its longest encoded line and decoded content.
 * Date keeps only its zone, a Message-ID only whether its local part is a UUID,
 * and each boundary becomes `<boundary-n:shape>` (n by first appearance, runs
 * of 8 or more hex digits in the shape as `<hex>`).
 * @param {string} raw the message data
 */
export function wireView(raw) {
	const boundaries = [...new Set([...raw.matchAll(/boundary="?([^";\r\n]+)"?/gi)].map(([, boundary]) => boundary))];
	const labels = new Map(boundaries.map((boundary, index) => [boundary, `<boundary-${index + 1}:${boundary.replace(/[0-9a-f]{8,}/gi, '<hex>')}>`]));
	// Longest first, so that a boundary is never replaced inside a longer one (Part_1 in Part_10).
	const masked = [...boundaries].sort((a, b) => b.length - a.length).reduce((text, boundary) => text.replaceAll(boundary, labels.get(boundary)), raw);
	return wirePart(masked.replace(/\r?\n$/, ''));
}

const address = argument => /<([^>]*)>/.exec(argument)?.[1] ?? argument.trim().split(/\s+/)[0];

const authMechanisms = ['PLAIN', 'LOGIN'];
const decodeBase64 = text => Buffer.from(text, 'base64').toString('utf8');

/** A client command as the transcript keeps it: without the EHLO/HELO name and without AUTH data. */
function transcriptCommand(verb, argument) {
	if (verb === 'EHLO' || verb === 'HELO') return verb;
	if (verb === 'AUTH') {
		const [mechanism, initial] = argument.split(' ');
		return [verb, mechanism.toUpperCase(), ...(initial === undefined ? [] : ['<response>'])].filter(Boolean).join(' ');
	}
	return argument ? `${verb} ${argument}` : verb;
}

/**
 * Starts an SMTP server on 127.0.0.1 with a random port. Each entry of
 * `messages` is `{ envelope: { from, to }, helo, raw, subject, from, to, text, html, normalized }`.
 *
 * Without options it speaks plain SMTP (no STARTTLS, no AUTH) and accepts
 * every message. Opt-in:
 * - `tls` (PEM `key` and `cert`, e.g. from tls-fixture.mjs) offers STARTTLS
 *   until the connection is upgraded; the upgrade forgets the session and AUTH.
 * - `implicitTls` (with `tls`) starts TLS as soon as a client connects, as on
 *   the SMTPS port, and offers no STARTTLS.
 * - `auth` offers AUTH with `mechanisms` (PLAIN and LOGIN by default), answers
 *   235 for `user` and `pass` and 535 for anything else, and refuses MAIL
 *   before a successful AUTH.
 * - `refuse` maps a recipient address to `{ at, reply }`: at 'RCPT' its RCPT
 *   command is answered with `reply`; at 'message' a message for an envelope
 *   that includes it is answered with `reply` at the end of the data and not kept.
 *
 * `transcripts` holds, per connection, the `[command, reply code]` pairs in
 * order: EHLO/HELO without the name, AUTH with the mechanism only and each
 * client response as `<response>`, the message data as `<message>`. A message's
 * non-enumerable `transcript` is its connection's list up to its `<message>`.
 * @param {{ name?: string, tls?: { key: string | Buffer, cert: string | Buffer }, implicitTls?: boolean, auth?: { user: string, pass: string, mechanisms?: ('PLAIN' | 'LOGIN')[] }, refuse?: Record<string, { at: 'RCPT' | 'message', reply: string }> }} [options]
 */
export async function startSmtpSink({ name = 'smtp-sink.invalid', tls, implicitTls = false, auth, refuse = {} } = {}) {
	if (implicitTls && !tls) throw new Error('implicitTls needs tls');
	for (const [recipient, { at, reply }] of Object.entries(refuse)) {
		if (!['RCPT', 'message'].includes(at) || !/^[45]\d\d /.test(reply)) throw new Error(`Unsupported refusal for ${recipient}: ${JSON.stringify({ at, reply })}`);
	}
	const refusal = (stage, recipients) => recipients.map(recipient => refuse[recipient]).find(entry => entry?.at === stage)?.reply;
	const secureContext = tls ? createSecureContext({ key: tls.key, cert: tls.cert }) : null;
	const mechanisms = auth ? (auth.mechanisms ?? authMechanisms).map(mechanism => mechanism.toUpperCase()) : [];
	const unsupported = mechanisms.filter(mechanism => !authMechanisms.includes(mechanism));
	if (unsupported.length) throw new Error(`Unsupported AUTH mechanisms: ${unsupported.join(', ')}`);
	const messages = [];
	const transcripts = [];
	const events = new EventEmitter();
	const sockets = new Set();
	const track = socket => {
		sockets.add(socket);
		socket.on('close', () => sockets.delete(socket));
		socket.on('error', () => {});
	};
	const server = net.createServer(socket => {
		track(socket);
		let stream = socket;
		const transcript = [];
		transcripts.push(transcript);
		const reply = line => stream.write(`${line}\r\n`);
		let session = { helo: null, from: null, to: [] };
		let buffer = Buffer.alloc(0);
		let inData = false;
		let secured = false;
		let authenticated = false;
		// While AUTH waits for a client response: (response, answer) => void.
		let authStep = null;
		const ehlo = () => {
			const lines = [name, '8BITMIME', ...(secureContext && !secured ? ['STARTTLS'] : []), ...(mechanisms.length ? [`AUTH ${mechanisms.join(' ')}`] : [])];
			return lines.map((line, i) => `250${i === lines.length - 1 ? ' ' : '-'}${line}`).join('\r\n');
		};
		const finishAuth = (valid, answer) => {
			authStep = null;
			authenticated = valid;
			answer(valid ? '235 2.7.0 Authentication successful' : '535 5.7.8 Authentication credentials invalid');
		};
		const startAuth = (argument, answer) => {
			const [mechanism, initial] = argument.split(' ');
			const kind = mechanism.toUpperCase();
			if (authenticated) return answer('503 5.5.1 Already authenticated');
			if (!mechanisms.includes(kind)) return answer('504 5.5.4 Unrecognized authentication type');
			if (kind === 'PLAIN') {
				const check = (response, answer) => {
					const [, user, pass, ...rest] = decodeBase64(response).split('\0');
					finishAuth(rest.length === 0 && user === auth.user && pass === auth.pass, answer);
				};
				if (initial !== undefined) return check(initial, answer);
				authStep = check;
				return answer('334 ');
			}
			const askPassword = (user, answer) => {
				authStep = (response, answer) => finishAuth(user === auth.user && decodeBase64(response) === auth.pass, answer);
				answer('334 UGFzc3dvcmQ6');
			};
			if (initial !== undefined) return askPassword(decodeBase64(initial), answer);
			authStep = (response, answer) => askPassword(decodeBase64(response), answer);
			return answer('334 VXNlcm5hbWU6');
		};
		const continueAuth = line => {
			const answer = text => { transcript.push([line === '*' ? '*' : '<response>', Number(text.slice(0, 3))]); reply(text); };
			if (line !== '*') return authStep(line, answer);
			authStep = null;
			return answer('501 5.0.0 Authentication cancelled');
		};
		const startTls = answer => {
			answer('220 2.0.0 Ready to start TLS');
			// RFC 3207: anything sent before the handshake is discarded.
			buffer = Buffer.alloc(0);
			stream.off('data', receiveData);
			stream = new TLSSocket(socket, { isServer: true, secureContext });
			track(stream);
			stream.on('data', receiveData);
			secured = true;
			authenticated = false;
			session = { helo: null, from: null, to: [] };
		};
		const command = line => {
			const [verb, ...rest] = line.split(' ');
			const argument = rest.join(' ');
			const upper = verb.toUpperCase();
			const answer = text => { transcript.push([transcriptCommand(upper, argument), Number(text.slice(0, 3))]); reply(text); };
			switch (upper) {
				case 'EHLO': session = { helo: argument, from: null, to: [] }; return answer(ehlo());
				case 'HELO': session = { helo: argument, from: null, to: [] }; return answer(`250 ${name}`);
				case 'STARTTLS':
					if (!secureContext) break;
					if (secured) return answer('503 5.5.1 TLS already active');
					return startTls(answer);
				case 'AUTH':
					if (!auth) break;
					return startAuth(argument, answer);
				case 'MAIL':
					if (auth && !authenticated) return answer('530 5.7.0 Authentication required');
					session.from = address(argument.replace(/^FROM:/i, '')); session.to = []; return answer('250 OK');
				case 'RCPT': {
					if (session.from === null) return answer('503 MAIL first');
					const recipient = address(argument.replace(/^TO:/i, ''));
					const refused = refusal('RCPT', [recipient]);
					if (refused) return answer(refused);
					session.to.push(recipient); return answer('250 OK');
				}
				case 'DATA':
					if (!session.to.length) return answer('503 RCPT first');
					inData = true; return answer('354 End data with <CR><LF>.<CR><LF>');
				case 'RSET': session = { helo: session.helo, from: null, to: [] }; return answer('250 OK');
				case 'NOOP': return answer('250 OK');
				case 'QUIT': answer('221 Bye'); return stream.end();
			}
			return answer('502 Command not implemented');
		};
		const receive = content => {
			const refused = refusal('message', session.to);
			if (refused) {
				transcript.push(['<message>', Number(refused.slice(0, 3))]);
				session = { helo: session.helo, from: null, to: [] };
				return reply(refused);
			}
			const raw = content.toString('utf8').split('\r\n').map(line => line.startsWith('..') ? line.slice(1) : line).join('\r\n');
			const message = { envelope: { from: session.from, to: [...session.to] }, helo: session.helo, raw, ...parseMessage(raw) };
			Object.defineProperty(message, 'normalized', { enumerable: true, get: () => normalizeMessage(message) });
			transcript.push(['<message>', 250]);
			Object.defineProperty(message, 'transcript', { value: [...transcript] });
			messages.push(message);
			session = { helo: session.helo, from: null, to: [] };
			reply('250 OK: queued');
			events.emit('message', message);
		};
		function receiveData(chunk) {
			buffer = Buffer.concat([buffer, chunk]);
			for (;;) {
				if (inData) {
					// An empty message ends right after the DATA reply.
					const end = buffer.subarray(0, 3).equals(dataEnd.subarray(2)) ? -2 : buffer.indexOf(dataEnd);
					if (end === -1) return;
					const content = end === -2 ? Buffer.alloc(0) : buffer.subarray(0, end + 2);
					buffer = buffer.subarray(end === -2 ? 3 : end + dataEnd.length);
					inData = false;
					receive(content);
				} else {
					const end = buffer.indexOf(crlf);
					if (end === -1) return;
					const line = buffer.subarray(0, end).toString('utf8');
					buffer = buffer.subarray(end + 2);
					if (authStep) continueAuth(line);
					else command(line);
				}
			}
		}
		if (implicitTls) {
			stream = new TLSSocket(socket, { isServer: true, secureContext });
			track(stream);
			secured = true;
		}
		stream.on('data', receiveData);
		reply(`220 ${name} ESMTP`);
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return {
		host: '127.0.0.1',
		port: server.address().port,
		messages,
		transcripts,
		/** Resolves with all messages once at least `count` have been received. */
		waitFor(count, timeout = 10000) {
			if (messages.length >= count) return Promise.resolve(messages);
			return new Promise((done, reject) => {
				const timer = setTimeout(() => { events.off('message', check); reject(new Error(`Timed out waiting for ${count} messages (got ${messages.length})`)); }, timeout);
				function check() {
					if (messages.length < count) return;
					clearTimeout(timer);
					events.off('message', check);
					done(messages);
				}
				events.on('message', check);
			});
		},
		/** Resolves once no client connection is open, so that every transcript is complete. */
		async settled(timeout = 10000) {
			const deadline = Date.now() + timeout;
			while (sockets.size) {
				if (Date.now() > deadline) throw new Error(`${sockets.size} SMTP connections still open`);
				await new Promise(done => setTimeout(done, 10));
			}
		},
		async close() {
			for (const socket of sockets) socket.destroy();
			await new Promise(done => server.close(done));
		},
	};
}
