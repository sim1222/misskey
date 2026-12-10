/**
 * User listings, searches, relations and per-user content lists.
 *
 * The domain signs up its own cast (usernames `mxus*`, seed keys `users:<name>`)
 * and gives them only non-public notes, so no timeline, antenna or tag case of
 * another domain changes its rows. Base users are used where the base graph
 * already holds the shape (the viewer's mutes and blocks, remote users).
 *
 * The ActivityPub collections (followers, following, outbox, featured) are read over HTTP after every
 * API case, once eleven more users (mxusapf*) follow pop: the API lists and counts above never see them.
 *
 * Excluded: none of the designed endpoints. users/recommendation is shape-only
 * because every signed-in call fails in SQL (generateBlockedUserQuery refers to
 * the note alias on a user query) and the 500 body carries a stack trace.
 * Not seeded: remote follows of the domain's own users (the base inbox queue is
 * closed and the remote keys are not exposed; the base viewer's remote follows
 * stand in), a suspended remote user or a suspended user with a description
 * (searches by host and by description never meet one), and a used_username-only name.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { root } from '../harness.mjs';

const password = 'matrix-pass-24';
const cast = ['fan', 'pop', 'hidden', 'ffl', 'pend', 'mod', 'dormant', 'muter', 'blocker', 'reactor', 'replier'];
const as = name => `users:${name}`;
const u = name => `u:users:${name}`;
const nonexistent = 'mxnonexist01';
const caseName = (endpoint, label, viewer, flags = 'flags default') => `${endpoint}${label ? ` ${label}` : ''} as ${viewer ?? 'anonymous'} ${flags}`;

// Filled by seed(): ids that specs need besides users, and DB tie keys.
const state = {};

async function seed(f, o, base) {
	const { call, post, upload } = base.tools;
	const users = {};
	for (const name of cast) {
		users[name] = await call('signup', { username: `mxus${name}`, password });
		o.alias(users[name].id, u(name));
	}
	const { fan, pop, hidden, ffl, pend, mod, dormant, muter, blocker, reactor, replier } = users;
	const png = await readFile(resolve(root, 'packages/backend/test/resources/with-alpha.png'));

	// Profiles: hidden is non-explorable and private, ffl is locked with followers-only lists.
	// Neither is explorable, so masked follower counts never reach the `users` sort.
	const avatar = await upload('users:hidden/avatar', hidden, png, 'image/png', 'avatar.png');
	await call('i/update', { name: 'Findme Hidden', description: 'findme bio', isExplorable: false, ffVisibility: 'private', isCat: true, isBot: true, avatarId: avatar.id, bannerId: avatar.id }, hidden);
	await call('i/update', { isLocked: true, ffVisibility: 'followers', isExplorable: false }, ffl);
	await call('i/update', { name: 'Findme Moderator' }, mod);
	await call('admin/moderators/add', { userId: mod.id }, base.users.admin);
	// The description match ignores case.
	await call('i/update', { description: 'FindMe pend' }, pend);
	await call('i/update', { description: 'findme dormant' }, dormant);
	await call('i/update', { publicReactions: true }, reactor);

	for (const target of [pop, ffl, dormant, mod, hidden]) await call('following/create', { userId: target.id }, fan);
	await call('following/requests/accept', { userId: fan.id }, ffl);
	for (const follower of [reactor, replier, hidden, blocker, ffl]) await call('following/create', { userId: pop.id }, follower);
	// These stay pending: ffl is locked.
	for (const requester of [pend, reactor, replier, muter]) await call('following/create', { userId: ffl.id }, requester);

	const files = {
		image: await upload('users:pop/image', pop, png, 'image/png', 'pop.png'),
		lenna: await upload('users:pop/lenna', pop, await readFile(resolve(root, 'packages/backend/test/resources/Lenna.png')), 'image/png', 'lenna.png'),
		text: await upload('users:pop/text', pop, Buffer.from('users domain text\n'), 'text/plain', 'pop.txt'),
	};

	// Only non-public notes, with texts no antenna, word mute or tag search matches.
	// The last note of each user sets its updatedAt; pend and mod never post (NULL).
	const notes = {};
	const note = async (label, author, params) => { notes[label] = await post(`users:${label}`, author, params); };
	await note('pop/home', pop, { text: 'users domain pop home', visibility: 'home' });
	await note('pop/home-2', pop, { text: 'users domain pop home two', visibility: 'home' });
	await note('pop/followers', pop, { text: 'users domain pop followers', visibility: 'followers' });
	await note('pop/specified', pop, { text: 'users domain pop specified', visibility: 'specified', visibleUserIds: [reactor.id] });
	await note('pop/poll', pop, { text: 'users domain pop poll', visibility: 'home', poll: { choices: ['left', 'right'] } });
	await note('dormant/home-1', dormant, { text: 'users domain dormant one', visibility: 'home' });
	await note('dormant/home-2', dormant, { text: 'users domain dormant two', visibility: 'home' });
	await note('fan/home', fan, { text: 'users domain fan home', visibility: 'home' });
	await note('fan/renote-pop', fan, { renoteId: notes['pop/home'].id, visibility: 'home' });
	await note('hidden/specified-self', hidden, { text: 'users domain hidden note', visibility: 'specified', visibleUserIds: [] });
	await note('ffl/followers', ffl, { text: 'users domain ffl followers', visibility: 'followers' });
	for (const [name, author] of Object.entries({ muter, blocker, reactor, replier })) await note(`${name}/home`, author, { text: `users domain ${name} home`, visibility: 'home' });
	// Weights: pop 3 distinct notes (4 replies) = 1, dormant 2/3, fan and replier itself 1/3.
	for (const [label, target] of [['pop-home', 'pop/home'], ['pop-home-again', 'pop/home'], ['pop-home-2', 'pop/home-2'], ['pop-poll', 'pop/poll'], ['dormant-1', 'dormant/home-1'], ['dormant-2', 'dormant/home-2'], ['fan', 'fan/home'], ['self', 'replier/home']]) {
		await note(`replier/reply-${label}`, replier, { text: `users domain reply ${label}`, visibility: 'home', replyId: notes[target].id });
	}

	for (const [target, params] of [[pop], [dormant], [base.users.stranger, { expiresAt: Date.UTC(2100, 0, 1) }], [base.users.remote], [base.users.suspended]]) {
		await call('mute/create', { userId: target.id, ...params }, muter);
	}
	for (const target of [muter, pend, hidden, ffl, mod]) await call('blocking/create', { userId: target.id }, blocker);

	await call('i/pin', { noteId: notes['pop/home'].id }, pop);
	await call('i/pin', { noteId: notes['pop/home-2'].id }, pop);
	for (const [label, reaction] of [['pop/home', '👍'], ['pop/home-2', '❤'], ['pop/followers', '🎉'], ['pop/specified', '😆'], ['dormant/home-1', '😮']]) {
		await call('notes/reactions/create', { noteId: notes[label].id, reaction }, reactor);
	}
	await call('notes/reactions/create', { noteId: notes['pop/home'].id, reaction: '❤' }, fan);
	await call('notes/polls/vote', { noteId: notes['pop/poll'].id, choice: 0 }, fan);
	await call('notes/favorites/create', { noteId: notes['pop/home'].id }, fan);

	const clips = {};
	for (const [label, owner, params] of [
		['pop/public-1', pop, { isPublic: true, description: 'clip one' }], ['pop/public-2', pop, { isPublic: true }],
		['pop/public-3', pop, { isPublic: true, description: 'clip three' }], ['pop/public-4', pop, { isPublic: true }],
		['pop/private', pop, { isPublic: false }], ['fan/public', fan, { isPublic: true }],
	]) {
		clips[label] = await call('clips/create', { name: `users clip ${label}`, ...params }, owner);
		o.alias(clips[label].id, `users:clip:${label}`);
	}

	// Block ids are hyphenated so they are not taken for entity ids.
	const pages = {};
	const page = { variables: [], script: '' };
	for (const [label, owner, params] of [
		['pop/eyecatch', pop, { title: 'eyecatch page', name: 'mx-users-eyecatch', summary: 'with cover', content: [{ id: 'mx-blk-text', type: 'text', text: 'hello' }], eyeCatchingImageId: files.image.id }],
		['pop/image-block', pop, { title: 'image block page', name: 'mx-users-image-block', content: [{ id: 'mx-blk-img', type: 'image', fileId: files.image.id }] }],
		// attachedFiles only resolves files of the page owner.
		['pop/foreign-image', pop, { title: 'foreign file page', name: 'mx-users-foreign', content: [{ id: 'mx-blk-foreign', type: 'image', fileId: base.files['stranger/image'].id }] }],
		['pop/plain', pop, { title: 'plain page', name: 'mx-users-plain', content: [], font: 'serif', alignCenter: true, hideTitleWhenPinned: true }],
		['fan/plain', fan, { title: 'fan page', name: 'mx-users-fan', content: [] }],
	]) {
		pages[label] = await call('pages/create', { ...page, ...params }, owner);
		o.alias(pages[label].id, `users:page:${label}`);
	}
	await call('i/update', { pinnedPageId: pages['pop/eyecatch'].id }, pop);
	await call('pages/like', { pageId: pages['pop/eyecatch'].id }, fan);

	const gallery = {};
	for (const [label, owner, params] of [
		['pop/image', pop, { title: 'gallery image', fileIds: [files.image.id] }],
		['pop/sensitive', pop, { title: 'gallery sensitive', fileIds: [files.lenna.id], isSensitive: true }],
		['pop/multi', pop, { title: 'gallery two files', description: 'two files', fileIds: [files.image.id, files.text.id] }],
		['pop/text', pop, { title: 'gallery text', fileIds: [files.text.id] }],
		['hidden/avatar', hidden, { title: 'hidden gallery', fileIds: [avatar.id] }],
	]) {
		gallery[label] = await call('gallery/posts/create', params, owner);
		o.alias(gallery[label].id, `users:gallery:${label}`);
	}
	await call('gallery/posts/like', { postId: gallery['pop/image'].id }, fan);

	const lists = {
		members: await call('users/lists/create', { name: 'users fan members' }, fan),
		empty: await call('users/lists/create', { name: 'users fan empty' }, fan),
	};
	for (const [label, list] of Object.entries(lists)) o.alias(list.id, `users:l:fan/${label}`);
	for (const member of [pop, hidden]) await call('users/lists/push', { listId: lists.members.id, userId: member.id }, fan);

	// Resolution keeps array order, lowercases usernames but not hosts, and drops unknown accounts.
	await call('admin/update-meta', { pinnedUsers: ['@mxuspop', 'mxushidden', '@mxremote@remote-a.example.invalid', '@mxremoteb@REMOTE-B.example.invalid', '@mxusnobody', '@MXUSMOD', '@mxsuspended'] }, base.users.admin);

	// Rows whose ids come back only from list reads (create returns 204 or another entity).
	const names = new Map([...Object.entries(base.users).map(([name, user]) => [user.id, name]), ...cast.map(name => [users[name].id, name])]);
	const label = id => { assert.ok(names.has(id), `users seed: unnamed user ${id}`); return names.get(id); };
	const ids = cast.map(name => users[name].id);
	for (const [table, prefix, from, to] of [['following', 'fw', 'followerId', 'followeeId'], ['follow_request', 'fr', 'followerId', 'followeeId'], ['blocking', 'b', 'blockerId', 'blockeeId'], ['muting', 'm', 'muterId', 'muteeId']]) {
		const { rows } = await f.db.query(`SELECT id, "${from}" AS a, "${to}" AS b FROM ${table} WHERE "${from}" = ANY($1) OR "${to}" = ANY($1)`, [ids]);
		for (const row of rows) o.alias(row.id, `users:${prefix}:${label(row.a)}->${label(row.b)}`);
	}
	const targets = new Map([...Object.entries(notes), ...Object.entries(pages), ...Object.entries(gallery)].map(([name, entity]) => [entity.id, name]));
	for (const [table, prefix, target] of [['note_reaction', 'r', 'noteId'], ['note_favorite', 'fav', 'noteId'], ['page_like', 'page-like', 'pageId'], ['gallery_like', 'gallery-like', 'postId']]) {
		const { rows } = await f.db.query(`SELECT id, "userId" AS a, "${target}" AS b FROM ${table} WHERE "userId" = ANY($1)`, [ids]);
		for (const row of rows) o.alias(row.id, `users:${prefix}:${label(row.a)}->${targets.get(row.b)}`);
	}
	o.alias(nonexistent, u('nonexistent'));

	// Note creation writes user.updatedAt, and remote actors copy it from their template;
	// dormant is pinned outside every activity window (users state=alive: 5 days, searches: 30 days). Last write to dormant.
	await f.db.query('UPDATE "user" SET "updatedAt" = $2 WHERE id = $1', [dormant.id, '2001-02-03T04:05:06.000Z']);
	const { rows } = await f.db.query('SELECT id, "updatedAt" FROM "user"');
	for (const row of rows) {
		// A detail pack shows updatedAt; a millisecond hit on a seeded t: alias would flake its digest.
		if (row.updatedAt) assert.ok(!o.aliases.has(row.updatedAt.toISOString()), `users seed: updatedAt of ${row.id} equals an aliased time`);
		if ([pend.id, mod.id].includes(row.id)) assert.equal(row.updatedAt, null, 'users seed: pend and mod must have no notes');
	}
	state.aliases = o.aliases;
	state.lists = lists;
	state.ids = { popImage: files.image.id, pages, gallery };

	// The runner resolves viewers through seed.users only, so the cast joins the base map.
	for (const name of cast) base.users[as(name)] = users[name];
	return { users: base.users };
}

const problemsOf = (actual, expected, what) => Object.entries(expected)
	.filter(([key, value]) => JSON.stringify(actual?.[key]) !== JSON.stringify(value))
	.map(([key, value]) => `${what}.${key} is ${JSON.stringify(actual?.[key])}, expected ${JSON.stringify(value)}`);
const errorCode = code => body => body?.error?.code === code ? [] : [`error code ${body?.error?.code}, expected ${code}`];
const sameIds = (actual, expected, what) => JSON.stringify(actual) === JSON.stringify(expected) ? [] : [`${what} ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`];

const usersFilters = [
	['state=admin', { state: 'admin' }], ['state=moderator', { state: 'moderator' }], ['state=adminOrModerator', { state: 'adminOrModerator' }],
	['state=alive', { state: 'alive' }], ['origin=combined', { origin: 'combined' }], ['origin=remote', { origin: 'remote' }],
	// origin stays local, so a remote hostname matches nothing (v12).
	['hostname=remote-a.example.invalid', { hostname: 'remote-a.example.invalid' }],
	['origin=combined hostname=REMOTE-A.EXAMPLE.INVALID', { origin: 'combined', hostname: 'REMOTE-A.EXAMPLE.INVALID' }],
].map(([label, params]) => ({ label, params }));
const extra = pairs => pairs.map(([label, params]) => ({ label, params }));
const usersViewers = ['viewer', as('muter'), null];
const neverPosted = new Set([`<${u('pend')}>`, `<${u('mod')}>`]);
const relationFlags = ['isFollowing', 'isFollowed', 'hasPendingFollowRequestFromYou', 'hasPendingFollowRequestToYou', 'isBlocking', 'isBlocked', 'isMuted'];
const relation = (expected = {}) => ({ ...Object.fromEntries(relationFlags.map(flag => [flag, false])), ...expected });

// Remote actors copy createdAt and updatedAt from their template, and later domains add
// such copies after this seed has run. The explore spec runs first and records each listed
// user's times by alias, so the sorted lists after it put equal times in alias order.
const times = new Map();
const recordTimes = body => {
	for (const { id, createdAt, updatedAt } of body) times.set(state.aliases.get(id), { createdAt, updatedAt });
	return [];
};
const timeTies = field => ({ ties: row => times.has(row.id) ? times.get(row.id)[field] : row.id });
// Only a row whose time no other row shares may lack a recorded time.
const timeTieKeys = field => body => body.flatMap(row => {
	const known = times.get(state.aliases.get(row.id));
	const shared = body.some(other => other !== row && other[field] === row[field]);
	return known ? (known[field] === row[field] ? [] : [`${field} of ${row.username} changed since the explore list`]) : shared ? [`no recorded ${field} for ${row.username}`] : [];
});

const specs = ({ users }) => {
	const id = name => users[as(name)].id;
	const { lists, ids } = state;
	const byId = (body, entityId) => (Array.isArray(body) ? body : []).find(row => row.id === entityId);
	return [
		// Explore list: id order is unique, so offset paging is safe; ties only come with sort.
		{ endpoint: 'users', viewers: usersViewers, paging: 'offset', extra: usersFilters, verify: recordTimes },
		// Sorted reads are taken whole: offset and limit cuts inside a tie would be plan-dependent.
		{
			endpoint: 'users', label: 'sort=+follower', params: { sort: '+follower', limit: 100 }, viewers: [null], paging: 'none',
			extra: extra([['sort=-follower', { sort: '-follower' }], ['origin=combined', { origin: 'combined' }]]),
			// The tie key is read from the row, which is only exact for public follower counts.
			order: { ties: row => row.followersCount },
			verify: body => body.filter(row => row.ffVisibility !== 'public').map(row => `masked followersCount of ${row.username} breaks the tie key`),
		},
		{
			endpoint: 'users', label: 'sort=+createdAt', params: { sort: '+createdAt', limit: 100 }, viewers: [null], paging: 'none',
			extra: extra([['sort=-createdAt', { sort: '-createdAt' }], ['origin=combined', { origin: 'combined' }], ['origin=combined sort=-createdAt', { origin: 'combined', sort: '-createdAt' }]]),
			order: timeTies('createdAt'), verify: timeTieKeys('createdAt'),
		},
		{
			endpoint: 'users', label: 'sort=+updatedAt', params: { sort: '+updatedAt', limit: 100 }, viewers: [null], paging: 'none',
			extra: extra([['sort=-updatedAt', { sort: '-updatedAt' }], ['state=alive', { state: 'alive' }], ['origin=combined', { origin: 'combined' }]]),
			order: timeTies('updatedAt'), verify: timeTieKeys('updatedAt'),
		},
		// Username prefix: ordered by updatedAt DESC NULLS LAST; the NULL run (pend, mod) ends the list.
		{
			endpoint: 'users/search', label: 'query=@mxus', params: { query: '@mxus' }, viewers: [as('fan'), as('muter'), null], paging: 'offset',
			extra: extra([['origin=remote', { origin: 'remote' }]]), order: { ties: row => neverPosted.has(row.id) ? null : row.id },
		},
		// Name then description matches, concatenated: hidden twice, one NULL updatedAt per segment.
		// Both match whatever the case: 'Findme Hidden', 'FindMe pend'.
		{
			endpoint: 'users/search', label: 'query=findme', params: { query: 'findme' }, viewers: [null], paging: 'offset', flags: { detail: true },
			extra: extra([['origin=remote', { origin: 'remote' }]]),
			verify: (body, { flags }) => flags === 'flags default' ? sameIds(body.map(row => row.id), [id('hidden'), id('mod'), id('hidden'), id('pend')], 'rows') : [],
		},
		// The query is not escaped for LIKE, so '_' matches any character.
		{ endpoint: 'users/search', label: 'query=find_e', params: { query: 'find_e' }, viewers: [null], paging: 'offset' },
		{
			endpoint: 'users/search', label: 'query=@MXREMOTE', params: { query: '@MXREMOTE' }, viewers: [null], paging: 'offset',
			extra: extra([['origin=local', { origin: 'local' }], ['origin=remote', { origin: 'remote' }]]), order: timeTies('updatedAt'), verify: timeTieKeys('updatedAt'),
		},
		// Suspended accounts are left out by the username prefix (stranger, not suspended) and by the
		// username substring of a valid username (pend, not suspended or the i domain's suspended account).
		{ endpoint: 'users/search', label: 'query=@mxs', params: { query: '@mxs' }, viewers: [null], paging: 'offset' },
		{ endpoint: 'users/search', label: 'query=uspend', params: { query: 'uspend' }, viewers: [null], paging: 'offset' },
		// '%' fails validateLocalUsername, so usernames are not searched, although the pattern matches mxusfan.
		{ endpoint: 'users/search', label: 'query=usf%', params: { query: 'usf%' }, viewers: [null], paging: 'offset' },
		// Limit only: followed users (30-day window, username order), then others (no window, updatedAt order).
		{
			endpoint: 'users/search-by-username-and-host', label: 'username=mxus', params: { username: 'mxus', limit: 100 }, viewers: [as('fan'), as('pend'), null],
			paging: 'none', fullLimit: null, extra: extra([['limit=3', { limit: 3 }], ['limit=5', { limit: 5 }]]),
		},
		{ endpoint: 'users/search-by-username-and-host', label: 'username=MXUSF', params: { username: 'MXUSF', limit: 100 }, viewers: [as('fan'), null], paging: 'none', fullLimit: null, flags: { detail: true } },
		// viewer follows suspended (followed branch); viewer2 follows stranger but not suspended (other branch).
		{ endpoint: 'users/search-by-username-and-host', label: 'username=mxs', params: { username: 'mxs', limit: 100 }, viewers: ['viewer', 'viewer2', null], paging: 'none', fullLimit: null },
		{
			endpoint: 'users/search-by-username-and-host', label: 'host=remote', params: { host: 'remote', limit: 100 }, viewers: [null], paging: 'none', fullLimit: null,
			order: timeTies('updatedAt'), verify: timeTieKeys('updatedAt'),
		},
		{ endpoint: 'users/search-by-username-and-host', label: 'host=REMOTE-A username=MXREM', params: { host: 'REMOTE-A', username: 'MXREM', limit: 100 }, viewers: [null], paging: 'none', fullLimit: null },
		{ endpoint: 'users/search-by-username-and-host', label: 'username=empty', params: { username: '', limit: 100 }, viewers: [null], paging: 'none', fullLimit: null },
		// Followers and following: no mute or block filtering; ffVisibility gates the whole list.
		{ endpoint: 'users/followers', label: 'of pop', params: { userId: id('pop') }, viewers: [as('fan'), as('pend'), null], paging: 'id' },
		{ endpoint: 'users/followers', label: 'of ffl', params: { userId: id('ffl') }, viewers: [as('ffl'), as('fan')], paging: 'id' },
		{ endpoint: 'users/followers', label: 'of ffl forbidden', params: { userId: id('ffl') }, viewers: [as('pend'), null], status: 400, verify: errorCode('FORBIDDEN') },
		{ endpoint: 'users/followers', label: 'of hidden', params: { userId: id('hidden') }, viewers: [as('hidden')], paging: 'id' },
		{ endpoint: 'users/followers', label: 'of hidden forbidden', params: { userId: id('hidden') }, viewers: [as('fan'), null], status: 400, verify: errorCode('FORBIDDEN') },
		{ endpoint: 'users/followers', label: 'of dormant by username', params: { username: 'MXUSDORMANT', host: null }, viewers: [null], paging: 'id' },
		{ endpoint: 'users/followers', label: 'of unknown username', params: { username: 'mxusnobody', host: null }, viewers: [null], status: 400, verify: errorCode('NO_SUCH_USER') },
		{ endpoint: 'users/following', label: 'of fan', params: { userId: id('fan') }, viewers: [as('fan'), as('pend'), null], paging: 'id' },
		{ endpoint: 'users/following', label: 'of ffl', params: { userId: id('ffl') }, viewers: [as('fan')], paging: 'id' },
		{ endpoint: 'users/following', label: 'of ffl forbidden', params: { userId: id('ffl') }, viewers: [as('pend'), null], status: 400, verify: errorCode('FORBIDDEN') },
		{ endpoint: 'users/following', label: 'of hidden', params: { userId: id('hidden') }, viewers: [as('hidden')], paging: 'id' },
		{ endpoint: 'users/following', label: 'of hidden forbidden', params: { userId: id('hidden') }, viewers: [as('fan')], status: 400, verify: errorCode('FORBIDDEN') },
		// The host is lowercased, so the remote user resolves; it follows no one here.
		{ endpoint: 'users/following', label: 'of remote by username', params: { username: 'MXREMOTE', host: 'REMOTE-A.example.invalid' }, viewers: [null], paging: 'id' },
		// The reader is never used: private clips are hidden from their owner too.
		{ endpoint: 'users/clips', label: 'of pop', params: { userId: id('pop') }, viewers: [null, as('fan'), as('pop')], paging: 'id' },
		{ endpoint: 'users/clips', label: 'of fan', params: { userId: id('fan') }, viewers: [null], paging: 'id' },
		{
			endpoint: 'users/gallery/posts', label: 'of pop', params: { userId: id('pop') }, viewers: [as('fan'), as('pend'), null], paging: 'id',
			verify: (body, { viewer }) => problemsOf(byId(body, ids.gallery['pop/image'].id), { likedCount: 1, isLiked: viewer === as('fan') ? true : viewer ? false : undefined }, 'gallery image'),
		},
		{
			// Pages are packed without the reader, so isLiked is always absent.
			endpoint: 'users/pages', label: 'of pop', params: { userId: id('pop') }, viewers: [null, as('fan')], paging: 'id',
			verify: body => [
				...problemsOf(byId(body, ids.pages['pop/eyecatch'].id), { eyeCatchingImageId: ids.popImage, likedCount: 1, isLiked: undefined }, 'eyecatch page'),
				...sameIds(byId(body, ids.pages['pop/image-block'].id)?.attachedFiles?.map(file => file.id), [ids.popImage], 'image block attachedFiles'),
				...sameIds(byId(body, ids.pages['pop/foreign-image'].id)?.attachedFiles, [], 'foreign image attachedFiles'),
			],
		},
		// Note visibility is applied for the reader; publicReactions gates everyone but the owner.
		{ endpoint: 'users/reactions', label: 'of reactor', params: { userId: id('reactor') }, viewers: [as('reactor'), as('fan'), as('pend')] },
		{ endpoint: 'users/reactions', label: 'of reactor forbidden', params: { userId: id('reactor') }, viewers: [null], status: 400, verify: errorCode('REACTIONS_NOT_PUBLIC') },
		{ endpoint: 'users/reactions', label: 'of fan', params: { userId: id('fan') }, viewers: [as('fan')] },
		{ endpoint: 'users/reactions', label: 'of fan forbidden', params: { userId: id('fan') }, viewers: [as('pend')], status: 400, verify: errorCode('REACTIONS_NOT_PUBLIC') },
		{
			// Rows have no id, and the replied-note query has no ORDER BY: equal weights are put in alias order.
			endpoint: 'users/get-frequently-replied-users', label: 'of replier', params: { userId: id('replier') }, viewers: [null, as('replier'), as('muter')], paging: 'none',
			order: { ties: row => row.weight },
			verify: body => {
				const expected = new Map([[id('pop'), 1], [id('dormant'), 2 / 3], [id('fan'), 1 / 3], [id('replier'), 1 / 3]]);
				return [...sameIds(body.length, expected.size, 'row count'), ...body.flatMap(row => row.weight === expected.get(row.user.id) ? [] : [`weight of ${row.user.username} is ${row.weight}`])];
			},
		},
		{ endpoint: 'users/get-frequently-replied-users', label: 'of pend', params: { userId: id('pend') }, viewers: [null], paging: 'none', verify: body => sameIds(body, [], 'rows') },
		{ endpoint: 'users/get-frequently-replied-users', label: 'of nonexistent', params: { userId: nonexistent }, viewers: [null], status: 400, verify: errorCode('NO_SUCH_USER') },
		// No ORDER BY for the lists; userIds inside a list is unordered too (see the final report).
		{
			endpoint: 'users/lists/list', viewers: [as('fan'), 'viewer'], paging: 'none', fullLimit: null, order: 'unordered',
			verify: (body, { viewer }) => viewer !== as('fan') ? [] : [
				...sameIds(byId(body, lists.members.id)?.userIds?.toSorted(), [id('pop'), id('hidden')].toSorted(), 'members userIds'),
				...sameIds(byId(body, lists.empty.id)?.userIds, [], 'empty userIds'),
			],
		},
		{ endpoint: 'users/lists/show', label: 'of fan members list', params: { listId: lists.members.id }, viewers: [as('fan')], paging: 'none', fullLimit: null, verify: body => sameIds(body.userIds?.toSorted(), [id('pop'), id('hidden')].toSorted(), 'userIds') },
		{ endpoint: 'users/lists/show', label: 'of fan empty list', params: { listId: lists.empty.id }, viewers: [as('fan')], paging: 'none', fullLimit: null, verify: body => sameIds(body.userIds, [], 'userIds') },
		{ endpoint: 'users/lists/show', label: 'of fan members list forbidden', params: { listId: lists.members.id }, viewers: ['viewer'], fullLimit: null, status: 400, verify: errorCode('NO_SUCH_LIST') },
		{
			// Input order; unknown ids are not checked.
			endpoint: 'users/relation', label: 'of base users', viewers: ['viewer'], paging: 'none', fullLimit: null,
			params: { userId: [...['follower', 'followee', 'mutual', 'locked', 'blocker', 'blocked', 'muted', 'stranger', 'viewer'].map(name => users[name].id), nonexistent] },
			verify: body => [
				relation({ isFollowed: true }), relation({ isFollowing: true }), relation({ isFollowing: true, isFollowed: true }), relation({ hasPendingFollowRequestFromYou: true }),
				// The i domain later makes muted follow viewer.
				relation({ isBlocked: true }), relation({ isBlocking: true }), relation({ isFollowing: true, isFollowed: true, isMuted: true }), relation(), relation(), relation(),
			].flatMap((expected, index) => problemsOf(body[index], expected, `row ${index}`)),
		},
		{
			endpoint: 'users/relation', label: 'of domain users', viewers: [as('ffl')], paging: 'none', fullLimit: null,
			params: { userId: [...['fan', 'pend', 'blocker', 'pop'].map(id), nonexistent] },
			verify: body => [relation({ isFollowed: true }), relation({ hasPendingFollowRequestToYou: true }), relation({ isBlocked: true }), relation({ isFollowing: true }), relation()]
				.flatMap((expected, index) => problemsOf(body[index], expected, `row ${index}`)),
		},
		{ endpoint: 'users/relation', label: 'of pop', params: { userId: id('pop') }, viewers: [as('fan')], paging: 'none', fullLimit: null, verify: body => problemsOf(body, { id: id('pop'), ...relation({ isFollowing: true }) }, 'relation') },
		// v12: driveUsage is parseInt(null) = NaN for users without files, serialized as null.
		...Object.entries({
			pop: { notesCount: 5, repliedCount: 4, renotedCount: 1, localFollowersCount: 6, receivedReactionsCount: 5, pageLikedCount: 1, pollVotedCount: 1, driveFilesCount: 3 },
			fan: { notesCount: 2, repliedCount: 1, renotesCount: 1, renotedCount: 0, sentReactionsCount: 1, pollVotesCount: 1, noteFavoritesCount: 1, pageLikesCount: 1, localFollowingCount: 5, driveFilesCount: 0, driveUsage: null },
			dormant: { notesCount: 2, repliedCount: 2, receivedReactionsCount: 1, localFollowersCount: 1, driveUsage: null },
			mod: { notesCount: 0, localFollowersCount: 1, driveUsage: null },
		}).map(([name, expected]) => ({ endpoint: 'users/stats', label: `of ${name}`, params: { userId: id(name) }, viewers: [null], paging: 'none', fullLimit: null, verify: body => problemsOf(body, expected, 'stats') })),
		{
			// followee, mutual, muted and suspended (blocker's block removed the fifth), and the two remote users.
			endpoint: 'users/stats', label: 'of viewer', params: { userId: users.viewer.id }, viewers: [null], paging: 'none', fullLimit: null,
			verify: body => problemsOf(body, { localFollowingCount: 4, remoteFollowingCount: 2, followingCount: 6 }, 'stats'),
		},
		{ endpoint: 'users/stats', label: 'of nonexistent', params: { userId: nonexistent }, viewers: [null], fullLimit: null, status: 400, verify: errorCode('NO_SUCH_USER') },
		{ endpoint: 'following/requests/list', viewers: [as('ffl'), as('fan')], paging: 'none', fullLimit: null, order: 'unordered' },
		{ endpoint: 'blocking/list', viewers: [as('blocker'), as('hidden')], paging: 'id' },
		{
			endpoint: 'mute/list', viewers: [as('muter'), as('fan')], paging: 'id',
			verify: body => body.flatMap(row => (row.expiresAt !== null) === (row.muteeId === users.stranger.id) ? [] : [`expiresAt of the mute of ${row.mutee.username} is ${row.expiresAt}`]),
		},
		{
			endpoint: 'pinned-users', viewers: [null, as('fan'), as('muter')], paging: 'none', fullLimit: null,
			verify: body => sameIds(body.map(row => row.id), [id('pop'), id('hidden'), users.remote.id, id('mod'), users.suspended.id], 'rows'),
		},
		// Remote users and other hosts are not counted; the name is lowercased.
		...[['mxusfan', false], ['MXUSFan', false], ['mxremote', true], ['mxusunused', true]].map(([username, available]) => ({
			endpoint: 'username/available', label: `of ${username}`, params: { username }, viewers: [null], paging: 'none', fullLimit: null, verify: body => problemsOf(body, { available }, 'body'),
		})),
		// Shape only: the SQL error's 500 body carries a stack trace.
		{ endpoint: 'users/recommendation', viewers: [as('fan')], status: 500, shape: true, paging: 'none', verify: errorCode('INTERNAL_ERROR') },
		{ endpoint: 'users/recommendation', label: 'credential required', viewers: [null], status: 401, fullLimit: null, verify: errorCode('CREDENTIAL_REQUIRED') },
	];
};

const expectedShort = [
	// Few admins or moderators alone (together they page once all domains add moderators; the drive
	// domain adds enough remote users to page);
	// muter also mutes one remote;
	// the local-only hostname quirk is empty.
	...usersViewers.flatMap(viewer => ['state=admin', 'state=moderator', 'hostname=remote-a.example.invalid', 'origin=combined hostname=REMOTE-A.EXAMPLE.INVALID'].map(flags => caseName('users', undefined, viewer, flags))),
	// No mxus or findme user is remote; there are only two remote users.
	...[as('fan'), as('muter'), null].map(viewer => caseName('users/search', 'query=@mxus', viewer, 'origin=remote')),
	caseName('users/search', 'query=findme', null, 'origin=remote'),
	caseName('users/search', 'query=@MXREMOTE', null), caseName('users/search', 'query=@MXREMOTE', null, 'origin=local'), caseName('users/search', 'query=@MXREMOTE', null, 'origin=remote'),
	// The suspension and username-validation searches match one account or none.
	...['query=@mxs', 'query=uspend', 'query=usf%'].map(label => caseName('users/search', label, null)),
	// Followers-only and private lists, and one-row lookups by username.
	caseName('users/followers', 'of ffl', as('ffl')), caseName('users/followers', 'of ffl', as('fan')), caseName('users/followers', 'of hidden', as('hidden')),
	caseName('users/followers', 'of dormant by username', null),
	caseName('users/following', 'of ffl', as('fan')), caseName('users/following', 'of hidden', as('hidden')), caseName('users/following', 'of remote by username', null),
	// fan has one clip and one reaction; pend sees only pop's home notes among reactor's reactions.
	caseName('users/clips', 'of fan', null), caseName('users/reactions', 'of reactor', as('pend')), caseName('users/reactions', 'of fan', as('fan')),
	// hidden blocks no one and fan mutes no one.
	caseName('blocking/list', undefined, as('hidden')), caseName('mute/list', undefined, as('fan')),
];

const expectedInert = [
	// detail only changes packing, never the rows.
	'users/search query=findme detail=false',
	'users/search-by-username-and-host username=MXUSF detail=false',
	// Only remote accounts match the prefix, so origin=remote keeps the combined default's rows.
	'users/search query=@MXREMOTE origin=remote',
];

const expectations = [
	// Explore: mutes and blocks in both directions, isExplorable; suspension and the instance mute are not applied.
	[caseName('users', undefined, 'viewer'), { includes: ['u:viewer', 'u:followee', 'u:suspended', u('dormant'), u('mod')], excludes: ['u:muted', 'u:blocked', 'u:blocker', u('hidden'), u('ffl')] }],
	[caseName('users', undefined, null), { includes: ['u:muted', 'u:blocked', 'u:blocker', u('pop'), u('dormant')], excludes: [u('hidden'), 'u:remote'] }],
	[caseName('users', undefined, as('muter')), { includes: ['u:viewer', u('fan')], excludes: [u('pop'), u('dormant'), 'u:stranger', 'u:suspended', u('blocker')] }],
	[caseName('users', undefined, null, 'origin=remote'), { includes: ['u:remote', 'u:remote-b'], excludes: ['u:viewer'] }],
	[caseName('users', undefined, as('muter'), 'origin=combined'), { includes: ['u:remote-b', u('fan')], excludes: ['u:remote'] }],
	[caseName('users', undefined, 'viewer', 'origin=remote'), { includes: ['u:remote', 'u:remote-b'] }],
	[caseName('users', undefined, null, 'state=alive'), { includes: ['u:followee', u('pop')], excludes: [u('dormant'), u('mod'), u('pend')] }],
	[caseName('users', undefined, null, 'state=admin'), { includes: ['u:admin'], excludes: [u('mod')] }],
	[caseName('users', undefined, null, 'state=moderator'), { includes: [u('mod')], excludes: ['u:admin'] }],
	[caseName('users', undefined, null, 'state=adminOrModerator'), { includes: ['u:admin', u('mod')], excludes: ['u:viewer'] }],
	[caseName('users', undefined, null, 'hostname=remote-a.example.invalid'), { excludes: ['u:remote'] }],
	[caseName('users', undefined, null, 'origin=combined hostname=REMOTE-A.EXAMPLE.INVALID'), { includes: ['u:remote'], excludes: ['u:remote-b'] }],
	[caseName('users', 'sort=+updatedAt', null), { includes: [u('dormant'), u('pop')], excludes: [u('mod'), u('pend')] }],
	[caseName('users', 'sort=+updatedAt', null, 'state=alive'), { includes: [u('pop')], excludes: [u('dormant')] }],
	[caseName('users', 'sort=+createdAt', null, 'origin=combined'), { includes: ['u:stranger', 'u:remote', 'u:remote-b'] }],
	[caseName('users', 'sort=+follower', null), { includes: [u('pop')], excludes: [u('hidden'), u('ffl'), 'u:remote'] }],
	// Searches: no isExplorable, mute or block filtering; the activity window and suspension apply (suspension is not exercised by host or description).
	[caseName('users/search', 'query=@mxus', null), { includes: [u('hidden'), u('ffl'), u('mod'), u('pend')], excludes: [u('dormant')] }],
	[caseName('users/search', 'query=@mxus', as('muter')), { includes: [u('pop'), u('blocker')] }],
	[caseName('users/search', 'query=@mxus', null, 'origin=remote'), { excludes: [u('pop')] }],
	[caseName('users/search', 'query=findme', null), { includes: [u('hidden'), u('mod'), u('pend')], excludes: [u('dormant')] }],
	[caseName('users/search', 'query=find_e', null), { includes: [u('hidden'), u('mod'), u('pend')], excludes: [u('dormant')] }],
	[caseName('users/search', 'query=@MXREMOTE', null), { includes: ['u:remote', 'u:remote-b'], excludes: ['u:viewer'] }],
	[caseName('users/search', 'query=@MXREMOTE', null, 'origin=local'), { excludes: ['u:remote', 'u:remote-b'] }],
	[caseName('users/search', 'query=@MXREMOTE', null, 'origin=remote'), { includes: ['u:remote', 'u:remote-b'] }],
	[caseName('users/search', 'query=@mxs', null), { includes: ['u:stranger'], excludes: ['u:suspended'] }],
	[caseName('users/search', 'query=uspend', null), { includes: [u('pend')], excludes: ['u:suspended'] }],
	[caseName('users/search', 'query=usf%', null), { excludes: [u('fan')] }],
	...['viewer', 'viewer2', null].map(viewer => [caseName('users/search-by-username-and-host', 'username=mxs', viewer), { includes: ['u:stranger'], excludes: ['u:suspended'] }]),
	[caseName('users/search-by-username-and-host', 'username=mxus', as('fan')), { includes: [u('mod'), u('pop'), u('replier')], excludes: [u('dormant'), u('pend'), u('fan')] }],
	[caseName('users/search-by-username-and-host', 'username=mxus', as('fan'), 'limit=3'), { includes: [u('ffl'), u('hidden'), u('mod')], excludes: [u('pop'), u('replier')] }],
	[caseName('users/search-by-username-and-host', 'username=mxus', as('fan'), 'limit=5'), { includes: [u('pop')] }],
	[caseName('users/search-by-username-and-host', 'username=mxus', as('pend')), { includes: [u('dormant'), u('fan')], excludes: [u('pend'), u('mod')] }],
	[caseName('users/search-by-username-and-host', 'username=mxus', null), { includes: [u('dormant'), u('fan')], excludes: [u('mod'), u('pend')] }],
	[caseName('users/search-by-username-and-host', 'username=MXUSF', as('fan')), { includes: [u('ffl')], excludes: [u('fan')] }],
	[caseName('users/search-by-username-and-host', 'username=MXUSF', null), { includes: [u('ffl'), u('fan')] }],
	[caseName('users/search-by-username-and-host', 'host=remote', null), { includes: ['u:remote', 'u:remote-b'], excludes: ['u:viewer'] }],
	[caseName('users/search-by-username-and-host', 'host=REMOTE-A username=MXREM', null), { includes: ['u:remote'], excludes: ['u:remote-b'] }],
	[caseName('users/search-by-username-and-host', 'username=empty', null), { excludes: [u('fan')] }],
	// Followers and following lists, including muting, blocking and private followers.
	[caseName('users/followers', 'of pop', as('fan')), { includes: ['users:fw:fan->pop', 'users:fw:hidden->pop', 'users:fw:blocker->pop', 'users:fw:ffl->pop'], excludes: ['users:fw:fan->ffl'] }],
	[caseName('users/followers', 'of ffl', as('ffl')), { includes: ['users:fw:fan->ffl'], excludes: ['users:fr:pend->ffl'] }],
	[caseName('users/followers', 'of hidden', as('hidden')), { includes: ['users:fw:fan->hidden'] }],
	[caseName('users/followers', 'of dormant by username', null), { includes: ['users:fw:fan->dormant'] }],
	[caseName('users/following', 'of fan', null), { includes: ['users:fw:fan->pop', 'users:fw:fan->ffl', 'users:fw:fan->dormant', 'users:fw:fan->mod', 'users:fw:fan->hidden'], excludes: ['users:fw:hidden->pop'] }],
	[caseName('users/following', 'of hidden', as('hidden')), { includes: ['users:fw:hidden->pop'] }],
	[caseName('users/following', 'of ffl', as('fan')), { includes: ['users:fw:ffl->pop'] }],
	// Content lists by owner.
	[caseName('users/clips', 'of pop', null), { includes: ['users:clip:pop/public-1', 'users:clip:pop/public-4'], excludes: ['users:clip:pop/private', 'users:clip:fan/public'] }],
	[caseName('users/clips', 'of pop', as('pop')), { includes: ['users:clip:pop/public-2'], excludes: ['users:clip:pop/private'] }],
	[caseName('users/gallery/posts', 'of pop', as('pend')), { includes: ['users:gallery:pop/image', 'users:gallery:pop/sensitive', 'users:gallery:pop/multi', 'users:gallery:pop/text'], excludes: ['users:gallery:hidden/avatar'] }],
	[caseName('users/pages', 'of pop', null), { includes: ['users:page:pop/eyecatch', 'users:page:pop/image-block', 'users:page:pop/foreign-image', 'users:page:pop/plain'], excludes: ['users:page:fan/plain'] }],
	[caseName('users/reactions', 'of reactor', as('reactor')), { includes: ['users:r:reactor->pop/specified', 'users:r:reactor->pop/followers', 'users:r:reactor->dormant/home-1'] }],
	[caseName('users/reactions', 'of reactor', as('fan')), { includes: ['users:r:reactor->pop/followers'], excludes: ['users:r:reactor->pop/specified'] }],
	[caseName('users/reactions', 'of reactor', as('pend')), { includes: ['users:r:reactor->pop/home'], excludes: ['users:r:reactor->pop/followers', 'users:r:reactor->pop/specified'] }],
	[caseName('users/reactions', 'of fan', as('fan')), { includes: ['users:r:fan->pop/home'], excludes: ['users:r:reactor->pop/home'] }],
	// Lists, requests, blocks and mutes are the reader's own.
	[caseName('users/lists/list', undefined, as('fan')), { includes: ['users:l:fan/members', 'users:l:fan/empty'], excludes: ['l:viewer'] }],
	[caseName('users/lists/list', undefined, 'viewer'), { includes: ['l:viewer'], excludes: ['users:l:fan/members'] }],
	[caseName('following/requests/list', undefined, as('ffl')), { includes: ['users:fr:pend->ffl', 'users:fr:reactor->ffl', 'users:fr:replier->ffl', 'users:fr:muter->ffl'] }],
	[caseName('following/requests/list', undefined, as('fan')), { excludes: ['users:fr:pend->ffl'] }],
	[caseName('blocking/list', undefined, as('blocker')), { includes: ['users:b:blocker->muter', 'users:b:blocker->pend', 'users:b:blocker->hidden', 'users:b:blocker->ffl', 'users:b:blocker->mod'] }],
	[caseName('blocking/list', undefined, as('hidden')), { excludes: ['users:b:blocker->hidden'] }],
	[caseName('mute/list', undefined, as('muter')), { includes: ['users:m:muter->pop', 'users:m:muter->dormant', 'users:m:muter->stranger', 'users:m:muter->remote', 'users:m:muter->suspended'] }],
	[caseName('mute/list', undefined, as('fan')), { excludes: ['users:m:muter->pop'] }],
	[caseName('pinned-users', undefined, null), { includes: [u('pop'), u('hidden'), 'u:remote', u('mod'), 'u:suspended'], excludes: ['u:remote-b'] }],
];

// Followers and following pages hold 10 users, so pop (6 + 11 followers) and apf00 (11 followees) take two.
const apfCount = 11;
const apf = n => `apf${String(n).padStart(2, '0')}`;

async function httpSeed(f, o, base) {
	const { call } = base.tools;
	const pop = base.users[as('pop')];
	const apUsers = {};
	for (let n = 0; n < apfCount; n++) {
		apUsers[apf(n)] = await call('signup', { username: `mxus${apf(n)}`, password });
		o.alias(apUsers[apf(n)].id, u(apf(n)));
	}
	const [first, ...rest] = Object.values(apUsers);
	// Follows are made one at a time (call waits until idle), so following ids, and thus page order, follow creation order.
	for (const follower of [first, ...rest]) await call('following/create', { userId: pop.id }, follower);
	for (const followee of rest) await call('following/create', { userId: followee.id }, first);
	// A page links the next one with its last following row id as the cursor.
	const names = new Map([[pop.id, 'pop'], ...Object.entries(apUsers).map(([name, user]) => [user.id, name])]);
	const { rows } = await f.db.query('SELECT id, "followerId", "followeeId" FROM following WHERE "followeeId" = $1 OR "followerId" = $2', [pop.id, first.id]);
	for (const row of rows) {
		if (o.aliases.has(row.id)) continue;
		assert.ok(names.has(row.followerId) && names.has(row.followeeId), `users http seed: unnamed following ${row.id}`);
		o.alias(row.id, `users:fw:${names.get(row.followerId)}->${names.get(row.followeeId)}`);
	}
	return { apUsers };
}

const activityJson = { accept: 'application/activity+json' };
const nextPage = body => body.next ?? null;

const httpSpecs = ({ users, notes, apUsers }) => {
	const id = name => users[as(name)].id;
	const collection = (list, owner, userId) => [
		{ name: `ap ${list} of ${owner}`, path: `/users/${userId}/${list}`, headers: activityJson },
		{ name: `ap ${list} of ${owner} paged`, path: `/users/${userId}/${list}?page=true`, headers: activityJson, follow: nextPage },
	];
	const outbox = `/users/${users.followee.id}/outbox`;
	return [
		...collection('followers', 'pop', id('pop')),
		...collection('following', 'apf00', apUsers.apf00.id),
		// ffVisibility private (hidden) and followers (ffl) close both lists to everyone.
		...['hidden', 'ffl'].flatMap(owner => ['followers', 'following'].map(list => ({ name: `ap ${list} of ${owner}`, path: `/users/${id(owner)}/${list}`, headers: activityJson, expected: 403 }))),
		// followee has more than 20 public and home notes; the next links end on an empty page.
		{ name: 'ap outbox of followee', path: outbox, headers: activityJson },
		{ name: 'ap outbox of followee paged', path: `${outbox}?page=true`, headers: activityJson, follow: nextPage },
		// The index's last link: since_id pages start from the oldest notes and link newer ones by prev.
		{ name: 'ap outbox of followee from last', path: `${outbox}?page=true&since_id=000000000000000000000000`, headers: activityJson, follow: body => body.prev ?? null },
		{ name: 'ap outbox of followee since_id and until_id', path: `${outbox}?page=true&since_id=${notes['followee/public'].id}&until_id=${notes['followee/image'].id}`, headers: activityJson, expected: 400 },
		{ name: 'ap outbox of followee until_id twice', path: `${outbox}?page=true&until_id=a&until_id=b`, headers: activityJson, expected: 400 },
		// fan's pure renote of pop's home note is an Announce.
		{ name: 'ap outbox of fan paged', path: `/users/${id('fan')}/outbox?page=true`, headers: activityJson },
		// pop pinned two notes; fan none.
		...['pop', 'fan'].map(owner => ({ name: `ap featured of ${owner}`, path: `/users/${id(owner)}/collections/featured`, headers: activityJson })),
		...['followers', 'outbox'].map(list => ({ name: `ap ${list} of nonexistent`, path: `/users/${nonexistent}/${list}`, headers: activityJson, expected: 404 })),
	];
};

export default { name: 'users', seed, specs, expectations, expectedShort, expectedInert, httpSeed, httpSpecs };
