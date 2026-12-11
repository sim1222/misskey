import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { eventually, fixture, notified, requireBackend, root } from './harness.mjs';
import { Observations, errorBody, verifyBaseline } from './observations.mjs';
import { embeddedAids } from './aid.mjs';
import { coverage } from './coverage.mjs';
import { imageFacts } from './image-facts.mjs';
import { startLoopback } from './loopback-server.mjs';
import { capture, release } from './queue-tools.mjs';
import { fixtureQueues, remoteActor } from './remote-actor.mjs';
import { keyShape, startS3Stub } from './s3-stub.mjs';
import { createTlsFixture } from './tls-fixture.mjs';

/**
 * Configuration variants: each variant starts the application with a few
 * configuration keys (see validateConfigOverrides in harness.mjs), fixture
 * options or meta settings changed on a small seed of its own, and pins what
 * they change. Observation names start with the variant name, so all variants
 * share config-variants-baseline.json and a run compares only its own entries.
 *
 *   config-variants.mjs --variant media-proxy|object-storage|redis-default-prefix [--record]
 */
const { WebSocket } = requireBackend('ws');
const AS = 'https://www.w3.org/ns/activitystreams';
const PUBLIC = `${AS}#Public`;
const password = 'config-pass-24';
const sharedBaseline = resolve(root, 'scripts/regression/config-variants-baseline.json');
const mediaProxy = 'https://media-proxy.example.invalid/proxy';

/**
 * URLs of remote drive files when `mediaProxy` is configured: note and user
 * packs, the avatar redirect, the owner's and moderators' file packs (raw `url`,
 * proxied `thumbnailUrl`), and notifications, for a cached and a linked remote
 * file, with a local file for contrast.
 */
async function observeMediaProxy(f, o, name) {
	const sockets = [];
	const loopback = await startLoopback({ avoid: [f.base] });
	const [inbox] = fixtureQueues(f, ['inbox']);
	try {
		// The origin first: aliases are replaced inside strings in insertion order. The proxy
		// URL carries the remote file's uri URL-encoded, so the random port needs its own alias.
		o.alias(loopback.origin, 'loopback');
		o.alias(encodeURIComponent(loopback.origin), 'loopback-encoded');
		const png = await readFile(resolve(root, 'packages/backend/test/resources/with-alpha.png'));
		loopback.route('GET', /^\/cv\/[a-z]+\.png$/, { type: 'image/png', body: png });
		// Deliveries to the remote actors (the Accept of the Follow below) land here.
		loopback.route('POST', '/inbox', { status: 202 });

		const call = async (endpoint, params = {}, user) => {
			const multipart = params instanceof FormData;
			if (multipart && user) params.set('i', user.token);
			const response = await fetch(`${f.base}/api/${endpoint}`, {
				method: 'POST',
				headers: multipart ? {} : { 'content-type': 'application/json' },
				body: multipart ? params : JSON.stringify({ ...params, ...(user ? { i: user.token } : {}) }),
				signal: AbortSignal.timeout(15000),
			});
			const text = await response.text();
			assert.ok(response.status === 200 || response.status === 204, `seed ${endpoint}: ${response.status} ${text.slice(0, 500)}`);
			await f.idle();
			return text ? JSON.parse(text) : null;
		};
		const updateMeta = async (values, admin) => {
			await call('admin/update-meta', values, admin);
			// The meta cache is reloaded through an event; a read waits for the new values.
			await call('meta', {});
		};
		const aliasFile = (label, row) => {
			o.alias(row.id, `f:cv:${label}`);
			// Only locally stored URLs: a linked file's url is the remote uri, shown as <loopback>/...
			for (const key of ['url', 'thumbnailUrl', 'webpublicUrl']) if (row[key]?.startsWith(`${f.base}/`)) o.alias(row[key], `f:cv:${label}:${key}`);
			for (const key of ['accessKey', 'thumbnailAccessKey', 'webpublicAccessKey']) if (row[key]) o.alias(row[key], `f:cv:${label}:${key}`);
		};
		const fileColumns = 'id, "isLink", "userHost", uri, url, "thumbnailUrl", "webpublicUrl", "accessKey", "thumbnailAccessKey", "webpublicAccessKey"';

		const admin = await call('admin/accounts/create', { username: 'cvadmin', password });
		o.alias(admin.id, 'u:cvadmin');
		await call('admin/update-meta', { disableRegistration: false }, admin);
		const viewer = await call('signup', { username: 'cvviewer', password });
		o.alias(viewer.id, 'u:cvviewer');

		const remotes = {};
		for (const role of ['cached', 'linked']) {
			const id = `cv${role}01`;
			remotes[role] = await remoteActor(f, { id, instanceId: `${id}i`, username: `cv${role}`, host: `${role}.example.invalid`, template: viewer.id, inbox, inboxUrl: `${loopback.origin}/inbox` });
			o.alias(id, `u:cv${role}`);
		}
		// Each remote actor posts a public note whose image the application takes from the loopback server.
		const remoteNote = async role => {
			const actor = remotes[role];
			const host = new URL(actor.uri).host;
			const src = `${loopback.origin}/cv/${role}.png`;
			const object = {
				id: `https://${host}/notes/cv-${role}`, type: 'Note', attributedTo: actor.uri, to: [PUBLIC], cc: [],
				content: `<p>${role} media proxy</p>`, published: new Date().toISOString(), tag: [],
				attachment: [{ type: 'Document', mediaType: 'image/png', url: src, name: `${role} image` }],
			};
			await actor.post({ '@context': AS, id: `https://${host}/activities/create-cv-${role}`, type: 'Create', actor: actor.uri, object });
			// The inbox job does not await note creation, and idle does not track the download.
			const note = await eventually(async () => {
				const { rows: [row] } = await f.db.query('SELECT id FROM note WHERE uri = $1', [object.id]);
				assert.ok(row);
				return row;
			}, `${role} remote note stored`);
			await f.idle();
			o.alias(note.id, `n:cv:${role}`);
			const { rows: [file] } = await f.db.query(`SELECT ${fileColumns} FROM drive_file WHERE uri = $1`, [src]);
			assert.ok(file && file.userHost === host, `${role} remote file stored`);
			aliasFile(role, file);
			return { note, file };
		};
		const cached = await remoteNote('cached');
		assert.equal(cached.file.isLink, false, 'cacheRemoteFiles (default true) stores the remote file');
		await updateMeta({ cacheRemoteFiles: false }, admin);
		const linked = await remoteNote('linked');
		assert.equal(linked.file.isLink, true, 'cacheRemoteFiles=false keeps a link to the remote file');
		await updateMeta({ cacheRemoteFiles: true }, admin);

		// Shortcut: taking a remote avatar from the actor document is out of scope here. Each
		// actor's own file becomes its avatar and banner so the packs pin getPublicUrl's output.
		// Before the Follow below, whose notification is packed when it is created.
		for (const [role, { file }] of Object.entries({ cached, linked })) {
			await f.db.query('UPDATE "user" SET "avatarId" = $2, "bannerId" = $2 WHERE id = $1', [remotes[role].id, file.id]);
		}

		// A local file and note for contrast: never proxied.
		const form = new FormData();
		form.set('file', new Blob([png], { type: 'image/png' }), 'local.png');
		const uploaded = await call('drive/files/create', form, viewer);
		const { rows: [localFile] } = await f.db.query(`SELECT ${fileColumns} FROM drive_file WHERE id = $1`, [uploaded.id]);
		aliasFile('local', localFile);
		const { createdNote: localNote } = await call('notes/create', { text: 'local media proxy', fileIds: [uploaded.id] }, viewer);
		o.alias(localNote.id, 'n:cv:local');

		const isProxied = (url, label) => assert.ok(typeof url === 'string' && url.startsWith(`${mediaProxy}?url=`), `${label} should be a media proxy URL: ${url}`);
		const isNotProxied = (url, label) => assert.ok(typeof url === 'string' && !url.startsWith(mediaProxy), `${label} should not be a media proxy URL: ${url}`);

		// The viewer's main channel receives the Follow's notification and followed events.
		const events = [];
		const socket = new WebSocket(`${f.base.replace('http:', 'ws:')}/streaming?i=${viewer.token}`);
		sockets.push(socket);
		await once(socket, 'open');
		let connected = false;
		socket.on('message', data => {
			const message = JSON.parse(data.toString());
			if (message.type === 'connected' && message.body.id === 'main') connected = true;
			else if (message.type === 'channel' && message.body.id === 'main') events.push({ type: message.body.type, body: message.body.body });
		});
		socket.send(JSON.stringify({ type: 'connect', body: { channel: 'main', id: 'main', params: {}, pong: true } }));
		await eventually(async () => assert.ok(connected), 'main channel connected');
		await f.idle();
		const follow = { '@context': AS, id: `${remotes.cached.uri}/follows/cvviewer`, type: 'Follow', actor: remotes.cached.uri, object: `${f.base}/users/${viewer.id}` };
		await notified(f, () => remotes.cached.post(follow), { notifieeId: viewer.id, notifierId: remotes.cached.id, type: 'follow' });
		// The 2-second unreadNotification timer is not observed.
		const observed = ['notification', 'followed'];
		await eventually(async () => {
			for (const type of observed) assert.equal(events.filter(event => event.type === type).length, 1, type);
		}, 'main channel events of the Follow');
		const notificationEvent = events.find(event => event.type === 'notification').body;
		if (notificationEvent.user) isProxied(notificationEvent.user.avatarUrl, 'notification event notifier avatarUrl');
		// The Accept is delivered in the background; wait for it so teardown does not close the loopback under it.
		await loopback.waitFor(entry => entry.path === '/inbox' && entry.body?.type === 'Accept');
		await f.idle();
		const { rows: notifications } = await f.db.query('SELECT id FROM notification WHERE "notifieeId" = $1', [viewer.id]);
		assert.equal(notifications.length, 1, 'one notification for the viewer');
		o.alias(notifications[0].id, 'nt:cv:follow');
		o.record(name('main channel events of a remote follow'), Object.fromEntries(observed.map(type => [type, events.find(event => event.type === type).body])));
		socket.close();

		for (const [role, id] of [['cached', cached.note.id], ['linked', linked.note.id], ['local', localNote.id]]) {
			const note = await o.api(name(`notes/show ${role} note`), 'notes/show', { noteId: id });
			const check = role === 'local' ? isNotProxied : isProxied;
			check(note.files[0].url, `${role} note file url`);
			check(note.files[0].thumbnailUrl, `${role} note file thumbnailUrl`);
			check(note.user.avatarUrl, `${role} note user avatarUrl`);
		}
		for (const role of ['cached', 'linked']) {
			for (const [viewerName, user] of [['anonymous', undefined], ['cvviewer', viewer]]) {
				const shown = await o.api(name(`users/show ${role} actor as ${viewerName}`), 'users/show', { userId: remotes[role].id }, user);
				isProxied(shown.avatarUrl, `${role} avatarUrl`);
				isProxied(shown.bannerUrl, `${role} bannerUrl`);
			}
			const redirect = name(`avatar redirect ${role} actor`);
			await o.http(redirect, `/avatar/@cv${role}@${role}.example.invalid`, 302, { redirect: 'manual', observe: { headers: true, body: 'none' } });
			assert.ok(o.values[redirect].headers.location?.startsWith(`${mediaProxy}?url=`), `${role} avatar redirect: ${o.values[redirect].headers.location}`);
			const { file } = { cached, linked }[role];
			const own = await o.api(name(`drive/files/show ${role} file as admin`), 'drive/files/show', { fileId: file.id }, admin);
			isNotProxied(own.url, `${role} self-packed url`);
			isProxied(own.thumbnailUrl, `${role} self-packed thumbnailUrl`);
			await o.api(name(`admin/drive/files of the ${role} actor`), 'admin/drive/files', { userId: remotes[role].id }, admin);
		}
		const [notification] = await o.api(name('i/notifications of cvviewer'), 'i/notifications', {}, viewer);
		isProxied(notification.user.avatarUrl, 'notifier avatarUrl');

		// Every id and address must have a role alias, or runs would differ.
		const recorded = JSON.stringify(o.values);
		for (const [pattern, what] of [[/127\.0\.0\.1/, 'a raw loopback address'], [/%3A\d/, 'an encoded port'], [/<id-\d+>/, 'an id without a role alias']]) {
			assert.ok(!pattern.test(recorded), `Observations contain ${what}: ${Object.keys(o.values).filter(key => pattern.test(JSON.stringify(o.values[key]))).join(', ')}`);
		}
	} finally {
		for (const socket of sockets) socket.close();
		await inbox.close();
		await loopback.close();
	}
}

/**
 * Drive files in an S3-compatible object storage, reached path-style over
 * HTTPS (an S3 stub trusted through a test CA): what the application sends for
 * uploads (single and multipart, with derivatives), URL downloads, an export
 * job's file and a copied emoji; the rows and URLs it stores; /files for keys
 * that hold a `/`; deletion through the objectStorage queue; the URL with
 * objectStorageBaseUrl or objectStoragePort; the ACL and the signing region
 * with objectStorageSetPublicRead and objectStorageRegion; and a storage that fails.
 * `profile` is the `{ bucket, region, prefix, baseUrl }` the variant runs with.
 */
async function observeObjectStorage(f, o, name, tls, profile) {
	// Hosts are aliased inside strings too, so no origin may be a prefix of another, whatever the scheme.
	const s3 = await startS3Stub({ tls: { key: tls.keyPem, cert: tls.certPem }, avoid: [f.base.replace(/^http:/, 'https:')] });
	const loopback = await startLoopback({ avoid: [f.base, s3.origin.replace(/^https:/, 'http:')] });
	const [db, storageQueue] = fixtureQueues(f, ['db', 'objectStorage']);
	try {
		o.alias(s3.host, 's3-host');
		o.alias(loopback.origin, 'loopback');
		const resource = file => readFile(resolve(root, 'packages/backend/test/resources', file));
		const png = await resource('with-alpha.png');
		const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

		const call = async (endpoint, params, user) => {
			const response = await fetch(`${f.base}/api/${endpoint}`, {
				method: 'POST', headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ ...params, ...(user ? { i: user.token } : {}) }), signal: AbortSignal.timeout(15000),
			});
			const text = await response.text();
			assert.ok(response.status === 200 || response.status === 204, `seed ${endpoint}: ${response.status} ${text.slice(0, 500)}`);
			await f.idle();
			return text ? JSON.parse(text) : null;
		};
		const updateMeta = async (values, admin) => {
			await call('admin/update-meta', values, admin);
			// The meta cache is reloaded through an event; a read waits for the new values.
			await call('meta', {});
		};

		const admin = await call('admin/accounts/create', { username: 'cvosadmin', password });
		o.alias(admin.id, 'u:cvosadmin');
		await call('admin/update-meta', { disableRegistration: false }, admin);
		const user = await call('signup', { username: 'cvosuser', password });
		o.alias(user.id, 'u:cvosuser');
		await updateMeta({
			useObjectStorage: true,
			objectStorageEndpoint: s3.host,
			objectStorageUseSSL: true,
			objectStorageS3ForcePathStyle: true,
			objectStorageSetPublicRead: false,
			objectStorageUseProxy: true,
			objectStoragePort: null,
			objectStorageBucket: profile.bucket,
			objectStorageRegion: profile.region,
			objectStoragePrefix: profile.prefix,
			objectStorageBaseUrl: profile.baseUrl,
			objectStorageAccessKey: 'regression-access-key',
			objectStorageSecretKey: 'regression-secret-key',
		}, admin);

		const fileColumns = 'id, "userId", name, type, size, md5, "isLink", "storedInternal", src, url, "thumbnailUrl", "webpublicUrl", "webpublicType", "accessKey", "thumbnailAccessKey", "webpublicAccessKey"';
		const keyColumns = ['accessKey', 'thumbnailAccessKey', 'webpublicAccessKey'];
		const fileRow = async (where, values) => {
			const { rows } = await f.db.query(`SELECT ${fileColumns} FROM drive_file WHERE ${where}`, values);
			assert.equal(rows.length, 1, `one drive_file row where ${where}`);
			return rows[0];
		};
		const userFiles = async () => (await f.db.query('SELECT count(*)::int AS count FROM drive_file WHERE "userId" = $1', [user.id])).rows[0].count;
		// Keys hold UUIDs: each key gets a role alias, and its shape (`<prefix>/<uuid>.<ext>`) is recorded beside it.
		const aliasFile = (label, row) => {
			o.alias(row.id, `f:os:${label}`);
			for (const column of keyColumns) if (row[column]) o.alias(row[column], `f:os:${label}:${column}`);
			return row;
		};
		const fileView = row => ({ ...row, keyShapes: { original: keyShape(row.accessKey), thumbnail: keyShape(row.thumbnailAccessKey), webpublic: keyShape(row.webpublicAccessKey) } });
		// Thumbnails and webpublic images come from sharp, whose bytes change with libvips: only their container facts are compared.
		const isOriginal = key => !/(^|\/)(thumbnail|webpublic)-[^/]*$/.test(key);
		const describe = entries => s3.describe(entries, {
			alias: key => o.normalize(key),
			digest: entry => isOriginal(entry.key),
			inspect: (bytes, entry) => isOriginal(entry.key) ? undefined : { nonEmpty: bytes.length > 0, image: imageFacts(bytes) },
		});

		const upload = async (label, { bytes, type, filename, fileName, force = false }, expected) => {
			const form = new FormData();
			form.set('i', user.token);
			// A UTF-8 name goes in the name field: multipart file names are another observation's subject.
			if (fileName) form.set('name', fileName);
			if (force) form.set('force', 'true');
			form.set('file', new Blob([bytes], { type }), filename);
			const mark = s3.requests.length;
			const response = await fetch(`${f.base}/api/drive/files/create`, { method: 'POST', body: form, signal: AbortSignal.timeout(60000) });
			const text = await response.text();
			await f.idle();
			assert.equal(response.status, expected, `drive/files/create ${label}: ${text.slice(0, 500)}`);
			return { status: response.status, body: JSON.parse(text), mark };
		};
		const created = async (label, file, title = label) => {
			const { status, body, mark } = await upload(label, file, 200);
			const row = aliasFile(label, await fileRow('id = $1', [body.id]));
			o.record(name(`drive/files/create ${title}`), { response: { status, body }, row: fileView(row), requests: describe(s3.requests.slice(mark)) });
			return row;
		};
		const deleted = async (label, row) => {
			const keys = keyColumns.map(column => row[column]).filter(Boolean);
			const mark = s3.requests.length;
			const jobs = await capture(storageQueue, () => o.api(name(`drive/files/delete ${label}`), 'drive/files/delete', { fileId: row.id }, user, 204), {
				match: job => job.name === 'deleteFile' && keys.includes(job.data.key), count: keys.length, settle: f.idle,
			});
			// A job ends after the client's last attempt, so every request it sent is logged by then.
			const outcomes = await release(storageQueue, jobs, { timeout: 30000, settle: f.idle });
			const { rows: [{ count }] } = await f.db.query('SELECT count(*)::int AS count FROM drive_file WHERE id = $1', [row.id]);
			o.record(name(`deleteFile jobs of ${label}`), {
				jobs: outcomes.map(job => ({ name: job.name, key: o.normalize(job.data.key), status: job.status, ...(job.status === 'completed' ? { result: job.result } : { reason: job.reason }) }))
					.sort((a, b) => compare(a.key, b.key)),
				rowsLeft: count,
				objectsLeft: keys.filter(key => s3.objects.has(`${profile.bucket}/${key}`)).length,
				requests: describe(s3.requests.slice(mark)),
			});
		};

		const files = {
			png: await created('png', { bytes: png, type: 'image/png', filename: 'with-alpha.png' }),
			apng: await created('apng', { bytes: await resource('anime.png'), type: 'image/png', filename: 'anime.png' }),
			jpeg: await created('jpeg', { bytes: await resource('rotate.jpg'), type: 'image/jpeg', filename: 'rotate.jpg' }, 'jpeg with Exif (original, webpublic and thumbnail)'),
		};
		await created('extensionless', { bytes: png, type: 'image/png', filename: 'with-alpha', force: true }, 'png without an extension');
		await created('text', { bytes: Buffer.from('object storage text file\n'), type: 'text/plain', filename: 'notes.txt' }, 'text/plain');
		await created('non-ascii', { bytes: png, type: 'image/png', filename: 'upload.png', fileName: 'テスト画像.png', force: true }, 'png with a non-ASCII name');
		// Over the 8 MiB part size: a multipart upload whose parts are sent concurrently.
		await created('multipart', { bytes: Buffer.alloc(8 * 1024 * 1024 + 64 * 1024, 'object storage multipart upload\n'), type: 'application/octet-stream', filename: 'large.bin' }, 'over 8 MiB (multipart)');

		{
			const jpeg = await resource('Lenna.jpg');
			loopback.route('GET', '/os/remote.jpg', { type: 'image/jpeg', body: jpeg });
			const url = `${loopback.origin}/os/remote.jpg`;
			const mark = s3.requests.length;
			await o.api(name('drive/files/upload-from-url'), 'drive/files/upload-from-url', { url }, user, 204);
			// The endpoint answers before the download; the row appears once the uploads are done.
			const row = await eventually(async () => {
				const { rows: [found] } = await f.db.query(`SELECT ${fileColumns} FROM drive_file WHERE src = $1`, [url]);
				assert.ok(found);
				return found;
			}, 'drive file uploaded from a URL', 30000);
			await f.idle();
			o.record(name('drive file uploaded from a URL'), { row: fileView(aliasFile('from-url', row)), requests: describe(s3.requests.slice(mark)) });
		}

		{
			// The user has no notes, so the exported file ("[]") is the same in every run.
			const mark = s3.requests.length;
			const [job] = await capture(db, () => o.api(name('i/export-notes'), 'i/export-notes', {}, user, 204), { match: entry => entry.name === 'exportNotes', settle: f.idle });
			const [done] = await release(db, [job], { timeout: 30000, settle: f.idle });
			const row = await fileRow('"userId" = $1 AND name LIKE \'notes-%.json\'', [user.id]);
			// The file name carries the time of the export.
			o.alias(row.name, 'exported-notes-file-name');
			o.record(name('exported notes file'), { job: { name: done.name, status: done.status }, row: fileView(aliasFile('export-notes', row)), requests: describe(s3.requests.slice(mark)) });
		}

		{
			loopback.route('GET', '/os/emoji.png', { type: 'image/png', body: png });
			const emojiId = o.alias('cvosemojiremote', 'emoji:cvos:remote');
			await f.db.query('INSERT INTO emoji (id, "updatedAt", name, host, "originalUrl", "publicUrl", uri, type) VALUES ($1, now(), $2, $3, $4, $4, $5, $6)',
				[emojiId, 'cvos_remote', 'emoji.example.invalid', `${loopback.origin}/os/emoji.png`, 'https://emoji.example.invalid/emojis/cvos_remote', 'image/png']);
			const mark = s3.requests.length;
			// Recorded by hand: the new emoji id needs its alias first.
			const copied = await call('admin/emoji/copy', { emojiId }, admin);
			o.alias(copied.id, 'emoji:cvos:copy');
			const { rows: [emoji] } = await f.db.query('SELECT name, host, "originalUrl", "publicUrl", type FROM emoji WHERE id = $1', [copied.id]);
			const row = aliasFile('emoji', await fileRow('url = $1', [emoji.originalUrl]));
			o.record(name('admin/emoji/copy'), { response: copied, emoji, row: fileView(row), requests: describe(s3.requests.slice(mark)) });
		}

		// /files/:key and /files/:key/* take one path segment as the key; an object storage key holds a `/`.
		const fileResponse = { headers: true, body: 'sha256' };
		const textBody = bytes => bytes.toString('utf8').replaceAll(f.directory, '<root>').replaceAll(files.png.accessKey, '<accessKey>');
		await o.http(name('GET /files/<accessKey> of an object storage file'), `/files/${files.png.accessKey}`, 404, { observe: { headers: true, body: textBody } });
		await o.http(name('GET /files/<accessKey with / as %2F> of an object storage file'), `/files/${encodeURIComponent(files.png.accessKey)}`, 204, { observe: fileResponse });
		await o.http(name('GET /files/<thumbnailAccessKey with / as %2F> of an object storage file'), `/files/${encodeURIComponent(files.png.thumbnailAccessKey)}`, 204, { observe: fileResponse });

		await deleted('jpeg', files.jpeg);

		await updateMeta({ objectStorageBaseUrl: 'https://cdn.example.invalid/media', objectStoragePort: null }, admin);
		await created('base-url', { bytes: png, type: 'image/png', filename: 'base-url.png', force: true }, 'with objectStorageBaseUrl');
		// objectStoragePort is not given to the S3 client: it changes only the URL built without a base URL.
		await updateMeta({ objectStorageBaseUrl: null, objectStoragePort: 8443 }, admin);
		await created('port', { bytes: png, type: 'image/png', filename: 'port.png', force: true }, 'with objectStoragePort and no objectStorageBaseUrl');
		await updateMeta({ objectStorageBaseUrl: profile.baseUrl, objectStoragePort: null }, admin);

		// The ACL header and the region the requests are signed for come from the meta settings.
		await updateMeta({ objectStorageSetPublicRead: true }, admin);
		await created('public-read', { bytes: Buffer.from('object storage public-read file\n'), type: 'text/plain', filename: 'public-read.txt' }, 'with objectStorageSetPublicRead');
		await updateMeta({ objectStorageSetPublicRead: false }, admin);
		for (const [label, region, title] of [['region-other', 'eu-west-1', 'eu-west-1'], ['region-empty', '', 'an empty'], ['region-none', null, 'no']]) {
			await updateMeta({ objectStorageRegion: region }, admin);
			await created(label, { bytes: Buffer.from(`object storage ${label} file\n`), type: 'text/plain', filename: `${label}.txt` }, `with ${title} objectStorageRegion`);
		}
		await updateMeta({ objectStorageRegion: profile.region }, admin);

		s3.fail();
		try {
			const before = await userFiles();
			const { status, body, mark } = await upload('failing', { bytes: png, type: 'image/png', filename: 'failing.png', force: true }, 500);
			// The original and thumbnail uploads run together: the API answers at the first failure while the other may still retry.
			await s3.quiet(1500);
			o.record(name('drive/files/create while the storage answers 500'), {
				response: { status, body: errorBody(body, { directory: f.directory }) },
				filesAdded: await userFiles() - before,
				requests: describe(s3.requests.slice(mark)),
			});
			await deleted('apng while the storage answers 500', files.apng);
		} finally {
			s3.fail(false);
		}

		// Every id, address and object key must have a role alias or a shape, or runs would differ.
		const recorded = JSON.stringify(o.values);
		for (const [pattern, what] of [[/127\.0\.0\.1/, 'a raw loopback address'], [/<id-\d+>/, 'an id without a role alias']]) {
			assert.ok(!pattern.test(recorded), `Observations contain ${what}: ${Object.keys(o.values).filter(key => pattern.test(JSON.stringify(o.values[key]))).join(', ')}`);
		}
		for (const key of new Set(s3.requests.map(entry => entry.key).filter(Boolean))) assert.ok(!recorded.includes(key), `Observations contain the object key ${key}`);
	} finally {
		await db.close();
		await storageQueue.close();
		await loopback.close();
		await s3.close();
	}
}

// Redis key shapes follow the rules of the write matrix's `write redis key shapes`
// (write-matrix.mjs), so the two observations can be read side by side.
// Queue keys whose existence depends on the moment of the scan: the lists of
// jobs in flight, and the keys Bull's timers set with a short expiry.
const transientQueueKeys = new Set(['active', 'wait', 'stalled', 'stalled-check', 'limiter']);
const maskSegment = segment => /^\d+$/.test(segment) ? '<n>'
	: /^([0-9a-z]{10}|[0-9a-f]{16,}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(segment) ? '<id>'
	: segment;

/**
 * The structure of a Redis key (without the application's prefix), with job
 * ids, counters and AIDs replaced by placeholders; null for a key that exists
 * only for a moment.
 */
function redisKeyShape(key) {
	const [head, ...rest] = key.split(':');
	if (head === 'queue') {
		const [queueName, ...parts] = rest;
		if (transientQueueKeys.has(parts.join(':')) || parts.at(-1) === 'lock') return null;
		return ['queue', queueName, ...parts.map(maskSegment)].join(':');
	}
	// ratelimiter: limit:<actor>:<limit key>[:min]. Each key expires with its own
	// window after the last call (seconds for :min), so the limit key is folded.
	if (head === 'limit') {
		if (rest.at(-1) === 'min') return null;
		const actor = rest[0]?.startsWith('ip-') ? 'ip-<hash>' : maskSegment(rest[0] ?? '');
		return ['limit', actor, ...(rest.length > 1 ? ['<key>'] : [])].join(':');
	}
	// TypeORM's query result cache: a named cache id is kept; an unlabelled query
	// cached by its SQL text embeds parameters (dates, ids) and expires on its own TTL.
	if (head === 'query') return key.includes(' -- PARAMETERS: ') ? null : key;
	// redis-lock keys exist only while a lock is held.
	if (head.startsWith('lock.')) return null;
	return key.replace(/https?:\/\/\S*/g, '<url>').split(':').map(maskSegment).join(':');
}

/** A member of a Bull repeat zset (name:jobId:endDate:tz:cron) with timestamps and hashes masked. */
const repeatMemberShape = member => member.split(':')
	.map(segment => /^\d{10,}$/.test(segment) ? '<n>' : /^[0-9a-f]{16,}$/.test(segment) ? '<id>' : segment)
	.join(':');

/**
 * Redis keys when the configuration has no `redis.prefix` (fixture option
 * omitRedisPrefix): the application then puts every key under the host of
 * its URL, port included. A cached query, rate-limited calls, a db queue job
 * and the system queue's repeatable jobs pin which key families appear there,
 * with the host written as <host> and ids, counters and hashes masked, and
 * that the harness reaches the application's queues under the same prefix.
 * `started` predates the application's start, for the check of leaked AIDs.
 */
async function observeRedisDefaultPrefix(f, o, name, started) {
	const host = new URL(f.base).host;
	assert.equal(f.redisPrefix, host, 'Without redis.prefix the keys go under the URL host and port');
	assert.notEqual(f.redisPrefix, f.name);
	const prefix = f.redisPrefix;
	const [db, system] = fixtureQueues(f, ['db', 'system']);
	const scanKeys = async pattern => {
		const keys = new Set();
		let cursor = '0';
		do {
			const [next, found] = await f.redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
			cursor = next;
			for (const key of found) keys.add(key);
		} while (cursor !== '0');
		return [...keys];
	};
	const sortedUnique = values => [...new Set(values.filter(value => value !== null))].sort();
	try {
		const call = async (endpoint, params, user) => {
			const response = await fetch(`${f.base}/api/${endpoint}`, {
				method: 'POST', headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ ...params, ...(user ? { i: user.token } : {}) }), signal: AbortSignal.timeout(15000),
			});
			const text = await response.text();
			assert.ok(response.status === 200 || response.status === 204, `seed ${endpoint}: ${response.status} ${text.slice(0, 500)}`);
			await f.idle();
			return text ? JSON.parse(text) : null;
		};

		const admin = await call('admin/accounts/create', { username: 'cvrpadmin', password });
		o.alias(admin.id, 'u:cvrpadmin');
		await call('admin/update-meta', { disableRegistration: false }, admin);
		const user = await call('signup', { username: 'cvrpuser', password });
		o.alias(user.id, 'u:cvrpuser');
		// Rate-limited per user: limit:<user id>:<endpoint>.
		const { createdNote } = await call('notes/create', { text: 'redis default prefix' }, user);
		o.alias(createdNote.id, 'n:cvrp');
		// Rate-limited per address before the user is looked up: limit:ip-<hash>:signin.
		// One attempt only, since sign-in also allows one per second.
		await o.http(name('signin of an unknown user'), '/api/signin', 404, {
			method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'cvrpnobody', password }),
		});

		{
			// The harness's queue under <host>:queue holds the application's job while its key is read.
			const [job] = await capture(db, () => call('i/export-notes', {}, user), { match: entry => entry.name === 'exportNotes', settle: f.idle });
			assert.equal(await f.redis.exists(`${prefix}:queue:db:${job.id}`), 1, 'the db job is stored under the URL host');
			assert.equal(await f.redis.exists(`${f.name}:queue:db:${job.id}`), 0, 'the db job is not stored under the fixture name');
			const [done] = await release(db, [job], { timeout: 30000, settle: f.idle });
			o.record(name('db job of i/export-notes'), { name: done.name, status: done.status });
		}

		// QueueProcessorService.start() adds the five repeatable system jobs (tickCharts,
		// resyncCharts, cleanCharts, clean, checkExpiredMutings) without awaiting them.
		const repeatable = await eventually(async () => {
			const jobs = await system.getRepeatableJobs();
			assert.equal(jobs.length, 5);
			return jobs;
		}, 'repeatable system jobs added');
		o.record(name('system queue repeatable jobs'), repeatable.map(job => JSON.stringify({ name: job.name, cron: job.cron })).sort().map(job => JSON.parse(job)));

		// The last request before the scan: emoji changes remove meta's cached emoji query.
		await call('meta', {});
		const keys = await scanKeys(`${prefix}:*`);
		assert.deepEqual(await scanKeys(`${f.name}:*`), [], 'keys under the fixture name');
		const keyShapes = sortedUnique(keys.map(key => redisKeyShape(key.slice(prefix.length + 1)))).map(shape => `<host>:${shape}`);
		for (const shape of keyShapes.filter(shape => /^<host>:(queue|query):/.test(shape))) {
			assert.match(shape, /^<host>:(queue:[A-Za-z]+:[^:]|query:[^:])/, `Redis key outside <host>:queue:<name>:* and <host>:query:*: ${shape}`);
		}
		for (const expected of ['<host>:query:meta_emojis', '<host>:queue:system:repeat', '<host>:queue:db:id', '<host>:limit:<id>:<key>', '<host>:limit:ip-<hash>:<key>']) {
			assert.ok(keyShapes.includes(expected), `No Redis key ${expected} in ${keyShapes.join(', ')}`);
		}
		const members = await f.redis.zrange(`${prefix}:queue:system:repeat`, 0, -1);
		assert.equal(members.length, repeatable.length, 'repeat zset members and repeatable jobs');
		o.record(name('redis key shapes'), { keyShapes, systemRepeatMemberShapes: sortedUnique(members.map(repeatMemberShape)) });

		// Every id, address and port must be masked or aliased, or runs would differ.
		const recorded = JSON.stringify(o.values);
		const port = new URL(f.base).port;
		for (const [pattern, what] of [[/127\.0\.0\.1/, 'a raw loopback address'], [new RegExp(`(?<![0-9])${port}(?![0-9])`), 'the application port'], [/<id-\d+>/, 'an id without a role alias']]) {
			assert.ok(!pattern.test(recorded), `Observations contain ${what}: ${Object.keys(o.values).filter(key => pattern.test(JSON.stringify(o.values[key]))).join(', ')}`);
		}
		assert.deepEqual(embeddedAids(o.values, started, Date.now()), [], 'AIDs inside recorded strings');
	} finally {
		await db.close();
		await system.close();
	}
}

/**
 * Creates a throw-away CA and has the application trust it: NODE_EXTRA_CA_CERTS
 * is read only when a process starts, and fixture() passes this process's
 * environment to the application.
 */
async function trustTestCa() {
	const tls = await createTlsFixture();
	const previous = process.env.NODE_EXTRA_CA_CERTS;
	process.env.NODE_EXTRA_CA_CERTS = tls.caPath;
	return {
		tls,
		async cleanup() {
			if (previous === undefined) delete process.env.NODE_EXTRA_CA_CERTS;
			else process.env.NODE_EXTRA_CA_CERTS = previous;
			await tls.cleanup();
		},
	};
}

// `prepare` runs before the application starts; its result is passed to `observe` and cleaned up at the end.
// `fixture` holds options for fixture() besides the configuration overrides.
const variants = {
	'media-proxy': { config: { mediaProxy }, observe: observeMediaProxy },
	'object-storage': {
		config: {},
		prepare: trustTestCa,
		observe: (f, o, name, { tls }) => observeObjectStorage(f, o, name, tls, { bucket: 'regression-bucket', region: 'us-east-1', prefix: 'files', baseUrl: null }),
	},
	'redis-default-prefix': {
		config: {},
		fixture: { omitRedisPrefix: true },
		prepare: async () => ({ started: Date.now() }),
		observe: (f, o, name, { started }) => observeRedisDefaultPrefix(f, o, name, started),
	},
};
const variant = process.argv[process.argv.indexOf('--variant') + 1];
assert.ok(process.argv.includes('--variant') && Object.hasOwn(variants, variant), `Usage: config-variants.mjs --variant ${Object.keys(variants).join('|')} [--record]`);
const prefix = `${variant} `;

const prepared = await variants[variant].prepare?.() ?? {};
let completed = false;
try {
	const f = await fixture({ output: `config-variant-${variant}`, config: variants[variant].config, ...variants[variant].fixture });
	const o = new Observations(f.base, { settle: f.idle });
	const name = label => `${prefix}${label}`;
	try {
		await variants[variant].observe(f, o, name, prepared);
		const runtime = await f.runtimeErrors();
		o.record(name('unhandled runtime errors'), runtime.errors.map(error => JSON.stringify(error)).sort().map(error => JSON.parse(error)));
		assert.deepEqual(Object.keys(o.values).filter(key => !key.startsWith(prefix)), [], 'observation names without the variant prefix');
		// The shared baseline holds every variant; this run compares the entries of its own.
		const baseline = resolve(f.output, 'variant-baseline.json');
		if (!process.argv.includes('--record')) {
			const shared = JSON.parse(await readFile(sharedBaseline, 'utf8'));
			await writeFile(baseline, JSON.stringify(Object.fromEntries(Object.entries(shared).filter(([key]) => key.startsWith(prefix))), null, 2) + '\n');
		}
		await verifyBaseline(o.values, f.output, baseline);
		completed = true;
		console.log(JSON.stringify({ variant, observations: Object.keys(o.values).length }));
	} finally {
		await writeFile(resolve(f.output, 'observations.json'), JSON.stringify(o.values, null, 2) + '\n');
		await f.stop();
		// Coverage floors belong to the full regression run; this run only adds coverage.
		await coverage(f.output, f.directory, false);
	}
} finally {
	await prepared.cleanup?.();
}
assert.ok(completed);
