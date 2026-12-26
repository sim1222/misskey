import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { access, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { notified, requireBackend, root } from '../harness.mjs';
import { imageFacts } from '../image-facts.mjs';
import { verifyHttpSignature } from '../loopback-server.mjs';
import { remoteActor } from '../remote-actor.mjs';

/**
 * Social and miscellaneous writes: groups, lists, abuse reports, drive files
 * (including how /files serves them and their derivatives) and folders,
 * notifications, follow invalidation and requests, service-worker
 * subscriptions, ap/show (including the alias fallback and rolled-back inserts),
 * clips, remote user refresh, messaging reads, reactions (duplicates and input
 * normalization), inbox replays of Like and Follow, unrenote, pages, promo
 * reads and the parameter echo. Every actor is a scenario-owned
 * user; base-seed users and notes are only read or targeted without change.
 *
 * Not covered: server-info (host-machine values), reset-db (its success path
 * wipes the fixture and FLUSHDBs the shared Redis), Web Push delivery (needs an
 * HTTPS push service and RFC 8291 decryption), object-storage deletion (needs an
 * S3 stub) and drive/admin stream events.
 */
const { WebSocket } = requireBackend('ws');
const AS = 'https://www.w3.org/ns/activitystreams';
const PUBLIC = `${AS}#Public`;
const antennaDefaults = { excludeKeywords: [], users: [], caseSensitive: false, withReplies: false, withFile: false, notify: false };
// Ids that pass the misskey:id format but exist nowhere; never recorded.
const unknownId = 'sounknownid0';

const pick = (object, keys) => object && typeof object === 'object' ? Object.fromEntries(keys.filter(key => key in object).map(key => [key, object[key]])) : object;
const withoutContext = ({ '@context': _context, ...activity }) => activity;
const maskVersion = agent => agent?.replace(/^Misskey\/\S+/, 'Misskey/<version>') ?? null;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const exists = path => access(path).then(() => true, () => false);
// Connection-level headers, left out of header names as o.http leaves them out.
const transportHeaders = ['date', 'connection', 'keep-alive', 'transfer-encoding'];
// Variation selectors and joiners are invisible in the recorded JSON.
const codePoints = text => typeof text === 'string' ? [...text].map(char => char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')).join(' ') : null;

/** Operations shared by the scenarios, bound to the run's ctx. */
function socialKit(ctx) {
	const label = value => ctx.o.aliases.get(value) ?? String(value);
	const kit = {
		label,
		outcome: response => ({ status: response.status, body: ctx.errorBody(response.body) }),
		/** A setup call that must succeed. */
		async must(endpoint, params, user) {
			const response = await ctx.call(endpoint, params, user);
			assert.ok([200, 204].includes(response.status), `${endpoint}: ${response.status} ${JSON.stringify(response.body).slice(0, 300)}`);
			return response.body;
		},
		sortIds: ids => [...ids].sort((a, b) => label(a).localeCompare(label(b))),
		/** Sorts rows by the aliases (or values) of the given columns. */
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
				await ctx.eventually(async () => { value = await read(); assert.ok(done(value)); }, 'social condition', timeout);
			} catch { /* recorded as is */ }
			return value;
		},
		group: body => body?.userIds ? { ...body, userIds: kit.sortIds(body.userIds) } : ctx.errorBody(body),
		async post(user, params, alias) {
			const { createdNote } = await kit.must('notes/create', params, user);
			return ctx.alias(createdNote.id, alias);
		},
		async upload(owner, bytes, name, type, folderId) {
			const form = new FormData();
			form.set('file', new Blob([bytes], { type }), name);
			if (folderId) form.set('folderId', folderId);
			return kit.must('drive/files/create', form, owner);
		},
		async createGroup(owner, name, alias) {
			const group = await kit.must('users/groups/create', { name }, owner);
			ctx.alias(group.id, alias);
			return group.id;
		},
		/** Invites (waiting for the un-awaited notification) and accepts. */
		async join(groupId, owner, member) {
			await notified(ctx.f, () => kit.must('users/groups/invite', { groupId, userId: member.id }, owner), { notifieeId: member.id, notifierId: owner.id, type: 'groupInvited' });
			const [{ id }] = await ctx.sql('SELECT id FROM user_group_invitation WHERE "userGroupId"=$1 AND "userId"=$2', [groupId, member.id]);
			await kit.must('users/groups/invitations/accept', { invitationId: id }, member);
		},
		memberIds: async groupId => kit.sortIds((await ctx.sql('SELECT "userId" FROM user_group_joining WHERE "userGroupId"=$1', [groupId])).map(row => row.userId)),
		notificationCount: async notifieeId => (await ctx.sql('SELECT count(*)::integer AS n FROM notification WHERE "notifieeId"=$1', [notifieeId]))[0].n,
		/** notifications/create, waiting for the un-awaited insert so ids stay in call order. */
		async appNotification(notifiee, token, params) {
			const before = await kit.notificationCount(notifiee.id);
			const response = await ctx.call('notifications/create', params, { token });
			await kit.until(() => kit.notificationCount(notifiee.id), count => count > before);
			return kit.outcome(response);
		},
		unread: async (user, field) => (await ctx.call('i', {}, user)).body?.[field] ?? null,
		/**
		 * Captures the deliver jobs `action` queues for the local actor, then either
		 * delivers them (loopback inboxes) or removes them (.invalid hosts retry for minutes).
		 */
		async deliveries(actorId, count, action, { deliver = false } = {}) {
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
			let outcomes = null;
			try {
				if (deliver) outcomes = await ctx.jobs.release(queue, jobs);
				else await ctx.jobs.remove(jobs);
			} finally {
				if (!deliver) await ctx.jobs.release(queue);
			}
			return {
				response,
				jobs: jobs.map((job, index) => ({
					to: job.data.to,
					user: job.data.user,
					content: withoutContext(job.data.content),
					...(outcomes ? { status: outcomes[index].status, result: outcomes[index].result ?? outcomes[index].reason ?? null } : {}),
				})),
			};
		},
		/** A main-channel WebSocket for one user; `next` resolves to null when no event arrives. */
		async mainStream(user) {
			const socket = new WebSocket(`${ctx.f.base.replace('http:', 'ws:')}/streaming?i=${user.token}`);
			const events = [];
			let connected = false;
			socket.on('message', data => {
				const message = JSON.parse(String(data));
				if (message.type === 'connected' && message.body?.id === 'social-main') connected = true;
				else if (message.type === 'channel' && message.body?.id === 'social-main') events.push({ type: message.body.type, body: message.body.body });
			});
			await once(socket, 'open');
			socket.send(JSON.stringify({ type: 'connect', body: { channel: 'main', id: 'social-main', params: {}, pong: true } }));
			await ctx.eventually(() => assert.ok(connected), 'main channel connected');
			return {
				next: async (type, predicate = () => true) => (await kit.until(() => events.find(event => event.type === type && predicate(event.body)), Boolean))?.body ?? null,
				count: type => events.filter(event => event.type === type).length,
				bodies: type => events.filter(event => event.type === type).map(event => event.body),
				close: () => socket.terminate(),
			};
		},
		/**
		 * A DB cascade removes antennas without the antennaDeleted event, so the
		 * process keeps them in memory. Publishing the event drops the stale copy.
		 */
		forgetAntenna: id => ctx.f.redis.publish(new URL(ctx.f.base).host, JSON.stringify({ channel: 'internal', message: { type: 'antennaDeleted', body: { id } } })),
	};
	return kit;
}

async function invitationReject(ctx, kit) {
	const owner = await ctx.signup('sogrowner');
	const invitee = await ctx.signup('sogrinvitee');
	const other = await ctx.signup('sogrother');
	const groupId = await kit.createGroup(owner, 'wm reject group', 'g:wm/reject');
	const invitations = {};
	for (const [name, user] of [['reject', invitee], ['reject-2', other]]) {
		await notified(ctx.f, () => kit.must('users/groups/invite', { groupId, userId: user.id }, owner), { notifieeId: user.id, notifierId: owner.id, type: 'groupInvited' });
		const [{ id }] = await ctx.sql('SELECT id FROM user_group_invitation WHERE "userGroupId"=$1 AND "userId"=$2', [groupId, user.id]);
		invitations[name] = ctx.alias(id, `inv:wm/${name}`);
	}
	const reject = (invitationId, user) => ctx.call('users/groups/invitations/reject', { invitationId }, user).then(kit.outcome);
	const responses = {
		reject: await reject(invitations.reject, invitee),
		again: await reject(invitations.reject, invitee),
		byNonInvitee: await reject(invitations['reject-2'], owner),
	};
	return {
		responses,
		invitations: kit.sortRows(await ctx.sql('SELECT id, "userId" FROM user_group_invitation WHERE "userGroupId"=$1', [groupId]), 'id'),
		memberIds: await kit.memberIds(groupId),
		// The groupInvited notification goes with the invitation (ON DELETE CASCADE).
		notifications: kit.sortRows(await ctx.sql('SELECT "notifieeId", type, "userGroupInvitationId" FROM notification WHERE "notifieeId" = ANY($1)', [[invitee.id, other.id]]), 'notifieeId'),
		inviteeInvites: (await ctx.call('i/user-group-invites', {}, invitee)).body,
		group: kit.group((await ctx.call('users/groups/show', { groupId }, owner)).body),
	};
}

async function groupTransfer(ctx, kit) {
	const owner = await ctx.signup('sogtowner');
	const member = await ctx.signup('sogtmember');
	const other = await ctx.signup('sogtother');
	const groupId = await kit.createGroup(owner, 'wm transfer group', 'g:wm/transfer');
	await kit.join(groupId, owner, member);
	const transfer = (userId, user) => ctx.call('users/groups/transfer', { groupId, userId }, user);
	const toNonMember = kit.outcome(await transfer(other.id, owner));
	const transferred = await transfer(member.id, owner);
	const again = kit.outcome(await transfer(member.id, owner));
	const invite = async inviter => {
		const before = await kit.notificationCount(other.id);
		const response = kit.outcome(await ctx.call('users/groups/invite', { groupId, userId: other.id }, inviter));
		if (response.status === 204) await kit.until(() => kit.notificationCount(other.id), count => count > before);
		return response;
	};
	const owned = async user => (await ctx.call('users/groups/owned', {}, user)).body.map(group => group.id);
	return {
		toNonMember,
		transfer: { status: transferred.status, body: kit.group(transferred.body) },
		againByOldOwner: again,
		inviteByNewOwner: await invite(member),
		inviteByOldOwner: await invite(owner),
		groupRow: await ctx.sql('SELECT "userId", name FROM user_group WHERE id=$1', [groupId]),
		memberIds: await kit.memberIds(groupId),
		owned: { oldOwner: await owned(owner), newOwner: await owned(member) },
		joinedByOldOwner: (await ctx.call('users/groups/joined', {}, owner)).body.map(group => group.id),
	};
}

async function groupPull(ctx, kit) {
	const owner = await ctx.signup('sogpowner');
	const member = await ctx.signup('sogpmember');
	const other = await ctx.signup('sogpother');
	const groupId = await kit.createGroup(owner, 'wm pull group', 'g:wm/pull');
	for (const user of [member, other]) await kit.join(groupId, owner, user);
	const antenna = await kit.must('antennas/create', { name: 'wm group antenna', src: 'group', userGroupId: groupId, keywords: [['wmpull']], ...antennaDefaults }, member);
	ctx.alias(antenna.id, 'a:wm/group');
	// The stale antenna's error message names the member's deleted joining.
	ctx.alias((await ctx.sql('SELECT "userGroupJoiningId" FROM antenna WHERE id=$1', [antenna.id]))[0].userGroupJoiningId, 'gj:wm/pull-member');
	const antennaNotes = async () => kit.sortIds((await ctx.sql('SELECT "noteId" FROM antenna_note WHERE "antennaId"=$1', [antenna.id])).map(row => row.noteId));
	// The antenna reaches the process through a Redis event; a matching note shows it is loaded.
	await kit.post(other, { text: 'wmpull before the pull' }, 'n:wm/pull-before');
	const collected = await kit.until(antennaNotes, ids => ids.length > 0);
	ctx.alias((await kit.must('messaging/messages/create', { groupId, text: 'wm group msg' }, member)).id, 'ms:wm/pull');
	const pull = (userId, user = owner) => ctx.call('users/groups/pull', { groupId, userId }, user).then(kit.outcome);
	const responses = {
		owner: await pull(owner.id),
		nonMember: await pull(ctx.seed.users.followee.id),
		unknownUser: await pull(unknownId),
		byNonOwner: await pull(other.id, member),
		member: await pull(member.id),
	};
	const state = {
		memberIds: await kit.memberIds(groupId),
		antennaRows: await ctx.sql('SELECT id FROM antenna WHERE id=$1', [antenna.id]),
		joinedByPulledMember: (await ctx.call('users/groups/joined', {}, member)).body.map(group => group.id),
		messagesForPulledMember: kit.outcome(await ctx.call('messaging/messages', { groupId }, member)),
		messageRows: await ctx.sql('SELECT id, "groupId", reads FROM messaging_message WHERE "groupId"=$1', [groupId]),
	};
	// The stale in-memory antenna looks up its deleted joining for every later note
	// (an unhandled EntityNotFoundError); the runner records it with this scenario.
	const mark = await ctx.runtimeErrors.snapshot();
	await kit.post(other, { text: 'wmpull after the pull' }, 'n:wm/pull-after');
	const afterPull = await kit.until(() => ctx.runtimeErrors.since(mark), errors => errors.length > 0);
	await kit.forgetAntenna(antenna.id);
	const cleanMark = await ctx.runtimeErrors.snapshot();
	await kit.post(other, { text: 'wmpull after forgetting the antenna' }, 'n:wm/pull-forgotten');
	return {
		collectedBeforePull: collected,
		responses,
		...state,
		runtimeErrorsAfterPull: afterPull.length,
		runtimeErrorsAfterForget: (await ctx.runtimeErrors.since(cleanMark)).length,
		antennaNoteCount: (await ctx.sql('SELECT count(*)::integer AS n FROM antenna_note WHERE "antennaId"=$1', [antenna.id]))[0].n,
	};
}

async function listDelete(ctx, kit) {
	const owner = await ctx.signup('solsowner');
	const { followee, stranger, viewer } = ctx.seed.users;
	const list = await kit.must('users/lists/create', { name: 'wm delete list' }, owner);
	ctx.alias(list.id, 'l:wm/delete');
	ctx.alias((await kit.must('users/lists/create', { name: 'wm keep list' }, owner)).id, 'l:wm/keep');
	for (const member of [followee, stranger]) await kit.must('users/lists/push', { listId: list.id, userId: member.id }, owner);
	const antenna = await kit.must('antennas/create', { name: 'wm list antenna', src: 'list', userListId: list.id, keywords: [['wmlist']], ...antennaDefaults }, owner);
	ctx.alias(antenna.id, 'a:wm/list');
	const remove = user => ctx.call('users/lists/delete', { listId: list.id }, user).then(kit.outcome);
	const responses = { byOtherUser: await remove(viewer), delete: await remove(owner), again: await remove(owner) };
	// The cascaded antenna stays in memory; with its list gone it matches nothing.
	const mark = await ctx.runtimeErrors.snapshot();
	await kit.post(owner, { text: 'wmlist after delete' }, 'n:wm/list-probe');
	const runtimeErrorsAfterProbe = (await ctx.runtimeErrors.since(mark)).length;
	await kit.forgetAntenna(antenna.id);
	return {
		responses,
		lists: await ctx.sql('SELECT id, name FROM user_list WHERE "userId"=$1 ORDER BY name', [owner.id]),
		joiningCount: (await ctx.sql('SELECT count(*)::integer AS n FROM user_list_joining WHERE "userListId"=$1', [list.id]))[0].n,
		antennaRows: await ctx.sql('SELECT id FROM antenna WHERE id=$1', [antenna.id]),
		antennaNoteCount: (await ctx.sql('SELECT count(*)::integer AS n FROM antenna_note WHERE "antennaId"=$1', [antenna.id]))[0].n,
		antennasList: (await ctx.call('antennas/list', {}, owner)).body.map(row => row.id),
		listsList: (await ctx.call('users/lists/list', {}, owner)).body.map(row => row.id),
		runtimeErrorsAfterProbe,
	};
}

async function reportAbuse(ctx, kit) {
	const reporter = await ctx.signup('sorreporter');
	const { stranger, admin, lonely, remote } = ctx.seed.users;
	const start = ctx.smtp.messages.length;
	const report = (userId, comment) => ctx.call('users/report-abuse', { userId, comment }, reporter).then(kit.outcome);
	const mailAt = async index => (await ctx.smtp.waitFor(start + index + 1).then(messages => messages[start + index], () => null))?.normalized ?? null;
	// sendEmail re-reads meta, so each mail is awaited before withMeta restores it.
	const reports = await ctx.withMeta(ctx.smtpMeta, async () => {
		const local = await report(stranger.id, 'wm <b>bold</b><script>alert(1)</script> report');
		const localMail = await mailAt(0);
		const errors = { self: await report(reporter.id, 'wm self report'), admin: await report(admin.id, 'wm admin report'), unknown: await report(unknownId, 'wm unknown report') };
		// Mail is sent in order on fresh connections: the next mail belongs to the next report.
		const remoteReport = await report(remote.id, 'wm remote report');
		return { local, localMail, ...errors, remote: remoteReport, remoteMail: await mailAt(1) };
	});
	// EmailService.sendEmail does not check enableEmail.
	const emailDisabled = await ctx.withMeta({ ...ctx.smtpMeta, enableEmail: false }, async () => {
		const response = await report(lonely.id, 'wm report with email disabled');
		return { response, mail: await mailAt(2) };
	});
	const rows = await ctx.sql('SELECT id, "targetUserId", "targetUserHost", "reporterId", "reporterHost", "assigneeId", resolved, comment FROM abuse_user_report WHERE "reporterId"=$1 ORDER BY comment', [reporter.id]);
	rows.forEach((row, index) => ctx.alias(row.id, `rp:wm/${index + 1}`));
	const listed = (await ctx.call('admin/abuse-user-reports', { limit: 100 }, admin)).body
		.filter(row => row.reporterId === reporter.id)
		.map(row => pick(row, ['id', 'comment', 'resolved', 'targetUserId', 'reporterId', 'assigneeId']))
		.sort((a, b) => a.comment.localeCompare(b.comment));
	return { reports, emailDisabled, rows, listed };
}

async function fileDelete(ctx, kit) {
	const owner = await ctx.signup('sofdowner');
	const other = await ctx.signup('sofdother');
	const { stranger, admin } = ctx.seed.users;
	const files = {};
	for (const [name, user, bytes, type, fileName] of [
		['delete', owner, ctx.uniquePng('social delete'), 'image/png', 'wm-delete.png'],
		['keep', owner, ctx.uniquePng('social keep'), 'image/png', 'wm-keep.png'],
		['admin-target', other, Buffer.from('social admin target\n'), 'text/plain', 'wm-target.txt'],
	]) {
		const file = await kit.upload(user, bytes, fileName, type);
		ctx.alias(file.id, `f:wm/${name}`);
		const [row] = await ctx.sql('SELECT url, "thumbnailUrl", "webpublicUrl", "accessKey", "thumbnailAccessKey", "webpublicAccessKey", "storedInternal" FROM drive_file WHERE id=$1', [file.id]);
		for (const key of ['url', 'thumbnailUrl', 'webpublicUrl', 'accessKey', 'thumbnailAccessKey', 'webpublicAccessKey']) ctx.alias(row[key], `f:wm/${name}:${key}`);
		files[name] = { id: file.id, row };
	}
	const noteId = await kit.post(owner, { text: 'wm file note', fileIds: [files.delete.id] }, 'n:wm/file-note');
	const stored = ({ row }) => Object.fromEntries([['original', row.accessKey], ['thumbnail', row.thumbnailUrl && row.thumbnailAccessKey], ['webpublic', row.webpublicUrl && row.webpublicAccessKey]].filter(([, key]) => key));
	const onDisk = async file => Object.fromEntries(await Promise.all(Object.entries(stored(file)).map(async ([kind, key]) => [kind, await exists(resolve(ctx.f.directory, 'files', key))])));
	const gone = async file => ({ rows: await ctx.sql('SELECT id FROM drive_file WHERE id=$1', [file.id]), disk: await onDisk(file) });
	// InternalStorageService unlinks through an untracked fs callback.
	const settledGone = file => kit.until(() => gone(file), state => !state.rows.length && Object.values(state.disk).every(present => !present));
	const remove = (fileId, user) => ctx.call('drive/files/delete', { fileId }, user).then(kit.outcome);
	const usage = async () => (await ctx.call('drive', {}, owner)).body.usage;
	const before = { storedInternal: files.delete.row.storedInternal, disk: await onDisk(files.delete), usage: await usage() };
	const byStranger = await remove(files.keep.id, stranger);
	const byOwner = await remove(files.delete.id, owner);
	const afterOwner = await settledGone(files.delete);
	const byAdmin = await remove(files['admin-target'].id, admin);
	const afterAdmin = await settledGone(files['admin-target']);
	const again = await remove(files.delete.id, owner);
	const fileUrl = await fetch(`${ctx.f.base}/files/${files.delete.row.accessKey}`, { signal: AbortSignal.timeout(15000) });
	await fileUrl.arrayBuffer();
	return {
		before,
		responses: { byStranger, byOwner, byAdmin, again },
		afterOwner,
		afterAdmin,
		keepRows: await ctx.sql('SELECT id FROM drive_file WHERE id=$1', [files.keep.id]),
		fileUrlStatus: fileUrl.status,
		show: kit.outcome(await ctx.call('drive/files/show', { fileId: files.delete.id }, owner)),
		// The note keeps the dangling id; the pack drops the missing file.
		noteRow: await ctx.sql('SELECT "fileIds", "attachedFileTypes" FROM note WHERE id=$1', [noteId]),
		noteFiles: (await ctx.call('notes/show', { noteId }, owner)).body?.files?.map(file => file.id) ?? null,
		usageAfter: await usage(),
	};
}

async function uploadFromUrl(ctx, kit) {
	const user = await ctx.signup('sofurl');
	const served = { image: ctx.uniquePng('social url image'), second: ctx.uniquePng('social url second') };
	const url = path => `${ctx.loopback.origin}/social/files/${path}`;
	ctx.loopback.route('GET', '/social/files/image.png', { type: 'image/png', body: served.image });
	ctx.loopback.route('GET', '/social/files/second.png', { type: 'image/png', body: served.second });
	ctx.loopback.route('GET', '/social/files/missing', { status: 404, type: 'text/plain', body: 'missing' });
	ctx.loopback.route('GET', '/social/files/redirect', { status: 302, headers: { location: 'http://10.0.0.1/x' }, body: '' });
	const folder = await kit.must('drive/folders/create', { name: 'wm url folder' }, user);
	ctx.alias(folder.id, 'fo:wm/url');
	const upload = params => ctx.call('drive/files/upload-from-url', params, user).then(kit.outcome);
	const stream = await kit.mainStream(user);
	const steps = [];
	try {
		for (const [name, params] of [
			['options', { url: url('image.png'), folderId: folder.id, isSensitive: true, comment: 'wm url comment', marker: 'wm-1' }],
			['same url again (deduplicated)', { url: url('image.png'), marker: 'wm-2' }],
			['same url forced', { url: url('image.png'), force: true, marker: 'wm-3' }],
			['comment equal to the name', { url: url('second.png'), comment: 'second.png', marker: 'wm-4' }],
			['unknown folder, deduplicated before the folder check', { url: url('second.png'), folderId: unknownId, marker: 'wm-5' }],
		]) {
			const response = await upload(params);
			const event = await stream.next('urlUploadFinished', body => body.marker === params.marker);
			ctx.alias(event?.file?.id, `f:wm/url-${params.marker}`);
			steps.push({ name, response, finished: event && { marker: event.marker, fileId: event.file?.id } });
		}
		// v12 has no .catch on the background upload: a failure is an unhandled rejection and no event.
		for (const [name, params] of [
			['missing', { url: url('missing') }],
			['redirect to a blocked address', { url: url('redirect') }],
			['unknown folder, forced', { url: url('second.png'), folderId: unknownId, force: true }],
		]) {
			const mark = await ctx.runtimeErrors.snapshot();
			const response = await upload(params);
			const errors = await kit.until(() => ctx.runtimeErrors.since(mark), found => found.length > 0);
			steps.push({ name, response, runtimeErrors: errors.map(error => pick(error, ['kind', 'name', 'message'])) });
		}
	} finally {
		stream.close();
	}
	const rows = await ctx.sql('SELECT id, name, type, size, md5, "folderId", "isSensitive", comment, src, uri, "isLink", "storedInternal", properties, blurhash, "requestIp", "requestHeaders", "accessKey" FROM drive_file WHERE "userId"=$1', [user.id]);
	// Rows whose finish event never arrived still need an alias.
	rows.forEach((row, index) => ctx.alias(row.id, `f:wm/url-unannounced-${index + 1}`));
	const files = await Promise.all(kit.sortRows(rows, 'id').map(async ({ accessKey, requestHeaders, ...row }) => {
		const bytes = await readFile(resolve(ctx.f.directory, 'files', accessKey)).catch(() => null);
		return { ...row, requestHeaderNames: Object.keys(requestHeaders ?? {}).sort(), storedBytes: bytes && Object.entries(served).find(([, value]) => sha256(value) === sha256(bytes))?.[0] || null };
	}));
	return {
		steps,
		files,
		requests: ctx.loopback.requests.filter(entry => entry.path.startsWith('/social/files/')).map(entry => ({ method: entry.method, path: entry.path, status: entry.status, userAgent: maskVersion(entry.headers['user-agent']) })),
	};
}

async function fileServing(ctx, kit) {
	const user = await ctx.signup('soserve');
	const resource = name => readFile(resolve(root, 'packages/backend/test/resources', name));
	const fixture = name => readFile(resolve(root, 'scripts/regression/fixtures/images', name));
	const uploads = [
		['jp-png', ctx.uniquePng('serve-jp'), '\u753B\u50CF.png', 'image/png'],
		['svg', await resource('image.svg'), 'image.svg', 'image/svg+xml'],
		['rotate-jpg', await resource('rotate.jpg'), 'rotate.jpg', 'image/jpeg'],
		['gif', await resource('anime.gif'), 'anime.gif', 'image/gif'],
		['pdf', Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1'), 'wm-serve.pdf', 'application/pdf'],
		['html-xml', Buffer.from('<?xml version="1.0"?><html><body>x</body></html>'), 'wm-serve.xml', 'application/xml'],
		['text', Buffer.from('wm serve text\n'), 'wm-serve.txt', 'text/plain'],
		['orient6-gps-jpg', await fixture('quadrants-orient6-gps.jpg'), 'quadrants-orient6-gps.jpg', 'image/jpeg'],
		['exif-chunk-png', await fixture('exif-chunk.png'), 'exif-chunk.png', 'image/png'],
		['wide-2049-png', await fixture('wide-2049.png'), 'wide-2049.png', 'image/png'],
		['static-webp', await fixture('static.webp'), 'static.webp', 'image/webp'],
	];
	const get = async (url, read, headers = {}) => {
		const response = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
		const bytes = Buffer.from(await response.arrayBuffer());
		return {
			status: response.status,
			headers: ctx.o.responseHeaders(response.headers),
			headerNames: [...new Set(response.headers.keys())].filter(name => !transportHeaders.includes(name)).sort(),
			...read(bytes, response),
		};
	};
	const original = bytes => ({ sha256: sha256(bytes) });
	// Derivative bytes and encoder chunks/segments change with the image library; pin the stable container facts only.
	const derivative = bytes => {
		try {
			const { format, width, height, alpha, exif, icc, xmp } = imageFacts(bytes);
			return { facts: { format, width, height, alpha, exif, icc, xmp } };
		} catch (error) {
			return { facts: null, unreadable: error.message };
		}
	};
	// The fixture directory differs between runs.
	const fallback = (bytes, response) => /^text\//.test(response.headers.get('content-type') ?? '')
		? { text: bytes.toString('utf8').replaceAll(ctx.f.directory, '<root>') }
		: { sha256: sha256(bytes) };

	const rows = {};
	const files = {};
	for (const [name, bytes, fileName, type] of uploads) {
		const file = await kit.upload(user, bytes, fileName, type);
		ctx.alias(file.id, `file:wm:serve/${name}`);
		const [row] = await ctx.sql('SELECT name, type, "webpublicType", properties, url, "thumbnailUrl", "webpublicUrl", "accessKey", "thumbnailAccessKey", "webpublicAccessKey" FROM drive_file WHERE id=$1', [file.id]);
		for (const key of ['url', 'thumbnailUrl', 'webpublicUrl']) ctx.alias(row[key], `file:wm:serve/${name}:${key}`);
		for (const key of ['accessKey', 'thumbnailAccessKey', 'webpublicAccessKey']) ctx.alias(row[key], `key:wm:serve/${name}:${key}`);
		rows[name] = row;
		files[name] = {
			type: row.type,
			webpublicType: row.webpublicType,
			properties: row.properties,
			original: await get(row.url, original),
			thumbnail: row.thumbnailUrl && await get(row.thumbnailUrl, derivative),
			webpublic: row.webpublicUrl && await get(row.webpublicUrl, derivative),
		};
	}
	const jp = rows['jp-png'];
	return {
		storedJapaneseName: codePoints(jp.name),
		files,
		alternateRoute: await get(`${ctx.f.base}/files/${jp.accessKey}/custom-name.bin`, original),
		range: await get(jp.url, original, { range: 'bytes=0-9' }),
		crossOrigin: await get(jp.url, original, { origin: 'https://origin.example.invalid' }),
		unknownKey: await get(`${ctx.f.base}/files/sounknownkey`, fallback),
	};
}

async function folderDelete(ctx, kit) {
	const user = await ctx.signup('sofoldel');
	const folder = async (name, alias, parentId) => ctx.alias((await kit.must('drive/folders/create', { name, parentId }, user)).id, alias);
	const parent = await folder('wm del parent', 'fo:wm/del-parent');
	const child = await folder('wm del child', 'fo:wm/del-child', parent);
	const empty = await folder('wm del empty', 'fo:wm/del-empty');
	const withFile = await folder('wm del with file', 'fo:wm/del-with-file');
	ctx.alias((await kit.upload(user, ctx.uniquePng('social folder file'), 'wm-in-folder.png', 'image/png', withFile)).id, 'f:wm/in-folder');
	const steps = [];
	for (const [name, folderId, actor = user] of [
		['empty', empty], ['parent with a child folder', parent], ['folder with a file', withFile],
		['child', child], ['parent after its child', parent], ['by another user', withFile, ctx.seed.users.stranger],
	]) {
		steps.push({ name, ...kit.outcome(await ctx.call('drive/folders/delete', { folderId }, actor)) });
	}
	return {
		steps,
		folders: await ctx.sql('SELECT id, name, "parentId" FROM drive_folder WHERE "userId"=$1 ORDER BY name', [user.id]),
		list: (await ctx.call('drive/folders', {}, user)).body.map(row => row.name).sort(),
	};
}

async function folderUpdate(ctx, kit) {
	const user = await ctx.signup('sofolupd');
	const foreign = await ctx.signup('sofolupdx');
	const folder = async (owner, name, alias, parentId) => ctx.alias((await kit.must('drive/folders/create', { name, parentId }, owner)).id, alias);
	const parent = await folder(user, 'wm parent', 'fo:wm/parent');
	const child = await folder(user, 'wm child', 'fo:wm/child', parent);
	const grandchild = await folder(user, 'wm grandchild', 'fo:wm/grandchild', child);
	const loose = await folder(user, 'wm loose', 'fo:wm/loose');
	const other = await folder(foreign, 'wm foreign', 'fo:wm/foreign');
	const steps = [];
	// The update is not awaited and the response is packed from memory: the row shows what was written.
	for (const [name, folderId, params] of [
		['rename', loose, { name: 'wm renamed' }],
		['move under the child', loose, { parentId: child }],
		['move to the root', loose, { parentId: null }],
		['empty name is ignored', loose, { name: '' }],
		['parent under its grandchild', parent, { parentId: grandchild }],
		['parent under its child', parent, { parentId: child }],
		['parent under itself', parent, { parentId: parent }],
		['under a foreign folder', loose, { parentId: other }],
		['unknown folder', unknownId, { name: 'wm unknown' }],
	]) {
		const response = kit.outcome(await ctx.call('drive/folders/update', { folderId, ...params }, user));
		steps.push({ name, ...response, row: await ctx.sql('SELECT name, "parentId" FROM drive_folder WHERE id=$1', [folderId]) });
	}
	return { steps, show: kit.outcome(await ctx.call('drive/folders/show', { folderId: loose }, user)) };
}

async function notificationCreate(ctx, kit) {
	const user = await ctx.signup('sonotify');
	const quiet = await ctx.signup('sonotquiet');
	const { token: appToken } = await kit.must('miauth/gen-token', { session: null, name: 'wm app', iconUrl: 'https://icon.example.invalid/wm.png', permission: ['write:notifications'] }, user);
	const [{ id: tokenId }] = await ctx.sql('SELECT id FROM access_token WHERE token=$1', [appToken]);
	ctx.alias(tokenId, 'tok:wm/app');
	await kit.must('i/update', { mutingNotificationTypes: ['app'] }, quiet);
	const responses = {
		appToken: await kit.appNotification(user, appToken, { body: 'wm app body' }),
		nativeToken: await kit.appNotification(user, user.token, { body: 'wm native body', header: 'wm header', icon: null }),
		mutedType: await kit.appNotification(quiet, quiet.token, { body: 'wm quiet body' }),
	};
	const rows = await ctx.sql('SELECT id, "notifieeId", type, "notifierId", "isRead", "customBody", "customHeader", "customIcon", "appAccessTokenId" FROM notification WHERE "notifieeId" = ANY($1) ORDER BY "customBody"', [[user.id, quiet.id]]);
	for (const row of rows) ctx.alias(row.id, `nt:wm/${row.customBody.replaceAll(' ', '-')}`);
	// Header and icon fall back to the app token's name and icon.
	const packed = (await ctx.call('i/notifications', { markAsRead: false }, user)).body
		.map(row => pick(row, ['id', 'type', 'isRead', 'body', 'header', 'icon'])).sort((a, b) => a.body.localeCompare(b.body));
	return { responses, rows, packed };
}

async function markAllAsRead(ctx, kit) {
	const reader = await ctx.signup('somarker');
	const other = await ctx.signup('somarkother');
	await kit.appNotification(reader, reader.token, { body: 'wm mark 1' });
	await kit.appNotification(reader, reader.token, { body: 'wm mark 2' });
	const noteId = await kit.post(reader, { text: 'wm mark note' }, 'n:wm/mark');
	await notified(ctx.f, () => kit.must('notes/reactions/create', { noteId, reaction: '👍' }, other), { notifieeId: reader.id, notifierId: other.id, type: 'reaction' });
	await kit.appNotification(other, other.token, { body: 'wm mark other' });
	const rows = async () => (await ctx.sql('SELECT id, "notifieeId", type, "customBody", "isRead" FROM notification WHERE "notifieeId" = ANY($1)', [[reader.id, other.id]]))
		.map(row => ({ ...row, id: ctx.alias(row.id, `nt:wm/${row.customBody?.replaceAll(' ', '-') ?? row.type}`) }))
		.sort((a, b) => kit.label(a.id).localeCompare(kit.label(b.id)));
	const before = await rows();
	const first = kit.outcome(await ctx.call('notifications/mark-all-as-read', {}, reader));
	const second = kit.outcome(await ctx.call('notifications/mark-all-as-read', {}, reader));
	return {
		before, first, second, after: await rows(),
		hasUnreadNotification: { reader: await kit.unread(reader, 'hasUnreadNotification'), other: await kit.unread(other, 'hasUnreadNotification') },
	};
}

async function notificationRead(ctx, kit) {
	const reader = await ctx.signup('soreadn');
	const other = await ctx.signup('soreadnx');
	for (const [user, body] of [[reader, 'wm read 1'], [reader, 'wm read 2'], [reader, 'wm read 3'], [other, 'wm read other']]) await kit.appNotification(user, user.token, { body });
	const ids = Object.fromEntries((await ctx.sql('SELECT id, "customBody" FROM notification WHERE "notifieeId" = ANY($1)', [[reader.id, other.id]]))
		.map(row => [row.customBody, ctx.alias(row.id, `nt:wm/${row.customBody.replaceAll(' ', '-')}`)]));
	const state = async () => ({
		rows: await ctx.sql('SELECT id, "isRead" FROM notification WHERE "notifieeId" = ANY($1) ORDER BY "customBody"', [[reader.id, other.id]]),
		hasUnreadNotification: { reader: await kit.unread(reader, 'hasUnreadNotification'), other: await kit.unread(other, 'hasUnreadNotification') },
	});
	const steps = [];
	for (const [name, params] of [
		['one id', { notificationId: ids['wm read 1'] }],
		['own and foreign ids', { notificationIds: [ids['wm read 2'], ids['wm read other']] }],
		['already read', { notificationId: ids['wm read 1'] }],
		['empty list', { notificationIds: [] }],
		['the last unread', { notificationIds: [ids['wm read 3']] }],
		['unknown id', { notificationId: unknownId }],
	]) {
		steps.push({ name, ...kit.outcome(await ctx.call('notifications/read', params, reader)), ...await state() });
	}
	return steps;
}

async function followingInvalidate(ctx, kit) {
	const followee = await ctx.signup('sofiee');
	const follower = await ctx.signup('sofier');
	const origin = ctx.loopback.origin;
	ctx.loopback.route('POST', '/social/hook', { status: 200, type: 'text/plain', body: 'ok' });
	ctx.loopback.route('POST', '/social/inbox/follower', { status: 202, type: 'text/plain', body: '' });
	await notified(ctx.f, () => kit.must('following/create', { userId: followee.id }, follower), { notifieeId: followee.id, notifierId: follower.id, type: 'follow' });
	// The webhookCreated event reaches the process through Redis; the call's idle wait covers it.
	const hook = await kit.must('i/webhooks/create', { name: 'wm hook', url: `${origin}/social/hook`, secret: 'wm-hook-secret', on: ['unfollow'] }, follower);
	ctx.alias(hook.id, 'wh:wm');
	// A remote follower whose inbox is the loopback server, so deliveries succeed.
	const remote = await remoteActor(ctx.f, { id: 'soremote01', instanceId: 'soremote02', username: 'soremotefollower', host: 'remote-so.example.invalid', template: ctx.seed.users.stranger.id, inbox: ctx.queues.inbox, inboxUrl: `${origin}/social/inbox/follower` });
	ctx.alias(remote.id, 'u:wm/remote-follower');
	ctx.alias('soremote02', 'instance:wm/remote-follower');
	const accept = await kit.deliveries(followee.id, 1, () => remote.post({ '@context': AS, id: 'https://remote-so.example.invalid/follows/1', type: 'Follow', actor: remote.uri, object: `${ctx.f.base}/users/${followee.id}` }), { deliver: true });

	const invalidate = userId => ctx.call('following/invalidate', { userId }, followee);
	const userLite = response => ({ status: response.status, body: response.status === 200 ? pick(response.body, ['id', 'username', 'host']) : ctx.errorBody(response.body) });
	const local = userLite(await invalidate(follower.id));
	const hookRequest = await kit.until(() => ctx.loopback.requests.find(entry => entry.path === '/social/hook'), Boolean, 15000);
	const latestStatus = await kit.until(async () => (await ctx.sql('SELECT "latestStatus" FROM webhook WHERE id=$1', [hook.id]))[0].latestStatus, status => status === 200);
	const reject = await kit.deliveries(followee.id, 1, () => invalidate(remote.id), { deliver: true });
	const errors = { self: userLite(await invalidate(followee.id)), notFollowing: userLite(await invalidate(follower.id)), unknown: userLite(await invalidate(unknownId)) };

	const [{ publicKey }] = await ctx.sql('SELECT "publicKey" FROM user_keypair WHERE "userId"=$1', [followee.id]);
	const inbox = type => {
		const entry = ctx.loopback.requests.find(request => request.path === '/social/inbox/follower' && request.body?.type === type);
		return entry && { method: entry.method, contentType: entry.headers['content-type'] ?? null, signature: verifyHttpSignature(entry, publicKey), body: withoutContext(entry.body) };
	};
	// v12 sends the JSON body as text/plain.
	const hookBody = typeof hookRequest?.body === 'string' ? JSON.parse(hookRequest.body) : hookRequest?.body;
	return {
		acceptDelivery: { jobs: accept.jobs, inbox: inbox('Accept') },
		local,
		webhook: hookRequest && {
			method: hookRequest.method,
			headers: { ...hookRequest.headers, 'x-misskey-hook-id': hookRequest.allHeaders['x-misskey-hook-id'], 'x-misskey-host': hookRequest.allHeaders['x-misskey-host'] },
			body: hookBody && {
				...hookBody,
				eventId: typeof hookBody.eventId === 'string' ? '<uuid>' : hookBody.eventId,
				createdAt: typeof hookBody.createdAt === 'number' ? '<epoch>' : hookBody.createdAt,
				body: { user: pick(hookBody.body?.user, ['id', 'username', 'host', 'isFollowing', 'isFollowed']) },
			},
		},
		webhookLatestStatus: latestStatus,
		remote: { ...userLite(reject.response), jobs: reject.jobs, inbox: inbox('Reject') },
		errors,
		followerIds: kit.sortIds((await ctx.sql('SELECT "followerId" FROM following WHERE "followeeId"=$1', [followee.id])).map(row => row.followerId)),
		counts: kit.sortRows(await ctx.sql('SELECT id, "followersCount", "followingCount" FROM "user" WHERE id = ANY($1)', [[followee.id, follower.id, remote.id]]), 'id'),
		instance: await ctx.sql('SELECT "followingCount", "followersCount" FROM instance WHERE host=$1', ['remote-so.example.invalid']),
	};
}

async function followRequestCancel(ctx, kit) {
	const locked = await ctx.signup('soflocked');
	const requester = await ctx.signup('sofrequester');
	await kit.must('i/update', { isLocked: true }, locked);
	await notified(ctx.f, () => kit.must('following/create', { userId: locked.id }, requester), { notifieeId: locked.id, notifierId: requester.id, type: 'receiveFollowRequest' });
	const remote = await remoteActor(ctx.f, { id: 'soremote03', instanceId: 'soremote04', username: 'soremotefollowee', host: 'remote-so2.example.invalid', template: ctx.seed.users.stranger.id, inbox: ctx.queues.inbox });
	ctx.alias(remote.id, 'u:wm/remote-followee');
	ctx.alias('soremote04', 'instance:wm/remote-followee');
	const follow = await kit.deliveries(requester.id, 1, () => ctx.call('following/create', { userId: remote.id }, requester));
	const requestRows = async () => kit.sortRows(await ctx.sql('SELECT "followeeId", "requestId" FROM follow_request WHERE "followerId"=$1', [requester.id]), 'followeeId');
	const receivedRequests = async () => (await ctx.sql('SELECT count(*)::integer AS n FROM notification WHERE "notifieeId"=$1 AND type=$2', [locked.id, 'receiveFollowRequest']))[0].n;
	const before = { requests: await requestRows(), receivedRequestNotifications: await receivedRequests() };
	const cancel = userId => ctx.call('following/requests/cancel', { userId }, requester);
	const userLite = response => ({ status: response.status, body: response.status === 200 ? pick(response.body, ['id', 'username', 'host']) : ctx.errorBody(response.body) });
	const localCancel = userLite(await cancel(locked.id));
	const remoteCancel = await kit.deliveries(requester.id, 1, () => cancel(remote.id));
	// The Undo is queued before the request is looked up, so the error path delivers too.
	const remoteAgain = await kit.deliveries(requester.id, 1, () => cancel(remote.id));
	return {
		followDelivery: { status: follow.response.status, jobs: follow.jobs },
		before,
		local: localCancel,
		remote: { ...userLite(remoteCancel.response), jobs: remoteCancel.jobs },
		remoteAgain: { ...userLite(remoteAgain.response), jobs: remoteAgain.jobs },
		unknown: userLite(await cancel(unknownId)),
		after: { requests: await requestRows(), receivedRequestNotifications: await receivedRequests() },
		hasPendingReceivedFollowRequest: await kit.unread(locked, 'hasPendingReceivedFollowRequest'),
		hasPendingFollowRequestFromYou: (await ctx.call('users/show', { userId: locked.id }, requester)).body?.hasPendingFollowRequestFromYou ?? null,
	};
}

async function swRegister(ctx, kit) {
	const user = await ctx.signup('soswreg');
	const endpoint = `${ctx.loopback.origin}/social/push/1`;
	const register = params => ctx.call('sw/register', { endpoint, publickey: 'wm-p256dh-1', ...params }, user).then(kit.outcome);
	const responses = { first: await register({ auth: 'wm-auth-1' }), same: await register({ auth: 'wm-auth-1' }), otherAuth: await register({ auth: 'wm-auth-2' }) };
	const rows = await ctx.sql('SELECT id, "userId", endpoint, auth, publickey FROM sw_subscription WHERE "userId"=$1 ORDER BY auth', [user.id]);
	for (const row of rows) ctx.alias(row.id, `sw:wm/register-${row.auth}`);
	return { responses, rows };
}

async function swUnregister(ctx, kit) {
	const user = await ctx.signup('soswun');
	const neighbour = await ctx.signup('soswun2');
	const endpoint = name => `${ctx.loopback.origin}/social/push/${name}`;
	for (const [who, name, auth] of [[user, 'e1', 'wm-a1'], [user, 'e1', 'wm-a2'], [user, 'e2', 'wm-a1'], [neighbour, 'e1', 'wm-a1']]) {
		await kit.must('sw/register', { endpoint: endpoint(name), auth, publickey: 'wm-p256dh' }, who);
	}
	const unregister = name => ctx.call('sw/unregister', { endpoint: endpoint(name) }, user).then(kit.outcome);
	return {
		responses: { e1: await unregister('e1'), unknown: await unregister('unknown') },
		rows: kit.sortRows(await ctx.sql('SELECT "userId", endpoint, auth FROM sw_subscription WHERE "userId" = ANY($1)', [[user.id, neighbour.id]]), 'endpoint', 'auth', 'userId'),
	};
}

async function apShow(ctx, kit) {
	const user = await ctx.signup('soapshow');
	const origin = ctx.loopback.origin;
	const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
	const personId = `${origin}/social/users/wmpeer`;
	const noteUri = `${origin}/social/notes/wm1`;
	const person = { '@context': [AS, 'https://w3id.org/security/v1'], id: personId, type: 'Person', preferredUsername: 'wmpeer', name: 'wm peer', inbox: `${origin}/social/inbox/peer`, publicKey: { id: `${personId}#main-key`, owner: personId, publicKeyPem: publicKey } };
	const note = { '@context': AS, id: noteUri, type: 'Note', attributedTo: personId, to: [PUBLIC], cc: [], content: '<p>wm peer note</p>', published: '2024-01-02T03:04:05.000Z', attachment: [], tag: [] };
	for (const path of ['/social/users/wmpeer', '/social/@wmpeer']) ctx.loopback.route('GET', path, { type: 'application/activity+json', body: person });
	ctx.loopback.route('GET', '/social/notes/wm1', { type: 'application/activity+json', body: note });

	const show = uri => ctx.call('ap/show', { uri }, user);
	const summary = response => response.status !== 200 ? kit.outcome(response) : {
		status: response.status,
		type: response.body.type,
		object: pick(response.body.object, response.body.type === 'User' ? ['id', 'username', 'host', 'name'] : ['id', 'userId', 'text', 'uri', 'visibility']),
	};
	const { followee } = ctx.seed.users;
	const responses = {
		localUser: summary(await show(`${ctx.f.base}/users/${followee.id}`)),
		localNote: summary(await show(`${ctx.f.base}/notes/${ctx.seed.notes['followee/public'].id}`)),
		knownRemoteUser: summary(await show(ctx.seed.remotes.remote.uri)),
		knownRemoteNote: summary(await show('https://remote-a.example.invalid/notes/public')),
	};
	const peerNote = await show(noteUri);
	const [peer] = await ctx.sql('SELECT id, username, host, uri, inbox, "isBot", "isLocked", name FROM "user" WHERE uri=$1', [personId]);
	ctx.alias(peer?.id, 'u:wm/peer');
	const [stored] = await ctx.sql('SELECT id, "userId", text, uri, visibility, "createdAt" FROM note WHERE uri=$1', [noteUri]);
	ctx.alias(stored?.id, 'n:wm/peer1');
	responses.peerNote = summary(peerNote);
	// A non-canonical URI: after the fetch the canonical id is found in the DB.
	responses.peerAlias = summary(await show(`${origin}/social/@wmpeer`));
	responses.blockedHost = kit.outcome(await ctx.withMeta({ blockedHosts: ['blocked-so.example.invalid'] }, () => show('https://blocked-so.example.invalid/notes/1')));
	responses.unreachable = kit.outcome(await show('https://unknown-so.example.invalid/notes/1'));
	return {
		responses,
		peer: peer ?? null,
		peerKeyIds: peer ? (await ctx.sql('SELECT "keyId" FROM user_publickey WHERE "userId"=$1', [peer.id])).map(row => row.keyId) : [],
		peerNote: stored ? { ...stored, createdAt: stored.createdAt.getTime() } : null,
		requests: ctx.loopback.requests.filter(entry => ['/social/users/wmpeer', '/social/@wmpeer', '/social/notes/wm1'].includes(entry.path)).map(entry => ({ method: entry.method, path: entry.path, accept: entry.headers.accept ?? null })),
	};
}

async function clipDelete(ctx, kit) {
	const user = await ctx.signup('soclip');
	const noteId = ctx.seed.notes['followee/public'].id;
	const clips = {};
	for (const name of ['del', 'keep']) {
		clips[name] = ctx.alias((await kit.must('clips/create', { name: `wm clip ${name}`, isPublic: true }, user)).id, `cl:wm/${name}`);
		await kit.must('clips/add-note', { clipId: clips[name], noteId }, user);
	}
	const remove = actor => ctx.call('clips/delete', { clipId: clips.del }, actor).then(kit.outcome);
	const responses = { byOtherUser: await remove(ctx.seed.users.viewer), delete: await remove(user), again: await remove(user) };
	// notes/clips lists only public clips.
	const mine = new Set(Object.values(clips));
	return {
		responses,
		clips: await ctx.sql('SELECT id, name FROM clip WHERE "userId"=$1 ORDER BY name', [user.id]),
		clipNoteCount: (await ctx.sql('SELECT count(*)::integer AS n FROM clip_note WHERE "clipId"=$1', [clips.del]))[0].n,
		list: (await ctx.call('clips/list', {}, user)).body.map(clip => clip.id),
		noteClips: (await ctx.call('notes/clips', { noteId }, user)).body.map(clip => clip.id).filter(id => mine.has(id)),
		show: kit.outcome(await ctx.call('clips/show', { clipId: clips.del }, user)),
	};
}

async function updateRemoteUser(ctx, kit) {
	const caller = await ctx.signup('soupdater');
	const origin = ctx.loopback.origin;
	const uri = `${origin}/social/users/wmupd`;
	const remote = await remoteActor(ctx.f, { id: 'soremote05', instanceId: 'soremote06', username: 'wmupd', host: '127.0.0.1', template: ctx.seed.users.stranger.id, inbox: ctx.queues.inbox, uri, inboxUrl: `${origin}/social/inbox/upd` });
	ctx.alias(remote.id, 'u:wm/upd');
	ctx.alias('soremote06', 'instance:wm/upd');
	let endpoints = { sharedInbox: `${origin}/social/inbox` };
	ctx.loopback.route('GET', '/social/users/wmupd', () => ({
		type: 'application/activity+json',
		body: {
			'@context': [AS, 'https://w3id.org/security/v1'],
			id: uri, type: 'Service', preferredUsername: 'wmupd', name: 'wm updated',
			summary: `<p>wm summary <a href="${origin}/social/tags/wmtag">#wmtag</a></p>`,
			tag: [{ type: 'Hashtag', name: '#wmtag', href: `${origin}/social/tags/wmtag` }],
			attachment: [{ type: 'PropertyValue', name: 'site', value: 'wm' }],
			url: `${origin}/social/@wmupd`,
			manuallyApprovesFollowers: true, discoverable: false, isCat: true,
			'vcard:bday': '2000-01-02', 'vcard:Address': 'wm city',
			inbox: `${origin}/social/inbox/upd`, endpoints,
			publicKey: { id: `${uri}#main-key`, owner: uri, publicKeyPem: createPublicKey(remote.privateKey).export({ type: 'spki', format: 'pem' }) },
		},
	}));
	// Each following row of the actor keeps a copy of its shared inbox: none yet, an outdated one and the current one.
	// The last row belongs to another follower and must stay as it is.
	const { followee, viewer, stranger } = ctx.seed.users;
	const followings = [
		['sofollow01', remote.id, followee.id, null],
		['sofollow02', remote.id, viewer.id, `${origin}/social/inbox/old`],
		['sofollow03', remote.id, stranger.id, `${origin}/social/inbox`],
		['sofollow04', caller.id, remote.id, `${origin}/social/inbox/other`],
	];
	for (const row of followings) await ctx.sql('INSERT INTO following (id, "createdAt", "followerId", "followeeId", "followerSharedInbox") VALUES ($1, now(), $2, $3, $4)', row);
	const followingIds = followings.map(([id]) => id);
	const copies = async () => (await ctx.sql('SELECT "followerSharedInbox" FROM following WHERE id = ANY($1) ORDER BY id', [followingIds])).map(row => row.followerSharedInbox);
	const update = userId => ctx.call('federation/update-remote-user', { userId }, caller).then(kit.outcome);
	const currentRowVersion = async () => (await ctx.sql('SELECT xmin::text FROM following WHERE id=$1', ['sofollow03']))[0].xmin;
	const versionBefore = await currentRowVersion();
	const responses = { remote: await update(remote.id), localUser: await update(caller.id), unknown: await update(unknownId), unreachableRemote: await update(ctx.seed.users.remote.id) };
	const shown = await kit.until(async () => (await ctx.call('users/show', { userId: remote.id }, caller)).body, body => body?.name === 'wm updated');
	const sharedInboxCopies = { updated: await copies() };
	assert.equal(await currentRowVersion(), versionBefore, 'a copy that is already current is not rewritten');
	const observation = {
		responses,
		sharedInboxCopies,
		user: await ctx.sql('SELECT name, "isBot", "isCat", "isLocked", "isExplorable", tags, emojis, inbox, "sharedInbox", "followersUri", featured FROM "user" WHERE id=$1', [remote.id]),
		profile: await ctx.sql('SELECT description, fields, url, birthday, location FROM user_profile WHERE "userId"=$1', [remote.id]),
		keyIds: (await ctx.sql('SELECT "keyId" FROM user_publickey WHERE "userId"=$1', [remote.id])).map(row => row.keyId),
		hashtag: await kit.until(() => ctx.sql('SELECT name, "attachedUsersCount", "attachedLocalUsersCount", "attachedRemoteUsersCount" FROM hashtag WHERE name=$1', ['wmtag']), rows => rows.length > 0),
		shown: pick(shown, ['name', 'isBot', 'isCat', 'isLocked', 'description', 'fields', 'url', 'birthday', 'location']),
		requests: ctx.loopback.requests.filter(entry => entry.path === '/social/users/wmupd').map(entry => ({ method: entry.method, accept: entry.headers.accept ?? null, userAgent: maskVersion(entry.headers['user-agent']) })),
	};
	// Without a shared inbox the update of the copies has no values and fails (v12); null clears them.
	for (const [name, value] of [['withoutEndpoints', undefined], ['nullSharedInbox', { sharedInbox: null }]]) {
		endpoints = value;
		sharedInboxCopies[name] = { response: await update(remote.id), copies: await copies() };
	}
	await ctx.sql('DELETE FROM following WHERE id = ANY($1)', [followingIds]);
	return observation;
}

async function antennaRead(ctx, kit) {
	const owner = await ctx.signup('soantowner');
	const single = await ctx.signup('soantsingle');
	const poster = await ctx.signup('soantposter');
	const antenna = async (user, name) => ctx.alias((await kit.must('antennas/create', { name: `wm ${name}`, src: 'all', keywords: [[`wmant${name}`]], ...antennaDefaults, notify: true }, user)).id, `a:wm/${name}`);
	// Three antennas for one user (the third never matches) and one for another user. Without notify, collected notes are stored read.
	const [a, b, c] = [await antenna(owner, 'a'), await antenna(owner, 'b'), await antenna(owner, 'c')];
	const d = await antenna(single, 'd');
	const rows = async () => kit.sortRows(await ctx.sql('SELECT "antennaId", "noteId", read FROM antenna_note WHERE "antennaId" = ANY($1)', [[a, b, c, d]]), 'antennaId', 'noteId');
	const flags = async () => ({
		owner: await kit.unread(owner, 'hasUnreadAntenna'),
		single: await kit.unread(single, 'hasUnreadAntenna'),
		list: kit.sortRows((await ctx.call('antennas/list', {}, owner)).body.map(row => ({ id: row.id, hasUnreadNote: row.hasUnreadNote })), 'id'),
		show: kit.outcome(await ctx.call('antennas/show', { antennaId: d }, single)).body?.hasUnreadNote ?? null,
	});
	const streams = { owner: await kit.mainStream(owner), single: await kit.mainStream(single) };
	try {
		const steps = [{ name: 'no notes', ...await flags(), rows: await rows() }];
		// Antennas reach the process through a Redis event; collected notes show they are loaded.
		const notes = [await kit.post(poster, { text: 'wmanta one' }, 'n:wm/ant-a'), await kit.post(poster, { text: 'wmantb one' }, 'n:wm/ant-b'), await kit.post(poster, { text: 'wmantd one' }, 'n:wm/ant-d')];
		await kit.until(rows, list => list.length === notes.length);
		// Each collected note publishes unreadAntenna after two seconds unless it was read.
		const unreadEvents = {
			owner: (await kit.until(() => streams.owner.bodies('unreadAntenna'), list => list.length >= 2)).map(body => kit.label(body.id)).sort(),
			single: (await kit.until(() => streams.single.bodies('unreadAntenna'), list => list.length >= 1)).map(body => kit.label(body.id)).sort(),
		};
		steps.push({ name: 'collected', ...await flags(), rows: await rows(), unreadEvents });
		const read = async (user, stream, antennaId, done) => {
			const response = kit.outcome(await ctx.call('antennas/notes', { antennaId }, user));
			const marked = await kit.until(rows, list => list.filter(row => row.antennaId === antennaId).every(row => row.read));
			const events = await kit.until(() => ({ readAntenna: stream.bodies('readAntenna').map(body => kit.label(body.id)).sort(), readAllAntennas: stream.count('readAllAntennas') }), done);
			return { status: response.status, notes: response.body?.map?.(note => note.id) ?? response.body, rows: marked, events };
		};
		// Reading one of two unread antennas: the flag stays on; the empty antenna is reported read too.
		steps.push({ name: 'one antenna read', read: await read(owner, streams.owner, a, value => value.readAntenna.length >= 2), ...await flags() });
		steps.push({ name: 'all antennas read', read: await read(owner, streams.owner, b, value => value.readAllAntennas >= 1), ...await flags() });
		steps.push({ name: 'single antenna read', read: await read(single, streams.single, d, value => value.readAllAntennas >= 1), ...await flags() });
		return steps;
	} finally {
		for (const stream of Object.values(streams)) stream.close();
	}
}

async function messagingRead(ctx, kit) {
	const [a, b, c] = [await ctx.signup('somsga'), await ctx.signup('somsgb'), await ctx.signup('somsgc')];
	const message = async (params, user, alias) => ctx.alias((await kit.must('messaging/messages/create', params, user)).id, alias);
	const dm1 = await message({ userId: b.id, text: 'wm dm 1' }, a, 'ms:wm/dm1');
	const dm2 = await message({ userId: b.id, text: 'wm dm 2' }, a, 'ms:wm/dm2');
	const groupId = await kit.createGroup(b, 'wm read group', 'g:wm/read');
	for (const member of [a, c]) await kit.join(groupId, b, member);
	const gm1 = await message({ groupId, text: 'wm gm 1' }, a, 'ms:wm/gm1');
	const rows = async () => (await ctx.sql('SELECT id, text, "isRead", reads FROM messaging_message WHERE id = ANY($1) ORDER BY text', [[dm1, dm2, gm1]]))
		.map(row => ({ ...row, reads: kit.sortIds(row.reads) }));
	const steps = [];
	for (const [name, messageId, user] of [
		['dm 1 by the recipient', dm1, b], ['dm 2 by the recipient (the last unread)', dm2, b], ['dm 1 by the sender', dm1, a],
		['group message by a member', gm1, c], ['group message by the owner', gm1, b], ['group message by its author', gm1, a],
		['group message by a non-member', gm1, ctx.seed.users.followee], ['unknown message', unknownId, b],
	]) {
		steps.push({ name, ...kit.outcome(await ctx.call('messaging/messages/read', { messageId }, user)), messages: await rows() });
	}
	return { steps, hasUnreadMessagingMessage: { b: await kit.unread(b, 'hasUnreadMessagingMessage'), c: await kit.unread(c, 'hasUnreadMessagingMessage') } };
}

async function reactionDuplicates(ctx, kit) {
	const author = await ctx.signup('soreactauthor');
	const reactor = await ctx.signup('soreactor');
	const blocked = await ctx.signup('soreactblocked');
	const noteId = await kit.post(author, { text: 'wm reaction target' }, 'n:wm/react');
	const reactionsOf = async user => (await ctx.sql('SELECT reaction FROM note_reaction WHERE "noteId"=$1 AND "userId"=$2', [noteId, user.id])).map(row => row.reaction);
	const state = async () => ({
		rows: await reactionsOf(reactor),
		note: (await ctx.sql('SELECT reactions, score FROM note WHERE id=$1', [noteId]))[0],
		authorNotifications: await kit.notificationCount(author.id),
	});
	const react = (reaction, user = reactor) => ctx.call('notes/reactions/create', { noteId, reaction }, user).then(kit.outcome);
	const unreact = () => ctx.call('notes/reactions/delete', { noteId }, reactor).then(kit.outcome);
	// The reaction notification is not awaited by the endpoint.
	const notifying = async action => {
		const before = await kit.notificationCount(author.id);
		const response = await action();
		await kit.until(() => kit.notificationCount(author.id), count => count > before);
		return response;
	};
	const steps = [];
	const step = async (name, action) => { steps.push({ name, ...await action(), ...await state() }); };
	await step('first reaction', () => notifying(() => react('\u{1F44D}')));
	await step('same reaction again', () => react('\u{1F44D}'));
	await step('another reaction replaces it', () => notifying(() => react('\u{1F389}')));
	await step('delete', unreact);
	// notes/reactions/delete allows one call per user every 3 seconds.
	await delay(3100);
	await step('delete again', unreact);

	await kit.must('blocking/create', { userId: blocked.id }, author);
	return {
		steps,
		byBlockedUser: { ...await react('\u{1F44D}', blocked), rows: await reactionsOf(blocked), authorNotifications: await kit.notificationCount(author.id) },
	};
}

async function reactionNormalization(ctx, kit) {
	const author = await ctx.signup('sonormauthor');
	const reactor = await ctx.signup('sonormreactor');
	const { admin } = ctx.seed.users;
	// admin/emoji/add names the emoji after the file name.
	const file = await kit.upload(author, ctx.uniquePng('social reaction emoji'), 'wmreact.png', 'image/png');
	ctx.alias(file.id, 'f:wm/react-emoji');
	const emoji = await kit.must('admin/emoji/add', { fileId: file.id }, admin);
	ctx.alias(emoji.id, 'emoji:wm/react');
	let index = 0;
	// Every row reacts to a new note, so no row is answered with ALREADY_REACTED.
	const row = async (name, params) => {
		index++;
		const noteId = await kit.post(author, { text: `wm normalize ${index}` }, `n:wm/norm-${index}`);
		const response = kit.outcome(await ctx.call('notes/reactions/create', { noteId, ...params }, reactor));
		const [stored] = await ctx.sql('SELECT reaction FROM note_reaction WHERE "noteId"=$1 AND "userId"=$2', [noteId, reactor.id]);
		const [{ reactions }] = await ctx.sql('SELECT reactions FROM note WHERE id=$1', [noteId]);
		const input = Object.hasOwn(params, 'reaction') ? params.reaction : null;
		return { name, input, inputCodePoints: codePoints(input), ...response, stored: stored?.reaction ?? null, storedCodePoints: codePoints(stored?.reaction), noteReactions: reactions };
	};
	const rows = [];
	try {
		for (const [name, reaction] of [
			['heart', '\u2764'],
			['heart with VS16', '\u2764\uFE0F'],
			['skin tone modifier', '\u{1F44D}\u{1F3FD}'],
			['ZWJ family', '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'],
			['ZWJ sequence with VS16', '\u2764\uFE0F\u200D\u{1F525}'],
			['flag', '\u{1F1EF}\u{1F1F5}'],
			['keycap', '1\uFE0F\u20E3'],
			['Unicode 14 emoji', '\u{1FAE0}'],
			['Unicode 15 emoji', '\u{1FAE8}'],
			['emoji after text', 'a\u{1F44D}'],
			['two emojis', '\u{1F44D}\u{1F44E}'],
			['legacy like', 'like'],
			['legacy love', 'love'],
			['legacy pudding', 'pudding'],
			['local custom emoji', ':wmreact:'],
			['local custom emoji with @.', ':wmreact@.:'],
			['unknown custom emoji', ':wmunknown:'],
			['unknown custom emoji with @.', ':wmunknown@.:'],
			['plain text', 'plain text'],
			['empty string', ''],
		]) rows.push(await row(name, { reaction }));
		rows.push(await row('reaction omitted', {}));
		await ctx.withMeta({ useStarForReactionFallback: true }, async () => {
			rows.push(await row('unknown custom emoji, star fallback', { reaction: ':wmunknown:' }));
			rows.push(await row('plain text, star fallback', { reaction: 'plain text' }));
		});
	} finally {
		// Emojis are instance-wide; later scenarios must not see this one.
		await kit.must('admin/emoji/delete', { id: emoji.id }, admin);
	}
	const remaining = (await ctx.sql('SELECT count(*)::integer AS n FROM emoji WHERE name=$1 AND host IS NULL', ['wmreact']))[0].n;
	assert.equal(remaining, 0, 'the local wmreact emoji is removed');
	return rows;
}

async function unrenote(ctx, kit) {
	// notes/unrenote allows one call per user per second, so every call has its own user.
	const author = await ctx.signup('sornauthor');
	const [single, remoteRenoter, both, never, unknown] = [await ctx.signup('sorn1'), await ctx.signup('sorn2'), await ctx.signup('sorn3'), await ctx.signup('sorn4'), await ctx.signup('sorn5')];
	const target = await kit.post(author, { text: 'wm unrenote target' }, 'n:wm/rn-target');
	const quoted = await kit.post(author, { text: 'wm unrenote quoted' }, 'n:wm/rn-quoted');
	const remoteAuthor = await remoteActor(ctx.f, { id: 'soremote07', instanceId: 'soremote08', username: 'soremoteauthor', host: 'remote-so3.example.invalid', template: ctx.seed.users.stranger.id, inbox: ctx.queues.inbox });
	ctx.alias(remoteAuthor.id, 'u:wm/remote-author');
	ctx.alias('soremote08', 'instance:wm/remote-author');
	const remoteUri = 'https://remote-so3.example.invalid/notes/1';
	await remoteAuthor.post({ '@context': AS, id: 'https://remote-so3.example.invalid/activities/1', type: 'Create', actor: remoteAuthor.uri, object: { id: remoteUri, type: 'Note', attributedTo: remoteAuthor.uri, to: [PUBLIC], cc: [], content: '<p>wm remote original</p>', published: new Date(Date.now() - 5).toISOString(), attachment: [], tag: [] } });
	const [{ id: remoteNote }] = await ctx.sql('SELECT id FROM note WHERE uri=$1', [remoteUri]);
	ctx.alias(remoteNote, 'n:wm/rn-remote');

	const renote = async (user, params, alias, type) => {
		const create = () => kit.post(user, params, alias);
		return type ? notified(ctx.f, create, { notifieeId: author.id, notifierId: user.id, type }) : create();
	};
	const renotes = {
		single: await renote(single, { renoteId: target }, 'n:wm/rn1', 'renote'),
		pure: await renote(both, { renoteId: quoted }, 'n:wm/rn3', 'renote'),
		quote: await renote(both, { text: 'wm quote', renoteId: quoted }, 'n:wm/q3', 'quote'),
	};
	const announce = await kit.deliveries(remoteRenoter.id, 1, () => ctx.call('notes/create', { renoteId: remoteNote }, remoteRenoter));
	renotes.remote = ctx.alias(announce.response.body?.createdNote?.id, 'n:wm/rn-remote-renote');
	const counts = async ids => kit.sortRows(await ctx.sql('SELECT id, "renoteCount", score FROM note WHERE id = ANY($1)', [ids]), 'id');
	const before = await counts([target, quoted, remoteNote]);

	const unrenoteAs = (user, noteId) => ctx.call('notes/unrenote', { noteId }, user).then(kit.outcome);
	const responses = { single: await unrenoteAs(single, target) };
	const undo = await kit.deliveries(remoteRenoter.id, 1, () => ctx.call('notes/unrenote', { noteId: remoteNote }, remoteRenoter));
	responses.remote = kit.outcome(undo.response);
	responses.renoteAndQuote = await unrenoteAs(both, quoted);
	responses.neverRenoted = await unrenoteAs(never, target);
	responses.unknownNote = await unrenoteAs(unknown, unknownId);
	// The deletes are not awaited by the endpoint.
	const remaining = await kit.until(async () => (await ctx.sql('SELECT id FROM note WHERE id = ANY($1)', [Object.values(renotes)])).map(row => row.id), ids => ids.length === 0);
	return {
		before,
		responses,
		remainingRenotes: kit.sortIds(remaining),
		// Two concurrent deletes race on countSameRenotes, so the quoted note's counts are left out.
		after: await counts([target, remoteNote]),
		authorNotifications: kit.sortRows(await ctx.sql('SELECT type, "noteId" FROM notification WHERE "notifieeId"=$1', [author.id]), 'type', 'noteId'),
		announceJobs: announce.jobs,
		undoJobs: undo.jobs,
	};
}

async function pagePush(ctx, kit) {
	const owner = await ctx.signup('sopgowner');
	const pusher = await ctx.signup('sopgpusher');
	const page = await kit.must('pages/create', { title: 'wm push page', name: 'wm-push', content: [], variables: [], script: '' }, owner);
	ctx.alias(page.id, 'pg:wm/push');
	const { token: appToken } = await kit.must('miauth/gen-token', { session: null, name: 'wm page app', permission: [] }, pusher);
	const stream = await kit.mainStream(owner);
	try {
		const push = kit.outcome(await ctx.call('page-push', { pageId: page.id, event: 'wm-click', var: { n: 1 } }, pusher));
		const event = await stream.next('pageEvent');
		const withAppToken = kit.outcome(await ctx.call('page-push', { pageId: page.id, event: 'wm-app' }, { token: appToken }));
		const unknownPage = kit.outcome(await ctx.call('page-push', { pageId: unknownId, event: 'wm-unknown' }, pusher));
		return {
			push,
			event: event && { ...event, user: pick(event.user, ['id', 'username', 'host']) },
			withAppToken,
			unknownPage,
			pageCount: (await ctx.sql('SELECT count(*)::integer AS n FROM page WHERE "userId"=$1', [owner.id]))[0].n,
		};
	} finally {
		stream.close();
	}
}

async function pageDelete(ctx, kit) {
	const owner = await ctx.signup('sopgdel');
	const liker = await ctx.signup('sopgliker');
	const page = async name => ctx.alias((await kit.must('pages/create', { title: `wm ${name}`, name: `wm-${name}`, content: [], variables: [], script: '' }, owner)).id, `pg:wm/${name}`);
	const del = await page('del');
	const keep = await page('keep');
	await kit.must('i/update', { pinnedPageId: del }, owner);
	await kit.must('pages/like', { pageId: del }, liker);
	const remove = (pageId, user) => ctx.call('pages/delete', { pageId }, user).then(kit.outcome);
	const responses = { byOtherUser: await remove(keep, liker), delete: await remove(del, owner), again: await remove(del, owner) };
	return {
		responses,
		pages: await ctx.sql('SELECT id, name FROM page WHERE "userId"=$1 ORDER BY name', [owner.id]),
		likeCount: (await ctx.sql('SELECT count(*)::integer AS n FROM page_like WHERE "pageId"=$1', [del]))[0].n,
		profilePinnedPageId: (await ctx.sql('SELECT "pinnedPageId" FROM user_profile WHERE "userId"=$1', [owner.id]))[0].pinnedPageId,
		likedPageIds: (await ctx.call('i/page-likes', {}, liker)).body.map(like => like.page?.id ?? null),
		userPageIds: (await ctx.call('users/pages', { userId: owner.id }, owner)).body.map(row => row.id),
		iPinnedPageId: (await ctx.call('i', {}, owner)).body?.pinnedPageId ?? null,
	};
}

async function promoRead(ctx, kit) {
	const author = await ctx.signup('sopromoauthor');
	const reader = await ctx.signup('sopromoreader');
	const promoted = await kit.post(author, { text: 'wm promoted' }, 'n:wm/promoted');
	const plain = await kit.post(author, { text: 'wm not promoted' }, 'n:wm/not-promoted');
	const hidden = await kit.post(author, { text: 'wm hidden', visibility: 'specified', visibleUserIds: [] }, 'n:wm/hidden');
	const expiresAt = 4102444800000;
	await kit.must('admin/promo/create', { noteId: promoted, expiresAt }, ctx.seed.users.admin);
	const read = noteId => ctx.call('promo/read', { noteId }, reader).then(kit.outcome);
	const responses = { promoted: await read(promoted), again: await read(promoted), notPromoted: await read(plain), invisible: await read(hidden), unknown: await read(unknownId) };
	const rows = await ctx.sql('SELECT id, "noteId", "userId" FROM promo_read WHERE "userId"=$1', [reader.id]);
	for (const row of rows) ctx.alias(row.id, `pr:wm/${kit.label(row.noteId).slice(1, -1)}`);
	return {
		responses,
		rows: kit.sortRows(rows, 'noteId'),
		promoNote: (await ctx.sql('SELECT "noteId", "expiresAt", "userId" FROM promo_note WHERE "noteId"=$1', [promoted])).map(row => ({ ...row, expiresAt: row.expiresAt.getTime() })),
	};
}

async function echo(ctx, kit) {
	const id = ctx.alias('9abcdefghij0', 'literal:test-id');
	const cases = [
		['defaults', { required: true }],
		['explicit values', { required: true, string: 'wm', nullableDefault: null, id }],
		['default overridden', { required: true, default: 'wm' }],
		['required missing', {}],
		['wrong type', { required: 'yes' }],
		['invalid id', { required: true, id: 'NOT-AN-ID!' }],
	];
	const results = [];
	for (const [name, params] of cases) results.push({ name, ...kit.outcome(await ctx.call('test', params)) });
	return results;
}

/**
 * Serves a loopback actor's notes and its featured collection. The collection
 * route answers with `items`, which the scenario replaces between fetches;
 * an item is a note key, `{ uri: key }` for a bare URI, or `{ article: key }`.
 */
function featuredPeer(ctx, { username, prefix, publicKeyPem }) {
	const origin = ctx.loopback.origin;
	const uri = `${origin}/social/users/${username}`;
	const featured = `${uri}/featured`;
	const noteUri = key => `${origin}/social/notes/${prefix}-${key}`;
	const notes = new Map();
	const noteDocument = (key, type = 'Note') => {
		if (!notes.has(key)) {
			const document = {
				'@context': AS, id: noteUri(key), type, attributedTo: uri, to: [PUBLIC], cc: [],
				content: `<p>wm ${prefix} ${key}</p>`, published: `2024-03-01T00:00:${String(notes.size).padStart(2, '0')}.000Z`, attachment: [], tag: [],
				...(type === 'Article' ? { name: `wm ${prefix} ${key}` } : {}),
			};
			notes.set(key, document);
			ctx.loopback.route('GET', `/social/notes/${prefix}-${key}`, { type: 'application/activity+json', body: document });
		}
		return notes.get(key);
	};
	const state = { items: [] };
	ctx.loopback.route('GET', `/social/users/${username}/featured`, () => ({
		type: 'application/activity+json',
		body: {
			'@context': AS, id: featured, type: 'OrderedCollection', totalItems: state.items.length,
			orderedItems: state.items.map(item => {
				if (typeof item === 'string') return withoutContext(noteDocument(item));
				if (item.article) return withoutContext(noteDocument(item.article, 'Article'));
				noteDocument(item.uri);
				return noteUri(item.uri);
			}),
		},
	}));
	ctx.loopback.route('GET', `/social/users/${username}`, {
		type: 'application/activity+json',
		body: {
			'@context': [AS, 'https://w3id.org/security/v1'],
			id: uri, type: 'Person', preferredUsername: username, name: `wm ${username}`,
			// Without a shared inbox, updatePerson's following update has no values and fails before updateFeatured (v12).
			inbox: `${origin}/social/inbox/${prefix}`, endpoints: { sharedInbox: `${origin}/social/inbox/${prefix}` }, featured,
			publicKey: { id: `${uri}#main-key`, owner: uri, publicKeyPem },
		},
	});
	const requestPaths = [`/social/users/${username}`, `/social/notes/${prefix}-`];
	return {
		uri,
		featured,
		noteUri: key => { noteDocument(key); return noteUri(key); },
		setItems: items => { state.items = items; },
		/** Logged loopback requests for this peer from `from` on, sorted (items are fetched in parallel). */
		requests: (from = 0) => ctx.loopback.requests.slice(from)
			.filter(entry => requestPaths.some(path => entry.path.startsWith(path)))
			.map(entry => ({ method: entry.method, path: entry.path, accept: entry.headers.accept ?? null }))
			.sort((a, b) => a.path.localeCompare(b.path)),
	};
}

async function remoteFeatured(ctx, kit) {
	const caller = await ctx.signup('sofeatured');
	const pinsOf = userId => async () => (await ctx.sql('SELECT "noteId" FROM user_note_pining WHERE "userId"=$1 ORDER BY id', [userId])).map(row => row.noteId);
	const aliasNotes = async (userId, prefix) => {
		for (const { id, uri } of await ctx.sql('SELECT id, uri FROM note WHERE "userId"=$1 ORDER BY uri', [userId])) ctx.alias(id, `n:wm/${prefix}-${uri.split(`/${prefix}-`).pop()}`);
	};
	const pinnedNoteIds = async userId => (await ctx.call('users/show', { userId }, caller)).body?.pinnedNoteIds ?? null;

	// createPerson (ap/show of an unknown actor) ends with updateFeatured. The items are embedded
	// objects as Mastodon and Misskey serve them; only the first five Notes are pinned.
	const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
	const created = featuredPeer(ctx, { username: 'wmfeatc', prefix: 'featc', publicKeyPem: publicKey });
	created.setItems(['1', { article: 'a' }, '2', '3', '4', '5', '6']);
	const createMark = await ctx.runtimeErrors.snapshot();
	const shown = await ctx.call('ap/show', { uri: created.uri }, caller);
	const [createdUser] = await ctx.sql('SELECT id FROM "user" WHERE uri=$1', [created.uri]);
	assert.ok(createdUser, `ap/show did not create the featured actor: ${shown.status}`);
	ctx.alias(createdUser.id, 'u:wm/featc');
	const createdPins = await kit.until(pinsOf(createdUser.id), rows => rows.length >= 5);
	await aliasNotes(createdUser.id, 'featc');
	const createPath = {
		response: shown.status === 200 ? { status: shown.status, type: shown.body.type, object: pick(shown.body.object, ['id', 'username', 'host']) } : kit.outcome(shown),
		pins: createdPins.map(kit.label),
		pinnedNoteIds: await pinnedNoteIds(createdUser.id),
		requests: created.requests(),
		runtimeErrors: (await ctx.runtimeErrors.since(createMark)).map(error => pick(error, ['kind', 'name', 'message'])),
	};

	// updatePerson (federation/update-remote-user) of a known actor also ends with updateFeatured.
	const remote = await remoteActor(ctx.f, { id: 'soremote09', instanceId: 'soremote10', username: 'wmfeatu', host: '127.0.0.1', template: ctx.seed.users.stranger.id, inbox: ctx.queues.inbox, uri: `${ctx.loopback.origin}/social/users/wmfeatu`, inboxUrl: `${ctx.loopback.origin}/social/inbox/featu` });
	ctx.alias(remote.id, 'u:wm/featu');
	const updated = featuredPeer(ctx, { username: 'wmfeatu', prefix: 'featu', publicKeyPem: createPublicKey(remote.privateKey).export({ type: 'spki', format: 'pem' }) });
	const pins = pinsOf(remote.id);
	const update = async (items, done) => {
		updated.setItems(items);
		const from = ctx.loopback.requests.length;
		const response = kit.outcome(await ctx.call('federation/update-remote-user', { userId: remote.id }, caller));
		const rows = done ? await kit.until(pins, done) : await pins();
		await aliasNotes(remote.id, 'featu');
		return { response, pins: rows.map(kit.label), pinnedNoteIds: await pinnedNoteIds(remote.id), requests: updated.requests(from) };
	};
	const updatePath = {
		v1: await update(['1', { article: 'a' }, '2', '3', '4', '5', '6'], rows => rows.length >= 5),
		v2: await update(['2', '1'], rows => rows.length === 2),
	};
	// Bare URIs of notes not stored yet: updateFeatured resolves every item with one resolver, then
	// resolveNote fetches each unknown Note's URI again with the same resolver; the recorded pins show
	// what that leaves. Two items, so promiseLimit(2) starts both and nothing runs on afterwards.
	updatePath.v3BareUris = await update([{ uri: '8' }, { uri: '9' }]);
	const featuredColumn = (await ctx.sql('SELECT featured FROM "user" WHERE id=$1', [remote.id]))[0].featured;

	// Add and Remove reach the inbox only after the update stored `featured`, which the cached actor must carry.
	const steps = {};
	// `done(after, before)` is the expected change; a step that should change nothing reads the rows once.
	// `expected` is the inbox's HTTP status; a refused activity is never queued, so its workerResult is null.
	const step = async (name, type, object, { target = updated.featured, done = () => true, expected = 202 } = {}) => {
		const before = await pins();
		const { status, workerResult } = await remote.post({ '@context': AS, id: `${remote.uri}/activities/${name}`, type, actor: remote.uri, target, object }, { name: `${type} ${name}`, expected });
		const rows = await kit.until(pins, after => done(after, before));
		await aliasNotes(remote.id, 'featu');
		steps[name] = { status, workerResult, pins: rows.map(kit.label) };
		return { before, rows };
	};
	const grew = (after, before) => after.length > before.length;
	const otherActorNote = created.noteUri('1');
	const otherTarget = `${remote.uri}/collections/other`;
	// Positive controls: without them an unchanged row set could mean the activity never reached add() or remove().
	// The negative cases run below the limit, so the limit alone would not explain an unchanged set.
	const added = await step('addNew', 'Add', updated.noteUri('7'), { done: grew });
	assert.equal(added.rows.length, added.before.length + 1, 'Add of a new note pins it');
	await step('addDuplicate', 'Add', updated.noteUri('7'));
	await step('addOtherActor', 'Add', otherActorNote);
	await step('addWrongTarget', 'Add', updated.noteUri('3'), { target: otherTarget });
	// The inbox's activity schema requires `type` on an object target, so this one is refused before queueing.
	await step('addTargetObject', 'Add', updated.noteUri('3'), { target: { id: updated.featured }, expected: 400 });
	// A typed object target reaches add(), which compares the target with the featured URL as a string.
	await step('addTypedTargetObject', 'Add', updated.noteUri('3'), { target: { id: updated.featured, type: 'OrderedCollection' } });
	await step('addToLimit3', 'Add', updated.noteUri('3'), { done: grew });
	await step('addToLimit4', 'Add', updated.noteUri('4'), { done: grew });
	await step('addOverLimit', 'Add', updated.noteUri('5'));
	// removePinned does not await its delete.
	const removed = await step('removePinned', 'Remove', updated.noteUri('7'), { done: (after, before) => after.length < before.length });
	assert.equal(removed.rows.length, removed.before.length - 1, 'Remove of a pinned note unpins it');
	await step('removeNotPinned', 'Remove', updated.noteUri('6'));
	await step('removeOtherActor', 'Remove', otherActorNote);
	await step('removeWrongTarget', 'Remove', updated.noteUri('2'), { target: otherTarget });
	const leftovers = {
		followings: (await ctx.sql('SELECT count(*)::integer AS n FROM following WHERE "followerId" = ANY($1) OR "followeeId" = ANY($1)', [[createdUser.id, remote.id]]))[0].n,
		files: (await ctx.sql('SELECT count(*)::integer AS n FROM drive_file WHERE "userId" = ANY($1)', [[createdUser.id, remote.id]]))[0].n,
	};
	// Neither actor follows anyone nor serves attachments; leftovers would change later scenarios.
	assert.deepEqual(leftovers, { followings: 0, files: 0 }, 'the featured actors leave no following rows or remote files');
	return {
		createPath,
		updatePath,
		featuredColumn,
		steps,
		pinnedNoteIdsAfter: await pinnedNoteIds(remote.id),
		addRemoveRequests: updated.requests().filter(entry => ['/social/notes/featu-6', '/social/notes/featu-7'].includes(entry.path)),
		leftovers,
	};
}

async function pinDeliveries(ctx, kit) {
	const pinner = await ctx.signup('sopinner');
	const other = await ctx.signup('sopinother');
	const origin = ctx.loopback.origin;
	// The notes are posted before the remote follow, so they deliver nothing.
	const notes = [];
	for (let n = 1; n <= 6; n++) notes.push(await kit.post(pinner, { text: `wm pin ${n}` }, `n:wm/pin-${n}`));
	const otherNote = await kit.post(other, { text: 'wm pin other' }, 'n:wm/pin-other');
	ctx.loopback.route('POST', '/social/inbox/pin', { status: 202, type: 'text/plain', body: '' });
	const remote = await remoteActor(ctx.f, { id: 'soremote11', instanceId: 'soremote12', username: 'sopinfollower', host: 'remote-so4.example.invalid', template: ctx.seed.users.stranger.id, inbox: ctx.queues.inbox, inboxUrl: `${origin}/social/inbox/pin` });
	ctx.alias(remote.id, 'u:wm/pin-follower');
	ctx.alias('soremote12', 'instance:wm/pin-follower');
	const follow = { id: 'https://remote-so4.example.invalid/follows/1', type: 'Follow', actor: remote.uri, object: `${ctx.f.base}/users/${pinner.id}` };
	const accept = await kit.deliveries(pinner.id, 1, () => remote.post({ '@context': AS, ...follow }), { deliver: true });
	assert.deepEqual(accept.jobs?.map(job => [job.content.type, job.status]), [['Accept', 'completed']], 'the remote follow is accepted');
	const followers = async () => (await ctx.sql('SELECT "followerId", "followerSharedInbox" FROM following WHERE "followeeId"=$1', [pinner.id]));

	const [{ publicKey }] = await ctx.sql('SELECT "publicKey" FROM user_keypair WHERE "userId"=$1', [pinner.id]);
	const received = (type, object) => {
		const entry = ctx.loopback.requests.find(request => request.path === '/social/inbox/pin' && request.body?.type === type && request.body?.object === object);
		return entry ? { method: entry.method, contentType: entry.headers['content-type'] ?? null, signature: verifyHttpSignature(entry, publicKey), body: withoutContext(entry.body) } : null;
	};
	const noteUrl = noteId => `${ctx.f.base}/notes/${noteId}`;
	const pins = async () => (await ctx.sql('SELECT "noteId" FROM user_note_pining WHERE "userId"=$1 ORDER BY id', [pinner.id])).map(row => row.noteId);
	const me = response => response.status === 200 ? { status: response.status, pinnedNoteIds: response.body.pinnedNoteIds } : kit.outcome(response);
	const call = (endpoint, noteId) => ctx.call(endpoint, { noteId }, pinner);
	// Every Add and Remove is captured, so none of them is delivered while a later step waits for its own.
	// i/unpin packs its response before its un-awaited delete settles, so only the status of an unpin is recorded.
	const delivered = async (endpoint, noteId, done) => {
		const { response, jobs } = await kit.deliveries(pinner.id, 1, () => call(endpoint, noteId), { deliver: true });
		return { response: endpoint === 'i/unpin' ? { status: response.status } : me(response), jobs, pins: await kit.until(pins, done) };
	};

	const pin1 = await delivered('i/pin', notes[0], rows => rows.includes(notes[0]));
	pin1.received = received('Add', noteUrl(notes[0]));
	const errors = {
		alreadyPinned: me(await call('i/pin', notes[0])),
		otherNote: me(await call('i/pin', otherNote)),
		unknownNote: me(await call('i/pin', unknownId)),
	};
	const toLimit = [];
	for (const noteId of notes.slice(1, 5)) {
		const { response, jobs, pins: rows } = await delivered('i/pin', noteId, list => list.includes(noteId));
		toLimit.push({ status: response.status, jobs: jobs?.map(job => ({ to: job.to, type: job.content.type, object: job.content.object, status: job.status })) ?? null, pins: rows });
	}
	const overLimit = { response: me(await call('i/pin', notes[5])), pins: await pins() };
	const unpin1 = await delivered('i/unpin', notes[0], rows => !rows.includes(notes[0]));
	unpin1.received = received('Remove', noteUrl(notes[0]));
	// v12 delivers Remove even when the note was not pinned.
	const unpinNotPinned = await delivered('i/unpin', notes[5], () => true);
	unpinNotPinned.received = received('Remove', noteUrl(notes[5]));

	// Leaving the follow would add this inbox to every later shared-inbox delivery (account deletion).
	const undo = await kit.deliveries(pinner.id, 1, () => remote.post({ '@context': AS, id: 'https://remote-so4.example.invalid/follows/1/undo', type: 'Undo', actor: remote.uri, object: follow }), { deliver: true });
	const followersAfterUndo = await kit.until(followers, rows => rows.length === 0);
	assert.deepEqual(followersAfterUndo, [], 'the remote follower of sopinner is removed');
	return {
		follow: { jobs: accept.jobs?.map(job => ({ to: job.to, type: job.content.type, status: job.status })) ?? null },
		pin1,
		errors,
		toLimit,
		overLimit,
		unpin1,
		unpinNotPinned,
		undoFollow: { jobs: undo.jobs?.map(job => ({ to: job.to, type: job.content.type, status: job.status })) ?? null, followers: followersAfterUndo },
		pinnedNoteIds: (await ctx.call('users/show', { userId: pinner.id }, other)).body?.pinnedNoteIds ?? null,
	};
}

async function remoteReplays(ctx, kit) {
	const followee = await ctx.signup('soreplayee');
	const origin = ctx.loopback.origin;
	const host = 'remote-so5.example.invalid';
	ctx.loopback.route('POST', '/social/inbox/replay', { status: 202, type: 'text/plain', body: '' });
	const remote = await remoteActor(ctx.f, { id: 'soremote13', instanceId: 'soremote14', username: 'soremotereplay', host, template: ctx.seed.users.stranger.id, inbox: ctx.queues.inbox, inboxUrl: `${origin}/social/inbox/replay` });
	ctx.alias(remote.id, 'u:wm/remote-replay');
	ctx.alias('soremote14', 'instance:wm/remote-replay');
	const noteId = await kit.post(followee, { text: 'wm replay target' }, 'n:wm/replay');
	const count = async (from, params) => (await ctx.sql(`SELECT count(*)::integer AS n FROM ${from}`, params))[0].n;
	const notifications = type => count('notification WHERE "notifieeId"=$1 AND "notifierId"=$2 AND type=$3', [followee.id, remote.id, type]);

	// Like: the job result is the same whether or not the reaction was stored, so the rows are recorded.
	const like = (key, fields = {}) => ({ id: `https://${host}/likes/${key}`, type: 'Like', actor: remote.uri, object: `${ctx.f.base}/notes/${noteId}`, ...fields });
	const undo = (key, object) => ({ id: `https://${host}/likes/${key}/undo`, type: 'Undo', actor: remote.uri, object });
	const likes = [];
	const send = async (name, activity) => {
		const { workerResult } = await remote.post({ '@context': AS, ...activity }, { name });
		const stored = (await ctx.sql('SELECT reaction FROM note_reaction WHERE "noteId"=$1 AND "userId"=$2', [noteId, remote.id])).map(row => row.reaction);
		likes.push({
			name, workerResult, rows: stored, storedCodePoints: stored.map(codePoints),
			noteReactions: (await ctx.sql('SELECT reactions FROM note WHERE id=$1', [noteId]))[0].reactions,
			reactionNotifications: await notifications('reaction'),
		});
	};
	const thumbsUp = like('1', { content: '\u{1F44D}' });
	await send('like', thumbsUp);
	await send('same like replayed', thumbsUp);
	await send('like with another id', like('2', { content: '\u{1F44D}' }));
	const party = like('3', { content: '\u{1F389}' });
	await send('like with another reaction', party);
	await send('undo', undo('3', party));
	await send('same undo replayed', undo('3', party));
	// A Mastodon favourite has no content, _misskey_reaction or name.
	const favourite = like('4');
	await send('favourite', favourite);
	await send('undo favourite', undo('4', favourite));
	const starred = like('5');
	await ctx.withMeta({ useStarForReactionFallback: true }, () => send('favourite, star fallback', starred));
	await send('undo favourite, star fallback', undo('5', starred));
	const emojiTag = { type: 'Emoji', id: `https://${host}/emojis/wmremote`, name: ':wmremote:', icon: { type: 'Image', mediaType: 'image/png', url: `${origin}/social/emoji/wmremote.png` } };
	const custom = like('6', { content: ':wmremote:', _misskey_reaction: ':wmremote:', tag: [emojiTag] });
	await send('custom emoji', custom);
	await send('undo custom emoji', undo('6', custom));
	await send('custom emoji named with its host', like('7', { content: `:wmremote@${host}:`, _misskey_reaction: `:wmremote@${host}:`, tag: [emojiTag] }));
	const remoteEmojis = await ctx.sql('SELECT name, host, uri, "originalUrl", "publicUrl", aliases FROM emoji WHERE host=$1 ORDER BY name', [host]);

	// Follow: a replayed Follow hits the unique following index.
	const follow = { id: `https://${host}/follows/1`, type: 'Follow', actor: remote.uri, object: `${ctx.f.base}/users/${followee.id}` };
	const [{ publicKey }] = await ctx.sql('SELECT "publicKey" FROM user_keypair WHERE "userId"=$1', [followee.id]);
	const followState = async () => ({
		followingRows: await count('following WHERE "followerId"=$1 AND "followeeId"=$2', [remote.id, followee.id]),
		counts: kit.sortRows(await ctx.sql('SELECT id, "followersCount", "followingCount" FROM "user" WHERE id = ANY($1)', [[followee.id, remote.id]]), 'id'),
		followNotifications: await notifications('follow'),
	});
	const deliveryJobs = jobs => jobs?.map(job => ({ to: job.to, content: job.content, status: job.status })) ?? null;
	const follows = [];
	for (const name of ['follow', 'same follow replayed']) {
		const mark = ctx.loopback.requests.length;
		const { response, jobs } = await kit.deliveries(followee.id, 1, () => remote.post({ '@context': AS, ...follow }, { name }), { deliver: true });
		const received = ctx.loopback.requests.slice(mark).filter(entry => entry.path === '/social/inbox/replay')
			.map(entry => ({ method: entry.method, contentType: entry.headers['content-type'] ?? null, signature: verifyHttpSignature(entry, publicKey), body: withoutContext(entry.body) }));
		follows.push({ name, workerResult: response?.workerResult ?? null, jobs: deliveryJobs(jobs), received, ...await followState() });
	}

	// Leaving the follow would add this inbox to every later shared-inbox delivery (account deletion).
	const undoFollow = await kit.deliveries(followee.id, 1, () => remote.post({ '@context': AS, id: `https://${host}/follows/1/undo`, type: 'Undo', actor: remote.uri, object: follow }, { name: 'Undo Follow' }), { deliver: true });
	const remaining = await kit.until(() => count('following WHERE "followerId"=$1 OR "followeeId"=$1', [remote.id]), n => n === 0);
	assert.equal(remaining, 0, 'the remote follower of soreplayee is removed');
	return {
		likes,
		remoteEmojis,
		emojiImageRequests: ctx.loopback.requests.filter(entry => entry.path === '/social/emoji/wmremote.png').length,
		follows,
		undoFollow: { workerResult: undoFollow.response?.workerResult ?? null, jobs: deliveryJobs(undoFollow.jobs), ...await followState() },
	};
}

async function actorAliasFallback(ctx, kit) {
	// ap/show allows 30 calls per hour per user.
	const caller = await ctx.signup('soaliascaller');
	const origin = ctx.loopback.origin;
	const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
	const personId = `${origin}/social/users/wmalias`;
	const aliasUri = `${origin}/social/@wmalias`;
	const noteUri = `${origin}/social/notes/wmalias1`;
	const person = {
		'@context': [AS, 'https://w3id.org/security/v1'], id: personId, type: 'Person', preferredUsername: 'wmalias', name: 'wm alias',
		inbox: `${origin}/social/inbox/alias`, endpoints: { sharedInbox: `${origin}/social/inbox/alias` },
		publicKey: { id: `${personId}#main-key`, owner: personId, publicKeyPem: publicKey },
	};
	const paths = ['/social/users/wmalias', '/social/@wmalias', '/social/notes/wmalias1'];
	for (const path of paths.slice(0, 2)) ctx.loopback.route('GET', path, { type: 'application/activity+json', body: person });
	// The note names its author by the alias URL, which is no stored user's uri: resolving it creates the
	// actor again, the insert hits the unique (usernameLower, host) index and the stored actor is used.
	ctx.loopback.route('GET', '/social/notes/wmalias1', {
		type: 'application/activity+json',
		body: { '@context': AS, id: noteUri, type: 'Note', attributedTo: aliasUri, to: [PUBLIC], cc: [], content: '<p>wm alias note</p>', published: '2024-01-03T00:00:00.000Z', attachment: [], tag: [] },
	});
	const mark = ctx.loopback.requests.length;
	const show = uri => ctx.call('ap/show', { uri }, caller);
	const summary = response => response.status !== 200 ? kit.outcome(response) : {
		status: response.status,
		type: response.body.type,
		object: pick(response.body.object, response.body.type === 'User' ? ['id', 'username', 'host', 'name'] : ['id', 'userId', 'text', 'uri', 'visibility']),
	};
	const canonical = await show(personId);
	const [stored] = await ctx.sql('SELECT id FROM "user" WHERE uri=$1', [personId]);
	ctx.alias(stored?.id, 'u:wm/alias');
	const viaAlias = await show(noteUri);
	const [note] = await ctx.sql('SELECT id, "userId", uri FROM note WHERE uri=$1', [noteUri]);
	ctx.alias(note?.id, 'n:wm/alias1');
	const users = await ctx.sql('SELECT id, username, host, uri FROM "user" WHERE "usernameLower"=$1 ORDER BY id', ['wmalias']);
	// A second row would mean the fallback no longer applies; it still needs an alias to be recorded.
	users.forEach((user, index) => ctx.alias(user.id, `u:wm/alias-extra-${index + 1}`));
	return {
		responses: { canonical: summary(canonical), noteByAlias: summary(viaAlias) },
		users,
		note: note ?? null,
		keys: kit.sortRows(await ctx.sql('SELECT "userId", "keyId" FROM user_publickey WHERE "userId" = ANY($1)', [users.map(user => user.id)]), 'userId'),
		requests: ctx.loopback.requests.slice(mark).filter(entry => paths.includes(entry.path)).map(entry => ({ method: entry.method, path: entry.path, status: entry.status })),
	};
}

async function apRollbacks(ctx, kit) {
	// ap/show allows 30 calls per hour per user. It is synchronous: an inbox job would be retried instead.
	const caller = await ctx.signup('sorollback');
	const origin = ctx.loopback.origin;
	const json = { type: 'application/activity+json' };
	const actorUri = username => `${origin}/social/users/${username}`;
	const serveActor = (username, { keyId, address } = {}) => {
		const id = actorUri(username);
		const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
		ctx.loopback.route('GET', `/social/users/${username}`, {
			...json,
			body: {
				'@context': [AS, 'https://w3id.org/security/v1'], id, type: 'Person', preferredUsername: username, name: `wm ${username}`,
				inbox: `${origin}/social/inbox/${username}`, endpoints: { sharedInbox: `${origin}/social/inbox/rollback` },
				publicKey: { id: keyId ?? `${id}#main-key`, owner: id, publicKeyPem: publicKey },
				...(address ? { 'vcard:Address': address } : {}),
			},
		});
		return id;
	};
	const serveQuestion = (key, choice, attributedTo) => {
		const id = `${origin}/social/notes/${key}`;
		ctx.loopback.route('GET', `/social/notes/${key}`, {
			...json,
			body: {
				'@context': AS, id, type: 'Question', attributedTo, to: [PUBLIC], cc: [], content: `<p>wm ${key}</p>`, published: '2024-01-04T00:00:00.000Z', attachment: [], tag: [],
				oneOf: [choice, 'wm other'].map(name => ({ type: 'Note', name, replies: { type: 'Collection', totalItems: 0 } })),
			},
		});
		return id;
	};
	const show = uri => ctx.call('ap/show', { uri }, caller);
	const shown = response => response.status === 200 ? { status: response.status, type: response.body.type, id: response.body.object?.id ?? null } : kit.outcome(response);
	const count = async (from, params) => (await ctx.sql(`SELECT count(*)::integer AS n FROM ${from}`, params))[0].n;
	/** Runs the action and returns its response with how many rows each measured table gained. */
	const changes = async (measure, action) => {
		const before = await measure();
		const response = await action();
		const after = await measure();
		return { response, added: Object.fromEntries(Object.entries(after).map(([table, n]) => [table, n - before[table]])) };
	};
	const byUri = async uri => ({
		user: await count('"user" WHERE uri=$1', [uri]),
		userProfile: await count('user_profile p JOIN "user" u ON u.id = p."userId" WHERE u.uri=$1', [uri]),
		userPublickey: await count('user_publickey k JOIN "user" u ON u.id = k."userId" WHERE u.uri=$1', [uri]),
	});

	// Positive control: the key owner is created with all three rows.
	const ownerUri = serveActor('wmkeyowner');
	const ownerKeyId = `${ownerUri}#main-key`;
	const loopbackRows = async () => ({
		user: await count('"user" WHERE uri LIKE $1', [`${origin}/social/users/%`]),
		userProfile: await count('user_profile p JOIN "user" u ON u.id = p."userId" WHERE u.uri LIKE $1', [`${origin}/social/users/%`]),
		userPublickey: await count('user_publickey WHERE "keyId" LIKE $1', [`${origin}/social/users/%`]),
	});
	const owner = await changes(loopbackRows, () => show(ownerUri).then(shown));
	const [ownerRow] = await ctx.sql('SELECT id FROM "user" WHERE uri=$1', [ownerUri]);
	assert.ok(ownerRow, `ap/show did not create the key owner: ${JSON.stringify(owner.response)}`);
	ctx.alias(ownerRow.id, 'u:wm/keyowner');
	owner.rows = await byUri(ownerUri);

	// The user_publickey insert hits the unique keyId index; no stored user has the actor's uri.
	const reuseUri = serveActor('wmkeyreuse', { keyId: ownerKeyId });
	const keyReuse = await changes(loopbackRows, () => show(reuseUri).then(shown));
	keyReuse.rows = await byUri(reuseUri);
	keyReuse.ownerKey = await ctx.sql('SELECT "userId", "keyId" FROM user_publickey WHERE "keyId"=$1', [ownerKeyId]);

	// user_profile.location is varchar(128): not a duplicate, so the error is rethrown.
	const longAddressUri = serveActor('wmlongaddr', { address: 'x'.repeat(129) });
	const longAddress = await changes(loopbackRows, () => show(longAddressUri).then(shown));
	longAddress.rows = await byUri(longAddressUri);

	// poll.choices is varchar(128)[]; the note and poll inserts share a transaction.
	const ownerNotes = async () => ({
		note: await count('note WHERE "userId"=$1', [ownerRow.id]),
		poll: await count('poll WHERE "userId"=$1', [ownerRow.id]),
	});
	const fitUri = serveQuestion('wmchoice128', 'y'.repeat(128), ownerUri);
	const fittingChoice = await changes(ownerNotes, () => show(fitUri).then(shown));
	const [fitNote] = await ctx.sql('SELECT id FROM note WHERE uri=$1', [fitUri]);
	ctx.alias(fitNote?.id, 'n:wm/choice128');
	fittingChoice.poll = fitNote ? await ctx.sql('SELECT (SELECT array_agg(length(choice)) FROM unnest(choices) AS choice) AS "choiceLengths", votes, multiple, "expiresAt" FROM poll WHERE "noteId"=$1', [fitNote.id]) : [];
	const longUri = serveQuestion('wmchoice129', 'y'.repeat(129), ownerUri);
	const longChoice = await changes(ownerNotes, () => show(longUri).then(shown));
	longChoice.rows = { note: await count('note WHERE uri=$1', [longUri]) };

	return { owner, keyReuse, longAddress, fittingChoice, longChoice };
}

export default {
	name: 'social',
	scenarios(ctx) {
		const kit = socialKit(ctx);
		const scenario = (name, run, phase = 'normal') => ({ name, phase, run: () => run(ctx, kit) });
		return [
			scenario('users/groups/invitations/reject deletes only the invitee\'s invitation', invitationReject),
			scenario('users/groups/transfer hands the group to a member', groupTransfer),
			scenario('users/lists/delete cascades joinings and the list antenna', listDelete),
			scenario('users/report-abuse stores reports and mails the instance address', reportAbuse),
			scenario('drive/files/delete removes rows and stored files', fileDelete),
			scenario('drive/files/upload-from-url downloads from the loopback host', uploadFromUrl),
			scenario('drive/folders/delete refuses non-empty folders', folderDelete),
			scenario('drive/folders/update renames and moves folders', folderUpdate),
			scenario('notifications/create stores app notifications', notificationCreate),
			scenario('notifications/mark-all-as-read marks only the caller\'s notifications', markAllAsRead),
			scenario('notifications/read marks own notifications by id', notificationRead),
			scenario('following/invalidate removes local and remote followers', followingInvalidate),
			scenario('following/requests/cancel withdraws local and remote requests', followRequestCancel),
			scenario('sw/register stores subscriptions', swRegister),
			scenario('sw/unregister deletes the caller\'s subscriptions of an endpoint', swUnregister),
			scenario('ap/show resolves local, known and loopback objects', apShow),
			scenario('clips/delete removes the clip and its notes', clipDelete),
			scenario('federation/update-remote-user refetches a loopback actor', updateRemoteUser),
			scenario('antennas/notes marks antenna notes read and clears the unread flags', antennaRead),
			scenario('messaging/messages/read marks direct and group messages', messagingRead),
			scenario('notes/reactions/create keeps one reaction per user and note', reactionDuplicates),
			scenario('notes/reactions/create normalizes reaction input', reactionNormalization),
			scenario('notes/unrenote deletes the caller\'s renotes and quotes', unrenote),
			scenario('page-push publishes a page event to the owner', pagePush),
			scenario('pages/delete removes likes and the pinned page', pageDelete),
			scenario('promo/read records reads of any note', promoRead),
			scenario('test echoes validated parameters', echo),
			scenario('users/recommendation fails for signed-in users', async () => kit.outcome(await ctx.call('users/recommendation', {}, await ctx.signup('sorecommend')))),
			scenario('remote featured collections pin at most five notes', remoteFeatured),
			scenario('i/pin and i/unpin deliver Add and Remove activities', pinDeliveries),
			scenario('inbox replays of Like and Follow keep one row', remoteReplays),
			scenario('ap/show falls back to the stored actor for an alias URL', actorAliasFallback),
			scenario('ap/show leaves no partial rows when an insert fails', apRollbacks),
			// After every other normal scenario of this module, so that none of them sees its user or files.
			scenario('drive files are served with their headers and derivatives', fileServing),
			// Last in the module: the cascaded group antenna breaks every later note until it is forgotten.
			scenario('users/groups/pull removes a member and strands the group antenna', groupPull, 'last'),
		];
	},
};
