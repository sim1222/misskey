/**
 * Timelines and the other note lists the base seed was built for: home,
 * hybrid, list, local, global, user, channel, tag, antenna and mention reads.
 *
 * Date cursors: one user (mxtldates) gets home notes whose createdAt is rewritten after posting, so
 * id order and createdAt order differ: three notes share one createdAt, two sit 1 ms either side of it,
 * and one predates 2000-01-01, the earliest time an id can encode. v12 pages sinceDate and untilDate
 * by createdAt with exclusive bounds. makePaginationQuery adds no tiebreaker, but take() with joins
 * makes TypeORM pick the page in a DISTINCT query ordered by createdAt and then id ascending, so a
 * limit inside a run keeps the lowest ids in either direction; the order inside a run is undefined,
 * so tied rows are compared in alias order.
 * These rows are seeded at read time by the first read of them, a settle read, so every non-settle
 * read has run before: stats and admin/show-users count every user and note. The settle and HTTP
 * reads that follow (pages, messaging, the i domain, ActivityPub collections, feeds) never meet them.
 *
 * Mentions: viewer has a handful, lonely has none, and one more user (mxtlmentioned, seeded at read time
 * like the dated notes) has thousands of which all but a few come from an account they mute.
 *
 * Tags: the base seed gives every kind of note one tag. Read-time notes of the accounts above add a tag on
 * thousands of notes, all but a few of them followers-only, and tags to combine in a query.
 */
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const password = 'matrix-pass-24';
const datesUser = 'timelines:dates';
const mentionedUser = 'timelines:mentioned';
const taggedNotes = 'timelines:tagged';
const mutedMentions = 4000;
const hiddenTagged = 4000;
const shared = '2024-06-15T12:00:00.000Z';
const before2000 = '1999-06-15T12:00:00.000Z';
// In posting (id) order, which differs from createdAt order and keeps the shared notes apart.
const datedNotes = [
	['shared-1', shared], ['before-2000', before2000], ['shared-2', shared],
	['after-shared', '2024-06-15T12:00:00.001Z'], ['before-shared', '2024-06-15T11:59:59.999Z'], ['shared-3', shared],
];
const sharedNotes = ['shared-1', 'shared-2', 'shared-3'];
const at = Date.parse(shared);
// Date windows and the notes inside them.
const dateWindows = [
	['sinceDate=shared', { sinceDate: at }, ['after-shared']],
	['sinceDate=shared-1ms', { sinceDate: at - 1 }, [...sharedNotes, 'after-shared']],
	['untilDate=shared', { untilDate: at }, ['before-shared', 'before-2000']],
	['untilDate=shared+1ms', { untilDate: at + 1 }, [...sharedNotes, 'before-shared', 'before-2000']],
	['sinceDate=shared-1ms untilDate=shared+1ms', { sinceDate: at - 1, untilDate: at + 1 }, sharedNotes],
	['sinceDate=shared-1ms limit=3', { sinceDate: at - 1, limit: 3 }, sharedNotes],
	['untilDate=shared+1ms limit=3', { untilDate: at + 1, limit: 3 }, sharedNotes],
	// A limit inside the run: TypeORM picks the page in a separate DISTINCT query ordered by createdAt and
	// then id ascending, so the lowest ids are kept in either direction; their order in the response is undefined.
	['sinceDate=shared-1ms limit=2', { sinceDate: at - 1, limit: 2 }, ['shared-1', 'shared-2']],
	['untilDate=shared+1ms limit=2', { untilDate: at + 1, limit: 2 }, ['shared-1', 'shared-2']],
	['sinceDate=shared-1ms untilDate=shared+1ms limit=2', { sinceDate: at - 1, untilDate: at + 1, limit: 2 }, ['shared-1', 'shared-2']],
	['untilDate=2000-01-01', { untilDate: Date.UTC(2000, 0, 1) }, ['before-2000']],
	['sinceDate=before-2000 untilDate=shared', { sinceDate: Date.parse(before2000), untilDate: at }, ['before-shared']],
	// sinceDate=0 counts as no cursor.
	['sinceDate=1', { sinceDate: 1 }, datedNotes.map(([name]) => name)],
];

// Filled by seed(): each seeds its notes once, when the first read of them runs.
const late = {};

async function seed(f, o, base) {
	let dates;
	let mentions;
	let tagged;
	late.dates = () => dates ??= seedDates(f, o, base);
	late.mentions = () => mentions ??= seedMentions(f, o, base);
	late.tagged = () => tagged ??= late.mentions().then(() => seedTagged(f, o, base));
	return {};
}

async function seedDates(f, o, { users, tools: { call, post } }) {
	const author = await call('signup', { username: 'mxtldates', password });
	o.alias(author.id, `u:${datesUser}`);
	users[datesUser] = author;
	for (const [name, createdAt] of datedNotes) {
		const note = await post(`${datesUser}/${name}`, author, { text: `mxdates ${name}`, visibility: 'home' });
		const { rowCount } = await f.db.query('UPDATE note SET "createdAt" = $1 WHERE id = $2', [createdAt, note.id]);
		assert.equal(rowCount, 1, `createdAt of ${name} rewritten`);
		// post() aliased the posting time as t:<label>.
		if (!o.aliases.has(createdAt)) o.alias(createdAt, `t:${datesUser}/createdAt:${sharedNotes.includes(name) ? 'shared' : name}`);
	}
	// The same 2-second timers as after the domain seeds.
	await delay(2500);
	await f.idle();
}

async function seedMentions(f, o, { users, notes, tools: { call, post } }) {
	const signup = async (name, username) => {
		users[name] = await call('signup', { username, password });
		o.alias(users[name].id, `u:${name}`);
		return users[name];
	};
	const mentioned = await signup(mentionedUser, 'mxtlmentioned');
	const noisy = await signup('timelines:noisy', 'mxtlnoisy');
	const blocking = await signup('timelines:blocking', 'mxtlblocking');
	// Authors of their own: a follow or a reply would notify the shared accounts, whose notifications are read later.
	const friend = await signup('timelines:friend', 'mxtlfriend');
	const other = await signup('timelines:other', 'mxtlother');
	await call('following/create', { userId: friend.id }, mentioned);
	await call('mute/create', { userId: noisy.id }, mentioned);
	await call('blocking/create', { userId: mentioned.id }, blocking);
	// Inserted first and with lower ids than every posted note.
	const from = Date.UTC(2020, 0, 1);
	const times = Array.from({ length: mutedMentions }, (_, index) => from + index * 1000);
	const { rowCount } = await f.db.query(`INSERT INTO note (id, "createdAt", "userId", text, visibility, mentions)
		SELECT id, "createdAt", $3, 'muted mention', 'public', ARRAY[$4::varchar] FROM unnest($1::varchar[], $2::timestamptz[]) AS t(id, "createdAt")`,
	[times.map(time => `${(time - Date.UTC(2000, 0, 1)).toString(36).padStart(8, '0')}00`), times.map(time => new Date(time)), noisy.id, mentioned.id]);
	assert.equal(rowCount, mutedMentions, 'muted mentions inserted');
	const mention = (name, author, params) => post(`${mentionedUser}/${name}`, author, { text: `@mxtlmentioned ${name}`, ...params });
	const specified = { visibility: 'specified', visibleUserIds: [mentioned.id] };
	await mention('friend-public', friend);
	await mention('other-home', other, { visibility: 'home' });
	await mention('other-followers', other, { visibility: 'followers' });
	await mention('noisy-public', noisy);
	await mention('blocking-public', blocking);
	// v12 stores the recipients of a specified note as mentions too; this one is only addressed.
	const addressed = await mention('other-specified', other, { ...specified, text: 'specified without a mention' });
	await f.db.query(`UPDATE note SET mentions = '{}' WHERE id = $1`, [addressed.id]);
	const thread = await mention('muted-thread', other);
	await mention('muted-thread-reply', friend, { replyId: thread.id });
	await call('notes/thread-muting/create', { noteId: thread.id }, mentioned);
	await mention('friend-specified', friend, specified);
	await mention('noisy-specified', noisy, specified);
	await mention('friend-quote-of-noisy', friend, { renoteId: notes[`${mentionedUser}/noisy-public`].id });
	await mention('other-public', other);
	// The same 2-second timers as after the domain seeds.
	await delay(2500);
	await f.idle();
}

// Notes by the accounts of seedMentions, whose reader follows friend, mutes noisy and is blocked by blocking.
async function seedTagged(f, o, { users, notes, tools: { post } }) {
	const [friend, other, noisy, blocking] = ['friend', 'other', 'noisy', 'blocking'].map(name => users[`timelines:${name}`]);
	const from = Date.UTC(2021, 0, 1);
	const times = Array.from({ length: hiddenTagged }, (_, index) => from + index * 1000);
	const { rowCount } = await f.db.query(`INSERT INTO note (id, "createdAt", "userId", text, visibility, tags)
		SELECT id, "createdAt", $3, 'hidden and tagged', 'followers', '{mxtlmany}' FROM unnest($1::varchar[], $2::timestamptz[]) AS t(id, "createdAt")`,
	[times.map(time => `${(time - Date.UTC(2000, 0, 1)).toString(36).padStart(8, '0')}00`), times.map(time => new Date(time)), noisy.id]);
	assert.equal(rowCount, hiddenTagged, 'hidden tagged notes inserted');
	const tag = (name, author, tags, params) => post(`${taggedNotes}/${name}`, author, { text: `${name} ${tags.map(value => `#${value}`).join(' ')}`, ...params });
	const id = name => notes[`${taggedNotes}/${name}`].id;
	await tag('noisy-public', noisy, ['mxtlmany', 'mxtlpair']);
	await tag('blocking-public', blocking, ['mxtlmany']);
	await tag('friend-public', friend, ['mxtlmany', 'mxtlpair']);
	await tag('other-home', other, ['MxTlMany'], { visibility: 'home' });
	await tag('other-followers', other, ['mxtlmany', 'mxtlpair'], { visibility: 'followers' });
	await tag('friend-reply', friend, ['mxtlmany', 'mxtlpair'], { replyId: id('friend-public') });
	await tag('friend-quote-of-noisy', friend, ['mxtlmany'], { renoteId: id('noisy-public') });
	await tag('other-quote', other, ['mxtlmany', 'mxtlpair'], { renoteId: id('friend-public') });
	await tag('other-poll', other, ['mxtlmany', 'mxtlpair'], { poll: { choices: ['left', 'right'] } });
	await tag('other-pair', other, ['mxtlpair']);
	await tag('friend-pair', friend, ['MXTLPAIR']);
	await tag('friend-solo', friend, ['mxtlsolo']);
	await tag('noisy-solo', noisy, ['mxtlsolo', 'mxtlpair']);
	// Remote notes can carry tags that the local parser would not extract.
	const percent = await tag('other-percent', other, ['mxtlpercent']);
	await f.db.query(`UPDATE note SET tags = '{mxtl%}' WHERE id = $1`, [percent.id]);
	// The same 2-second timers as after the domain seeds.
	await delay(2500);
	await f.idle();
}

const timelineFlags = { includeMyRenotes: true, includeRenotedMyNotes: true, includeLocalRenotes: true, withFiles: false };
const fileTypes = [
	{ label: 'fileType=image/png', params: { fileType: ['image/png'] } },
	{ label: 'fileType=image/png excludeNsfw', params: { fileType: ['image/png'], excludeNsfw: true } },
	// Plain text cannot be sniffed, so the text attachment is typed application/octet-stream.
	{ label: 'fileType=image/png,application/octet-stream', params: { fileType: ['image/png', 'application/octet-stream'] } },
];
// reply, renote and poll default to null (no filter), so both values are extras.
const tagFilters = ['reply', 'renote', 'poll'].flatMap(flag => [true, false].map(value => ({ label: `${flag}=${value}`, params: { [flag]: value } })));

// Reads of the dated notes, which the first of them seeds; the user id resolves on read.
const datedSpecs = ({ users, notes }) => {
	const dated = (label, viewers, window, extra) => ({
		endpoint: 'users/notes', label: `of dates${label}`, viewers, settle: true, prepare: () => late.dates(),
		get params() { return { userId: users[datesUser].id, ...window }; },
		order: { ties: row => row.createdAt }, ...extra,
	});
	const rowsAre = (body, names, sorted) => {
		const got = body.map(row => row.id);
		const want = names.map(name => notes[`${datesUser}/${name}`].id);
		return JSON.stringify(sorted ? got.sort() : got) === JSON.stringify(sorted ? want.sort() : want) ? [] : [`rows should be ${names.join(', ')}`];
	};
	return [
		// Without a date the list is in id order, newest posted first; the generated date cursors come from its rows.
		dated('', ['viewer', null], {}, { verify: body => rowsAre(body, datedNotes.map(([name]) => name).reverse(), false) }),
		// Each window is read whole: paging cursors inside a run of shared notes would be plan-dependent.
		...dateWindows.map(([label, window, names]) => dated(` ${label}`, [null], window, {
			paging: 'none', ...(window.limit && { fullLimit: null }), verify: body => rowsAre(body, names, true),
		})),
	];
};

const mentionReads = {
	dates: false, flags: { following: false }, settle: true, countQueries: false,
	extra: ['specified', 'followers'].map(visibility => ({ label: `visibility=${visibility}`, params: { visibility } })),
};

// Reads of the notes of seedTagged: tag conditions by label, and those read by the reader too.
const tagConditions = {
	'both of two tags': { query: [['mxtlmany', 'mxtlpair']] },
	'either of two tags': { query: [['mxtlsolo'], ['mxtlpair']] },
	'either of two tags, one among thousands': { query: [['mxtlsolo'], ['mxtlmany']] },
	'two tags or another': { query: [['mxtlmany', 'mxtlpair'], ['mxtlsolo']] },
	'repeated tags': { query: [['mxtlpair', 'mxtlpair'], ['mxtlpair']] },
	'uppercase tag': { tag: 'MXTLPAIR' },
	'uppercase query': { query: [['MXTLPAIR', 'MxtlMany']] },
	'tag and query': { tag: 'mxtlpair', query: [['mxtlsolo']] },
};
const shortTagConditions = {
	'fullwidth percent': [{ tag: 'mxtl\uFF05' }, ['other-percent']],
	'fullwidth percent query': [{ query: [['mxtl\uFF05']] }, ['other-percent']],
	'no note': [{ tag: 'mxtlnothing' }, []],
	'both of two tags without a common note': [{ query: [['mxtlsolo', 'mxtlmany']] }, []],
	// One tag with a rejected character empties the whole result.
	'rejected tag': [{ tag: 'mxtl%' }, []],
	'rejected query': [{ query: [['mxtlpair'], ['mxtlpair', 'it\'s']] }, []],
};
const taggedSpecs = ({ notes }) => {
	const tagged = { endpoint: 'notes/search-by-tag', dates: false, settle: true, prepare: () => late.tagged() };
	return [
		{ ...tagged, label: 'among thousands', params: { tag: 'mxtlmany' }, viewers: [null, mentionedUser], extra: tagFilters },
		...Object.entries(tagConditions).map(([label, params]) => ({ ...tagged, label: `of ${label}`, params, viewers: [null, mentionedUser] })),
		...Object.entries(shortTagConditions).map(([label, [params, names]]) => ({
			...tagged, label: `of ${label}`, params, viewers: [null], paging: 'none',
			verify: body => JSON.stringify(body.map(row => row.id)) === JSON.stringify(names.map(name => notes[`${taggedNotes}/${name}`].id)) ? [] : [`rows should be ${names.join(', ') || 'none'}`],
		})),
	];
};

const specs = ({ users, notes, channels, lists, antennas }) => [
	{ endpoint: 'notes/timeline', viewers: ['viewer', 'viewer2', 'stranger', 'lonely'], flags: timelineFlags },
	{ endpoint: 'notes/hybrid-timeline', viewers: ['viewer', 'viewer2', 'stranger', 'lonely'], flags: timelineFlags },
	...Object.entries(lists).map(([owner, list]) => ({ endpoint: 'notes/user-list-timeline', label: `of ${owner} list`, params: { listId: list.id }, viewers: [owner], flags: timelineFlags })),
	{ endpoint: 'notes/local-timeline', viewers: ['viewer', 'stranger', null], flags: { withFiles: false, excludeNsfw: false }, extra: fileTypes },
	{ endpoint: 'notes/global-timeline', viewers: ['viewer', 'stranger', null], flags: { withFiles: false } },
	{ endpoint: 'users/notes', label: 'of followee', params: { userId: users.followee.id }, viewers: ['viewer', 'stranger', null], flags: { includeReplies: true, includeMyRenotes: true, withFiles: false, excludeNsfw: false }, extra: fileTypes },
	...['stranger', 'muted', 'blocker', 'viewer', 'locked', 'suspended', 'remote'].map(target => ({ endpoint: 'users/notes', label: `of ${target}`, params: { userId: users[target].id }, viewers: ['viewer', 'stranger', null] })),
	...Object.entries(channels).map(([name, channel]) => ({ endpoint: 'channels/timeline', label: `of ${name} channel`, params: { channelId: channel.id }, viewers: ['viewer', 'stranger', null] })),
	// Nothing addresses lonely, so the read marks no note as read and its query count is recorded.
	{ endpoint: 'notes/mentions', viewers: ['lonely'], dates: false, verify: body => body.length === 0 ? [] : ['lonely should have no mentions'] },
	// Parameter validation takes any string here; a name that is no visibility fails in the database, with and without mentions.
	{ endpoint: 'notes/mentions', label: 'of an unknown visibility', params: { visibility: 'unknown' }, viewers: ['viewer', 'lonely'], status: 500, shape: true, paging: 'none', verify: body => body.error?.code === 'INTERNAL_ERROR' && body.error.info?.e?.code === 'QueryFailedError' ? [] : [`unexpected error ${JSON.stringify(body.error?.info?.e?.message)}`] },
	{ endpoint: 'notes/search-by-tag', label: 'of matrix', params: { tag: 'matrix' }, viewers: ['viewer', null], dates: false, flags: { withFiles: false }, extra: tagFilters },
	// Reads that mark notes as read go last so they cannot affect earlier cases. Their query counts are not
	// recorded: marking re-checks antennas through AntennaService's 5-minute block cache, which expires by the clock.
	...Object.entries(antennas).map(([name, antenna]) => ({ endpoint: 'antennas/notes', label: `of ${name} antenna`, params: { antennaId: antenna.id }, viewers: [name === 'viewer2' ? 'viewer2' : 'viewer'], settle: true, countQueries: false })),
	{ endpoint: 'notes/mentions', viewers: ['viewer'], ...mentionReads },
	// After the antenna and mention reads.
	...datedSpecs({ users, notes }),
	{ endpoint: 'notes/mentions', label: 'among thousands', viewers: [mentionedUser], ...mentionReads, prepare: () => late.mentions() },
	...taggedSpecs({ notes }),
];

// Lists that are expected to be too short for cursor cases. Anything else
// shorter than four rows fails, so a seed shape cannot silently stop paging.
const expectedShort = [
	// lonely follows nobody and has not posted; stranger follows nobody and posted one image.
	'notes/timeline as stranger withFiles=true',
	...['flags default', 'includeMyRenotes=false', 'includeRenotedMyNotes=false', 'includeLocalRenotes=false', 'withFiles=true', 'all false'].map(flags => `notes/timeline as lonely ${flags}`),
	// Blocking, locked, suspended and remote authors and the unfollowed channel show few notes.
	...['viewer', 'stranger', 'anonymous'].flatMap(viewer => [`users/notes of suspended as ${viewer} flags default`, `users/notes of remote as ${viewer} flags default`, `channels/timeline of unfollowed channel as ${viewer} flags default`]),
	// blocker blocks viewer; the notes domain gives blocker enough notes for the others.
	'users/notes of blocker as viewer flags default',
	'users/notes of locked as stranger flags default', 'users/notes of locked as anonymous flags default',
	// Few tagged notes are replies, renotes or polls; few mentions come from followed users or are followers-only.
	'notes/search-by-tag of matrix as viewer reply=true',
	...['viewer', 'anonymous'].flatMap(viewer => ['renote=true', 'poll=true'].map(flags => `notes/search-by-tag of matrix as ${viewer} ${flags}`)),
	...['anonymous', mentionedUser].flatMap(viewer => ['reply=true', 'renote=true', 'poll=true'].map(flags => `notes/search-by-tag among thousands as ${viewer} ${flags}`)),
	'notes/mentions as viewer following=true', 'notes/mentions as viewer visibility=followers',
	'notes/mentions as lonely flags default',
	...['following=true', 'visibility=specified', 'visibility=followers'].map(flags => `notes/mentions among thousands as ${mentionedUser} ${flags}`),
];

// Flag combinations that change no viewer's list, with the reason. Any other
// combination must change some viewer's list, or its filter is not exercised.
const expectedInert = [
	// The list owners never renote, and only viewer's list holds someone who renotes the owner.
	'notes/user-list-timeline of viewer list includeMyRenotes=false',
	...['includeMyRenotes=false', 'includeRenotedMyNotes=false'].map(flags => `notes/user-list-timeline of viewer2 list ${flags}`),
	// v12 applies excludeNsfw only together with fileType.
	'notes/local-timeline excludeNsfw=true', 'users/notes of followee excludeNsfw=true',
];

const mentionAliases = (...names) => names.map(name => `n:${mentionedUser}/${name}`);
const taggedAliases = (...names) => names.map(name => `n:${taggedNotes}/${name}`);

// Each seed shape must change what at least one viewer sees; otherwise the
// baseline would record an inert shape as coverage. Includes and excludes are
// paired on viewers that differ by the shape alone.
const expectations = [
	// Word mutes, plain and regular expression.
	['notes/timeline as viewer flags default', { excludes: ['n:followee/muted-word', 'n:followee/regex-muted'], includes: ['n:followee/public'] }],
	['notes/timeline as viewer2 flags default', { includes: ['n:followee/muted-word', 'n:followee/regex-muted'] }],
	// showTimelineReplies: replies to someone else show only for viewer2.
	['notes/timeline as viewer2 flags default', { includes: ['n:followee/reply-to-stranger', 'n:followee/self-reply'] }],
	['notes/timeline as viewer flags default', { excludes: ['n:followee/reply-to-stranger'], includes: ['n:followee/self-reply'] }],
	// Locked accounts: a pending request does not reveal followers-only notes.
	['notes/timeline as viewer2 flags default', { includes: ['n:locked/followers'] }],
	['notes/timeline as viewer flags default', { excludes: ['n:locked/followers'] }],
	['users/notes of locked as viewer flags default', { includes: ['n:locked/public'], excludes: ['n:locked/followers'] }],
	// Channels: viewer2 follows stranger but not the channel.
	['notes/timeline as viewer2 flags default', { includes: ['n:stranger/public'], excludes: ['n:stranger/channel-unfollowed', 'n:stranger/channel-followed-4'] }],
	['notes/timeline as viewer flags default', { includes: ['n:followee/channel-followed'], excludes: ['n:followee/channel-unfollowed'] }],
	// Mute, block and instance mute on the author, the replied author and the renoted author.
	['notes/timeline as viewer flags default', { excludes: ['n:followee/renote-muted', 'n:followee/renote-blocker', 'n:followee/renote-remote-b', 'n:remote-b/public'], includes: ['n:followee/renote-remote', 'n:remote/public'] }],
	['notes/timeline as viewer2 flags default', { includes: ['n:followee/renote-muted', 'n:followee/renote-remote-b', 'n:remote/public'] }],
	['users/notes of followee as viewer flags default', { excludes: ['n:followee/reply-to-muted', 'n:followee/renote-muted', 'n:followee/reply-to-remote-b'], includes: ['n:followee/self-reply'] }],
	['users/notes of followee as stranger flags default', { includes: ['n:followee/reply-to-muted', 'n:followee/renote-muted', 'n:followee/reply-to-remote-b'] }],
	['notes/global-timeline as viewer flags default', { excludes: ['n:remote-b/public'], includes: ['n:remote/public'] }],
	['notes/global-timeline as stranger flags default', { includes: ['n:remote-b/public'] }],
	['notes/hybrid-timeline as viewer flags default', { includes: ['n:remote/public'] }],
	// Renote flags drop pure renotes only.
	['notes/timeline as viewer includeMyRenotes=false', { excludes: ['n:viewer/renote-followee'], includes: ['n:viewer/quote-file-only'] }],
	['notes/timeline as viewer includeRenotedMyNotes=false', { excludes: ['n:followee/renote-viewer'], includes: ['n:followee/quote-viewer-poll-only'] }],
	['notes/timeline as viewer includeLocalRenotes=false', { excludes: ['n:followee/renote-stranger'], includes: ['n:followee/renote-remote'] }],
	// Attachments and the NSFW filter (sensitive file or content warning).
	['notes/local-timeline as stranger withFiles=true', { includes: ['n:followee/text-file', 'n:followee/sensitive', 'n:followee/image', 'n:followee/cw-image'] }],
	['notes/local-timeline as stranger fileType=image/png', { excludes: ['n:followee/text-file'], includes: ['n:followee/sensitive', 'n:followee/cw-image'] }],
	['notes/local-timeline as stranger fileType=image/png excludeNsfw', { excludes: ['n:followee/text-file', 'n:followee/sensitive', 'n:followee/cw-image'], includes: ['n:followee/image'] }],
	['notes/local-timeline as stranger fileType=image/png,application/octet-stream', { includes: ['n:followee/text-file', 'n:followee/image'] }],
	// Lists and antennas are told apart by their own id.
	['notes/user-list-timeline of viewer list as viewer flags default', { includes: ['n:followee/public', 'n:blocked/public', 'n:stranger/public'], excludes: ['n:mutual/public'] }],
	['notes/user-list-timeline of viewer2 list as viewer2 flags default', { includes: ['n:followee/public', 'n:mutual/public'], excludes: ['n:stranger/public'] }],
	// Antennas: keyword or author sources, filtered again for the reader on read.
	['antennas/notes of viewer antenna as viewer flags default', { includes: ['n:followee/public', 'n:stranger/public', 'n:remote/public', 'n:followee/muted-word', 'n:stranger/tagged-reply'], excludes: ['n:muted/public', 'n:blocker/public', 'n:remote-b/public', 'n:followee/reply-to-muted', 'n:followee/reply-to-blocker', 'n:followee/reply-to-remote-b', 'n:followee/specified-matrix'] }],
	['antennas/notes of retargeted antenna as viewer flags default', { includes: ['n:followee/image', 'n:stranger/image'], excludes: ['n:followee/public'] }],
	['antennas/notes of viewer2 antenna as viewer2 flags default', { includes: ['n:followee/public', 'n:followee/home', 'n:followee/followers', 'n:mutual/public'], excludes: ['n:stranger/public', 'n:followee/self-reply', 'n:mutual/followers'] }],
	// Thread mute hides the muted root and replies in muted threads from mentions; deleted notes are gone.
	['notes/mentions as viewer flags default', { includes: ['n:stranger/specified'], excludes: ['n:mutual/reply-in-muted-thread', 'n:mutual/muted-thread-root', 'n:stranger/deleted'] }],
	// Muting an author, or being blocked by one, hides their mentions; blocking an author does not.
	['notes/mentions as viewer flags default', { includes: ['n:blocked/specified'], excludes: ['n:muted/specified', 'n:muted/reply-to-viewer', 'n:blocker/specified'] }],
	['notes/mentions as viewer following=true', { includes: ['n:followee/specified'], excludes: ['n:stranger/specified'] }],
	[`notes/mentions among thousands as ${mentionedUser} flags default`, { includes: mentionAliases('friend-public', 'other-home', 'other-followers', 'other-specified', 'friend-specified', 'other-public'), excludes: mentionAliases('noisy-public', 'blocking-public', 'muted-thread', 'muted-thread-reply', 'noisy-specified', 'friend-quote-of-noisy') }],
	[`notes/mentions among thousands as ${mentionedUser} following=true`, { includes: mentionAliases('friend-public', 'friend-specified'), excludes: mentionAliases('other-public') }],
	['notes/mentions as viewer visibility=specified', { includes: ['n:stranger/specified'], excludes: ['n:stranger/mention-viewer-followers'] }],
	// v12 keeps showing notes of accounts suspended after posting.
	['notes/timeline as viewer flags default', { includes: ['n:suspended/public'] }],
	['notes/local-timeline as anonymous flags default', { includes: ['n:suspended/public'] }],
	// Tag search filters.
	['notes/search-by-tag of matrix as viewer reply=true', { includes: ['n:stranger/tagged-reply'], excludes: ['n:followee/public'] }],
	['notes/search-by-tag of matrix as viewer renote=true', { includes: ['n:mutual/tagged-quote'], excludes: ['n:followee/public'] }],
	['notes/search-by-tag of matrix as viewer poll=true', { includes: ['n:mutual/poll'] }],
	['notes/search-by-tag of matrix as viewer reply=false', { includes: ['n:followee/public'], excludes: ['n:stranger/tagged-reply'] }],
	// Mutes and blocks apply to the author and to the author of the quoted note, for a signed-in reader only.
	['notes/search-by-tag among thousands as anonymous flags default', { includes: taggedAliases('noisy-public', 'blocking-public', 'friend-quote-of-noisy', 'other-home'), excludes: taggedAliases('other-followers', 'other-pair') }],
	[`notes/search-by-tag among thousands as ${mentionedUser} flags default`, { includes: taggedAliases('friend-public', 'other-home', 'other-quote'), excludes: taggedAliases('noisy-public', 'blocking-public', 'friend-quote-of-noisy', 'other-followers') }],
	// Inner tags are combined with AND and the groups with OR.
	['notes/search-by-tag of both of two tags as anonymous flags default', { includes: taggedAliases('noisy-public', 'friend-public', 'other-quote'), excludes: taggedAliases('blocking-public', 'other-pair', 'friend-solo') }],
	['notes/search-by-tag of either of two tags as anonymous flags default', { includes: taggedAliases('friend-solo', 'other-pair', 'friend-public'), excludes: taggedAliases('blocking-public') }],
	['notes/search-by-tag of either of two tags, one among thousands as anonymous flags default', { includes: taggedAliases('friend-solo', 'blocking-public'), excludes: taggedAliases('other-pair') }],
	['notes/search-by-tag of two tags or another as anonymous flags default', { includes: taggedAliases('friend-solo', 'other-quote'), excludes: taggedAliases('other-pair', 'blocking-public') }],
	['notes/search-by-tag of tag and query as anonymous flags default', { includes: taggedAliases('other-pair'), excludes: taggedAliases('friend-solo') }],
];

export default { name: 'timelines', seed, specs, expectedShort, expectedInert, expectations };
