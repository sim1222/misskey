/**
 * User content outside notes: channels, clips, pages, gallery posts, hashtags
 * and antenna definitions.
 *
 * Excluded:
 * - page-push: not a read. It returns 204 and only publishes a stream event to
 *   the page owner, which belongs to the streaming gate.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { root } from '../harness.mjs';
import { fixtureQueues, remoteActor } from '../remote-actor.mjs';

const remoteHost = 'remote-c.example.invalid';
// Tags of the remote note with non-ASCII tags: halfwidth katakana, fullwidth latin,
// a dotted capital I, a sharp s and CJK. Hashtag rows store their NFKC-lowercased names.
const intlTags = ['\uFF90\uFF7D\uFF77\uFF70', '\uFF2D\uFF29\uFF33\uFF33\uFF2B\uFF25\uFF39\u5168\u89D2', '\u0130stanbul', 'Stra\u00DFe', '日本語タグ'];
const intlNames = ['ミスキー', 'misskey\u5168\u89D2', 'i\u0307stanbul', 'stra\u00DFe', '日本語タグ'];
// Admin posts filler notes in this channel order, so that lastNotedAt order
// differs from creation order; follower posts in filler-7 last.
const fillerPostOrder = [5, 2, 8, 1, 9, 3, 7, 4, 6];
const antennaDefaults = { excludeKeywords: [], users: [], caseSensitive: false, withReplies: false, withFile: false, notify: false };

async function seed(f, o, { users, notes, files, tools: { call, post, upload } }) {
	const { admin, viewer, viewer2, follower, followee, mutual, stranger, blocker, lonely } = users;
	const content = { channels: {}, followingIds: {}, clips: {}, pages: {}, gallery: {}, antennas: {} };
	const alias = (entity, label) => { o.alias(entity.id, label); return entity; };

	// A remote account of this domain's own, so that remote hashtag counters,
	// remote-only filters and origin=remote have rows. It copies viewer2, who is
	// never tagged and never posts, so its createdAt ties with no tagged user.
	const [inbox] = fixtureQueues(f, ['inbox']);
	try {
		const remote = await remoteActor(f, { id: 'mxcontent01', instanceId: 'mxcontent02', username: 'mxcontentremote', host: remoteHost, template: viewer2.id, inbox });
		o.alias(remote.id, 'u:content:remote');
		o.alias('mxcontent02', 'i:content:remote-c');
		const hashtag = name => ({ type: 'Hashtag', name: `#${name}`, href: `https://${remoteHost}/tags/${name}` });
		// Followers in `to` and Public in `cc` make a home note, which still registers its tags.
		const object = { id: `https://${remoteHost}/notes/home-tagged`, type: 'Note', attributedTo: remote.uri, to: [`${remote.uri}/followers`], cc: ['https://www.w3.org/ns/activitystreams#Public'], content: '<p>remote tagged #mxthree #mxremote</p>', published: new Date(Date.now() - 5).toISOString(), attachment: [], tag: ['mxthree', 'mxremote'].map(hashtag) };
		await remote.post({ '@context': 'https://www.w3.org/ns/activitystreams', id: `https://${remoteHost}/activities/create-home-tagged`, type: 'Create', actor: remote.uri, object });
		await f.idle();
		const { rows: [row] } = await f.db.query('SELECT id FROM note WHERE uri = $1', [object.id]);
		assert.ok(row, 'content remote note stored');
		o.alias(row.id, 'n:content:remote/home-tagged');
		// A second home note, so that its tags stay off the local, global and hybrid timelines.
		const intl = { ...object, id: `https://${remoteHost}/notes/home-tagged-intl`, content: `<p>remote intl ${intlTags.map(tag => `#${tag}`).join(' ')}</p>`, published: new Date(Date.now() - 5).toISOString(), tag: intlTags.map(hashtag) };
		await remote.post({ '@context': 'https://www.w3.org/ns/activitystreams', id: `https://${remoteHost}/activities/create-home-tagged-intl`, type: 'Create', actor: remote.uri, object: intl });
		await f.idle();
		const { rows: [intlRow] } = await f.db.query('SELECT id FROM note WHERE uri = $1', [intl.id]);
		assert.ok(intlRow, 'content remote intl note stored');
		o.alias(intlRow.id, 'n:content:remote/home-tagged-intl');
		// Profile tags of a remote account arrive through a Person update.
		// v12 throws after the profile update when a Person has no shared inbox, so send one as real servers do.
		const person = { id: remote.uri, type: 'Person', inbox: `https://${remoteHost}/inbox`, endpoints: { sharedInbox: `https://${remoteHost}/inbox` }, preferredUsername: 'mxcontentremote', tag: ['mxprofile', 'mxremoteprofile'].map(hashtag) };
		await remote.post({ '@context': 'https://www.w3.org/ns/activitystreams', id: `https://${remoteHost}/activities/update-profile`, type: 'Update', actor: remote.uri, object: person });
		await f.idle();
		// Outside hashtags/users' 5-day state=alive window, but not NULL like lonely's.
		await f.db.query(`UPDATE "user" SET "updatedAt" = now() - interval '6 days' WHERE id = $1`, [remote.id]);
	} finally { await inbox.close(); }

	// Profile hashtags. follower's second update replaces #mxstale, whose row stays
	// with zero attached users. lonely must never post: its updatedAt stays NULL,
	// which drives state=alive.
	for (const [user, description] of [[followee, 'followee profile #mxprofile #mxshared'], [mutual, '#mxprofile'], [stranger, '#MxProfile'], [blocker, '#mxprofile'], [lonely, '#mxprofile'], [follower, '#mxstale'], [follower, '#mxfresh']]) {
		await call('i/update', { description }, user);
	}

	// Antennas of follower, so that no reader of the timelines domain gets new
	// antennas. Only the notify antenna collects (the filler notes below).
	content.list = alias(await call('users/lists/create', { name: 'matrix list follower' }, follower), 'l:content:follower');
	await call('users/lists/push', { listId: content.list.id, userId: followee.id }, follower);
	content.group = alias(await call('users/groups/create', { name: 'matrix group follower' }, follower), 'grp:content:follower');
	for (const [name, params] of [
		['notify', { src: 'all', keywords: [['filler']], notify: true }],
		['list', { src: 'list', userListId: content.list.id, keywords: [['mxnever']], excludeKeywords: [['mxexclude']], caseSensitive: true, withFile: true, notify: true }],
		['group', { src: 'group', userGroupId: content.group.id, keywords: [['mxnever']] }],
		['home', { src: 'home', keywords: [['mxnever']], withReplies: true }],
		['users', { src: 'users', users: ['mxfollowee', 'mxremote@remote-a.example.invalid'], keywords: [['mxnever']] }],
	]) {
		content.antennas[name] = alias(await call('antennas/create', { name: `matrix antenna follower ${name}`, ...antennaDefaults, ...params }, follower), `a:content:follower/${name}`);
	}

	// Channels. Every channel exists before follower's first follow, so channel-id
	// cursors on channels/followed compare below every following id.
	content.channels['viewer/empty'] = alias(await call('channels/create', { name: 'matrix viewer empty', description: 'empty channel', bannerId: files['viewer/image'].id }, viewer), 'c:content:viewer/empty');
	for (let n = 1; n <= 9; n++) content.channels[`filler-${n}`] = alias(await call('channels/create', { name: `matrix filler ${n}` }, admin), `c:content:filler-${n}`);
	const follow = name => call('channels/follow', { channelId: content.channels[name].id }, follower);
	for (const n of [3, 1, 4, 2]) await follow(`filler-${n}`);
	// Texts avoid 'matrix' and 'image', the keywords of the base antennas.
	for (const n of fillerPostOrder) {
		await post(`content:admin/filler-${n}`, admin, { text: n === 6 ? 'filler six #mxtwo #mxthree #mxshared' : `filler ${n}`, channelId: content.channels[`filler-${n}`].id });
	}
	await post('content:follower/filler-7', follower, { text: 'filler seven #mxtwo #mxthree', channelId: content.channels['filler-7'].id });
	// Followed after its notes: following without unread notes.
	await follow('filler-5');
	await follow('viewer/empty');
	const { rows: followings } = await f.db.query('SELECT id, "followeeId" FROM channel_following WHERE "followerId" = $1', [follower.id]);
	for (const [name, channel] of Object.entries(content.channels)) content.followingIds[name] = followings.find(row => row.followeeId === channel.id)?.id;
	const { rows: [noted] } = await f.db.query('SELECT count("lastNotedAt")::int AS total, count(DISTINCT "lastNotedAt")::int AS "distinctCount" FROM channel');
	assert.equal(noted.distinctCount, noted.total, 'channel lastNotedAt values must be distinct for a unique featured order');
	// Followers-only notes register no hashtag.
	await post('content:follower/followers-tagged', follower, { text: 'followers only #mxfollowersonly', visibility: 'followers' });

	// Gallery posts and likes; a like that is taken back leaves the count at 0.
	// Other domains' posts have at most 2 likes. Ten posts with 4 likes fill
	// popular's take(10) and cut followee/image (3); featured's 3-day window drops
	// stranger/old, so followee/image is its tenth row and everything below is cut.
	// Extra likers are never i/gallery/likes readers, extra owners never i/gallery/posts readers.
	const png = await readFile(resolve(root, 'packages/backend/test/resources/with-alpha.png'));
	await upload('content:blocker/image', blocker, png, 'image/png', 'blocker.png');
	const top = ['stranger/old', 'stranger/top-1', 'stranger/top-2', 'stranger/top-3', 'mutual/top-1', 'mutual/top-2', 'mutual/top-3', 'mutual/top-4'];
	for (const [name, owner, params] of [
		['followee/image', followee, { title: 'followee image', description: 'gallery description', fileIds: [files['followee/image'].id] }],
		['followee/sensitive', followee, { title: 'followee sensitive', fileIds: [files['followee/sensitive'].id, files['followee/image'].id], isSensitive: true }],
		['stranger/image', stranger, { title: 'stranger image', fileIds: [files['stranger/image'].id] }],
		['mutual/image', mutual, { title: 'mutual image', fileIds: [files['mutual/image'].id] }],
		['viewer/image', viewer, { title: 'viewer image', fileIds: [files['viewer/image'].id] }],
		['blocker/image', blocker, { title: 'blocker image', fileIds: [files['content:blocker/image'].id] }],
		...top.map(name => [name, users[name.split('/')[0]], { title: name, fileIds: [files[`${name.split('/')[0]}/image`].id] }]),
	]) {
		content.gallery[name] = alias(await call('gallery/posts/create', params, owner), `gp:content:${name}`);
	}
	const extraLikers = [follower, lonely, users.locked, users.blocked];
	for (const [name, likers] of [
		['followee/image', [viewer, stranger, mutual]], ['stranger/image', [viewer, mutual, follower, lonely]], ['mutual/image', [viewer, followee, follower, lonely]],
		['viewer/image', [mutual]], ['followee/sensitive', [stranger]], ...top.map(name => [name, extraLikers]),
	]) {
		for (const liker of likers) await call('gallery/posts/like', { postId: content.gallery[name].id }, liker);
	}
	await call('gallery/posts/unlike', { postId: content.gallery['followee/sensitive'].id }, stranger);
	await f.db.query(`UPDATE gallery_post SET "createdAt" = now() - interval '4 days' WHERE id = $1`, [content.gallery['stranger/old'].id]);

	// Pages. Block and variable ids carry a hyphen so they never look like entity ids.
	const blank = { content: [], variables: [], script: '' };
	for (const [name, owner, params] of [
		['viewer/main', viewer, {
			title: 'viewer main', name: 'main', summary: 'matrix summary', script: 'mx script', eyeCatchingImageId: files['viewer/image'].id, font: 'serif', alignCenter: true, hideTitleWhenPinned: true,
			// The other owner's image is dropped from attachedFiles; the nested duplicate is kept.
			content: [
				{ id: 'mx-text', type: 'text', text: 'hello' },
				{ id: 'mx-img-own', type: 'image', fileId: files['viewer/image'].id },
				{ id: 'mx-img-other', type: 'image', fileId: files['followee/image'].id },
				{ id: 'mx-section', type: 'section', title: 'nested', children: [{ id: 'mx-img-nested', type: 'image', fileId: files['viewer/image'].id }] },
			],
			variables: [{ id: 'mx-var', name: 'greeting', type: 'text', value: 'hi' }],
		}],
		['followee/plain', followee, { title: 'followee plain', name: 'plain', ...blank }],
		['stranger/page', stranger, { title: 'stranger page', name: 'page', ...blank }],
		['mutual/page', mutual, { title: 'mutual page', name: 'page', ...blank }],
		['viewer/legacy', viewer, { title: 'legacy', name: 'legacy', ...blank }],
	]) {
		content.pages[name] = alias(await call('pages/create', params, owner), `pg:content:${name}`);
	}
	// pages/update stores content without packing it, so the legacy input blocks
	// are migrated by the first read (an un-awaited UPDATE). Never like this page.
	await call('pages/update', {
		pageId: content.pages['viewer/legacy'].id, title: 'legacy', name: 'legacy', variables: [], script: '',
		content: [
			{ id: 'mx-input-text', type: 'input', inputType: 'text', name: 't' },
			{ id: 'mx-input-number', type: 'input', inputType: 'number', default: '42' },
			{ id: 'mx-legacy-section', type: 'section', children: [{ id: 'mx-input-nested', type: 'input', inputType: 'text' }] },
		],
	}, viewer);
	for (const [name, likers] of [['followee/plain', [viewer, stranger, mutual]], ['viewer/main', [mutual, followee]], ['stranger/page', [viewer, followee]], ['mutual/page', [viewer]]]) {
		for (const liker of likers) await call('pages/like', { pageId: content.pages[name].id }, liker);
	}
	await call('pages/unlike', { pageId: content.pages['mutual/page'].id }, viewer);

	// Clips. clips/add-note does not check visibility, so the public clip holds
	// notes that each reader's filters remove differently. Clip order differs
	// from note-id order, and one clipped note is deleted afterwards.
	content.clips['viewer/public'] = alias(await call('clips/create', { name: 'matrix viewer public', isPublic: true, description: 'public clip' }, viewer), 'cl:content:viewer/public');
	content.clips['viewer/private'] = alias(await call('clips/create', { name: 'matrix viewer private' }, viewer), 'cl:content:viewer/private');
	content.clips['viewer2/public'] = alias(await call('clips/create', { name: 'matrix viewer2 public', isPublic: true }, viewer2), 'cl:content:viewer2/public');
	await call('clips/add-note', { clipId: content.clips['viewer2/public'].id, noteId: notes['followee/public'].id }, viewer2);
	const deleted = await post('content:stranger/clipped-deleted', stranger, { text: 'clipped then deleted' });
	for (const [clip, labels] of [
		['viewer/public', ['followee/public', 'remote-b/public', 'muted/public', 'blocker/public', 'followee/reply-to-muted', 'followee/renote-blocker', 'followee/followers', 'locked/followers', 'stranger/specified', 'viewer/specified', 'stranger/mention-viewer-followers', 'blocked/public', 'followee/muted-word', 'mutual/muted-thread-root', 'suspended/public', 'remote/public', 'content:stranger/clipped-deleted']],
		['viewer/private', ['followee/public', 'mutual/public', 'stranger/public', 'followee/home', 'mutual/followers']],
	]) {
		for (const label of labels) await call('clips/add-note', { clipId: content.clips[clip].id, noteId: notes[label].id }, viewer);
	}
	await call('notes/delete', { noteId: deleted.id }, stranger);

	return { content };
}

/** Problems for fields of `object` that differ from `expected` (undefined: the key is absent). */
const mismatches = (object, expected, label) => Object.entries(expected)
	.filter(([key, value]) => JSON.stringify(object?.[key]) !== JSON.stringify(value))
	.map(([key, value]) => `${label}.${key} is ${JSON.stringify(object?.[key])}, expected ${JSON.stringify(value)}`);
/** The same check on the row with `id` of a list response. */
const rowMismatches = (rows, id, expected, label) => {
	const row = rows.find(r => r.id === id);
	return row ? mismatches(row, expected, label) : [`no row ${label}`];
};
/** Problems for names missing from or unexpectedly present in a list of names. */
const presence = (names, { includes = [], excludes = [] }) => [
	...includes.filter(name => !names.includes(name)).map(name => `should include ${name}`),
	...excludes.filter(name => names.includes(name)).map(name => `should exclude ${name}`),
];

const hashtagSorts = ['mentionedUsers', 'mentionedLocalUsers', 'mentionedRemoteUsers', 'attachedUsers', 'attachedLocalUsers', 'attachedRemoteUsers'].flatMap(column => ['+', '-'].map(direction => ({ sort: `${direction}${column}`, column: `${column}Count` })));
const hashtagFlags = { attachedToUserOnly: false, attachedToLocalUserOnly: false, attachedToRemoteUserOnly: false };
const hashtagListChecks = {
	'flags default': { includes: ['matrix', 'mxtwo', 'mxthree', 'mxremote', 'mxprofile', 'mxstale', 'mxfresh'], excludes: ['mxfollowersonly'] },
	'attachedToUserOnly=true': { includes: ['mxprofile', 'mxshared', 'mxfresh', 'mxremoteprofile'], excludes: ['matrix', 'mxtwo', 'mxthree', 'mxremote', 'mxstale'] },
	'attachedToLocalUserOnly=true': { includes: ['mxprofile', 'mxshared', 'mxfresh'], excludes: ['matrix', 'mxremoteprofile'] },
	'attachedToRemoteUserOnly=true': { includes: ['mxprofile', 'mxremoteprofile'], excludes: ['mxshared', 'matrix'] },
	'all true': { includes: ['mxprofile'], excludes: ['mxshared', 'mxremoteprofile'] },
};
// Remote counters are non-zero only for this domain's remote tags, so they lead the descending sorts.
const hashtagLeaders = { '+mentionedRemoteUsers': ['mxremote', 'mxthree', ...intlNames], '+attachedRemoteUsers': ['mxprofile', 'mxremoteprofile'] };
const hashtagCounts = {
	matrix: { attachedUsersCount: 0 },
	MxProfile: { tag: 'mxprofile', attachedUsersCount: 6, attachedLocalUsersCount: 5, attachedRemoteUsersCount: 1 },
	// i/update decrements the replaced tag; its row stays with zero attached users.
	mxstale: { attachedUsersCount: 0, attachedLocalUsersCount: 0 },
	mxthree: { mentionedUsersCount: 3, mentionedLocalUsersCount: 2, mentionedRemoteUsersCount: 1 },
	mxshared: { mentionedUsersCount: 1, attachedUsersCount: 1 },
	mxremote: { mentionedUsersCount: 1, mentionedLocalUsersCount: 0, mentionedRemoteUsersCount: 1 },
};
const hashtagSearches = {
	mx: { includes: ['mxtwo', 'mxthree', 'mxprofile', 'mxremote', 'mxstale', 'mxremoteprofile'], excludes: ['matrix', 'mxfollowersonly'] },
	// The query is lowercased.
	MX: { includes: ['mxtwo', 'mxprofile'], excludes: ['matrix'] },
	mxt: { includes: ['mxtwo', 'mxthree'], excludes: ['mxprofile'] },
	// LIKE wildcards in the query are not escaped.
	m_trix: { includes: ['matrix'], excludes: ['mxtwo'] },
	'%': { label: 'percent', includes: ['matrix', 'mxtwo', ...intlNames] },
	mxnomatch: { excludes: ['mxtwo'] },
	'ミス': { label: 'katakana prefix', includes: ['ミスキー'] },
	// The query is lowercased only, not NFKC-normalized.
	'\uFF90\uFF7D': { label: 'halfwidth katakana prefix', excludes: ['ミスキー'] },
	'\u0131': { label: 'dotless i', excludes: ['i\u0307stanbul'] },
};
// hashtags/show normalizes the tag before an exact match: [label, tag, stored name or null for 400].
const intlHashtagShows = [
	['halfwidth katakana', '\uFF90\uFF7D\uFF77\uFF70', 'ミスキー'],
	['katakana', 'ミスキー', 'ミスキー'],
	['fullwidth latin', '\uFF2D\uFF29\uFF33\uFF33\uFF2B\uFF25\uFF39\u5168\u89D2', 'misskey\u5168\u89D2'],
	['lowercase latin', 'misskey\u5168\u89D2', 'misskey\u5168\u89D2'],
	['dotted capital I', '\u0130stanbul', 'i\u0307stanbul'],
	['plain istanbul', 'istanbul', null],
	['i with combining dot', 'i\u0307stanbul', 'i\u0307stanbul'],
	['sharp s', 'Stra\u00DFe', 'stra\u00DFe'],
	['uppercase SS', 'STRASSE', null],
	['kanji and katakana', '日本語タグ', '日本語タグ'],
];
// notes/search-by-tag of the remote intl note, by tag and by query: [label, tag].
const intlTagSearches = [['halfwidth katakana', '\uFF90\uFF7D\uFF77\uFF70'], ['katakana', 'ミスキー'], ['uppercase dotted I', '\u0130STANBUL']];

const specs = ({ notes, files, channels, antennas, content }) => {
	const c = name => content.channels[name].id;
	const missing = notes['followee/public'].id;
	const viewerImageUrl = files['viewer/image'].url;
	const followingCursors = [['untilId', 'filler-4'], ['sinceId', 'filler-1']].map(([cursor, name]) => ({ label: `${cursor}=following of ${name}`, params: { [cursor]: content.followingIds[name] } }));
	const byLikes = { ties: row => row.likedCount };
	const byFollowers = { ties: row => row.followersCount };
	const single = { fullLimit: null, paging: 'none' };
	const pageFields = (expected, label) => body => mismatches(body, expected, label);
	const isLiked = (liked, label) => (body, { viewer }) => mismatches(body, { isLiked: viewer === null ? undefined : liked.includes(viewer) }, label);
	return [
		// Channels: the 10 newest by lastNotedAt (c:unfollowed is cut), followings and owned channels.
		{
			endpoint: 'channels/featured', viewers: [null, 'follower', 'stranger'], fullLimit: null, paging: 'none',
			verify: (rows, { viewer }) => viewer === null ? rows.filter(row => 'isFollowing' in row).map(row => `${row.name} has isFollowing`)
				: viewer === 'stranger' ? rows.filter(row => row.isFollowing || row.hasUnreadNote).map(row => `${row.name} is followed or unread`)
				: [...rowMismatches(rows, c('filler-3'), { isFollowing: true, hasUnreadNote: true }, 'filler-3'), ...rowMismatches(rows, c('filler-5'), { isFollowing: true, hasUnreadNote: false }, 'filler-5'), ...rowMismatches(rows, c('filler-7'), { isFollowing: false, hasUnreadNote: false }, 'filler-7')],
		},
		// Cursors compare channel_following ids, but rows carry channel ids (v12).
		{
			endpoint: 'channels/followed', viewers: ['follower', 'viewer', 'stranger'], dates: false, extra: followingCursors,
			verify: (rows, { viewer, flags }) => flags !== 'flags default' ? []
				: viewer === 'follower' ? [...rowMismatches(rows, c('filler-3'), { hasUnreadNote: true }, 'filler-3'), ...rowMismatches(rows, c('filler-5'), { hasUnreadNote: false }, 'filler-5'), ...rowMismatches(rows, c('viewer/empty'), { hasUnreadNote: false, isFollowing: true }, 'viewer/empty')]
				: viewer === 'viewer' ? rowMismatches(rows, channels.followed.id, { isFollowing: true, hasUnreadNote: true }, 'followed') : [],
		},
		{ endpoint: 'channels/followed', viewers: [null], status: 401, ...single },
		{
			endpoint: 'channels/owned', viewers: ['admin', 'viewer', 'followee', 'stranger'], dates: false,
			verify: (rows, { viewer }) => viewer === 'viewer' ? rowMismatches(rows, c('viewer/empty'), { bannerUrl: viewerImageUrl, lastNotedAt: null }, 'viewer/empty') : [],
		},
		{ endpoint: 'channels/owned', viewers: [null], status: 401, ...single },
		{
			endpoint: 'channels/show', label: 'of followed channel', params: { channelId: channels.followed.id }, viewers: ['viewer', 'viewer2', null], ...single,
			verify: (body, { viewer }) => mismatches(body, viewer === 'viewer' ? { isFollowing: true, hasUnreadNote: true } : viewer === 'viewer2' ? { isFollowing: false, hasUnreadNote: false } : { isFollowing: undefined, hasUnreadNote: undefined }, 'followed'),
		},
		{
			endpoint: 'channels/show', label: 'of viewer empty channel', params: { channelId: c('viewer/empty') }, viewers: ['viewer', null], ...single,
			verify: body => mismatches(body, { lastNotedAt: null, bannerUrl: viewerImageUrl, notesCount: 0 }, 'viewer/empty'),
		},
		{ endpoint: 'channels/show', label: 'of filler-5 channel', params: { channelId: c('filler-5') }, viewers: ['follower'], ...single, verify: body => mismatches(body, { isFollowing: true, hasUnreadNote: false }, 'filler-5') },
		{ endpoint: 'channels/show', label: 'of missing channel', params: { channelId: missing }, viewers: [null], status: 400, ...single },

		// Clips: no ORDER BY on the list; private clips are visible to their owner only.
		{ endpoint: 'clips/list', viewers: ['viewer', 'viewer2', 'stranger'], order: 'unordered', ...single },
		{ endpoint: 'clips/list', viewers: [null], status: 401, ...single },
		// Visibility, mute and block filters apply only when signed in; anonymous readers get every clipped note.
		{ endpoint: 'clips/notes', label: 'of viewer public clip', params: { clipId: content.clips['viewer/public'].id }, viewers: ['viewer', 'viewer2', 'stranger', 'lonely', null], dates: false },
		{ endpoint: 'clips/notes', label: 'of viewer private clip', params: { clipId: content.clips['viewer/private'].id }, viewers: ['viewer'], dates: false },
		{ endpoint: 'clips/notes', label: 'of viewer private clip', params: { clipId: content.clips['viewer/private'].id }, viewers: ['stranger', null], status: 400, ...single },
		{ endpoint: 'clips/show', label: 'of viewer public clip', params: { clipId: content.clips['viewer/public'].id }, viewers: ['viewer', 'stranger', null], ...single, verify: body => mismatches(body, { isPublic: true, description: 'public clip' }, 'public clip') },
		{ endpoint: 'clips/show', label: 'of viewer private clip', params: { clipId: content.clips['viewer/private'].id }, viewers: ['viewer'], ...single, verify: body => mismatches(body, { isPublic: false, description: null }, 'private clip') },
		{ endpoint: 'clips/show', label: 'of viewer private clip', params: { clipId: content.clips['viewer/private'].id }, viewers: ['stranger', null], status: 400, ...single },
		{ endpoint: 'clips/show', label: 'of missing clip', params: { clipId: missing }, viewers: [null], status: 400, ...single },

		// Pages: no visibility check; lookup by name needs a local author and the exact name.
		{
			endpoint: 'pages/show', label: 'of viewer main page', params: { pageId: content.pages['viewer/main'].id }, viewers: ['viewer', 'mutual', 'stranger', null], ...single,
			verify: (body, context) => [
				...isLiked(['mutual'], 'main')(body, context),
				...mismatches({ attachedFileIds: body.attachedFiles?.map(file => file.id) }, { attachedFileIds: [files['viewer/image'].id, files['viewer/image'].id] }, 'main'),
			],
		},
		...[
			['of viewer main page by name', { name: 'main', username: 'mxviewer' }, 'viewer/main'],
			['by uppercase username', { name: 'main', username: 'MXVIEWER' }, 'viewer/main'],
			// Two pages share this name; the author decides.
			['of stranger page by name', { name: 'page', username: 'mxstranger' }, 'stranger/page'],
		].map(([label, params, page]) => ({ endpoint: 'pages/show', label, params, viewers: [null], ...single, verify: pageFields({ id: content.pages[page].id }, page) })),
		...[
			['by wrong-case name', { name: 'Main', username: 'mxviewer' }],
			['by remote username', { name: 'main', username: 'mxremote' }],
			['of missing page', { pageId: missing }],
		].map(([label, params]) => ({ endpoint: 'pages/show', label, params, viewers: [null], status: 400, ...single })),
		// The first read migrates legacy input blocks with an un-awaited UPDATE.
		{
			endpoint: 'pages/show', label: 'of viewer legacy page', params: { pageId: content.pages['viewer/legacy'].id }, viewers: ['viewer', null], settle: true, ...single,
			verify: body => [
				...mismatches(body.content?.[0], { type: 'textInput' }, 'legacy[0]'),
				...mismatches(body.content?.[1], { type: 'numberInput', default: 42 }, 'legacy[1]'),
				...mismatches(body.content?.[2]?.children?.[0], { type: 'textInput' }, 'legacy[2][0]'),
			],
		},
		// take(10) is not reached: ten liked pages would cut inside a likedCount tie.
		{ endpoint: 'pages/featured', viewers: [null, 'viewer', 'stranger', 'mutual'], order: byLikes, ...single, verify: rows => rows.length < 10 ? [] : [`${rows.length} liked pages reach take(10)`] },

		// Gallery: no block, mute or suspended filter anywhere.
		{ endpoint: 'gallery/featured', viewers: [null, 'viewer', 'stranger'], order: byLikes, ...single },
		{ endpoint: 'gallery/popular', viewers: [null, 'viewer', 'stranger'], order: byLikes, ...single },
		// gallery/posts lists every domain's posts: popular's and featured's take(10) must fall between distinct likedCounts.
		{
			endpoint: 'gallery/posts', viewers: [null, 'viewer', 'stranger'], dates: false,
			verify: (rows, { viewer }) => {
				const tied = posts => {
					const counts = posts.filter(post => post.likedCount > 0).map(post => post.likedCount).sort((a, b) => b - a);
					return counts.length > 10 && counts[9] === counts[10];
				};
				const recent = rows.filter(post => Date.parse(post.createdAt) > Date.now() - 3 * 24 * 60 * 60 * 1000);
				return viewer !== null ? [] : [...(tied(rows) ? ['gallery/popular cuts inside a likedCount tie'] : []), ...(tied(recent) ? ['gallery/featured cuts inside a likedCount tie'] : [])];
			},
		},
		{ endpoint: 'gallery/posts/show', label: 'of followee image post', params: { postId: content.gallery['followee/image'].id }, viewers: ['viewer'], ...single, verify: isLiked(['viewer'], 'followee/image') },
		{
			endpoint: 'gallery/posts/show', label: 'of followee sensitive post', params: { postId: content.gallery['followee/sensitive'].id }, viewers: ['viewer', 'stranger', null], ...single,
			verify: (body, context) => [...isLiked([], 'followee/sensitive')(body, context), ...mismatches(body, { isSensitive: true, fileIds: [files['followee/sensitive'].id, files['followee/image'].id] }, 'followee/sensitive')],
		},
		{ endpoint: 'gallery/posts/show', label: 'of missing post', params: { postId: missing }, viewers: [null], status: 400, ...single },

		// Hashtags: counters are global and sorts have no tiebreaker. Rows carry no id.
		// limit=100 replaces the default 10, which a few more tags in any domain would cut inside a tie.
		...hashtagSorts.map(({ sort, column }) => ({
			endpoint: 'hashtags/list', label: `sorted ${sort}`, params: { sort, limit: 100 }, viewers: [null], fullLimit: null, paging: 'none',
			order: { ties: row => row[column] }, ...(sort === '+mentionedUsers' ? { flags: hashtagFlags } : {}),
			// The leaders are the only non-zero rows, so a limit of their count cuts at a key boundary.
			...(hashtagLeaders[sort] ? { extra: [{ label: `limit=${hashtagLeaders[sort].length}`, params: { limit: hashtagLeaders[sort].length } }] } : {}),
			verify: (rows, { flags }) => {
				const leaders = hashtagLeaders[sort];
				const cut = leaders?.length;
				const leading = leaders && JSON.stringify(rows.slice(0, cut).map(row => row.tag).sort()) !== JSON.stringify([...leaders].sort()) ? [`should start with ${leaders}`] : [];
				if (leaders && flags === `limit=${cut}`) return [...leading, ...(rows.length === cut ? [] : [`limit=${cut} returned ${rows.length} rows`])];
				return [
					...presence(rows.map(row => row.tag), sort === '+mentionedUsers' ? hashtagListChecks[flags] ?? {} : hashtagListChecks['flags default']),
					...leading,
					...(leaders && rows.length > cut && rows[cut][column] >= rows[cut - 1][column] ? [`limit=${cut} would cut inside a tie`] : []),
				];
			},
		})),
		// ORDER BY tag.count resolves to count(tag) = 1 per row, so the order is undefined
		// and only limit=100 (or an offset past the end) is recorded row by row.
		...Object.entries(hashtagSearches).map(([query, check]) => ({
			endpoint: 'hashtags/search', label: `of ${check.label ?? query}`, params: { query, limit: 100 }, viewers: [null], fullLimit: null, paging: 'none', order: 'unordered',
			...(query === 'mx' ? { extra: [{ label: 'offset=100', params: { offset: 100 } }] } : {}),
			verify: (rows, { flags }) => flags === 'flags default' ? presence(rows, check) : [],
		})),
		// A limit that cuts the unordered match set keeps an arbitrary row: only the shape is recorded.
		{
			endpoint: 'hashtags/search', label: 'of mxt limit=1', params: { query: 'mxt', limit: 1 }, viewers: [null], shape: true, ...single,
			verify: rows => rows.length === 1 && ['mxtwo', 'mxthree'].includes(rows[0]) ? [] : [`should be one of mxtwo and mxthree: ${JSON.stringify(rows)}`],
		},
		...Object.entries(hashtagCounts).map(([tag, expected]) => ({ endpoint: 'hashtags/show', label: `of ${tag}`, params: { tag }, viewers: [null], ...single, verify: body => mismatches(body, expected, tag) })),
		{ endpoint: 'hashtags/show', label: 'of mxfollowersonly', params: { tag: 'mxfollowersonly' }, viewers: [null], status: 400, ...single },
		...intlHashtagShows.map(([label, tag, name]) => ({
			endpoint: 'hashtags/show', label: `of ${label}`, params: { tag }, viewers: [null], ...single,
			...(name === null ? { status: 400 } : { verify: body => mismatches(body, { tag: name, mentionedUsersCount: 1, mentionedRemoteUsersCount: 1 }, label) }),
		})),
		// Tags are normalized before matching note.tags; the remote intl note is a home note, which anonymous readers see.
		...intlTagSearches.flatMap(([label, tag]) => [['tag', { tag }], ['query', { query: [[tag]] }]].map(([form, params]) => ({
			endpoint: 'notes/search-by-tag', label: `of ${label} ${form}`, params, viewers: [null], order: 'unordered', ...single,
		}))),
		// The last hour relative to the wall clock, partly behind the query cache.
		{ endpoint: 'hashtags/trend', viewers: [null], shape: true, ...single, verify: body => Array.isArray(body) && body.length <= 5 ? [] : ['should be an array of at most 5 tags'] },
		// limit is sent explicitly so that the tie-safe limit=3 extra can override it.
		{
			endpoint: 'hashtags/users', label: 'of mxprofile', params: { tag: 'mxprofile', sort: '+follower', limit: 100 }, viewers: [null, 'viewer'], fullLimit: null, paging: 'none', order: byFollowers,
			extra: [
				{ label: 'sort=-follower', params: { sort: '-follower' } },
				{ label: 'state=alive', params: { state: 'alive' } },
				{ label: 'origin=remote', params: { origin: 'remote' } },
				{ label: 'origin=combined', params: { origin: 'combined' } },
				{ label: 'origin=combined state=alive', params: { origin: 'combined', state: 'alive' } },
				// followersCount is 2, 1, 1, 0, 0: three rows end at a key boundary.
				{ label: 'limit=3', params: { limit: 3 } },
			],
		},
		// Local tagged users have distinct createdAt and updatedAt (lonely's is NULL).
		...['+createdAt', '-createdAt', '+updatedAt', '-updatedAt'].map(sort => ({ endpoint: 'hashtags/users', label: `of mxprofile sorted ${sort}`, params: { tag: 'mxprofile', sort }, viewers: [null], paging: 'none' })),
		...['MXPROFILE', 'mxstale', 'mxfresh'].map(tag => ({ endpoint: 'hashtags/users', label: `of ${tag}`, params: { tag, sort: '+follower' }, viewers: [null], paging: 'none', order: byFollowers })),

		// Antenna definitions: no ORDER BY; only notify antennas keep unread notes.
		{
			endpoint: 'antennas/list', viewers: ['follower', 'viewer', 'viewer2', 'stranger'], order: 'unordered', ...single,
			verify: rows => rows.filter(row => row.hasUnreadNote !== (row.id === content.antennas.notify.id)).map(row => `${row.name} hasUnreadNote is ${row.hasUnreadNote}`),
		},
		{ endpoint: 'antennas/list', viewers: [null], status: 401, ...single },
		...[
			['of follower notify antenna', content.antennas.notify.id, 'follower', { hasUnreadNote: true, notify: true }],
			['of follower group antenna', content.antennas.group.id, 'follower', { userGroupId: content.group.id, hasUnreadNote: false }],
			['of follower list antenna', content.antennas.list.id, 'follower', { userListId: content.list.id, caseSensitive: true, withFile: true, excludeKeywords: [['mxexclude']], hasUnreadNote: false }],
			['of viewer antenna', antennas.viewer.id, 'viewer', { hasUnreadNote: false, notify: false }],
		].map(([label, antennaId, viewer, expected]) => ({ endpoint: 'antennas/show', label, params: { antennaId }, viewers: [viewer], ...single, verify: body => mismatches(body, expected, label) })),
		// Only the owner finds an antenna.
		{ endpoint: 'antennas/show', label: 'of viewer antenna', params: { antennaId: antennas.viewer.id }, viewers: ['follower'], status: 400, ...single },
		{ endpoint: 'antennas/show', label: 'of viewer antenna', params: { antennaId: antennas.viewer.id }, viewers: [null], status: 401, ...single },
		{ endpoint: 'antennas/show', label: 'of missing antenna', params: { antennaId: missing }, viewers: ['viewer'], status: 400, ...single },
	];
};

const expectedShort = [
	// viewer follows one channel and stranger none; following-id cursors leave few rows.
	'channels/followed as viewer flags default', 'channels/followed as stranger flags default',
	'channels/followed as follower untilId=following of filler-4',
	...['viewer', 'stranger'].flatMap(viewer => ['untilId=following of filler-4', 'sinceId=following of filler-1'].map(flags => `channels/followed as ${viewer} ${flags}`)),
	// Only admin owns more than two channels.
	...['viewer', 'followee', 'stranger'].map(viewer => `channels/owned as ${viewer} flags default`),
];

// Every flag and extra of this domain changes some reader's list.
const expectedInert = [];

const n = labels => labels.map(label => `n:${label}`);
const expectations = [
	// lastNotedAt IS NOT NULL, then the cut at 10 drops the oldest noted channel.
	// The notes domain posts in the followed channel later, so the older unfollowed channel is the one cut at ten.
	['channels/featured as anonymous flags default', { includes: ['c:followed', 'c:content:filler-7', 'c:content:filler-5', 'c:content:filler-2'], excludes: ['c:unfollowed', 'c:content:viewer/empty'] }],
	['channels/followed as follower flags default', { includes: ['c:content:filler-5', 'c:content:filler-2', 'c:content:filler-3', 'c:content:viewer/empty'], excludes: ['c:followed', 'c:content:filler-6'] }],
	['channels/followed as viewer flags default', { includes: ['c:followed'], excludes: ['c:unfollowed', 'c:content:filler-3'] }],
	['channels/followed as follower untilId=following of filler-4', { includes: ['c:content:filler-1', 'c:content:filler-3'], excludes: ['c:content:filler-4', 'c:content:filler-2'] }],
	['channels/followed as follower sinceId=following of filler-1', { includes: ['c:content:filler-4', 'c:content:filler-2', 'c:content:filler-5'], excludes: ['c:content:filler-1', 'c:content:filler-3'] }],
	['channels/owned as admin flags default', { includes: ['c:content:filler-1', 'c:content:filler-9'], excludes: ['c:followed', 'c:content:viewer/empty'] }],
	['channels/owned as viewer flags default', { includes: ['c:content:viewer/empty'], excludes: ['c:followed'] }],
	['channels/owned as followee flags default', { includes: ['c:followed', 'c:unfollowed'], excludes: ['c:content:filler-1'] }],
	['clips/list as viewer flags default', { includes: ['cl:content:viewer/public', 'cl:content:viewer/private'], excludes: ['cl:content:viewer2/public'] }],
	['clips/list as viewer2 flags default', { includes: ['cl:content:viewer2/public'], excludes: ['cl:content:viewer/public'] }],
	// Mute, block, instance mute and a pending follow remove notes for viewer only; deleted notes leave the clip.
	['clips/notes of viewer public clip as viewer flags default', {
		includes: n(['followee/public', 'followee/followers', 'stranger/specified', 'viewer/specified', 'stranger/mention-viewer-followers', 'blocked/public', 'followee/muted-word', 'mutual/muted-thread-root', 'suspended/public', 'remote/public']),
		excludes: n(['muted/public', 'blocker/public', 'followee/reply-to-muted', 'followee/renote-blocker', 'remote-b/public', 'locked/followers', 'content:stranger/clipped-deleted']),
	}],
	['clips/notes of viewer public clip as viewer2 flags default', { includes: n(['muted/public', 'blocker/public', 'followee/reply-to-muted', 'followee/renote-blocker', 'remote-b/public', 'locked/followers']), excludes: n(['stranger/specified', 'viewer/specified']) }],
	['clips/notes of viewer public clip as lonely flags default', { includes: n(['followee/public', 'muted/public']), excludes: n(['followee/followers', 'locked/followers', 'stranger/specified', 'viewer/specified', 'stranger/mention-viewer-followers']) }],
	// Anonymous readers get no visibility filter (the notes are packed as hidden).
	['clips/notes of viewer public clip as anonymous flags default', { includes: n(['followee/followers', 'locked/followers', 'stranger/specified', 'viewer/specified', 'stranger/mention-viewer-followers', 'muted/public', 'blocker/public']), excludes: n(['content:stranger/clipped-deleted']) }],
	['clips/notes of viewer public clip as stranger flags default', { includes: n(['stranger/specified', 'stranger/mention-viewer-followers', 'blocker/public']), excludes: n(['followee/followers', 'viewer/specified']) }],
	['clips/notes of viewer private clip as viewer flags default', { includes: n(['mutual/followers', 'followee/home']), excludes: n(['muted/public']) }],
	// Unliked back to zero and never liked pages are not featured.
	['pages/featured as anonymous flags default', { includes: ['pg:content:followee/plain', 'pg:content:viewer/main', 'pg:content:stranger/page'], excludes: ['pg:content:mutual/page', 'pg:content:viewer/legacy'] }],
	// take(10) cuts followee/image (3 likes) from popular; the 3-day window drops stranger/old from featured.
	['gallery/popular as anonymous flags default', { includes: ['gp:content:stranger/old', 'gp:content:stranger/image', 'gp:content:mutual/top-4'], excludes: ['gp:content:followee/image', 'gp:content:viewer/image', 'gp:content:followee/sensitive'] }],
	['gallery/featured as anonymous flags default', { includes: ['gp:content:followee/image', 'gp:content:stranger/image', 'gp:content:mutual/top-4'], excludes: ['gp:content:stranger/old', 'gp:content:viewer/image', 'gp:content:blocker/image'] }],
	// blocker blocks viewer, and its post still shows.
	['gallery/posts as viewer flags default', { includes: ['gp:content:blocker/image', 'gp:content:followee/sensitive', 'gp:content:viewer/image'] }],
	...intlTagSearches.flatMap(([label]) => ['tag', 'query'].map(form => [`notes/search-by-tag of ${label} ${form} as anonymous flags default`, { includes: n(['content:remote/home-tagged-intl']) }])),
	['hashtags/users of mxprofile as anonymous flags default', { includes: ['u:followee', 'u:mutual', 'u:stranger', 'u:blocker', 'u:lonely'], excludes: ['u:content:remote', 'u:viewer'] }],
	['hashtags/users of mxprofile as anonymous state=alive', { includes: ['u:followee'], excludes: ['u:lonely'] }],
	['hashtags/users of mxprofile as anonymous origin=remote', { includes: ['u:content:remote'], excludes: ['u:followee'] }],
	['hashtags/users of mxprofile as anonymous origin=combined', { includes: ['u:content:remote', 'u:lonely'] }],
	// The remote account was last updated 6 days ago; lonely never was.
	['hashtags/users of mxprofile as anonymous origin=combined state=alive', { includes: ['u:followee'], excludes: ['u:content:remote', 'u:lonely'] }],
	['hashtags/users of mxprofile as viewer flags default', { includes: ['u:blocker'] }],
	['hashtags/users of mxprofile as anonymous limit=3', { includes: ['u:followee', 'u:mutual', 'u:stranger'], excludes: ['u:blocker', 'u:lonely'] }],
	// The replaced tag keeps its row, but users.tags no longer holds it.
	['hashtags/users of mxstale as anonymous flags default', { excludes: ['u:follower'] }],
	['hashtags/users of mxfresh as anonymous flags default', { includes: ['u:follower'] }],
	['antennas/list as follower flags default', { includes: ['a:content:follower/notify', 'a:content:follower/list', 'a:content:follower/group', 'a:content:follower/home', 'a:content:follower/users'], excludes: ['a:viewer'] }],
	['antennas/list as viewer flags default', { includes: ['a:viewer', 'a:retargeted'], excludes: ['a:viewer2', 'a:content:follower/notify'] }],
	['antennas/list as viewer2 flags default', { includes: ['a:viewer2'], excludes: ['a:viewer'] }],
];

export default { name: 'content', seed, specs, expectations, expectedShort, expectedInert };
