/**
 * The signed-in user's own reads: the self pack, notifications, access tokens
 * and apps, favorites, gallery and page likes, own pages and gallery posts,
 * registry, sign-in history and webhooks.
 *
 * Excluded (they write): i/2fa/*, i/change-password, i/delete-account,
 * i/export-*, i/import-*, i/pin, i/unpin, i/update, i/update-email,
 * i/read-*, i/regenerate-token, i/revoke-token, i/registry/set|remove,
 * i/webhooks/create|update|delete, app/create, auth/accept,
 * auth/session/generate|userkey, miauth/gen-token.
 * Left to the domain that seeds user groups: i/user-group-invites.
 *
 * Integration notes: this domain should seed last, because its final step
 * aliases every notification row (later domains' notifications for these
 * viewers would be unaliased), and its webhooks are then created after every
 * other write. Access-token reads update access_token.lastUsedAt, so the
 * token cases ("via ... token", run as anonymous with an explicit `i`) come
 * after i/apps, and no other domain may use these tokens.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { root } from '../harness.mjs';

const password = 'matrix-pass-24';

// POST /api/signin through node:http with fixed headers, because the signin
// row stores the request headers and fetch adds version-dependent ones.
function signin(base, username, pass) {
	const body = JSON.stringify({ username, password: pass });
	return new Promise((ok, fail) => {
		const request = http.request(new URL('/api/signin', base), {
			method: 'POST', agent: false,
			headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'user-agent': 'matrix-seed', accept: 'application/json', connection: 'close' },
		}, response => {
			response.resume();
			response.on('end', () => ok(response.statusCode));
		});
		request.on('error', fail);
		request.end(body);
	});
}

async function seed(f, o, { users, notes, files, tools: { call, upload } }) {
	const { viewer, viewer2, followee, stranger, muted, admin } = users;
	const aliasRow = async (sql, params, label) => {
		const { rows: [row] } = await f.db.query(sql, params);
		assert.ok(row, `seed ${label}`);
		o.alias(row.id, label);
		return row.id;
	};

	// Notification filters: a muted follower, a follower suspended afterwards
	// (suspension unfollows and marks its notifications read), and a follow
	// notification that viewer2 receives pre-read through mutingNotificationTypes.
	const fan = await call('signup', { username: 'mxifan', password });
	o.alias(fan.id, 'u:i:fan');
	const gone = await call('signup', { username: 'mxisuspended', password });
	o.alias(gone.id, 'u:i:suspended');
	await call('following/create', { userId: viewer.id }, muted);
	await call('following/create', { userId: viewer.id }, gone);
	await call('admin/suspend-user', { userId: gone.id }, admin);
	await call('i/update', { mutingNotificationTypes: ['follow'] }, viewer2);
	await call('following/create', { userId: viewer2.id }, fan);
	// i:quiet's only unread notifications come from a user it mutes and from an
	// app (no notifier); v12's unread flag skips both.
	const quiet = await call('signup', { username: 'mxiquiet', password });
	o.alias(quiet.id, 'u:i:quiet');
	users['i:quiet'] = quiet;
	await call('following/create', { userId: quiet.id }, fan);
	await call('mute/create', { userId: fan.id }, quiet);
	await call('notifications/create', { body: 'i domain quiet body' }, quiet);

	// A second image (identical bytes from one owner would return the existing
	// file) and a file that is deleted after gallery posts and pages use it.
	// rotate.jpg: the drive domain checks that viewer has no copy of the PNGs it looks up by hash.
	const image2 = await upload('i:viewer/image-2', viewer, await readFile(resolve(root, 'packages/backend/test/resources/rotate.jpg')), 'image/jpeg', 'image-2.jpg');
	const temp = await upload('i:viewer/gallery-tmp', viewer, Buffer.from('gallery temp attachment\n'), 'text/plain', 'gallery-tmp.txt');

	// Favorites have no visibility, mute or block filter.
	for (const [name, labels] of Object.entries({
		viewer: ['followee/public', 'stranger/followers', 'viewer/public', 'remote/public', 'blocker/public', 'muted/public', 'suspended/public'],
		viewer2: ['followee/public', 'mutual/public'],
	})) {
		for (const label of labels) {
			await call('notes/favorites/create', { noteId: notes[label].id }, users[name]);
			await aliasRow('SELECT id FROM note_favorite WHERE "userId" = $1 AND "noteId" = $2', [users[name].id, notes[label].id], `fav:i:${name}/${label}`);
		}
	}
	// Pins are listed newest first.
	for (const label of ['viewer/public', 'viewer/followers']) await call('i/pin', { noteId: notes[label].id }, viewer);

	// Pages. Block ids are not id-shaped, and no legacy 'input' block is used
	// (packing one writes the page back). attachedFiles keeps the owner's
	// existing images only.
	const pages = {};
	const page = async (label, owner, params = {}) => {
		const created = await call('pages/create', { title: `${label} page`, name: `i-${label.replace('/', '-')}`, summary: null, content: [], variables: [], script: '', ...params }, users[owner]);
		o.alias(created.id, `p:i:${label}`);
		pages[label] = created.id;
	};
	await page('viewer/blocks', 'viewer', {
		summary: 'page summary',
		content: [
			{ id: 'block-text', type: 'text', text: 'viewer page' },
			{ id: 'block-own-image', type: 'image', fileId: files['viewer/image'].id },
			{ id: 'block-section', type: 'section', title: 'section', children: [
				{ id: 'block-foreign-image', type: 'image', fileId: files['followee/image'].id },
				{ id: 'block-second-image', type: 'image', fileId: image2.id },
				{ id: 'block-deleted-image', type: 'image', fileId: temp.id },
			] },
		],
		variables: [{ id: 'var-one', type: 'text', name: 'greeting', value: 'hello' }],
		script: 'page script', eyeCatchingImageId: files['viewer/image'].id, font: 'serif', alignCenter: true, hideTitleWhenPinned: true,
	});
	for (const label of ['viewer/plain', 'viewer/pinned', 'viewer/liked']) await page(label, 'viewer');
	for (const label of ['followee/one', 'followee/two', 'mutual/one', 'stranger/one', 'stranger/deleted']) await page(label, label.split('/')[0]);
	for (const [name, labels] of Object.entries({ viewer: ['followee/one', 'followee/two', 'mutual/one', 'stranger/one', 'stranger/deleted'], viewer2: ['followee/one', 'viewer/liked'] })) {
		for (const label of labels) {
			await call('pages/like', { pageId: pages[label] }, users[name]);
			await aliasRow('SELECT id FROM page_like WHERE "userId" = $1 AND "pageId" = $2', [users[name].id, pages[label]], `pl:i:${name}/${label}`);
		}
	}
	await call('pages/delete', { pageId: pages['stranger/deleted'] }, stranger);
	await call('i/update', { pinnedPageId: pages['viewer/pinned'] }, viewer);

	// Gallery posts keep their file order; a deleted file stays in fileIds and drops from files.
	const posts = {};
	for (const [label, fileIds, isSensitive = false] of [
		['viewer/one', [files['viewer/image'].id]],
		['viewer/sensitive', [files['viewer/image'].id], true],
		['viewer/two-files', [image2.id, files['viewer/image'].id]],
		['viewer/deleted-file', [temp.id, files['viewer/image'].id]],
		['viewer/three', [files['viewer/image'].id]],
		['followee/one', [files['followee/image'].id]],
		['followee/sensitive', [files['followee/sensitive'].id], true],
		['followee/two', [files['followee/image'].id]],
		['followee/three', [files['followee/image'].id]],
		['mutual/one', [files['mutual/image'].id]],
		['stranger/one', [files['stranger/image'].id]],
		['stranger/deleted', [files['stranger/image'].id]],
	]) {
		const created = await call('gallery/posts/create', { title: `${label} gallery`, description: 'gallery post', fileIds, isSensitive }, users[label.split('/')[0]]);
		o.alias(created.id, `g:i:${label}`);
		posts[label] = created.id;
	}
	for (const [name, labels] of Object.entries({ viewer: ['followee/one', 'followee/sensitive', 'mutual/one', 'stranger/one', 'stranger/deleted'], viewer2: ['followee/one', 'viewer/one'] })) {
		for (const label of labels) {
			await call('gallery/posts/like', { postId: posts[label] }, users[name]);
			await aliasRow('SELECT id FROM gallery_like WHERE "userId" = $1 AND "postId" = $2', [users[name].id, posts[label]], `gl:i:${name}/${label}`);
		}
	}
	await call('gallery/posts/delete', { postId: posts['stranger/deleted'] }, stranger);
	await call('drive/files/delete', { fileId: temp.id }, viewer);

	// Apps. Creation order differs from viewer's authorization order, so
	// i/authorized-apps (token id order) differs from app id order.
	const apps = {};
	for (const [label, owner, permission, callbackUrl] of [
		['followee', followee, ['read:account', 'read:notifications', 'notes-read'], 'https://app.example.invalid/callback'],
		['anonymous', undefined, ['read:account'], null],
		['viewer', viewer, ['read:account'], 'https://viewer-app.example.invalid/cb'],
		['viewer-unused', viewer, [], null],
		['stranger', stranger, ['read:account'], 'https://stranger-app.example.invalid/cb'],
	]) {
		apps[label] = await call('app/create', { name: `mx ${label} app`, description: 'i domain app', permission, callbackUrl }, owner);
		o.alias(apps[label].id, `app:i:${label}`);
	}
	const tokens = {};
	const miauth = async (label, user, params) => {
		const { token } = await call('miauth/gen-token', { session: null, ...params }, users[user]);
		tokens[`${user}/${label}`] = { token, id: await aliasRow('SELECT id FROM access_token WHERE token = $1', [token], `tok:i:${user}/${label}`) };
	};
	const sessions = {};
	const sessionFor = async app => (await call('auth/session/generate', { appSecret: apps[app].secret })).token;
	const authorize = async (app, user) => {
		const token = await sessionFor(app);
		await call('auth/accept', { token }, users[user]);
		tokens[`${user}/app-${app}`] = { id: await aliasRow('SELECT id FROM access_token WHERE "userId" = $1 AND "appId" = $2', [users[user].id, apps[app].id], `tok:i:${user}/app-${app}`) };
		return token;
	};
	await miauth('cli', 'viewer', { name: 'mx cli', iconUrl: 'https://icon.example.invalid/cli.png', permission: ['read:account', 'write:notifications'] });
	await miauth('reader', 'viewer', { name: 'mx reader', permission: ['read:account', 'read:notifications', 'read:favorites', 'read:gallery', 'read:gallery-likes', 'read:pages', 'read:page-likes'] });
	await authorize('viewer', 'viewer');
	sessions.consumed = await authorize('followee', 'viewer');
	// userkey hands the token to the app and deletes the session. The app signs
	// in with sha256(accessToken + secret) and gets the app's permissions.
	const { accessToken } = await call('auth/session/userkey', { appSecret: apps.followee.secret, token: sessions.consumed });
	tokens['viewer/app-followee'].token = createHash('sha256').update(accessToken + apps.followee.secret).digest('hex');
	await authorize('anonymous', 'viewer');
	await authorize('stranger', 'viewer');
	sessions.accepted = await authorize('followee', 'viewer2');
	await miauth('limited', 'viewer2', { name: 'mx limited', permission: ['read:account'] });
	sessions.pending = await sessionFor('followee');
	for (const label of ['accepted', 'pending']) await aliasRow('SELECT id FROM auth_session WHERE token = $1', [sessions[label]], `as:i:${label}`);

	// App notifications; using the cli token also makes its lastUsedAt the newest.
	await call('notifications/create', { body: 'i domain app body' }, { token: tokens['viewer/cli'].token });
	await call('notifications/create', { body: 'i domain native body', header: 'i domain header', icon: null }, viewer);
	// viewer2's list needs six rows for rows between its paging cursors.
	for (const n of [1, 2]) await call('notifications/create', { body: `i domain viewer2 body ${n}` }, viewer2);

	// Registry: one value of each type, an updated value, nested and removed scopes.
	// Keys such as token, secret or i would be normalized as secrets everywhere.
	for (const [user, scope, values] of [
		[viewer, [], { theme: 'dark', count: 3, zero: 0, flag: false, nothing: null, list: [1, 'two', { three: 3 }], object: { nested: { flag: true, items: ['a', 2] } }, updated: 1 }],
		[viewer, [], { updated: 2 }],
		[viewer, ['client', 'base'], { theme: 'light', widgets: [{ name: 'clock' }, { name: 'notes' }] }],
		[viewer, ['client'], { deck: { columns: 2 } }],
		[viewer, ['trash'], { removed: 'x' }],
		[viewer2, [], { theme: 'viewer2-dark' }],
		[viewer2, ['client', 'base'], { theme: 'viewer2-light' }],
	]) {
		for (const [key, value] of Object.entries(values)) await call('i/registry/set', { key, value, scope }, user);
	}
	await call('i/registry/remove', { key: 'removed', scope: ['trash'] }, viewer);

	// Sign-ins: at most one per second and ten per hour per IP for the whole fixture.
	// viewer's six leave two rows between the paging cursors.
	const signins = {};
	for (const [name, ok] of [['viewer', true], ['viewer', false], ['viewer', true], ['viewer', true], ['viewer', true], ['viewer', true], ['viewer2', true]]) {
		await delay(1100);
		const status = await signin(f.base, `mx${name}`, ok ? password : 'wrong-pass-24');
		assert.equal(status, ok ? 200 : 403, `seed signin ${name}`);
		await f.idle();
		signins[name] = (signins[name] ?? 0) + 1;
		await aliasRow('SELECT id FROM signin WHERE "userId" = $1 ORDER BY id DESC LIMIT 1', [users[name].id], `si:i:${name}/${signins[name]}-${ok ? 'ok' : 'failed'}`);
	}
	// The client address depends on the listen address.
	const { rows: ips } = await f.db.query('SELECT DISTINCT ip FROM signin WHERE "userId" = ANY($1)', [[viewer.id, viewer2.id]]);
	for (const { ip } of ips) o.alias(ip, 'i:signin-ip');

	// Webhooks never fire: one is inactive, the others subscribe to nothing.
	const webhooks = {};
	for (const [label, user, on, active = true] of [['viewer/inactive', viewer, ['note', 'mention', 'follow'], false], ['viewer/silent', viewer, []], ['viewer2/silent', viewer2, []]]) {
		const params = { name: `mx ${label} hook`, url: `https://hooks.example.invalid/${label}`, secret: `whsec-i-${label.replace('/', '-')}-q7`, on };
		const hook = await call('i/webhooks/create', params, user);
		if (!active) await call('i/webhooks/update', { webhookId: hook.id, ...params, active }, user);
		o.alias(hook.id, `wh:i:${label}`);
		webhooks[label] = hook.id;
	}

	// Rows that other domains create without aliases also show up in these
	// lists. Each unaliased notification, favorite and like gets
	// <prefix>:i:<user>/<type/><subject>, where an alias is used without its type prefix.
	const short = id => (o.aliases.get(id) ?? '<?>').slice(1, -1).replace(/^[a-z]+:/, '');
	const taken = new Set(o.aliases.values());
	const aliasUnique = (id, label) => {
		let unique = label;
		for (let n = 2; taken.has(`<${unique}>`); n++) unique = `${label}#${n}`;
		o.alias(id, unique);
		taken.add(`<${unique}>`);
	};
	const { rows: notifications } = await f.db.query('SELECT id, type, "notifieeId", "notifierId", "noteId", "appAccessTokenId", "isRead" FROM notification ORDER BY id');
	assert.deepEqual(notifications.filter(row => row.notifieeId === quiet.id && !row.isRead).map(row => row.notifierId), [fan.id, null], 'seed i:quiet unread notifications');
	for (const row of notifications) {
		if (o.aliases.has(row.id)) continue;
		const subject = [row.noteId, row.appAccessTokenId, row.notifierId].find(id => id != null);
		aliasUnique(row.id, `nt:i:${short(row.notifieeId)}/${row.type}/${subject ? short(subject) : 'native'}`);
	}
	for (const [table, prefix, target] of [['note_favorite', 'fav', 'noteId'], ['page_like', 'pl', 'pageId'], ['gallery_like', 'gl', 'postId']]) {
		const { rows } = await f.db.query(`SELECT id, "userId" AS owner, "${target}" AS target FROM ${table} ORDER BY id`);
		for (const row of rows) if (!o.aliases.has(row.id)) aliasUnique(row.id, `${prefix}:i:${short(row.owner)}/${short(row.target)}`);
	}

	return { i: { users: { fan, suspended: gone }, apps, tokens, sessions, pages, posts, webhooks, files: { image2: image2.id, temp: temp.id } } };
}

/** Problems for top-level fields of a single-object response that differ from `facts`. */
const factProblems = (body, facts) => Object.entries(facts)
	.filter(([key, value]) => JSON.stringify(body?.[key]) !== JSON.stringify(value))
	.map(([key, value]) => `${key}: expected ${JSON.stringify(value)}, got ${JSON.stringify(body?.[key])}`);
const expectError = code => body => body?.error?.code === code ? [] : [`expected error ${code}, got ${JSON.stringify(body).slice(0, 200)}`];
// Object key order is not part of the contract.
const sortedJson = value => JSON.stringify(value, (key, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x);
const expectBody = value => body => sortedJson(body) === sortedJson(value) ? [] : [`expected ${JSON.stringify(value)}, got ${JSON.stringify(body).slice(0, 200)}`];
const expectSet = values => body => JSON.stringify(body.map(v => JSON.stringify(v)).sort()) === JSON.stringify(values.map(v => JSON.stringify(v)).sort()) ? [] : [`expected the set ${JSON.stringify(values)}, got ${JSON.stringify(body)}`];
const secretKeys = ['email', 'emailVerified', 'securityKeysList'];

const notificationTypes = ['follow', 'mention', 'reply', 'renote', 'quote', 'reaction', 'pollVote', 'pollEnded', 'receiveFollowRequest', 'followRequestAccepted', 'groupInvited', 'app'];
const byType = [
	['includeTypes=follow', { includeTypes: ['follow'] }],
	['includeTypes=mention,reply', { includeTypes: ['mention', 'reply'] }],
	['includeTypes=renote', { includeTypes: ['renote'] }],
	['includeTypes=quote', { includeTypes: ['quote'] }],
	['includeTypes=app', { includeTypes: ['app'] }],
	['includeTypes=followRequestAccepted,receiveFollowRequest', { includeTypes: ['followRequestAccepted', 'receiveFollowRequest'] }],
	['excludeTypes=follow,followRequestAccepted', { excludeTypes: ['follow', 'followRequestAccepted'] }],
	// Both return [] before querying.
	['includeTypes=[]', { includeTypes: [] }],
	['excludeTypes=all', { excludeTypes: notificationTypes }],
	// includeTypes wins over excludeTypes.
	['includeTypes=follow excludeTypes=follow', { includeTypes: ['follow'], excludeTypes: ['follow'] }],
].map(([label, params]) => ({ label, params }));

const registryScopes = { 'scope=root': [], 'scope=client.base': ['client', 'base'], 'scope=client': ['client'], 'scope=trash': ['trash'], 'scope=missing': ['missing'] };
const registryViewers = { 'scope=root': ['viewer', 'viewer2', 'lonely'], 'scope=client.base': ['viewer', 'viewer2'] };

const specs = ({ notes, files, i: { apps, tokens, sessions, pages, posts, webhooks, files: own } }) => {
	const single = { fullLimit: null, paging: 'none' };
	const asToken = (label, viewer, params = {}) => ({ viewers: [null], params: { ...params, i: tokens[`${viewer}/${label}`].token } });
	const noSecrets = body => secretKeys.filter(key => key in body).map(key => `${key} on an access token`);
	const firstRow = (expected, actual) => actual === expected ? [] : [`first row ${actual}, expected ${expected}`];
	const registry = [
		// [endpoint, label, params, viewers, status, verify]
		['i/registry/get', 'theme root', { key: 'theme', scope: [] }, ['viewer'], 200, expectBody('dark')],
		['i/registry/get', 'theme root', { key: 'theme', scope: [] }, ['viewer2'], 200, expectBody('viewer2-dark')],
		['i/registry/get', 'theme root', { key: 'theme', scope: [] }, ['lonely'], 400, expectError('NO_SUCH_KEY')],
		['i/registry/get', 'theme client.base', { key: 'theme', scope: ['client', 'base'] }, ['viewer'], 200, expectBody('light')],
		// Scopes match as whole arrays, not prefixes.
		['i/registry/get', 'theme client', { key: 'theme', scope: ['client'] }, ['viewer'], 400, expectError('NO_SUCH_KEY')],
		['i/registry/get', 'count', { key: 'count' }, ['viewer'], 200, expectBody(3)],
		['i/registry/get', 'zero', { key: 'zero' }, ['viewer'], 200, expectBody(0)],
		['i/registry/get', 'flag', { key: 'flag' }, ['viewer'], 200, expectBody(false)],
		// A null value is answered with 204 and no body.
		['i/registry/get', 'nothing', { key: 'nothing' }, ['viewer'], 204, expectBody(null)],
		['i/registry/get', 'list', { key: 'list' }, ['viewer'], 200, expectBody([1, 'two', { three: 3 }])],
		['i/registry/get', 'object', { key: 'object' }, ['viewer'], 200, expectBody({ nested: { flag: true, items: ['a', 2] } })],
		['i/registry/get', 'updated', { key: 'updated' }, ['viewer'], 200, expectBody(2)],
		['i/registry/get', 'removed trash', { key: 'removed', scope: ['trash'] }, ['viewer'], 400, expectError('NO_SUCH_KEY')],
		['i/registry/get-detail', 'updated root', { key: 'updated' }, ['viewer'], 200, body => factProblems(body, { value: 2 })],
		['i/registry/get-detail', 'nothing root', { key: 'nothing' }, ['viewer'], 200, body => factProblems(body, { value: null })],
		['i/registry/get-detail', 'theme client', { key: 'theme', scope: ['client'] }, ['viewer'], 400, expectError('NO_SUCH_KEY')],
		['i/registry/get-detail', 'theme root', { key: 'theme' }, ['viewer2'], 200, body => factProblems(body, { value: 'viewer2-dark' })],
		...Object.entries(registryScopes).flatMap(([label, scope]) => {
			const viewers = registryViewers[label] ?? ['viewer'];
			return [
				['i/registry/get-all', label, { scope }, viewers, 200],
				['i/registry/keys', label, { scope }, viewers, 200],
			];
		}),
		['i/registry/keys-with-type', 'scope=root', { scope: [] }, ['viewer'], 200, expectBody({ count: 'number', flag: 'boolean', list: 'array', nothing: 'null', object: 'object', theme: 'string', updated: 'number', zero: 'number' })],
		['i/registry/keys-with-type', 'scope=root', { scope: [] }, ['viewer2'], 200, expectBody({ theme: 'string' })],
		['i/registry/keys-with-type', 'scope=client.base', { scope: ['client', 'base'] }, ['viewer'], 200, expectBody({ theme: 'string', widgets: 'array' })],
	];
	const registryFacts = {
		'i/registry/get-all scope=root': { viewer: ['count', 'flag', 'list', 'nothing', 'object', 'theme', 'updated', 'zero'], viewer2: ['theme'], lonely: [] },
		'i/registry/get-all scope=client': { viewer: ['deck'] },
		'i/registry/get-all scope=trash': { viewer: [] },
		'i/registry/keys scope=client.base': { viewer: ['theme', 'widgets'], viewer2: ['theme'] },
		'i/registry/keys scope=trash': { viewer: [] },
	};
	return [
		// i/apps goes first: access-token reads update lastUsedAt, which it sorts by.
		{
			endpoint: 'i/apps', viewers: ['viewer', 'viewer2', 'lonely'], ...single,
			extra: ['+createdAt', '-createdAt', '+lastUsedAt', '-lastUsedAt'].map(sort => ({ label: `sort=${sort}`, params: { sort } })),
			verify: (body, { viewer, flags }) => viewer !== 'viewer' ? [] : firstRow({
				'flags default': tokens['viewer/cli'].id, 'sort=-createdAt': tokens['viewer/cli'].id,
				'sort=+createdAt': tokens['viewer/app-stranger'].id, 'sort=+lastUsedAt': tokens['viewer/cli'].id, 'sort=-lastUsedAt': tokens['viewer/reader'].id,
			}[flags], body[0]?.id),
		},
		{
			endpoint: 'i', viewers: ['viewer', 'viewer2', 'locked', 'lonely', 'admin', 'i:quiet'], ...single,
			verify: (body, { viewer }) => [
				...factProblems(body, {
					viewer: { isAdmin: false, isLocked: false, showTimelineReplies: false, hasPendingReceivedFollowRequest: false, hasUnreadNotification: true, pinnedPageId: pages['viewer/pinned'], pinnedNoteIds: [notes['viewer/followers'].id, notes['viewer/public'].id] },
					viewer2: { showTimelineReplies: true, mutingNotificationTypes: ['follow'], mutedWords: [] },
					locked: { isLocked: true, hasPendingReceivedFollowRequest: true },
					lonely: { hasUnreadNotification: false, pinnedNoteIds: [], pinnedPageId: null },
					admin: { isAdmin: true },
					// Unread rows from muted notifiers and app rows (NULL NOT IN muted) do not count.
					'i:quiet': { hasUnreadNotification: false },
				}[viewer]),
				// A native token includes the secrets.
				...secretKeys.filter(key => !(key in body)).map(key => `missing ${key}`),
			],
		},
		{ endpoint: 'i', viewers: ['suspended'], ...single, status: 403, verify: expectError('YOUR_ACCOUNT_SUSPENDED') },
		{ endpoint: 'i', viewers: [null], ...single, status: 401, verify: expectError('CREDENTIAL_REQUIRED') },
		{
			endpoint: 'i/authorized-apps', viewers: ['viewer', 'viewer2', 'lonely'], paging: 'offset', extra: [{ label: 'sort=asc', params: { sort: 'asc' } }],
			// Ordered by token id: viewer authorized its own app first and stranger's last.
			verify: (body, { viewer, flags }) => viewer !== 'viewer' ? [] : firstRow(flags === 'sort=asc' ? apps.viewer.id : apps.stranger.id, body[0]?.id),
		},
		{
			endpoint: 'my/apps', viewers: ['viewer', 'followee', 'lonely'], paging: 'none', order: 'unordered',
			verify: (body, { viewer }) => viewer !== 'viewer' ? [] : ['viewer', 'viewer-unused'].flatMap(label => {
				const isAuthorized = body.find(app => app.id === apps[label].id)?.isAuthorized;
				return isAuthorized === (label === 'viewer') ? [] : [`app:i:${label} isAuthorized ${isAuthorized}`];
			}),
		},
		// The secret goes to the owner on a native token only; isAuthorized needs a viewer.
		...[['viewer', [null, 'viewer', 'viewer2']], ['followee', ['followee', 'viewer', 'viewer2', 'stranger']], ['anonymous', [null, 'viewer']]].map(([app, viewers]) => ({
			endpoint: 'app/show', label: `of ${app} app`, params: { appId: apps[app].id }, viewers, ...single,
			verify: (body, { viewer }) => [
				...('secret' in body) === (viewer === app) ? [] : [`secret ${'secret' in body ? 'present' : 'absent'}`],
				...(viewer ? factProblems(body, { isAuthorized: viewer === 'viewer' || (app === 'followee' && viewer === 'viewer2') }) : 'isAuthorized' in body ? ['isAuthorized without a viewer'] : []),
			],
		})),
		{ endpoint: 'app/show', label: 'of unknown app', params: { appId: notes['stranger/deleted'].id }, viewers: ['viewer'], ...single, status: 400, verify: expectError('NO_SUCH_APP') },
		{
			endpoint: 'auth/session/show', label: 'of pending session', params: { token: sessions.pending }, viewers: [null, 'viewer', 'stranger'], ...single,
			verify: (body, { viewer }) => viewer ? factProblems(body.app, { isAuthorized: viewer === 'viewer' }) : 'isAuthorized' in body.app ? ['isAuthorized without a viewer'] : [],
		},
		// An accepted session packs the same; a consumed one is deleted.
		{ endpoint: 'auth/session/show', label: 'of accepted session', params: { token: sessions.accepted }, viewers: [null], ...single },
		{ endpoint: 'auth/session/show', label: 'of consumed session', params: { token: sessions.consumed }, viewers: [null], ...single, status: 400, verify: expectError('NO_SUCH_SESSION') },
		{ endpoint: 'i/favorites', viewers: ['viewer', 'viewer2'], paging: 'id' },
		{ endpoint: 'i/gallery/likes', viewers: ['viewer', 'viewer2'], paging: 'id' },
		{
			endpoint: 'i/gallery/posts', viewers: ['viewer', 'followee'], paging: 'id',
			verify: (body, { viewer }) => {
				if (viewer !== 'viewer') return [];
				const post = body.find(row => row.id === posts['viewer/deleted-file']);
				return post?.fileIds.length === 2 && post.files.length === 1 ? [] : ['the deleted file must stay in fileIds and drop from files'];
			},
		},
		{ endpoint: 'i/page-likes', viewers: ['viewer', 'viewer2'], paging: 'id' },
		// Settled so that a legacy page another domain seeds for viewer is migrated by that domain's read first.
		{
			endpoint: 'i/pages', viewers: ['viewer', 'followee'], paging: 'id', settle: true,
			verify: (body, { viewer }) => {
				if (viewer !== 'viewer') return [];
				const attached = body.find(row => row.id === pages['viewer/blocks'])?.attachedFiles.map(file => file.id);
				return JSON.stringify(attached) === JSON.stringify([files['viewer/image'].id, own.image2]) ? [] : [`attachedFiles ${JSON.stringify(attached)}`];
			},
		},
		{ endpoint: 'i/get-word-muted-notes-count', viewers: ['viewer', 'viewer2'], ...single, verify: (body, { viewer }) => factProblems(body, { count: viewer === 'viewer' ? 2 : 0 }) },
		...registry.map(([endpoint, label, params, viewers, status, verify]) => ({
			endpoint, label, params, viewers, ...single, status,
			...(endpoint === 'i/registry/keys' ? { order: 'unordered' } : {}),
			verify: verify ?? ((body, { viewer }) => {
				const keys = registryFacts[`${endpoint} ${label}`]?.[viewer];
				return keys ? expectSet(keys)(Array.isArray(body) ? body : Object.keys(body)) : [];
			}),
		})),
		{
			endpoint: 'i/registry/scopes', viewers: ['viewer', 'viewer2', 'lonely'], ...single, order: 'unordered',
			// The emptied trash scope is gone.
			verify: (body, { viewer }) => expectSet({ viewer: [[], ['client', 'base'], ['client']], viewer2: [[], ['client', 'base']], lonely: [] }[viewer])(body),
		},
		{ endpoint: 'i/signin-history', viewers: ['viewer', 'viewer2', 'lonely'], paging: 'id' },
		{ endpoint: 'i/webhooks/list', viewers: ['viewer', 'viewer2', 'lonely'], ...single, order: 'unordered' },
		{
			endpoint: 'i/webhooks/show', label: 'of inactive hook', params: { webhookId: webhooks['viewer/inactive'] }, viewers: ['viewer'], ...single,
			verify: body => factProblems(body, { active: false, latestSentAt: null, latestStatus: null }),
		},
		{ endpoint: 'i/webhooks/show', label: 'of silent hook', params: { webhookId: webhooks['viewer/silent'] }, viewers: ['viewer'], ...single, verify: body => factProblems(body, { active: true, on: [] }) },
		{ endpoint: 'i/webhooks/show', label: 'of inactive hook', params: { webhookId: webhooks['viewer/inactive'] }, viewers: ['viewer2'], ...single, status: 400, verify: expectError('NO_SUCH_WEBHOOK') },

		// Access-token reads (after i/apps). The runner authenticates seed users
		// by native token only, so these pass `i` themselves and read as anonymous.
		{ endpoint: 'i', label: 'via reader token', ...asToken('reader', 'viewer'), ...single, verify: noSecrets },
		// The reader token's list permissions; i/pages settles like the native read.
		...['i/favorites', 'i/gallery/likes', 'i/gallery/posts', 'i/page-likes', 'i/pages'].map(endpoint => ({
			endpoint, label: 'via reader token', ...asToken('reader', 'viewer', { limit: 100 }), paging: 'none', ...(endpoint === 'i/pages' ? { settle: true } : {}),
		})),
		// App tokens match by hash, case-insensitively; their own permission is empty, the app's applies.
		{ endpoint: 'i', label: 'via app token', viewers: [null], params: { i: tokens['viewer/app-followee'].token.toUpperCase() }, ...single, verify: noSecrets },
		{ endpoint: 'i/favorites', label: 'via app token', ...asToken('app-followee', 'viewer'), ...single, status: 400, verify: expectError('PERMISSION_DENIED') },
		{ endpoint: 'i/apps', label: 'via reader token', ...asToken('reader', 'viewer'), ...single, status: 400, verify: expectError('ACCESS_DENIED') },
		{ endpoint: 'i/signin-history', label: 'via reader token', ...asToken('reader', 'viewer'), ...single, status: 400, verify: expectError('ACCESS_DENIED') },
		{ endpoint: 'i/registry/keys', label: 'via reader token', ...asToken('reader', 'viewer'), ...single, status: 400, verify: expectError('ACCESS_DENIED') },
		{ endpoint: 'app/show', label: 'of viewer app via reader token', viewers: [null], params: { appId: apps.viewer.id, i: tokens['viewer/reader'].token }, ...single, verify: body => [...('secret' in body ? ['secret on an access token'] : []), ...factProblems(body, { isAuthorized: true })] },
		{ endpoint: 'i/webhooks/show', label: 'of inactive hook via reader token', viewers: [null], params: { webhookId: webhooks['viewer/inactive'], i: tokens['viewer/reader'].token }, ...single },
		{ endpoint: 'i/notifications', label: 'via limited token', ...asToken('limited', 'viewer2'), ...single, status: 400, verify: expectError('PERMISSION_DENIED') },

		// Settle reads run after the timelines' antenna and mention reads, in this order.
		{ endpoint: 'i', label: 'after settle reads', viewers: ['viewer'], ...single, settle: true },
		// Even with markAsRead:false, i/notifications marks mention and reply notes
		// (and their notifications) read, so its first read differs from the
		// repeated one. A shape-only read primes each viewer first.
		{ endpoint: 'i/notifications', label: 'prime', params: { markAsRead: false }, viewers: ['viewer', 'viewer2', 'locked', 'followee'], ...single, fullLimit: 100, shape: true, settle: true, countQueries: false },
		{ endpoint: 'i/notifications', params: { markAsRead: false }, viewers: ['viewer', 'viewer2', 'locked', 'followee'], paging: 'id', flags: { following: false, unreadOnly: false }, settle: true, countQueries: false },
		// The rate limit is 100 reads per minute per user, so type filters get full
		// reads only; limit 100 records each whole filtered list.
		{
			endpoint: 'i/notifications', label: 'by type', params: { markAsRead: false, limit: 100 }, viewers: ['viewer'], paging: 'none', extra: byType, settle: true, countQueries: false,
			verify: (body, { flags }) => ['includeTypes=[]', 'excludeTypes=all'].includes(flags) && body.length ? ['expected no rows'] : [],
		},
		// read:notifications comes from the app; settled because the read marks mention notes read.
		{
			endpoint: 'i/notifications', label: 'via app token', ...asToken('app-followee', 'viewer', { markAsRead: false, limit: 100 }), paging: 'none', settle: true, countQueries: false,
			verify: body => body.length ? [] : ['expected rows'],
		},
		// markAsRead defaults to true; its response predates the write, so it is shape-only.
		{ endpoint: 'i/notifications', label: 'markAsRead', viewers: ['viewer'], ...single, fullLimit: 100, shape: true, settle: true, countQueries: false },
		{ endpoint: 'i/notifications', label: 'after markAsRead', params: { markAsRead: false, unreadOnly: true }, viewers: ['viewer'], paging: 'none', settle: true, countQueries: false, verify: body => body.length ? [`${body.length} unread rows remain`] : [] },
		// v12: the instance-muted followRequestAccepted stays unread and hidden, and
		// the unread flag only skips muted users, so it still reports unread.
		{ endpoint: 'i', label: 'after notifications read', viewers: ['viewer'], ...single, settle: true, verify: body => factProblems(body, { hasUnreadNotification: true }) },
	];
};

// Lists that are expected to be too short for cursor cases.
const expectedShort = [
	// viewer2 authorized one app; lonely none.
	...['viewer2', 'lonely'].flatMap(viewer => ['flags default', 'sort=asc'].map(flags => `i/authorized-apps as ${viewer} ${flags}`)),
	// viewer2 is the contrast viewer for favorites and likes; followee owns two pages (the content domain adds
	// followee's gallery posts).
	'i/favorites as viewer2 flags default', 'i/gallery/likes as viewer2 flags default', 'i/page-likes as viewer2 flags default',
	'i/pages as followee flags default',
	// viewer2 signed in once; lonely never.
	'i/signin-history as viewer2 flags default', 'i/signin-history as lonely flags default',
	// viewer2's followed notifiers are the two follow-request acceptances and one from another domain (app rows have no notifier);
	// locked has one request and one follow; followee follows nobody.
	...['following=true', 'all true'].map(flags => `i/notifications as viewer2 ${flags}`),
	...['flags default', 'following=true', 'unreadOnly=true', 'all true'].map(flags => `i/notifications as locked ${flags}`),
	'i/notifications as followee following=true', 'i/notifications as followee all true',
];

// Token ids grow with creation time, so ascending createdAt equals the default id order.
const expectedInert = ['i/apps sort=-createdAt'];

const expectations = [
	// Tokens are listed per user, miauth and app tokens alike.
	['i/apps as viewer flags default', { includes: ['tok:i:viewer/cli', 'tok:i:viewer/reader', 'tok:i:viewer/app-viewer', 'tok:i:viewer/app-followee', 'tok:i:viewer/app-anonymous', 'tok:i:viewer/app-stranger'], excludes: ['tok:i:viewer2/app-followee', 'tok:i:viewer2/limited'] }],
	['i/apps as viewer2 flags default', { includes: ['tok:i:viewer2/app-followee', 'tok:i:viewer2/limited'], excludes: ['tok:i:viewer/cli'] }],
	// Authorized apps follow the user's tokens; owned apps follow app.userId.
	['i/authorized-apps as viewer flags default', { includes: ['app:i:viewer', 'app:i:followee', 'app:i:anonymous', 'app:i:stranger'], excludes: ['app:i:viewer-unused'] }],
	['i/authorized-apps as viewer2 flags default', { includes: ['app:i:followee'], excludes: ['app:i:viewer', 'app:i:stranger'] }],
	['my/apps as viewer flags default', { includes: ['app:i:viewer', 'app:i:viewer-unused'], excludes: ['app:i:followee', 'app:i:anonymous', 'app:i:stranger'] }],
	['my/apps as followee flags default', { includes: ['app:i:followee'], excludes: ['app:i:viewer'] }],
	// Favorites ignore visibility, mutes and blocks.
	['i/favorites as viewer flags default', { includes: ['fav:i:viewer/followee/public', 'fav:i:viewer/stranger/followers', 'fav:i:viewer/blocker/public', 'fav:i:viewer/muted/public', 'fav:i:viewer/suspended/public', 'fav:i:viewer/remote/public'], excludes: ['fav:i:viewer2/followee/public'] }],
	['i/favorites as viewer2 flags default', { includes: ['fav:i:viewer2/followee/public', 'fav:i:viewer2/mutual/public'], excludes: ['fav:i:viewer/followee/public'] }],
	// Likes of deleted posts and pages cascade.
	['i/gallery/likes as viewer flags default', { includes: ['gl:i:viewer/followee/one', 'gl:i:viewer/followee/sensitive', 'gl:i:viewer/mutual/one', 'gl:i:viewer/stranger/one'], excludes: ['gl:i:viewer/stranger/deleted', 'gl:i:viewer2/followee/one'] }],
	['i/gallery/likes as viewer2 flags default', { includes: ['gl:i:viewer2/followee/one', 'gl:i:viewer2/viewer/one'], excludes: ['gl:i:viewer/followee/one'] }],
	['i/page-likes as viewer flags default', { includes: ['pl:i:viewer/followee/one', 'pl:i:viewer/followee/two', 'pl:i:viewer/mutual/one', 'pl:i:viewer/stranger/one'], excludes: ['pl:i:viewer/stranger/deleted', 'pl:i:viewer2/followee/one'] }],
	['i/page-likes as viewer2 flags default', { includes: ['pl:i:viewer2/followee/one', 'pl:i:viewer2/viewer/liked'], excludes: ['pl:i:viewer/followee/one'] }],
	['i/gallery/posts as viewer flags default', { includes: ['g:i:viewer/one', 'g:i:viewer/sensitive', 'g:i:viewer/two-files', 'g:i:viewer/deleted-file', 'g:i:viewer/three'], excludes: ['g:i:followee/one'] }],
	['i/gallery/posts as followee flags default', { includes: ['g:i:followee/one', 'g:i:followee/sensitive', 'g:i:followee/two', 'g:i:followee/three'], excludes: ['g:i:viewer/one'] }],
	['i/pages as viewer flags default', { includes: ['p:i:viewer/blocks', 'p:i:viewer/plain', 'p:i:viewer/pinned', 'p:i:viewer/liked'], excludes: ['p:i:followee/one'] }],
	['i/pages as followee flags default', { includes: ['p:i:followee/one', 'p:i:followee/two'], excludes: ['p:i:viewer/blocks'] }],
	// Failed sign-ins are recorded too.
	['i/signin-history as viewer flags default', { includes: ['si:i:viewer/1-ok', 'si:i:viewer/2-failed', 'si:i:viewer/3-ok', 'si:i:viewer/4-ok', 'si:i:viewer/5-ok', 'si:i:viewer/6-ok'], excludes: ['si:i:viewer2/1-ok'] }],
	['i/signin-history as viewer2 flags default', { includes: ['si:i:viewer2/1-ok'], excludes: ['si:i:viewer/1-ok'] }],
	['i/webhooks/list as viewer flags default', { includes: ['wh:i:viewer/inactive', 'wh:i:viewer/silent'], excludes: ['wh:i:viewer2/silent'] }],
	['i/webhooks/list as viewer2 flags default', { includes: ['wh:i:viewer2/silent'], excludes: ['wh:i:viewer/inactive'] }],
	// Notifications from muted and suspended users and muted instances are hidden; blocks are not filtered.
	['i/notifications as viewer flags default', {
		includes: ['nt:i:viewer/follow/follower', 'nt:i:viewer/follow/mutual', 'nt:i:viewer/followRequestAccepted/remote', 'nt:i:viewer/reply/stranger/reply-to-viewer', 'nt:i:viewer/quote/mutual/quote-viewer', 'nt:i:viewer/renote/followee/renote-viewer', 'nt:i:viewer/renote/followee/quote-viewer-poll-only', 'nt:i:viewer/mention/stranger/mention-viewer-followers', 'nt:i:viewer/app/i:viewer/cli', 'nt:i:viewer/app/native'],
		excludes: ['nt:i:viewer/follow/muted', 'nt:i:viewer/follow/i:suspended', 'nt:i:viewer/followRequestAccepted/remote-b'],
	}],
	// following: only followed notifiers; app notifications have none.
	['i/notifications as viewer following=true', { includes: ['nt:i:viewer/follow/mutual', 'nt:i:viewer/followRequestAccepted/remote', 'nt:i:viewer/renote/followee/renote-viewer'], excludes: ['nt:i:viewer/follow/follower', 'nt:i:viewer/reply/stranger/reply-to-viewer', 'nt:i:viewer/app/i:viewer/cli'] }],
	// Mention and reply notifications were read by the mention and notification reads.
	['i/notifications as viewer unreadOnly=true', { includes: ['nt:i:viewer/follow/follower', 'nt:i:viewer/followRequestAccepted/remote', 'nt:i:viewer/quote/mutual/quote-viewer'], excludes: ['nt:i:viewer/mention/stranger/mention-viewer-followers', 'nt:i:viewer/reply/stranger/reply-to-viewer'] }],
	// A muted notification type is inserted as read.
	['i/notifications as viewer2 flags default', { includes: ['nt:i:viewer2/followRequestAccepted/remote', 'nt:i:viewer2/followRequestAccepted/locked', 'nt:i:viewer2/follow/i:fan', 'nt:i:viewer2/app/native', 'nt:i:viewer2/app/native#2'], excludes: ['nt:i:viewer/follow/follower'] }],
	['i/notifications as viewer2 unreadOnly=true', { includes: ['nt:i:viewer2/followRequestAccepted/remote', 'nt:i:viewer2/app/native'], excludes: ['nt:i:viewer2/follow/i:fan'] }],
	['i/notifications as viewer2 following=true', { includes: ['nt:i:viewer2/followRequestAccepted/remote'], excludes: ['nt:i:viewer2/app/native'] }],
	// An app token reads its user's list under that user's mutes.
	['i/notifications via app token as anonymous flags default', { includes: ['nt:i:viewer/follow/follower', 'nt:i:viewer/app/native'], excludes: ['nt:i:viewer/follow/muted', 'nt:i:viewer2/app/native'] }],
	// An accepted request's notification is replaced by a follow notification.
	['i/notifications as locked flags default', { includes: ['nt:i:locked/receiveFollowRequest/viewer', 'nt:i:locked/follow/viewer2'] }],
	['i/notifications as followee flags default', { includes: ['nt:i:followee/reply/stranger/tagged-reply', 'nt:i:followee/quote/mutual/tagged-quote', 'nt:i:followee/renote/viewer/renote-followee', 'nt:i:followee/follow/viewer'] }],
	// Type filters; a text-less quote is typed renote.
	['i/notifications by type as viewer includeTypes=follow', { includes: ['nt:i:viewer/follow/follower', 'nt:i:viewer/follow/mutual'], excludes: ['nt:i:viewer/follow/muted', 'nt:i:viewer/reply/stranger/reply-to-viewer'] }],
	['i/notifications by type as viewer includeTypes=mention,reply', { includes: ['nt:i:viewer/mention/stranger/mention-viewer-followers', 'nt:i:viewer/reply/stranger/reply-to-viewer'], excludes: ['nt:i:viewer/follow/follower'] }],
	['i/notifications by type as viewer includeTypes=renote', { includes: ['nt:i:viewer/renote/followee/renote-viewer', 'nt:i:viewer/renote/followee/quote-viewer-poll-only'], excludes: ['nt:i:viewer/quote/mutual/quote-viewer'] }],
	['i/notifications by type as viewer includeTypes=quote', { includes: ['nt:i:viewer/quote/mutual/quote-viewer'], excludes: ['nt:i:viewer/renote/followee/quote-viewer-poll-only'] }],
	['i/notifications by type as viewer includeTypes=app', { includes: ['nt:i:viewer/app/i:viewer/cli', 'nt:i:viewer/app/native'], excludes: ['nt:i:viewer/follow/follower'] }],
	['i/notifications by type as viewer includeTypes=followRequestAccepted,receiveFollowRequest', { includes: ['nt:i:viewer/followRequestAccepted/remote'], excludes: ['nt:i:viewer/followRequestAccepted/remote-b', 'nt:i:viewer/follow/follower'] }],
	['i/notifications by type as viewer excludeTypes=follow,followRequestAccepted', { includes: ['nt:i:viewer/reply/stranger/reply-to-viewer'], excludes: ['nt:i:viewer/follow/follower', 'nt:i:viewer/followRequestAccepted/remote'] }],
	['i/notifications by type as viewer includeTypes=follow excludeTypes=follow', { includes: ['nt:i:viewer/follow/follower'] }],
];

export default { name: 'i', seed, specs, expectations, expectedShort, expectedInert };
