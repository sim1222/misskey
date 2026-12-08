/**
 * Direct and group messaging: messaging/history, messaging/messages (threads,
 * group threads, error paths and a final marking read), users/groups/joined,
 * users/groups/owned, users/groups/show and i/user-group-invites.
 *
 * Left out on purpose:
 * - messaging/messages with a remote partner and markAsRead: deliverReadActivity
 *   queues a Read delivery with random activity ids that fails and retries in
 *   the background. The remote thread is read with markAsRead:false only.
 * - Messages sent by `suspended`: the base seed suspends it before domain seeds
 *   run, so the suspended partner only receives (viewer -> suspended).
 */
import assert from 'node:assert/strict';
import { fixtureQueues, remoteActor } from '../remote-actor.mjs';

const dm = label => `messaging:dm/${label}`;
const gm = label => `messaging:gm/${label}`;
const group = key => `messaging:group/${key}`;
const invite = label => `messaging:invite/${label}`;

async function seed(f, o, { users, files, tools: { call } }) {
	const { viewer, viewer2, followee, mutual, stranger } = users;
	const messages = {};
	const keep = (alias, id, createdAt) => {
		o.alias(id, alias);
		o.alias(createdAt, `t:${alias}`);
		messages[alias.replace(/^messaging:/, '')] = { id };
	};
	const send = async (alias, from, params) => {
		const message = await call('messaging/messages/create', params, from);
		keep(alias, message.id, message.createdAt);
		return message;
	};
	// 'followee->viewer/2' is sent by followee to viewer.
	const direct = (label, params = {}) => {
		const [from, to] = label.replace(/\/.*$/, '').split('->');
		return send(dm(label), users[from], { userId: users[to].id, text: `matrix dm ${label}`, ...params });
	};
	const remove = (label, author) => call('messaging/messages/delete', { messageId: messages[label].id }, author);

	// Groups and invitations.
	const groups = {};
	const owners = {};
	for (const [key, owner] of [['main', 'viewer'], ['quiet', 'viewer'], ['transferred', 'viewer'], ['shared', 'mutual'], ['side', 'followee'], ['deleted', 'stranger'],
		['follower-invite', 'follower'], ['muted-invite', 'muted'], ['blocker-invite', 'blocker'], ['stranger-invite', 'stranger'], ['locked-invite', 'locked']]) {
		groups[key] = await call('users/groups/create', { name: `matrix group ${key}` }, users[owner]);
		owners[key] = users[owner];
		o.alias(groups[key].id, group(key));
		o.alias(groups[key].createdAt, `t:${group(key)}`);
	}
	const invitations = {};
	// users/groups/invite returns no body: the invitation and its groupInvited
	// notification are looked up, before an accept or reject deletes them.
	const invited = async (key, invitee) => {
		await call('users/groups/invite', { groupId: groups[key].id, userId: users[invitee].id }, owners[key]);
		const { rows: [row] } = await f.db.query('SELECT i.id, n.id AS "notificationId" FROM user_group_invitation i LEFT JOIN notification n ON n."userGroupInvitationId" = i.id WHERE i."userGroupId" = $1 AND i."userId" = $2', [groups[key].id, users[invitee].id]);
		assert.ok(row?.notificationId, `invitation of ${invitee} to ${key} stored with its notification`);
		const label = `${invitee}@${key}`;
		o.alias(row.id, invite(label));
		o.alias(row.notificationId, `messaging:notification/${label}`);
		invitations[label] = { id: row.id };
	};
	const answer = (key, invitee, action = 'accept') => call(`users/groups/invitations/${action}`, { invitationId: invitations[`${invitee}@${key}`].id }, users[invitee]);
	for (const member of ['followee', 'mutual', 'muted', 'blocker', 'stranger', 'follower']) {
		await invited('main', member);
		await answer('main', member);
	}
	// viewer2 accepts only after the first group messages.
	await invited('main', 'viewer2');
	await invited('quiet', 'mutual');
	await answer('quiet', 'mutual');
	await invited('transferred', 'followee');
	await answer('transferred', 'followee');
	for (const member of ['viewer', 'followee', 'viewer2']) await invited('shared', member);
	await answer('shared', 'viewer');
	await answer('shared', 'followee');
	await answer('shared', 'viewer2', 'reject');
	for (const key of ['side', 'deleted']) {
		await invited(key, 'viewer');
		await invited(key, 'viewer2');
		await answer(key, 'viewer');
	}
	// Pending invitations to viewer, issued in the reverse of group creation so
	// that invitation-id order differs from group-id order.
	for (const key of ['locked-invite', 'stranger-invite', 'blocker-invite', 'muted-invite', 'follower-invite']) await invited(key, 'viewer');

	// Inbound remote messages are the oldest partners of viewer. The base seed's
	// signing clients are not shared, so this domain registers its own actors on
	// the same hosts (remote-b is instance-muted by viewer).
	const remotes = {};
	const remoteUsers = {};
	const [inbox] = fixtureQueues(f, ['inbox']);
	try {
		for (const [role, host] of [['remote-b', 'remote-b.example.invalid'], ['remote-a', 'remote-a.example.invalid']]) {
			const id = `mxmsg${role.replace('-', '')}01`;
			remotes[role] = await remoteActor(f, { id, instanceId: `mxmsg${role.replace('-', '')}02`, username: `mxmsg${role.replace('-', '')}`, host, template: users.remote.id, inbox });
			o.alias(id, `u:messaging:${role}`);
			remoteUsers[role] = { id };
		}
		for (const [label, role] of [['remote-b->viewer', 'remote-b'], ['remote-a->viewer/1', 'remote-a'], ['remote-a->viewer/2', 'remote-a']]) {
			const { uri } = remotes[role];
			const host = new URL(uri).host;
			const slug = `messaging-${label.replace(/[^a-z0-9]+/g, '-')}`;
			const object = { id: `https://${host}/notes/${slug}`, type: 'Note', attributedTo: uri, to: [`${f.base}/users/${viewer.id}`], cc: [], content: `<p>matrix dm ${label}</p>`, _misskey_talk: true, attachment: [], tag: [] };
			await remotes[role].post({ '@context': 'https://www.w3.org/ns/activitystreams', id: `https://${host}/activities/${slug}`, type: 'Create', actor: uri, object });
			// The inbox job does not await message creation.
			await f.idle();
			const { rows: [row] } = await f.db.query('SELECT id, "createdAt" FROM messaging_message WHERE uri = $1', [object.id]);
			assert.ok(row, `${label} message stored`);
			keep(dm(label), row.id, row.createdAt.toISOString());
		}
	} finally { await inbox.close(); }

	// Local direct messages, oldest partner first. viewer -> blocker and
	// blocked -> viewer are refused (YOU_HAVE_BEEN_BLOCKED), so they do not exist.
	for (const label of ['viewer->suspended', 'viewer->blocked', 'blocker->viewer', 'viewer->locked', 'stranger->viewer', 'viewer->stranger',
		'muted->viewer', 'viewer->muted', 'muted->viewer2', 'follower->viewer', 'viewer2->viewer', 'mutual->viewer', 'viewer->mutual/deleted']) await direct(label);
	// viewer's only delete (messages/delete allows one per second per user).
	await remove('dm/viewer->mutual/deleted', viewer);
	// The followee thread has more rows than the default limit, attachments, a
	// file-only message and a deleted one (followee's only delete).
	await direct('followee->viewer/1');
	await direct('viewer->followee/1');
	await direct('followee->viewer/file', { fileId: files['followee/sensitive'].id });
	await direct('viewer->followee/file-only', { text: undefined, fileId: files['viewer/image'].id });
	await direct('followee->viewer/2');
	await direct('followee->viewer/deleted');
	await remove('dm/followee->viewer/deleted', followee);
	for (const label of ['viewer->followee/2', 'followee->viewer/3', 'viewer->followee/3', 'followee->viewer/4', 'viewer->followee/4', 'followee->viewer/5']) await direct(label);
	// Read state differs in both directions of the thread.
	await call('messaging/messages/read', { messageId: messages['dm/followee->viewer/1'].id }, viewer);
	await call('messaging/messages/read', { messageId: messages['dm/viewer->followee/1'].id }, followee);

	// Group messages. stranger and follower post before they are pulled or leave,
	// viewer2 joins after the first three, and blocker and muted post as members.
	const say = (key, who, { label = who, ...params } = {}) => send(gm(`${key}/${label}`), users[who], { groupId: groups[key].id, text: `matrix group ${key} ${label}`, ...params });
	await say('main', 'stranger');
	await say('main', 'follower');
	await say('main', 'viewer', { label: 'viewer-1' });
	await answer('main', 'viewer2');
	await say('main', 'followee', { label: 'followee-file', fileId: files['followee/image'].id });
	await say('main', 'mutual');
	await say('main', 'viewer2');
	await say('main', 'blocker');
	await say('main', 'mutual', { label: 'mutual-deleted' });
	// mutual's only delete.
	await remove('gm/main/mutual-deleted', mutual);
	await say('main', 'viewer', { label: 'viewer-2' });
	// Latest per group for viewer's group history: shared, side, main, transferred.
	// The two newest share a group, so a limit applied before picking one per group shows.
	await say('transferred', 'viewer');
	await say('main', 'muted');
	await say('side', 'followee');
	await say('shared', 'mutual');
	await say('shared', 'viewer');
	// viewer's invitation to this group is still pending.
	await say('follower-invite', 'follower');
	await say('deleted', 'stranger');

	// Membership changes.
	await call('users/groups/delete', { groupId: groups.deleted.id }, stranger);
	await call('users/groups/pull', { groupId: groups.main.id, userId: stranger.id }, viewer);
	await call('users/groups/leave', { groupId: groups.main.id }, users.follower);
	await call('users/groups/transfer', { groupId: groups.transferred.id, userId: followee.id }, viewer);
	for (const reader of [followee, mutual]) await call('messaging/messages/read', { messageId: messages['gm/main/viewer-1'].id }, reader);
	// The marking reads of the final section find nothing left to mark, so their
	// two reads match: the threads are marked here, through the same endpoint.
	await call('messaging/messages', { userId: mutual.id }, viewer);
	await call('messaging/messages', { groupId: groups.main.id, limit: 100 }, viewer2);

	// History picks the newest message per thread; equal times would make that choice arbitrary.
	const { rows: ties } = await f.db.query('SELECT "createdAt" FROM messaging_message GROUP BY 1 HAVING count(*) > 1');
	assert.deepEqual(ties, [], 'messaging messages need distinct creation times');
	return { messaging: { users: remoteUsers, groups, invitations, messages } };
}

// Packed groups list userIds from a findBy without ORDER BY.
const sortMembers = group => group && { ...group, userIds: [...group.userIds].sort() };
const sortGroups = body => Array.isArray(body) ? body.map(row => row?.userIds ? sortMembers(row) : row?.group ? { ...row, group: sortMembers(row.group) } : row) : sortMembers(body);

const failsWith = code => ({ status: 400, paging: 'none', verify: body => body?.error?.code === code ? [] : [`expected ${code}, got ${JSON.stringify(body?.error?.code)}`] });

const specs = ({ users, messaging }) => {
	const { groups, messages } = messaging;
	const partners = { ...users, ...messaging.users };
	const thread = (partner, viewers = ['viewer']) => ({ endpoint: 'messaging/messages', label: `with ${partner}`, params: { userId: partners[partner].id, markAsRead: false }, viewers, dates: false });
	const groupThread = (key, viewers) => ({ endpoint: 'messaging/messages', label: `of ${key} group`, params: { groupId: groups[key].id, markAsRead: false }, viewers, dates: false });
	const show = (key, viewers, owner, members) => ({
		endpoint: 'users/groups/show', label: `of ${key}`, params: { groupId: groups[key].id }, viewers, fullLimit: null, paging: 'none', canonical: sortGroups,
		verify: body => {
			const problems = body.ownerId === users[owner].id ? [] : [`owner should be ${owner}`];
			// verify sees the raw body, whose userIds are unordered.
			const expected = members.map(name => users[name].id).sort();
			if (JSON.stringify([...body.userIds].sort()) !== JSON.stringify(expected)) problems.push(`members should be ${members.join(', ')}`);
			return problems;
		},
	});
	const groupList = { fullLimit: null, paging: 'none', order: 'unordered', canonical: sortGroups };
	return [
		// No cursors: each iteration takes the newest message outside the threads found so far.
		// The full read uses limit=100, so the limit extras are recorded but leave the full list as is.
		{
			endpoint: 'messaging/history', viewers: ['viewer', 'viewer2', 'muted', 'stranger', 'lonely'], flags: { group: false }, paging: 'none', order: { ties: row => row.createdAt }, canonical: sortGroups,
			extra: [{ label: 'limit=2', params: { limit: 2 } }, { label: 'limit=100', params: { limit: 100 } }, { label: 'group limit=2', params: { group: true, limit: 2 } }],
		},
		// userId takes precedence over groupId.
		{ ...thread('followee'), extra: [{ label: 'groupId=main', params: { groupId: groups.main.id } }] },
		thread('viewer', ['followee']),
		...['stranger', 'mutual', 'muted', 'blocker', 'blocked', 'suspended', 'remote-a', 'lonely'].map(partner => thread(partner)),
		groupThread('main', ['viewer', 'viewer2']),
		groupThread('shared', ['viewer']),
		// Pulled, departed and never-invited users.
		{ ...groupThread('main', ['stranger', 'follower', 'lonely']), ...failsWith('GROUP_ACCESS_DENIED') },
		{ ...groupThread('deleted', ['viewer']), ...failsWith('NO_SUCH_GROUP') },
		{ endpoint: 'messaging/messages', label: 'with a message id', params: { userId: messages['dm/viewer->mutual/deleted'].id, markAsRead: false }, viewers: ['viewer'], ...failsWith('NO_SUCH_USER') },
		{ endpoint: 'users/groups/joined', viewers: ['viewer', 'viewer2', 'followee', 'mutual', 'stranger', 'lonely'], ...groupList },
		{ endpoint: 'users/groups/owned', viewers: ['viewer', 'followee', 'mutual', 'stranger', 'lonely'], ...groupList },
		show('main', ['viewer', 'followee', 'viewer2'], 'viewer', ['viewer', 'followee', 'mutual', 'muted', 'blocker', 'viewer2']),
		show('transferred', ['viewer', 'followee'], 'followee', ['viewer', 'followee']),
		show('quiet', ['mutual'], 'viewer', ['viewer', 'mutual']),
		// Pulled, departed, never invited, invited but pending, and a deleted group.
		{ endpoint: 'users/groups/show', label: 'of main', params: { groupId: groups.main.id }, viewers: ['stranger', 'follower', 'lonely'], fullLimit: null, ...failsWith('NO_SUCH_GROUP') },
		{ endpoint: 'users/groups/show', label: 'of follower-invite', params: { groupId: groups['follower-invite'].id }, viewers: ['viewer'], fullLimit: null, ...failsWith('NO_SUCH_GROUP') },
		{ endpoint: 'users/groups/show', label: 'of deleted', params: { groupId: groups.deleted.id }, viewers: ['viewer'], fullLimit: null, ...failsWith('NO_SUCH_GROUP') },
		{ endpoint: 'i/user-group-invites', viewers: ['viewer', 'viewer2', 'lonely'], dates: false, canonical: sortGroups },
		// Marking reads (markAsRead defaults to true) over threads the seed already marked.
		{ ...thread('mutual'), label: 'with mutual mark-read', params: { userId: partners.mutual.id }, settle: true },
		{ ...groupThread('main', ['viewer2']), label: 'of main group mark-read', params: { groupId: groups.main.id }, settle: true },
	];
};

const expectedShort = [
	// Every thread but followee's holds 0-2 messages; lonely has none.
	...['stranger', 'mutual', 'muted', 'blocker', 'blocked', 'suspended', 'remote-a', 'lonely'].map(partner => `messaging/messages with ${partner} as viewer flags default`),
	'messaging/messages with mutual mark-read as viewer flags default',
	'messaging/messages of shared group as viewer flags default',
	// viewer2 keeps one pending invitation; lonely was never invited.
	'i/user-group-invites as viewer2 flags default', 'i/user-group-invites as lonely flags default',
];

const expectedInert = [
	// userId takes precedence over groupId, so the thread is the same.
	'messaging/messages with followee groupId=main',
	// The full read overrides limit; the recorded default case keeps it.
	'messaging/history limit=2', 'messaging/history limit=100',
];

const expectations = [
	// One row per partner with its newest surviving message; mutes apply, group
	// messages do not appear. Instance mute, suspension and blocks do not apply (v12).
	['messaging/history as viewer flags default', {
		includes: ['followee->viewer/5', 'mutual->viewer', 'viewer2->viewer', 'follower->viewer', 'viewer->stranger', 'viewer->locked', 'blocker->viewer', 'viewer->blocked', 'viewer->suspended', 'remote-a->viewer/2', 'remote-b->viewer'].map(dm),
		excludes: [...['stranger->viewer', 'followee->viewer/1', 'remote-a->viewer/1', 'muted->viewer', 'viewer->muted', 'viewer->mutual/deleted'].map(dm), gm('main/muted')],
	}],
	// The mute filter belongs to the muter.
	['messaging/history as muted flags default', { includes: ['viewer->muted', 'muted->viewer2'].map(dm), excludes: [dm('muted->viewer')] }],
	['messaging/history as viewer2 flags default', { includes: ['viewer2->viewer', 'muted->viewer2'].map(dm), excludes: [gm('main/muted')] }],
	['messaging/history as stranger flags default', { includes: [dm('viewer->stranger')], excludes: [dm('stranger->viewer')] }],
	// Newest message per joined group, mutes not applied; a former owner stays a
	// member, a pending invitation gives no access, a deleted group is gone.
	['messaging/history as viewer group=true', {
		includes: ['shared/viewer', 'side/followee', 'main/muted', 'transferred/viewer'].map(gm),
		excludes: [...['shared/mutual', 'main/viewer-2', 'follower-invite/follower', 'deleted/stranger'].map(gm), dm('followee->viewer/5')],
	}],
	// A pending (side) and a rejected (shared) invitation give no rows; a pulled member loses the group.
	['messaging/history as viewer2 group=true', { includes: [gm('main/muted')], excludes: ['side/followee', 'shared/viewer'].map(gm) }],
	['messaging/history as stranger group=true', { excludes: ['main/muted', 'deleted/stranger'].map(gm) }],
	// Threads: the pair filter excludes other threads and group messages; deleted messages are gone.
	['messaging/messages with followee as viewer flags default', {
		includes: ['followee->viewer/1', 'viewer->followee/1', 'followee->viewer/file', 'viewer->followee/file-only', 'followee->viewer/5', 'viewer->followee/4'].map(dm),
		excludes: [dm('followee->viewer/deleted'), gm('main/followee-file'), dm('viewer->stranger')],
	}],
	['messaging/messages with viewer as followee flags default', { includes: ['followee->viewer/1', 'viewer->followee/4'].map(dm), excludes: ['viewer->stranger', 'viewer->mutual/deleted'].map(dm) }],
	// Threads apply no mute or block filter (v12), unlike history.
	['messaging/messages with muted as viewer flags default', { includes: ['muted->viewer', 'viewer->muted'].map(dm), excludes: [dm('muted->viewer2')] }],
	['messaging/messages with blocker as viewer flags default', { includes: [dm('blocker->viewer')] }],
	['messaging/messages with blocked as viewer flags default', { includes: [dm('viewer->blocked')] }],
	['messaging/messages with suspended as viewer flags default', { includes: [dm('viewer->suspended')] }],
	['messaging/messages with remote-a as viewer flags default', { includes: ['remote-a->viewer/1', 'remote-a->viewer/2'].map(dm), excludes: [dm('remote-b->viewer')] }],
	['messaging/messages with mutual as viewer flags default', { includes: [dm('mutual->viewer')], excludes: [dm('viewer->mutual/deleted')] }],
	// Group threads keep messages of pulled and departed members and those sent before a member joined.
	['messaging/messages of main group as viewer flags default', {
		includes: ['main/stranger', 'main/follower', 'main/blocker', 'main/muted', 'main/followee-file', 'main/viewer-1'].map(gm),
		excludes: [gm('main/mutual-deleted'), gm('shared/mutual'), dm('followee->viewer/5')],
	}],
	['messaging/messages of main group as viewer2 flags default', { includes: ['main/stranger', 'main/viewer-1'].map(gm) }],
	['messaging/messages of shared group as viewer flags default', { includes: ['shared/mutual', 'shared/viewer'].map(gm), excludes: [gm('main/muted')] }],
	// Owned groups are excluded from joined; transfer moves a group from joined to owned.
	['users/groups/joined as viewer flags default', { includes: ['shared', 'transferred', 'side'].map(group), excludes: ['main', 'quiet', 'deleted', 'follower-invite'].map(group) }],
	['users/groups/joined as followee flags default', { includes: ['main', 'shared'].map(group), excludes: ['transferred', 'side'].map(group) }],
	['users/groups/joined as mutual flags default', { includes: ['main', 'quiet'].map(group), excludes: ['shared'].map(group) }],
	['users/groups/joined as viewer2 flags default', { includes: ['main'].map(group), excludes: ['side', 'shared'].map(group) }],
	['users/groups/joined as stranger flags default', { excludes: ['main', 'stranger-invite'].map(group) }],
	['users/groups/owned as viewer flags default', { includes: ['main', 'quiet'].map(group), excludes: ['transferred', 'shared'].map(group) }],
	['users/groups/owned as followee flags default', { includes: ['transferred', 'side'].map(group), excludes: ['main'].map(group) }],
	['users/groups/owned as stranger flags default', { includes: ['stranger-invite'].map(group), excludes: ['deleted'].map(group) }],
	['users/groups/owned as mutual flags default', { includes: ['shared'].map(group), excludes: ['quiet'].map(group) }],
	// Accepted, rejected and cascaded invitations are gone; no mute or block filter (v12).
	['i/user-group-invites as viewer flags default', {
		includes: ['follower-invite', 'muted-invite', 'blocker-invite', 'stranger-invite', 'locked-invite'].map(key => invite(`viewer@${key}`)),
		excludes: ['shared', 'side', 'deleted'].map(key => invite(`viewer@${key}`)),
	}],
	['i/user-group-invites as viewer2 flags default', { includes: [invite('viewer2@side')], excludes: ['shared', 'deleted', 'main'].map(key => invite(`viewer2@${key}`)) }],
];

export default { name: 'messaging', seed, specs, expectations, expectedShort, expectedInert };
