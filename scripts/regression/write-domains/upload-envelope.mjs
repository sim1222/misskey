/**
 * The multipart envelope of drive/files/create and the drive capacity check.
 * Requests are built by hand (boundary, Content-Disposition parameters, parts
 * and their order) so file names, missing or extra parts and a body that ends
 * early reach the upload middleware exactly as written. Every user is prefixed
 * with "upe" so it cannot meet another domain's fixtures; every file has an
 * owner and every upload sends its own bytes (an upload with the bytes of an
 * earlier file of the same user returns that file).
 *
 * Non-ASCII file names are sent as raw UTF-8, as RFC 5987 `filename*`, as both
 * and in the `name` field; their code points show how each name was decoded.
 * Raw file names holding the text %22, %0A or %0D, and one holding %25, show
 * the same for percent sequences.
 *
 * Not covered: the temporary files the upload middleware writes (they go to the
 * shared OS temporary directory; the upload-limits domain watches those of its
 * own application).
 */
const boundary = 'wmupeboundary7c1d';
const CRLF = '\r\n';
const MiB = 1024 * 1024;
// An id that passes the misskey:id format but exists nowhere.
const unknownId = 'upeunknownid0';

const pick = (object, keys) => object && typeof object === 'object' ? Object.fromEntries(keys.filter(key => key in object).map(key => [key, object[key]])) : object;
const fileView = body => pick(body, ['id', 'name', 'type', 'size', 'md5', 'comment', 'isSensitive', 'folderId']);
// Code points show how a non-ASCII name was decoded and stored.
const codePoints = text => typeof text === 'string' ? [...text].map(char => char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')).join(' ') : null;
/** Non-image bytes of `size` that start with `label`, so each upload has its own md5. */
function filler(label, size) {
	const bytes = Buffer.alloc(size, 0x2e);
	bytes.write(`wm upe ${label}\n`.slice(0, size));
	return bytes;
}

/**
 * A multipart/form-data body. A part is `{ name, filename?, disposition?, type?, body }`:
 * `filename` (when defined) is written as a quoted parameter, `disposition`
 * replaces the whole Content-Disposition value. Headers are written as UTF-8.
 * `closed: false` leaves out the closing delimiter.
 */
function envelope(parts, { closed = true } = {}) {
	const chunks = [];
	for (const { name, filename, disposition, type, body } of parts) {
		const header = disposition ?? `form-data; name="${name}"${filename === undefined ? '' : `; filename="${filename}"`}`;
		const lines = [`Content-Disposition: ${header}`, ...(type ? [`Content-Type: ${type}`] : [])];
		chunks.push(Buffer.from(`--${boundary}${CRLF}${lines.join(CRLF)}${CRLF}${CRLF}`, 'utf8'), Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8'), Buffer.from(CRLF));
	}
	if (closed) chunks.push(Buffer.from(`--${boundary}--${CRLF}`));
	return Buffer.concat(chunks);
}

/** Operations shared by the scenarios, bound to the run's ctx. */
function uploadKit(ctx) {
	const kit = {
		/** Status and file fields of a success (aliasing the file), or status, content type and the error body. */
		view(status, contentType, body, alias) {
			if (status === 200 && body && typeof body === 'object' && typeof body.id === 'string') {
				ctx.alias(body.id, alias);
				return { status, file: fileView(body) };
			}
			return { status, contentType, body: body && typeof body === 'object' ? ctx.errorBody(body) : body };
		},
		/** POSTs a hand-built body to drive/files/create; an error from the upload middleware may not be JSON. */
		async raw(body, alias, contentType = `multipart/form-data; boundary=${boundary}`) {
			const response = await fetch(`${ctx.f.base}/api/drive/files/create`, { method: 'POST', headers: { 'content-type': contentType }, body, signal: AbortSignal.timeout(15000) });
			const text = await response.text();
			await ctx.f.idle();
			const type = response.headers.get('content-type');
			let parsed = text;
			if (type?.startsWith('application/json')) {
				try { parsed = JSON.parse(text); } catch { /* recorded as text */ }
			}
			return kit.view(response.status, type, parsed, alias);
		},
		/** An upload through FormData (the runner's call). */
		async upload(user, bytes, name, alias) {
			const form = new FormData();
			form.set('file', new Blob([bytes], { type: 'application/octet-stream' }), name);
			const response = await ctx.call('drive/files/create', form, user);
			return kit.view(response.status, null, response.body, alias);
		},
		drive: async user => pick((await ctx.call('drive', {}, user)).body, ['capacity', 'usage']),
		files: async user => (await ctx.sql('SELECT count(*)::integer AS n FROM drive_file WHERE "userId" = $1', [user.id]))[0].n,
		failure: response => response.status >= 400 ? { status: response.status, body: ctx.errorBody(response.body) } : { status: response.status },
	};
	return kit;
}

async function fileNames(ctx, kit) {
	const user = await ctx.signup('upenames');
	const steps = [];
	let index = 0;
	for (const { name, filename, field, png = false } of [
		{ name: 'plain filename', filename: 'wm-plain.txt' },
		{ name: 'filename with slashes', filename: 'wm-dir/wm-sub/wm-slash.txt' },
		{ name: 'filename with a backslash', filename: 'wm-dir\\wm-back.txt' },
		{ name: 'filename with an escaped backslash', filename: 'wm-dir\\\\wm-escaped.txt' },
		{ name: 'filename ..', filename: '..' },
		{ name: 'filename with .. inside', filename: 'wm..dots.txt' },
		{ name: 'filename with surrounding spaces', filename: '  wm-spaces.txt  ' },
		{ name: 'empty filename', filename: '' },
		{ name: 'filename blob', filename: 'blob', png: true },
		{ name: 'name field with surrounding spaces', filename: 'wm-field-1.txt', field: '  wm named.txt  ' },
		{ name: 'name field of spaces only', filename: 'wm-field-2.txt', field: '   ' },
		{ name: 'name field blob', filename: 'wm-field-3.txt', field: 'blob' },
		{ name: 'name field with a slash', filename: 'wm-field-4.txt', field: 'wm-dir/wm-field.txt' },
		{ name: 'name field of 200 characters', filename: 'wm-field-5.txt', field: `${'n'.repeat(196)}.txt` },
		{ name: 'name field of 201 characters', filename: 'wm-field-6.txt', field: `${'n'.repeat(197)}.txt` },
	]) {
		index++;
		const body = png ? ctx.uniquePng(`wm upe names ${index}`) : Buffer.from(`wm upe names ${index}\n`);
		const parts = [
			{ name: 'i', body: user.token },
			...(field === undefined ? [] : [{ name: 'name', body: field }]),
			{ name: 'file', filename, type: png ? 'image/png' : 'text/plain', body },
		];
		steps.push({
			name,
			request: { filename, nameField: field === undefined ? null : field.length > 40 ? `<${field.length} characters>` : field },
			...await kit.raw(envelope(parts), `f:wm:upe-names-${index}`),
		});
	}
	return { steps, files: await kit.files(user) };
}

async function envelopeParts(ctx, kit) {
	const user = await ctx.signup('upeparts');
	const token = { name: 'i', body: user.token };
	const file = (label, name = 'file', filename = `wm-${label}.txt`) => ({ name, filename, type: 'text/plain', body: `wm upe parts ${label} ${'x'.repeat(32)}\n` });
	const truncated = envelope([token, file('truncated')], { closed: false });
	const steps = [];
	const step = async (name, result) => { steps.push({ name, ...await result, files: await kit.files(user) }); };
	await step('JSON body', ctx.call('drive/files/create', {}, user).then(response => kit.view(response.status, null, response.body, 'f:wm:upe-parts-json')));
	await step('no file part', kit.raw(envelope([token]), 'f:wm:upe-parts-none'));
	await step('file part without a filename parameter', kit.raw(envelope([token, { name: 'file', type: 'text/plain', body: 'wm upe parts no filename\n' }]), 'f:wm:upe-parts-no-filename'));
	await step('file part under another field name', kit.raw(envelope([token, file('other-field', 'upload')]), 'f:wm:upe-parts-other-field'));
	await step('two file parts', kit.raw(envelope([token, file('first'), file('second')]), 'f:wm:upe-parts-two'));
	// Content-Length matches the bytes sent; the body stops inside the file part, before any closing delimiter.
	await step('body ending inside the file part', kit.raw(truncated.subarray(0, truncated.length - 20), 'f:wm:upe-parts-truncated'));
	await step('multipart content type without a boundary', kit.raw(envelope([token, file('no-boundary')]), 'f:wm:upe-parts-no-boundary', 'multipart/form-data'));
	await step('valid upload after the others', kit.raw(envelope([token, file('valid')]), 'f:wm:upe-parts-valid'));
	return steps;
}

/**
 * The capacity check sums the sizes of the user's files; a user without files
 * has no sum. `drive` reports the capacity of the user as the token cache first
 * saw it, so the override is set after that first read here.
 */
async function capacityFirstUpload(ctx, kit) {
	const { admin, remote } = ctx.seed.users;
	const user = await ctx.signup('upecapfirst');
	ctx.alias(unknownId, 'unknown-id');
	const override = (userId, overrideMb, caller = admin) => ctx.call('admin/drive-capacity-override', { userId, overrideMb }, caller).then(kit.failure);
	const beforeOverride = await kit.drive(user);
	const response = await override(user.id, 1);
	const afterOverride = await kit.drive(user);
	const larger = filler('cap first larger', MiB + 1);
	const uploads = {
		largerThanCapacity: await kit.upload(user, larger, 'wm-cap-larger.bin', 'f:wm:upe-cap-larger'),
		oneByte: await kit.upload(user, Buffer.from('a'), 'wm-cap-one.bin', 'f:wm:upe-cap-one'),
		sameBytesAsTheFirst: await kit.upload(user, larger, 'wm-cap-larger-again.bin', 'f:wm:upe-cap-larger-again'),
	};
	return {
		beforeOverride,
		override: response,
		afterOverride,
		uploads,
		end: await kit.drive(user),
		rows: await ctx.sql('SELECT name, size FROM drive_file WHERE "userId" = $1 ORDER BY name', [user.id]),
		overrideColumn: (await ctx.sql('SELECT "driveCapacityOverrideMb" FROM "user" WHERE id = $1', [user.id]))[0].driveCapacityOverrideMb,
		errors: {
			unknownUser: await override(unknownId, 1),
			remoteUser: await override(remote.id, 1),
			byTheUser: await override(user.id, 1, user),
		},
		logs: (await ctx.sql('SELECT type, info FROM moderation_log WHERE type = $1 AND info ->> \'targetId\' = $2', ['change-drive-capacity-override', user.id])).length,
	};
}

/** Override set before the user's first authenticated call, so `drive` reports it. */
async function capacityBoundary(ctx, kit) {
	const { admin } = ctx.seed.users;
	const user = await ctx.signup('upecapedge');
	const override = overrideMb => ctx.call('admin/drive-capacity-override', { userId: user.id, overrideMb }, admin).then(kit.failure);
	const set = await override(1);
	const start = await kit.drive(user);
	const first = await kit.upload(user, filler('cap edge first', 1000), 'wm-cap-first.bin', 'f:wm:upe-cap-first');
	const afterFirst = await kit.drive(user);
	// usage + size equals the capacity.
	const exact = await kit.upload(user, filler('cap edge exact', MiB - 1000), 'wm-cap-exact.bin', 'f:wm:upe-cap-exact');
	const atCapacity = await kit.drive(user);
	const oneMore = await kit.upload(user, Buffer.from('b'), 'wm-cap-one-more.bin', 'f:wm:upe-cap-one-more');
	const cleared = await override(null);
	const afterClear = await kit.upload(user, Buffer.from('c'), 'wm-cap-after-clear.bin', 'f:wm:upe-cap-after-clear');
	return {
		set, start, first, afterFirst, exact, atCapacity, oneMore, cleared, afterClear,
		end: await kit.drive(user),
		rows: await ctx.sql('SELECT name, size FROM drive_file WHERE "userId" = $1 ORDER BY name', [user.id]),
	};
}

export default {
	name: 'upload-envelope',
	scenarios(ctx) {
		const kit = uploadKit(ctx);
		const scenario = (name, run) => ({ name, run: () => run(ctx, kit) });
		return [
			scenario('drive/files/create with hand-built multipart file names and name fields', fileNames),
			scenario('drive/files/create with missing, extra and broken multipart parts', envelopeParts),
			scenario('admin/drive-capacity-override of 1 MB for a user without files', capacityFirstUpload),
			scenario('admin/drive-capacity-override of 1 MB with uploads up to and past it', capacityBoundary),
			scenario('drive/files/create with non-ASCII file names', nonAsciiNames),
			scenario('drive/files/create with percent sequences in a raw file name', percentSequenceNames),
		];
	},
};

async function nonAsciiNames(ctx, kit) {
	const user = await ctx.signup('upeutf8');
	const name = 'wm-é-ワ';
	const steps = [];
	let index = 0;
	for (const { label, disposition, filename, field } of [
		{ label: 'raw UTF-8 in filename', disposition: `form-data; name="file"; filename="${name}.txt"` },
		{ label: 'filename* only', disposition: `form-data; name="file"; filename*=UTF-8''${encodeURIComponent(name)}-star.txt` },
		{ label: 'filename and filename*', disposition: `form-data; name="file"; filename="wm-fallback.txt"; filename*=UTF-8''${encodeURIComponent(name)}-both.txt` },
		{ label: 'ASCII filename with a non-ASCII name field', filename: 'wm-ascii.txt', field: `${name}-field.txt` },
	]) {
		index++;
		const parts = [
			{ name: 'i', body: user.token },
			...(field === undefined ? [] : [{ name: 'name', body: field }]),
			{ name: 'file', filename, disposition, type: 'text/plain', body: `wm upe utf8 ${index}\n` },
		];
		const result = await kit.raw(envelope(parts), `f:wm:upe-utf8-${index}`);
		steps.push({ name: label, ...result, ...(result.file ? { nameCodePoints: codePoints(result.file.name) } : {}) });
	}
	return steps;
}

async function percentSequenceNames(ctx, kit) {
	const user = await ctx.signup('upepct');
	const steps = [];
	let index = 0;
	for (const [label, filename] of [
		['%22 on both sides of a letter', 'wm-%22q%22.txt'],
		['%0A between two letters', 'wm-a%0Ab.txt'],
		['%0D between two letters', 'wm-a%0Db.txt'],
		['%25 between two letters', 'wm-a%25b.txt'],
	]) {
		index++;
		const parts = [
			{ name: 'i', body: user.token },
			{ name: 'file', disposition: `form-data; name="file"; filename="${filename}"`, type: 'text/plain', body: `wm upe pct ${index}\n` },
		];
		const result = await kit.raw(envelope(parts), `f:wm:upe-pct-${index}`);
		steps.push({ name: label, sent: filename, ...result, ...(result.file ? { nameCodePoints: codePoints(result.file.name) } : {}) });
	}
	return steps;
}
