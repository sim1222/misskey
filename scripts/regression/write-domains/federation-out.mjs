import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { startLoopback } from '../loopback-server.mjs';
import { remoteActor } from '../remote-actor.mjs';

/**
 * Outgoing ActivityPub deliveries: the inboxes each local write queues a
 * deliver job for, and the activity the job carries. A scenario's local author
 * is followed by four remote actors: two on host A that share its shared inbox,
 * one on host A without a shared inbox, and one on host B. Two remote users do
 * not follow: M1 on host A (same shared inbox) and M2 on host C. Every remote
 * actor has a personal inbox apart from its host's shared inbox.
 *
 * Covered: remote Follow and Undo(Follow) (Accept and Reject), notes/create per
 * visibility and with localOnly, replies, quotes and renotes of remote notes,
 * notes/delete, a reaction on a remote note and its removal, i/update, poll
 * votes (on a remote poll the vote goes to its owner; on a local poll the
 * author's followers get the updated question), blocking/create and
 * blocking/delete, a direct message, and admin/suspend-user with
 * admin/unsuspend-user.
 *
 * Every host is .invalid: the deliver queue is paused while a write runs, the
 * jobs queued for the scenario's local users are recorded as { to, content }
 * (without @context, sorted by `to`) and removed, never delivered. Every
 * remote follow ends with a remote Undo(Follow), so the later phases, which
 * count the shared inboxes of the following table, see none of these actors.
 *
 * Not covered: relays. The process caches the accepted relays for ten minutes,
 * so a relay delivery would depend on the order of other domains' scenarios.
 */
const AS = 'https://www.w3.org/ns/activitystreams';
const PUBLIC = `${AS}#Public`;
const hosts = { a: 'wm-fedout-a.example.invalid', b: 'wm-fedout-b.example.invalid', c: 'wm-fedout-c.example.invalid' };
// key: [host, whether the actor has the host's shared inbox]
const actorSpecs = { a1: ['a', true], a2: ['a', true], a3: ['a', false], b1: ['b', true], m1: ['a', true], m2: ['c', true] };
const followerKeys = ['a1', 'a2', 'a3', 'b1'];
// Deliveries are queued by un-awaited code; jobs queued after the expected ones are taken too.
const straggle = 250;

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const withoutContext = ({ '@context': _context, ...activity }) => activity;
// An Update activity id ends with the epoch milliseconds of its rendering.
const maskEpochs = value => {
	if (typeof value === 'string') return value.replace(/#updates\/\d+$/, '#updates/<epoch>');
	if (Array.isArray(value)) return value.map(maskEpochs);
	if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, maskEpochs(item)]));
	return value;
};
const sortActivityLists = value => {
	if (Array.isArray(value)) return value.map(sortActivityLists);
	if (!value || typeof value !== 'object') return value;
	const entries = Object.entries(value).map(([key, item]) => {
		const next = sortActivityLists(item);
		// renderNote builds to, cc and tag from unordered findBy queries over visibleUserIds/mentions.
		if ((key === 'to' || key === 'cc') && Array.isArray(next)) return [key, [...next].sort((a, b) => byText(String(a), String(b)))];
		if (key === 'tag' && Array.isArray(next)) return [key, [...next].sort((a, b) => byText(JSON.stringify(a), JSON.stringify(b)))];
		return [key, next];
	});
	return Object.fromEntries(entries);
};
const delivery = job => ({ to: job.data.to, content: sortActivityLists(maskEpochs(withoutContext(job.data.content))) });
const byDelivery = (a, b) => byText(a.to, b.to) || byText(JSON.stringify(a.content), JSON.stringify(b.content));
const inboxes = deliveries => deliveries.map(entry => entry.to);

/** Registers the remote actors; the first scenario that needs them does it once. */
async function registerActors(ctx) {
	const actors = {};
	for (const [key, [hostKey, shared]] of Object.entries(actorSpecs)) {
		const host = hosts[hostKey];
		const id = ctx.alias(`wmfedoutremote${key}`, `u:wm:fedout-${key}`);
		const username = `fedout${key}`;
		const actor = await remoteActor(ctx.f, { id, instanceId: `wmfedoutinst${key}`, username, host, template: ctx.seed.users.stranger.id, inbox: ctx.queues.inbox });
		// remoteActor points both inboxes at https://<host>/inbox. Set before the actor's first activity is processed.
		await ctx.sql('UPDATE "user" SET inbox = $2, "sharedInbox" = $3 WHERE id = $1', [id, `${actor.uri}/inbox`, shared ? `https://${host}/inbox` : null]);
		actors[key] = { ...actor, key, host, acct: `@${username}@${host}` };
	}
	return actors;
}

/** Operations shared by the scenarios, bound to the run's ctx. */
function federationKit(ctx) {
	const queue = ctx.queues.deliver;
	const label = value => ctx.o.aliases.get(value) ?? String(value);
	// Local users whose deliveries a scenario captured; the sweep looks for theirs.
	const senders = new Set();
	const jobsOf = async (states, userIds) => (await queue.getJobs(states, 0, -1, true)).filter(job => job && userIds.includes(job.data?.user?.id));
	let actors;
	const kit = {
		actors: () => (actors ??= registerActors(ctx)),
		/**
		 * Pauses the deliver queue, runs `action` and takes the deliver jobs it
		 * queues for `userIds`: it waits up to five seconds for `expected` jobs,
		 * then for stragglers. The jobs are removed and the queue resumes, also
		 * when `action` throws. Returns the action's value as `response`.
		 */
		async captured(userIds, expected, action) {
			for (const id of userIds) senders.add(id);
			await ctx.jobs.pause(queue);
			let before = new Set();
			const fresh = async () => (await jobsOf(['paused', 'waiting'], userIds)).filter(job => !before.has(String(job.id)));
			let response;
			let timedOut = false;
			let jobs = [];
			try {
				before = new Set((await jobsOf(['paused', 'waiting'], userIds)).map(job => String(job.id)));
				response = await action();
				await ctx.f.idle();
				timedOut = await ctx.eventually(async () => assert.ok((await fresh()).length >= expected), `${expected} deliveries`, 5000).then(() => false, () => true);
				await delay(straggle);
				await ctx.f.idle();
			} finally {
				try {
					jobs = await fresh();
					await ctx.jobs.remove(jobs.map(job => ({ queue, id: String(job.id) })));
				} finally {
					await queue.resume();
				}
			}
			return { response, timedOut, deliveries: jobs.map(delivery).sort(byDelivery) };
		},
		/** The recorded part of a capture: the endpoint status (and error body), the deliveries and a timeout. */
		observed({ response, timedOut, deliveries }) {
			return {
				...(typeof response?.status === 'number' ? { status: response.status } : {}),
				...(response?.status >= 400 ? { error: ctx.errorBody(response.body) } : {}),
				deliveries,
				...(timedOut ? { timedOut } : {}),
			};
		},
		step: async (userIds, expected, action) => kit.observed(await kit.captured(userIds, expected, action)),
		/** notes/create that must succeed; the note id is aliased n:wm:fedout-<name>. */
		async create(user, params, name) {
			const response = await ctx.call('notes/create', params, user);
			assert.equal(response.status, 200, `notes/create ${name}: ${JSON.stringify(response.body).slice(0, 300)}`);
			return ctx.alias(response.body.createdNote.id, `n:wm:fedout-${name}`);
		},
		/** A public note (or `object` overrides) by a remote actor, received through the inbox. */
		async remoteNote(actor, name, object = {}) {
			const uri = `https://${actor.host}/notes/${name}`;
			await actor.post({
				'@context': AS, id: `${uri}/activity`, type: 'Create', actor: actor.uri,
				object: { id: uri, type: 'Note', attributedTo: actor.uri, to: [PUBLIC], cc: [], content: `<p>wm fedout ${name}</p>`, published: new Date(Date.now() - 5).toISOString(), attachment: [], tag: [], ...object },
			}, { name: `Create ${name}` });
			const [row] = await ctx.sql('SELECT id FROM note WHERE uri = $1', [uri]);
			assert.ok(row, `remote note ${name} stored`);
			return ctx.alias(row.id, `n:wm:fedout-${name}`);
		},
		followerRows: async author => (await ctx.sql('SELECT "followerId", "followerHost", "followerInbox", "followerSharedInbox" FROM following WHERE "followeeId" = $1', [author.id]))
			.sort((a, b) => byText(label(a.followerId), label(b.followerId))),
		/**
		 * Has the four followers follow `author`, runs `fn`, and always ends with a
		 * remote Undo(Follow) by each of them. Returns fn's result and the follow
		 * traffic: the Accept and Reject deliveries and the following rows.
		 */
		async withFollowers(author, fn) {
			const all = await kit.actors();
			const follow = actor => ({ id: `${actor.uri}/follows/${author.username}`, type: 'Follow', actor: actor.uri, object: `${ctx.f.base}/users/${author.id}` });
			const followed = [];
			const follows = { accepted: [] };
			let result;
			let failed = true;
			try {
				for (const key of followerKeys) {
					const actor = all[key];
					followed.push(actor);
					const { deliveries } = await kit.captured([author.id], 1, () => actor.post({ '@context': AS, ...follow(actor) }, { name: `Follow by ${key}` }));
					follows.accepted.push(...deliveries);
				}
				follows.accepted.sort(byDelivery);
				follows.rows = await kit.followerRows(author);
				result = await fn();
				failed = false;
			} finally {
				// A cleanup failure must not hide the scenario's own error.
				try {
					const [{ n: following }] = await ctx.sql('SELECT count(*)::int AS n FROM following WHERE "followeeId" = $1 AND "followerId" = ANY($2)', [author.id, followed.map(actor => actor.id)]);
					const undone = await kit.captured([author.id], following, async () => {
						const failures = [];
						for (const actor of followed) {
							await actor.post({ '@context': AS, id: `${follow(actor).id}/undo`, type: 'Undo', actor: actor.uri, object: follow(actor) }, { name: `Undo Follow by ${actor.key}` })
								.catch(error => failures.push(error));
						}
						if (failures.length) throw new AggregateError(failures, 'Undo(Follow) was not processed');
					});
					follows.rejected = undone.deliveries;
					[{ n: follows.remaining }] = await ctx.sql('SELECT count(*)::int AS n FROM following WHERE "followerId" = ANY($1) OR "followeeId" = ANY($1)', [Object.values(all).map(actor => actor.id)]);
					assert.equal(follows.remaining, 0, 'following rows left for the federation-out remote actors');
				} catch (error) {
					if (!failed) throw error;
				}
			}
			return { follows, result };
		},
		followSummary: follows => ({ accepted: inboxes(follows.accepted), rejected: inboxes(follows.rejected), remaining: follows.remaining }),
		/** Removes any deliver job left for the scenario's users or hosts (none is expected) and returns their inboxes. */
		async sweep() {
			await ctx.f.idle();
			await delay(straggle);
			const ours = job => job && (senders.has(job.data?.user?.id) || Object.values(hosts).some(host => String(job.data?.to).startsWith(`https://${host}/`)));
			const stray = (await queue.getJobs(['waiting', 'paused', 'delayed', 'active'], 0, -1, true)).filter(ours);
			await ctx.jobs.remove(stray.map(job => ({ queue, id: String(job.id) })));
			return inboxes(stray.map(job => job.data)).sort(byText);
		},
	};
	return kit;
}

async function followTraffic(ctx, kit) {
	const author = await ctx.signup('fofollowee');
	const followersCount = async () => (await ctx.sql('SELECT "followersCount" FROM "user" WHERE id = $1', [author.id]))[0].followersCount;
	const { follows, result } = await kit.withFollowers(author, followersCount);
	return {
		accepted: follows.accepted,
		rows: follows.rows,
		followersCount: result,
		rejected: follows.rejected,
		remaining: follows.remaining,
		after: { rows: await kit.followerRows(author), followersCount: await followersCount() },
	};
}

async function visibilities(ctx, kit) {
	const author = await ctx.signup('fovis');
	const { a1, m1, m2 } = await kit.actors();
	const mentions = `${m1.acct} ${m2.acct}`;
	const { follows, result } = await kit.withFollowers(author, async () => {
		const steps = {};
		for (const [name, params, expected] of [
			['public', { text: `wm fedout public ${mentions}` }, 4],
			['home', { text: `wm fedout home ${mentions}`, visibility: 'home' }, 4],
			['followers', { text: `wm fedout followers ${mentions}`, visibility: 'followers' }, 4],
			['specified', { text: 'wm fedout specified', visibility: 'specified', visibleUserIds: [a1.id, m1.id, m2.id] }, 3],
			['local only', { text: `wm fedout local only ${mentions}`, localOnly: true }, 0],
		]) {
			steps[name] = await kit.step([author.id], expected, () => kit.create(author, params, `vis-${name.replace(' ', '-')}`));
		}
		return steps;
	});
	return { ...result, followers: kit.followSummary(follows) };
}

async function remoteThreads(ctx, kit) {
	const author = await ctx.signup('fothread');
	const { m1, m2 } = await kit.actors();
	const m1Note = await kit.remoteNote(m1, 'thread-m1');
	const m2Note = await kit.remoteNote(m2, 'thread-m2');
	const { follows, result } = await kit.withFollowers(author, async () => ({
		reply: await kit.step([author.id], 4, () => kit.create(author, { text: 'wm fedout reply', replyId: m2Note }, 'thread-reply')),
		quote: await kit.step([author.id], 3, () => kit.create(author, { text: 'wm fedout quote', renoteId: m1Note }, 'thread-quote')),
		renote: await kit.step([author.id], 4, () => kit.create(author, { renoteId: m2Note }, 'thread-renote')),
	}));
	return { ...result, followers: kit.followSummary(follows) };
}

async function deletions(ctx, kit) {
	const author = await ctx.signup('fodelete');
	const { m1, m2 } = await kit.actors();
	const m2Note = await kit.remoteNote(m2, 'delete-m2');
	const { follows, result } = await kit.withFollowers(author, async () => {
		const created = {};
		const notes = {};
		for (const [name, params, expected] of [
			['public', { text: `wm fedout delete public ${m1.acct} ${m2.acct}` }, 4],
			['specified', { text: 'wm fedout delete specified', visibility: 'specified', visibleUserIds: [m1.id] }, 1],
			['renote', { renoteId: m2Note }, 4],
		]) {
			const capture = await kit.captured([author.id], expected, () => kit.create(author, params, `delete-${name}`));
			notes[name] = capture.response;
			created[name] = { inboxes: inboxes(capture.deliveries), ...(capture.timedOut ? { timedOut: true } : {}) };
		}
		const deleted = {};
		for (const [name, expected] of [['public', 5], ['specified', 4], ['renote', 4]]) {
			// notes/delete allows one call per user per second.
			if (Object.keys(deleted).length) await delay(1100);
			deleted[name] = await kit.step([author.id], expected, () => ctx.call('notes/delete', { noteId: notes[name] }, author));
		}
		return { created, deleted };
	});
	return { ...result, followers: kit.followSummary(follows) };
}

async function reactions(ctx, kit) {
	const author = await ctx.signup('foreact');
	const { m2 } = await kit.actors();
	const noteId = await kit.remoteNote(m2, 'react-m2');
	const { follows, result } = await kit.withFollowers(author, async () => ({
		react: await kit.step([author.id], 4, async () => {
			const response = await ctx.call('notes/reactions/create', { noteId, reaction: '\u{1F44D}' }, author);
			// The Like id carries the reaction id; the undo removes the row.
			const [row] = await ctx.sql('SELECT id FROM note_reaction WHERE "noteId" = $1 AND "userId" = $2', [noteId, author.id]);
			ctx.alias(row?.id, 'nr:wm:fedout');
			return response;
		}),
		unreact: await kit.step([author.id], 4, () => ctx.call('notes/reactions/delete', { noteId }, author)),
	}));
	return { ...result, followers: kit.followSummary(follows) };
}

async function profileUpdate(ctx, kit) {
	const author = await ctx.signup('foprofile');
	const profile = { name: 'wm fedout profile', description: 'wm fedout **bold** profile', location: 'wm fedout city', birthday: '2000-01-02', fields: [{ name: 'wm site', value: 'https://example.invalid/wm-fedout' }], isCat: true };
	const { follows, result } = await kit.withFollowers(author, () => kit.step([author.id], 3, () => ctx.call('i/update', profile, author)));
	return { update: result, followers: kit.followSummary(follows) };
}

async function pollVotes(ctx, kit) {
	const author = await ctx.signup('fopoll');
	const voter = await ctx.signup('fopollvoter');
	const { m2 } = await kit.actors();
	// No end time: a poll that ends queues a delayed endedPollNotification job.
	const remotePoll = await kit.remoteNote(m2, 'poll-m2', {
		type: 'Question', content: '<p>wm fedout remote poll</p>',
		oneOf: ['wm yes', 'wm no'].map(name => ({ type: 'Note', name, replies: { type: 'Collection', totalItems: 0 } })),
	});
	const vote = async (user, noteId, choice, name) => {
		const response = await ctx.call('notes/polls/vote', { noteId, choice }, user);
		// The vote activity id carries the vote id.
		const [row] = await ctx.sql('SELECT id FROM poll_vote WHERE "noteId" = $1 AND "userId" = $2', [noteId, user.id]);
		ctx.alias(row?.id, `pv:wm:fedout-${name}`);
		return response;
	};
	const { follows, result } = await kit.withFollowers(author, async () => {
		const remote = await kit.step([author.id], 1, () => vote(author, remotePoll, 1, 'remote'));
		const created = await kit.captured([author.id], 3, () => kit.create(author, { text: 'wm fedout local poll', poll: { choices: ['wm a', 'wm b'] } }, 'poll-local'));
		const local = await kit.step([author.id, voter.id], 3, () => vote(voter, created.response, 0, 'local'));
		return { remoteVote: remote, localPollCreated: kit.observed(created), localVote: local };
	});
	return { ...result, followers: kit.followSummary(follows) };
}

async function blocking(ctx, kit) {
	const author = await ctx.signup('foblock');
	const { m1 } = await kit.actors();
	const block = await kit.step([author.id], 1, async () => {
		const response = await ctx.call('blocking/create', { userId: m1.id }, author);
		// The Block id carries the blocking id; the unblock removes the row.
		const [row] = await ctx.sql('SELECT id FROM blocking WHERE "blockerId" = $1 AND "blockeeId" = $2', [author.id, m1.id]);
		ctx.alias(row?.id, 'bl:wm:fedout');
		return response;
	});
	const unblock = await kit.step([author.id], 1, () => ctx.call('blocking/delete', { userId: m1.id }, author));
	return { block, unblock, blockings: (await ctx.sql('SELECT count(*)::int AS n FROM blocking WHERE "blockerId" = $1', [author.id]))[0].n };
}

async function directMessage(ctx, kit) {
	const author = await ctx.signup('fomessage');
	const { m1 } = await kit.actors();
	return kit.step([author.id], 1, async () => {
		const response = await ctx.call('messaging/messages/create', { userId: m1.id, text: 'wm fedout message' }, author);
		ctx.alias(response.body?.id, 'ms:wm:fedout');
		return response;
	});
}

async function suspension(ctx, kit) {
	const followee = await ctx.signup('fosuspfollowee');
	const suspended = await ctx.signup('fosuspended');
	const { admin } = ctx.seed.users;
	// The same inboxes UserSuspendService collects from every following row.
	const sharedInboxes = async () => (await ctx.sql('SELECT DISTINCT COALESCE("followerSharedInbox", "followeeSharedInbox") AS inbox FROM following WHERE "followerSharedInbox" IS NOT NULL OR "followeeSharedInbox" IS NOT NULL')).length;
	// The followers make host A's and host B's shared inboxes known while the user is suspended and unsuspended.
	const { follows, result } = await kit.withFollowers(followee, async () => {
		const known = await sharedInboxes();
		return {
			suspend: await kit.step([suspended.id], known, () => ctx.call('admin/suspend-user', { userId: suspended.id }, admin)),
			unsuspend: await kit.step([suspended.id], known, () => ctx.call('admin/unsuspend-user', { userId: suspended.id }, admin)),
		};
	});
	return {
		...result,
		isSuspended: (await ctx.sql('SELECT "isSuspended" FROM "user" WHERE id = $1', [suspended.id]))[0].isSuspended,
		followers: kit.followSummary(follows),
	};
}

async function fetchValidation(ctx, kit) {
	const viewer = await ctx.signup('fofetch');
	const origin = ctx.loopback.origin;
	const other = await startLoopback({ avoid: [ctx.f.base, origin] });
	const base = '/wm-fedout/ap';
	const author = `${origin}${base}/actor`;
	const note = id => ({
		'@context': AS, id, type: 'Note', attributedTo: author, to: [PUBLIC], cc: [],
		content: '<p>wm fedout fetched</p>', published: new Date(Date.now() - 5).toISOString(), attachment: [], tag: [],
	});
	const show = uri => ctx.call('ap/show', { uri }, viewer);
	const summary = response => response.status !== 200 ? {
		status: response.status,
		...(response.status >= 400 ? { error: ctx.errorBody(response.body) } : {}),
	} : {
		status: response.status,
		type: response.body.type,
		uri: response.body.object?.uri ?? null,
	};
	try {
		ctx.loopback.route('GET', `${base}/actor`, {
			type: 'application/activity+json',
			body: {
				'@context': AS, id: author, type: 'Person', preferredUsername: 'wmfedoutfetch',
				inbox: `${origin}${base}/inbox`, endpoints: { sharedInbox: `${origin}${base}/inbox` },
			},
		});
		// A same-origin redirect is followed. The document names the requested URL as its id.
		ctx.loopback.route('GET', `${base}/same`, { status: 302, headers: { location: `${origin}${base}/same-target` }, body: '' });
		ctx.loopback.route('GET', `${base}/same-target`, { type: 'application/activity+json', body: note(`${origin}${base}/same`) });
		// A redirect to another origin is refused.
		ctx.loopback.route('GET', `${base}/cross`, { status: 302, headers: { location: `${other.origin}${base}/cross-target` }, body: '' });
		other.route('GET', `${base}/cross-target`, { type: 'application/activity+json', body: note(`${other.origin}${base}/cross-target`) });
		// A non Activity Streams media type is refused even when the body parses as JSON.
		ctx.loopback.route('GET', `${base}/text`, { type: 'text/plain', body: note(`${origin}${base}/text`) });
		// JSON-LD with the Activity Streams profile is accepted.
		ctx.loopback.route('GET', `${base}/ld`, { type: 'application/ld+json; profile="https://www.w3.org/ns/activitystreams"', body: note(`${origin}${base}/ld`) });
		// A document whose id belongs to another origin is refused.
		ctx.loopback.route('GET', `${base}/foreign`, { type: 'application/activity+json', body: note(`${other.origin}${base}/foreign`) });

		return {
			sameOriginRedirect: summary(await show(`${origin}${base}/same`)),
			crossOriginRedirect: summary(await show(`${origin}${base}/cross`)),
			plainText: summary(await show(`${origin}${base}/text`)),
			jsonLdProfile: summary(await show(`${origin}${base}/ld`)),
			foreignId: summary(await show(`${origin}${base}/foreign`)),
		};
	} finally {
		await other.close();
	}
}

export default {
	name: 'federation-out',
	scenarios(ctx) {
		const kit = federationKit(ctx);
		const scenario = (name, run) => ({
			name,
			phase: 'normal',
			run: async () => {
				const observation = await run(ctx, kit);
				const stray = await kit.sweep();
				return stray.length ? { ...observation, strayDeliveries: stray } : observation;
			},
		});
		return [
			scenario('remote Follow is answered with Accept and remote Undo(Follow) with Reject', followTraffic),
			scenario('notes/create delivers each visibility to followers and mentioned users', visibilities),
			scenario('notes/create delivers replies, quotes and renotes of remote notes', remoteThreads),
			scenario('notes/delete delivers Delete and Undo(Announce) to followers and mentioned users', deletions),
			scenario('notes/reactions/create and delete deliver Like and Undo(Like) on a remote note', reactions),
			scenario('i/update delivers Update(Person) to followers', profileUpdate),
			scenario('notes/polls/vote answers a remote poll and updates a local poll for followers', pollVotes),
			scenario('blocking/create and blocking/delete deliver Block and Undo(Block) to the blockee inbox', blocking),
			scenario('messaging/messages/create delivers the message to the recipient inbox', directMessage),
			scenario('admin/suspend-user and admin/unsuspend-user deliver Delete and Undo(Delete) to every known shared inbox', suspension),
			scenario('ActivityPub fetches reject off-origin redirects, media types and object ids', fetchValidation),
		];
	},
};
