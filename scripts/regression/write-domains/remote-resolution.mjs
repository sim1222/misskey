import assert from 'node:assert/strict';
import { domainToASCII } from 'node:url';
import { remoteActor } from '../remote-actor.mjs';

/**
 * Resolution of `username` + `host` without the network: users/show for a
 * stored remote user (any letter case, an IDN host), the local host (with its
 * port), unknown users and hosts (WebFinger fails offline), the once-a-day
 * refresh of a stored remote user, and the mentions notes/create keeps.
 * Every user and host is prefixed with "rr"; remote hosts are .invalid.
 *
 * No remote actor is followed and every delivery a note queues is captured
 * and removed, so the later phases (shared inboxes, delayed jobs) see nothing
 * of this domain.
 */
const host = 'wm-rr.example.invalid';
const unknownHost = 'wm-rr-unknown.example.invalid';
const idnHostUnicode = 'テスト.wm-rr.example.invalid';

/** A stored remote user `wmrr<key>01` on `remoteHost` (default wm-rr.example.invalid). */
function remote(ctx, key, username, remoteHost = host) {
	const id = ctx.alias(`wmrr${key}01`, `u:wm:rr-${key}`);
	return remoteActor(ctx.f, { id, instanceId: `wmrr${key}02`, username, host: remoteHost, template: ctx.seed.users.stranger.id, inbox: ctx.queues.inbox });
}

/** users/show as an anonymous caller: the user's id, username and host, or the error. */
async function show(ctx, params) {
	const { status, body } = await ctx.call('users/show', params);
	if (status !== 200) return { status, body: ctx.errorBody(body) };
	return { status, user: { id: body.id, username: body.username, host: body.host } };
}

const count = async (ctx, text, params) => (await ctx.sql(`SELECT count(*)::int AS n FROM ${text}`, params))[0].n;

export default {
	name: 'remote-resolution',
	scenarios(ctx) {
		return [{
			name: 'users/show resolves username and host to a stored, local or unknown user',
			run: async () => {
				const local = await ctx.signup('rrlocal');
				await remote(ctx, 'cached', 'WmRrCached');
				const idnHost = domainToASCII(idnHostUnicode);
				await remote(ctx, 'idn', 'wmrridn', idnHost);
				const selfHost = new URL(ctx.f.base).host;
				const lookups = {
					remoteAsStored: await show(ctx, { username: 'WmRrCached', host }),
					remoteLowercase: await show(ctx, { username: 'wmrrcached', host }),
					remoteUppercase: await show(ctx, { username: 'WMRRCACHED', host: host.toUpperCase() }),
					idnUnicodeHost: await show(ctx, { username: 'wmrridn', host: idnHostUnicode }),
					idnAsciiHost: await show(ctx, { username: 'wmrridn', host: idnHost }),
					selfHostWithPort: await show(ctx, { username: local.username, host: selfHost }),
					selfHostUppercaseUsername: await show(ctx, { username: local.username.toUpperCase(), host: selfHost }),
					nullHost: await show(ctx, { username: local.username, host: null }),
					noHost: await show(ctx, { username: local.username }),
					unknownUserOnStoredHost: await show(ctx, { username: 'wmrrnobody', host }),
					unknownHost: await show(ctx, { username: 'wmrrghost', host: unknownHost }),
				};
				return {
					idnHost,
					lookups,
					stored: {
						unknownUserOnStoredHost: await count(ctx, '"user" WHERE "usernameLower" = $1 AND host = $2', ['wmrrnobody', host]),
						usersOnUnknownHost: await count(ctx, '"user" WHERE host = $1', [unknownHost]),
						instancesOfUnknownHost: await count(ctx, 'instance WHERE host = $1', [unknownHost]),
					},
				};
			},
		}, {
			name: 'users/show refetches a stored remote user at most once a day',
			run: async () => {
				const users = {
					twoDaysOld: { user: await remote(ctx, 'stale', 'wmrrstale'), username: 'wmrrstale', set: 'now() - interval \'2 days\'' },
					neverFetched: { user: await remote(ctx, 'never', 'wmrrnever'), username: 'wmrrnever', set: 'NULL' },
					twentyThreeHoursOld: { user: await remote(ctx, 'recent', 'wmrrrecent'), username: 'wmrrrecent', set: 'now() - interval \'23 hours\'' },
				};
				for (const { user, set } of Object.values(users)) await ctx.sql(`UPDATE "user" SET "lastFetchedAt" = ${set} WHERE id = $1`, [user.id]);
				// Dates are recorded as <timestamp>, so each change is compared in SQL against the database clock.
				const fetched = async id => (await ctx.sql(`SELECT "lastFetchedAt" AS at, ("lastFetchedAt" > now() - interval '1 minute') AS "withinTheLastMinute" FROM "user" WHERE id = $1`, [id]))[0];
				const results = {};
				for (const [label, { user, username }] of Object.entries(users)) {
					const before = await fetched(user.id);
					const first = await show(ctx, { username, host });
					const afterFirst = await fetched(user.id);
					const second = await show(ctx, { username, host });
					const afterSecond = await fetched(user.id);
					results[label] = {
						first,
						afterFirst: { changed: afterFirst.at?.getTime() !== before.at?.getTime(), withinTheLastMinute: afterFirst.withinTheLastMinute },
						second,
						afterSecond: { changed: afterSecond.at?.getTime() !== afterFirst.at?.getTime() },
					};
				}
				return results;
			},
		}, {
			name: 'notes/create keeps the mentions it can resolve',
			run: async () => {
				const author = await ctx.signup('rrauthor');
				const mentioned = await ctx.signup('rrmentioned');
				await remote(ctx, 'mention', 'WmRrMention');
				const text = `@${mentioned.username} @wmrrmention@${host} @wmrrghost@${unknownHost} @wmrrnobody mentions`;
				let response;
				let jobs = [];
				try {
					// Deliveries to the stored remote user's .invalid inbox would be retried for hours.
					jobs = await ctx.jobs.capture(ctx.queues.deliver, async () => {
						response = await ctx.call('notes/create', { text }, author);
						assert.equal(response.status, 200, `notes/create: ${JSON.stringify(response.body).slice(0, 300)}`);
					}, { count: 1, match: job => job.data?.user?.id === author.id });
				} finally {
					await ctx.jobs.remove(jobs);
					await ctx.jobs.release(ctx.queues.deliver);
				}
				const noteId = ctx.alias(response.body.createdNote.id, 'n:wm:rr-mentions');
				const [row] = await ctx.sql('SELECT mentions, "mentionedRemoteUsers" FROM note WHERE id = $1', [noteId]);
				return {
					text,
					mentions: row.mentions,
					mentionedRemoteUsers: JSON.parse(row.mentionedRemoteUsers),
					packedMentions: response.body.createdNote.mentions ?? null,
					deliveries: jobs.map(job => ({ to: job.data.to, type: job.data.content?.type ?? null })).sort((a, b) => a.to.localeCompare(b.to)),
				};
			},
		}];
	},
};
