import assert from 'node:assert/strict';
import { once } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { requireBackend } from '../harness.mjs';
import { queueJobOptions } from '../queue-tools.mjs';
import { remoteActor } from '../remote-actor.mjs';

/**
 * Queue registrations: the repeatable jobs of the system queue, the options
 * Bull stores for the jobs the application queues, and delayed jobs that run
 * without the harness promoting them (a pollEnded, a delivery retried after a
 * 503, an expired mute seen from an open stream). Every user, remote actor,
 * host and loopback path is prefixed with "queue" so it cannot meet another
 * domain's fixtures.
 *
 * Later phases count every following row's shared inbox, every ownerless or
 * cached remote file and every delayed deliver and inbox job, so no remote
 * actor is followed, no remote file is stored, and every captured job is
 * released or removed. Job ids, job data and wall-clock values are not
 * recorded; delays are recorded as ranges that hold.
 */
const { WebSocket } = requireBackend('ws');
const AS = 'https://www.w3.org/ns/activitystreams';
const PUBLIC = `${AS}#Public`;
const second = 1000;
const hour = 60 * 60 * second;
// apBackoff after the first failed attempt: one minute plus up to 20%.
const firstRetry = { min: 60 * second, max: 72 * second };
// Bull 4 stores a delayed job's due time as `dueAt * 0x1000 + (jobId & 0xfff)` in the delayed zset.
const delayedScoreFactor = 0x1000;

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const inOrder = (rows, ids, key) => [...rows].sort((a, b) => ids.indexOf(a[key]) - ids.indexOf(b[key]));
const count = async (ctx, text, params) => (await ctx.sql(`SELECT count(*)::int AS n FROM ${text}`, params))[0].n;
const outcome = (ctx, { status, body }) => ({ status, body: status >= 400 ? ctx.errorBody(body) : body });

/** A remote actor on wm-queue-<key>.example.invalid; `inboxPath` points its inbox at the loopback server. */
function remote(ctx, key, inboxPath) {
	const id = ctx.alias(`wmqueueremote${key}`, `u:wm:queue-remote-${key}`);
	return remoteActor(ctx.f, {
		id, instanceId: `wmqueueinst${key}`, username: `wmqueue${key}`, host: `wm-queue-${key}.example.invalid`,
		template: ctx.seed.users.stranger.id, inbox: ctx.queues.inbox,
		inboxUrl: inboxPath ? `${ctx.loopback.origin}${inboxPath}` : undefined,
	});
}

async function createNote(ctx, user, params, label) {
	const response = await ctx.call('notes/create', params, user);
	assert.equal(response.status, 200, `notes/create ${label}: ${JSON.stringify(response.body).slice(0, 300)}`);
	return ctx.alias(response.body.createdNote.id, `n:wm:${label}`);
}

/** A new local user's abuse report against `target`; resolving it with forward queues one Flag delivery to the target's inbox. */
async function reportAgainst(ctx, target, reporterName) {
	const reporter = await ctx.signup(reporterName);
	const response = await ctx.call('users/report-abuse', { userId: target.id, comment: `wm queue report ${reporterName}` }, reporter);
	assert.equal(response.status, 204, `users/report-abuse ${reporterName}: ${JSON.stringify(response.body).slice(0, 300)}`);
	const [{ id }] = await ctx.sql('SELECT id FROM abuse_user_report WHERE "reporterId" = $1', [reporter.id]);
	return ctx.alias(id, `report:wm:${reporterName}`);
}
const forwardReport = (ctx, reportId) => ctx.call('admin/resolve-abuse-user-report', { reportId, forward: true }, ctx.seed.users.admin);
const flagTo = (ctx, inboxPath) => job => job.data.content?.type === 'Flag' && job.data.to === `${ctx.loopback.origin}${inboxPath}`;

/**
 * The options Bull stored for a job, without the creation time and with the
 * delay told apart only as 0 or positive, and whether they hold every option
 * the harness's inject uses for the queue.
 */
function storedOptions(queue, job) {
	const { timestamp: _timestamp, delay, ...opts } = JSON.parse(JSON.stringify(job.opts));
	const harness = queueJobOptions[queue.name];
	return {
		name: job.name,
		opts: { ...opts, delay: delay > 0 ? 'positive' : delay },
		matchesHarness: Object.entries(harness).every(([key, value]) => isDeepStrictEqual(opts[key], value)),
	};
}

/**
 * Captures the one job `action` queues on `queue` and reads its stored options
 * while it is paused. With `release` the job then runs and its outcome is
 * added; otherwise it is removed. The queue is always resumed, and a job that
 * is not completed (removed, failed to release, or waiting for a retry) is removed.
 */
async function queuedJob(ctx, queue, action, match, { release = false } = {}) {
	const [job] = await ctx.jobs.capture(queue, action, { match });
	let finished = false;
	try {
		const stored = await queue.getJob(job.id);
		assert.ok(stored, `${queue.name} job disappeared while the queue was paused`);
		const options = storedOptions(queue, stored);
		if (!release) return options;
		const [settled] = await ctx.jobs.release(queue, [job], { timeout: 30 * second });
		finished = settled.status !== 'delayed';
		return { ...options, outcome: settled.status };
	} finally {
		if (!finished) {
			await ctx.jobs.remove([job]);
			await ctx.jobs.release(queue, []);
		}
	}
}

/** Delayed jobs of `queue` whose data is `{ noteId }` for the note. */
const delayedFor = async (queue, noteId) => (await queue.getDelayed()).filter(job => job?.data?.noteId === noteId);
/** The poll's delayed jobs once one is there; the job is added after the notes/create response. */
async function scheduledPoll(ctx, queue, noteId) {
	let jobs = [];
	await ctx.eventually(async () => {
		jobs = await delayedFor(queue, noteId);
		assert.ok(jobs.length > 0);
	}, 'poll job scheduled', 2 * second).catch(() => {});
	return jobs;
}

/** A localTimeline channel of one user that keeps the ids of the notes it receives. */
async function localTimeline(ctx, user) {
	const channelId = 'wm-queue-ltl';
	const socket = new WebSocket(`${ctx.f.base.replace('http:', 'ws:')}/streaming?i=${user.token}`);
	const noteIds = [];
	let connected = false;
	socket.on('error', () => {});
	socket.on('message', data => {
		const message = JSON.parse(String(data));
		if (message.type === 'connected' && message.body?.id === channelId) connected = true;
		else if (message.type === 'channel' && message.body?.id === channelId && message.body.type === 'note') noteIds.push(message.body.body?.id);
	});
	try {
		await once(socket, 'open');
		socket.send(JSON.stringify({ type: 'connect', body: { channel: 'localTimeline', id: channelId, params: {}, pong: true } }));
		await ctx.eventually(() => assert.ok(connected), 'localTimeline connected');
	} catch (error) {
		socket.terminate();
		throw error;
	}
	return {
		received: noteId => noteIds.includes(noteId),
		/** Whether the note arrives within the timeout. */
		arrives: noteId => ctx.eventually(() => assert.ok(noteIds.includes(noteId)), 'note on localTimeline').then(() => true, () => false),
		close: () => socket.terminate(),
	};
}

export default {
	name: 'queue',
	scenarios(ctx) {
		const admin = ctx.seed.users.admin;
		return [
			{
				// The system queue is never paused: its jobs are read where they wait.
				name: 'system repeatable jobs are registered with their cron',
				run: async () => {
					const { system } = ctx.queues;
					const repeatable = (await system.getRepeatableJobs())
						.map(({ name, cron, tz, every }) => ({ name, cron, tz, every }))
						.sort((a, b) => byText(a.name, b.name) || byText(String(a.cron), String(b.cron)));
					const names = [...new Set(repeatable.map(job => job.name))];
					const nextRuns = async () => {
						const jobs = (await system.getDelayed()).filter(job => job?.opts?.repeat);
						return Object.fromEntries(names.map(name => {
							const job = jobs.find(candidate => candidate.name === name);
							return [name, job ? { cron: job.opts.repeat.cron ?? null, removeOnComplete: job.opts.removeOnComplete ?? null } : null];
						}));
					};
					// At a cron tick the job is active for a moment before its next run is added.
					let delayed = await nextRuns();
					await ctx.eventually(async () => {
						delayed = await nextRuns();
						assert.ok(Object.values(delayed).every(Boolean));
					}, 'a delayed next run per repeatable job').catch(() => {});
					return { repeatable, delayed };
				},
			},
			{
				name: 'application jobs carry their queue options',
				run: async () => {
					const { deliver, inbox, db, objectStorage, endedPollNotification, webhookDeliver } = ctx.queues;
					const responses = {};
					const jobs = {};

					// deliver: the Flag of a forwarded report, removed before it is sent.
					const flagPath = '/wm-queue/opts/inbox';
					const reportId = await reportAgainst(ctx, await remote(ctx, 'opts', flagPath), 'queueoptsreporter');
					jobs.deliver = await queuedJob(ctx, deliver, async () => { responses.resolve = outcome(ctx, await forwardReport(ctx, reportId)); }, flagTo(ctx, flagPath));

					// inbox: a public note without attachments from a remote actor nobody follows.
					const sender = await remote(ctx, 'inbox');
					const host = new URL(sender.uri).host;
					const object = {
						id: `https://${host}/notes/wm-queue-inbox`, type: 'Note', attributedTo: sender.uri, to: [PUBLIC], cc: [],
						content: '<p>wm queue inbox</p>', published: new Date(Date.now() - 5).toISOString(), attachment: [], tag: [],
					};
					const activity = { '@context': AS, id: `https://${host}/activities/create-wm-queue-inbox`, type: 'Create', actor: sender.uri, object };
					jobs.inbox = await queuedJob(ctx, inbox, async () => { responses.inbox = (await sender.post(activity, { wait: false })).status; },
						job => job.data.activity?.id === activity.id, { release: true });
					const [note] = await ctx.sql('SELECT id FROM note WHERE uri = $1', [object.id]);
					if (note) ctx.alias(note.id, 'n:wm:queue-inbox');

					// db: an export of no blockings; the exported file belongs to the user.
					const exporter = await ctx.signup('queueexporter');
					jobs.db = await queuedJob(ctx, db, async () => { responses.exportBlocking = outcome(ctx, await ctx.call('i/export-blocking', {}, exporter)); },
						job => job.name === 'exportBlocking' && job.data.user?.id === exporter.id, { release: true });

					// objectStorage: removed, so no cached remote file is turned into a link.
					jobs.objectStorage = await queuedJob(ctx, objectStorage, async () => { responses.cleanRemoteFiles = outcome(ctx, await ctx.call('admin/drive/clean-remote-files', {}, admin)); },
						job => job.name === 'cleanRemoteFiles');

					// endedPollNotification: queued with the poll's remaining time as the delay, then removed.
					const pollster = await ctx.signup('queuepollhour');
					const pollNote = await createNote(ctx, pollster, { text: 'wm queue poll hour', poll: { choices: ['a', 'b'], expiredAfter: hour } }, 'queue-poll-hour');
					const scheduled = await scheduledPoll(ctx, endedPollNotification, pollNote);
					try {
						const [job] = scheduled;
						jobs.endedPollNotification = {
							scheduled: scheduled.length,
							...(job ? { ...storedOptions(endedPollNotification, job), delayWithinExpiry: job.opts.delay > hour - 5 * second && job.opts.delay <= hour } : {}),
						};
					} finally {
						await ctx.jobs.remove(scheduled);
					}

					// webhookDeliver: the owner's only note, delivered to the loopback server.
					const hookPath = '/wm-queue/hook';
					ctx.loopback.route('POST', hookPath, { status: 200, type: 'text/plain', body: 'ok' });
					const hookOwner = await ctx.signup('queuehookowner');
					// The webhookCreated event reaches the process through Redis; the call's idle wait covers it.
					const hook = await ctx.call('i/webhooks/create', { name: 'wm queue hook', url: `${ctx.loopback.origin}${hookPath}`, secret: 'wm-queue-hook-secret', on: ['note'] }, hookOwner);
					assert.equal(hook.status, 200, `i/webhooks/create: ${JSON.stringify(hook.body).slice(0, 300)}`);
					const hookId = ctx.alias(hook.body.id, 'wh:wm:queue');
					jobs.webhookDeliver = await queuedJob(ctx, webhookDeliver, () => createNote(ctx, hookOwner, { text: 'wm queue hook' }, 'queue-hook'),
						job => job.data.webhookId === hookId && job.data.type === 'note', { release: true });
					const hookRequest = await ctx.loopback.waitFor(entry => entry.path === hookPath).then(entry => entry.status, () => null);

					return { responses, jobs, inboxNoteStored: note != null, hookRequest };
				},
			},
			{
				// Bull promotes the delayed job on its own timer; nothing is injected or promoted.
				name: 'pollEnded fires from the delayed job without promotion',
				run: async () => {
					const queue = ctx.queues.endedPollNotification;
					const author = await ctx.signup('queuepollauthor');
					const voter = await ctx.signup('queuepollvoter');
					const noteId = await createNote(ctx, author, { text: 'wm queue poll', poll: { choices: ['a', 'b'], expiredAfter: 6 * second } }, 'queue-poll');
					// The vote comes first: the poll closes 6 seconds after it was created.
					const vote = outcome(ctx, await ctx.call('notes/polls/vote', { noteId, choice: 0 }, voter));
					const scheduled = (await scheduledPoll(ctx, queue, noteId)).length;
					const rows = () => ctx.sql('SELECT "notifieeId", type FROM notification WHERE "noteId" = $1 AND type = $2', [noteId, 'pollEnded']);
					try {
						await ctx.eventually(async () => assert.equal((await rows()).length, 2), 'pollEnded notifications', 25 * second).catch(() => {});
						const [poll] = await ctx.sql('SELECT "expiresAt" < now() AS expired FROM poll WHERE "noteId" = $1', [noteId]);
						return {
							scheduled, vote,
							notifications: inOrder(await rows(), [author.id, voter.id], 'notifieeId'),
							expired: poll?.expired ?? null,
							stillDelayed: (await delayedFor(queue, noteId)).length,
						};
					} finally {
						await ctx.jobs.remove(await delayedFor(queue, noteId));
					}
				},
			},
			{
				name: 'a failed delivery is retried after the backoff window',
				run: async () => {
					const { deliver } = ctx.queues;
					const failingPath = '/wm-queue/503';
					ctx.loopback.route('POST', failingPath, { status: 503, type: 'text/plain', body: 'wm queue unavailable' });
					const reportId = await reportAgainst(ctx, await remote(ctx, 'retry', failingPath), 'queueretryreporter');
					let response;
					const [job] = await ctx.jobs.capture(deliver, async () => { response = await forwardReport(ctx, reportId); }, { match: flagTo(ctx, failingPath) });
					try {
						const releasedAt = Date.now();
						// The outcome is read before the idle wait so the bracket around the failed attempt stays tight.
						const [settled] = await ctx.jobs.release(deliver, [job], { settle: undefined });
						const observedAt = Date.now();
						await ctx.f.idle();
						const stored = await deliver.getJob(job.id);
						const score = stored ? await deliver.client.zscore(deliver.toKey('delayed'), String(stored.id)) : null;
						const dueAt = score == null ? null : Math.floor(Number(score) / delayedScoreFactor);
						const requestStatus = await ctx.loopback.waitFor(entry => entry.path === failingPath).then(entry => entry.status, () => null);
						return {
							response: outcome(ctx, response),
							requestStatus,
							outcome: { status: settled.status, attemptsMade: settled.attemptsMade ?? null },
							state: stored ? await stored.getState() : null,
							optsDelay: stored ? stored.opts.delay : null,
							inDelayedSet: score != null,
							// The retry is due one backoff after the failed attempt, which happened between the two marks.
							withinApBackoff: dueAt == null ? null : dueAt - releasedAt >= firstRetry.min && dueAt - observedAt <= firstRetry.max,
						};
					} finally {
						await ctx.jobs.remove([job]);
						await ctx.jobs.release(deliver, []);
					}
				},
			},
			{
				// The unmute event only updates the connection's mute set; its effect is read from the notes delivered.
				name: 'an expired mute stops hiding the mutee on an open stream',
				run: async () => {
					const muter = await ctx.signup('queuemuter');
					const mutee = await ctx.signup('queuemutee');
					const sentinel = await ctx.signup('queuesentinel');
					const muted = outcome(ctx, await ctx.call('mute/create', { userId: mutee.id, expiresAt: Date.now() + hour }, muter));
					const stream = await localTimeline(ctx, muter);
					try {
						// `connected` is sent before the channel subscribes and before the connection loads its mutes.
						await ctx.f.idle();
						const a = await createNote(ctx, mutee, { text: 'wm queue muted a' }, 'queue-mute-a');
						const s1 = await createNote(ctx, sentinel, { text: 'wm queue sentinel 1' }, 'queue-mute-s1');
						// Notes reach the channel in publish order, so A was either sent before S1 or not at all.
						const sentinel1 = await stream.arrives(s1);
						await ctx.f.idle();
						const deliveredA = stream.received(a);

						// The cron job may run between this update and the injected job; both delete the same row.
						await ctx.sql('UPDATE muting SET "expiresAt" = $3 WHERE "muterId" = $1 AND "muteeId" = $2', [muter.id, mutee.id, new Date(Date.UTC(2000, 0, 1))]);
						const job = await ctx.jobs.inject(ctx.queues.system, 'checkExpiredMutings', {});
						const b = await createNote(ctx, mutee, { text: 'wm queue unmuted b' }, 'queue-mute-b');
						const s2 = await createNote(ctx, sentinel, { text: 'wm queue sentinel 2' }, 'queue-mute-s2');
						const sentinel2 = await stream.arrives(s2);
						await ctx.f.idle();
						return {
							muted,
							beforeExpiry: { sentinel: sentinel1, deliveredA },
							job: { name: job.name, status: job.status },
							afterExpiry: { sentinel: sentinel2, deliveredB: stream.received(b) },
							mutingRows: await count(ctx, 'muting WHERE "muterId" = $1', [muter.id]),
						};
					} finally {
						stream.close();
					}
				},
			},
		];
	},
};
