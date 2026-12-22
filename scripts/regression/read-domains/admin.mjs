/**
 * Administration, federation and instance-wide reads: abuse reports, ads,
 * announcements, local and remote emojis, moderation logs, relays, user
 * administration, IP logs and settings; the federation lists of this domain's
 * remote hosts; public meta, stats, e-mail availability, the ActivityPub
 * routes as ap/get fetches them, and charts.
 *
 * Everything this domain seeds lives on its own users and hosts (mxadm*), so
 * its lists do not depend on what other domains add, and federation reads are
 * filtered to hosts whose state cannot flip during the matrix: every host ends
 * either with a failed delivery (not responding, retries keep it so) or with
 * inbound traffic only (responding, nothing is ever delivered there).
 *
 * Excluded:
 * - admin/send-email: not a read; it sends SMTP mail.
 * - admin/server-info and server-info: host machine values only; si.fsSize()
 *   can be empty in containers, which makes even the status environment-dependent.
 * - admin/drive/files and admin/drive/show-file: covered by the drive domain.
 * - endpoints, endpoint and test: static data or an echo, no database.
 * - federation/update-remote-user and every other admin/* endpoint: writes.
 * Shape only (values depend on the catalog, autovacuum, queue timing, the
 * wall clock or RFC-822 dates): admin/get-index-stats, admin/get-table-stats,
 * admin/queue/*, federation/stats (it ranks every domain's hosts; its filter,
 * order and this domain's counts are verified), ping,
 * fetch-rss and the current charts. Charts are also read at a pinned past
 * cursor, where every value is zero and the full body is compared.
 * User feeds (RSS, Atom, JSON Feed) are read over HTTP after every API case,
 * whole, with their dates reduced to the format.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32 } from 'node:zlib';
import { eventually, root } from '../harness.mjs';
import { appVersion } from '../observations.mjs';
import { fixtureQueues, remoteActor } from '../remote-actor.mjs';

const password = 'matrix-pass-24';
const mod = 'admin:moderator';
const noted = 'admin:noted';
const reporter = 'admin:reporter';
const hosts = { a: 'mxadm-a.example.invalid', b: 'mxadm-b.example.invalid', c: 'mxadm-c.example.invalid', d: 'mxadm-d.example.invalid', relay: 'mxadm-relay.example.invalid' };
const remoteActors = [['remote-a1', 'a'], ['remote-a2', 'a'], ['remote-b1', 'b'], ['remote-c1', 'c'], ['remote-d1', 'd']];
// Per host: caughtAt day (2003-01), lastCommunicatedAt day (2004-01), usersCount. Each column orders
// the hosts differently from the others, from notesCount, following and followers, and from alias order.
const pinnedInstances = { a: [3, 2, 3], b: [5, 4, 1], c: [1, 5, 4], d: [4, 1, 2], relay: [2, 3, 0] };
const localEmojis = [['mxadmblob_a', 'matrix-adm-cat-1', ['mxadmalias']], ['mxadmblob_b', 'matrix-adm-cat-1', []], ['mxadmblob_c', null, ['other']], ['mxadmcat_d', 'matrix-adm-cat-0', []], ['mxadmblob_e', null, []]];
// One emoji tag per note: the tags of one note are inserted in parallel, so their ids would race.
const remoteNotes = [['remote-a1', 'mxadm_ra'], ['remote-a2', 'mxadm_rb'], ['remote-a1', 'mxadmshared'], ['remote-b1', 'mxadmshared'], ['remote-c1', 'mxadmxrc'], ['remote-d1', null]];
// Active ads share one expiry so that public meta (no ORDER BY) returns them in the same order under every plan.
const ads = [
	['square-high', 'square', 'high', 1, Date.UTC(2100, 0, 1)], ['horizontal-middle', 'horizontal', 'middle', 2, Date.UTC(2100, 0, 1)],
	['horizontal-big-low', 'horizontal-big', 'low', 3, Date.UTC(2100, 0, 1)], ['square-low', 'square', 'low', 1, Date.UTC(2100, 0, 1)],
	['expired', 'square', 'high', 1, Date.UTC(2000, 0, 1)],
];

// A tEXt chunk makes the PNG bytes unique to this domain without changing the
// image, so drive de-duplication never returns another domain's admin upload.
function withComment(png, text) {
	const chunk = Buffer.concat([Buffer.from('tEXt'), Buffer.from(`Comment\0${text}`)]);
	const length = Buffer.alloc(4);
	length.writeUInt32BE(chunk.length - 4);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(chunk));
	const iend = png.length - 12;
	return Buffer.concat([png.subarray(0, iend), length, chunk, crc, png.subarray(iend)]);
}

async function seed(f, o, base) {
	const { users, notes, tools: { call, upload } } = base;
	const { admin } = users;
	const aliasOnce = (value, label) => { if (value != null && !o.aliases.has(value)) o.alias(value, label); };
	const labelOf = value => o.aliases.get(value)?.slice(1, -1);
	const names = new Map();
	const signup = async name => {
		const user = await call('signup', { username: `mxadm${name}`, password });
		o.alias(user.id, `u:admin:${name}`);
		names.set(user.id, name);
		return user;
	};
	// Raw requests with a fixed header set: signin rows store every request
	// header, and IP logging reads X-Forwarded-For (koa trusts the proxy).
	const rawCall = async (path, body, ip, expected) => {
		const { status, text } = await new Promise((done, reject) => {
			const data = JSON.stringify(body);
			const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), 'user-agent': 'matrix-admin', 'x-forwarded-for': ip, connection: 'close' };
			const request = http.request(`${f.base}${path}`, { method: 'POST', agent: false, headers }, response => {
				let text = '';
				response.setEncoding('utf8');
				response.on('data', chunk => { text += chunk; });
				response.on('end', () => done({ status: response.statusCode, text }));
			});
			request.on('error', reject);
			request.setTimeout(15000, () => request.destroy(new Error(`${path} timed out`)));
			request.end(data);
		});
		assert.equal(status, expected, `seed ${path}: ${text.slice(0, 300)}`);
		await f.idle();
	};
	const aliasSystemUser = async username => {
		const { rows: [row] } = await f.db.query('SELECT id FROM "user" WHERE username = $1 AND host IS NULL', [username]);
		assert.ok(row, `${username} exists`);
		aliasOnce(row.id, `u:admin:${username}`);
	};
	// The deliver worker records failures outside any request, so f.idle does not wait for them.
	const instanceState = (host, check) => eventually(async () => {
		const { rows: [row] } = await f.db.query('SELECT * FROM instance WHERE host = $1', [host]);
		assert.ok(row && check(row));
		return row;
	}, `instance ${host} state`);
	// Settings reach the process through a Redis event; the anonymous meta read reloads them at once.
	const updateMeta = async settings => {
		await call('admin/update-meta', settings, admin);
		await call('meta', {});
	};

	// The per-token user cache would keep isModerator=false had the moderator authenticated before.
	const moderator = await signup('moderator');
	await call('admin/moderators/add', { userId: moderator.id }, admin);
	const local = { moderator, noted: await signup('noted'), reporter: await signup('reporter'), silenced: await signup('silenced') };
	// The runner resolves viewers from seed.users only.
	Object.assign(users, { [mod]: moderator, [noted]: local.noted, [reporter]: local.reporter });

	// Local emojis are named after the file, so each is renamed before the next add ((name, host) is unique).
	const png = await readFile(resolve(root, 'packages/backend/test/resources/with-alpha.png'));
	const file = await upload('admin:emoji', admin, withComment(png, 'matrix admin emoji'), 'image/png', 'mxadmemoji.png');
	aliasOnce(file.webpublicUrl, 'f:admin:emoji:webpublicUrl');
	const emojis = {};
	for (const [name, category, aliases] of localEmojis) {
		const { id } = await call('admin/emoji/add', { fileId: file.id }, admin);
		await call('admin/emoji/update', { id, name, category, aliases }, admin);
		o.alias(id, `e:admin:${name}`);
		emojis[name] = id;
	}
	const { rows: [stored] } = await f.db.query('SELECT "publicUrl" FROM emoji WHERE id = $1', [emojis.mxadmblob_a]);
	aliasOnce(stored.publicUrl, 'f:admin:emoji:publicUrl');

	// Remote actors copy stranger's row (createdAt and updatedAt included) and get their own hosts.
	const remotes = {};
	const [inbox] = fixtureQueues(f, ['inbox']);
	try {
		for (const [index, [role, host]] of remoteActors.entries()) {
			const id = `mxadmremote0${index + 1}`;
			const instanceId = `mxadminstance${host}`;
			remotes[role] = await remoteActor(f, { id, instanceId, username: `mxadm${role.slice(7)}`, host: hosts[host], template: users.stranger.id, inbox });
			o.alias(id, `u:admin:${role}`);
			names.set(id, role);
			aliasOnce(instanceId, `i:admin:${host}`);
		}
		const send = async (role, activity) => {
			const { uri, post } = remotes[role];
			await post({ '@context': 'https://www.w3.org/ns/activitystreams', ...activity, id: `${new URL(uri).origin}/activities/${activity.id}`, actor: uri });
			await f.idle();
		};
		for (const [role, emoji] of remoteNotes) {
			const host = hosts[role[7]];
			const name = emoji ?? 'plain';
			const tag = emoji ? [{ type: 'Emoji', id: `https://${host}/emojis/${emoji}`, name: `:${emoji}:`, updated: '2024-01-01T00:00:00.000Z', icon: { type: 'Image', mediaType: 'image/png', url: `https://${host}/emojis/${emoji}.png` } }] : [];
			// No audience: the note is specified for nobody and shows in no timeline.
			const object = { id: `https://${host}/notes/${name}`, type: 'Note', attributedTo: remotes[role].uri, to: [], cc: [], content: `<p>${emoji ? `:${emoji}:` : 'matrix admin'}</p>`, published: new Date(Date.now() - 5).toISOString(), attachment: [], tag };
			await send(role, { id: `create-${name}`, type: 'Create', object });
			const { rows: [note] } = await f.db.query('SELECT id FROM note WHERE uri = $1', [object.id]);
			assert.ok(note, `${role} note ${name} stored`);
			o.alias(note.id, `n:admin:${role}/${name}`);
			if (!emoji) continue;
			const { rows: [row] } = await f.db.query('SELECT id FROM emoji WHERE name = $1 AND host = $2', [emoji, host]);
			o.alias(row.id, `e:admin:${emoji}@${role[7]}`);
			emojis[`${emoji}@${role[7]}`] = row.id;
		}
		// Remote reports: the first local user in the object becomes the target, the rest goes into the comment.
		for (const [role, name, target, extra] of [['remote-a1', 'muted', users.muted, [`${f.base}/notes/${notes['muted/public'].id}`]], ['remote-b1', 'noted', local.noted, []], ['remote-a2', 'reporter', local.reporter, []]]) {
			await send(role, { id: `flag-${name}`, type: 'Flag', object: [`${f.base}/users/${target.id}`, ...extra], content: `matrix admin report ${role}->${name}` });
		}
		// Host a follows local users (auto-accepted; the Accept deliveries fail).
		for (const role of ['remote-a1', 'remote-a2']) {
			for (const name of ['noted', 'reporter']) await send(role, { id: `follow-${role}-${name}`, type: 'Follow', object: `${f.base}/users/${local[name].id}` });
		}
		// Local users follow host b, which accepts as a real server would.
		for (const name of ['noted', 'reporter', 'silenced', 'moderator']) {
			const from = local[name];
			const { uri } = remotes['remote-b1'];
			await call('following/create', { userId: remotes['remote-b1'].id }, from);
			await send('remote-b1', { id: `accept-${name}`, type: 'Accept', object: { type: 'Follow', id: `${f.base}/follows/${from.id}/${remotes['remote-b1'].id}`, actor: `${f.base}/users/${from.id}`, object: uri } });
		}
	} finally { await inbox.close(); }

	const reportPairs = [
		['noted', local.noted, 'stranger', users.stranger], ['noted', local.noted, 'remote-b1', remotes['remote-b1']],
		['reporter', local.reporter, 'followee', users.followee], ['reporter', local.reporter, 'remote', users.remote], ['reporter', local.reporter, 'remote-a2', remotes['remote-a2']],
	];
	for (const [from, fromUser, to, toUser] of reportPairs) await call('users/report-abuse', { userId: toUser.id, comment: `matrix admin report ${from}->${to}` }, fromUser);
	const reportLabels = new Map([
		...reportPairs.map(([from, fromUser, to, toUser]) => [`${fromUser.id}>${toUser.id}`, `${from}->${to}`]),
		[`${remotes['remote-a1'].id}>${users.muted.id}`, 'remote-a1->muted'], [`${remotes['remote-b1'].id}>${local.noted.id}`, 'remote-b1->noted'], [`${remotes['remote-a2'].id}>${local.reporter.id}`, 'remote-a2->reporter'],
	]);
	const reports = {};
	const { rows: reportRows } = await f.db.query('SELECT id, "reporterId", "targetUserId" FROM abuse_user_report ORDER BY id');
	let otherReports = 0;
	for (const row of reportRows) {
		if (o.aliases.has(row.id)) continue;
		const label = reportLabels.get(`${row.reporterId}>${row.targetUserId}`) ?? `other#${++otherReports}`;
		o.alias(row.id, `ar:admin:${label}`);
		reports[label] = row.id;
	}
	// Forwarding a report on a remote user delivers a Flag from the instance actor. Those deliveries
	// fail after all inbound traffic from hosts a and b, so both stay not responding. A local target
	// is never forwarded.
	for (const [label, by, forward] of [['noted->remote-b1', admin, true], ['reporter->remote-a2', admin, true], ['reporter->followee', moderator, false], ['remote-b1->noted', moderator, true]]) {
		await call('admin/resolve-abuse-user-report', { reportId: reports[label], forward }, by);
	}
	await aliasSystemUser('instance.actor');
	for (const host of [hosts.a, hosts.b]) await instanceState(host, row => row.isNotResponding);

	const announcements = {};
	for (const label of ['1', '2', 'deleted', '3', '4']) {
		const title = `matrix admin announcement ${label}`;
		const { id } = await call('admin/announcements/create', { title, text: title, imageUrl: label === '2' ? 'https://example.invalid/announcement.png' : null }, admin);
		o.alias(id, `an:admin:${label}`);
		announcements[label] = id;
	}
	await call('admin/announcements/delete', { id: announcements.deleted }, admin);
	await call('admin/announcements/update', { id: announcements['3'], title: 'matrix admin announcement 3 updated', text: 'updated', imageUrl: null }, admin);
	for (const [name, label] of [['noted', '1'], ['noted', '4'], ['reporter', '1']]) await call('i/read-announcement', { announcementId: announcements[label] }, local[name]);

	for (const [label, place, priority, ratio, expiresAt] of ads) {
		await call('admin/ad/create', { url: `https://example.invalid/ad/${label}`, memo: `matrix admin ad ${label}`, place, priority, ratio, expiresAt, imageUrl: `https://example.invalid/ad/${label}.png` }, admin);
	}
	const adIds = {};
	const { rows: adRows } = await f.db.query('SELECT id, memo FROM ad WHERE memo LIKE $1', ['matrix admin ad %']);
	for (const { id, memo } of adRows) {
		adIds[memo.slice('matrix admin ad '.length)] = id;
		o.alias(id, `ad:admin:${memo.slice('matrix admin ad '.length)}`);
	}
	assert.equal(adRows.length, ads.length);

	// Relays stay 'requesting': the Follow to the relay fails and no Accept arrives.
	// The relay's instance row appears only when that delivery fails; it is then suspended.
	const relays = {};
	for (const [label, path] of [['relay-a', 'inbox'], ['relay-b', 'inbox-b']]) {
		relays[label] = (await call('admin/relays/add', { inbox: `https://${hosts.relay}/${path}` }, admin)).id;
		o.alias(relays[label], `r:admin:${label}`);
	}
	await aliasSystemUser('relay.actor');
	aliasOnce((await instanceState(hosts.relay, row => row.isNotResponding)).id, 'i:admin:relay');
	await call('admin/federation/update-instance', { host: hosts.relay, isSuspended: true }, admin);
	await instanceState(hosts.relay, row => row.isSuspended);

	await call('admin/silence-user', { userId: local.silenced.id }, moderator);
	await call('admin/update-user-note', { userId: local.noted.id, text: 'matrix admin moderation note' }, admin);

	// Distinct addresses keep the signin rate limit (one attempt per second per address) out of the way.
	await rawCall('/api/signin', { username: 'mxadmnoted', password }, '192.0.2.10', 200);
	await rawCall('/api/signin', { username: 'mxadmnoted', password: 'wrong-pass' }, '192.0.2.11', 403);
	const { rows: signins } = await f.db.query('SELECT id, success FROM signin WHERE "userId" = $1', [local.noted.id]);
	for (const { id, success } of signins) o.alias(id, `si:admin:noted/${success ? 'success' : 'failure'}`);

	// Host d is blocked after its only inbound note. With active validation off,
	// e-mail availability depends on the database alone.
	await updateMeta({ blockedHosts: [hosts.d, 'mxadm-never.example.invalid'], enableActiveEmailValidation: false });

	// IP logging window: no other request may authenticate while it is open. The
	// closing call is still logged because the cached settings say logging is on.
	await updateMeta({ enableIpLogging: true });
	for (const ip of ['192.0.2.1', '192.0.2.2']) await rawCall('/api/i', { i: local.noted.token }, ip, 200);
	await rawCall('/api/admin/update-meta', { i: admin.token, enableIpLogging: false }, '192.0.2.9', 204);
	await call('meta', {});

	// No API sets these: i/update-email sends mail without awaiting it (an unhandled
	// rejection without SMTP), and only streaming connections write lastActiveDate.
	await f.db.query(`UPDATE user_profile SET email = 'mxadmnoted@example.invalid', "emailVerified" = true WHERE "userId" = $1`, [local.noted.id]);
	await f.db.query(`UPDATE user_profile SET email = 'mxadmreporter@example.invalid', "emailVerified" = false WHERE "userId" = $1`, [local.reporter.id]);
	await f.db.query(`UPDATE "user" SET "lastActiveDate" = '2100-01-01T00:00:00Z' WHERE id = $1`, [local.noted.id]);

	await f.idle();
	const { rows: followings } = await f.db.query('SELECT id, "followerId", "followeeId" FROM following WHERE "followerId" = ANY($1) OR "followeeId" = ANY($1) ORDER BY id', [[...names.keys()]]);
	for (const row of followings) o.alias(row.id, `fl:admin:${names.get(row.followerId)}->${names.get(row.followeeId)}`);
	// Timestamp aliases make createdAt, caughtAt and lastCommunicatedAt sorts observable instead of one tie run.
	const { rows: created } = await f.db.query('SELECT id, "createdAt", "updatedAt" FROM "user" ORDER BY id');
	// updatedAt is not aliased: aliases match by value in every domain, and note creation writes a
	// user's updatedAt within milliseconds of the note's createdAt. Its raw value, by id and by alias,
	// keys the updatedAt sort ties instead; no later seed creates a note, the only write to it.
	const updatedAt = new Map();
	for (const { id, createdAt, updatedAt: at } of created) {
		if (!o.aliases.has(id)) continue;
		aliasOnce(createdAt.toISOString(), `t:admin:created/${labelOf(id)}`);
		updatedAt.set(id, at?.toISOString() ?? null).set(o.aliases.get(id), at?.toISOString() ?? null);
	}
	// Only persons fetched through ActivityPub count toward usersCount (remoteActor inserts rows), and the
	// relay row takes caughtAt and lastCommunicatedAt from two clock reads that may straddle a millisecond.
	// Failed deliveries write neither column, so the pinned values hold through the matrix.
	for (const [key, [caught, communicated, usersCount]] of Object.entries(pinnedInstances)) {
		const { rowCount } = await f.db.query('UPDATE instance SET "caughtAt" = $2, "lastCommunicatedAt" = $3, "usersCount" = $4 WHERE host = $1',
			[hosts[key], new Date(Date.UTC(2003, 0, caught)), new Date(Date.UTC(2004, 0, communicated)), usersCount]);
		assert.equal(rowCount, 1, `instance ${hosts[key]} pinned`);
	}
	const { rows: instances } = await f.db.query('SELECT id, "caughtAt", "lastCommunicatedAt" FROM instance WHERE host LIKE $1 ORDER BY id', ['mxadm-%']);
	for (const { id, caughtAt, lastCommunicatedAt } of instances) {
		aliasOnce(caughtAt?.toISOString(), `t:admin:caught/${labelOf(id)}`);
		aliasOnce(lastCommunicatedAt?.toISOString(), `t:admin:communicated/${labelOf(id)}`);
	}
	const seen = new Map();
	const { rows: logs } = await f.db.query('SELECT id, type, info FROM moderation_log ORDER BY id');
	for (const { id, type, info } of logs) {
		if (o.aliases.has(id)) continue;
		const target = labelOf(info?.targetId ?? info?.emojiId);
		const key = target ? `${type}/${target}` : type;
		const n = (seen.get(key) ?? 0) + 1;
		seen.set(key, n);
		o.alias(id, `ml:admin:${key}${target && n === 1 ? '' : `#${n}`}`);
	}
	// Later domains add moderation logs that only a DB scan could alias. An exclusive
	// untilId of an aid for "now" (largest noise) keeps them out of this domain's reads.
	const logCutoff = `${(Date.now() - 946684800000).toString(36).padStart(8, '0')}zz`;
	await delay(2);

	return {
		admin: {
			base: f.base, logCutoff, emojis, reports, announcements, ads: adIds, relays, updatedAt,
			users: Object.fromEntries([...Object.entries(local), ...Object.entries(remotes)].map(([name, user]) => [name, user.id])),
		},
	};
}

const extras = (key, values) => values.map(value => ({ label: `${key}=${value}`, params: { [key]: value } }));
const check = (ok, problem) => ok ? [] : [problem];
// Stored follower counts by alias, loaded right before the follower sorts are read.
const followersCounts = new Map();
const loadFollowersCounts = async ({ db, aliasOf }) => {
	followersCounts.clear();
	for (const { id, followersCount } of (await db.query('SELECT id, "followersCount" FROM "user"')).rows) followersCounts.set(`<${aliasOf(id)}>`, followersCount);
};
const single = { paging: 'none', fullLimit: null };
// Checked on the raw body, so a flipped or dropped ORDER BY fails whatever the baseline holds.
const sortedBy = (what, desc, valueOf) => body => {
	const values = body.map(valueOf);
	return check(values.every((value, n) => n === 0 || (desc ? values[n - 1] >= value : values[n - 1] <= value)), `rows should be sorted by ${what} ${desc ? 'descending' : 'ascending'}`);
};
const fields = expected => body => Object.entries(expected).flatMap(([key, value]) => check(JSON.stringify(body?.[key]) === JSON.stringify(value), `${key} should be ${JSON.stringify(value)}, got ${JSON.stringify(body?.[key])}`));
// Anonymous callers of an endpoint that application tokens cannot call are refused before the credential check.
const denied = (endpoint, viewer, params = {}, anonymous = { status: 401, code: 'CREDENTIAL_REQUIRED' }) => ({
	endpoint, label: 'denied', params, viewers: [viewer], ...single, status: viewer ? 400 : anonymous.status,
	verify: body => check(body?.error?.code === (viewer ? 'ACCESS_DENIED' : anonymous.code), `unexpected error ${JSON.stringify(body?.error?.code)}`),
});
// Internal errors carry a stack with the fixture's path, so only their shape and cause are compared.
const internalError = (check500) => ({ status: 500, shape: true, verify: body => check(check500(body?.error?.info?.e ?? {}), `unexpected internal error ${JSON.stringify(body?.error?.info?.e?.message)}`) });
const instanceHosts = 'mxadm-';
const charts = ['active-users', 'ap-request', 'drive', 'federation', 'notes', 'users'].map(name => [`charts/${name}`, {}]);

const specs = ({ users, notes, admin }) => {
	const id = name => admin.users[name];
	const showUser = (label, userId, viewers, verify, extra = {}) => ({ endpoint: 'admin/show-user', label: `of ${label}`, params: { userId }, viewers, ...single, verify, ...extra });
	// Moderators get three state flags only; the admin gets the whole profile.
	const roles = (flags, profile) => (body, { viewer }) => viewer === 'admin' ? fields({ ...flags, ...profile })(body)
		: check(JSON.stringify(body) === JSON.stringify({ isModerator: false, isSilenced: false, isSuspended: false, ...flags }), `moderators should see only ${JSON.stringify(flags)}`);
	const userIps = (label, userId, expected) => ({
		endpoint: 'admin/get-user-ips', label: `of ${label}`, params: { userId }, viewers: ['admin'], ...single,
		verify: body => check(JSON.stringify(body.map(row => row.ip)) === JSON.stringify(expected), `addresses should be ${expected.join(', ') || 'none'}`),
	});
	const byHost = (endpoint, host, viewers) => ({ endpoint, label: `of ${host}`, params: { host }, viewers, paging: 'id' });
	const apGet = (label, path, viewer, extra = {}) => ({ endpoint: 'ap/get', label: `of ${label}`, params: { uri: `${admin.base}/${path}` }, viewers: [viewer], ...single, ...extra });
	const typed = type => body => check(body?.type === type, `type should be ${type}`);
	const notServed = body => check(body?.error?.code === 'INTERNAL_ERROR' && body.error.info?.e?.message === '404 Not Found', 'the upstream fetch should see 404');
	const chartGroups = [
		...charts, ['charts/hashtag', { tag: 'matrix' }], ['charts/instance', { host: hosts.a }],
		...['drive', 'following', 'notes', 'reactions'].map(name => [`charts/user/${name}`, { userId: id('noted') }]),
	];
	return [
		{
			endpoint: 'admin/abuse-user-reports', viewers: [mod], paging: 'id', flags: { forwarded: false },
			extra: [
				...extras('state', ['resolved', 'unresolved', 'bogus']), ...extras('reporterOrigin', ['local', 'remote']), ...extras('targetUserOrigin', ['local', 'remote']),
				{ label: 'state=unresolved targetUserOrigin=remote', params: { state: 'unresolved', targetUserOrigin: 'remote' } },
			],
			verify: (body, { flags: label }) => {
				if (label !== 'flags default') return [];
				const row = name => body.find(report => report.id === admin.reports[name]) ?? {};
				return [
					...check(row('noted->remote-b1').forwarded === true && row('noted->remote-b1').assigneeId === users.admin.id, 'noted->remote-b1 should be forwarded and assigned to the admin'),
					...check(row('remote-b1->noted').forwarded === false && row('remote-b1->noted').assigneeId === id('moderator'), 'a report on a local user is never forwarded'),
					...check(row('noted->stranger').resolved === false && row('noted->stranger').assigneeId === null, 'noted->stranger is unresolved'),
				];
			},
		},
		denied('admin/abuse-user-reports', 'viewer'),
		denied('admin/abuse-user-reports', null, {}, { status: 400, code: 'ACCESS_DENIED' }),
		{ endpoint: 'admin/ad/list', viewers: [mod], paging: 'id' },
		{
			endpoint: 'admin/announcements/list', viewers: [mod], paging: 'id',
			verify: body => {
				const row = label => body.find(announcement => announcement.id === admin.announcements[label]);
				return [
					...check(row('1')?.reads === 2 && row('2')?.reads === 0 && row('4')?.reads === 1, 'reads should be 2, 0 and 1'),
					...check(row('3')?.updatedAt != null && row('1')?.updatedAt === null, 'only the updated announcement has updatedAt'),
				];
			},
		},
		{
			endpoint: 'admin/emoji/list', viewers: [mod], paging: 'id',
			// The handler filters in JS: a case-sensitive substring of the name, of any alias or of the category,
			// in which '_' is literal. Infixes, a partial alias, uppercase and '_' tell it from LIKE, ILIKE or ANY.
			extra: extras('query', ['mxadmblob', 'mxadmalias', 'matrix-adm-cat', 'nomatch', 'admblob', 'admalia', 'adm-cat-1', 'MXADMBLOB', 'mxadmblo_']),
		},
		{
			endpoint: 'admin/emoji/list-remote', viewers: [mod], paging: 'id',
			// The host is lowercased; the query is a case-sensitive LIKE in which '_' matches any character.
			extra: [...extras('host', [hosts.a, hosts.a.toUpperCase(), hosts.b, 'unknown.example.invalid']), ...extras('query', ['mxadmshared', 'adm_r', 'MXADM'])],
		},
		{ endpoint: 'admin/show-moderation-logs', params: { untilId: admin.logCutoff }, viewers: [mod], paging: 'id' },
		{ endpoint: 'admin/relays/list', viewers: [mod], ...single, order: 'unordered' },
		{ endpoint: 'admin/meta', viewers: ['admin'], ...single, verify: fields({ enableIpLogging: false, enableActiveEmailValidation: false, blockedHosts: [hosts.d, 'mxadm-never.example.invalid'], version: appVersion }) },
		denied('admin/meta', mod),
		userIps('noted', id('noted'), ['192.0.2.2', '192.0.2.1']),
		userIps('admin', users.admin.id, ['192.0.2.9']),
		userIps('silenced', id('silenced'), []),
		denied('admin/get-user-ips', mod, { userId: id('noted') }),
		showUser('viewer', users.viewer.id, ['admin', mod], roles({}, { mutedInstances: ['remote-b.example.invalid'] })),
		showUser('noted', id('noted'), ['admin', mod], (body, context) => [
			...roles({}, { moderationNote: 'matrix admin moderation note', email: 'mxadmnoted@example.invalid', emailVerified: true })(body, context),
			...(context.viewer === 'admin' ? check(JSON.stringify(body.signins.map(signin => signin.success).sort()) === '[false,true]', 'one failed and one successful signin') : []),
		]),
		showUser('silenced', id('silenced'), ['admin', mod], roles({ isSilenced: true }, { lastActiveDate: null })),
		showUser('suspended', users.suspended.id, ['admin', mod], roles({ isSuspended: true }, {})),
		showUser('moderator', id('moderator'), ['admin', mod], roles({ isModerator: true }, {})),
		showUser('remote', users.remote.id, ['admin'], roles({}, { signins: [] })),
		showUser('admin', users.admin.id, ['admin'], roles({}, { isModerator: false })),
		showUser('admin', users.admin.id, [mod], undefined, internalError(e => e.message === 'cannot show info of admin')),
		showUser('unknown', 'mxadmunknown01', ['admin'], undefined, internalError(e => e.message === 'user not found')),
		{
			endpoint: 'admin/show-users', viewers: ['admin', mod], paging: 'offset',
			extra: [
				...extras('state', ['available', 'alive', 'admin', 'moderator', 'adminOrModerator', 'silenced', 'suspended']), ...extras('origin', ['local', 'remote']),
				// Both are lowercased by the endpoint; the username is a prefix (mxadmin matches MXADM too).
				...extras('username', ['MXADM', 'ADMNOTED']), ...extras('hostname', [hosts.a.toUpperCase()]),
				// The state is one where() and the others andWhere(); adminOrModerator is an unbracketed OR,
				// so these record how it combines (whether u:admin shows up is left to the baseline).
				...[['adminOrModerator', 'origin', 'remote'], ['adminOrModerator', 'username', 'MXADMMOD'], ['moderator', 'username', 'MXADM']]
					.map(([state, key, value]) => ({ label: `state=${state} ${key}=${value}`, params: { state, [key]: value } })),
			],
		},
		// No sort has a tiebreaker: each is read whole (limit or offset could cut a tie run) and ties go in alias order.
		// updatedAt ties are keyed by the raw value from the seed; the rendered one is only '<timestamp>' or null.
		...[['+follower', 'followersCount'], ['-follower', 'followersCount'], ['+createdAt', 'createdAt'], ['-createdAt', 'createdAt'], ['+updatedAt', 'updatedAt'], ['-updatedAt', 'updatedAt']]
			.map(([sort, key]) => ({
				endpoint: 'admin/show-users', label: `sort=${sort}`, params: { sort, limit: 100 }, viewers: ['admin'], paging: 'none',
				// The response masks followersCount of users who hide their follows, so ties use the stored count.
				...key === 'followersCount' && { prepare: loadFollowersCounts },
				order: { ties: row => key === 'updatedAt' ? admin.updatedAt.get(row.id) ?? row.updatedAt : key === 'followersCount' ? followersCounts.get(row.id) : row[key] },
				...key === 'updatedAt' && {
					// + is DESC NULLS LAST and - is ASC NULLS FIRST: NULL sorts as the smallest value both ways.
					verify: body => [
						...sortedBy('updatedAt', sort[0] === '+', row => row.updatedAt ?? '')(body),
						...body.filter(row => admin.updatedAt.has(row.id) && admin.updatedAt.get(row.id) !== row.updatedAt).map(row => `updatedAt of ${row.username} changed after the admin seed, so its tie key is stale`),
					],
				},
			})),
		...['admin/get-index-stats', 'admin/get-table-stats', 'admin/queue/stats', 'admin/queue/deliver-delayed', 'admin/queue/inbox-delayed'].map(endpoint => ({ endpoint, viewers: [mod], ...single, shape: true })),

		{ endpoint: 'announcements', viewers: [noted, reporter, null], paging: 'id', flags: { withUnreads: false } },
		// Host matches are exact (no lowercasing): the uppercase host finds nothing.
		...[hosts.a, hosts.b, hosts.a.toUpperCase()].flatMap(host => [byHost('federation/following', host, [noted, null]), byHost('federation/followers', host, [noted, null])]),
		...[hosts.a, hosts.b, hosts.c, hosts.a.toUpperCase()].map(host => byHost('federation/users', host, [noted, null])),
		{
			// Only this domain's hosts: other hosts' responding state flips with delivery retries.
			endpoint: 'federation/instances', params: { host: instanceHosts }, viewers: [null], paging: 'offset',
			extra: [
				...['blocked', 'notResponding', 'suspended', 'federating', 'subscribing', 'publishing'].flatMap(key => extras(key, [true, false])),
				// The host is lowercased and matched with LIKE, so '_' matches any character.
				...extras('host', ['mxadm-a', 'MXADM-B', 'mxadm_c', 'nomatch']),
			],
		},
		// +/-pubSub chain two orderBy calls, so only the second (followersCount) applies.
		...[['+pubSub', 'followersCount'], ['-pubSub', 'followersCount'], ['+notes', 'notesCount'], ['-notes', 'notesCount'], ['+users', 'usersCount'], ['-users', 'usersCount'], ['+following', 'followingCount'], ['-following', 'followingCount'],
			['+followers', 'followersCount'], ['-followers', 'followersCount'], ['+caughtAt', 'caughtAt'], ['-caughtAt', 'caughtAt'], ['+lastCommunicatedAt', 'lastCommunicatedAt'], ['-lastCommunicatedAt', 'lastCommunicatedAt']]
			.map(([sort, key]) => ({
				endpoint: 'federation/instances', label: `sort=${sort}`, params: { host: instanceHosts, sort, limit: 100 }, viewers: [null], paging: 'none',
				order: { ties: row => row[key] }, verify: sortedBy(key, sort[0] === '+', row => row[key]),
			})),
		...[
			[hosts.a, fields({ followingCount: 4, followersCount: 0, notesCount: 3, usersCount: 3, isNotResponding: true, isBlocked: false })],
			[hosts.b, fields({ followingCount: 0, followersCount: 4, notesCount: 1, usersCount: 1, isNotResponding: true })],
			[hosts.c, fields({ usersCount: 4, isNotResponding: false, latestRequestSentAt: null })],
			[hosts.d.toUpperCase(), fields({ usersCount: 2, isBlocked: true, isNotResponding: false })],
			[hosts.relay, fields({ usersCount: 0, caughtAt: '2003-01-02T00:00:00.000Z', lastCommunicatedAt: '2004-01-03T00:00:00.000Z', isSuspended: true, isNotResponding: true })],
		].map(([host, verify]) => ({ endpoint: 'federation/show-instance', label: `of ${host}`, params: { host }, viewers: [null], ...single, verify })),
		{ endpoint: 'federation/show-instance', label: 'of unknown.example.invalid', params: { host: 'unknown.example.invalid' }, viewers: [null], ...single, status: 204 },
		{ endpoint: 'federation/show-instance', label: 'of a host over 253 characters', params: { host: `${'日本語.'.repeat(64)}example.invalid` }, viewers: [null], ...single, status: 204 },
		{
			// limit=100 ranks every host. Exact other* counts depend on every domain's follows, so only their type is checked.
			endpoint: 'federation/stats', params: { limit: 100 }, viewers: [null], ...single, shape: true,
			verify: body => [
				...['followersCount', 'followingCount'].flatMap((key, n) => {
					const rows = n === 0 ? body.topSubInstances : body.topPubInstances;
					return [...check(rows.length < 100 && rows.every(row => row[key] > 0), `top rows should all have ${key} > 0`), ...sortedBy(key, true, row => row[key])(rows)];
				}),
				...check(body.topSubInstances.find(row => row.host === hosts.b)?.followersCount === 4, 'host b has four local followers'),
				...check(body.topPubInstances.find(row => row.host === hosts.a)?.followingCount === 4, 'host a follows four local users'),
				...check([body.otherFollowersCount, body.otherFollowingCount].every(count => Number.isInteger(count) && count >= 0), 'other counts should be non-negative integers'),
			],
		},
		{
			endpoint: 'meta', viewers: [null], ...single, flags: { detail: true },
			verify: body => [
				...check(body.version === appVersion, 'meta.version matches package.json'),
				...check(JSON.stringify(body.emojis.filter(emoji => emoji.name.startsWith('mxadm')).map(emoji => emoji.name)) === JSON.stringify(['mxadmcat_d', 'mxadmblob_a', 'mxadmblob_b', 'mxadmblob_c', 'mxadmblob_e']), 'emojis by category, then name, null categories last'),
				...check(['square-high', 'horizontal-middle', 'horizontal-big-low', 'square-low'].every(label => body.ads.some(ad => ad.id === admin.ads[label])) && !body.ads.some(ad => ad.id === admin.ads.expired), 'only active ads'),
			],
		},
		{ endpoint: 'stats', viewers: [null], ...single },
		{ endpoint: 'get-online-users-count', viewers: [null], ...single, verify: body => check(body.count >= 1, 'the user active in 2100 is online') },
		...[['mxadmnoted@example.invalid', false], ['MXADMNOTED@example.invalid', true], ['mxadmreporter@example.invalid', true], ['not-an-email', true]].map(([emailAddress, available]) => ({
			endpoint: 'email-address/available', label: `of ${emailAddress}`, params: { emailAddress }, viewers: [null], ...single,
			// Verified addresses only count, the match is case-sensitive, and the format is not checked.
			verify: fields({ available, reason: available ? null : 'used' }),
		})),
		// ap/get never resolves locally here: the fixture URL carries a port, so config.host ('127.0.0.1:PORT')
		// differs from the hostname isSelfHost compares, and the resolver fetches the fixture's own ActivityPub
		// routes over HTTP. These cases gate those routes; resolveLocal is unreachable, and their query counts
		// are 0 by construction (the inner request carries no regression tag).
		// ap/get allows 30 calls per user and hour, and each case reads three times (twice when shape-only).
		apGet('notes/followee/public', `notes/${notes['followee/public'].id}`, noted, { verify: typed('Note') }),
		// The note route serves no non-public note: the self-fetch sees 404 and ap/get fails. The error
		// body carries a stack trace with build paths, so only its shape and the upstream status are compared.
		...['followers', 'specified-matrix', 'local-only'].map(label => apGet(`notes/followee/${label}`, `notes/${notes[`followee/${label}`].id}`, noted, { status: 500, shape: true, verify: notServed })),
		apGet('notes/followee/reply-to-stranger', `notes/${notes['followee/reply-to-stranger'].id}`, noted, { verify: typed('Note') }),
		apGet('notes/followee/public/activity', `notes/${notes['followee/public'].id}/activity`, noted, { verify: typed('Create') }),
		apGet('users/followee', `users/${users.followee.id}`, noted, { verify: typed('Person') }),
		// Polls are served at the note URL as a Question.
		apGet('notes/mutual/poll', `notes/${notes['mutual/poll'].id}`, noted, { verify: typed('Question') }),
		// The follow route renders a Follow only from a local follower to a remote followee.
		apGet('follows/viewer/remote', `follows/${users.viewer.id}/${users.remote.id}`, reporter, { verify: typed('Follow') }),
		apGet('follows/viewer/followee', `follows/${users.viewer.id}/${users.followee.id}`, reporter, { status: 500, shape: true, verify: notServed }),
		apGet('notes/followee/renote-stranger', `notes/${notes['followee/renote-stranger'].id}`, reporter, { verify: typed('Note') }),
		apGet('notes/stranger/deleted', `notes/${notes['stranger/deleted'].id}`, reporter, { status: 500, shape: true, verify: notServed }),
		apGet('notes/followee/public', `notes/${notes['followee/public'].id}`, null, { status: 401 }),
		{ endpoint: 'ping', viewers: [null], ...single, shape: true },
		{ endpoint: 'fetch-rss', label: 'of @mxfollowee', params: { url: `${admin.base}/@mxfollowee.rss` }, viewers: [null], ...single, shape: true, verify: body => check(body.items?.length === 20, 'the feed holds the 20 newest notes') },
		...chartGroups.flatMap(([endpoint, params]) => [
			{ endpoint, params: { ...params, span: 'hour' }, viewers: [null], ...single, shape: true },
			// Nothing was logged before 2020, so every value is zero whatever the current logs hold.
			{ endpoint, label: 'at 2020', params: { ...params, span: 'day', limit: 3, offset: Date.UTC(2020, 0, 1) }, viewers: [null], ...single },
		]),
	];
};

const reportsAs = flags => `admin/abuse-user-reports as ${mod} ${flags}`;
const usersAs = flags => `admin/show-users as admin ${flags}`;
const instancesAs = flags => `federation/instances as anonymous ${flags}`;

// Lists that are expected to be too short for cursor cases.
const expectedShort = [
	// Three reports come from remote reporters, three target remote users and one of those is unresolved.
	...['reporterOrigin=remote', 'targetUserOrigin=remote', 'state=unresolved targetUserOrigin=remote'].map(reportsAs),
	// Emoji filters select a few of this domain's five local and five remote emojis.
	...['query=mxadmalias', 'query=matrix-adm-cat', 'query=nomatch', 'query=admalia', 'query=adm-cat-1', 'query=MXADMBLOB', 'query=mxadmblo_'].map(flags => `admin/emoji/list as ${mod} ${flags}`),
	...[`host=${hosts.a}`, `host=${hosts.a.toUpperCase()}`, `host=${hosts.b}`, 'host=unknown.example.invalid', 'query=mxadmshared', 'query=adm_r', 'query=MXADM']
		.map(flags => `admin/emoji/list-remote as ${mod} ${flags}`),
	// One admin, few moderators, one silenced and one suspended account, two users on host a; the username
	// is never an infix, and the combined filters keep one moderator (plus the admin if the OR leaks).
	...['admin', mod].flatMap(viewer => ['state=admin', 'state=moderator', 'state=silenced', 'state=suspended', `hostname=${hosts.a.toUpperCase()}`, 'username=ADMNOTED',
		'state=adminOrModerator origin=remote', 'state=adminOrModerator username=MXADMMOD', 'state=moderator username=MXADM']
		.map(flags => `admin/show-users as ${viewer} ${flags}`)),
	// noted read two of the four announcements and reporter one.
	`announcements as ${noted} withUnreads=true`, `announcements as ${reporter} withUnreads=true`,
	// Host a only follows, host b is only followed, and host matches are case-sensitive.
	...[noted, 'anonymous'].flatMap(viewer => [
		...[hosts.b, hosts.a.toUpperCase()].map(host => `federation/following of ${host} as ${viewer} flags default`),
		...[hosts.a, hosts.a.toUpperCase()].map(host => `federation/followers of ${host} as ${viewer} flags default`),
		...[hosts.a, hosts.b, hosts.c, hosts.a.toUpperCase()].map(host => `federation/users of ${host} as ${viewer} flags default`),
	]),
	// Five hosts of this domain: one blocked, one suspended, two responding, one subscribed to, one publishing.
	...['blocked=true', 'notResponding=true', 'notResponding=false', 'suspended=true', 'federating=true', 'federating=false', 'subscribing=true', 'publishing=true',
		'host=mxadm-a', 'host=MXADM-B', 'host=mxadm_c', 'host=nomatch'].map(instancesAs),
];

const expectedInert = [
	// The handler declares forwarded but never reads it, and ignores unknown states.
	'admin/abuse-user-reports forwarded=true', 'admin/abuse-user-reports state=bogus',
	// The runner compares lists only; meta's detail flag changes the object, which the digest records.
	'meta detail=false',
];

const ar = labels => labels.map(label => `ar:admin:${label}`);
const i = labels => labels.map(label => `i:admin:${label}`);
const expectations = [
	// Report state, reporter origin and target origin filters, alone and combined.
	[reportsAs('flags default'), { includes: ar(['noted->stranger', 'noted->remote-b1', 'reporter->followee', 'reporter->remote', 'reporter->remote-a2', 'remote-a1->muted', 'remote-b1->noted', 'remote-a2->reporter']) }],
	[reportsAs('state=resolved'), { includes: ar(['noted->remote-b1', 'reporter->followee', 'reporter->remote-a2', 'remote-b1->noted']), excludes: ar(['noted->stranger', 'remote-a1->muted']) }],
	[reportsAs('state=unresolved'), { includes: ar(['noted->stranger', 'reporter->remote', 'remote-a1->muted', 'remote-a2->reporter']), excludes: ar(['noted->remote-b1', 'remote-b1->noted']) }],
	[reportsAs('reporterOrigin=remote'), { includes: ar(['remote-a1->muted', 'remote-b1->noted', 'remote-a2->reporter']), excludes: ar(['noted->stranger']) }],
	[reportsAs('reporterOrigin=local'), { includes: ar(['noted->stranger', 'reporter->remote-a2']), excludes: ar(['remote-a1->muted']) }],
	[reportsAs('targetUserOrigin=remote'), { includes: ar(['noted->remote-b1', 'reporter->remote', 'reporter->remote-a2']), excludes: ar(['noted->stranger', 'remote-a1->muted']) }],
	[reportsAs('targetUserOrigin=local'), { includes: ar(['remote-a1->muted', 'noted->stranger']), excludes: ar(['noted->remote-b1']) }],
	[reportsAs('state=unresolved targetUserOrigin=remote'), { includes: ar(['reporter->remote']), excludes: ar(['noted->remote-b1', 'noted->stranger']) }],
	// Expired ads and deleted announcements are gone.
	[`admin/ad/list as ${mod} flags default`, { includes: ['ad:admin:square-high', 'ad:admin:horizontal-middle', 'ad:admin:horizontal-big-low', 'ad:admin:square-low'], excludes: ['ad:admin:expired'] }],
	[`admin/announcements/list as ${mod} flags default`, { includes: ['an:admin:1', 'an:admin:2', 'an:admin:3', 'an:admin:4'], excludes: ['an:admin:deleted'] }],
	// Local emojis match the query by name, alias or category; remote emojis by host and LIKE.
	[`admin/emoji/list as ${mod} flags default`, { includes: ['e:admin:mxadmblob_a', 'e:admin:mxadmblob_b', 'e:admin:mxadmblob_c', 'e:admin:mxadmcat_d', 'e:admin:mxadmblob_e'], excludes: ['e:admin:mxadm_ra@a', 'e:admin:mxadmshared@b'] }],
	[`admin/emoji/list as ${mod} query=mxadmblob`, { includes: ['e:admin:mxadmblob_a', 'e:admin:mxadmblob_c', 'e:admin:mxadmblob_e'], excludes: ['e:admin:mxadmcat_d'] }],
	[`admin/emoji/list as ${mod} query=mxadmalias`, { includes: ['e:admin:mxadmblob_a'], excludes: ['e:admin:mxadmblob_b'] }],
	[`admin/emoji/list as ${mod} query=matrix-adm-cat`, { includes: ['e:admin:mxadmblob_a', 'e:admin:mxadmblob_b', 'e:admin:mxadmcat_d'], excludes: ['e:admin:mxadmblob_c', 'e:admin:mxadmblob_e'] }],
	[`admin/emoji/list as ${mod} query=admblob`, { includes: ['e:admin:mxadmblob_a', 'e:admin:mxadmblob_b', 'e:admin:mxadmblob_c', 'e:admin:mxadmblob_e'], excludes: ['e:admin:mxadmcat_d'] }],
	[`admin/emoji/list as ${mod} query=admalia`, { includes: ['e:admin:mxadmblob_a'], excludes: ['e:admin:mxadmblob_b'] }],
	[`admin/emoji/list as ${mod} query=adm-cat-1`, { includes: ['e:admin:mxadmblob_a', 'e:admin:mxadmblob_b'], excludes: ['e:admin:mxadmcat_d', 'e:admin:mxadmblob_c'] }],
	...['MXADMBLOB', 'mxadmblo_'].map(query => [`admin/emoji/list as ${mod} query=${query}`, { excludes: ['e:admin:mxadmblob_a', 'e:admin:mxadmblob_b'] }]),
	[`admin/emoji/list-remote as ${mod} flags default`, { includes: ['e:admin:mxadm_ra@a', 'e:admin:mxadm_rb@a', 'e:admin:mxadmshared@a', 'e:admin:mxadmshared@b', 'e:admin:mxadmxrc@c'], excludes: ['e:admin:mxadmblob_a'] }],
	[`admin/emoji/list-remote as ${mod} host=${hosts.a}`, { includes: ['e:admin:mxadm_ra@a', 'e:admin:mxadmshared@a'], excludes: ['e:admin:mxadmshared@b'] }],
	[`admin/emoji/list-remote as ${mod} host=${hosts.a.toUpperCase()}`, { includes: ['e:admin:mxadm_rb@a'], excludes: ['e:admin:mxadmxrc@c'] }],
	[`admin/emoji/list-remote as ${mod} host=${hosts.b}`, { includes: ['e:admin:mxadmshared@b'], excludes: ['e:admin:mxadmshared@a'] }],
	[`admin/emoji/list-remote as ${mod} query=mxadmshared`, { includes: ['e:admin:mxadmshared@a', 'e:admin:mxadmshared@b'], excludes: ['e:admin:mxadm_ra@a'] }],
	[`admin/emoji/list-remote as ${mod} query=adm_r`, { includes: ['e:admin:mxadm_ra@a', 'e:admin:mxadm_rb@a', 'e:admin:mxadmxrc@c'], excludes: ['e:admin:mxadmshared@a'] }],
	// Moderation logs name their target.
	[`admin/show-moderation-logs as ${mod} flags default`, { includes: ['ml:admin:silence/u:admin:silenced', 'ml:admin:addEmoji/e:admin:mxadmblob_a', 'ml:admin:addEmoji/e:admin:mxadmblob_e'] }],
	[`admin/relays/list as ${mod} flags default`, { includes: ['r:admin:relay-a', 'r:admin:relay-b'] }],
	// User states, origins, the username prefix and the host.
	[usersAs('state=admin'), { includes: ['u:admin'], excludes: ['u:admin:moderator'] }],
	[usersAs('state=moderator'), { includes: ['u:admin:moderator'], excludes: ['u:admin'] }],
	[usersAs('state=adminOrModerator'), { includes: ['u:admin', 'u:admin:moderator'], excludes: ['u:viewer'] }],
	[usersAs('state=silenced'), { includes: ['u:admin:silenced'], excludes: ['u:viewer'] }],
	[usersAs('state=suspended'), { includes: ['u:suspended'], excludes: ['u:viewer'] }],
	[usersAs('state=available'), { includes: ['u:viewer', 'u:admin:silenced'], excludes: ['u:suspended'] }],
	[usersAs('state=alive'), { includes: ['u:followee', 'u:admin:remote-a1'], excludes: ['u:admin:noted', 'u:admin:silenced'] }],
	[usersAs('origin=local'), { includes: ['u:viewer', 'u:admin:noted'], excludes: ['u:remote', 'u:admin:remote-a1'] }],
	[usersAs('origin=remote'), { includes: ['u:remote', 'u:admin:remote-a1'], excludes: ['u:viewer'] }],
	[usersAs('username=MXADM'), { includes: ['u:admin:noted', 'u:admin:remote-b1'], excludes: ['u:viewer'] }],
	[usersAs(`hostname=${hosts.a.toUpperCase()}`), { includes: ['u:admin:remote-a1', 'u:admin:remote-a2'], excludes: ['u:admin:remote-b1', 'u:remote'] }],
	[usersAs('username=ADMNOTED'), { excludes: ['u:admin:noted'] }],
	// Each holds whichever way the unbracketed OR binds; u:users:mod is another domain's moderator.
	[usersAs('state=adminOrModerator origin=remote'), { excludes: ['u:admin:moderator'] }],
	[usersAs('state=adminOrModerator username=MXADMMOD'), { includes: ['u:admin:moderator'], excludes: ['u:users:mod'] }],
	[usersAs('state=moderator username=MXADM'), { includes: ['u:admin:moderator'], excludes: ['u:admin', 'u:users:mod'] }],
	// Read announcements drop out with withUnreads; anonymous rows carry no isRead and all stay.
	[`announcements as ${noted} withUnreads=true`, { includes: ['an:admin:2', 'an:admin:3'], excludes: ['an:admin:1', 'an:admin:4'] }],
	[`announcements as ${reporter} withUnreads=true`, { includes: ['an:admin:4'], excludes: ['an:admin:1'] }],
	['announcements as anonymous withUnreads=true', { includes: ['an:admin:1', 'an:admin:4'], excludes: ['an:admin:deleted'] }],
	// following matches the follower's host and followers the followee's, never the other.
	[`federation/following of ${hosts.a} as ${noted} flags default`, { includes: ['fl:admin:remote-a1->noted', 'fl:admin:remote-a2->reporter'], excludes: ['fl:admin:noted->remote-b1'] }],
	[`federation/following of ${hosts.b} as ${noted} flags default`, { excludes: ['fl:admin:noted->remote-b1'] }],
	[`federation/followers of ${hosts.b} as ${noted} flags default`, { includes: ['fl:admin:noted->remote-b1', 'fl:admin:moderator->remote-b1'], excludes: ['fl:admin:remote-a1->noted'] }],
	[`federation/followers of ${hosts.a} as ${noted} flags default`, { excludes: ['fl:admin:remote-a1->noted'] }],
	[`federation/following of ${hosts.a.toUpperCase()} as anonymous flags default`, { excludes: ['fl:admin:remote-a1->noted'] }],
	[`federation/users of ${hosts.a} as ${noted} flags default`, { includes: ['u:admin:remote-a1', 'u:admin:remote-a2'], excludes: ['u:admin:remote-b1'] }],
	[`federation/users of ${hosts.a.toUpperCase()} as anonymous flags default`, { excludes: ['u:admin:remote-a1'] }],
	// Instance filters: every true/false pair splits this domain's five hosts differently.
	[instancesAs('flags default'), { includes: i(['a', 'b', 'c', 'd', 'relay']) }],
	[instancesAs('blocked=true'), { includes: i(['d']), excludes: i(['c']) }],
	[instancesAs('blocked=false'), { includes: i(['c', 'relay']), excludes: i(['d']) }],
	[instancesAs('notResponding=true'), { includes: i(['a', 'b', 'relay']), excludes: i(['c', 'd']) }],
	[instancesAs('notResponding=false'), { includes: i(['c', 'd']), excludes: i(['a']) }],
	[instancesAs('suspended=true'), { includes: i(['relay']), excludes: i(['a']) }],
	[instancesAs('suspended=false'), { includes: i(['d']), excludes: i(['relay']) }],
	[instancesAs('federating=true'), { includes: i(['a', 'b']), excludes: i(['c', 'relay']) }],
	[instancesAs('federating=false'), { includes: i(['c', 'relay']), excludes: i(['a']) }],
	[instancesAs('subscribing=true'), { includes: i(['b']), excludes: i(['a']) }],
	[instancesAs('subscribing=false'), { includes: i(['a']), excludes: i(['b']) }],
	[instancesAs('publishing=true'), { includes: i(['a']), excludes: i(['b']) }],
	[instancesAs('publishing=false'), { includes: i(['b']), excludes: i(['a']) }],
	[instancesAs('host=mxadm-a'), { includes: i(['a']), excludes: i(['b']) }],
	[instancesAs('host=MXADM-B'), { includes: i(['b']), excludes: i(['a']) }],
	[instancesAs('host=mxadm_c'), { includes: i(['c']), excludes: i(['d']) }],
	[instancesAs('host=nomatch'), { excludes: i(['a']) }],
];

// Feed dates are note times: RFC 822 in RSS (toUTCString), ISO 8601 in Atom and JSON Feed.
const feedDateFields = ['pubDate', 'lastBuildDate', 'updated', 'published', 'date_published', 'date_modified'];
const feedDateFormats = [[/^[A-Z][a-z]{2}, \d\d [A-Z][a-z]{2} \d{4} \d\d:\d\d:\d\d GMT$/, '<date rfc822>'], [/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/, '<date iso>']];
const feedDate = value => {
	const known = feedDateFormats.find(([format]) => format.test(value));
	assert.ok(known, `feed: date in an unknown format: ${value}`);
	return known[1];
};
// v12 names the generator without a version; a version would change with every release.
const feedGenerator = text => text.replace(/\d+(?:\.\d+)+\S*$/, '<version>');
const xmlEntities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'' };
const unescapeXml = text => text.replace(/&(amp|lt|gt|quot|apos);/g, (_, entity) => xmlEntities[entity]);
// Declaration, CDATA, closing tag, opening or empty tag, text; any other markup is unexpected.
const xmlTokens = /<\?[^>]*\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<\/([^\s>]+)>|<([^\s/>!?]+)((?:\s+[^\s=]+="[^"]*")*)\s*(\/?)>|([^<]+)|(<)/g;

/**
 * The elements of an RSS or Atom feed in document order as { path, attributes?, text? }, so that each
 * URL is a whole string the recorded aliases replace (a file URL alias only matches a whole string).
 */
function xmlFeed(bytes) {
	const elements = [];
	const open = [];
	for (const [, cdata, close, tag, attributes, empty, text, stray] of new TextDecoder().decode(bytes).matchAll(xmlTokens)) {
		assert.equal(stray, undefined, 'feed: markup that is not an element');
		if (close) {
			assert.equal(open.pop()?.tag, close, `feed: unbalanced </${close}>`);
		} else if (tag) {
			const element = { path: [...open.map(parent => parent.tag), tag].join('/') };
			if (attributes) element.attributes = Object.fromEntries([...attributes.matchAll(/([^\s=]+)="([^"]*)"/g)].map(([, name, value]) => [name, unescapeXml(value)]));
			elements.push(element);
			if (!empty) open.push({ tag, element });
		} else if (cdata !== undefined || text?.trim()) {
			assert.ok(open.length, 'feed: text outside the root element');
			const { element } = open.at(-1);
			element.text = (element.text ?? '') + (cdata ?? unescapeXml(text));
		}
	}
	assert.equal(open.length, 0, 'feed: unclosed elements');
	for (const element of elements) {
		const field = element.path.split('/').at(-1);
		if (element.text && feedDateFields.includes(field)) element.text = feedDate(element.text);
		if (element.text && field === 'generator') element.text = feedGenerator(element.text);
		// The enclosure type is taken from the URL's extension. A local file URL has none, so v12 sends
		// `image/` and the whole path, whose storage key is random.
		const { url, type } = element.attributes ?? {};
		if (url && type) element.attributes.type = type.replace(new URL(url).pathname, '<url path>');
	}
	return elements;
}

function jsonFeed(bytes) {
	const feed = JSON.parse(new TextDecoder().decode(bytes));
	const dated = object => Object.fromEntries(Object.entries(object).map(([key, value]) => [key, typeof value === 'string' && feedDateFields.includes(key) ? feedDate(value) : value]));
	return { ...dated(feed), items: feed.items.map(dated) };
}

const feeds = { rss: xmlFeed, atom: xmlFeed, json: jsonFeed };
const httpSpecs = () => [
	// The 20 newest public and home notes that are not pure renotes, with a CW as the summary and an image as the enclosure.
	...Object.entries(feeds).map(([format, body]) => ({ name: `feed ${format} of @mxfollowee`, path: `/@mxfollowee.${format}`, body })),
	...Object.keys(feeds).flatMap(format => [
		// The users seed asserts that pend never posts; v12 answers 500 for a feed without notes.
		{ name: `feed ${format} of @mxuspend without notes`, path: `/@mxuspend.${format}`, expected: 500 },
		{ name: `feed ${format} of suspended @mxsuspended`, path: `/@mxsuspended.${format}`, expected: 404 },
		{ name: `feed ${format} of unknown @mxadmnobody`, path: `/@mxadmnobody.${format}`, expected: 404 },
	]),
];

export default { name: 'admin', seed, specs, expectations, expectedShort, expectedInert, httpSpecs };
