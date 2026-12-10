import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { requireBackend } from '../harness.mjs';
import { remoteActor } from '../remote-actor.mjs';
import { assertion, credential, registration } from '../webauthn.mjs';

/**
 * Account domain: security keys, account deletion, exports and imports (db
 * queue jobs), bulk read markers, the registry, email verification and the
 * password reset flow. Every mutating scenario uses its own signed-up users.
 */

const sha256 = data => createHash('sha256').update(data).digest('hex');
const remoteHost = 'remote-a.example.invalid';
const remoteAcct = `wmacctremote@${remoteHost}`;

// Unauthenticated limits (signin, request-reset-password) are per client IP and
// koa trusts X-Forwarded-For, so every such call gets its own address in 198.18.41.0/24.
let lastAddress = 0;
const freshAddress = () => {
	assert.ok(lastAddress < 254, 'account domain ran out of forwarded addresses');
	return { 'x-forwarded-for': `198.18.41.${++lastAddress}` };
};

const outcome = ({ status, body }, ctx) => ({ status, body: ctx.errorBody(body) });
const aliasOf = (ctx, id) => ctx.o.aliases.get(id) ?? id;
const byAlias = (ctx, rows, key) => [...rows].sort((a, b) => aliasOf(ctx, a[key]).localeCompare(aliasOf(ctx, b[key])));
/** Job data as recorded: `user` is the whole cached account (with its token), so only its id is kept. */
const jobData = ({ user, ...rest }) => ({ user: { id: user.id }, ...rest });

/** Selected fields of the caller's own detailed profile (`i` with the native token). */
async function me(ctx, user, fields) {
	const { status, body } = await ctx.call('i', {}, user);
	assert.equal(status, 200, `i: ${JSON.stringify(body).slice(0, 300)}`);
	return Object.fromEntries(fields.map(field => [field, body[field]]));
}

/**
 * Runs `action` (an endpoint call that enqueues one db job named `name` for
 * `user`) with the db queue paused, then lets the job run and returns the
 * response and the job's data and outcome.
 */
async function dbJob(ctx, name, user, action) {
	let response;
	const [job] = await ctx.jobs.capture(ctx.queues.db, async () => {
		response = await action();
		assert.equal(response.status, 204, `${name}: ${JSON.stringify(response.body).slice(0, 300)}`);
	}, { match: job => job.name === name && job.data.user?.id === user.id });
	const [done] = await ctx.jobs.release(ctx.queues.db, [job], { timeout: 30000 });
	const result = done.status === 'completed' ? { result: done.result } : { reason: done.reason };
	return { response: outcome(response, ctx), job: { name, data: jobData(job.data), status: done.status, ...result } };
}

/**
 * Runs `action` with the deliver queue paused, captures the `count` deliveries
 * matching `match`, removes them (their .invalid inboxes would be retried for
 * hours) and resumes the queue. Returns the action's result and the
 * deliveries sorted by inbox, without the JSON-LD context.
 */
async function deliveries(ctx, match, count, action) {
	let result;
	let jobs = [];
	try {
		jobs = await ctx.jobs.capture(ctx.queues.deliver, async () => { result = await action(); }, { match, count });
	} finally {
		await ctx.jobs.remove(jobs);
		await ctx.jobs.release(ctx.queues.deliver);
	}
	const sent = jobs.map(({ data: { user, to, content: { '@context': _, ...content } } }) => ({ user, to, content }))
		.sort((a, b) => a.to.localeCompare(b.to));
	return { result, deliveries: sent };
}

/** A local follow of the domain's remote actor, accepted by a signed Accept as a real server would. */
async function followRemote(ctx, remote, user) {
	await deliveries(ctx, job => job.data.user.id === user.id && job.data.content?.type === 'Follow', 1,
		() => ctx.tools.call('following/create', { userId: remote.id }, user));
	const follow = { type: 'Follow', id: `${ctx.f.base}/follows/${user.id}/${remote.id}`, actor: `${ctx.f.base}/users/${user.id}`, object: remote.uri };
	await remote.post({ '@context': 'https://www.w3.org/ns/activitystreams', id: `${remote.uri}/accepts/${user.id}`, type: 'Accept', actor: remote.uri, object: follow });
	await ctx.f.idle();
}

/** The single drive file an export job wrote for `user`, and its content. */
async function exportedFile(ctx, user, prefix, label) {
	const rows = await ctx.sql(`SELECT id, "userId", name, type, "isSensitive", "folderId", "isLink", "storedInternal", comment, properties, url, size
		FROM drive_file WHERE "userId" = $1 AND name LIKE $2 ORDER BY id`, [user.id, `${prefix}-%`]);
	assert.equal(rows.length, 1, `${label}: one exported file`);
	const [{ size, ...row }] = rows;
	ctx.alias(row.id, `f:wm:acct:${label}`);
	ctx.alias(row.url, `f:wm:acct:${label}:url`);
	const response = await fetch(row.url, { signal: AbortSignal.timeout(15000) });
	assert.equal(response.status, 200, `${label}: exported file served`);
	const body = Buffer.from(await response.arrayBuffer());
	// The local acct holds host:port, so the size depends on the port; only its consistency is kept.
	return { file: { ...row, name: row.name.replace(/\d{4}(-\d\d){5}/, '<datetime>'), sizeMatchesContent: Number(size) === body.length }, body };
}

const lines = body => body.toString('utf8').split('\n');
const uploadCsv = (ctx, label, owner, rows, name = 'import.csv') => ctx.tools.upload(label, owner, Buffer.from(rows.join('\n') + '\n'), 'text/csv', name);

/** The first mail after `mark`, without the HTML part (recorded as whether it contains `expected`). */
async function mailSince(ctx, mark, expected) {
	const messages = await ctx.smtp.waitFor(mark + 1);
	const { html, ...message } = messages[mark].normalized;
	return { ...message, htmlContainsExpected: html?.includes(expected) ?? false };
}

/** Sets and verifies an email address through the API and the emailed link (inside withMeta(smtpMeta)). */
async function verifiedEmail(ctx, user, email, label) {
	const mark = ctx.smtp.messages.length;
	const response = await ctx.call('i/update-email', { password: user.password, email }, user);
	assert.equal(response.status, 200, `${label}: ${JSON.stringify(response.body).slice(0, 300)}`);
	const [{ emailVerifyCode: code }] = await ctx.sql('SELECT "emailVerifyCode" FROM user_profile WHERE "userId" = $1', [user.id]);
	assert.match(code, /^[a-z0-9]{16}$/);
	ctx.alias(code, `${label}/verify-code`);
	const link = `${ctx.f.base}/verify-email/${code}`;
	const mail = await mailSince(ctx, mark, link);
	const verify = await fetch(link, { signal: AbortSignal.timeout(15000) });
	const verifyBody = await verify.text();
	await ctx.f.idle();
	return { update: { status: response.status, email: response.body.email, emailVerified: response.body.emailVerified }, mail, verify: { status: verify.status, body: verifyBody } };
}

async function enableTotp(ctx, user) {
	const { secret } = await ctx.tools.call('i/2fa/register', { password: user.password }, user);
	// i/2fa/done accepts only the current 30-second step; avoid generating a token just before a boundary.
	const remaining = 30000 - Date.now() % 30000;
	if (remaining < 5000) await delay(remaining + 100);
	await ctx.tools.call('i/2fa/done', { token: requireBackend('speakeasy').totp({ secret, encoding: 'base32' }) }, user);
}

export default {
	name: 'account',
	async setup(ctx) {
		// A dedicated remote actor on the base seed's remote-a host (same shared inbox), so
		// remote follows, mutes, blocks and list entries never touch the base remote users.
		const remote = await remoteActor(ctx.f, { id: 'wmacctremote01', instanceId: 'wmacctremote02', username: 'wmacctremote', host: remoteHost, template: ctx.seed.users.stranger.id, inbox: ctx.queues.inbox });
		ctx.alias(remote.id, 'u:wm:acct:remote');
		return { remote, twoFactor: {}, reset: {} };
	},
	scenarios(ctx, { remote, twoFactor, reset }) {
		const host = new URL(ctx.f.base).host;
		const rpId = new URL(ctx.f.base).hostname;
		const securityKey = credential('wm-account-2fa');

		return [{
			name: 'i/2fa/register-key stores a hashed registration challenge',
			run: async () => {
				const user = twoFactor.user = await ctx.signup('acct2fa');
				const without2fa = await ctx.signup('acct2fano');
				await enableTotp(ctx, user);
				const wrongPassword = await ctx.call('i/2fa/register-key', { password: 'wrong' }, user);
				const not2fa = await ctx.call('i/2fa/register-key', { password: without2fa.password }, without2fa);
				const response = await ctx.call('i/2fa/register-key', { password: user.password }, user);
				const { challengeId, challenge } = response.body;
				assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
				twoFactor.challenge = { challengeId, challenge };
				ctx.alias(challengeId, 'wm:acct:2fa/challenge-1');
				ctx.alias(challenge, 'wm:acct:2fa/challenge-1:value');
				const rows = await ctx.sql('SELECT id, "userId", challenge, "registrationChallenge" FROM attestation_challenge WHERE "userId" = $1 ORDER BY id', [user.id]);
				return {
					wrongPassword: outcome(wrongPassword, ctx),
					without2fa: outcome(not2fa, ctx),
					response: outcome(response, ctx),
					challenges: rows.map(({ challenge: hash, ...row }) => ({ ...row, storedAsSha256OfChallenge: hash === sha256(Buffer.from(challenge, 'utf8')) })),
				};
			},
		}, {
			name: 'i/2fa/key-done registers a none-attested security key',
			run: async () => {
				const { user, challenge: { challengeId, challenge } } = twoFactor;
				const keyDone = (params, name = 'wm key') => ctx.call('i/2fa/key-done', { password: user.password, name, ...params }, user);
				const challenges = async () => Number((await ctx.sql('SELECT count(*) FROM attestation_challenge WHERE "userId" = $1', [user.id]))[0].count);
				const response = await keyDone({ challengeId, ...registration({ rpId, origin: ctx.f.base, challenge, credential: securityKey }) });
				const keys = await ctx.sql('SELECT id, "userId", name, "publicKey" FROM user_security_key WHERE "userId" = $1 ORDER BY id', [user.id]);
				const afterSuccess = { challengesLeft: await challenges(), me: await me(ctx, user, ['twoFactorEnabled', 'securityKeys', 'securityKeysList']) };
				const reusedChallenge = await keyDone({ challengeId, ...registration({ rpId, origin: ctx.f.base, challenge, credential: securityKey }) });

				const second = (await ctx.tools.call('i/2fa/register-key', { password: user.password }, user));
				ctx.alias(second.challengeId, 'wm:acct:2fa/challenge-2');
				ctx.alias(second.challenge, 'wm:acct:2fa/challenge-2:value');
				const wrongOrigin = await keyDone({ challengeId: second.challengeId, ...registration({ rpId, origin: 'http://127.0.0.1:1', challenge: second.challenge, credential: securityKey }) });
				const challengesAfterWrongOrigin = await challenges();
				// The same credential again: v12 has no duplicate guard, so the insert hits the primary key.
				const duplicate = await keyDone({ challengeId: second.challengeId, ...registration({ rpId, origin: ctx.f.base, challenge: second.challenge, credential: securityKey }) }, 'wm key again');
				return {
					response: outcome(response, ctx),
					keys: keys.map(({ publicKey, ...key }) => ({ ...key, publicKeyIsUncompressedPoint: publicKey === securityKey.publicKey.toString('hex') })),
					afterSuccess,
					reusedChallenge: outcome(reusedChallenge, ctx),
					wrongOrigin: outcome(wrongOrigin, ctx),
					challengesAfterWrongOrigin,
					duplicate: outcome(duplicate, ctx),
					challengesAfterDuplicate: await challenges(),
					keysAfterDuplicate: Number((await ctx.sql('SELECT count(*) FROM user_security_key WHERE "userId" = $1', [user.id]))[0].count),
				};
			},
		}, {
			name: 'i/2fa/password-less enables signin with the security key alone',
			run: async () => {
				const { user } = twoFactor;
				const response = await ctx.call('i/2fa/password-less', { value: true }, user);
				const [profile] = await ctx.sql('SELECT "usePasswordLessLogin" FROM user_profile WHERE "userId" = $1', [user.id]);
				// A wrong password now yields a WebAuthn challenge instead of 403.
				const challenged = await ctx.call('signin', { username: user.username, password: 'wrong' }, null, { headers: freshAddress() });
				assert.equal(challenged.status, 200, `password-less signin challenge: ${JSON.stringify(challenged.body).slice(0, 300)}`);
				const { challenge, challengeId } = challenged.body;
				ctx.alias(challengeId, 'wm:acct:2fa/signin-challenge');
				ctx.alias(challenge, 'wm:acct:2fa/signin-challenge:value');
				const stored = await ctx.sql('SELECT id, "registrationChallenge" FROM attestation_challenge WHERE "userId" = $1 ORDER BY id', [user.id]);
				const signedIn = await ctx.call('signin', {
					username: user.username, password: 'wrong', challengeId,
					...assertion({ rpId, origin: ctx.f.base, challenge, credential: securityKey }),
				}, null, { headers: freshAddress() });
				return {
					response: outcome(response, ctx),
					profile,
					me: await me(ctx, user, ['usePasswordLessLogin']),
					challenged: outcome(challenged, ctx),
					storedChallenges: stored,
					signedIn: outcome(signedIn, ctx),
				};
			},
		}, {
			name: 'i/2fa/remove-key deletes the key but keeps password-less signin on',
			run: async () => {
				const { user } = twoFactor;
				const id = securityKey.id.toString('hex');
				const wrongPassword = await ctx.call('i/2fa/remove-key', { password: 'wrong', credentialId: id }, user);
				const unknown = await ctx.call('i/2fa/remove-key', { password: user.password, credentialId: '00'.repeat(16) }, user);
				const keysAfterUnknown = Number((await ctx.sql('SELECT count(*) FROM user_security_key WHERE "userId" = $1', [user.id]))[0].count);
				const response = await ctx.call('i/2fa/remove-key', { password: user.password, credentialId: id }, user);
				const keys = Number((await ctx.sql('SELECT count(*) FROM user_security_key WHERE "userId" = $1', [user.id]))[0].count);
				// usePasswordLessLogin stays true with no key left: a wrong password now fails with "no keys".
				const signin = await ctx.call('signin', { username: user.username, password: 'wrong' }, null, { headers: freshAddress() });
				return {
					wrongPassword: outcome(wrongPassword, ctx),
					unknown: outcome(unknown, ctx),
					keysAfterUnknown,
					response: outcome(response, ctx),
					keys,
					me: await me(ctx, user, ['twoFactorEnabled', 'usePasswordLessLogin', 'securityKeys', 'securityKeysList']),
					signinWithWrongPassword: outcome(signin, ctx),
				};
			},
		}, {
			name: 'i/export-following writes a CSV of accepted follows',
			run: async () => {
				const [fA, fB, fC, locked] = [await ctx.signup('acctfa'), await ctx.signup('acctfb'), await ctx.signup('acctfc'), await ctx.signup('acctflocked')];
				await ctx.tools.call('i/update', { isLocked: true }, locked);
				const variants = [['acctexpf', {}], ['acctexpfmute', { excludeMuting: true }], ['acctexpfinact', { excludeInactive: true }]];
				const exporters = [];
				for (const [name] of variants) {
					const exporter = await ctx.signup(name);
					for (const target of [fA, fB, fC, locked]) await ctx.tools.call('following/create', { userId: target.id }, exporter);
					await followRemote(ctx, remote, exporter);
					exporters.push(exporter);
				}
				await ctx.tools.call('mute/create', { userId: fB.id }, exporters[1]);
				const results = [];
				for (const [index, [name, params]] of variants.entries()) {
					// No API sets an old updatedAt, and excludeInactive skips users not updated for 90 days.
					if (params.excludeInactive) await ctx.sql('UPDATE "user" SET "updatedAt" = \'2000-01-01T00:00:00Z\' WHERE id = $1', [fC.id]);
					const { response, job } = await dbJob(ctx, 'exportFollowing', exporters[index], () => ctx.call('i/export-following', params, exporters[index]));
					const { file, body } = await exportedFile(ctx, exporters[index], 'following', `${name}/export`);
					results.push({ params, response, job, file, lines: lines(body) });
				}
				const again = await ctx.call('i/export-following', {}, exporters[0]);
				return { pendingRequestTo: locked.id, inactiveUpdatedAt: Date.UTC(2000, 0, 1), results, secondCallWithinTheHour: outcome(again, ctx) };
			},
		}, {
			name: 'i/export-mute writes a CSV of indefinite mutes',
			run: async () => {
				const exporter = await ctx.signup('acctexpm');
				const [mA, mB] = [await ctx.signup('acctma'), await ctx.signup('acctmb')];
				const expiresAt = Date.UTC(2100, 0, 1);
				await ctx.tools.call('mute/create', { userId: mA.id }, exporter);
				await ctx.tools.call('mute/create', { userId: mB.id, expiresAt }, exporter);
				await ctx.tools.call('mute/create', { userId: remote.id }, exporter);
				const { response, job } = await dbJob(ctx, 'exportMuting', exporter, () => ctx.call('i/export-mute', {}, exporter));
				const { file, body } = await exportedFile(ctx, exporter, 'mute', 'acctexpm/export');
				return { expiringMute: { userId: mB.id, expiresAt }, response, job, file, lines: lines(body) };
			},
		}, {
			name: 'i/export-blocking writes a CSV of blockees',
			run: async () => {
				const exporter = await ctx.signup('acctexpb');
				const bA = await ctx.signup('acctba');
				await ctx.tools.call('blocking/create', { userId: bA.id }, exporter);
				await deliveries(ctx, job => job.data.user.id === exporter.id && job.data.content?.type === 'Block', 1,
					() => ctx.tools.call('blocking/create', { userId: remote.id }, exporter));
				const { response, job } = await dbJob(ctx, 'exportBlocking', exporter, () => ctx.call('i/export-blocking', {}, exporter));
				const { file, body } = await exportedFile(ctx, exporter, 'blocking', 'acctexpb/export');
				return { response, job, file, lines: lines(body) };
			},
		}, {
			name: 'i/export-notes writes the notes as JSON',
			run: async () => {
				const exporter = await ctx.signup('acctexpn');
				const other = await ctx.signup('acctexpnother');
				const target = await ctx.tools.post('wm:acct:expnother/public', other, { text: 'export target' });
				const channel = await ctx.tools.call('channels/create', { name: 'wm account export channel' }, exporter);
				ctx.alias(channel.id, 'c:wm:acct:expn');
				const image = await ctx.tools.upload('wm:acct:expn/image', exporter, ctx.uniquePng('wm account export notes'), 'image/png', 'export.png');
				const post = (label, params) => ctx.tools.post(`wm:acct:expn/${label}`, exporter, params);
				const root = await post('public', { text: 'export public' });
				await post('home', { text: 'export home', visibility: 'home' });
				await post('followers', { text: 'export followers', visibility: 'followers' });
				await post('specified', { text: 'export specified', visibility: 'specified', visibleUserIds: [other.id] });
				await post('local-only', { text: 'export local only', localOnly: true });
				await post('cw', { text: 'export behind a warning', cw: 'export warning' });
				await post('poll', { text: 'export poll', poll: { choices: ['a', 'b'] } });
				await post('file', { text: 'export file', fileIds: [image.id] });
				await post('reply', { text: 'export reply', replyId: root.id });
				await post('renote', { renoteId: target.id });
				await post('quote', { text: 'export quote', renoteId: target.id });
				await post('channel', { text: 'export channel', channelId: channel.id });
				const deleted = await post('deleted', { text: 'export deleted' });
				await ctx.tools.call('notes/delete', { noteId: deleted.id }, exporter);
				const { response, job } = await dbJob(ctx, 'exportNotes', exporter, () => ctx.call('i/export-notes', {}, exporter));
				const { file, body } = await exportedFile(ctx, exporter, 'notes', 'acctexpn/export');
				return { response, job, file, notes: JSON.parse(body.toString('utf8')) };
			},
		}, {
			name: 'i/export-user-lists writes list memberships as CSV',
			run: async () => {
				const exporter = await ctx.signup('acctexpl');
				const [a, b] = [await ctx.signup('accteua'), await ctx.signup('accteub')];
				for (const [name, members] of [['wm list one', [a, remote]], ['wm list two', [b]], ['wm empty', []]]) {
					const list = await ctx.tools.call('users/lists/create', { name }, exporter);
					ctx.alias(list.id, `l:wm:acct:expl/${name}`);
					for (const member of members) await ctx.tools.call('users/lists/push', { listId: list.id, userId: member.id }, exporter);
				}
				const { response, job } = await dbJob(ctx, 'exportUserLists', exporter, () => ctx.call('i/export-user-lists', {}, exporter));
				const { file, body } = await exportedFile(ctx, exporter, 'user-lists', 'acctexpl/export');
				// Neither the lists nor their members are read in a fixed order (v12), so lines are sorted.
				return { response, job, file, sortedLines: lines(body).sort() };
			},
		}, {
			name: 'export-custom-emojis zips the local emojis with meta.json',
			run: async () => {
				const admin = ctx.seed.users.admin;
				const owner = await ctx.signup('acctemoji');
				const uploads = {};
				const emojis = {};
				for (const letter of ['a', 'b', 'c']) {
					const bytes = ctx.uniquePng(`wm account emoji ${letter}`);
					const file = await ctx.tools.upload(`wm:acct:emoji/${letter}`, owner, bytes, 'image/png', `wmacct_${letter}.png`);
					uploads[`wmacct_${letter}.png`] = bytes;
					// admin/emoji/add names the emoji after the file name.
					emojis[letter] = (await ctx.tools.call('admin/emoji/add', { fileId: file.id }, admin)).id;
					ctx.alias(emojis[letter], `e:wm:acct:${letter}`);
				}
				await ctx.tools.call('admin/emoji/update', { id: emojis.a, name: 'wmacct_a', category: 'wm', aliases: ['wmx'] }, admin);
				// No API sets a local emoji's URL; an unrouted loopback path answers 404 for the download-failure branch.
				await ctx.sql('UPDATE emoji SET "originalUrl" = $1 WHERE id = $2', [`${ctx.loopback.origin}/missing.png`, emojis.c]);
				const requestMark = ctx.loopback.requests.length;
				try {
					// The exporter is not a moderator: v12 lets any authenticated user export every local emoji.
					// (Exporting as the shared admin would also collide with its 1/hour limit in other domains.)
					const { response, job } = await dbJob(ctx, 'exportCustomEmojis', owner, () => ctx.call('export-custom-emojis', {}, owner));
					const { file, body } = await exportedFile(ctx, owner, 'custom-emojis', 'acctemoji/emoji-export');
					const archive = await requireBackend('unzipper').Open.buffer(body);
					const ours = archive.files.filter(entry => entry.type === 'File' && (entry.path === 'meta.json' || entry.path.startsWith('wmacct_')));
					const entries = {};
					for (const entry of ours) entries[entry.path] = await entry.buffer();
					const meta = JSON.parse(entries['meta.json'].toString('utf8'));
					return {
						response, job, file,
						entries: Object.keys(entries).sort().map(path => ({ path, matchesUpload: path === 'meta.json' ? null : sha256(entries[path]) === sha256(uploads[path]) })),
						meta: {
							metaVersion: meta.metaVersion, host: meta.host, exportedAtIsString: typeof meta.exportedAt === 'string',
							emojis: meta.emojis.filter(item => item.emoji.name.startsWith('wmacct_')),
						},
						failedDownloads: ctx.loopback.requests.slice(requestMark).filter(request => request.path === '/missing.png').map(({ method, path, status }) => ({ method, path, status })),
					};
				} finally {
					// Emojis are instance-wide; later scenarios must not see these.
					for (const id of Object.values(emojis)) await ctx.tools.call('admin/emoji/delete', { id }, admin);
				}
			},
		}, {
			name: 'i/import-following follows the listed accounts',
			run: async () => {
				const importer = await ctx.signup('acctimpf');
				const [iA, iB, iLocked, iA2] = [await ctx.signup('acctia'), await ctx.signup('acctib'), await ctx.signup('acctilocked'), await ctx.signup('acctia2')];
				await ctx.tools.call('i/update', { isLocked: true }, iLocked);
				const csv = [`@${iA.username}`, `${iB.username}@${host}`, `${iLocked.username}@${host}`, remoteAcct, '@wmacctnobody', 'ghost@unknown.example.invalid', `@${importer.username}`, `${iA2.username},extra,cols`];
				const file = await uploadCsv(ctx, 'wm:acct:impf/csv', importer, csv, 'follow.csv');
				const { result: { response, job }, deliveries: sent } = await deliveries(ctx, job => job.data.user.id === importer.id && job.data.content?.type === 'Follow', 1,
					() => dbJob(ctx, 'importFollowing', importer, () => ctx.call('i/import-following', { fileId: file.id }, importer)));
				// follow() is not awaited by the job, so the rows are polled.
				const [following, requests, notifications] = await ctx.eventually(async () => {
					const rows = await Promise.all([
						ctx.sql('SELECT "followeeId" FROM following WHERE "followerId" = $1', [importer.id]),
						ctx.sql('SELECT "followeeId", "requestId" FROM follow_request WHERE "followerId" = $1', [importer.id]),
						ctx.sql('SELECT "notifieeId", type, "notifierId" FROM notification WHERE "notifierId" = $1', [importer.id]),
					]);
					assert.deepEqual(rows.map(r => r.length), [3, 2, 4]);
					return rows;
				}, 'imported follows written');
				const counters = await ctx.sql('SELECT id, "followingCount", "followersCount" FROM "user" WHERE id = ANY($1)', [[importer.id, iA.id, iB.id, iLocked.id, iA2.id]]);

				const noFile = await ctx.signup('acctimpfnofile');
				const missing = await ctx.call('i/import-following', { fileId: 'wmacctnosuchfile' }, noFile);
				const big = await ctx.signup('acctimpfbig');
				const bigFile = await ctx.tools.upload('wm:acct:impfbig/csv', big, Buffer.alloc(50001, 'a'), 'text/csv', 'big.csv');
				const tooBig = await ctx.call('i/import-following', { fileId: bigFile.id }, big);
				return {
					csv, response, job,
					following: byAlias(ctx, following, 'followeeId'),
					followRequests: byAlias(ctx, requests, 'followeeId'),
					notifications: byAlias(ctx, notifications, 'notifieeId'),
					counters: byAlias(ctx, counters, 'id'),
					deliveries: sent,
					noSuchFile: outcome(missing, ctx),
					tooBigFile: outcome(tooBig, ctx),
				};
			},
		}, {
			name: 'i/import-muting mutes the listed accounts, even from another user\'s file',
			run: async () => {
				const importer = await ctx.signup('acctimpm');
				const owner = await ctx.signup('acctimpmowner');
				const [pre, a, b] = [await ctx.signup('acctmpre'), await ctx.signup('acctma2'), await ctx.signup('acctmb2')];
				await ctx.tools.call('mute/create', { userId: pre.id }, importer);
				const csv = [`@${a.username}`, `${b.username}@${host}`, remoteAcct, '@wmacctnobody', `@${importer.username}`, `@${pre.username}`];
				// The endpoint looks the file up by id only: a file in another user's drive is imported.
				const file = await uploadCsv(ctx, 'wm:acct:impmowner/csv', owner, csv, 'mute.csv');
				const { response, job } = await dbJob(ctx, 'importMuting', importer, () => ctx.call('i/import-muting', { fileId: file.id }, importer));
				const mutings = await ctx.sql('SELECT "muteeId", "expiresAt" FROM muting WHERE "muterId" = $1 ORDER BY id', [importer.id]);
				const list = await ctx.call('mute/list', {}, importer);
				return { csv, fileOwner: owner.id, response, job, mutings, muteList: { status: list.status, muteeIds: list.body.map(muting => muting.muteeId) } };
			},
		}, {
			name: 'i/import-blocking blocks the listed accounts',
			run: async () => {
				const importer = await ctx.signup('acctimpb');
				const kA = await ctx.signup('acctka');
				await ctx.tools.call('following/create', { userId: kA.id }, importer);
				await ctx.tools.call('following/create', { userId: importer.id }, kA);
				const list = await ctx.tools.call('users/lists/create', { name: 'wm k list' }, kA);
				ctx.alias(list.id, 'l:wm:acct:ka');
				await ctx.tools.call('users/lists/push', { listId: list.id, userId: importer.id }, kA);
				const relation = async () => ({
					following: byAlias(ctx, await ctx.sql('SELECT "followerId", "followeeId" FROM following WHERE "followerId" = ANY($1) AND "followeeId" = ANY($1)', [[importer.id, kA.id]]), 'followerId'),
					counters: byAlias(ctx, await ctx.sql('SELECT id, "followingCount", "followersCount" FROM "user" WHERE id = ANY($1)', [[importer.id, kA.id]]), 'id'),
					listMembers: Number((await ctx.sql('SELECT count(*) FROM user_list_joining WHERE "userListId" = $1', [list.id]))[0].count),
				});
				const before = await relation();
				const csv = [`@${kA.username}`, remoteAcct, '@wmacctnobody', `@${importer.username}`];
				const file = await uploadCsv(ctx, 'wm:acct:impb/csv', importer, csv, 'block.csv');
				const { result: { response, job }, deliveries: sent } = await deliveries(ctx, job => job.data.user.id === importer.id && job.data.content?.type === 'Block', 1,
					() => dbJob(ctx, 'importBlocking', importer, () => ctx.call('i/import-blocking', { fileId: file.id }, importer)));
				const blockings = await ctx.sql('SELECT id, "blockeeId" FROM blocking WHERE "blockerId" = $1 ORDER BY id', [importer.id]);
				// Blocks are inserted one line at a time, so id order is the CSV order.
				blockings.forEach((row, index) => ctx.alias(row.id, `b:wm:acct:impb/${index + 1}`));
				return { csv, before, response, job, blockings, after: await relation(), deliveries: sent };
			},
		}, {
			name: 'i/import-user-lists creates lists and adds members',
			run: async () => {
				const importer = await ctx.signup('acctimpl');
				const [lA, lB] = [await ctx.signup('acctla'), await ctx.signup('acctlb')];
				const existing = await ctx.tools.call('users/lists/create', { name: 'wm existing' }, importer);
				await ctx.tools.call('users/lists/push', { listId: existing.id, userId: lA.id }, importer);
				const csv = [`wm imported,@${lA.username}`, `wm imported,${lB.username}@${host}`, `wm remote,${remoteAcct}`, 'wm unresolvable,ghost@unknown.example.invalid', `wm existing,@${lA.username}`, 'nocomma'];
				const file = await uploadCsv(ctx, 'wm:acct:impl/csv', importer, csv, 'lists.csv');
				const { response, job } = await dbJob(ctx, 'importUserLists', importer, () => ctx.call('i/import-user-lists', { fileId: file.id }, importer));
				// push() is not awaited by the job, so the joinings are polled.
				const joinings = await ctx.eventually(async () => {
					const rows = await ctx.sql('SELECT j."userListId", j."userId" FROM user_list_joining j JOIN user_list l ON l.id = j."userListId" WHERE l."userId" = $1', [importer.id]);
					assert.equal(rows.length, 4);
					return rows;
				}, 'imported list members written');
				const lists = await ctx.sql('SELECT id, name FROM user_list WHERE "userId" = $1 ORDER BY name', [importer.id]);
				for (const list of lists) ctx.alias(list.id, `l:wm:acct:impl/${list.name}`);
				const label = row => `${aliasOf(ctx, row.userListId)} ${aliasOf(ctx, row.userId)}`;
				const read = await ctx.call('users/lists/list', {}, importer);
				return {
					csv, response, job, lists,
					joinings: joinings.sort((a, b) => label(a).localeCompare(label(b))),
					listRead: {
						status: read.status,
						lists: read.body.map(({ name, userIds }) => ({ name, userIds: [...userIds].sort((a, b) => aliasOf(ctx, a).localeCompare(aliasOf(ctx, b))) }))
							.sort((a, b) => a.name.localeCompare(b.name)),
					},
				};
			},
		}, {
			name: 'i/read-all-messaging-messages marks direct and group messages read',
			run: async () => {
				const [reader, s1, s2] = [await ctx.signup('acctmsgr'), await ctx.signup('acctmsgs1'), await ctx.signup('acctmsgs2')];
				const ids = [];
				const send = async (label, from, params) => {
					const message = await ctx.tools.call('messaging/messages/create', params, from);
					ctx.alias(message.id, `m:wm:acct:${label}`);
					ids.push(message.id);
				};
				await send('s1-to-r-1', s1, { userId: reader.id, text: 'direct one' });
				await send('s1-to-r-2', s1, { userId: reader.id, text: 'direct two' });
				await send('r-to-s1', reader, { userId: s1.id, text: 'direct reply' });
				const group = await ctx.tools.call('users/groups/create', { name: 'wm account group' }, s2);
				ctx.alias(group.id, 'g:wm:acct:msg');
				await ctx.tools.call('users/groups/invite', { groupId: group.id, userId: reader.id }, s2);
				const [invitation] = await ctx.sql('SELECT id FROM user_group_invitation WHERE "userId" = $1', [reader.id]);
				await ctx.tools.call('users/groups/invitations/accept', { invitationId: invitation.id }, reader);
				await send('s2-group-1', s2, { groupId: group.id, text: 'group one' });
				await send('s2-group-2', s2, { groupId: group.id, text: 'group two' });
				await send('r-group', reader, { groupId: group.id, text: 'group reply' });
				const rows = () => ctx.sql('SELECT id, "isRead", reads FROM messaging_message WHERE id = ANY($1) ORDER BY id', [ids]);
				const flags = async () => ({ reader: await me(ctx, reader, ['hasUnreadMessagingMessage']), s1: await me(ctx, s1, ['hasUnreadMessagingMessage']) });
				const before = { messages: await rows(), flags: await flags() };
				const response = await ctx.call('i/read-all-messaging-messages', {}, reader);
				return { before, response: outcome(response, ctx), after: { messages: await rows(), flags: await flags() } };
			},
		}, {
			name: 'i/read-all-unread-notes clears mention, specified and channel unreads',
			run: async () => {
				const [reader, other, author] = [await ctx.signup('acctunru'), await ctx.signup('acctunru2'), await ctx.signup('acctunrm')];
				// A scenario-owned channel keeps the base viewer's channel unreads unchanged.
				const channel = await ctx.tools.call('channels/create', { name: 'wm account unread channel' }, author);
				ctx.alias(channel.id, 'c:wm:acct:unread');
				await ctx.tools.call('channels/follow', { channelId: channel.id }, reader);
				await ctx.tools.post('wm:acct:unrm/mention', author, { text: `@${reader.username} @${other.username} unread mention` });
				await ctx.tools.post('wm:acct:unrm/specified', author, { text: 'unread specified', visibility: 'specified', visibleUserIds: [reader.id] });
				await ctx.tools.post('wm:acct:unrm/channel', author, { text: 'unread channel', channelId: channel.id });
				const unreads = user => ctx.sql('SELECT "noteId", "isSpecified", "isMentioned", "noteChannelId" FROM note_unread WHERE "userId" = $1 ORDER BY "noteId"', [user.id]);
				const flags = ['hasUnreadMentions', 'hasUnreadSpecifiedNotes', 'hasUnreadChannel'];
				const before = { reader: await ctx.eventually(async () => {
					const rows = await unreads(reader);
					assert.equal(rows.length, 3);
					return rows;
				}, 'unreads written'), other: await unreads(other), flags: await me(ctx, reader, flags) };
				const response = await ctx.call('i/read-all-unread-notes', {}, reader);
				return { before, response: outcome(response, ctx), after: { reader: await unreads(reader), other: await unreads(other), flags: await me(ctx, reader, flags) } };
			},
		}, {
			name: 'i/registry/remove deletes the key in one scope only',
			run: async () => {
				const user = await ctx.signup('acctreg');
				await ctx.tools.call('i/registry/set', { key: 'k', value: 1, scope: ['wm'] }, user);
				await ctx.tools.call('i/registry/set', { key: 'k', value: 2 }, user);
				await ctx.tools.call('i/registry/set', { key: 'other', value: 3, scope: ['wm'] }, user);
				const response = await ctx.call('i/registry/remove', { key: 'k', scope: ['wm'] }, user);
				const missing = await ctx.call('i/registry/remove', { key: 'missing', scope: ['wm'] }, user);
				const rows = await ctx.sql('SELECT key, scope, value, domain FROM registry_item WHERE "userId" = $1 ORDER BY key, scope', [user.id]);
				return {
					response: outcome(response, ctx),
					missing: outcome(missing, ctx),
					rows,
					scoped: (await ctx.call('i/registry/get-all', { scope: ['wm'] }, user)).body,
					unscoped: (await ctx.call('i/registry/get-all', {}, user)).body,
				};
			},
		}, {
			name: 'i/update-email sets, verifies and clears the address',
			run: async () => ctx.withMeta(ctx.smtpMeta, async () => {
				const user = await ctx.signup('acctmail');
				const second = await ctx.signup('acctmail2');
				const email = 'wm-account-mail@example.invalid';
				const wrongPassword = await ctx.call('i/update-email', { password: 'wrong', email }, user);
				const set = await verifiedEmail(ctx, user, email, 'wm:acct:mail');
				const profile = () => ctx.sql('SELECT email, "emailVerified", "emailVerifyCode" FROM user_profile WHERE "userId" = $1', [user.id]);
				const verified = { profile: await profile(), me: await me(ctx, user, ['email', 'emailVerified']) };
				// validateEmailForAccount returns an object, so the UNAVAILABLE check never fires (v12).
				const mark = ctx.smtp.messages.length;
				const taken = await ctx.call('i/update-email', { password: second.password, email }, second);
				const [{ emailVerifyCode: code }] = await ctx.sql('SELECT "emailVerifyCode" FROM user_profile WHERE "userId" = $1', [second.id]);
				ctx.alias(code, 'wm:acct:mail2/verify-code');
				const takenMail = taken.status === 200 ? await mailSince(ctx, mark, `${ctx.f.base}/verify-email/${code}`) : null;
				const clearMark = ctx.smtp.messages.length;
				const cleared = await ctx.call('i/update-email', { password: user.password, email: null }, user);
				return {
					wrongPassword: outcome(wrongPassword, ctx),
					...set,
					verified,
					alreadyVerifiedElsewhere: { status: taken.status, email: taken.body?.email, emailVerified: taken.body?.emailVerified, mail: takenMail },
					cleared: { status: cleared.status, email: cleared.body?.email, emailVerified: cleared.body?.emailVerified, profile: await profile(), mailsSent: ctx.smtp.messages.length - clearMark },
				};
			}),
		}, {
			name: 'request-reset-password mails a token only for the verified address',
			run: async () => ctx.withMeta(ctx.smtpMeta, async () => {
				const user = reset.user = await ctx.signup('acctreset');
				const unverified = await ctx.signup('acctresetunv');
				const email = 'wm-account-reset@example.invalid';
				const unverifiedEmail = 'wm-account-unverified@example.invalid';
				await verifiedEmail(ctx, user, email, 'wm:acct:reset');
				const unverifiedMark = ctx.smtp.messages.length;
				await ctx.tools.call('i/update-email', { password: unverified.password, email: unverifiedEmail }, unverified);
				await ctx.smtp.waitFor(unverifiedMark + 1);
				const request = params => ctx.call('request-reset-password', params, null, { headers: freshAddress() });
				const rows = () => ctx.sql('SELECT id, "userId", token FROM password_reset_request WHERE "userId" = ANY($1) ORDER BY id', [[user.id, unverified.id]]);
				const mark = ctx.smtp.messages.length;
				const ignored = {
					unknownUser: outcome(await request({ username: 'wmacctnobody', email: 'nobody@example.invalid' }), ctx),
					wrongEmail: outcome(await request({ username: user.username, email: 'wrong@example.invalid' }), ctx),
					differentCase: outcome(await request({ username: user.username, email: 'WM-Account-Reset@example.invalid' }), ctx),
					unverified: outcome(await request({ username: unverified.username, email: unverifiedEmail }), ctx),
				};
				const rowsAfterIgnored = (await rows()).length;
				const response = await request({ username: user.username, email });
				const stored = await rows();
				assert.equal(stored.length, 1);
				assert.match(stored[0].token, /^[a-z0-9]{64}$/);
				ctx.alias(stored[0].id, 'wm:acct:reset/request');
				ctx.alias(stored[0].token, 'wm:acct:reset/token');
				reset.token = stored[0].token;
				const mail = await mailSince(ctx, mark, `${ctx.f.base}/reset-password/${stored[0].token}`);
				return { ignored, rowsAfterIgnored, response: outcome(response, ctx), stored, mail, mailsSinceRequests: ctx.smtp.messages.length - mark };
			}),
		}, {
			name: 'reset-password replaces the password and consumes the token',
			run: async () => {
				const { user, token } = reset;
				const expiredUser = await ctx.signup('acctreset2');
				const expiredToken = 'wmacctexpired'.padEnd(64, '0');
				// No API backdates a request; the row is 31 minutes old so the 30-minute check rejects it.
				await ctx.sql('INSERT INTO password_reset_request (id, "createdAt", "userId", token) VALUES ($1, now() - interval \'31 minutes\', $2, $3)', ['wmacctexpired1', expiredUser.id, expiredToken]);
				ctx.alias('wmacctexpired1', 'wm:acct:reset2/request');
				const unknown = await ctx.call('reset-password', { token: 'wmacctunknown'.padEnd(64, '0'), password: 'wm-new-pass' });
				const expired = await ctx.call('reset-password', { token: expiredToken, password: 'wm-new-pass' });
				const response = await ctx.call('reset-password', { token, password: 'wm-new-pass' });
				// The request row is deleted without being awaited.
				const remaining = await ctx.eventually(async () => {
					const rows = await ctx.sql('SELECT id, "userId" FROM password_reset_request WHERE "userId" = ANY($1) ORDER BY id', [[user.id, expiredUser.id]]);
					assert.ok(!rows.some(row => row.userId === user.id));
					return rows;
				}, 'reset request consumed');
				const [{ password: hash }] = await ctx.sql('SELECT password FROM user_profile WHERE "userId" = $1', [user.id]);
				const bcrypt = requireBackend('bcryptjs');
				const reused = await ctx.call('reset-password', { token, password: 'wm-other-pass' });
				return {
					unknownToken: outcome(unknown, ctx),
					expiredToken: outcome(expired, ctx),
					response: outcome(response, ctx),
					remainingRequests: remaining,
					password: { matchesNew: await bcrypt.compare('wm-new-pass', hash), matchesOld: await bcrypt.compare(user.password, hash) },
					signinWithNew: outcome(await ctx.call('signin', { username: user.username, password: 'wm-new-pass' }, null, { headers: freshAddress() }), ctx),
					signinWithOld: outcome(await ctx.call('signin', { username: user.username, password: user.password }, null, { headers: freshAddress() }), ctx),
					reusedToken: outcome(reused, ctx),
				};
			},
		}, {
			name: 'i/update validates muted-word regular expressions',
			run: async () => {
				const user = await ctx.signup('acmute');
				const stored = async () => (await ctx.sql('SELECT "mutedWords", "enableWordMute" FROM user_profile WHERE "userId" = $1', [user.id]))[0];
				const update = async mutedWords => {
					const { status, body } = await ctx.call('i/update', { mutedWords }, user);
					return { status, code: body?.error?.code ?? null, stored: await stored() };
				};
				// Katakana entries are escaped; i/update checks only the string (regular expression) entries, with RE2.
				const entries = [
					['\u30DF\u30B9\u30AD\u30FC'], [],
					'/\u30DF\u30B9+\u30AD\u30FC/i', '/mxsecret\\d+/',
					'/(?=a)a/', '/a(?!b)/', '/(?<=a)b/', '/(a)\\1/', '/(?>a)/',
					'/a/g', '/a/gimsuy', '/a/x', '/a/ii', '/a/ ',
					'/\\p{Han}/u', '/(?P<n>a)/',
					'notaregex', '/unclosed', '//', '/[/',
				];
				const initial = await stored();
				const single = [];
				for (const entry of entries) single.push({ entry, ...await update([entry]) });
				// One invalid entry rejects the whole list and keeps the stored one.
				const kept = await update([['acmutekeep']]);
				const mixed = await update([['ok'], '/(?=a)/']);
				return {
					initial,
					single,
					kept,
					mixed: { ...mixed, storedUnchanged: JSON.stringify(mixed.stored) === JSON.stringify(kept.stored) },
					reset: await update([]),
				};
			},
		}, {
			name: 'i/delete-account sends Delete everywhere and removes the account',
			phase: 'last',
			run: async () => ctx.withMeta(ctx.smtpMeta, async () => {
				const doomed = await ctx.signup('acctdoomed');
				const [followee, follower, other, lister] = [await ctx.signup('acctdfollowee'), await ctx.signup('acctdfollower'), await ctx.signup('acctdother'), await ctx.signup('acctdlister')];
				const email = await verifiedEmail(ctx, doomed, 'wm-account-doomed@example.invalid', 'wm:acct:doomed');
				const fileA = await ctx.tools.upload('wm:acct:doomed/a', doomed, ctx.uniquePng('wm account doomed a'), 'image/png', 'doomed-a.png');
				await ctx.tools.upload('wm:acct:doomed/b', doomed, ctx.uniquePng('wm account doomed b'), 'image/png', 'doomed-b.png');
				const note = await ctx.tools.post('wm:acct:doomed/image', doomed, { text: 'doomed image', fileIds: [fileA.id] });
				await ctx.tools.post('wm:acct:doomed/text', doomed, { text: 'doomed text' });
				await ctx.tools.call('following/create', { userId: followee.id }, doomed);
				await ctx.tools.call('following/create', { userId: doomed.id }, follower);
				const renote = await ctx.tools.post('wm:acct:dother/renote', other, { renoteId: note.id });
				const reply = await ctx.tools.post('wm:acct:dother/reply', other, { text: 'reply to doomed', replyId: note.id });
				const list = await ctx.tools.call('users/lists/create', { name: 'wm doomed list' }, lister);
				ctx.alias(list.id, 'l:wm:acct:dlister');
				await ctx.tools.call('users/lists/push', { listId: list.id, userId: doomed.id }, lister);

				const files = await ctx.sql('SELECT id, url, "accessKey", "thumbnailAccessKey", "webpublicAccessKey" FROM drive_file WHERE "userId" = $1 ORDER BY id', [doomed.id]);
				const stored = async () => Promise.all(files.map(async file => ({
					id: file.id,
					onDisk: await Promise.all(['accessKey', 'thumbnailAccessKey', 'webpublicAccessKey'].filter(key => file[key]).map(async key =>
						[key, await access(resolve(ctx.f.directory, 'files', file[key])).then(() => true, () => false)])).then(Object.fromEntries),
					urlStatus: (await fetch(file.url, { signal: AbortSignal.timeout(15000) })).status,
				})));
				const filesBefore = await stored();
				// Delete goes to every shared inbox the instance knows of, computed right before the call.
				const inboxes = (await ctx.sql(`SELECT DISTINCT COALESCE("followerSharedInbox", "followeeSharedInbox") AS inbox FROM following
					WHERE COALESCE("followerSharedInbox", "followeeSharedInbox") IS NOT NULL ORDER BY 1`)).map(row => row.inbox);
				const mark = ctx.smtp.messages.length;

				// The db job is held until the response and the suspend-state event have settled,
				// so the user cache refresh cannot race the physical delete.
				let response;
				let pending;
				let job;
				const { deliveries: sent } = await deliveries(ctx, job => job.data.user.id === doomed.id && job.data.content?.type === 'Delete', inboxes.length, async () => {
					const [captured] = await ctx.jobs.capture(ctx.queues.db, async () => {
						response = await ctx.call('i/delete-account', { password: doomed.password }, doomed);
					}, { match: job => job.name === 'deleteAccount' && job.data.user?.id === doomed.id });
					[pending] = await ctx.sql('SELECT "isDeleted" FROM "user" WHERE id = $1', [doomed.id]);
					const [done] = await ctx.jobs.release(ctx.queues.db, [captured], { timeout: 30000 });
					job = { name: done.name, data: jobData(captured.data), status: done.status, result: done.result ?? null, reason: done.reason ?? null };
				});
				const mail = await mailSince(ctx, mark, 'Your account has been deleted.');

				const count = async (table, where) => Number((await ctx.sql(`SELECT count(*) FROM ${table} WHERE ${where}`, [doomed.id]))[0].count);
				const remainingRows = {
					user: await count('"user"', 'id = $1'),
					user_profile: await count('user_profile', '"userId" = $1'),
					user_keypair: await count('user_keypair', '"userId" = $1'),
					note: await count('note', '"userId" = $1'),
					drive_file: await count('drive_file', '"userId" = $1'),
					following: await count('following', '"followerId" = $1 OR "followeeId" = $1'),
					user_list_joining: await count('user_list_joining', '"userId" = $1'),
					notification: await count('notification', '"notifierId" = $1 OR "notifieeId" = $1'),
				};
				const othersNotes = (await ctx.sql('SELECT id FROM note WHERE id = ANY($1) ORDER BY id', [[renote.id, reply.id]])).map(row => row.id);
				// Hard deletion does not adjust other accounts' counters (v12).
				const counters = byAlias(ctx, await ctx.sql('SELECT id, "followersCount", "followingCount", "notesCount" FROM "user" WHERE id = ANY($1)', [[followee.id, follower.id, other.id]]), 'id');
				const show = await ctx.call('users/show', { username: doomed.username });
				const oldToken = await ctx.call('i', {}, doomed);
				return {
					email: { verify: email.verify },
					inboxes,
					response: outcome(response, ctx),
					beforeJob: pending,
					job,
					deliveries: sent,
					mail,
					remainingRows,
					othersRenoteAndReply: othersNotes,
					counters,
					files: { before: filesBefore, after: await stored() },
					usersShow: outcome(show, ctx),
					oldTokenI: { status: oldToken.status, body: oldToken.status === 200 ? { id: oldToken.body.id, isDeleted: oldToken.body.isDeleted } : ctx.errorBody(oldToken.body) },
				};
			}),
		}];
	},
};
