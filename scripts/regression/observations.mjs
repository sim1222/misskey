import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { embeddedAids } from './aid.mjs';

export const appVersion = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
assert.ok(typeof appVersion === 'string' && appVersion.length > 0, 'root package.json must declare version');
const encodedAppVersion = encodeURIComponent(appVersion);

/** Response headers whose normalized value `o.http` records with `observe.headers`. */
const recordedHeaders = ['cache-control', 'content-type', 'content-disposition', 'content-security-policy', 'x-frame-options', 'vary', 'location', 'x-content-type-options'];
/** Response headers whose value differs between runs or builds; only their presence is recorded. */
const presenceHeaders = ['etag', 'last-modified', 'content-length'];
/** Connection-level headers left out of `observe.headerNames`. */
const transportHeaders = ['date', 'connection', 'keep-alive', 'transfer-encoding'];
// Vite names built client files `<name>-<8 characters of hash>.<ext>`; the hash may itself contain `-` or `_`.
const hashedAsset = /\/assets\/([\w.-]+?)-[\w-]{8}\.(\w+(?:\.\w+)*)(?![\w-])/g;

/**
 * `value` with every built client file path `/assets/<name>-<hash>.<ext>`
 * inside its strings replaced by `/assets/<asset:<name>.<ext>>`, so that
 * observations survive a rebuild that changes the hashes. Recurses into
 * arrays and plain objects; other values are returned as they are.
 */
export function normalizeHashedAssets(value) {
	if (typeof value === 'string') return value.replace(hashedAsset, '/assets/<asset:$1.$2>');
	if (Array.isArray(value)) return value.map(normalizeHashedAssets);
	if (value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalizeHashedAssets(item)]));
	return value;
}

const timestamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

export class Observations {
	/**
	 * `settle` runs after every request and before the call returns. v12
	 * endpoints may respond before their own writes finish, so the next request
	 * must not start until the application is idle again. A settle failure is
	 * raised only after the response itself is recorded and checked.
	 */
	constructor(base, { settle = async () => {} } = {}) {
		this.base = base;
		this.settle = settle;
		this.racyFields = new Map();
		this.aliases = new Map();
		this.values = {};
		this.calls = new Map();
		this.started = Date.now();
	}
	alias(value, label) {
		assert.equal(typeof value, 'string');
		this.aliases.set(value, `<${label}>`);
		return value;
	}
	identities(value, key = '') {
		if (typeof value === 'string' && (key === 'id' || key.endsWith('Id'))) {
			if (/^[a-z0-9]{10,24}$/.test(value) && !this.aliases.has(value)) this.alias(value, `id-${this.aliases.size}`);
			if (value.startsWith(`${this.base}/`) && /^\/[0-9a-f-]{36}$/.test(new URL(value).pathname)) this.alias(value, 'generated-activity-id');
		} else if (Array.isArray(value)) value.forEach(v => this.identities(v, key.endsWith('Ids') ? key.slice(0, -1) : key));
		else if (value && typeof value === 'object') Object.entries(value).forEach(([k, v]) => this.identities(v, k));
	}
	/** Id-shaped values that have no alias yet, in order of appearance; creates no aliases. */
	unknownIdentities(value, key = '', found = new Set()) {
		if (typeof value === 'string' && (key === 'id' || key.endsWith('Id')) && /^[a-z0-9]{10,24}$/.test(value) && !this.aliases.has(value)) found.add(value);
		else if (Array.isArray(value)) value.forEach(v => this.unknownIdentities(v, key.endsWith('Ids') ? key.slice(0, -1) : key, found));
		else if (value && typeof value === 'object') Object.entries(value).forEach(([k, v]) => this.unknownIdentities(v, k, found));
		return [...found];
	}
	normalize(value, key = '') {
		if (value instanceof Date) return '<timestamp>';
		if (typeof value === 'string') {
			// These are written within milliseconds of an aliased createdAt, so an equal time means nothing.
			if (['updatedAt', 'lastFetchedAt'].includes(key) && timestamp.test(value)) return '<timestamp>';
			if (this.aliases.has(value)) return this.aliases.get(value);
			if (key === 'qr' && value.startsWith('data:image/png;base64,')) return '<generated-authenticator-qr>';
			if (['token', 'i', 'password', 'publicKey', 'publicKeyPem', 'privateKey', 'secret', 'salt', 'accessToken', 'hash', 'accessKey', 'thumbnailAccessKey', 'webpublicAccessKey'].includes(key) && value.length) {
				this.alias(value, 'generated-secret');
				return '<generated-secret>';
			}
			if (timestamp.test(value)) return '<timestamp>';
			if ((key === 'id' || key.endsWith('Id')) && /^[a-z0-9]{10,24}$/.test(value)) {
				this.alias(value, `id-${this.aliases.size}`);
				return this.aliases.get(value);
			}
			let normalized = value
				.replaceAll(this.base, '<instance>')
				.replaceAll(new URL(this.base).host, '<instance-host>')
				.replaceAll(encodeURIComponent(new URL(this.base).host), '<instance-host-encoded>')
				.replaceAll(appVersion, '<app-version>');
			if (encodedAppVersion !== appVersion) normalized = normalized.replaceAll(encodedAppVersion, '<app-version-encoded>');
			for (const [from, to] of this.aliases) normalized = normalized.replaceAll(from, to);
			return normalized;
		}
		if (Array.isArray(value)) return value.map(item => this.normalize(item, key.endsWith('Ids') ? key.slice(0, -1) : key));
		if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, this.normalize(value[k], k)]));
		return value;
	}
	/**
	 * Marks body fields of one observation whose v12 value races with an
	 * un-awaited write inside the same request. Their presence is still
	 * compared; their value is not, and it creates no aliases.
	 */
	racy(name, fields) {
		this.racyFields.set(name, fields);
	}
	record(name, value) {
		assert.ok(!Object.hasOwn(this.values, name), `Duplicate observation ${name}`);
		const racy = this.racyFields.get(name) ?? [];
		if (racy.length && value?.body && typeof value.body === 'object') {
			value = { ...value, body: { ...value.body } };
			for (const field of racy) if (Object.hasOwn(value.body, field)) value.body[field] = '<racy-in-v12>';
		}
		this.identities(value);
		this.values[name] = this.normalize(value);
	}
	async api(name, endpoint, params = {}, user, expected = 200, errorCode) {
		const response = await fetch(`${this.base}/api/${endpoint}`, {
			method: 'POST', headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ ...params, ...(user ? { i: user.token } : {}) }), signal: AbortSignal.timeout(15000),
		});
		const text = await response.text();
		const unsettled = await this.settle().then(() => null, error => error);
		let body;
		try { body = JSON.parse(text); } catch { body = text; }
		this.calls.set(endpoint, [...(this.calls.get(endpoint) ?? []), { name, status: response.status }]);
		// Record unexpected results too; CI uploads the partial report on failure.
		this.record(name, { status: response.status, contentType: response.headers.get('content-type'), cacheControl: response.headers.get('cache-control'), body });
		assert.equal(response.status, expected, `${name}: ${endpoint}: ${text.slice(0, 1500)}`);
		if (errorCode) assert.equal(body.error?.code, errorCode, name);
		if (unsettled) throw unsettled;
		return body;
	}
	/**
	 * Requests `path` and records its status, content type and body. `init` is
	 * passed to fetch (e.g. `headers`, `body`, `redirect: 'manual'`), except
	 * `observe`, which opts in to more of the response. Passing `observe`
	 * (even `{}`) also normalizes hashed client asset names in everything
	 * recorded (`normalizeHashedAssets`).
	 * - `headers`: the normalized values of `recordedHeaders` and of every
	 *   `access-control-*` header, and `<present>` for `presenceHeaders`;
	 * - `headerNames`: the sorted names of all headers but `transportHeaders`;
	 * - `body`: `'sha256'` records the digest of the body bytes as fetch
	 *   returns them (after any content-encoding is decoded), `'none'` omits
	 *   the body, and a function records `fn(bytes, response)`. By default the
	 *   body is recorded as JSON, or as text when it is not JSON.
	 * Returns the body parsed as JSON, or as text, whatever is recorded.
	 */
	async http(name, path, expected = 200, { observe, ...init } = {}) {
		const response = await fetch(`${this.base}${path}`, { ...init, signal: AbortSignal.timeout(15000) });
		const bytes = Buffer.from(await response.arrayBuffer());
		const text = new TextDecoder().decode(bytes);
		const unsettled = await this.settle().then(() => null, error => error);
		assert.equal(response.status, expected, `${name}: ${text.slice(0, 500)}`);
		let parsed;
		try { parsed = JSON.parse(text); } catch { parsed = text; }
		const observed = { status: response.status, contentType: response.headers.get('content-type') };
		const opted = observe ?? {};
		if (opted.body === 'sha256') observed.body = { sha256: createHash('sha256').update(bytes).digest('hex') };
		else if (typeof opted.body === 'function') observed.body = await opted.body(bytes, response);
		else if (opted.body === undefined) observed.body = parsed;
		else assert.equal(opted.body, 'none', `${name}: unknown body mode ${opted.body}`);
		if (opted.headers) observed.headers = this.responseHeaders(response.headers);
		if (opted.headerNames) observed.headerNames = [...new Set(response.headers.keys())].filter(header => !transportHeaders.includes(header)).sort();
		this.record(name, observe ? normalizeHashedAssets(observed) : observed);
		if (unsettled) throw unsettled;
		return parsed;
	}
	/**
	 * Header values normalized like recorded strings. Ids generated since this
	 * object was created that have no alias become `<generated-id>` without
	 * creating one, so recording headers does not renumber later aliases.
	 */
	responseHeaders(headers) {
		const recorded = {};
		for (const [header, value] of headers) {
			if (presenceHeaders.includes(header)) recorded[header] = '<present>';
			else if (recordedHeaders.includes(header) || header.startsWith('access-control-')) {
				let normalized = this.normalize(value, header);
				for (const id of embeddedAids(normalized, this.started, Date.now())) normalized = normalized.replaceAll(id, '<generated-id>');
				recorded[header] = normalized;
			}
		}
		return recorded;
	}
}

/**
 * Error body without the parts that change between runs: keeps the code, id,
 * message, kind and the internal error's message and code (500 INTERNAL_ERROR),
 * drops its stack, and replaces the fixture directory in messages.
 */
export function errorBody(body, { directory } = {}) {
	if (!body?.error || typeof body.error !== 'object') return body;
	const { info, ...error } = body.error;
	if (!info) return { ...body, error };
	const { e, ...rest } = info;
	const scrub = text => typeof text === 'string' && directory ? text.replaceAll(directory, '<fixture>') : text;
	const internal = e ? Object.fromEntries(Object.entries({ message: scrub(e.message), code: e.code }).filter(([, value]) => value !== undefined)) : undefined;
	return { ...body, error: { ...error, info: { ...rest, ...(internal ? { e: internal } : {}) } } };
}

export function differences(before, after, path = '$') {
	if (JSON.stringify(before) === JSON.stringify(after)) return [];
	if (!before || !after || typeof before !== 'object' || typeof after !== 'object' || Array.isArray(before) !== Array.isArray(after)) return [{ path, before, after }];
	return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort().flatMap(key => differences(before[key], after[key], `${path}.${key}`));
}

export async function verifyBaseline(observations, output, baseline) {
	await writeFile(resolve(output, 'observations.json'), JSON.stringify(observations, null, 2) + '\n');
	if (process.argv.includes('--record')) {
		// Recording produces a candidate only. No command overwrites the reviewed baseline.
		console.log(`Baseline candidate: ${output}/observations.json (review before copying)`);
		return;
	}
	const expected = JSON.parse(await readFile(baseline, 'utf8'));
	const diff = differences(expected, observations);
	await writeFile(resolve(output, 'behavior-diff.json'), JSON.stringify(diff, null, 2) + '\n');
	assert.equal(diff.length, 0, `Behavior changed at ${diff.slice(0, 12).map(d => d.path).join(', ')}; review ${output}/behavior-diff.json`);
}
