import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readdir, readFile, readlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { notified, requireBackend } from '../harness.mjs';
import { remoteActor } from '../remote-actor.mjs';

/**
 * Enforcement and configuration-dependent branches of writes: what a blocked
 * user can still do, what a block cancels and delivers, timelines disabled by
 * meta (REST and streaming), hidden tags in the hashtag trend, updates that
 * reference lists, groups and drive files, visibility forced on silenced users
 * and on renotes and replies, note and follow webhooks, and an anonymous
 * reset-db. Every user, remote actor, host and loopback path is prefixed with
 * "enf" so it cannot meet another domain's fixtures.
 *
 * Later phases count every following row's shared inbox, every ownerless or
 * cached remote file and every delayed deliver and inbox job, so the remote
 * actor's inbox is a loopback path, every captured delivery is removed, the
 * remote actor is left with no following or follow request, and no file is
 * left without an owner. The last-phase scenario creates no notes.
 *
 * Not covered: the success path of reset-db (it drops the fixture database and
 * runs FLUSHDB on the Redis database shared with other fixtures) and the chart
 * values of hashtags/trend (10-minute buckets around a clock rounded to 5 minutes).
 */
const { WebSocket } = requireBackend('ws');
const AS = 'https://www.w3.org/ns/activitystreams';
// An id that passes the misskey:id format but exists nowhere.
const unknownId = 'enfunknownid0';
const timelines = { hybrid: 'notes/hybrid-timeline', local: 'notes/local-timeline', global: 'notes/global-timeline' };

const pick = (object, keys) => object && typeof object === 'object' ? Object.fromEntries(keys.filter(key => key in object).map(key => [key, object[key]])) : object;
const withoutContext = content => {
	if (!content || typeof content !== 'object') return content;
	const { '@context': _context, ...rest } = content;
	return rest;
};
const maskVersion = agent => agent?.replace(/^Misskey\/\S+/, 'Misskey/<version>') ?? null;

/** The NODE_ENV a process was started with (Linux /proc). */
async function startNodeEnv(pid) {
	const raw = await readFile(`/proc/${pid}/environ`);
	const entry = raw.toString('utf8').split('\0').find(line => line.startsWith('NODE_ENV='));
	return entry ? entry.slice('NODE_ENV='.length) : null;
}

/**
 * NODE_ENV of the application: of the fixture's pid when the fixture reports one,
 * otherwise of every live process whose working directory is the fixture's backend.
 */
async function applicationNodeEnvs(f) {
	if (Number.isInteger(f.pid)) return [await startNodeEnv(f.pid)];
	const backend = resolve(f.directory, 'packages/backend');
	const found = [];
	for (const entry of await readdir('/proc')) {
		if (!/^\d+$/.test(entry)) continue;
		// A process that exits or belongs to another user is skipped.
		const value = await readlink(`/proc/${entry}/cwd`).then(cwd => cwd === backend ? startNodeEnv(entry) : undefined, () => undefined).catch(() => undefined);
		if (value !== undefined) found.push(value);
	}
	return found;
}

/** Operations shared by the scenarios, bound to the run's ctx. */
function enforcementKit(ctx) {
	const label = value => ctx.o.aliases.get(value) ?? String(value);
	const kit = {
		label,
		outcome: response => ({ status: response.status, body: response.status >= 400 ? ctx.errorBody(response.body) : response.body }),
		/** The status, plus the error body of a failure; a success body is left out (it holds ids this scenario never created). */
		failure: response => response.status >= 400 ? { status: response.status, body: ctx.errorBody(response.body) } : { status: response.status },
		/** A setup call that must succeed. */
		async must(endpoint, params, user) {
			const response = await ctx.call(endpoint, params, user);
			assert.ok([200, 204].includes(response.status), `${endpoint}: ${response.status} ${JSON.stringify(response.body).slice(0, 300)}`);
			return response.body;
		},
		count: async (text, params) => (await ctx.sql(`SELECT count(*)::integer AS n FROM ${text}`, params))[0].n,
		sortRows: (rows, ...keys) => [...rows].sort((a, b) => {
			for (const key of keys) {
				const order = label(a[key]).localeCompare(label(b[key]));
				if (order) return order;
			}
			return 0;
		}),
		/** Polls until done(value); on timeout the last value is returned so a changed behavior is recorded, not fatal. */
		async until(read, done, timeout = 10000) {
			let value;
			try {
				await ctx.eventually(async () => { value = await read(); assert.ok(done(value)); }, 'enforcement condition', timeout);
			} catch { /* recorded as is */ }
			return value;
		},
		async post(user, params, alias) {
			const { createdNote } = await kit.must('notes/create', params, user);
			return ctx.alias(createdNote.id, alias);
		},
		async upload(owner, bytes, name, type, alias) {
			const form = new FormData();
			form.set('file', new Blob([bytes], { type }), name);
			return ctx.alias((await kit.must('drive/files/create', form, owner)).id, alias);
		},
		/** A user promoted before its first authenticated call: the token cache keeps the role it first sees. */
		async moderator(name) {
			const user = await ctx.signup(name);
			await kit.must('admin/moderators/add', { userId: user.id }, ctx.seed.users.admin);
			return user;
		},
		/**
		 * Captures the deliver jobs `action` queues for the local actor and removes
		 * them. `count` must be every job the action queues for that actor: an
		 * uncaptured job is delivered once the queue resumes.
		 */
		async deliveries(actorId, count, action) {
			const queue = ctx.queues.deliver;
			let response;
			let jobs;
			try {
				jobs = await ctx.jobs.capture(queue, async () => { response = await action(); }, { count, timeout: 5000, match: job => job.data?.user?.id === actorId });
			} catch (error) {
				// capture resumed the queue; the missing jobs are the observation.
				if (!/Timed out capturing/.test(error.message)) throw error;
				return { response, jobs: null };
			}
			try {
				await ctx.jobs.remove(jobs);
			} finally {
				await ctx.jobs.release(queue);
			}
			return {
				response,
				jobs: jobs.map(job => ({ to: job.data.to, type: job.data.content?.type ?? null, content: withoutContext(job.data.content) }))
					.sort((a, b) => String(a.type).localeCompare(String(b.type))),
			};
		},
		/**
		 * A streaming connection (anonymous when `user` is null) with one channel per
		 * id. Connect requests are handled in order, so once `last` is answered every
		 * earlier answer has arrived; a channel that requires a credential is never answered.
		 */
		async stream(user, channels, last) {
			const socket = new WebSocket(`${ctx.f.base.replace('http:', 'ws:')}/streaming${user ? `?i=${user.token}` : ''}`);
			const connected = [];
			const events = [];
			socket.on('message', data => {
				const message = JSON.parse(String(data));
				if (message.type === 'connected') connected.push(message.body?.id);
				else if (message.type === 'channel') events.push({ id: message.body?.id, type: message.body?.type, body: message.body?.body });
			});
			await once(socket, 'open');
			for (const [id, channel] of Object.entries(channels)) socket.send(JSON.stringify({ type: 'connect', body: { channel, id, params: {}, pong: true } }));
			await ctx.eventually(() => assert.ok(connected.includes(last)), `${last} channel connected`);
			return {
				connected: () => [...connected].sort(),
				events: (id, type) => events.filter(event => event.id === id && event.type === type).map(event => event.body),
				close: () => socket.terminate(),
			};
		},
	};
	return kit;
}

async function blockedActions(ctx, kit) {
	const blocker = await ctx.signup('enfblocker');
	const blockee = await ctx.signup('enfblockee');
	const noteId = await kit.post(blocker, { text: 'wm enf blocker note' }, 'n:wm:enf-blocker');
	// No expiry, so no endedPollNotification job is scheduled.
	const pollId = await kit.post(blocker, { text: 'wm enf blocker poll', poll: { choices: ['left', 'right'] } }, 'n:wm:enf-blocker-poll');
	const listId = ctx.alias((await kit.must('users/lists/create', { name: 'wm enf blockee list' }, blockee)).id, 'l:wm:enf-blockee');
	await kit.must('users/lists/push', { listId, userId: blocker.id }, blockee);
	const state = async () => ({
		blockerInBlockeeList: await kit.count('user_list_joining WHERE "userListId" = $1 AND "userId" = $2', [listId, blocker.id]),
		notificationsFromBlockee: await kit.count('notification WHERE "notifieeId" = $1 AND "notifierId" = $2', [blocker.id, blockee.id]),
	});
	const before = await state();
	const block = kit.failure(await ctx.call('blocking/create', { userId: blockee.id }, blocker));
	const afterBlock = await state();
	const attempts = {};
	for (const [name, endpoint, params] of [
		['reaction', 'notes/reactions/create', { noteId, reaction: '\u{1F44D}' }],
		['renote', 'notes/create', { renoteId: noteId }],
		['quote', 'notes/create', { text: 'wm enf blocked quote', renoteId: noteId }],
		['poll vote', 'notes/polls/vote', { noteId: pollId, choice: 0 }],
		['message', 'messaging/messages/create', { userId: blocker.id, text: 'wm enf blocked message' }],
		['list push', 'users/lists/push', { listId, userId: blocker.id }],
	]) attempts[name] = kit.failure(await ctx.call(endpoint, params, blockee));
	return {
		before,
		block,
		afterBlock,
		attempts,
		after: await state(),
		rowsByBlockee: {
			reactions: await kit.count('note_reaction WHERE "noteId" = $1 AND "userId" = $2', [noteId, blockee.id]),
			renotesAndQuotes: await kit.count('note WHERE "renoteId" = $1 AND "userId" = $2', [noteId, blockee.id]),
			pollVotes: await kit.count('poll_vote WHERE "noteId" = $1 AND "userId" = $2', [pollId, blockee.id]),
			messages: await kit.count('messaging_message WHERE "userId" = $1 AND "recipientId" = $2', [blockee.id, blocker.id]),
		},
	};
}

async function blockSideEffects(ctx, kit) {
	const lockedBlocker = await ctx.signup('enfsidelocked');
	const openBlocker = await ctx.signup('enfsideopen');
	const requester = await ctx.signup('enfsiderequester');
	await kit.must('i/update', { isLocked: true }, lockedBlocker);
	const host = 'wm-enf-side.example.invalid';
	const inboxPath = '/wm-enf/inbox/side';
	ctx.loopback.route('POST', inboxPath, { status: 202, type: 'text/plain', body: '' });
	// The inbox is a loopback path: a delivery that was not captured completes instead of being retried.
	const remote = await remoteActor(ctx.f, {
		id: ctx.alias('wmenfremoteside', 'u:wm:enf-remote-side'), instanceId: 'wmenfinstside', username: 'wmenfside', host,
		template: ctx.seed.users.stranger.id, inbox: ctx.queues.inbox, inboxUrl: `${ctx.loopback.origin}${inboxPath}`,
	});
	const users = [lockedBlocker.id, openBlocker.id, requester.id, remote.id];
	const followRequests = async () => kit.sortRows(await ctx.sql('SELECT "followerId", "followeeId", "requestId" FROM follow_request WHERE "followerId" = ANY($1) OR "followeeId" = ANY($1)', [users]), 'followerId', 'followeeId');
	const followings = async () => kit.sortRows(await ctx.sql('SELECT "followerId", "followeeId" FROM following WHERE "followerId" = ANY($1) OR "followeeId" = ANY($1)', [users]), 'followerId', 'followeeId');
	const follow = (followee, slug) => ({ '@context': AS, id: `https://${host}/follows/${slug}`, type: 'Follow', actor: remote.uri, object: `${ctx.f.base}/users/${followee.id}` });

	// The remote actor asks the locked user (a pending request) and follows the open one (accepted at once).
	await remote.post(follow(lockedBlocker, 'locked'));
	const accept = await kit.deliveries(openBlocker.id, 1, () => remote.post(follow(openBlocker, 'open')));
	// A local follow of a remote user is a request until the remote side accepts.
	const followRemote = await kit.deliveries(lockedBlocker.id, 1, () => ctx.call('following/create', { userId: remote.id }, lockedBlocker));
	await notified(ctx.f, () => kit.must('following/create', { userId: lockedBlocker.id }, requester), { notifieeId: lockedBlocker.id, notifierId: requester.id, type: 'receiveFollowRequest' });
	const before = { followRequests: await followRequests(), followings: await followings() };

	const blockingId = async (blocker, blockee, alias) => {
		const [row] = await ctx.sql('SELECT id FROM blocking WHERE "blockerId" = $1 AND "blockeeId" = $2', [blocker.id, blockee.id]);
		return row ? ctx.alias(row.id, alias) : null;
	};
	// Both pending requests between the locked user and the remote actor are cancelled: an Undo of the
	// outgoing Follow, a Reject of the incoming one and the Block itself are delivered.
	const lockedBlocksRemote = await kit.deliveries(lockedBlocker.id, 3, () => ctx.call('blocking/create', { userId: remote.id }, lockedBlocker));
	await blockingId(lockedBlocker, remote, 'blk:wm:enf-locked-remote');
	const openBlocksRemote = await kit.deliveries(openBlocker.id, 1, () => ctx.call('blocking/create', { userId: remote.id }, openBlocker));
	await blockingId(openBlocker, remote, 'blk:wm:enf-open-remote');
	const lockedBlocksRequester = kit.failure(await ctx.call('blocking/create', { userId: requester.id }, lockedBlocker));
	await blockingId(lockedBlocker, requester, 'blk:wm:enf-locked-requester');

	const remoteFollowings = await kit.count('following WHERE "followerId" = $1 OR "followeeId" = $1', [remote.id]);
	const remoteRequests = await kit.count('follow_request WHERE "followerId" = $1 OR "followeeId" = $1', [remote.id]);
	assert.equal(remoteFollowings, 0, 'the enf remote actor is left with no following');
	assert.equal(remoteRequests, 0, 'the enf remote actor is left with no follow request');
	return {
		setup: {
			accept: accept.jobs,
			followRemote: { status: followRemote.response?.status ?? null, jobs: followRemote.jobs },
		},
		before,
		lockedBlocksRemote: { response: lockedBlocksRemote.response && kit.failure(lockedBlocksRemote.response), jobs: lockedBlocksRemote.jobs },
		openBlocksRemote: { response: openBlocksRemote.response && kit.failure(openBlocksRemote.response), jobs: openBlocksRemote.jobs },
		lockedBlocksRequester,
		after: { followRequests: await followRequests(), followings: await followings() },
		blockings: kit.sortRows(await ctx.sql('SELECT "blockerId", "blockeeId" FROM blocking WHERE "blockerId" = ANY($1)', [users]), 'blockerId', 'blockeeId'),
		counts: kit.sortRows(await ctx.sql('SELECT id, "followersCount", "followingCount" FROM "user" WHERE id = ANY($1)', [users]), 'id'),
		hasPendingReceivedFollowRequest: (await ctx.call('i', {}, lockedBlocker)).body?.hasPendingReceivedFollowRequest ?? null,
	};
}

async function disabledTimelines(ctx, kit) {
	const { admin } = ctx.seed.users;
	const regular = await ctx.signup('enftlregular');
	const moderator = await kit.moderator('enftlmod');
	const poster = await ctx.signup('enftlposter');
	const viewers = { anonymous: null, regular, moderator, admin };
	// A success body is the instance's whole timeline, so only its status is recorded.
	const rest = async () => {
		const result = {};
		for (const [who, user] of Object.entries(viewers)) {
			result[who] = {};
			for (const [kind, endpoint] of Object.entries(timelines)) result[who][kind] = kit.failure(await ctx.call(endpoint, { limit: 1 }, user));
		}
		return result;
	};
	const enabled = await rest();
	const disabled = await ctx.withMeta({ disableLocalTimeline: true, disableGlobalTimeline: true }, async () => {
		const responses = await rest();
		const streams = {};
		try {
			// hybridTimeline requires a credential: an anonymous connection never answers it.
			for (const [who, user] of Object.entries({ anonymous: null, regular, moderator, admin })) {
				streams[who] = await kit.stream(user, { hybrid: 'hybridTimeline', local: 'localTimeline', global: 'globalTimeline' }, 'global');
			}
			// A channel subscribes after its connected answer, once it has read meta.
			await delay(300);
			const noteId = await kit.post(poster, { text: 'wm enf timeline probe' }, 'n:wm:enf-timeline');
			const received = (who, id) => streams[who].events(id, 'note').some(note => note.id === noteId);
			await kit.until(() => Object.keys(timelines).every(id => received('moderator', id)), Boolean);
			// The moderator's copies have arrived; any other connection's copy would have arrived with them.
			await delay(300);
			return {
				responses,
				streams: Object.fromEntries(Object.keys(streams).map(who => [who, {
					connected: streams[who].connected(),
					received: Object.fromEntries(Object.keys(timelines).map(id => [id, received(who, id)])),
				}])),
			};
		} finally {
			for (const stream of Object.values(streams)) stream.close();
		}
	});
	return { enabled, disabled, restored: { regular: (await rest()).regular } };
}

async function hiddenTrendTags(ctx, kit) {
	const tags = { listed: 'wmenftrenda', exact: 'wmenftrendb', upperCase: 'wmenftrendc', withHash: 'wmenftrendd' };
	const own = Object.values(tags);
	const users = [await ctx.signup('enftrend1'), await ctx.signup('enftrend2'), await ctx.signup('enftrend3')];
	let index = 0;
	const post = (user, tag) => kit.post(user, { text: `wm enf trend #${tag}` }, `n:wm:enf-trend-${++index}`);
	for (const user of users) await post(user, tags.listed);
	await post(users[0], tags.listed);
	await post(users[0], tags.exact);
	await post(users[1], tags.upperCase);
	await post(users[2], tags.withHash);
	// trend reads every tagged note of the last hour (around a clock rounded to 5 minutes) through a
	// 60-second query cache, and keeps the 5 tags with most users. Every other tag in a wider window
	// is hidden, so only this scenario's tags can be listed. trend is first called after the notes exist.
	const since = new Date(Date.now() - 70 * 60 * 1000);
	const others = (await ctx.sql('SELECT DISTINCT unnest(tags) AS tag FROM note WHERE "createdAt" > $1', [since]))
		.map(row => row.tag).filter(tag => !own.includes(tag)).sort();
	const trend = async () => {
		const response = await ctx.call('hashtags/trend', {});
		if (response.status !== 200) return kit.failure(response);
		return {
			status: response.status,
			// The chart is left out: its 10-minute buckets move with the rounded clock.
			ownTags: response.body.filter(row => own.includes(row.tag)).map(({ tag, usersCount }) => ({ tag, usersCount })).sort((a, b) => a.tag.localeCompare(b.tag)),
			otherTags: response.body.filter(row => !own.includes(row.tag)).length,
		};
	};
	const hiddenEntries = [tags.exact, tags.upperCase.toUpperCase(), `#${tags.withHash}`];
	return {
		hiddenEntries,
		othersHidden: await ctx.withMeta({ hiddenTags: others }, trend),
		othersAndOwnHidden: await ctx.withMeta({ hiddenTags: [...others, ...hiddenEntries] }, trend),
		othersHiddenAgain: await ctx.withMeta({ hiddenTags: others }, trend),
	};
}

async function antennaSources(ctx, kit) {
	const owner = await ctx.signup('enfantowner');
	const other = await ctx.signup('enfantother');
	ctx.alias(unknownId, 'unknown-id');
	const ownList = ctx.alias((await kit.must('users/lists/create', { name: 'wm enf own list' }, owner)).id, 'l:wm:enf-own');
	const otherList = ctx.alias((await kit.must('users/lists/create', { name: 'wm enf other list' }, other)).id, 'l:wm:enf-other');
	const ownGroup = ctx.alias((await kit.must('users/groups/create', { name: 'wm enf own group' }, owner)).id, 'g:wm:enf-own');
	const otherGroup = ctx.alias((await kit.must('users/groups/create', { name: 'wm enf other group' }, other)).id, 'g:wm:enf-other');
	const [joining] = await ctx.sql('SELECT id FROM user_group_joining WHERE "userGroupId" = $1 AND "userId" = $2', [ownGroup, owner.id]);
	assert.ok(joining, 'users/groups/create joins the owner');
	ctx.alias(joining.id, 'gj:wm:enf-own');
	const base = { name: 'wm enf antenna', keywords: [['wmenfantenna']], excludeKeywords: [], users: [], caseSensitive: false, withReplies: false, withFile: false, notify: false };
	const antennaId = ctx.alias((await kit.must('antennas/create', { ...base, src: 'home' }, owner)).id, 'a:wm:enf');
	const row = async () => (await ctx.sql('SELECT src, "userListId", "userGroupJoiningId" FROM antenna WHERE id = $1', [antennaId]))[0] ?? null;
	const steps = [];
	try {
		for (const [name, params, user = owner] of [
			['own list', { src: 'list', userListId: ownList }],
			['another user\'s list', { src: 'list', userListId: otherList }],
			['list source with userListId null', { src: 'list', userListId: null }],
			['own group', { src: 'group', userGroupId: ownGroup }],
			['group the owner has not joined', { src: 'group', userGroupId: otherGroup }],
			['home source with a list id', { src: 'home', userListId: ownList }],
			['another user\'s antenna', { src: 'home' }, other],
			['unknown antenna', { antennaId: unknownId, src: 'home' }],
		]) {
			const response = await ctx.call('antennas/update', { antennaId, ...base, ...params }, user);
			steps.push({
				name,
				status: response.status,
				body: response.status === 200 ? pick(response.body, ['id', 'src', 'userListId', 'userGroupId']) : ctx.errorBody(response.body),
				row: await row(),
			});
		}
	} finally {
		// Through the API, so the process drops its in-memory copy of the antenna.
		await kit.must('antennas/delete', { antennaId }, owner);
	}
	return { steps, rowAfterDelete: await row() };
}

async function channelBanner(ctx, kit) {
	const owner = await ctx.signup('enfchowner');
	const other = await ctx.signup('enfchother');
	ctx.alias(unknownId, 'unknown-id');
	const ownFile = await kit.upload(owner, ctx.uniquePng('wm enf channel banner'), 'wm-enf-banner.png', 'image/png', 'f:wm:enf-banner');
	const otherFile = await kit.upload(other, ctx.uniquePng('wm enf channel other'), 'wm-enf-other.png', 'image/png', 'f:wm:enf-banner-other');
	const channelId = ctx.alias((await kit.must('channels/create', { name: 'wm enf channel' }, owner)).id, 'c:wm:enf-banner');
	const row = async () => (await ctx.sql('SELECT name, description, "bannerId" FROM channel WHERE id = $1', [channelId]))[0] ?? null;
	const steps = [];
	for (const [name, params, user = owner] of [
		['bannerId null before any banner', { bannerId: null }],
		['own file', { bannerId: ownFile }],
		['another user\'s file', { bannerId: otherFile }],
		['unknown file', { bannerId: unknownId }],
		['bannerId null', { bannerId: null }],
		['name only', { name: 'wm enf channel renamed' }],
		['by another user', { name: 'wm enf channel taken' }, other],
		['unknown channel', { channelId: unknownId, name: 'wm enf unknown channel' }],
	]) {
		const response = await ctx.call('channels/update', { channelId, ...params }, user);
		steps.push({
			name,
			status: response.status,
			body: response.status === 200 ? { ...pick(response.body, ['id', 'name', 'description', 'userId']), hasBannerUrl: response.body.bannerUrl != null } : ctx.errorBody(response.body),
			row: await row(),
		});
	}
	return steps;
}

async function pageEyeCatchingImage(ctx, kit) {
	const owner = await ctx.signup('enfpgowner');
	const other = await ctx.signup('enfpgother');
	ctx.alias(unknownId, 'unknown-id');
	const ownFile = await kit.upload(owner, ctx.uniquePng('wm enf page image'), 'wm-enf-page.png', 'image/png', 'f:wm:enf-page');
	const otherFile = await kit.upload(other, ctx.uniquePng('wm enf page other'), 'wm-enf-page-other.png', 'image/png', 'f:wm:enf-page-other');
	const page = { title: 'wm enf page', name: 'wm-enf-page', content: [], variables: [], script: '' };
	const pageId = ctx.alias((await kit.must('pages/create', page, owner)).id, 'pg:wm:enf');
	const row = async () => (await ctx.sql('SELECT title, name, "eyeCatchingImageId" FROM page WHERE id = $1', [pageId]))[0] ?? null;
	const steps = [];
	for (const [name, params, user = owner] of [
		['own file', { eyeCatchingImageId: ownFile }],
		['another user\'s file', { eyeCatchingImageId: otherFile }],
		['unknown file', { eyeCatchingImageId: unknownId }],
		['eyeCatchingImageId omitted', { title: 'wm enf page retitled' }],
		['eyeCatchingImageId null', { eyeCatchingImageId: null }],
		['by another user', { eyeCatchingImageId: otherFile }, other],
	]) {
		steps.push({ name, ...kit.outcome(await ctx.call('pages/update', { pageId, ...page, ...params }, user)), row: await row() });
	}
	return steps;
}

async function driveFileUpdated(ctx, kit) {
	const owner = await ctx.signup('enffileowner');
	const other = await ctx.signup('enffileother');
	const moderator = await kit.moderator('enffilemod');
	const fileId = await kit.upload(owner, Buffer.from('wm enf file updated\n'), 'wm-enf-file.txt', 'text/plain', 'f:wm:enf-file');
	const fields = body => pick(body, ['id', 'name', 'comment', 'isSensitive', 'folderId', 'userId']);
	const streams = {};
	try {
		for (const [who, user] of Object.entries({ owner, moderator })) streams[who] = await kit.stream(user, { drive: 'drive' }, 'drive');
		const updates = who => streams[who].events('drive', 'fileUpdated');
		// Each update waits for its own event before the next one, so the owner's list shows whose events reached it.
		const update = async (user, params, who, arrived) => {
			const response = await ctx.call('drive/files/update', { fileId, ...params }, user);
			await kit.until(() => updates(who).some(arrived), Boolean);
			return response.status === 200 ? { status: response.status, body: fields(response.body) } : kit.failure(response);
		};
		const responses = {
			byOwner: await update(owner, { name: 'wm-enf-renamed.txt' }, 'owner', body => body.name === 'wm-enf-renamed.txt'),
			byModerator: await update(moderator, { comment: 'wm enf moderator comment' }, 'moderator', body => body.comment === 'wm enf moderator comment'),
			byOwnerAgain: await update(owner, { isSensitive: true }, 'owner', body => body.isSensitive === true),
			byOtherUser: kit.failure(await ctx.call('drive/files/update', { fileId, comment: 'wm enf other comment' }, other)),
		};
		return {
			responses,
			events: { owner: updates('owner').map(fields), moderator: updates('moderator').map(fields) },
			row: await ctx.sql('SELECT name, comment, "isSensitive" FROM drive_file WHERE id = $1', [fileId]),
		};
	} finally {
		for (const stream of Object.values(streams)) stream.close();
	}
}

async function forcedVisibility(ctx, kit) {
	const { admin } = ctx.seed.users;
	const silenced = await ctx.signup('enfvissilenced');
	// Silenced before its first authenticated call: the token cache keeps the state it first sees.
	await kit.must('admin/silence-user', { userId: silenced.id }, admin);
	const author = await ctx.signup('enfvisauthor');
	const renoter = await ctx.signup('enfvisrenoter');
	const channelId = ctx.alias((await kit.must('channels/create', { name: 'wm enf visibility channel' }, author)).id, 'c:wm:enf-visibility');
	const home = await kit.post(author, { text: 'wm enf home', visibility: 'home' }, 'n:wm:enf-vis-home');
	const followers = await kit.post(author, { text: 'wm enf followers', visibility: 'followers' }, 'n:wm:enf-vis-followers');
	const localOnly = await kit.post(author, { text: 'wm enf local only', localOnly: true }, 'n:wm:enf-vis-local-only');
	const rows = [];
	try {
		let index = 0;
		for (const [name, user, params] of [
			['silenced user, public', silenced, { text: 'wm enf silenced public', visibility: 'public' }],
			['silenced user, visibility omitted', silenced, { text: 'wm enf silenced default' }],
			['silenced user, followers', silenced, { text: 'wm enf silenced followers', visibility: 'followers' }],
			['silenced user, in a channel', silenced, { text: 'wm enf silenced channel', channelId }],
			['renote of a home note as public', renoter, { renoteId: home, visibility: 'public' }],
			['quote of a home note as public', renoter, { text: 'wm enf quote of home', renoteId: home, visibility: 'public' }],
			['reply to a home note as public', renoter, { text: 'wm enf reply to home', replyId: home, visibility: 'public' }],
			['own renote of a followers note as public', author, { renoteId: followers, visibility: 'public' }],
			['renote of a local-only note', renoter, { renoteId: localOnly }],
			['reply to a local-only note', renoter, { text: 'wm enf reply to local only', replyId: localOnly }],
		]) {
			const response = await ctx.call('notes/create', params, user);
			const noteId = response.status === 200 ? ctx.alias(response.body.createdNote.id, `n:wm:enf-vis-${++index}`) : null;
			rows.push({
				name,
				requested: { visibility: params.visibility ?? null, localOnly: params.localOnly ?? null, inChannel: params.channelId != null },
				...kit.failure(response),
				row: noteId ? (await ctx.sql('SELECT visibility, "localOnly", "channelId" FROM note WHERE id = $1', [noteId]))[0] : null,
			});
		}
	} finally {
		await kit.must('admin/unsilence-user', { userId: silenced.id }, admin);
	}
	return rows;
}

async function noteAndFollowWebhooks(ctx, kit) {
	const hookPath = '/wm-enf/hook';
	ctx.loopback.route('POST', hookPath, { status: 200, type: 'text/plain', body: 'ok' });
	const owner = await ctx.signup('enfhooka');
	const actor = await ctx.signup('enfhookb');
	// The webhookCreated event reaches the process through Redis; the call's idle wait covers it.
	const hook = await kit.must('i/webhooks/create', { name: 'wm enf hook', url: `${ctx.loopback.origin}${hookPath}`, secret: 'wm-enf-hook-secret', on: ['follow', 'followed', 'note', 'reply', 'renote', 'mention'] }, owner);
	const hookId = ctx.alias(hook.id, 'wh:wm:enf');
	const start = ctx.loopback.requests.length;
	const noteId = await kit.post(owner, { text: 'wm enf hook note' }, 'n:wm:enf-hook-note');
	await kit.must('following/create', { userId: actor.id }, owner);
	await kit.must('following/create', { userId: owner.id }, actor);
	await kit.post(actor, { text: 'wm enf hook reply', replyId: noteId }, 'n:wm:enf-hook-reply');
	await kit.post(actor, { renoteId: noteId }, 'n:wm:enf-hook-renote');
	await kit.post(actor, { text: 'wm enf hook quote', renoteId: noteId }, 'n:wm:enf-hook-quote');
	await kit.post(actor, { text: '@wmenfhooka wm enf hook mention' }, 'n:wm:enf-hook-mention');
	await kit.post(owner, { text: 'wm enf hook self reply', replyId: noteId }, 'n:wm:enf-hook-self-reply');
	await kit.post(owner, { renoteId: noteId }, 'n:wm:enf-hook-self-renote');
	const received = () => ctx.loopback.requests.slice(start).filter(entry => new URL(entry.path, 'http://loopback.invalid').pathname === hookPath);
	// note x3 (own note, self reply, self renote), follow, followed, reply x2 (other user's and own),
	// mention x2 (the explicit one and the replied-to author), renote x2 (renote and quote).
	const expected = 11;
	await kit.until(() => received().length, n => n >= expected, 15000);
	await ctx.jobs.drained(ctx.queues.webhookDeliver).catch(() => { /* the deliveries that arrived are recorded */ });
	const view = entry => {
		let body = entry.body;
		if (typeof body === 'string') {
			try { body = JSON.parse(body); } catch { /* recorded as text */ }
		}
		const payload = body?.body ?? {};
		return {
			method: entry.method,
			headers: {
				...entry.headers,
				'user-agent': maskVersion(entry.headers['user-agent']),
				'x-misskey-hook-id': entry.allHeaders['x-misskey-hook-id'] ?? null,
				'x-misskey-host': entry.allHeaders['x-misskey-host'] ?? null,
			},
			body: body && typeof body === 'object' ? {
				type: body.type ?? null,
				hookId: body.hookId ?? null,
				userId: body.userId ?? null,
				eventId: typeof body.eventId === 'string' ? '<uuid>' : body.eventId ?? null,
				createdAt: typeof body.createdAt === 'number' ? '<epoch>' : body.createdAt ?? null,
				...(payload.note ? { note: pick(payload.note, ['id', 'text', 'userId', 'replyId', 'renoteId', 'visibility']) } : {}),
				...(payload.user ? { user: pick(payload.user, ['id', 'username', 'host', 'isFollowing', 'isFollowed']) } : {}),
			} : body,
		};
	};
	// Arrival order depends on the queue's concurrency: sorted by event type, then by the note or user.
	const key = entry => `${entry.body?.type ?? ''} ${kit.label(entry.body?.note?.id ?? entry.body?.user?.id ?? '')}`;
	const requests = received().map(view).sort((a, b) => key(a).localeCompare(key(b)));
	const latestStatus = (await ctx.sql('SELECT "latestStatus" FROM webhook WHERE id = $1', [hookId]))[0]?.latestStatus ?? null;
	await kit.must('i/webhooks/delete', { webhookId: hookId }, owner);
	return { expected, received: requests.length, requests, latestStatus };
}

async function anonymousResetDb(ctx, kit) {
	const nodeEnvs = await applicationNodeEnvs(ctx.f);
	// The success path drops every table and runs FLUSHDB on the Redis database other fixtures share;
	// it is only taken with NODE_ENV=test, so the call is made only when the application runs otherwise.
	assert.ok(nodeEnvs.length > 0 && nodeEnvs.every(value => value === 'production'), `reset-db is only called when the application runs with NODE_ENV=production (found ${JSON.stringify(nodeEnvs)})`);
	const state = async () => ({ users: await kit.count('"user"'), notes: await kit.count('note'), meta: await kit.count('meta') });
	const before = await state();
	const response = kit.outcome(await ctx.call('reset-db', {}));
	return { applicationNodeEnv: [...new Set(nodeEnvs)], response, rowsUnchanged: isDeepStrictEqual(before, await state()) };
}

export default {
	name: 'enforcement',
	scenarios(ctx) {
		const kit = enforcementKit(ctx);
		const scenario = (name, run, phase = 'normal') => ({ name, phase, run: () => run(ctx, kit) });
		return [
			scenario('a blocked user reacts, renotes, quotes, votes, sends a message and pushes to a list', blockedActions),
			scenario('blocking/create with pending follow requests and a remote follower', blockSideEffects),
			scenario('disableLocalTimeline and disableGlobalTimeline per role over REST and streaming', disabledTimelines),
			scenario('hashtags/trend with hiddenTags', hiddenTrendTags),
			scenario('antennas/update with list and group sources', antennaSources),
			scenario('channels/update with bannerId', channelBanner),
			scenario('pages/update with eyeCatchingImageId', pageEyeCatchingImage),
			scenario('drive/files/update by the owner and by a moderator, with drive streams open', driveFileUpdated),
			scenario('notes/create visibility for a silenced user and for renotes and replies', forcedVisibility),
			scenario('note and follow webhooks deliver to the loopback receiver', noteAndFollowWebhooks),
			// Last: creates no users or notes.
			scenario('reset-db called without credentials', anonymousResetDb, 'last'),
		];
	},
};
