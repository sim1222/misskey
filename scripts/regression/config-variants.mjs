import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { eventually, fixture, notified, requireBackend, root } from './harness.mjs';
import { Observations, verifyBaseline } from './observations.mjs';
import { coverage } from './coverage.mjs';
import { startLoopback } from './loopback-server.mjs';
import { fixtureQueues, remoteActor } from './remote-actor.mjs';

/**
 * Configuration variants: each variant starts the application with a few
 * configuration keys overridden (see validateConfigOverrides in harness.mjs) on
 * a small seed of its own, and pins what those keys change. Observation names
 * start with the variant name, so all variants share
 * config-variants-baseline.json and a run compares only its own entries.
 *
 *   config-variants.mjs --variant media-proxy [--record]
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

const variants = {
	'media-proxy': { config: { mediaProxy }, observe: observeMediaProxy },
};
const variant = process.argv[process.argv.indexOf('--variant') + 1];
assert.ok(process.argv.includes('--variant') && Object.hasOwn(variants, variant), `Usage: config-variants.mjs --variant ${Object.keys(variants).join('|')} [--record]`);
const prefix = `${variant} `;

const f = await fixture({ output: `config-variant-${variant}`, config: variants[variant].config });
const o = new Observations(f.base, { settle: f.idle });
const name = label => `${prefix}${label}`;
let completed = false;
try {
	await variants[variant].observe(f, o, name);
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
assert.ok(completed);
