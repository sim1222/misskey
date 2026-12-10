import assert from 'node:assert/strict';
import http from 'node:http';

const origin = 'https://origin.example.invalid';
// Registry scopes only accept [a-zA-Z0-9_].
const scope = ['regression_transport'];
// 16 characters take the native-token lookup, which finds no user.
const invalidToken = 'transport0000000';
// koa-bodyparser's default JSON limit ('1mb').
const jsonLimit = 1024 * 1024;

/** Records `/api/meta` responses without their content, which other observations already cover. */
const metaBody = () => '<meta>';

/** The keys and array lengths of a JSON body; chart values depend on time and earlier requests. */
const jsonShape = bytes => shapeOf(JSON.parse(bytes.toString()));
function shapeOf(value) {
	if (Array.isArray(value)) return `array(${value.length})`;
	if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, shapeOf(value[key])]));
	return typeof value;
}

/** The body of a JSON parse failure, whose wording comes from the V8 version in use when it is echoed. */
function jsonParseError(bytes) {
	const text = bytes.toString();
	return /JSON/.test(text) ? '<json-parse-error>' : text;
}

/**
 * Observes the Koa layer in front of every `/api` endpoint — CORS, caching
 * headers, routing and body parsing — apart from what the endpoints do.
 * Every request carries a fixed cross-site `Origin`. It writes only registry
 * items that it removes again, so it may run after the database snapshot.
 */
export async function apiTransport(f, o, { alice }) {
	const send = (name, path, expected, { headers = {}, ...init } = {}, body) => o.http(`api transport ${name}`, path, expected, {
		...init, headers: { origin, ...headers }, observe: { headers: true, headerNames: true, body },
	});
	const post = (name, endpoint, expected, payload, { headers = {}, body } = {}) => send(name, `/api/${endpoint}`, expected, {
		method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof payload === 'string' ? payload : JSON.stringify(payload),
	}, body);

	for (const endpoint of ['notes/create', 'signin', 'drive/files/create']) {
		await send(`preflight ${endpoint}`, `/api/${endpoint}`, 204, { method: 'OPTIONS', headers: { 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } });
	}
	await send('OPTIONS without a request method', '/api/notes/create', 404, { method: 'OPTIONS' });
	await post('meta', 'meta', 200, {}, { body: metaBody });

	await post('no content', 'i/registry/set', 204, { i: alice.token, key: 'transport', scope, value: 1 });
	await post('no content removal', 'i/registry/remove', 204, { i: alice.token, key: 'transport', scope });

	await post('invalid param', 'notes/show', 400, { noteId: '../x' });
	await post('invalid token', 'i', 403, { i: invalidToken });
	await post('credential required', 'i', 401, {});
	await post('admin only', 'admin/meta', 400, { i: alice.token });

	await post('malformed JSON', 'meta', 400, '{"a":', { body: jsonParseError });
	await post('JSON that is not an object or array', 'meta', 400, 'abc');
	await post('JSON body sent as text/plain', 'meta', 200, '{}', { headers: { 'content-type': 'text/plain' }, body: metaBody });
	await post('empty body', 'meta', 200, '', { body: metaBody });
	await post('array body', 'meta', 400, '[]');

	const registryBody = size => {
		const skeleton = { i: alice.token, key: 'transport-big', scope, value: '' };
		const body = JSON.stringify({ ...skeleton, value: 'x'.repeat(size - Buffer.byteLength(JSON.stringify(skeleton))) });
		assert.equal(Buffer.byteLength(body), size);
		return body;
	};
	await postUnread(o, 'api transport payload over the limit', '/api/i/registry/set', 413, { origin, 'content-type': 'application/json' }, registryBody(jsonLimit + 1));
	o.record('api transport payload over the limit stores nothing', (await f.db.query("SELECT count(*)::integer AS n FROM registry_item WHERE key = 'transport-big'")).rows[0].n);
	await post('payload at the limit', 'i/registry/set', 204, registryBody(jsonLimit));
	await post('payload at the limit removal', 'i/registry/remove', 204, { i: alice.token, key: 'transport-big', scope });

	await post('unknown endpoint', 'no-such-endpoint', 404, {});
	await send('unknown endpoint by GET', '/api/no-such-endpoint', 404);
	await send('GET on a POST-only endpoint', '/api/notes/create', 405);

	await post('underscore alias', 'notes/local_timeline', 403, { i: invalidToken });
	await send('underscore alias by GET', '/api/notes/local_timeline', 405);
	await send('underscore alias of a GET endpoint', '/api/charts/ap_request?span=day', 200, {}, jsonShape);

	await send('anonymous GET', '/api/charts/notes?span=day', 200, {}, jsonShape);
	await send('authenticated GET', `/api/charts/notes?span=day&i=${alice.token}`, 200, {}, jsonShape);
	await send('GET parameter that cannot be cast', '/api/charts/notes?span=day&limit=abc', 400);
	await send('GET parameter cast from a string', '/api/charts/notes?span=day&limit=1', 200, {}, jsonShape);

	// A dedicated client address keeps this attempt out of the other sign-ins' rate limits.
	await post('signin', 'signin', 404, { username: 'transport-nobody', password: 'x' }, { headers: { 'x-forwarded-for': '192.0.2.80' } });

	// The peers query has no ORDER BY.
	await send('peers', '/api/v1/instance/peers', 200, {}, bytes => JSON.parse(bytes.toString()).sort());
	await post('peers by POST', 'v1/instance/peers', 404, {});
}

/**
 * POSTs `body` with node:http and records the response like `o.http` with
 * `observe.headers` and `observe.headerNames`. The server may answer before it reads the body and then
 * drop the connection, which fetch reports as a failure; errors after the
 * response has arrived are ignored here.
 */
async function postUnread(o, name, path, expected, headers, body) {
	const { response, bytes } = await new Promise((resolve, reject) => {
		let answered = false;
		const request = http.request(`${o.base}${path}`, { method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(body) } }, response => {
			answered = true;
			const chunks = [];
			response.on('data', chunk => chunks.push(chunk));
			response.on('end', () => resolve({ response, bytes: Buffer.concat(chunks) }));
			response.on('error', reject);
		});
		request.on('error', error => { if (!answered) reject(error); });
		request.setTimeout(15000, () => request.destroy(new Error(`${name}: timed out`)));
		request.end(body);
	});
	const unsettled = await o.settle().then(() => null, error => error);
	const text = bytes.toString();
	let parsed;
	try { parsed = JSON.parse(text); } catch { parsed = text; }
	// The same header names as `observe.headerNames`, which leaves out these connection-level headers.
	const headerNames = Object.keys(response.headers).filter(header => !['date', 'connection', 'keep-alive', 'transfer-encoding'].includes(header)).sort();
	o.record(name, { status: response.statusCode, contentType: response.headers['content-type'] ?? null, body: parsed, headers: o.responseHeaders(Object.entries(response.headers)), headerNames });
	assert.equal(response.statusCode, expected, `${name}: ${text.slice(0, 500)}`);
	if (unsettled) throw unsettled;
}
