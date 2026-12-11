import { createHash, verify } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import https from 'node:https';

const defaultHeaders = ['accept', 'content-type', 'user-agent', 'x-misskey-hook-secret'];
const jsonType = /^application\/([a-z.+-]*\+)?json\b/;
const textType = /^(text\/|application\/(x-www-form-urlencoded|xml|([a-z.+-]*\+)?json)\b)/;

function decodeBody(raw, type = '') {
	if (!raw.length) return null;
	if (jsonType.test(type)) {
		try { return JSON.parse(raw.toString('utf8')); } catch { return raw.toString('utf8'); }
	}
	return textType.test(type) ? raw.toString('utf8') : raw;
}

function encodeResponse({ status = 200, type, body = '', headers = {}, chunked = false } = {}) {
	if (body !== null && typeof body === 'object' && !Buffer.isBuffer(body)) {
		return { status, headers: { 'content-type': type ?? 'application/json', ...headers }, bytes: Buffer.from(JSON.stringify(body)), chunked };
	}
	const bytes = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''));
	return { status, headers: { ...(type ? { 'content-type': type } : {}), ...headers }, bytes, chunked };
}

const conflicts = (a, b) => a.startsWith(b) || b.startsWith(a);

/**
 * Starts an HTTP server on 127.0.0.1 with a random port that answers from a
 * route table and logs every request. It stands in for remote file hosts,
 * ActivityPub peers and webhook receivers. With `tls` (PEM `key` and `cert`,
 * e.g. from tls-fixture.mjs) it serves HTTPS and `origin` is `https://...`.
 *
 * `avoid` lists origins (the fixture's base URL) that must not be a string
 * prefix of this origin or the reverse, because Observations.normalize replaces
 * the base URL inside strings before aliases.
 *
 * A route answers with a fixed `{ status, type, body, headers, chunked }` or
 * with a handler `(request) => response`; an object body is sent as JSON, and
 * `chunked` sends the body without Content-Length (chunked transfer). Unrouted
 * requests get 404. Routes are matched by method (or '*') and by exact
 * pathname or a RegExp on the pathname; the latest route wins.
 *
 * Log entries are `{ method, path, headers, body, status }`, where `headers`
 * holds only the `headers` option's names (Date and signatures change every
 * run) and `body` is parsed JSON, text or a Buffer. The non-enumerable
 * `rawBody` and `allHeaders` keep the exact request for signature checks.
 * @param {{ avoid?: string[], headers?: string[], tls?: { key: string | Buffer, cert: string | Buffer } }} [options]
 */
export async function startLoopback({ avoid = [], headers: logged = defaultHeaders, tls } = {}) {
	const routes = [];
	const requests = [];
	const events = new EventEmitter();
	const handle = async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const rawBody = Buffer.concat(chunks);
		const url = new URL(request.url, 'http://loopback.invalid');
		const entry = {
			method: request.method,
			path: request.url,
			headers: Object.fromEntries(logged.filter(name => request.headers[name] !== undefined).map(name => [name, request.headers[name]])),
			body: decodeBody(rawBody, request.headers['content-type']),
			status: null,
		};
		Object.defineProperty(entry, 'rawBody', { value: rawBody });
		Object.defineProperty(entry, 'allHeaders', { value: request.headers });
		const route = routes.findLast(r => (r.method === '*' || r.method === request.method) && (typeof r.path === 'string' ? r.path === url.pathname : r.path.test(url.pathname)));
		let answer;
		try {
			const result = typeof route?.answer === 'function'
				? await route.answer({ ...entry, query: url.searchParams, rawBody, allHeaders: request.headers })
				: route?.answer ?? { status: 404, type: 'text/plain', body: 'not found' };
			answer = encodeResponse(result);
		} catch (error) {
			answer = encodeResponse({ status: 500, type: 'text/plain', body: `loopback handler failed: ${error.message}` });
		}
		entry.status = answer.status;
		requests.push(entry);
		events.emit('request', entry);
		response.writeHead(answer.status, { ...(answer.chunked ? {} : { 'content-length': answer.bytes.length }), ...answer.headers });
		response.end(request.method === 'HEAD' ? undefined : answer.bytes);
	};
	const server = tls ? https.createServer({ key: tls.key, cert: tls.cert }, handle) : http.createServer(handle);
	let origin;
	for (let attempt = 0; ; attempt++) {
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		origin = `${tls ? 'https' : 'http'}://127.0.0.1:${server.address().port}`;
		if (!avoid.some(other => conflicts(origin, other))) break;
		await new Promise(done => server.close(done));
		if (attempt === 20) throw new Error('No loopback port that is not a prefix of the fixture origin');
	}

	return {
		origin,
		host: new URL(origin).host,
		requests,
		/**
		 * Adds a route; returns a function that removes it.
		 * @param {string} method HTTP method or '*'
		 * @param {string | RegExp} path exact pathname or a pattern on the pathname
		 * @param {Function | { status?: number, type?: string, body?: unknown, headers?: object, chunked?: boolean }} answer
		 */
		route(method, path, answer) {
			const route = { method: method.toUpperCase(), path, answer };
			routes.push(route);
			return () => { const index = routes.indexOf(route); if (index >= 0) routes.splice(index, 1); };
		},
		/** First logged request (past or future) for which `predicate(entry, index)` holds. */
		waitFor(predicate, timeout = 10000) {
			const index = requests.findIndex(predicate);
			if (index >= 0) return Promise.resolve(requests[index]);
			return new Promise((done, reject) => {
				const timer = setTimeout(() => { events.off('request', check); reject(new Error('Timed out waiting for a loopback request')); }, timeout);
				function check(entry) {
					if (!predicate(entry, requests.length - 1)) return;
					clearTimeout(timer);
					events.off('request', check);
					done(entry);
				}
				events.on('request', check);
			});
		},
		async close() {
			server.closeAllConnections();
			await new Promise(done => server.close(done));
		},
	};
}

/**
 * Verifies the draft-cavage HTTP signature (rsa-sha256) and the SHA-256 Digest
 * of a logged request against a PEM public key.
 * @returns {{ keyId: string | null, headers: string[], valid: boolean, digestValid: boolean | null }}
 */
export function verifyHttpSignature(entry, publicKeyPem) {
	const header = entry.allHeaders.signature;
	if (!header) return { keyId: null, headers: [], valid: false, digestValid: null };
	const params = Object.fromEntries([...header.matchAll(/([a-zA-Z]+)="([^"]*)"/g)].map(([, key, value]) => [key, value]));
	const names = (params.headers ?? 'date').split(' ');
	const signingString = names.map(name => name === '(request-target)' ? `(request-target): ${entry.method.toLowerCase()} ${entry.path}` : `${name}: ${entry.allHeaders[name]}`).join('\n');
	const valid = verify('sha256', Buffer.from(signingString), publicKeyPem, Buffer.from(params.signature ?? '', 'base64'));
	const digest = entry.allHeaders.digest;
	const digestValid = digest ? digest === `SHA-256=${createHash('sha256').update(entry.rawBody).digest('base64')}` : null;
	return { keyId: params.keyId ?? null, headers: names, valid, digestValid };
}
