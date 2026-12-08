import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { root } from './harness.mjs';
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
	for (const name of ['viewer', 'viewer2', 'follower', 'followee', 'mutual', 'stranger', 'muted', 'blocker', 'blocked', 'lonely', 'locked', 'suspended']) {
		users[name] = await call('signup', { username: `mx${name}`, password });
	}
	for (const [name, user] of Object.entries(users)) o.alias(user.id, `u:${name}`);
	const { viewer, viewer2, follower, followee, mutual, stranger, muted, blocker, blocked, locked, suspended } = users;

	// v12 caches the authenticated user per token forever, and i/update does not
	// refresh that cache, so showTimelineReplies set through the API would never
	// reach viewer2's timelines. Set it before viewer2's first authenticated call.
	await f.db.query('UPDATE "user" SET "showTimelineReplies" = true WHERE id = $1', [viewer2.id]);
	// Word mutes are cached for every user when the process creates its first note.
	await call('i/update', { mutedWords: [['mxmuteword'], '/mxsecret\\d+/'], mutedInstances: ['remote-b.example.invalid'] }, viewer);
	await call('i/update', { isLocked: true }, locked);

	const [inbox] = fixtureQueues(f, ['inbox']);
	const remotes = {};
	try {
		for (const [role, host, id, instanceId] of [['remote', 'remote-a.example.invalid', 'mxremote01', 'mxremote02'], ['remote-b', 'remote-b.example.invalid', 'mxremote03', 'mxremote04']]) {
			remotes[role] = await remoteActor(f, { id, instanceId, username: `mx${role.replace('-', '')}`, host, template: stranger.id, inbox });
			o.alias(id, `u:${role}`);
			users[role] = { id };
		}
		// Remote follows wait for the remote Accept, as with a real server.
		for (const [from, role] of [[viewer, 'remote'], [viewer, 'remote-b'], [viewer2, 'remote']]) {
			await call('following/create', { userId: remotes[role].id }, from);
			const follow = { type: 'Follow', id: `${f.base}/follows/${from.id}/${remotes[role].id}`, actor: `${f.base}/users/${from.id}`, object: remotes[role].uri };
			await remotes[role].post({ '@context': 'https://www.w3.org/ns/activitystreams', id: `${remotes[role].uri}/accepts/${from.id}`, type: 'Accept', actor: remotes[role].uri, object: follow });
			await f.idle();
		}
	} catch (error) { await inbox.close(); throw error; }

	// Antennas collect notes as they are created, so they precede every note.
	const lists = {};
	const antennas = {};
	const antennaParams = { excludeKeywords: [], users: [], caseSensitive: false, withReplies: false, withFile: false, notify: false };
	// A list may not hold someone who blocks its owner, so the blocked side stands in.
	for (const [name, owner, members, antenna] of [
		// Replies are collected so that the reader's mute and block filters remove some on read.
		['viewer', viewer, [followee, stranger, muted, blocked, locked], { src: 'all', keywords: [['matrix']], withReplies: true }],
		['viewer2', viewer2, [followee, mutual], { src: 'users', keywords: [], users: ['mxfollowee', 'mxmutual'] }],
	]) {
		lists[name] = await call('users/lists/create', { name: `matrix list ${name}` }, owner);
		o.alias(lists[name].id, `l:${name}`);
		for (const member of members) await call('users/lists/push', { listId: lists[name].id, userId: member.id }, owner);
		antennas[name] = await call('antennas/create', { name: `matrix antenna ${name}`, ...antennaParams, ...antenna }, owner);
		o.alias(antennas[name].id, `a:${name}`);
	}
	// The process keeps antennas in memory and applies creation, update and
	// deletion through Redis events: one antenna is retargeted, one removed.
	const retargeted = await call('antennas/create', { name: 'matrix antenna retargeted', ...antennaParams, src: 'all', keywords: [['nothing matches this']] }, viewer);
	await call('antennas/update', { antennaId: retargeted.id, name: 'matrix antenna retargeted', ...antennaParams, src: 'all', keywords: [['image']] }, viewer);
	antennas.retargeted = retargeted;
	o.alias(retargeted.id, 'a:retargeted');
	const removed = await call('antennas/create', { name: 'matrix antenna removed', ...antennaParams, src: 'all', keywords: [['matrix']] }, viewer);
	await call('antennas/delete', { antennaId: removed.id }, viewer);

	const notes = {};
	const remotePost = async (role) => {
		const host = new URL(remotes[role].uri).host;
		const object = { id: `https://${host}/notes/public`, type: 'Note', attributedTo: remotes[role].uri, to: ['https://www.w3.org/ns/activitystreams#Public'], cc: [], content: `<p>${role} public matrix</p>`, published: new Date(Date.now() - 5).toISOString(), attachment: [], tag: [] };
		await remotes[role].post({ '@context': 'https://www.w3.org/ns/activitystreams', id: `https://${host}/activities/create-public`, type: 'Create', actor: remotes[role].uri, object });
		await f.idle();
		const { rows: [row] } = await f.db.query('SELECT id, "createdAt" FROM note WHERE uri = $1', [object.id]);
		assert.ok(row, `${role} note stored`);
		o.alias(row.id, `n:${role}/public`);
		o.alias(row.createdAt.toISOString(), `t:${role}/public`);
		notes[`${role}/public`] = { id: row.id };
	};
	try {
		for (const role of Object.keys(remotes)) await remotePost(role);
	} finally { await inbox.close(); }

	for (const [from, to] of [[follower, viewer], [viewer, followee], [viewer, mutual], [mutual, viewer], [viewer2, followee], [viewer2, stranger], [viewer, muted], [viewer, blocker], [viewer, locked], [viewer2, locked], [viewer, suspended]]) {
		await call('following/create', { userId: to.id }, from);
	}
	// viewer's request to the locked account stays pending; viewer2's is accepted.
	await call('following/requests/accept', { userId: viewer2.id }, locked);
	await call('mute/create', { userId: muted.id }, viewer);
	await call('blocking/create', { userId: viewer.id }, blocker);
	await call('blocking/create', { userId: blocked.id }, viewer);

	const files = {};
	const upload = async (label, owner, bytes, type, name) => {
		const form = new FormData();
		form.set('i', owner.token);
		form.set('file', new Blob([bytes], { type }), name);
		const response = await fetch(`${f.base}/api/drive/files/create`, { method: 'POST', body: form, signal: AbortSignal.timeout(15000) });
		const file = await response.json();
		assert.equal(response.status, 200, `seed upload ${label}: ${JSON.stringify(file).slice(0, 500)}`);
		await f.idle();
		o.alias(file.id, `f:${label}`);
		// Storage keys in file URLs are random; the role name replaces them. The webpublic URL (served in
		// place of the original for images with EXIF or above 2048px) is not in the uploader's pack.
		const { rows: [stored] } = await f.db.query('SELECT url, "thumbnailUrl", "webpublicUrl" FROM drive_file WHERE id = $1', [file.id]);
		for (const key of ['url', 'thumbnailUrl', 'webpublicUrl']) if (stored[key] && !o.aliases.has(stored[key])) o.alias(stored[key], `f:${label}:${key}`);
		files[label] = file;
		return file;
	};
	const png = await readFile(resolve(root, 'packages/backend/test/resources/with-alpha.png'));
	await upload('followee/image', followee, png, 'image/png', 'image.png');
	await upload('followee/text', followee, Buffer.from('matrix text attachment\n'), 'text/plain', 'note.txt');
	// Identical bytes from one owner return the existing file, so the sensitive
	// image must differ from the plain one or the flag would apply to both. It is
	// a static PNG because an animated one is typed image/apng.
	const sensitive = await upload('followee/sensitive', followee, await readFile(resolve(root, 'packages/backend/test/resources/Lenna.png')), 'image/png', 'sensitive.png');
	assert.notEqual(sensitive.id, files['followee/image'].id);
	await call('drive/files/update', { fileId: sensitive.id, isSensitive: true }, followee);
	for (const owner of ['stranger', 'mutual', 'viewer']) await upload(`${owner}/image`, users[owner], png, 'image/png', `${owner}.png`);

	const channels = {};
	for (const name of ['followed', 'unfollowed']) {
		channels[name] = await call('channels/create', { name: `matrix ${name}` }, followee);
		o.alias(channels[name].id, `c:${name}`);
	}
	await call('channels/follow', { channelId: channels.followed.id }, viewer);

	const post = async (label, author, params) => {
		const { createdNote } = await call('notes/create', params, author);
		o.alias(createdNote.id, `n:${label}`);
		o.alias(createdNote.createdAt, `t:${label}`);
		notes[label] = createdNote;
		return createdNote;
	};
	for (const [name, author] of Object.entries({ viewer, followee, mutual, stranger, muted, blocker, blocked, follower, locked })) {
		await post(`${name}/public`, author, { text: `${name} public #matrix` });
		await post(`${name}/home`, author, { text: `${name} home`, visibility: 'home' });
		await post(`${name}/followers`, author, { text: `${name} followers`, visibility: 'followers' });
		await post(`${name}/specified`, author, { text: `${name} specified`, visibility: 'specified', visibleUserIds: author === viewer ? [mutual.id] : [viewer.id] });
		await post(`${name}/local-only`, author, { text: `${name} local only`, localOnly: true });
	}
	await post('stranger/reply-to-viewer', stranger, { text: 'reply to viewer', replyId: notes['viewer/public'].id });
	await post('followee/reply-to-stranger', followee, { text: 'reply to stranger', replyId: notes['stranger/public'].id });
	await post('followee/self-reply', followee, { text: 'reply to myself', replyId: notes['followee/public'].id });
	await post('followee/renote-stranger', followee, { renoteId: notes['stranger/public'].id });
	await post('mutual/quote-viewer', mutual, { text: 'quote of viewer', renoteId: notes['viewer/public'].id });
	await post('muted/reply-to-viewer', muted, { text: 'muted reply', replyId: notes['viewer/public'].id });
	// Mute, block and instance mute also apply to the replied and renoted note's author.
	for (const target of ['muted', 'blocker', 'remote-b', 'remote']) {
		await post(`followee/renote-${target}`, followee, { renoteId: notes[`${target}/public`].id });
		if (target !== 'remote') await post(`followee/reply-to-${target}`, followee, { text: `reply to ${target} #matrix`, replyId: notes[`${target}/public`].id });
	}
	// includeMyRenotes and includeRenotedMyNotes drop pure renotes only, never quotes.
	await post('viewer/renote-followee', viewer, { renoteId: notes['followee/public'].id });
	await post('followee/renote-viewer', followee, { renoteId: notes['viewer/public'].id });

	// Word mutes, plain and regular expression.
	await post('followee/muted-word', followee, { text: 'mxmuteword public #matrix' });
	await post('followee/regex-muted', followee, { text: 'mxsecret42 public #matrix' });
	// Attachments: image, non-image, sensitive, behind a warning, and other authors.
	await post('followee/image', followee, { text: 'image #matrix', fileIds: [files['followee/image'].id] });
	await post('followee/image-2', followee, { text: 'second image #matrix', fileIds: [files['followee/image'].id] });
	await post('followee/image-3', followee, { text: 'third image', fileIds: [files['followee/image'].id] });
	await post('followee/text-file', followee, { text: 'text file #matrix', fileIds: [files['followee/text'].id] });
	await post('followee/sensitive', followee, { text: 'sensitive #matrix', fileIds: [files['followee/sensitive'].id] });
	await post('followee/cw-image', followee, { text: 'image behind a warning', cw: 'image warning', fileIds: [files['followee/image'].id] });
	await post('stranger/image', stranger, { text: 'stranger image #matrix', fileIds: [files['stranger/image'].id] });
	await post('mutual/image', mutual, { text: 'mutual image #matrix', fileIds: [files['mutual/image'].id] });
	// Polls, content warnings, mentions hidden by visibility.
	await post('mutual/poll', mutual, { text: 'poll #matrix', poll: { choices: ['left', 'right'] } });
	await post('mutual/cw', mutual, { text: 'behind a warning #matrix', cw: 'matrix warning' });
	// Specified notes never reach antennas, even when the owner may see them.
	await post('followee/specified-matrix', followee, { text: 'specified for viewer #matrix', visibility: 'specified', visibleUserIds: [viewer.id] });
	await post('stranger/mention-viewer-followers', stranger, { text: '@mxviewer followers mention', visibility: 'followers' });
	// Renote shapes: renote of a renote, and quotes that carry no text.
	await post('mutual/renote-of-renote', mutual, { renoteId: notes['followee/renote-stranger'].id });
	await post('followee/quote-file-only', followee, { renoteId: notes['stranger/public'].id, fileIds: [files['followee/image'].id] });
	await post('followee/quote-poll-only', followee, { renoteId: notes['stranger/public'].id, poll: { choices: ['yes', 'no'] } });
	await post('followee/quote-cw-only', followee, { renoteId: notes['stranger/public'].id, cw: 'quote warning' });
	await post('viewer/quote-file-only', viewer, { renoteId: notes['followee/public'].id, fileIds: [files['viewer/image'].id] });
	await post('followee/quote-viewer-poll-only', followee, { renoteId: notes['viewer/public'].id, poll: { choices: ['up', 'down'] } });
	// Tagged reply and quote for the tag search's reply and renote filters.
	await post('stranger/tagged-reply', stranger, { text: 'tagged reply #matrix', replyId: notes['followee/public'].id });
	await post('mutual/tagged-quote', mutual, { text: 'tagged quote #matrix', renoteId: notes['followee/public'].id });
	// Channels: followed and unfollowed, and a channel note renoted outside it.
	await post('followee/channel-followed', followee, { text: 'followed channel #matrix', channelId: channels.followed.id });
	await post('mutual/channel-followed-2', mutual, { text: 'followed channel two', channelId: channels.followed.id });
	await post('followee/channel-followed-3', followee, { text: 'followed channel three', channelId: channels.followed.id });
	await post('stranger/channel-followed-4', stranger, { text: 'followed channel four', channelId: channels.followed.id });
	await post('followee/channel-unfollowed', followee, { text: 'followee in unfollowed channel', channelId: channels.unfollowed.id });
	await post('stranger/channel-unfollowed', stranger, { text: 'unfollowed channel #matrix', channelId: channels.unfollowed.id });
	await post('stranger/renote-channel', stranger, { renoteId: notes['followee/channel-followed'].id });
	// Thread mute applies to mentions only: it hides the muted root and the replies in its thread.
	await post('viewer/muted-thread', viewer, { text: 'viewer thread to mute' });
	await post('mutual/reply-in-muted-thread', mutual, { text: '@mxviewer reply in muted thread', replyId: notes['viewer/muted-thread'].id });
	await call('notes/thread-muting/create', { noteId: notes['viewer/muted-thread'].id }, viewer);
	await post('mutual/muted-thread-root', mutual, { text: '@mxviewer muted thread root' });
	await call('notes/thread-muting/create', { noteId: notes['mutual/muted-thread-root'].id }, viewer);
	// Posted, then the account is suspended; and a mention that is deleted again.
	await post('suspended/public', suspended, { text: 'suspended public #matrix' });
	await call('admin/suspend-user', { userId: suspended.id }, users.admin);
	await post('stranger/deleted', stranger, { text: '@mxviewer deleted reply #matrix', replyId: notes['viewer/public'].id });
	await call('notes/delete', { noteId: notes['stranger/deleted'].id }, stranger);

	// Domain seeds reuse the same idle-waiting helpers and alias conventions.
	return { users, notes, channels, lists, antennas, files, remotes, tools: { call, post, upload } };
}
