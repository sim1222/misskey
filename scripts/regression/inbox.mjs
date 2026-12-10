import assert from 'node:assert/strict';
import { generateKeyPairSync, createHash, sign } from 'node:crypto';
import { requireBackend, eventually, notified } from './harness.mjs';
import { fixtureQueues, remoteActor } from './remote-actor.mjs';
import { CONTEXTS } from '../../packages/backend/built/core/remote/activitypub/misc/contexts.js';

export async function inboxScenarios(f, o, alice, localNoteId) {
	const queues = fixtureQueues(f, ['inbox', 'deliver']);
	const [inbox, deliver] = queues;
	// Seed a previously discovered peer. No production identity or private data is required.
	const peer = await remoteActor(f, { id: 'zzzzzzzz01', instanceId: 'zzzzzzzz02', username: 'regremote', path: 'remote', host: 'peer.example.invalid', template: alice.id, inbox });
	const remoteId = peer.id;
	const remote = peer.uri;
	const invalidTransportKey = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } }).privateKey;
	const ldSign = async value => {
		const options = { type: 'RsaSignature2017', creator: `${remote}#main-key`, created: '2024-01-02T03:04:05Z' };
		const normalize = value => requireBackend('jsonld').canonize(value, { algorithm: 'URDNA2015', format: 'application/n-quads', documentLoader: async url => {
			assert.ok(Object.hasOwn(CONTEXTS, url), `Reference signer must not fetch ${url}`);
			return { contextUrl: null, documentUrl: url, document: CONTEXTS[url] };
		} });
		const hash = value => createHash('sha256').update(value).digest('hex');
		const { type: _type, ...proof } = options;
		const input = hash(await normalize({ ...proof, '@context': 'https://w3id.org/identity/v1' })) + hash(await normalize(value));
		return { ...value, signature: { ...options, signatureValue: sign('sha256', Buffer.from(input), peer.privateKey).toString('base64') } };
	};
	o.alias(remoteId, 'remote-user');
	const send = async (name, activity, expected = 202, tamper = false, signingKey = peer.privateKey) => {
		o.record(name, await peer.post(activity, { expected, tamper, signingKey, name }));
	};
	const activity = (type, object, suffix) => ({ '@context': 'https://www.w3.org/ns/activitystreams', id: `https://peer.example.invalid/activities/${suffix}`, type, actor: remote, object });
	try {
		const follow = activity('Follow', `${f.base}/users/${alice.id}`, 'follow');
		await notified(f, () => send('signed remote follow', follow), { notifieeId: alice.id, notifierId: remoteId, type: 'follow' });
		await eventually(async () => assert.equal((await f.db.query('SELECT count(*)::integer AS n FROM following WHERE "followerId"=$1 AND "followeeId"=$2', [remoteId, alice.id])).rows[0].n, 1), 'remote following persisted');
		const accepts = await eventually(async () => {
			const jobs = await deliver.getJobs(['waiting', 'active', 'delayed']);
			const accept = jobs.find(job => job.data.content.type === 'Accept');
			assert.ok(accept, 'Follow must enqueue Accept');
			return accept.data;
		}, 'Accept delivery queued');
		o.record('queued activitypub accept', accepts);
		const remoteNote = { id: 'https://peer.example.invalid/notes/contract', type: 'Note', attributedTo: remote, to: ['https://www.w3.org/ns/activitystreams#Public'], cc: [], content: '<p>Remote <strong>日本語</strong> contract</p>', name: null, summary: null, published: '2024-01-02T03:04:05.000Z', attachment: [], tag: [] };
		await send('signed remote create', activity('Create', remoteNote, 'create'));
		const stored = await eventually(async () => {
			const { rows } = await f.db.query('SELECT id,text,visibility,uri,"userId","createdAt" FROM note WHERE uri=$1', [remoteNote.id]);
			assert.equal(rows.length, 1);
			assert.equal(rows[0].createdAt.toISOString(), remoteNote.published);
			return rows[0];
		}, 'remote Note persisted');
		o.record('received remote note row', stored);
		await send('replayed remote create', activity('Create', remoteNote, 'create'));
		const ldSigned = await ldSign(activity('Create', remoteNote, 'create-ld'));
		await send('valid forwarded LD-signed create', ldSigned, 202, false, invalidTransportKey);
		await send('LD-signed content tampering rejected', { ...ldSigned, object: { ...remoteNote, content: 'forged' } }, 202, false, invalidTransportKey);
		await send('LD-signed actor tampering rejected', { ...ldSigned, actor: `${remote}-forged` }, 202, false, invalidTransportKey);
		await send('LD context fetch failure rejected', { ...ldSigned, '@context': `${f.base}/api/__unavailable_ld_context__` }, 202, false, invalidTransportKey);
		await send('LD context hiding activity type rejected', { ...ldSigned, '@context': ['https://www.w3.org/ns/activitystreams', { type: 'https://untrusted.example/type' }] }, 202, false, invalidTransportKey);
		await send('LD graph directive rejected', { ...ldSigned, '@graph': [{ type: 'Note', content: 'hidden' }] }, 202, false, invalidTransportKey);
		const retained = (await f.db.query('SELECT text FROM note WHERE uri=$1', [remoteNote.id])).rows;
		assert.equal(retained.length, 1);
		assert.equal(retained[0].text, stored.text);
		assert.equal((await f.db.query('SELECT count(*)::integer AS n FROM note WHERE uri=$1', [remoteNote.id])).rows[0].n, 1);
		const like = activity('Like', `${f.base}/notes/${localNoteId}`, 'like');
		await notified(f, () => send('signed remote like', like), { notifieeId: alice.id, notifierId: remoteId, type: 'reaction' });
		await eventually(async () => assert.equal((await f.db.query('SELECT count(*)::integer AS n FROM note_reaction WHERE "userId"=$1 AND "noteId"=$2', [remoteId, localNoteId])).rows[0].n, 1), 'remote reaction persisted');
		await send('signed remote undo like', activity('Undo', like, 'undo-like'));
		await eventually(async () => assert.equal((await f.db.query('SELECT count(*)::integer AS n FROM note_reaction WHERE "userId"=$1', [remoteId])).rows[0].n, 0), 'reaction undone');
		const before = (await f.db.query('SELECT count(*)::integer AS n FROM following WHERE "followerId"=$1', [remoteId])).rows[0].n;
		await send('tampered signature rejected before queue', activity('Undo', follow, 'forged-undo'), 401, true);
		assert.equal((await f.db.query('SELECT count(*)::integer AS n FROM following WHERE "followerId"=$1', [remoteId])).rows[0].n, before);
		await send('signed malformed activity rejected', { type: 'Create', actor: 123, object: {} }, 400);
		await send('signed remote delete', activity('Delete', { type: 'Tombstone', id: remoteNote.id, formerType: 'Note' }, 'delete'));
		await eventually(async () => assert.equal((await f.db.query('SELECT count(*)::integer AS n FROM note WHERE uri=$1', [remoteNote.id])).rows[0].n, 0), 'remote Note deleted');
		await send('signed remote undo follow', activity('Undo', follow, 'undo-follow'));
		await eventually(async () => assert.equal((await f.db.query('SELECT count(*)::integer AS n FROM following WHERE "followerId"=$1', [remoteId])).rows[0].n, 0), 'remote follow undone');
		o.record('federation final effects', { following: 0, remoteNotes: 0, remoteReactions: 0, replayCreatedOneNote: true, invalidSignatureChangedNothing: true });
	} finally { await Promise.all(queues.map(queue => queue.close())); }
	return peer;
}

/**
 * Records how Mastodon-style HTML in a received Note and in a received profile (summary and
 * PropertyValue attachments) becomes MFM. `peer` is the actor returned by `inboxScenarios`.
 */
export async function mastodonHtmlScenarios(f, o, { alice, peer }) {
	const [inbox] = fixtureQueues(f, ['inbox']);
	const known = new Set(o.aliases.keys());
	try {
		const remote = peer.uri;
		const send = async (name, activity) => o.record(name, await peer.post(activity, { name, queue: inbox }));
		const activity = (type, object, suffix) => ({ '@context': 'https://www.w3.org/ns/activitystreams', id: `https://peer.example.invalid/activities/${suffix}`, type, actor: remote, object });
		// Mastodon-style HTML (no `source`, no `_misskey_content`). The only mention is the
		// sender itself, so resolving it stays inside the database.
		const mastodonNote = {
			id: 'https://peer.example.invalid/notes/mastodon', type: 'Note', attributedTo: remote, to: ['https://www.w3.org/ns/activitystreams#Public'], cc: [],
			content: '<p>Hi <span class="h-card"><a href="https://peer.example.invalid/@regremote" class="u-url mention">@<span>regremote</span></a></span> '
				+ '<a href="https://peer.example.invalid/tags/RegMastodon" class="mention hashtag" rel="tag">#<span>RegMastodon</span></a><br>\n'
				+ '<a href="https://example.com/very/long/path"><span class="invisible">https://</span><span class="ellipsis">example.com/very</span><span class="invisible">/long/path</span></a> &amp; &lt;b&gt;</p><p>2nd</p>',
			tag: [{ type: 'Hashtag', name: '#RegMastodon', href: 'https://peer.example.invalid/tags/RegMastodon' }, { type: 'Mention', href: remote, name: '@regremote@peer.example.invalid' }],
			published: '2024-01-02T03:04:06.000Z', attachment: [],
		};
		await send('signed mastodon create', activity('Create', mastodonNote, 'create-mastodon'));
		const mastodonRow = await eventually(async () => {
			const { rows } = await f.db.query('SELECT text, tags, mentions, "mentionedRemoteUsers" FROM note WHERE uri=$1', [mastodonNote.id]);
			assert.equal(rows.length, 1);
			return rows[0];
		}, 'Mastodon-style Note persisted');
		o.record('received mastodon note row', mastodonRow);
		await send('signed mastodon delete', activity('Delete', { type: 'Tombstone', id: mastodonNote.id, formerType: 'Note' }, 'delete-mastodon'));
		await eventually(async () => assert.equal((await f.db.query('SELECT count(*)::integer AS n FROM note WHERE uri=$1', [mastodonNote.id])).rows[0].n, 0), 'Mastodon-style Note deleted');
		// A second actor, so that `regremote`'s profile stays as the earlier observations recorded it.
		const profilePeer = await remoteActor(f, { id: 'zzzzzzzz03', instanceId: 'zzzzzzzz02', username: 'regprofile', host: 'peer.example.invalid', template: alice.id, inbox });
		o.alias(profilePeer.id, 'remote-profile-user');
		const person = {
			id: profilePeer.uri, type: 'Person', preferredUsername: 'regprofile', inbox: 'https://peer.example.invalid/inbox',
			// Without a shared inbox, v12 fails after the profile update and the job is retried.
			endpoints: { sharedInbox: 'https://peer.example.invalid/inbox' },
			summary: '<p>Profile <span class="h-card"><a href="https://peer.example.invalid/@regremote" class="u-url mention">@<span>regremote</span></a></span> '
				+ '<a href="https://peer.example.invalid/tags/RegMastodon" class="mention hashtag" rel="tag">#<span>RegMastodon</span></a><br>\n&amp; &lt;b&gt;</p><p>2nd</p>',
			tag: [{ type: 'Hashtag', name: '#RegMastodon', href: 'https://peer.example.invalid/tags/RegMastodon' }],
			attachment: [
				{ type: 'PropertyValue', name: 'Site', value: '<a href="https://example.com" rel="me nofollow noopener noreferrer" target="_blank"><span class="invisible">https://</span><span class="">example.com</span></a>' },
				{ type: 'PropertyValue', name: 'Plain', value: 'a &amp; b' },
			],
		};
		const update = { '@context': 'https://www.w3.org/ns/activitystreams', id: 'https://peer.example.invalid/activities/update-profile-html', type: 'Update', actor: profilePeer.uri, object: person };
		o.record('signed remote profile update', await profilePeer.post(update, { name: 'signed remote profile update' }));
		o.record('received profile HTML conversion', (await f.db.query('SELECT description, fields FROM user_profile WHERE "userId"=$1', [profilePeer.id])).rows[0]);
	} finally {
		// `id-N` labels are numbered by the alias count; later observations keep their numbers.
		for (const value of [...o.aliases.keys()]) if (!known.has(value)) o.aliases.delete(value);
		await inbox.close();
	}
}
