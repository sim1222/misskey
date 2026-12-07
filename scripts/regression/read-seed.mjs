import assert from 'node:assert/strict';
import { fixtureQueues, remoteActor } from './remote-actor.mjs';

const password = 'matrix-pass-24';

/**
 * Seeds a deterministic social graph and note set for the read-path matrix.
 * Every write waits until the application is idle, and every created entity
 * (including its creation time) gets a stable alias named after its role.
 */
export async function seedReadFixture(f, o) {
	const call = async (endpoint, params = {}, user) => {
		const response = await fetch(`${f.base}/api/${endpoint}`, {
			method: 'POST', headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ ...params, ...(user ? { i: user.token } : {}) }), signal: AbortSignal.timeout(15000),
		});
		const text = await response.text();
		assert.ok(response.status === 200 || response.status === 204, `seed ${endpoint}: ${response.status} ${text.slice(0, 500)}`);
		await f.idle();
		return text ? JSON.parse(text) : null;
	};
	const users = {};
	users.admin = await call('admin/accounts/create', { username: 'mxadmin', password });
	await call('admin/update-meta', { disableRegistration: false }, users.admin);
	for (const name of ['viewer', 'viewer2', 'follower', 'followee', 'mutual', 'stranger', 'muted', 'blocker', 'blocked']) {
		users[name] = await call('signup', { username: `mx${name}`, password });
	}
	for (const [name, user] of Object.entries(users)) o.alias(user.id, `u:${name}`);
	const { viewer, viewer2, follower, followee, mutual, stranger, muted, blocker, blocked } = users;
	await call('i/update', { showTimelineReplies: true }, viewer2);
	for (const [from, to] of [[follower, viewer], [viewer, followee], [viewer, mutual], [mutual, viewer], [viewer2, followee], [viewer2, stranger], [viewer, muted], [viewer, blocker]]) {
		await call('following/create', { userId: to.id }, from);
	}
	await call('mute/create', { userId: muted.id }, viewer);
	await call('blocking/create', { userId: viewer.id }, blocker);
	await call('blocking/create', { userId: blocked.id }, viewer);

	const notes = {};
	const post = async (label, author, params) => {
		const { createdNote } = await call('notes/create', params, author);
		o.alias(createdNote.id, `n:${label}`);
		o.alias(createdNote.createdAt, `t:${label}`);
		notes[label] = createdNote;
		return createdNote;
	};
	for (const [name, author] of Object.entries({ viewer, followee, mutual, stranger, muted, blocker, blocked, follower })) {
		await post(`${name}/public`, author, { text: `${name} public #matrix` });
		await post(`${name}/home`, author, { text: `${name} home`, visibility: 'home' });
		await post(`${name}/followers`, author, { text: `${name} followers`, visibility: 'followers' });
		await post(`${name}/specified`, author, { text: `${name} specified`, visibility: 'specified', visibleUserIds: author === viewer ? [mutual.id] : [viewer.id] });
		await post(`${name}/local-only`, author, { text: `${name} local only`, localOnly: true });
	}
	await post('stranger/reply-to-viewer', stranger, { text: 'reply to viewer', replyId: notes['viewer/public'].id });
	await post('followee/reply-to-stranger', followee, { text: 'reply to stranger', replyId: notes['stranger/public'].id });
	await post('followee/renote-stranger', followee, { renoteId: notes['stranger/public'].id });
	await post('mutual/quote-viewer', mutual, { text: 'quote of viewer', renoteId: notes['viewer/public'].id });
	await post('muted/reply-to-viewer', muted, { text: 'muted reply', replyId: notes['viewer/public'].id });

	const [inbox] = fixtureQueues(f, ['inbox']);
	try {
		const remote = await remoteActor(f, { id: 'mxremote01', instanceId: 'mxremote02', username: 'mxremote', host: 'remote-a.example.invalid', template: stranger.id, inbox });
		o.alias(remote.id, 'u:remote');
		const object = { id: 'https://remote-a.example.invalid/notes/public', type: 'Note', attributedTo: remote.uri, to: ['https://www.w3.org/ns/activitystreams#Public'], cc: [], content: '<p>remote public</p>', published: new Date(Date.now() - 5).toISOString(), attachment: [], tag: [] };
		await remote.post({ '@context': 'https://www.w3.org/ns/activitystreams', id: 'https://remote-a.example.invalid/activities/create-public', type: 'Create', actor: remote.uri, object });
		await f.idle();
		const { rows: [row] } = await f.db.query('SELECT id, "createdAt" FROM note WHERE uri = $1', [object.id]);
		assert.ok(row, 'remote note stored');
		o.alias(row.id, 'n:remote/public');
		o.alias(row.createdAt.toISOString(), 't:remote/public');
		users.remote = { id: remote.id };
	} finally { await inbox.close(); }
	return { users, notes };
}
