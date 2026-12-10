import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture, requireBackend, root } from './harness.mjs';
import { Observations, verifyBaseline } from './observations.mjs';
import { coverage } from './coverage.mjs';
import { seedReadFixture } from './read-seed.mjs';
import { fixtureQueues } from './remote-actor.mjs';
import { delayedEvent, groupDeliveries, maskRacyCounters, periodicEvent } from './stream-cases.mjs';

/**
 * Streaming delivery matrix: each viewer keeps one WebSocket with the timeline,
 * main, hashtag, channel, list and antenna channels open while a fixed list of
 * actions runs one at a time. Which events reach which subscription, and their
 * packed content, are compared with stream-matrix-baseline.json. Afterwards,
 * fresh users pin how the server answers the handshake (suspended and unknown
 * tokens), the ping message and a suspension while connected.
 */
const { WebSocket } = requireBackend('ws');
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

const f = await fixture({ output: 'stream-matrix' });
const o = new Observations(f.base);
let completed = false;
const sockets = [];
try {
	const seed = await seedReadFixture(f, o);
	const { users, notes, channels, lists, antennas, remotes, tools: { call, post, upload } } = seed;
	// Stream connections read the muted words when they connect, so these are set before connecting.
	// The last regular expression is fullwidth lowercase with the i flag.
	await call('i/update', { mutedWords: [['mxmuteword'], '/mxsecret\\d+/', '/ミス+キー/i', '/\uFF4D\uFF49\uFF53\uFF53\uFF4B\uFF45\uFF59/i'] }, users.viewer);
	await delay(2500);
	await f.idle();

	const timelines = [['home', 'homeTimeline'], ['local', 'localTimeline'], ['hybrid', 'hybridTimeline'], ['global', 'globalTimeline']];
	const shared = [['hashtag', 'hashtag', { q: [['matrix']] }], ['channel-followed', 'channel', { channelId: channels.followed.id }], ['channel-unfollowed', 'channel', { channelId: channels.unfollowed.id }]];
	const viewerAntenna = ['viewer-antenna', 'antenna', { antennaId: antennas.viewer.id }];
	const viewerList = ['viewer-list', 'userList', { listId: lists.viewer.id }];
	// The fourth element marks subscriptions the server refuses (credential channels without a user).
	const subscriptions = {
		viewer: [...timelines, ['main', 'main'], ...shared, ['list', 'userList', { listId: lists.viewer.id }], ['antenna', 'antenna', { antennaId: antennas.viewer.id }], ['drive', 'drive'], ['messaging', 'messaging', { otherparty: users.mutual.id }]],
		viewer2: [...timelines, ['main', 'main'], ...shared, ['list', 'userList', { listId: lists.viewer2.id }], ['antenna', 'antenna', { antennaId: antennas.viewer2.id }]],
		// Antenna channels check neither a credential nor the owner; list channels check the owner.
		stranger: [...timelines, ['main', 'main'], ...shared, viewerAntenna, viewerList],
		lonely: [['home', 'homeTimeline'], ['hybrid', 'hybridTimeline'], ['main', 'main']],
		anonymous: [['local', 'localTimeline'], ['global', 'globalTimeline'], ...shared, viewerAntenna, viewerList, ['home', 'homeTimeline', {}, 'refused'], ['main', 'main', {}, 'refused']],
	};

	let action = 'connect';
	let lastMessage = performance.now();
	const received = [];
	const unknown = [];
	const socketOf = {};
	for (const [viewer, channelList] of Object.entries(subscriptions)) {
		const socket = new WebSocket(`${f.base.replace('http:', 'ws:')}/streaming${viewer === 'anonymous' ? '' : `?i=${users[viewer].token}`}`);
		sockets.push(socket);
		await once(socket, 'open');
		const connected = new Set();
		socket.on('message', data => {
			lastMessage = performance.now();
			const message = JSON.parse(data.toString());
			if (message.type === 'connected') { connected.add(message.body.id); return; }
			const [subscription, type, body] = message.type === 'channel' ? [message.body.id, message.body.type, message.body.body] : ['socket', message.type, message.body];
			received.push({ action, subscription: `${viewer} ${subscription}`, type, body });
		});
		for (const [id, channel, params = {}] of channelList) socket.send(JSON.stringify({ type: 'connect', body: { channel, id, params, pong: true } }));
		const expected = channelList.filter(([, , , refused]) => refused !== 'refused').map(([id]) => id);
		const deadline = performance.now() + 10000;
		while (!expected.every(id => connected.has(id))) {
			assert.ok(performance.now() < deadline, `${viewer}: channels did not connect (${[...connected].join(', ')})`);
			await delay(20);
		}
		socketOf[viewer] = { socket, connected };
	}
	// Connections load their following, muting and blocking sets after connecting.
	await f.idle();
	await delay(300);
	o.record('stream connected subscriptions', Object.fromEntries(Object.entries(socketOf).map(([viewer, { connected }]) => [viewer, [...connected].sort()])));
	// Note updates reach only sockets that subscribed to the note.
	const subscribeNote = (viewer, id) => socketOf[viewer].socket.send(JSON.stringify({ type: 'subNote', body: { id } }));
	subscribeNote('viewer', notes['viewer/public'].id);

	// New notifications get aliases named after their content so that ids from one action keep stable names.
	const aliasNotifications = async () => {
		const { rows } = await f.db.query('SELECT id, type, "notifieeId", "notifierId", "noteId" FROM notification ORDER BY id');
		for (const row of rows) if (!o.aliases.has(row.id)) {
			const name = value => value ? (o.aliases.get(value) ?? value).replace(/^<|>$/g, '') : '-';
			o.alias(row.id, `nt:stream:${name(row.notifieeId)}/${row.type}/${name(row.notifierId)}/${name(row.noteId)}`);
		}
	};
	const aliasMessages = async () => {
		const { rows } = await f.db.query('SELECT id, "userId", "recipientId" FROM messaging_message ORDER BY id');
		for (const [index, row] of rows.entries()) if (!o.aliases.has(row.id)) o.alias(row.id, `msg:stream:${index}`);
	};
	// Each action finishes, including the deliveries it publishes, before the next one starts.
	const quiet = async () => {
		await f.idle();
		const deadline = performance.now() + 5000;
		while (performance.now() - lastMessage < 200 && performance.now() < deadline) await delay(20);
		await aliasNotifications();
		await aliasMessages();
	};
	const [inbox] = fixtureQueues(f, ['inbox']);
	const actions = [];
	const run = async (label, perform) => {
		actions.push(label);
		action = label;
		await perform();
		await quiet();
	};
	const remoteNote = (role, { suffix = 'public', content = `<p>${role} stream matrix</p>`, tag = [] } = {}) => async () => {
		const host = new URL(remotes[role].uri).host;
		const object = { id: `https://${host}/notes/stream-${suffix}`, type: 'Note', attributedTo: remotes[role].uri, to: ['https://www.w3.org/ns/activitystreams#Public'], cc: [], content, published: new Date(Date.now() - 5).toISOString(), attachment: [], tag };
		await remotes[role].post({ '@context': 'https://www.w3.org/ns/activitystreams', id: `https://${host}/activities/create-stream-${suffix}`, type: 'Create', actor: remotes[role].uri, object }, { queue: inbox });
		await f.idle();
		const { rows: [row] } = await f.db.query('SELECT id FROM note WHERE uri = $1', [object.id]);
		assert.ok(row, `${role} stream note stored`);
		o.alias(row.id, `n:stream:${role}/${suffix}`);
	};
	const { viewer, viewer2, followee, mutual, stranger, muted, blocker, blocked, lonely, locked } = users;
	try {
		// Per-subscriber packing: viewer reacted to and voted on notes that are then renoted, quoted and
		// replied to, so the nested copies differ between subscribers.
		await run('viewer reacts to followee public', () => call('notes/reactions/create', { noteId: notes['followee/public'].id, reaction: '👍' }, viewer));
		await run('viewer votes on mutual poll', () => call('notes/polls/vote', { noteId: notes['mutual/poll'].id, choice: 0 }, viewer));
		await run('followee public', async () => { await post('stream:followee/public', followee, { text: 'stream followee public #matrix' }); subscribeNote('viewer', notes['stream:followee/public'].id); });
		await run('followee home', () => post('stream:followee/home', followee, { text: 'stream followee home', visibility: 'home' }));
		await run('followee followers', () => post('stream:followee/followers', followee, { text: 'stream followee followers', visibility: 'followers' }));
		await run('followee specified to viewer', () => post('stream:followee/specified', followee, { text: 'stream followee specified', visibility: 'specified', visibleUserIds: [viewer.id] }));
		await run('followee local-only', () => post('stream:followee/local-only', followee, { text: 'stream followee local only', localOnly: true }));
		await run('stranger public', () => post('stream:stranger/public', stranger, { text: 'stream stranger public #matrix' }));
		await run('stranger followers', () => post('stream:stranger/followers', stranger, { text: 'stream stranger followers', visibility: 'followers' }));
		await run('locked followers', () => post('stream:locked/followers', locked, { text: 'stream locked followers', visibility: 'followers' }));
		// Hashtag and antenna channels on non-public notes.
		await run('stranger followers tagged', () => post('stream:stranger/followers-tagged', stranger, { text: 'stream stranger followers #matrix', visibility: 'followers' }));
		await run('followee home tagged', () => post('stream:followee/home-tagged', followee, { text: 'stream followee home #matrix', visibility: 'home' }));
		await run('followee specified tagged to viewer', () => post('stream:followee/specified-tagged', followee, { text: 'stream followee specified #matrix', visibility: 'specified', visibleUserIds: [viewer.id] }));
		await run('muted public', () => post('stream:muted/public', muted, { text: 'stream muted public #matrix' }));
		await run('blocker public', () => post('stream:blocker/public', blocker, { text: 'stream blocker public #matrix' }));
		await run('blocked public', () => post('stream:blocked/public', blocked, { text: 'stream blocked public #matrix' }));
		await run('followee reply to stranger', () => post('stream:followee/reply-to-stranger', followee, { text: 'stream reply to stranger', replyId: notes['stranger/public'].id }));
		await run('followee self reply', () => post('stream:followee/self-reply', followee, { text: 'stream self reply', replyId: notes['followee/public'].id }));
		await run('followee reply to muted', () => post('stream:followee/reply-to-muted', followee, { text: 'stream reply to muted', replyId: notes['muted/public'].id }));
		await run('followee reply to remote-b', () => post('stream:followee/reply-to-remote-b', followee, { text: 'stream reply to remote-b', replyId: notes['remote-b/public'].id }));
		await run('stranger reply to viewer', () => post('stream:stranger/reply-to-viewer', stranger, { text: 'stream reply to viewer', replyId: notes['viewer/public'].id }));
		await run('mutual reply to viewer', () => post('stream:mutual/reply-to-viewer', mutual, { text: 'stream mutual reply to viewer', replyId: notes['viewer/public'].id }));
		await run('viewer2 replies to stranger followers', () => post('stream:viewer2/reply-to-stranger-followers', viewer2, { text: 'stream reply to a followers note #matrix', replyId: notes['stranger/followers'].id }));
		await run('followee renote stranger', () => post('stream:followee/renote-stranger', followee, { renoteId: notes['stranger/public'].id }));
		await run('followee renote muted', () => post('stream:followee/renote-muted', followee, { renoteId: notes['muted/public'].id }));
		await run('followee renote blocker', () => post('stream:followee/renote-blocker', followee, { renoteId: notes['blocker/public'].id }));
		await run('followee renote remote-b', () => post('stream:followee/renote-remote-b', followee, { renoteId: notes['remote-b/public'].id }));
		await run('mutual renotes followee public', () => post('stream:mutual/renote-followee', mutual, { renoteId: notes['followee/public'].id }));
		await run('followee quotes mutual poll', () => post('stream:followee/quote-poll', followee, { text: 'stream quote of a poll #matrix', renoteId: notes['mutual/poll'].id }));
		await run('mutual quote viewer', () => post('stream:mutual/quote-viewer', mutual, { text: 'stream quote of viewer', renoteId: notes['viewer/public'].id }));
		await run('mutual poll', () => post('stream:mutual/poll', mutual, { text: 'stream poll #matrix', poll: { choices: ['a', 'b'] } }));
		await run('followee muted word', () => post('stream:followee/muted-word', followee, { text: 'stream mxmuteword #matrix' }));
		await run('followee regex muted', () => post('stream:followee/regex-muted', followee, { text: 'stream mxsecret7 #matrix' }));
		await run('followee japanese regex muted', () => post('stream:followee/ja-regex-muted', followee, { text: 'stream ミススキー #matrix' }));
		await run('followee japanese regex not muted', () => post('stream:followee/ja-regex-unmuted', followee, { text: 'stream ミキー #matrix' }));
		await run('followee fullwidth case-insensitive muted', () => post('stream:followee/fw-muted', followee, { text: 'stream \uFF2D\uFF29\uFF33\uFF33\uFF2B\uFF25\uFF39 #matrix' }));
		await run('followee in followed channel', () => post('stream:followee/channel-followed', followee, { text: 'stream followed channel', channelId: channels.followed.id }));
		await run('stranger in unfollowed channel', () => post('stream:stranger/channel-unfollowed', stranger, { text: 'stream unfollowed channel', channelId: channels.unfollowed.id }));
		await run('remote public', remoteNote('remote'));
		await run('remote-b public', remoteNote('remote-b'));
		await run('remote-b mentions viewer', remoteNote('remote-b', { suffix: 'mention', content: '<p>@mxviewer stream remote mention</p>', tag: [{ type: 'Mention', href: `${f.base}/users/${viewer.id}`, name: '@mxviewer' }] }));
		await run('stranger mentions viewer', () => post('stream:stranger/mention-viewer', stranger, { text: '@mxviewer stream mention' }));
		await run('stranger reacts to viewer', () => call('notes/reactions/create', { noteId: notes['viewer/public'].id, reaction: '👍' }, stranger));
		await run('muted reacts to viewer', () => call('notes/reactions/create', { noteId: notes['viewer/public'].id, reaction: '🎉' }, muted));
		await run('lonely follows viewer', () => call('following/create', { userId: viewer.id }, lonely));
		// The subscriber's own posts, and the home reply rule for replies to and by the subscriber.
		await run('viewer public', () => post('stream:viewer/public', viewer, { text: 'stream viewer public #matrix' }));
		await run('viewer followers', () => post('stream:viewer/followers', viewer, { text: 'stream viewer followers', visibility: 'followers' }));
		await run('viewer specified to mutual', () => post('stream:viewer/specified', viewer, { text: 'stream viewer specified', visibility: 'specified', visibleUserIds: [mutual.id] }));
		await run('viewer reply to stranger', () => post('stream:viewer/reply-to-stranger', viewer, { text: 'stream viewer reply', replyId: notes['stranger/public'].id }));
		await run('viewer2 public', () => post('stream:viewer2/public', viewer2, { text: 'stream viewer2 public' }));
		await run('stranger reacts to viewer2', () => call('notes/reactions/create', { noteId: notes['stream:viewer2/public'].id, reaction: '👍' }, stranger));
		await run('viewer uploads a file', () => upload('stream:viewer/upload', viewer, Buffer.from('stream drive file\n'), 'text/plain', 'stream.txt'));
		await run('mutual messages viewer', () => call('messaging/messages/create', { userId: viewer.id, text: 'stream message' }, mutual));
		await run('followee deletes public', () => call('notes/delete', { noteId: notes['stream:followee/public'].id }, followee));
		// The 2-second unread timers read mutes and read state when they fire, so they finish before any state change.
		const settleTimers = async () => { await delay(2500); await quiet(); };
		await settleTimers();
		// Connections update their sets from user events while connected.
		await run('viewer mutes stranger', () => call('mute/create', { userId: stranger.id }, viewer));
		await run('stranger public while muted', () => post('stream:stranger/public-muted', stranger, { text: 'stream stranger while muted #matrix' }));
		await run('stranger mentions viewer while muted', () => post('stream:stranger/mention-viewer-muted', stranger, { text: '@mxviewer stream mention while muted' }));
		await run('stranger reacts to viewer while muted', () => call('notes/reactions/create', { noteId: notes['viewer/home'].id, reaction: '👍' }, stranger));
		await settleTimers();
		await run('viewer unmutes stranger', () => call('mute/delete', { userId: stranger.id }, viewer));
		await run('viewer follows stranger', () => call('following/create', { userId: stranger.id }, viewer));
		await run('stranger public while followed', () => post('stream:stranger/public-followed', stranger, { text: 'stream stranger while followed' }));
		await run('viewer unfollows stranger', () => call('following/delete', { userId: stranger.id }, viewer));
		await run('stranger public after unfollow', () => post('stream:stranger/public-unfollowed', stranger, { text: 'stream stranger after unfollow' }));
		await run('viewer2 follows the unfollowed channel', () => call('channels/follow', { channelId: channels.unfollowed.id }, viewer2));
		await run('stranger in unfollowed channel after follow', () => post('stream:stranger/channel-unfollowed-2', stranger, { text: 'stream unfollowed channel again', channelId: channels.unfollowed.id }));
		await run('viewer adds a muted word', () => call('i/update', { mutedWords: [['mxmuteword'], '/mxsecret\\d+/', ['mxlive']] }, viewer));
		await run('followee posts the new muted word', () => post('stream:followee/live-muted', followee, { text: 'stream mxlive #matrix' }));
		// List channels refresh their members every 5 seconds.
		await run('viewer adds mutual to the list', async () => { await call('users/lists/push', { listId: lists.viewer.id, userId: mutual.id }, viewer); await delay(5500); });
		await run('mutual public after listed', () => post('stream:mutual/public-listed', mutual, { text: 'stream mutual listed' }));
		await run('viewer2 blocks viewer', () => call('blocking/create', { userId: viewer.id }, viewer2));
		await run('viewer2 public after blocking', () => post('stream:viewer2/public-blocking', viewer2, { text: 'stream viewer2 blocking #matrix' }));
	} finally { await inbox.close(); }
	// Unread events come from 2-second timers; wait for the last ones.
	action = 'after';
	await delay(2500);
	await quiet();

	// Some unread events carry a bare note id as their body.
	const unknownIds = received.flatMap(event => o.unknownIdentities(typeof event.body === 'string' ? { id: event.body } : event.body).map(id => `${event.action} ${event.subscription} ${event.type}: ${id}`));
	unknown.push(...unknownIds);
	assert.deepEqual(unknown, [], 'ids outside the seed in stream events');
	// Periodic events (channel typers) only show that the subscription is alive.
	const alive = new Set(received.filter(event => periodicEvent(event.type)).map(event => `${event.subscription} ${event.type}`));
	const keyed = received.filter(event => !periodicEvent(event.type)).map(event => {
		const body = maskRacyCounters(o.normalize(event.body), event.type);
		return { ...event, key: JSON.stringify([body?.id ?? null, digest(body)]) };
	});
	const immediate = groupDeliveries(keyed.filter(event => !delayedEvent(event.type)), ['connect', ...actions, 'after']);
	const later = groupDeliveries(keyed.filter(event => delayedEvent(event.type)).map(event => ({ ...event, action: 'any' })), ['any']);
	const names = Object.entries(subscriptions).flatMap(([viewerName, list]) => [...list.map(([id]) => `${viewerName} ${id}`), `${viewerName} socket`]);
	for (const name of names) {
		o.record(`stream ${name}`, immediate[name] ?? []);
		o.record(`stream ${name} delayed`, later[name]?.[0]?.[1] ?? []);
	}
	o.record('stream periodic events', [...alive].sort());

	// Each delivery shape must change what at least one subscription receives.
	const typesOf = (name, label) => new Set(((immediate[name] ?? []).find(([action]) => action === label)?.[1] ?? []).map(([type]) => type));
	const keysOf = (name, label, type) => ((immediate[name] ?? []).find(([action]) => action === label)?.[1] ?? []).filter(([t]) => t === type).map(([, key]) => key);
	const notes_ = (deliver, skip = []) => ({ type: 'note', deliver, skip });
	const expectations = [
		['viewer home', notes_(['followee public', 'followee home', 'followee followers', 'followee specified to viewer', 'followee self reply', 'followee in followed channel', 'remote public', 'mutual reply to viewer', 'viewer public', 'viewer followers', 'viewer specified to mutual', 'viewer reply to stranger', 'stranger public while followed', 'mutual renotes followee public', 'followee japanese regex not muted'],
			['stranger public', 'muted public', 'blocker public', 'followee reply to stranger', 'followee renote muted', 'followee renote blocker', 'followee renote remote-b', 'followee reply to remote-b', 'followee muted word', 'followee regex muted', 'followee japanese regex muted', 'followee fullwidth case-insensitive muted', 'stranger in unfollowed channel', 'remote-b public', 'locked followers', 'stranger public after unfollow', 'followee posts the new muted word'])],
		['viewer2 home', notes_(['followee reply to stranger', 'followee muted word', 'followee japanese regex muted', 'followee fullwidth case-insensitive muted', 'followee renote muted', 'followee renote remote-b', 'stranger public', 'locked followers', 'stranger in unfollowed channel after follow', 'followee posts the new muted word'], ['followee in followed channel', 'stranger in unfollowed channel', 'mutual renotes followee public'])],
		['lonely home', notes_(['viewer public'], ['followee public', 'stranger public'])],
		['viewer local', notes_(['followee public', 'followee local-only', 'stranger public', 'blocked public'], ['followee home', 'followee followers', 'muted public', 'blocker public', 'remote public', 'stranger public while muted', 'stranger in unfollowed channel'])],
		['stranger local', notes_(['muted public', 'stranger public while muted'])],
		['viewer global', notes_(['remote public', 'stranger public'], ['remote-b public', 'followee in followed channel', 'followee renote remote-b'])],
		['viewer2 global', notes_(['remote-b public'])],
		['viewer hybrid', notes_(['followee home', 'stranger public', 'remote public'], ['remote-b public', 'muted public'])],
		['viewer2 hybrid', notes_(['stranger in unfollowed channel after follow'], ['stranger in unfollowed channel'])],
		// Hashtag channels apply no visibility, reply or instance-mute filter: hidden followers notes are forwarded.
		['viewer hashtag', notes_(['followee public', 'stranger public', 'mutual poll', 'stranger followers tagged', 'followee home tagged', 'viewer2 replies to stranger followers', 'viewer2 public after blocking'], ['muted public', 'blocker public', 'followee home'])],
		['anonymous hashtag', notes_(['muted public', 'blocker public', 'stranger followers tagged', 'followee specified tagged to viewer'])],
		['viewer channel-followed', notes_(['followee in followed channel'], ['stranger in unfollowed channel', 'followee public'])],
		['viewer channel-unfollowed', notes_(['stranger in unfollowed channel'], ['followee in followed channel'])],
		// List channels apply no instance mute; members added later appear after the 5-second refresh.
		['viewer list', notes_(['followee public', 'stranger public', 'blocked public', 'followee renote remote-b', 'followee reply to remote-b', 'mutual public after listed'], ['muted public', 'mutual poll'])],
		['viewer2 list', notes_(['mutual poll', 'followee public'], ['stranger public'])],
		['stranger viewer-list', notes_([], ['followee public', 'stranger public'])],
		['viewer2 antenna', notes_(['followee public', 'mutual poll'], ['stranger public'])],
		['viewer antenna', notes_(['followee public', 'stranger public', 'followee home tagged', 'stranger followers tagged'], ['muted public', 'blocker public'])],
		// Anyone can subscribe to an antenna by id, without a credential or ownership.
		['stranger viewer-antenna', notes_(['followee public', 'stranger public'])],
		['anonymous viewer-antenna', notes_(['followee public', 'muted public'])],
		['viewer main', { type: 'mention', deliver: ['stranger mentions viewer', 'followee specified to viewer'], skip: ['stranger mentions viewer while muted', 'remote-b mentions viewer'] }],
		['viewer main', { type: 'reply', deliver: ['stranger reply to viewer', 'mutual reply to viewer'] }],
		['viewer main', { type: 'renote', deliver: ['mutual quote viewer'] }],
		['viewer main', { type: 'followed', deliver: ['lonely follows viewer'] }],
		['viewer main', { type: 'notification', deliver: ['stranger reacts to viewer', 'lonely follows viewer'], skip: ['muted reacts to viewer', 'stranger reacts to viewer while muted', 'remote-b mentions viewer'] }],
		['viewer main', { type: 'messagingMessage', deliver: ['mutual messages viewer'] }],
		['viewer2 main', { type: 'notification', deliver: ['stranger reacts to viewer2'] }],
		['viewer drive', { type: 'fileCreated', deliver: ['viewer uploads a file'] }],
		['viewer messaging', { type: 'message', deliver: ['mutual messages viewer'] }],
		['viewer socket', { type: 'noteUpdated', deliver: ['stranger reacts to viewer', 'muted reacts to viewer', 'followee deletes public'] }],
	];
	const problems = [];
	for (const [name, { type, deliver = [], skip = [] }] of expectations) {
		for (const label of deliver) if (!typesOf(name, label).has(type)) problems.push(`${name} should receive ${type} for ${label}`);
		for (const label of skip) if (typesOf(name, label).has(type)) problems.push(`${name} should not receive ${type} for ${label}`);
	}
	// The same note packed for different subscribers: nested reactions, votes and hidden replies differ.
	// Hashtag channels re-pack only renotes; antenna channels re-pack the whole note for the subscriber.
	for (const [label, a, b] of [['mutual renotes followee public', 'viewer local', 'viewer2 local'], ['followee quotes mutual poll', 'viewer hashtag', 'viewer2 hashtag'], ['viewer2 replies to stranger followers', 'viewer antenna', 'stranger viewer-antenna']]) {
		const [x, y] = [keysOf(a, label, 'note'), keysOf(b, label, 'note')];
		if (!x.length || !y.length || JSON.stringify(x) === JSON.stringify(y)) problems.push(`${label}: ${a} and ${b} should receive differently packed notes`);
	}
	if (socketOf.anonymous.connected.has('home') || socketOf.anonymous.connected.has('main')) problems.push('anonymous credential channels should be refused');

	// Handshakes and socket-level messages, after every delivery above. The users created here are in no
	// follow or list of the seed, and they post nothing, so no subscription above receives anything.
	const streamUrl = token => `${f.base.replace('http:', 'ws:')}/streaming?i=${token}`;
	const handshakePassword = 'matrix-pass-24';
	// How the server answers the upgrade: it opens, refuses with an HTTP status, or does not answer in time.
	const handshake = token => new Promise(done => {
		const socket = new WebSocket(streamUrl(token));
		sockets.push(socket);
		let settled = false;
		const finish = result => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (socket.readyState === WebSocket.OPEN) socket.close();
			else socket.terminate();
			done(result);
		};
		const timer = setTimeout(() => finish({ opened: false, status: null, timedOut: true }), 2000);
		// Aborting the handshake in finish() also emits an error, which is ignored once settled.
		socket.on('error', error => finish({ opened: false, status: null, timedOut: false, error: error.code ?? error.message }));
		socket.once('open', () => finish({ opened: true, status: null, timedOut: false }));
		socket.once('unexpected-response', (request, response) => finish({ opened: false, status: response.statusCode, timedOut: false }));
	});
	o.record('stream handshake suspended token', await handshake(users.suspended.token));
	await f.idle();
	// An unknown token: whatever arrives within the timeout is pinned as v12 behavior.
	o.record('stream handshake invalid token', await handshake('0000000000000000'));
	await f.idle();

	const pinger = await call('signup', { username: 'mxstreamping', password: handshakePassword });
	const pingSocket = new WebSocket(streamUrl(pinger.token));
	sockets.push(pingSocket);
	await once(pingSocket, 'open');
	const pong = new Promise(done => {
		const timer = setTimeout(() => done(false), 10000);
		pingSocket.on('message', data => { if (data.toString() === 'pong') { clearTimeout(timer); done(true); } });
	});
	pingSocket.send('ping');
	o.record('stream handshake ping pong', { pong: await pong });
	const pingClosed = once(pingSocket, 'close');
	pingSocket.close();
	await pingClosed;
	await f.idle();

	const doomed = await call('signup', { username: 'mxstreamdoomed', password: handshakePassword });
	const doomedSocket = new WebSocket(streamUrl(doomed.token));
	sockets.push(doomedSocket);
	await once(doomedSocket, 'open');
	const doomedConnected = new Promise((done, reject) => {
		const timer = setTimeout(() => reject(new Error('mxstreamdoomed: main channel did not connect')), 10000);
		doomedSocket.on('message', data => {
			const message = JSON.parse(data.toString());
			if (message.type === 'connected' && message.body.id === 'main') { clearTimeout(timer); done(); }
		});
	});
	doomedSocket.send(JSON.stringify({ type: 'connect', body: { channel: 'main', id: 'main', params: {}, pong: true } }));
	await doomedConnected;
	await f.idle();
	// Listening before the suspension: the close frame can arrive while the call waits for idle.
	const doomedClosed = new Promise(done => {
		const timer = setTimeout(() => done({ closed: false, code: null, reason: null }), 10000);
		doomedSocket.once('close', (code, reason) => { clearTimeout(timer); done({ closed: true, code, reason: reason.toString() }); });
	});
	await call('admin/suspend-user', { userId: doomed.id }, users.admin);
	o.record('stream handshake suspend active connection', await doomedClosed);
	await f.idle();

	// Errors from different channels handling the same note may be raised in either order.
	const runtime = await f.runtimeErrors();
	o.record('unhandled runtime errors', runtime.errors.map(error => JSON.stringify(error)).sort().map(error => JSON.parse(error)));
	await writeFile(resolve(f.output, 'summary.json'), JSON.stringify({ actions: actions.length, events: received.length, problems }, null, 2) + '\n');
	assert.deepEqual(problems, [], 'delivery shapes that the matrix does not exercise');
	await verifyBaseline(o.values, f.output, resolve(root, 'scripts/regression/stream-matrix-baseline.json'));
	completed = true;
	console.log(JSON.stringify({ actions: actions.length, events: received.length }));
} finally {
	for (const socket of sockets) socket.close();
	await writeFile(resolve(f.output, 'observations.json'), JSON.stringify(o.values, null, 2) + '\n');
	await f.stop();
	await coverage(f.output, f.directory, false);
}
assert.ok(completed);
