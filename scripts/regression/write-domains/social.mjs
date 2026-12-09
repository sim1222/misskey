import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { access, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { notified, requireBackend } from '../harness.mjs';
import { verifyHttpSignature } from '../loopback-server.mjs';
import { remoteActor } from '../remote-actor.mjs';

/**
 * Social and miscellaneous writes: groups, lists, abuse reports, drive files and
 * folders, notifications, follow invalidation and requests, service-worker
 * subscriptions, ap/show, clips, remote user refresh, messaging reads, unrenote,
 * pages, promo reads and the parameter echo. Every actor is a scenario-owned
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
	ctx.loopback.route('GET', '/social/users/wmupd', {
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
			inbox: `${origin}/social/inbox/upd`, endpoints: { sharedInbox: `${origin}/social/inbox` },
			publicKey: { id: `${uri}#main-key`, owner: uri, publicKeyPem: createPublicKey(remote.privateKey).export({ type: 'spki', format: 'pem' }) },
		},
	});
	const update = userId => ctx.call('federation/update-remote-user', { userId }, caller).then(kit.outcome);
	const responses = { remote: await update(remote.id), localUser: await update(caller.id), unknown: await update(unknownId), unreachableRemote: await update(ctx.seed.users.remote.id) };
	const shown = await kit.until(async () => (await ctx.call('users/show', { userId: remote.id }, caller)).body, body => body?.name === 'wm updated');
	return {
		responses,
		user: await ctx.sql('SELECT name, "isBot", "isCat", "isLocked", "isExplorable", tags, emojis, inbox, "sharedInbox", "followersUri", featured FROM "user" WHERE id=$1', [remote.id]),
		profile: await ctx.sql('SELECT description, fields, url, birthday, location FROM user_profile WHERE "userId"=$1', [remote.id]),
		keyIds: (await ctx.sql('SELECT "keyId" FROM user_publickey WHERE "userId"=$1', [remote.id])).map(row => row.keyId),
		hashtag: await kit.until(() => ctx.sql('SELECT name, "attachedUsersCount", "attachedLocalUsersCount", "attachedRemoteUsersCount" FROM hashtag WHERE name=$1', ['wmtag']), rows => rows.length > 0),
		shown: pick(shown, ['name', 'isBot', 'isCat', 'isLocked', 'description', 'fields', 'url', 'birthday', 'location']),
		requests: ctx.loopback.requests.filter(entry => entry.path === '/social/users/wmupd').map(entry => ({ method: entry.method, accept: entry.headers.accept ?? null, userAgent: maskVersion(entry.headers['user-agent']) })),
	};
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
			scenario('notes/unrenote deletes the caller\'s renotes and quotes', unrenote),
			scenario('page-push publishes a page event to the owner', pagePush),
			scenario('pages/delete removes likes and the pinned page', pageDelete),
			scenario('promo/read records reads of any note', promoRead),
			scenario('test echoes validated parameters', echo),
			scenario('users/recommendation fails for signed-in users', async () => kit.outcome(await ctx.call('users/recommendation', {}, await ctx.signup('sorecommend')))),
			// Last in the module: the cascaded group antenna breaks every later note until it is forgotten.
			scenario('users/groups/pull removes a member and strands the group antenna', groupPull, 'last'),
		];
	},
};
