import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { root } from './harness.mjs';
import { embeddedAids } from './aid.mjs';
import { appVersion } from './observations.mjs';
import { fixtureQueues } from './remote-actor.mjs';

const activityJson = { accept: 'application/activity+json' };

/** The keys of `value` with `typeof` at the leaves; NodeInfo usage counts grow with every scenario. */
function shapeOf(value) {
	if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, shapeOf(value[key])]));
	return typeof value;
}

/**
 * A NodeInfo body without the version and the usage counts. With `fresh`, it
 * also requires `software.repository`: v12 deletes it from the cached object
 * when 2.0 is served, so its absence means NodeInfo was served earlier in this
 * process and the 2.1 → 2.0 → 2.1 sequence would not start from a fresh cache.
 */
const nodeinfoBody = ({ fresh = false } = {}) => bytes => {
	const body = JSON.parse(bytes.toString());
	assert.equal(body.software?.version, appVersion, 'NodeInfo software.version must match package.json');
	if (fresh) assert.ok(Object.hasOwn(body.software ?? {}, 'repository'), 'NodeInfo was served before apDiscovery; run apDiscovery before anything that requests NodeInfo');
	return { ...body, software: { ...body.software, version: '<version>' }, usage: shapeOf(body.usage) };
};

/**
 * Observes NodeInfo, host-meta, WebFinger and the ActivityPub GET routes that
 * the other suites do not request: keys, emojis, likes, follows, note
 * activities and remote note redirects. Every key starts with `discovery `.
 *
 * NodeInfo is requested first and must not have been requested earlier in the
 * process (see `nodeinfoBody`). The writes it needs (a remote note, an emoji
 * and a reaction) are removed again, and the aliases it adds are forgotten, so
 * observations recorded after it keep their `id-N` labels. `started` (default
 * `o.started`) bounds the ids that must not appear without an alias.
 */
export async function apDiscovery(f, o, { admin, alice, bob, peer }, { started } = {}) {
	const since = started ?? o.started;
	assert.equal(typeof since, 'number', 'apDiscovery needs the time the fixture started');
	const host = new URL(f.base).host;
	const savedAliases = new Map(o.aliases);
	const [inbox] = fixtureQueues(f, ['inbox']);

	const observe = async (name, path, expected, { body, ...init } = {}) => {
		const key = `discovery ${name}`;
		const parsed = await o.http(key, path, expected, { ...init, observe: { headers: true, headerNames: true, body } });
		assert.deepEqual(embeddedAids(o.values[key], since, Date.now()), [], `${key}: ids without an alias were recorded`);
		return parsed;
	};
	const call = async (endpoint, params, user, expected = 200) => {
		const response = await fetch(`${f.base}/api/${endpoint}`, {
			method: 'POST', headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ ...params, ...(user ? { i: user.token } : {}) }), signal: AbortSignal.timeout(15000),
		});
		const text = await response.text();
		await f.idle();
		assert.equal(response.status, expected, `${endpoint}: ${text.slice(0, 500)}`);
		return text ? JSON.parse(text) : null;
	};
	const one = async (sql, params) => {
		const { rows } = await f.db.query(sql, params);
		assert.equal(rows.length, 1, `Expected one row: ${sql}`);
		return rows[0];
	};
	// Replaces the numbered aliases that recording gave these ids upstream; the aliases are restored at the end.
	const label = (value, name) => {
		const existing = o.aliases.get(value);
		if (value != null && (existing === undefined || /^<id-\d+>$/.test(existing))) o.alias(value, name);
		return value;
	};

	try {
		await nodeinfo(observe);
		await observe('host-meta', '/.well-known/host-meta', 200);
		await observe('host-meta json', '/.well-known/host-meta.json', 200);

		const webfinger = resource => `/.well-known/webfinger?resource=${encodeURIComponent(resource)}`;
		await observe('webfinger acct', webfinger(`acct:regalice@${host}`), 200);
		await observe('webfinger acct without scheme', webfinger(`regalice@${host}`), 200);
		await observe('webfinger profile url', webfinger(`${f.base}/@regalice`), 200);
		await observe('webfinger actor url', webfinger(`${f.base}/users/${alice.id}`), 200);
		await observe('webfinger upper case', webfinger(`ACCT:REGALICE@${host.toUpperCase()}`), 200);
		await observe('webfinger xrd', webfinger(`acct:regalice@${host}`), 200, { headers: { accept: 'application/xrd+xml' } });
		await observe('webfinger foreign host', webfinger('acct:regalice@other.example.invalid'), 422);
		await observe('webfinger missing resource', '/.well-known/webfinger', 400);
		await observe('webfinger repeated resource', '/.well-known/webfinger?resource=a&resource=b', 400);
		await observe('webfinger unknown user', webfinger(`acct:regnobody@${host}`), 404);
		await observe('webfinger preflight', '/.well-known/webfinger', 204, { method: 'OPTIONS' });
		await observe('unknown well-known path', '/.well-known/unknown', 404);

		const remoteNote = await postRemoteNote(f, peer, inbox);
		label(remoteNote.id, 'discovery-remote-note');
		const publicNote = await one(`SELECT id FROM note WHERE "userId"=$1 AND visibility='public' AND text LIKE 'contract public %'`, [alice.id]);
		label(publicNote.id, 'discovery-public-note');
		const renote = await one('SELECT id FROM note WHERE "userId"=$1 AND "renoteId"=$2 AND text IS NULL', [bob.id, publicNote.id]);
		label(renote.id, 'discovery-pure-renote');
		const emoji = await addEmoji(f, admin, call, label);
		await call('notes/reactions/create', { noteId: publicNote.id, reaction: '👍' }, bob, 204);
		const like = await one('SELECT id FROM note_reaction WHERE "userId"=$1 AND "noteId"=$2', [bob.id, publicNote.id]);
		label(like.id, 'discovery-like');

		await observe('activitypub user by name', '/@regalice', 200, { headers: activityJson });
		await observe('activitypub public key', `/users/${alice.id}/publickey`, 200, { headers: activityJson });
		await observe('activitypub remote user public key', `/users/${peer.id}/publickey`, 404, { headers: activityJson });
		await observe('activitypub note activity', `/notes/${publicNote.id}/activity`, 200, { headers: activityJson });
		await observe('activitypub pure renote activity', `/notes/${renote.id}/activity`, 200, { headers: activityJson });
		await observe('activitypub remote note redirect', `/notes/${remoteNote.id}`, 302, { headers: activityJson, redirect: 'manual', body: 'none' });
		await observe('activitypub remote note activity', `/notes/${remoteNote.id}/activity`, 404, { headers: activityJson });
		await observe('activitypub emoji', `/emojis/${emoji.name}`, 200, { headers: activityJson });
		await observe('activitypub unknown emoji', '/emojis/regnoemoji', 404, { headers: activityJson });
		await observe('activitypub like', `/likes/${like.id}`, 200, { headers: activityJson });
		await observe('activitypub unknown like', '/likes/regnolike', 404, { headers: activityJson });
		// The followee must be remote; a local followee is not found.
		await observe('activitypub follow of a remote user', `/follows/${alice.id}/${peer.id}`, 200, { headers: activityJson });
		await observe('activitypub follow of a local user', `/follows/${bob.id}/${alice.id}`, 404, { headers: activityJson });

		await call('notes/reactions/delete', { noteId: publicNote.id }, bob, 204);
		await call('admin/emoji/delete', { id: emoji.id }, admin, 204);
		await call('drive/files/delete', { fileId: emoji.fileId }, admin, 204);
		await deleteRemoteNote(f, peer, inbox, remoteNote.uri);
	} finally {
		o.aliases.clear();
		for (const [value, alias] of savedAliases) o.aliases.set(value, alias);
		await inbox.close();
	}
}

/** Requests NodeInfo 2.1, 2.0 and 2.1 again in a row; the second 2.1 shows what serving 2.0 left in the cache. */
async function nodeinfo(observe) {
	await observe('nodeinfo links', '/.well-known/nodeinfo', 200);
	await observe('nodeinfo 2.1', '/nodeinfo/2.1', 200, { body: nodeinfoBody({ fresh: true }) });
	await observe('nodeinfo 2.0', '/nodeinfo/2.0', 200, { body: nodeinfoBody() });
	// v12 behavior pinned as it is: the cached object lost `software.repository` when 2.0 was served.
	await observe('nodeinfo 2.1 after 2.0', '/nodeinfo/2.1', 200, { body: nodeinfoBody() });
}

/** A public remote Note received from `peer`; returns its local id and its uri. */
async function postRemoteNote(f, peer, queue) {
	const uri = 'https://peer.example.invalid/notes/discovery';
	const note = { id: uri, type: 'Note', attributedTo: peer.uri, to: ['https://www.w3.org/ns/activitystreams#Public'], cc: [], content: '<p>Remote discovery contract</p>', published: '2024-01-02T03:04:08.000Z', attachment: [], tag: [] };
	await peer.post({ '@context': 'https://www.w3.org/ns/activitystreams', id: 'https://peer.example.invalid/activities/create-discovery', type: 'Create', actor: peer.uri, object: note }, { name: 'discovery remote create', queue });
	const { rows } = await f.db.query('SELECT id FROM note WHERE uri=$1', [uri]);
	assert.equal(rows.length, 1, 'Remote discovery note persisted');
	return { id: rows[0].id, uri };
}

async function deleteRemoteNote(f, peer, queue, uri) {
	await peer.post({ '@context': 'https://www.w3.org/ns/activitystreams', id: 'https://peer.example.invalid/activities/delete-discovery', type: 'Delete', actor: peer.uri, object: { type: 'Tombstone', id: uri, formerType: 'Note' } }, { name: 'discovery remote delete', queue });
	assert.equal((await f.db.query('SELECT count(*)::integer AS n FROM note WHERE uri=$1', [uri])).rows[0].n, 0, 'Remote discovery note deleted');
}

/**
 * A local custom emoji named `regdiscovery`. admin/emoji/add names the emoji
 * after the drive file, so the file is uploaded under that name first. The
 * file URLs hold a random access key and get aliases.
 */
async function addEmoji(f, admin, call, label) {
	const form = new FormData();
	form.set('i', admin.token);
	form.set('name', 'regdiscovery.png');
	form.set('file', new Blob([await readFile(resolve(root, 'packages/backend/test/resources/with-alpha.png'))], { type: 'image/png' }), 'regdiscovery.png');
	const upload = await fetch(`${f.base}/api/drive/files/create`, { method: 'POST', body: form, signal: AbortSignal.timeout(15000) });
	const file = await upload.json();
	await f.idle();
	assert.equal(upload.status, 200, JSON.stringify(file));
	assert.equal(file.name, 'regdiscovery.png', 'The emoji file must not be deduplicated into another drive file');
	for (const key of ['url', 'webpublicUrl', 'thumbnailUrl']) label(file[key], `discovery-emoji-file-${key}`);
	const { id } = await call('admin/emoji/add', { fileId: file.id }, admin);
	label(id, 'discovery-emoji');
	const { rows } = await f.db.query('SELECT name FROM emoji WHERE id=$1', [id]);
	assert.deepEqual(rows, [{ name: 'regdiscovery' }]);
	return { id, name: rows[0].name, fileId: file.id };
}
