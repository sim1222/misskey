/**
 * Note reads outside the timelines: the public note list, children, replies,
 * renotes, conversation, featured, poll recommendations, reactions, clips,
 * search, show, state and translate. Every notes/* read endpoint is covered;
 * the timeline-like ones (timelines, mentions, search-by-tag) belong to the
 * timelines domain.
 *
 * Pinned v12 behavior: `notes` ignores the viewer; children and replies never
 * check the parent note; reactions ignore sinceId/untilId and visibility;
 * search ignores host and offset, does not escape LIKE wildcards and applies no
 * localOnly, channel-follow, word-mute or thread-mute filter; featured keeps
 * localOnly and channel notes; poll recommendations have no block filter;
 * show and conversation only hide content; state answers 500 for a missing
 * note; translate answers HTTP 200 with the body 204 when no DeepL key is set.
 *
 * Known gap: featured's three-day createdAt window never excludes anything,
 * because every seed note is minutes old and backdating one would move it in
 * other domains' date-paged lists.
 *
 * Legacy reaction keys: reactions stored as words (like, pudding, ...) before
 * reactions became emoji are written to note_reaction and note.reactions
 * directly, as an old server left them. v12 reads them back as emoji in
 * reactions (like and 👍 add up, a key at 0 is dropped), myReaction and the
 * reaction type, while the reaction type filter compares the stored key.
 * These rows are seeded at read time by the first read of them, a settle read,
 * so every non-settle read has run before: stats and admin/show-users count
 * every user, note and reaction. The settle and HTTP reads that follow (pages,
 * messaging, the i domain, ActivityPub collections, feeds) never meet them.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { eventually, root } from '../harness.mjs';
import { fixtureQueues, remoteActor } from '../remote-actor.mjs';

const emoji = 'mxnotesemoji';
const remoteB = 'https://remote-b.example.invalid';
const remotePublic = 'https://remote-a.example.invalid/notes/public';
const Public = 'https://www.w3.org/ns/activitystreams#Public';

// Seed labels of this domain; post() aliases them as n:<label>.
const L = {
	thread: 'notes:followee/thread',
	strangerReply: 'notes:stranger/thread-reply',
	mutedReply: 'notes:muted/thread-reply',
	blockerReply: 'notes:blocker/thread-reply',
	blockedReply: 'notes:blocked/thread-reply',
	followersReply: 'notes:mutual/thread-followers-reply',
	specifiedReply: 'notes:stranger/thread-specified-reply',
	homeReply: 'notes:viewer/thread-home-reply',
	followersRenote: 'notes:mutual/thread-renote-followers',
	mutedRenote: 'notes:muted/thread-renote',
	blockerRenote: 'notes:blocker/thread-renote',
	// Reply chain under strangerReply: followers, followers, public made home, leaf.
	deepMutual: 'notes:mutual/thread-deep',
	deepLocked: 'notes:locked/thread-deep',
	deepMuted: 'notes:muted/thread-deep',
	leaf: 'notes:viewer/thread-leaf',
	replyToViewer: 'notes:stranger/followers-reply-to-viewer',
	replyToSpecified: 'notes:viewer/reply-to-specified',
	quoteRemoteB: 'notes:followee/quote-remote-b',
	quoteMuted: 'notes:follower/quote-muted',
	quoteBlocker: 'notes:follower/quote-blocker',
	remoteReply: 'notes:remote-b/reply-to-remote',
	remoteRenote: 'notes:remote-b/renote-remote',
	remotePoll: 'notes:remote-b/poll',
	mutedPoll: 'notes:muted/poll',
	blockerPoll: 'notes:blocker/poll',
	homePoll: 'notes:followee/poll-home',
	multiplePoll: 'notes:stranger/poll-multiple',
	expiringPoll: 'notes:followee/poll-expiring',
	expiredPoll: 'notes:followee/poll-expired',
	channelPoll: 'notes:stranger/poll-channel',
	// Home notes of legacyAuthor that carry legacy reaction keys.
	legacyKeys: 'notes:legacy/keys',
	legacyLike: 'notes:legacy/like',
	legacyStar: 'notes:legacy/star',
	legacyLove: 'notes:legacy/love',
};
const n = label => `n:${label}`;
const short = label => label.replace(/^notes:/, '');
const as = viewer => viewer ?? 'anonymous';
const name = (endpoint, label, viewer, flags = 'flags default') => `${endpoint}${label ? ` ${label}` : ''} as ${as(viewer)} ${flags}`;
const of = (endpoint, label, viewer, flags) => name(endpoint, `of ${short(label)}`, viewer, flags);

// Featured candidates by descending score. Predicates drop `dropped`; viewer's mute, block and
// instance mute drop `filtered`. The 30-row cut then falls before cut[0] for anonymous and
// viewer2, and between cut[2] and cut[3] for viewer.
const featured = {
	dropped: ['followee/followers', 'remote/public'],
	filtered: ['muted/public', 'blocker/public', L.quoteRemoteB],
	kept: [
		'followee/local-only', 'followee/channel-followed', L.thread,
		...['viewer', 'followee', 'mutual', 'stranger', 'blocked', 'follower', 'locked'].map(user => `${user}/public`),
		...['viewer', 'mutual', 'stranger', 'blocked', 'follower', 'locked'].map(user => `${user}/local-only`),
		'stranger/reply-to-viewer', 'followee/reply-to-stranger', 'followee/self-reply', 'mutual/quote-viewer', 'followee/muted-word',
		'followee/regex-muted', 'followee/text-file', 'mutual/cw', 'mutual/poll', 'stranger/image', 'mutual/image',
	],
	cut: [L.strangerReply, L.blockedReply, 'followee/quote-file-only', 'followee/quote-poll-only'],
};

// Legacy reactions (seedLegacyReactions): the author of their notes, and a reactor with public reactions.
const password = 'matrix-pass-24';
const legacyAuthor = 'notes:legacy';
const legacyFan = 'notes:legacy-fan';
// [reactor, note, stored key] in id order. Every legacy key reaches legacyKeys from its own reactor.
const legacyReactions = [
	['viewer', L.legacyKeys, 'like'], ['viewer2', L.legacyKeys, 'love'], ['follower', L.legacyKeys, 'laugh'],
	['followee', L.legacyKeys, 'hmm'], ['mutual', L.legacyKeys, 'surprise'], ['stranger', L.legacyKeys, 'congrats'],
	['muted', L.legacyKeys, 'angry'], ['blocker', L.legacyKeys, 'confused'], ['blocked', L.legacyKeys, 'rip'],
	[legacyFan, L.legacyKeys, 'pudding'], ['lonely', L.legacyKeys, 'star'], ['locked', L.legacyKeys, '👍'],
	[legacyFan, L.legacyLike, 'like'], [legacyFan, L.legacyStar, 'star'], [legacyFan, L.legacyLove, 'love'],
];
// legacyKeys as v12 packs it: like and 👍 add up, and the key an undone reaction left at 0 is dropped.
const legacyPacked = { '👍': 2, '❤': 1, '😆': 1, '🤔': 1, '😮': 1, '🎉': 1, '💢': 1, '😥': 1, '😇': 1, '🍮': 1, '⭐': 1 };
const legacyReaction = (reactor, label) => `r:notes:${short(reactor)}/${short(label)}`;
// Fixture ids (AIDs): milliseconds since 2000-01-01 in 8 base36 characters, then 2 noise characters.
const aid = (time, noise) => (time - Date.UTC(2000, 0, 1)).toString(36).padStart(8, '0') + noise;

// Filled by seed(): seeds the legacy reactions once, when the first read of them runs.
const late = {};

async function seedLegacyReactions(f, o, { users, notes, tools: { call, post } }) {
	for (const [key, username] of [[legacyAuthor, 'mxntlegacy'], [legacyFan, 'mxntlegacyfan']]) {
		users[key] = await call('signup', { username, password });
		o.alias(users[key].id, `u:${key}`);
	}
	await call('i/update', { publicReactions: true }, users[legacyFan]);
	for (const label of [L.legacyKeys, L.legacyLike, L.legacyStar, L.legacyLove]) {
		await post(label, users[legacyAuthor], { text: `mxlegacy ${short(label)}`, visibility: 'home' });
	}
	// Written directly: the API converts legacy keys before storing them. Fixed past times keep ids and dates stable.
	// An undone reaction leaves its key at 0.
	const stored = { [L.legacyKeys]: { '🙏': 0 } };
	for (const [index, [reactor, label, key]] of legacyReactions.entries()) {
		const time = Date.UTC(2019, 3, 1) + index * 60000;
		const id = aid(time, String(index).padStart(2, '0'));
		await f.db.query('INSERT INTO note_reaction (id, "createdAt", "userId", "noteId", reaction) VALUES ($1, $2, $3, $4, $5)', [id, new Date(time).toISOString(), users[reactor].id, notes[label].id, key]);
		o.alias(id, legacyReaction(reactor, label));
		stored[label] ??= {};
		stored[label][key] = (stored[label][key] ?? 0) + 1;
	}
	for (const [label, reactions] of Object.entries(stored)) {
		const { rowCount } = await f.db.query('UPDATE note SET reactions = $1::jsonb WHERE id = $2', [JSON.stringify(reactions), notes[label].id]);
		assert.equal(rowCount, 1, `reactions of ${label} stored`);
	}
	// The same 2-second timers as after the domain seeds.
	await delay(2500);
	await f.idle();
}

/**
 * New entities: one remote-b actor (u:notes:remote-b) with a reply, an
 * Announce, a poll and a Like; a custom emoji; a thread under followee with replies,
 * pure renotes and a deep reply chain; home quotes of muted and blocker by follower;
 * polls; votes; reactions; clips; a favorite; featured scores.
 * Texts avoid 'matrix', 'image', '#', 'local only', 'muted thread' and the mute
 * words so that the base seed's searches, antennas and word mutes keep their shapes.
 */
async function seed(f, o, base) {
	const { users, notes, channels, tools: { call, post, upload } } = base;
	let seeded;
	late.legacy = () => seeded ??= seedLegacyReactions(f, o, base);
	const p = (label, author, params) => post(label, users[author], params);
	const id = label => notes[label].id;
	const aliasReaction = async (userId, noteId, label) => {
		const { rows: [row] } = await f.db.query('SELECT id FROM note_reaction WHERE "noteId" = $1 AND "userId" = $2', [noteId, userId]);
		assert.ok(row, `reaction ${label} stored`);
		o.alias(row.id, `r:notes:${label}`);
	};

	// The emoji precedes every reaction that names it.
	const file = await upload('notes:admin/emoji', users.admin, await readFile(resolve(root, 'packages/backend/test/resources/with-alpha.png')), 'image/png', `${emoji}.png`);
	const { id: emojiId } = await call('admin/emoji/add', { fileId: file.id }, users.admin);
	o.alias(emojiId, 'e:notes:emoji');
	const { rows: [urls] } = await f.db.query('SELECT "originalUrl", "publicUrl" FROM emoji WHERE id = $1', [emojiId]);
	for (const [key, url] of Object.entries(urls)) if (!o.aliases.has(url)) o.alias(url, `e:notes:emoji:${key}`);
	const { rows: [log] } = await f.db.query('SELECT id FROM moderation_log WHERE type = \'addEmoji\' AND info->>\'emojiId\' = $1', [emojiId]);
	assert.ok(log, 'emoji moderation log stored');
	o.alias(log.id, 'ml:notes:add-emoji');

	// A second actor on the instance-muted host: the base actors' keys are not exposed.
	const [inbox] = fixtureQueues(f, ['inbox']);
	try {
		const actor = await remoteActor(f, { id: 'mxnotesrb01', instanceId: 'mxnotesrb02', username: 'mxnotesremoteb', host: 'remote-b.example.invalid', template: users.stranger.id, inbox });
		o.alias(actor.id, 'u:notes:remote-b');
		const deliver = activity => actor.post({ '@context': 'https://www.w3.org/ns/activitystreams', actor: actor.uri, ...activity });
		const stored = async (label, uri) => {
			await f.idle();
			// The inbox job does not await the Announce's note creation.
			const row = await eventually(async () => {
				const { rows: [row] } = await f.db.query('SELECT id, "createdAt" FROM note WHERE uri = $1', [uri]);
				assert.ok(row);
				return row;
			}, `remote note ${label} stored`);
			o.alias(row.id, n(label));
			o.alias(row.createdAt.toISOString(), `t:${label}`);
			notes[label] = { id: row.id };
		};
		const object = { id: `${remoteB}/notes/notes-reply-to-remote`, type: 'Note', attributedTo: actor.uri, inReplyTo: remotePublic, to: [Public], cc: [], content: '<p>mxthread remote-b reply to remote</p>', published: new Date().toISOString(), attachment: [], tag: [] };
		await deliver({ id: `${remoteB}/activities/notes-create-reply`, type: 'Create', object });
		await stored(L.remoteReply, object.id);
		const announce = `${remoteB}/activities/notes-announce-remote`;
		await deliver({ id: announce, type: 'Announce', object: remotePublic, to: [Public], cc: [], published: new Date().toISOString() });
		await stored(L.remoteRenote, announce);
		// Public and open, so only the local-host predicate keeps it out of poll recommendations.
		const question = { id: `${remoteB}/notes/notes-poll`, type: 'Question', attributedTo: actor.uri, to: [Public], cc: [], content: '<p>mxpoll remote</p>', published: new Date().toISOString(), attachment: [], tag: [], oneOf: ['a', 'b'].map(name => ({ type: 'Note', name, replies: { type: 'Collection', totalItems: 0 } })) };
		await deliver({ id: `${remoteB}/activities/notes-create-poll`, type: 'Create', object: question });
		await stored(L.remotePoll, question.id);
		const { rows: [remotePoll] } = await f.db.query('SELECT "userHost", "noteVisibility" FROM poll WHERE "noteId" = $1', [id(L.remotePoll)]);
		assert.deepEqual({ ...remotePoll }, { userHost: 'remote-b.example.invalid', noteVisibility: 'public' }, 'remote poll stored');
		await deliver({ id: `${remoteB}/likes/notes-remote-public`, type: 'Like', object: remotePublic, content: '👍' });
		await f.idle();
		await aliasReaction(actor.id, id('remote/public'), 'remote-b/remote-public');
	} finally { await inbox.close(); }

	const thread = await p(L.thread, 'followee', { text: 'mxthread root' });
	for (const [label, author, text, params] of [
		[L.strangerReply, 'stranger', 'mxthread stranger reply', {}],
		[L.mutedReply, 'muted', 'mxthread muted reply', {}],
		[L.blockerReply, 'blocker', 'mxthread blocker reply', {}],
		[L.blockedReply, 'blocked', 'mxthread blocked reply', {}],
		[L.followersReply, 'mutual', 'mxthread mutual reply for followers', { visibility: 'followers' }],
		// The server adds the replied author (followee) to visibleUserIds and mentions.
		[L.specifiedReply, 'stranger', 'mxthread stranger reply for viewer', { visibility: 'specified', visibleUserIds: [users.viewer.id] }],
		[L.homeReply, 'viewer', 'mxthread viewer home reply', { visibility: 'home' }],
	]) await p(label, author, { text, replyId: thread.id, ...params });
	await p(L.followersRenote, 'mutual', { renoteId: thread.id, visibility: 'followers' });
	await p(L.mutedRenote, 'muted', { renoteId: thread.id });
	await p(L.blockerRenote, 'blocker', { renoteId: thread.id });
	await p(L.deepMutual, 'mutual', { text: 'mxthread deep mutual', replyId: id(L.strangerReply), visibility: 'followers' });
	await p(L.deepLocked, 'locked', { text: 'mxthread deep locked', replyId: id(L.deepMutual), visibility: 'followers' });
	// A public reply to a followers note becomes home.
	await p(L.deepMuted, 'muted', { text: 'mxthread deep muted', replyId: id(L.deepLocked) });
	await p(L.leaf, 'viewer', { text: 'mxthread leaf', replyId: id(L.deepMuted) });
	await p(L.replyToViewer, 'stranger', { text: 'mxthread stranger reply to viewer', replyId: id('viewer/public'), visibility: 'followers' });
	await p(L.replyToSpecified, 'viewer', { text: 'mxthread viewer reply to specified', replyId: id('followee/specified') });
	await p(L.quoteRemoteB, 'followee', { text: 'mxthread quote of remote-b', renoteId: id('remote-b/public') });
	// Mute and block on the quoted author. Home visibility by an unfollowed author keeps them off other domains' lists.
	for (const [label, target] of [[L.quoteMuted, 'muted'], [L.quoteBlocker, 'blocker']]) {
		await p(label, 'follower', { text: `mxthread quote of ${target}`, renoteId: id(`${target}/public`), visibility: 'home' });
	}

	const poll = (choices = ['a', 'b'], extra = {}) => ({ poll: { choices, ...extra } });
	await p(L.mutedPoll, 'muted', { text: 'mxpoll muted', ...poll() });
	await p(L.blockerPoll, 'blocker', { text: 'mxpoll blocker', ...poll() });
	await p(L.homePoll, 'followee', { text: 'mxpoll home', visibility: 'home', ...poll() });
	await p(L.multiplePoll, 'stranger', { text: 'mxpoll multiple', ...poll(['a', 'b', 'c'], { multiple: true }) });
	// Leaves one delayed endedPollNotification job for a day.
	await p(L.expiringPoll, 'followee', { text: 'mxpoll expiring', ...poll(['a', 'b'], { expiredAfter: 86400000 }) });
	// Not 1 ms: a millisecond tick inside notes/create would make expiresAt equal the note's createdAt,
	// which then normalizes to the createdAt alias instead of <timestamp>.
	const expired = await p(L.expiredPoll, 'followee', { text: 'mxpoll expired', ...poll(['a', 'b'], { expiredAfter: 20 }) });
	// The pollEnded job runs in a queue that idle() does not track.
	await eventually(async () => {
		const { rows } = await f.db.query('SELECT id FROM notification WHERE type = \'pollEnded\' AND "noteId" = $1', [expired.id]);
		assert.equal(rows.length, 1);
	}, 'pollEnded notification');
	await f.idle();
	await p(L.channelPoll, 'stranger', { text: 'mxpoll channel', channelId: channels.followed.id, ...poll() });

	await call('notes/polls/vote', { noteId: id('mutual/poll'), choice: 0 }, users.viewer);
	for (const choice of [0, 1]) await call('notes/polls/vote', { noteId: id(L.multiplePoll), choice }, users.viewer);

	for (const [user, label, reaction, target] of [
		['viewer', L.thread, '👍', 'thread'],
		['viewer2', L.thread, '🎉', 'thread'],
		['stranger', L.thread, '👍', 'thread'],
		['muted', L.thread, '❤', 'thread'],
		['mutual', L.thread, `:${emoji}:`, 'thread'],
		// myReaction of a renoted note, reactions on notes the reader cannot see, featured shapes.
		['viewer', 'stranger/public', '🎉', 'stranger-public'],
		['viewer', 'followee/followers', '👍', 'followee-followers'],
		['viewer', 'followee/local-only', '👍', 'followee-local-only'],
		['stranger', L.quoteRemoteB, '👍', 'quote-remote-b'],
	]) {
		await call('notes/reactions/create', { noteId: id(label), reaction }, users[user]);
		await aliasReaction(users[user].id, id(label), `${user}/${target}`);
	}

	for (const [owner, kind, isPublic] of [['viewer', 'public', true], ['viewer', 'private', false], ['viewer2', 'public', true]]) {
		const clip = await call('clips/create', { name: `mx clip ${owner} ${kind}`, isPublic }, users[owner]);
		o.alias(clip.id, `k:notes:${owner}/${kind}`);
		await call('clips/add-note', { clipId: clip.id, noteId: thread.id }, users[owner]);
	}

	await call('notes/favorites/create', { noteId: thread.id }, users.viewer);
	const { rows: [favorite] } = await f.db.query('SELECT id FROM note_favorite WHERE "noteId" = $1 AND "userId" = $2', [thread.id, users.viewer.id]);
	o.alias(favorite.id, 'fav:notes:viewer/thread');

	// Set directly: dozens of reacting users would be needed otherwise. Spacing by 100 keeps the order
	// when later domains react to these notes.
	const ranked = [...featured.dropped, ...featured.filtered, ...featured.kept, ...featured.cut];
	for (const [rank, label] of ranked.entries()) {
		const { rowCount } = await f.db.query('UPDATE note SET score = $1 WHERE id = $2', [(ranked.length - rank) * 100, id(label)]);
		assert.equal(rowCount, 1, `featured score of ${label}`);
	}

	// The domain key collides with the base seed's note map; post() already filed
	// this domain's notes there under 'notes:' labels, so the same map is returned.
	return { notes };
}

const noSuchNote = body => body?.error?.code === 'NO_SUCH_NOTE' ? [] : [`expected NO_SUCH_NOTE, got ${JSON.stringify(body?.error?.code)}`];
const check = (ok, problem) => ok ? [] : [problem];

const specs = ({ users, notes, channels }) => {
	const id = label => notes[label].id;
	const spec = (endpoint, label, viewers, extra = {}) => ({ endpoint, label: `of ${short(label)}`, params: { noteId: id(label) }, viewers, ...extra });
	const deleted = (endpoint, status, viewers = ['viewer'], extra = {}) => spec(endpoint, 'stranger/deleted', viewers, { status, fullLimit: null, verify: noSuchNote, ...extra });
	// Single objects: one read per viewer, checked through verify on the raw body.
	const single = (endpoint, label, viewers, verify, extra = {}) => spec(endpoint, label, viewers, { fullLimit: null, verify: (body, { viewer }) => verify(body, as(viewer)), ...extra });
	const hiddenFor = hidden => (body, viewer) => check((body.isHidden === true) === hidden.includes(viewer), `isHidden should be ${hidden.includes(viewer)}`);
	const conversation = (label, viewers, hidden = {}, chain) => spec('notes/conversation', label, viewers, {
		paging: 'offset',
		verify: (body, { viewer }) => [
			...(chain ? check(JSON.stringify(body.map(row => row.id)) === JSON.stringify(chain.map(id)), 'ancestors should be nearest first') : []),
			...body.flatMap(row => check((row.isHidden === true) === (hidden[as(viewer)] ?? []).some(label => id(label) === row.id), `${row.id} isHidden should be ${!row.isHidden}`)),
		],
	});
	const search = (label, params, viewers, extra = {}) => ({ endpoint: 'notes/search', label: `of ${label}`, params, viewers, paging: 'id', ...extra });
	const translated = body => check(body === 204, `expected the body 204, got ${JSON.stringify(body)}`);
	// Reads of the legacy reactions, which the first of them seeds; ids resolve on read.
	const legacy = (endpoint, label, viewers, params, extra) => ({
		endpoint, label: `of ${short(label)}`, viewers, settle: true, prepare: () => late.legacy(),
		get params() { return params(); }, ...extra,
	});
	const legacyNote = () => ({ noteId: id(L.legacyKeys) });

	return [
		{
			endpoint: 'notes', viewers: ['viewer', null], paging: 'id', flags: { local: false },
			// reply, renote, withFiles and poll are unset by default (no filter), so both values are extras.
			extra: [
				...['reply', 'renote', 'withFiles', 'poll'].flatMap(flag => [true, false].map(value => ({ label: `${flag}=${value}`, params: { [flag]: value } }))),
				{ label: 'local=true all filters false', params: { local: true, reply: false, renote: false, withFiles: false, poll: false } },
			],
		},

		...['notes/children', 'notes/replies'].flatMap(endpoint => [
			spec(endpoint, L.thread, ['viewer', 'viewer2', 'stranger', 'followee', null], { paging: 'id' }),
			spec(endpoint, 'viewer/public', ['viewer', 'viewer2', 'followee'], { paging: 'id' }),
			spec(endpoint, 'remote/public', ['viewer', 'viewer2'], { paging: 'id' }),
			spec(endpoint, 'followee/specified', [null], { paging: 'id' }),
			...['muted/public', 'blocker/public', 'remote-b/public'].map(label => spec(endpoint, label, ['viewer', 'stranger'], { paging: 'id' })),
		]),
		spec('notes/children', 'stranger/public', [null], { paging: 'id' }),
		spec('notes/children', 'stranger/deleted', ['viewer'], { paging: 'id' }),
		spec('notes/replies', 'viewer/muted-thread', ['viewer'], { paging: 'id' }),

		spec('notes/renotes', L.thread, ['viewer', 'followee', null], { paging: 'id' }),
		spec('notes/renotes', 'stranger/public', [null], { paging: 'id' }),
		spec('notes/renotes', 'remote/public', ['viewer', 'viewer2'], { paging: 'id' }),
		...['muted/public', 'blocker/public', 'remote-b/public'].map(label => spec('notes/renotes', label, ['viewer', 'stranger'], { paging: 'id' })),
		deleted('notes/renotes', 400),

		conversation(L.leaf, ['viewer', 'viewer2', 'stranger', null], {
			viewer: [L.deepLocked], viewer2: [L.deepMutual], stranger: [L.deepLocked], anonymous: [L.deepMutual, L.deepLocked],
		}, [L.deepMuted, L.deepLocked, L.deepMutual, L.strangerReply, L.thread]),
		conversation(L.thread, ['viewer']),
		// No mute, block or instance-mute filter on ancestors.
		conversation('followee/reply-to-muted', ['viewer']),
		conversation('followee/reply-to-blocker', ['viewer']),
		conversation('followee/reply-to-remote-b', ['viewer']),
		conversation(L.replyToSpecified, ['viewer', null], { anonymous: ['followee/specified'] }),
		deleted('notes/conversation', 400),

		{
			endpoint: 'notes/featured', viewers: ['viewer', 'viewer2', null], paging: 'offset',
			// The score cut keeps 30; the result is then sorted by createdAt, which must not tie.
			verify: body => [
				...check(body.length === 30, `featured returned ${body.length} notes; expected the 30-row cut`),
				...check(new Set(body.map(row => row.createdAt)).size === body.length, 'featured createdAt values must be distinct'),
			],
		},

		{ endpoint: 'notes/polls/recommendation', viewers: ['viewer', 'viewer2', 'followee'], paging: 'offset' },
		{ endpoint: 'notes/polls/recommendation', viewers: [null], status: 401, fullLimit: null, verify: body => check(body?.error?.code === 'CREDENTIAL_REQUIRED', 'expected CREDENTIAL_REQUIRED') },

		spec('notes/reactions', L.thread, [null, 'viewer'], {
			paging: 'offset',
			extra: [
				...['👍', `:${emoji}@.:`, `:${emoji}:`, '🤯', null].map(type => ({ label: `type=${type}`, params: { type } })),
				{ label: 'sinceId+untilId ignored', params: { sinceId: id(L.thread), untilId: id(L.thread) } },
			],
		}),
		spec('notes/reactions', 'followee/followers', [null], { paging: 'offset' }),
		spec('notes/reactions', 'remote/public', [null], { paging: 'offset' }),
		spec('notes/reactions', 'stranger/deleted', [null], { paging: 'offset' }),

		spec('notes/clips', L.thread, [null, 'viewer'], { paging: 'none', order: 'unordered', fullLimit: null }),
		deleted('notes/clips', 400, [null]),

		search('mxthread', { query: 'mxthread' }, ['viewer', 'viewer2', 'stranger', null], {
			extra: [{ label: 'host=null', params: { host: null } }, { label: 'host=remote-b.example.invalid', params: { host: 'remote-b.example.invalid' } }, { label: 'offset=2', params: { offset: 2 } }],
		}),
		search('matrix', { query: 'matrix' }, ['viewer', 'viewer2']),
		search('mxthread by followee in followed channel', { query: 'mxthread', userId: users.followee.id, channelId: channels.followed.id }, [null]),
		search('channel in followed channel', { query: 'channel', channelId: channels.followed.id }, ['viewer2']),
		search('local only', { query: 'local only' }, [null]),
		search('MXTHREAD', { query: 'MXTHREAD' }, [null]),
		search('mxsecret__', { query: 'mxsecret__' }, ['viewer']),
		search('muted thread', { query: 'muted thread' }, ['viewer']),

		single('notes/show', L.thread, ['viewer', 'viewer2', null], (body, viewer) => [
			...check(body.myReaction === { viewer: '👍', viewer2: '🎉' }[viewer], `myReaction should be ${{ viewer: '👍', viewer2: '🎉' }[viewer]}`),
			...check(body.reactions['👍'] === 2 && body.reactions[`:${emoji}@.:`] === 1, `unexpected reactions ${JSON.stringify(body.reactions)}`),
		]),
		single('notes/show', 'followee/followers', ['viewer', 'stranger', null], hiddenFor(['stranger', 'anonymous'])),
		single('notes/show', 'locked/followers', ['viewer', 'viewer2'], hiddenFor(['viewer'])),
		single('notes/show', 'followee/specified', ['viewer', 'viewer2', null], (body, viewer) => [
			...hiddenFor(['viewer2', 'anonymous'])(body, viewer),
			...check(viewer !== 'viewer2' || body.visibleUserIds === undefined, 'hidden note should drop visibleUserIds'),
		]),
		single('notes/show', 'viewer/specified', ['mutual', 'stranger'], hiddenFor(['stranger'])),
		// Shown through the reply branch (viewer) and the follower branch (viewer2).
		single('notes/show', L.replyToViewer, ['viewer', 'viewer2', 'followee'], hiddenFor(['followee'])),
		single('notes/show', 'mutual/poll', ['viewer', 'viewer2'], (body, viewer) => check(body.poll.choices[0].isVoted === (viewer === 'viewer'), 'isVoted of choice 0')),
		single('notes/show', L.multiplePoll, ['viewer', null], (body, viewer) => check(body.poll.multiple && JSON.stringify(body.poll.choices.map(c => c.isVoted)) === JSON.stringify(viewer === 'viewer' ? [true, true, false] : [false, false, false]), 'isVoted of a multiple-choice poll')),
		single('notes/show', L.expiredPoll, ['viewer'], body => check(body.poll?.choices.length === 2, 'expired poll should be packed')),
		single('notes/show', 'followee/renote-stranger', ['viewer'], body => check(body.renote.myReaction === '🎉', 'myReaction of the renoted note')),
		single('notes/show', 'mutual/renote-of-renote', ['viewer'], body => check(body.renote.renote?.id === id('stranger/public'), 'nested renote')),
		single('notes/show', 'followee/channel-followed', [null], body => check(body.channel?.id === channels.followed.id, 'channel')),
		// No mute or block filter on show; suspended authors and remote notes are shown.
		...['muted/public', 'blocker/public'].map(label => single('notes/show', label, ['viewer'], hiddenFor([]))),
		...['suspended/public', 'remote/public'].map(label => single('notes/show', label, [null], hiddenFor([]))),
		deleted('notes/show', 400),

		...[
			[L.thread, ['viewer', 'viewer2'], viewer => ({ isFavorited: viewer === 'viewer', isMutedThread: false })],
			['viewer/muted-thread', ['viewer', 'viewer2'], viewer => ({ isFavorited: false, isMutedThread: viewer === 'viewer' })],
			// Muted through the reply's threadId.
			['mutual/reply-in-muted-thread', ['viewer'], () => ({ isFavorited: false, isMutedThread: true })],
			// Answered for a note the reader cannot see.
			['followee/specified', ['viewer2'], () => ({ isFavorited: false, isMutedThread: false })],
		].map(([label, viewers, expected]) => single('notes/state', label, viewers, (body, viewer) => check(JSON.stringify(body) === JSON.stringify(expected(viewer)), `expected ${JSON.stringify(expected(viewer))}`))),
		single('notes/state', L.thread, [null], body => check(body?.error?.code === 'CREDENTIAL_REQUIRED', 'expected CREDENTIAL_REQUIRED'), { status: 401 }),
		// The 500 body carries a stack trace with built paths, so only its shape is recorded.
		deleted('notes/state', 500, ['viewer'], { shape: true, verify: body => check(body?.error?.code === 'INTERNAL_ERROR' && body.error.info?.e?.code === 'EntityNotFoundError', 'expected INTERNAL_ERROR from EntityNotFoundError') }),

		// Visible, invisible (followers and specified) and text-less notes all return 204 before any DeepL call.
		...[['followee/public', ['viewer', null]], ['followee/followers', ['stranger']], ['followee/specified', ['viewer2']], ['followee/renote-stranger', ['viewer']]]
			.map(([label, viewers]) => single('notes/translate', label, viewers, translated, { params: { noteId: id(label), targetLang: 'en' } })),
		deleted('notes/translate', 400, ['viewer'], { params: { noteId: id('stranger/deleted'), targetLang: 'en' } }),

		legacy('notes/show', L.legacyKeys, ['viewer', legacyFan, null], legacyNote, {
			fullLimit: null,
			verify: (body, { viewer }) => [
				...check(JSON.stringify(Object.entries(body.reactions).sort()) === JSON.stringify(Object.entries(legacyPacked).sort()), `unexpected reactions ${JSON.stringify(body.reactions)}`),
				...check(body.myReaction === { viewer: '👍', [legacyFan]: '🍮' }[as(viewer)], `unexpected myReaction ${JSON.stringify(body.myReaction)}`),
			],
		}),
		legacy('notes/reactions', L.legacyKeys, [null], legacyNote, {
			paging: 'offset',
			extra: ['like', '👍', 'pudding', '🍮'].map(type => ({ label: `type=${type}`, params: { type } })),
			verify: body => body.flatMap(row => check(!/^[a-z]+$/.test(row.type), `stored key ${row.type} read back as is`)),
		}),
		// Newest first: love, star, like, pudding. The reactor's own read also shows each one as myReaction.
		legacy('users/reactions', legacyFan, [legacyFan, 'viewer'], () => ({ userId: users[legacyFan].id }), {
			verify: (body, { viewer }) => [
				...check(JSON.stringify(body.map(row => row.type)) === JSON.stringify(['❤', '⭐', '👍', '🍮']), `unexpected types ${JSON.stringify(body.map(row => row.type))}`),
				...(viewer === legacyFan ? body.flatMap(row => check(row.note.myReaction === row.type, `myReaction of ${row.note.id} should be ${row.type}`)) : []),
			],
		}),
	];
};

const thread = endpoint => [
	[of(endpoint, L.thread, null), { includes: [L.strangerReply, L.mutedReply, L.blockerReply, L.blockedReply, L.homeReply].map(n), excludes: [L.followersReply, L.specifiedReply, L.followersRenote, L.mutedRenote, L.deepMutual].map(n) }],
	// Mute and blocked-by apply; the reader's own block does not.
	[of(endpoint, L.thread, 'viewer'), { includes: [L.blockedReply, L.followersReply, L.specifiedReply].map(n), excludes: [L.mutedReply, L.blockerReply].map(n) }],
	[of(endpoint, L.thread, 'viewer2'), { includes: [L.mutedReply, L.blockerReply].map(n), excludes: [L.followersReply, L.specifiedReply].map(n) }],
	// The replied author is mentioned and added to visibleUserIds.
	[of(endpoint, L.thread, 'followee'), { includes: [L.followersReply, L.specifiedReply].map(n) }],
	[of(endpoint, L.thread, 'stranger'), { includes: [n(L.specifiedReply)], excludes: [n(L.followersReply)] }],
	// Followers-only replies to the reader show through the reply branch and to followers.
	[of(endpoint, 'viewer/public', 'viewer'), { includes: [n('stranger/reply-to-viewer'), n(L.replyToViewer)], excludes: [n('muted/reply-to-viewer'), n('stranger/deleted')] }],
	[of(endpoint, 'viewer/public', 'viewer2'), { includes: [n('muted/reply-to-viewer'), n(L.replyToViewer)] }],
	[of(endpoint, 'viewer/public', 'followee'), { includes: [n('muted/reply-to-viewer')], excludes: [n(L.replyToViewer)] }],
	// Instance mute on the author's host.
	[of(endpoint, 'remote/public', 'viewer2'), { includes: [n(L.remoteReply)] }],
	[of(endpoint, 'remote/public', 'viewer'), { excludes: [n(L.remoteReply)] }],
	// Mute, blocked-by and instance mute on the replied author.
	...['muted', 'blocker', 'remote-b'].flatMap(target => [
		[of(endpoint, `${target}/public`, 'stranger'), { includes: [n(`followee/reply-to-${target}`)] }],
		[of(endpoint, `${target}/public`, 'viewer'), { excludes: [n(`followee/reply-to-${target}`)] }],
	]),
	// The parent's visibility is never checked.
	[of(endpoint, 'followee/specified', null), { includes: [n(L.replyToSpecified)] }],
];

const expectations = [
	// `notes` lists public, non-localOnly notes and ignores the viewer's mutes and blocks.
	['notes as anonymous flags default', { includes: [n('followee/public'), n('remote/public'), n('remote-b/public'), n('followee/muted-word'), n(L.thread)], excludes: [n('followee/home'), n('followee/followers'), n('followee/local-only'), n('followee/channel-followed'), n('stranger/deleted'), n(L.homeReply), n(L.channelPoll)] }],
	['notes as viewer flags default', { includes: [n('muted/public'), n('blocker/public'), n('remote-b/public'), n('followee/muted-word'), n(L.remoteReply)] }],
	['notes as anonymous local=true', { includes: [n('followee/public')], excludes: [n('remote/public'), n(L.remoteReply)] }],
	['notes as anonymous reply=true', { includes: [n('followee/self-reply'), n(L.strangerReply)], excludes: [n('followee/public')] }],
	['notes as anonymous reply=false', { includes: [n('followee/public')], excludes: [n('followee/self-reply')] }],
	['notes as anonymous renote=true', { includes: [n('followee/renote-stranger'), n('mutual/quote-viewer'), n(L.mutedRenote)], excludes: [n('followee/public')] }],
	['notes as anonymous renote=false', { includes: [n('followee/public')], excludes: [n('followee/renote-stranger'), n('mutual/quote-viewer')] }],
	['notes as anonymous withFiles=true', { includes: [n('followee/image'), n('followee/text-file')], excludes: [n('followee/public')] }],
	['notes as anonymous withFiles=false', { includes: [n('followee/public')], excludes: [n('followee/image')] }],
	['notes as anonymous poll=true', { includes: [n('mutual/poll'), n(L.multiplePoll), n(L.remotePoll)], excludes: [n('followee/public')] }],
	['notes as anonymous poll=false', { includes: [n('followee/public')], excludes: [n('mutual/poll')] }],
	['notes as anonymous local=true all filters false', { includes: [n('followee/public')], excludes: ['remote/public', 'followee/self-reply', 'followee/image', 'mutual/poll', 'followee/renote-stranger'].map(n) }],

	...thread('notes/children'),
	...thread('notes/replies'),
	// Children are replies plus renotes with text, files or a poll.
	[of('notes/children', 'viewer/public', 'viewer'), { includes: [n('mutual/quote-viewer'), n('followee/quote-viewer-poll-only')], excludes: [n('followee/renote-viewer')] }],
	[of('notes/children', 'stranger/public', null), { includes: ['followee/reply-to-stranger', 'followee/quote-file-only', 'followee/quote-poll-only'].map(n), excludes: [n('followee/quote-cw-only'), n('followee/renote-stranger')] }],
	[of('notes/replies', 'viewer/public', 'viewer'), { excludes: [n('mutual/quote-viewer')] }],
	// Mute, blocked-by and instance mute on the quoted author.
	...[['muted/public', L.quoteMuted], ['blocker/public', L.quoteBlocker], ['remote-b/public', L.quoteRemoteB]].flatMap(([parent, quote]) => [
		[of('notes/children', parent, 'stranger'), { includes: [n(quote)] }],
		[of('notes/children', parent, 'viewer'), { excludes: [n(quote)] }],
		[of('notes/replies', parent, 'stranger'), { excludes: [n(quote)] }],
	]),
	// Thread mute is not applied.
	[of('notes/replies', 'viewer/muted-thread', 'viewer'), { includes: [n('mutual/reply-in-muted-thread')] }],

	// Renotes are pure renotes and every quote, content-warning-only ones included.
	[of('notes/renotes', L.thread, null), { includes: [n(L.mutedRenote), n(L.blockerRenote)], excludes: [n(L.followersRenote), n(L.strangerReply)] }],
	[of('notes/renotes', L.thread, 'viewer'), { includes: [n(L.followersRenote)], excludes: [n(L.mutedRenote), n(L.blockerRenote)] }],
	// A pure renote carries no mentions, so the renoted author cannot see a followers-only one.
	[of('notes/renotes', L.thread, 'followee'), { includes: [n(L.mutedRenote)], excludes: [n(L.followersRenote)] }],
	[of('notes/renotes', 'stranger/public', null), { includes: ['followee/renote-stranger', 'followee/quote-cw-only', 'followee/quote-file-only', 'followee/quote-poll-only'].map(n), excludes: [n('followee/reply-to-stranger')] }],
	[of('notes/renotes', 'remote/public', 'viewer2'), { includes: [n('followee/renote-remote'), n(L.remoteRenote)] }],
	[of('notes/renotes', 'remote/public', 'viewer'), { includes: [n('followee/renote-remote')], excludes: [n(L.remoteRenote)] }],
	// Mute, blocked-by and instance mute on the renoted author.
	...[['muted', L.quoteMuted], ['blocker', L.quoteBlocker], ['remote-b', L.quoteRemoteB]].flatMap(([target, quote]) => [
		[of('notes/renotes', `${target}/public`, 'stranger'), { includes: [n(`followee/renote-${target}`), n(quote)] }],
		[of('notes/renotes', `${target}/public`, 'viewer'), { excludes: [n(`followee/renote-${target}`), n(quote)] }],
	]),

	// Ancestors are never filtered, only hidden (checked by verify).
	[of('notes/conversation', L.leaf, 'viewer'), { includes: [L.deepMuted, L.deepLocked, L.deepMutual, L.strangerReply, L.thread].map(n) }],
	[of('notes/conversation', 'followee/reply-to-muted', 'viewer'), { includes: [n('muted/public')] }],
	[of('notes/conversation', 'followee/reply-to-blocker', 'viewer'), { includes: [n('blocker/public')] }],
	[of('notes/conversation', 'followee/reply-to-remote-b', 'viewer'), { includes: [n('remote-b/public')] }],
	[of('notes/conversation', L.replyToSpecified, null), { includes: [n('followee/specified')] }],

	// The 30 highest-scored local public notes; localOnly and channel notes count, other visibilities do not.
	// The reader's filters apply before the cut, so viewer gets three notes that others lose to it.
	...['anonymous', 'viewer2'].map(viewer => [`notes/featured as ${viewer} flags default`, { includes: [...featured.filtered, ...featured.kept].map(n), excludes: [...featured.dropped, ...featured.cut].map(n) }]),
	['notes/featured as viewer flags default', { includes: [...featured.kept, ...featured.cut.slice(0, 3)].map(n), excludes: [...featured.dropped, ...featured.filtered, featured.cut[3]].map(n) }],

	// Voted, muted-author, own and remote polls drop out; blocking authors and channel polls stay.
	['notes/polls/recommendation as viewer flags default', { includes: ['followee/quote-poll-only', 'followee/quote-viewer-poll-only', L.blockerPoll, L.channelPoll, L.expiringPoll].map(n), excludes: ['mutual/poll', L.multiplePoll, L.mutedPoll, L.homePoll, L.expiredPoll, L.remotePoll].map(n) }],
	['notes/polls/recommendation as viewer2 flags default', { includes: ['mutual/poll', L.multiplePoll, L.mutedPoll, L.blockerPoll].map(n), excludes: [L.homePoll, L.expiredPoll, L.remotePoll].map(n) }],
	['notes/polls/recommendation as followee flags default', { includes: [n('mutual/poll'), n(L.mutedPoll)], excludes: [n('followee/quote-poll-only'), n(L.expiringPoll), n(L.remotePoll)] }],

	// Reactions: no mute filter, a type filter with the local '@.' suffix, no visibility check.
	[of('notes/reactions', L.thread, null), { includes: ['viewer', 'viewer2', 'stranger', 'muted', 'mutual'].map(user => `r:notes:${user}/thread`) }],
	[of('notes/reactions', L.thread, 'viewer'), { includes: ['r:notes:muted/thread'] }],
	[of('notes/reactions', L.thread, null, 'type=👍'), { includes: ['r:notes:viewer/thread', 'r:notes:stranger/thread'], excludes: ['r:notes:viewer2/thread', 'r:notes:mutual/thread'] }],
	[of('notes/reactions', L.thread, null, `type=:${emoji}@.:`), { includes: ['r:notes:mutual/thread'], excludes: ['r:notes:viewer/thread'] }],
	[of('notes/reactions', L.thread, null, `type=:${emoji}:`), { includes: ['r:notes:mutual/thread'], excludes: ['r:notes:viewer/thread'] }],
	[of('notes/reactions', 'followee/followers', null), { includes: ['r:notes:viewer/followee-followers'] }],
	[of('notes/reactions', 'remote/public', null), { includes: ['r:notes:remote-b/remote-public'] }],
	// Legacy keys: the type filter compares the stored key, so 👍 does not find like and 🍮 finds nothing.
	[of('notes/reactions', L.legacyKeys, null, 'type=like'), { includes: [legacyReaction('viewer', L.legacyKeys)], excludes: [legacyReaction('locked', L.legacyKeys)] }],
	[of('notes/reactions', L.legacyKeys, null, 'type=👍'), { includes: [legacyReaction('locked', L.legacyKeys)], excludes: [legacyReaction('viewer', L.legacyKeys)] }],
	[of('notes/reactions', L.legacyKeys, null, 'type=pudding'), { includes: [legacyReaction(legacyFan, L.legacyKeys)] }],
	[of('notes/reactions', L.legacyKeys, null, 'type=🍮'), { excludes: [legacyReaction(legacyFan, L.legacyKeys)] }],

	// Only public clips are listed, even to their owner.
	[of('notes/clips', L.thread, null), { includes: ['k:notes:viewer/public', 'k:notes:viewer2/public'], excludes: ['k:notes:viewer/private'] }],
	[of('notes/clips', L.thread, 'viewer'), { includes: ['k:notes:viewer/public'], excludes: ['k:notes:viewer/private'] }],

	// Search: visibility, mute (author, replied and quoted author, hosts) and blocked-by (author, quoted author) apply.
	['notes/search of mxthread as viewer flags default', { includes: [L.thread, L.strangerReply, L.blockedReply, L.followersReply, L.specifiedReply, L.homeReply, L.deepMutual, L.replyToViewer, L.replyToSpecified].map(n), excludes: [L.mutedReply, L.blockerReply, L.deepLocked, L.deepMuted, L.leaf, L.quoteRemoteB, L.remoteReply, L.quoteMuted, L.quoteBlocker].map(n) }],
	['notes/search of mxthread as viewer2 flags default', { includes: [L.mutedReply, L.blockerReply, L.deepLocked, L.deepMuted, L.leaf, L.quoteRemoteB, L.remoteReply, L.replyToViewer, L.quoteMuted, L.quoteBlocker].map(n), excludes: [L.followersReply, L.specifiedReply, L.deepMutual].map(n) }],
	['notes/search of mxthread as anonymous flags default', { includes: [L.thread, L.homeReply, L.deepMuted, L.leaf, L.replyToSpecified].map(n), excludes: [L.followersReply, L.specifiedReply, L.deepLocked, L.deepMutual, L.replyToViewer].map(n) }],
	['notes/search of mxthread as stranger flags default', { includes: [n(L.specifiedReply), n(L.deepMutual), n(L.quoteMuted), n(L.quoteBlocker)], excludes: [n(L.followersReply)] }],
	['notes/search of matrix as viewer flags default', { includes: ['blocked/public', 'suspended/public', 'followee/muted-word', 'followee/regex-muted', 'stranger/channel-unfollowed', 'remote/public'].map(n), excludes: ['muted/public', 'blocker/public', 'remote-b/public', 'followee/reply-to-muted', 'followee/reply-to-blocker', 'followee/reply-to-remote-b', 'stranger/deleted'].map(n) }],
	['notes/search of matrix as viewer2 flags default', { includes: ['muted/public', 'blocker/public', 'remote-b/public', 'followee/reply-to-remote-b'].map(n) }],
	// userId wins over channelId: the channel holds none of followee's mxthread notes.
	['notes/search of mxthread by followee in followed channel as anonymous flags default', { includes: [n(L.thread), n(L.quoteRemoteB)], excludes: [n(L.strangerReply)] }],
	// No channel-follow filter: viewer2 does not follow the channel.
	['notes/search of channel in followed channel as viewer2 flags default', { includes: ['followee/channel-followed', 'mutual/channel-followed-2', L.channelPoll].map(n), excludes: [n('followee/channel-unfollowed'), n('stranger/channel-unfollowed')] }],
	['notes/search of local only as anonymous flags default', { includes: [n('followee/local-only'), n('stranger/local-only')] }],
	['notes/search of MXTHREAD as anonymous flags default', { includes: [n(L.thread)] }],
	// '_' is an unescaped LIKE wildcard, and word mutes do not apply.
	['notes/search of mxsecret__ as viewer flags default', { includes: [n('followee/regex-muted')] }],
	['notes/search of muted thread as viewer flags default', { includes: [n('mutual/reply-in-muted-thread'), n('mutual/muted-thread-root')] }],
];

const expectedShort = [
	// Few notes reply to or quote these parents, and the reader's mutes remove some of them.
	of('notes/children', 'stranger/public', null),
	// One reply, quote and pure renote each from followee and follower; viewer's filters remove them all.
	...['notes/children', 'notes/replies', 'notes/renotes'].flatMap(endpoint => ['muted/public', 'blocker/public', 'remote-b/public'].flatMap(label => ['viewer', 'stranger'].map(viewer => of(endpoint, label, viewer)))),
	...['notes/children', 'notes/replies', 'notes/renotes'].flatMap(endpoint => ['viewer', 'viewer2'].map(viewer => of(endpoint, 'remote/public', viewer))),
	...['notes/children', 'notes/replies'].map(endpoint => of(endpoint, 'followee/specified', null)),
	of('notes/children', 'stranger/deleted', 'viewer'),
	...['viewer', 'viewer2', 'followee'].map(viewer => of('notes/replies', 'viewer/public', viewer)),
	of('notes/replies', 'viewer/muted-thread', 'viewer'),
	// The thread has three renotes, one of them followers-only.
	...['viewer', 'followee', null].map(viewer => of('notes/renotes', L.thread, viewer)),
	// A root has no ancestors; single replies have one.
	...['followee/thread', 'followee/reply-to-muted', 'followee/reply-to-blocker', 'followee/reply-to-remote-b', L.replyToSpecified].map(label => of('notes/conversation', label, 'viewer')),
	of('notes/conversation', L.replyToSpecified, null),
	// Type filters keep one or two reactions; other notes have a single reaction or none.
	...[null, 'viewer'].flatMap(viewer => ['type=👍', `type=:${emoji}@.:`, `type=:${emoji}:`, 'type=🤯'].map(flags => of('notes/reactions', L.thread, viewer, flags))),
	...['followee/followers', 'remote/public', 'stranger/deleted'].map(label => of('notes/reactions', label, null)),
	// Each type filter keeps one stored key of the legacy note, or none.
	...['type=like', 'type=👍', 'type=pudding', 'type=🍮'].map(flags => of('notes/reactions', L.legacyKeys, null, flags)),
	// Narrow searches.
	'notes/search of mxthread by followee in followed channel as anonymous flags default',
	'notes/search of mxsecret__ as viewer flags default',
	'notes/search of muted thread as viewer flags default',
];

const expectedInert = [
	// v12 treats a null type as no filter and ignores sinceId/untilId on reactions.
	'notes/reactions of followee/thread type=null',
	'notes/reactions of followee/thread sinceId+untilId ignored',
	// v12 ignores host and offset in search.
	'notes/search of mxthread host=null',
	'notes/search of mxthread host=remote-b.example.invalid',
	'notes/search of mxthread offset=2',
];

export default { name: 'notes', seed, specs, expectations, expectedShort, expectedInert };
