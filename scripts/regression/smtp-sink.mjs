import { EventEmitter, once } from 'node:events';
import net from 'node:net';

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

const address = argument => /<([^>]*)>/.exec(argument)?.[1] ?? argument.trim().split(/\s+/)[0];

/**
 * Starts a plain SMTP server on 127.0.0.1 with a random port (no STARTTLS, no
 * AUTH) that accepts every message. Each entry of `messages` is
 * `{ envelope: { from, to }, helo, raw, subject, from, to, text, html, normalized }`.
 */
export async function startSmtpSink({ name = 'smtp-sink.invalid' } = {}) {
	const messages = [];
	const events = new EventEmitter();
	const sockets = new Set();
	const server = net.createServer(socket => {
		sockets.add(socket);
		socket.on('close', () => sockets.delete(socket));
		socket.on('error', () => {});
		const reply = line => socket.write(`${line}\r\n`);
		let session = { helo: null, from: null, to: [] };
		let buffer = Buffer.alloc(0);
		let inData = false;
		const command = line => {
			const [verb, ...rest] = line.split(' ');
			const argument = rest.join(' ');
			switch (verb.toUpperCase()) {
				case 'EHLO': session = { helo: argument, from: null, to: [] }; return reply(`250-${name}\r\n250 8BITMIME`);
				case 'HELO': session = { helo: argument, from: null, to: [] }; return reply(`250 ${name}`);
				case 'MAIL': session.from = address(argument.replace(/^FROM:/i, '')); session.to = []; return reply('250 OK');
				case 'RCPT':
					if (session.from === null) return reply('503 MAIL first');
					session.to.push(address(argument.replace(/^TO:/i, ''))); return reply('250 OK');
				case 'DATA':
					if (!session.to.length) return reply('503 RCPT first');
					inData = true; return reply('354 End data with <CR><LF>.<CR><LF>');
				case 'RSET': session = { helo: session.helo, from: null, to: [] }; return reply('250 OK');
				case 'NOOP': return reply('250 OK');
				case 'QUIT': reply('221 Bye'); return socket.end();
				default: return reply('502 Command not implemented');
			}
		};
		const receive = content => {
			const raw = content.toString('utf8').split('\r\n').map(line => line.startsWith('..') ? line.slice(1) : line).join('\r\n');
			const message = { envelope: { from: session.from, to: [...session.to] }, helo: session.helo, raw, ...parseMessage(raw) };
			Object.defineProperty(message, 'normalized', { enumerable: true, get: () => normalizeMessage(message) });
			messages.push(message);
			session = { helo: session.helo, from: null, to: [] };
			reply('250 OK: queued');
			events.emit('message', message);
		};
		socket.on('data', chunk => {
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
					command(line);
				}
			}
		});
		reply(`220 ${name} ESMTP`);
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return {
		host: '127.0.0.1',
		port: server.address().port,
		messages,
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
		async close() {
			for (const socket of sockets) socket.destroy();
			await new Promise(done => server.close(done));
		},
	};
}
