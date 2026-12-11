import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * Size limits with maxFileSize at 256 KiB (262144 bytes), on an application of
 * its own (the shared fixture keeps the default limit): drive/files/create with
 * a file of exactly the limit and of one byte more, sent with Content-Length and
 * with chunked transfer encoding; drive/files/upload-from-url and /proxy with
 * the loopback files listed in `downloads`. After each request the
 * application's temporary directory (its TMPDIR) is listed once it is stable:
 * the number of entries and their kinds, never their names.
 * Every user is prefixed with "ul" and every loopback path with /wm-ul/.
 *
 * Not covered: attachments of remote notes (they are links unless remote files
 * are cached, and are then fetched like upload-from-url) and the drive capacity
 * (upload-envelope).
 */
const limit = 262144;
const label = 'upload-limits';
const boundary = 'wmulboundary5e2f';
const password = 'write-pass-24';

/** Non-image bytes of `size` that start with `text`, so each upload has its own md5. */
function filler(text, size) {
	const bytes = Buffer.alloc(size, 0x2e);
	bytes.write(`wm ul ${text}\n`.slice(0, size));
	return bytes;
}

/** A PNG of exactly `size` bytes: the fixture PNG with a text chunk padded to fit. */
function pngOf(ctx, text, size) {
	const base = ctx.uniquePng(text).length;
	return ctx.uniquePng(`${text}${'.'.repeat(size - base)}`);
}

/** A multipart/form-data body with the token and one file part. */
function multipart(token, filename, bytes) {
	return Buffer.concat([
		Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="i"\r\n\r\n${token}\r\n`),
		Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
		bytes,
		Buffer.from(`\r\n--${boundary}--\r\n`),
	]);
}

/** A request body sent with chunked transfer encoding instead of Content-Length. */
const chunked = bytes => ({
	body: new ReadableStream({
		start(controller) {
			for (let offset = 0; offset < bytes.length; offset += 65536) controller.enqueue(bytes.subarray(offset, offset + 65536));
			controller.close();
		},
	}),
	duplex: 'half',
});

/** Kinds of the entries of a temporary directory: the upload middleware's and the tmp package's. */
const kind = name => /^[0-9a-f]{32}$/.test(name) ? 'upload' : /^tmp-/.test(name) ? 'tmp' : 'other';

function limitsKit(ctx, g) {
	const errorBody = body => ctx.errorBody(body);
	const kit = {
		async call(endpoint, params, user) {
			const response = await fetch(`${g.base}/api/${endpoint}`, {
				method: 'POST', headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ ...params, ...(user ? { i: user.token } : {}) }), signal: AbortSignal.timeout(15000),
			});
			const text = await response.text();
			await g.idle();
			let body;
			try { body = text ? JSON.parse(text) : null; } catch { body = text; }
			return { status: response.status, body };
		},
		async signup(name) {
			const { status, body } = await kit.call('signup', { username: `wm${name}`, password });
			if (status !== 200) throw new Error(`signup wm${name} on ${label}: ${status} ${JSON.stringify(body).slice(0, 300)}`);
			ctx.alias(body.id, `u:wm:${name}`);
			return body;
		},
		/** The entry kinds of the temporary directory once two listings 200 ms apart agree. */
		async temporary() {
			await g.idle();
			let previous = null;
			for (let attempt = 0; attempt < 25; attempt++) {
				const current = JSON.stringify((await readdir(g.tmpDir)).map(kind).sort());
				if (current === previous) return JSON.parse(current);
				previous = current;
				await delay(200);
			}
			throw new Error(`${label}: the temporary directory did not settle`);
		},
		files: async user => (await g.db.query('SELECT count(*)::integer AS n FROM drive_file WHERE "userId" = $1', [user.id])).rows[0].n,
		runtimeErrors: async () => (await g.runtimeErrors()).errors,
		view(status, contentType, body, alias) {
			if (status === 200 && body && typeof body === 'object' && typeof body.id === 'string') {
				ctx.alias(body.id, alias);
				return { status, file: { id: body.id, name: body.name, type: body.type, size: body.size } };
			}
			return { status, contentType, body: body && typeof body === 'object' ? errorBody(body) : body };
		},
	};
	return kit;
}

async function multipartUploads(ctx, g) {
	const kit = limitsKit(ctx, g);
	const user = await kit.signup('ulcreate');
	const steps = [];
	for (const [name, size, transfer] of [
		['exactly the limit with Content-Length', limit, 'length'],
		['one byte over with Content-Length', limit + 1, 'length'],
		['exactly the limit, chunked', limit, 'chunked'],
		['one byte over, chunked', limit + 1, 'chunked'],
	]) {
		const index = steps.length + 1;
		const bytes = multipart(user.token, `wm-ul-${index}.bin`, filler(`create ${index}`, size));
		const response = await fetch(`${g.base}/api/drive/files/create`, {
			method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
			...(transfer === 'chunked' ? chunked(bytes) : { body: bytes }), signal: AbortSignal.timeout(15000),
		});
		const text = await response.text();
		const type = response.headers.get('content-type');
		let parsed = text;
		if (type?.startsWith('application/json')) {
			try { parsed = JSON.parse(text); } catch { /* recorded as text */ }
		}
		const temporary = await kit.temporary();
		steps.push({ name, fileBytes: size, transfer, ...kit.view(response.status, type, parsed, `f:wm:ul-create-${index}`), files: await kit.files(user), temporary });
	}
	return { steps, runtimeErrors: await kit.runtimeErrors() };
}

async function downloads(ctx, g) {
	const kit = limitsKit(ctx, g);
	const start = (await kit.runtimeErrors()).length;
	// [from, to) indices of the runtime errors recorded by a step.
	const windows = [];
	const stepErrors = async from => {
		const errors = await kit.runtimeErrors();
		windows.push([from, errors.length]);
		return errors.slice(from);
	};
	const user = await kit.signup('ulurl');
	const cases = [
		['exactly the limit with Content-Length', limit, false],
		['one byte over with Content-Length', limit + 1, false],
		['exactly the limit, chunked', limit, true],
	];
	const route = (path, body, isChunked, type) => ctx.loopback.route('GET', path, { type, body, chunked: isChunked });
	const fromUrl = [];
	let index = 0;
	for (const [name, size, isChunked] of cases) {
		index++;
		const path = `/wm-ul/url-${index}.bin`;
		route(path, filler(`url ${index}`, size), isChunked, 'application/octet-stream');
		const before = { files: await kit.files(user), errors: (await kit.runtimeErrors()).length };
		const response = await kit.call('drive/files/upload-from-url', { url: `${ctx.loopback.origin}${path}` }, user);
		await ctx.loopback.waitFor(entry => entry.path === path);
		// The download runs after the response; it ends in a file or in a runtime error.
		await ctx.eventually(async () => {
			const settled = await kit.files(user) > before.files || (await kit.runtimeErrors()).length > before.errors;
			if (!settled) throw new Error('download not finished');
		}, `${label} upload-from-url ${name}`);
		const [file] = (await g.db.query('SELECT id, name, type, size FROM drive_file WHERE "userId" = $1 AND src = $2', [user.id, `${ctx.loopback.origin}${path}`])).rows;
		if (file) ctx.alias(file.id, `f:wm:ul-url-${index}`);
		// The step's errors are read once its temporary directory has settled.
		const temporary = await kit.temporary();
		fromUrl.push({
			name, fileBytes: size, transfer: isChunked ? 'chunked' : 'length',
			response: { status: response.status, body: response.body },
			file: file ?? null,
			runtimeErrors: await stepErrors(before.errors),
			temporary,
		});
	}
	const proxy = [];
	for (const [name, size, isChunked] of cases) {
		index++;
		const path = `/wm-ul/proxy-${index}.png`;
		route(path, pngOf(ctx, `wm ul proxy ${index}`, size), isChunked, 'image/png');
		const errors = (await kit.runtimeErrors()).length;
		const response = await fetch(`${g.base}/proxy/image.png?url=${encodeURIComponent(`${ctx.loopback.origin}${path}`)}`, { signal: AbortSignal.timeout(15000) });
		const body = Buffer.from(await response.arrayBuffer());
		const temporary = await kit.temporary();
		proxy.push({
			name, fileBytes: size, transfer: isChunked ? 'chunked' : 'length',
			status: response.status, contentType: response.headers.get('content-type'), bytes: body.length,
			upstreamRequests: ctx.loopback.requests.filter(entry => entry.path === path).length,
			runtimeErrors: await stepErrors(errors),
			temporary,
		});
	}
	// Every runtime error of this scenario belongs to one of its steps.
	const outside = (await kit.runtimeErrors()).filter((_, index) => index >= start && !windows.some(([from, to]) => index >= from && index < to));
	assert.deepEqual(outside, [], `${label}: runtime errors outside the download steps`);
	return { fromUrl, proxy };
}

export default {
	name: 'upload-limits',
	async setup(ctx) {
		return ctx.dedicatedFixture(label, { config: { maxFileSize: limit }, tmpDir: true });
	},
	scenarios(ctx, g) {
		return [
			{ name: 'drive/files/create at and over maxFileSize of 256 KiB', run: () => multipartUploads(ctx, g) },
			{ name: 'upload-from-url and /proxy at and over maxFileSize of 256 KiB', run: () => downloads(ctx, g) },
		];
	},
};
