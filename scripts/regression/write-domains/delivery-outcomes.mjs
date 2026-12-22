import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { requireBackend, root } from '../harness.mjs';
import { signRequest } from '../http-signer.mjs';
import { remoteActor } from '../remote-actor.mjs';

/**
 * How inbox processing, deliveries and webhooks end when something refuses or
 * fails: activities refused for a blocked host, a signer on another host or an
 * LD signature; unknown actors whose document answers 410 or 500, cannot be
 * reached or has no public key; inboxes answering 404, 410 and 500; how
 * blockedHosts matches a host with and without its port on the delivery and on
 * the inbox side; a renote of a note from a blocked host; what activities that a
 * relay forwards with an LD signature store, compared with the same activities
 * received from their actor; and webhook receivers answering 500 and 404 or not
 * listening. Every user, remote actor, host and loopback path is prefixed with
 * "dout" so it cannot meet another domain's fixtures.
 *
 * Peers are plain-HTTP loopback paths: the instance metadata fetch that follows
 * a successful exchange always uses https and fails quietly against them.
 * Later phases count every following row's shared inbox, every ownerless or
 * cached remote file and every delayed deliver and inbox job, so no follow is
 * accepted, no remote file is stored, every captured or delayed job is removed,
 * and the loopback host's instance row gets its delivery columns back. The
 * retry window of a failed delivery belongs to the queue domain and is not
 * recorded here.
 */
const AS = 'https://www.w3.org/ns/activitystreams';
const PUBLIC = `${AS}#Public`;
const marker = 'wm-dout';
const acceptPath = '/wm-dout/inbox/accept';
const noDelayedJobs = { inbox: 0, deliver: 0, webhookDeliver: 0 };

const hostOf = actor => new URL(actor.uri).host;
/** Posts as a registered remote actor and resolves to the HTTP status; the worker is not waited for. */
const post = (actor, activity) => actor.post(activity, { wait: false }).then(result => result.status);
/** A Delete of a note that was never stored: it changes nothing once the worker accepts it. */
const removal = (actor, key, fields = {}) => ({
	'@context': AS, id: `https://${hostOf(actor)}/activities/${key}`, type: 'Delete', actor: actor.uri,
	object: { type: 'Tombstone', id: `https://${hostOf(actor)}/notes/wm-dout-none` }, ...fields,
});
/** A Create of the public note https://<actor host>/notes/wm-dout-<key>; `fields` extend or replace the note's, and `to` and `cc` the activity's too. */
const creation = (actor, key, { to = [PUBLIC], cc = [], ...fields } = {}) => {
	const uri = `https://${hostOf(actor)}/notes/wm-dout-${key}`;
	const published = new Date(Date.now() - 5).toISOString();
	return {
		'@context': AS, id: `${uri}/activity`, type: 'Create', actor: actor.uri, published, to, cc,
		object: { id: uri, type: 'Note', attributedTo: actor.uri, to, cc, content: `<p>wm dout ${key}</p>`, published, attachment: [], tag: [], ...fields },
	};
};
/** A released job's outcome without its id and data. */
const settledView = settled => settled ? {
	status: settled.status,
	...(Object.hasOwn(settled, 'result') ? { result: settled.result ?? null } : {}),
	...(Object.hasOwn(settled, 'reason') ? { reason: settled.reason ?? null } : {}),
	...(Object.hasOwn(settled, 'attemptsMade') ? { attemptsMade: settled.attemptsMade } : {}),
} : null;

/** Thrown from a capture action when the inbox refused the request, so no job is waited for. */
class Refused extends Error {}

/** Operations shared by the scenarios, bound to the run's ctx. */
function outcomeKit(ctx) {
	const remoteIds = [];
	let acceptRouted = false;
	let closed = null;
	const count = async (text, params) => (await ctx.sql(`SELECT count(*)::int AS n FROM ${text}`, params))[0].n;
	const kit = {
		count,
		outcome: ({ status, body }) => ({ status, ...(status >= 400 ? { body: ctx.errorBody(body) } : {}) }),
		/** Polls until done(value); on timeout the last value is returned so a changed behavior is recorded, not fatal. */
		async until(read, done, timeout = 10000) {
			let value;
			try {
				await ctx.eventually(async () => { value = await read(); assert.ok(done(value)); }, 'delivery-outcomes condition', timeout);
			} catch { /* recorded as is */ }
			return value;
		},
		async must(endpoint, params, user) {
			const response = await ctx.call(endpoint, params, user);
			assert.ok([200, 204].includes(response.status), `${endpoint}: ${response.status} ${JSON.stringify(response.body).slice(0, 300)}`);
			return response.body;
		},
		/** notes/create as `user`; the created note gets the alias `n:wm:dout-<key>`. */
		async createNote(user, params, key) {
			const response = await ctx.call('notes/create', params, user);
			ctx.alias(response.body?.createdNote?.id, `n:wm:dout-${key}`);
			return response;
		},
		/**
		 * A remote actor on wm-dout-<key>.example.invalid (or `host` and `uri`). Its
		 * inbox is a loopback path (accepting by default), so a delivery that was
		 * not captured completes instead of being retried; `inboxPath: null` keeps
		 * the inbox on the actor's own host.
		 */
		async remote(key, { host = `wm-dout-${key}.example.invalid`, uri, inboxPath = acceptPath } = {}) {
			if (!acceptRouted) {
				ctx.loopback.route('POST', acceptPath, { status: 202, type: 'text/plain', body: '' });
				acceptRouted = true;
			}
			const id = ctx.alias(`wmdoutremote${key}`, `u:wm:dout-remote-${key}`);
			remoteIds.push(id);
			return remoteActor(ctx.f, {
				id, instanceId: `wmdoutinst${key}`, username: `wmdout${key}`, host, uri,
				template: ctx.seed.users.stranger.id, inbox: ctx.queues.inbox,
				inboxUrl: inboxPath ? `${ctx.loopback.origin}${inboxPath}` : undefined,
			});
		},
		/** POSTs an activity to the shared inbox signed with `signRequest(options)`; resolves to the HTTP status. */
		sendSigned(activity, options, headers = {}) {
			const body = JSON.stringify(activity);
			const url = `${ctx.f.base}/inbox`;
			const signed = signRequest({ method: 'POST', url, headers: { 'content-type': 'application/activity+json', ...headers }, body }, options).headers;
			return new Promise((done, reject) => {
				const request = http.request(url, { method: 'POST', headers: signed }, response => {
					response.resume();
					response.on('end', () => done(response.statusCode));
				});
				request.on('error', reject);
				request.setTimeout(10000, () => request.destroy(new Error('Signed inbox request timed out')));
				request.end(body);
			});
		},
		/**
		 * Sends one activity while the inbox queue is paused and returns the HTTP
		 * status with the worker's outcome. A refused request queues nothing
		 * (`worker: null`). A job waiting for a retry is handed to `whileDelayed`,
		 * whose value is returned, and is then removed.
		 */
		async received(send, activityId, { whileDelayed } = {}) {
			const queue = ctx.queues.inbox;
			let status;
			let jobs;
			try {
				jobs = await ctx.jobs.capture(queue, async () => {
					status = await send();
					if (status !== 202) throw new Refused();
				}, { match: job => job.data?.activity?.id === activityId });
			} catch (error) {
				if (error instanceof Refused) return { status, worker: null };
				throw error;
			}
			let settled;
			let delayed;
			try {
				[settled] = await ctx.jobs.release(queue, jobs, { timeout: 30000 });
				if (settled.status === 'delayed' && whileDelayed) delayed = await whileDelayed();
			} finally {
				// Completed jobs are already gone; anything else waits for a retry and is removed.
				await ctx.jobs.remove(jobs);
				await ctx.jobs.release(queue, []);
			}
			return { status, worker: settledView(settled), ...(delayed === undefined ? {} : { whileDelayed: delayed }) };
		},
		/**
		 * Captures the deliveries `action` queues for the local user and releases
		 * them. Returns the action's response, the first delivery's target and
		 * activity type, and its outcome. A delivery waiting for a retry is handed
		 * to `whileDelayed` and then removed. `job` is null when nothing was queued.
		 */
		async delivered(userId, action, { whileDelayed } = {}) {
			const queue = ctx.queues.deliver;
			let response;
			let jobs;
			try {
				jobs = await ctx.jobs.capture(queue, async () => { response = await action(); }, { match: job => job.data?.user?.id === userId, timeout: 10000 });
			} catch (error) {
				// capture resumed the queue; the missing delivery is the observation.
				if (!/Timed out capturing/.test(error.message)) throw error;
				return { response: response ? kit.outcome(response) : null, deliveries: 0, job: null, outcome: null };
			}
			let settled;
			let delayed;
			try {
				[settled] = await ctx.jobs.release(queue, jobs, { timeout: 30000 });
				if (settled.status === 'delayed' && whileDelayed) delayed = await whileDelayed();
			} finally {
				await ctx.jobs.remove(jobs);
				await ctx.jobs.release(queue, []);
			}
			return {
				response: response ? kit.outcome(response) : null,
				deliveries: jobs.length,
				job: { to: jobs[0].data.to, type: jobs[0].data.content?.type ?? null },
				outcome: settledView(settled),
				...(delayed === undefined ? {} : { whileDelayed: delayed }),
			};
		},
		/** Runs `fn` with `hosts` added to meta.blockedHosts; withMeta restores the previous list. */
		async blocking(hosts, fn) {
			const [{ blockedHosts }] = await ctx.sql('SELECT "blockedHosts" FROM meta');
			return ctx.withMeta({ blockedHosts: [...blockedHosts, ...hosts] }, fn);
		},
		/** The `[host, count]` rows of admin/queue/<name>-delayed for the loopback host. */
		async delayedAt(name) {
			const response = await ctx.call(`admin/queue/${name}-delayed`, {}, ctx.seed.users.admin);
			return response.status === 200 ? response.body.filter(([host]) => host === ctx.loopback.host) : kit.outcome(response);
		},
		instanceState: async host => (await ctx.sql('SELECT "latestStatus", "isNotResponding" FROM instance WHERE host = $1', [host]))[0] ?? null,
		/**
		 * Runs `fn` and puts back the delivery columns of the loopback host's
		 * instance row, which every domain delivering to the loopback server shares.
		 */
		async preservingLoopbackInstance(fn) {
			const host = ctx.loopback.host;
			const [before] = await ctx.sql('SELECT "latestStatus", "isNotResponding", "latestRequestSentAt", "lastCommunicatedAt" FROM instance WHERE host = $1', [host]);
			try {
				return await fn();
			} finally {
				await ctx.f.idle();
				// FederatedInstanceService caches the row for an hour, so a row first created here is kept as a responding one.
				if (before) {
					await ctx.sql('UPDATE instance SET "latestStatus" = $2, "isNotResponding" = $3, "latestRequestSentAt" = $4, "lastCommunicatedAt" = $5 WHERE host = $1',
						[host, before.latestStatus, before.isNotResponding, before.latestRequestSentAt, before.lastCommunicatedAt]);
				} else {
					await ctx.sql('UPDATE instance SET "latestStatus" = NULL, "isNotResponding" = false WHERE host = $1', [host]);
				}
			}
		},
		/** A loopback origin on a port nothing listens on, aliased as dout-closed (origin) and dout-closed-host. */
		async closedOrigin() {
			const avoid = [ctx.f.base, ctx.loopback.origin];
			for (let attempt = 0; !closed; attempt++) {
				const server = net.createServer();
				server.listen(0, '127.0.0.1');
				await once(server, 'listening');
				const origin = `http://127.0.0.1:${server.address().port}`;
				await new Promise(done => server.close(done));
				// Observations replace these origins inside strings, so neither may be a prefix of the other.
				if (!avoid.some(other => origin.startsWith(other) || other.startsWith(origin))) {
					closed = origin;
					// The origin first: aliases are replaced inside strings in insertion order.
					ctx.alias(closed, 'dout-closed');
					ctx.alias(new URL(closed).host, 'dout-closed-host');
				} else if (attempt === 20) {
					throw new Error('No closed loopback port that is not a prefix of another origin');
				}
			}
			return closed;
		},
		/** The activity with an RsaSignature2017 LD signature by `actor`, made the way the inbox verifies it. */
		async ldSign(actor, activity) {
			const jsonld = requireBackend('jsonld');
			const { CONTEXTS } = await import(pathToFileURL(resolve(root, 'packages/backend/built/core/remote/activitypub/misc/contexts.js')).href);
			const documentLoader = async url => {
				assert.ok(Object.hasOwn(CONTEXTS, url), `The reference LD signer must not fetch ${url}`);
				return { contextUrl: null, documentUrl: url, document: CONTEXTS[url] };
			};
			const canonical = value => jsonld.canonize(value, { algorithm: 'URDNA2015', format: 'application/n-quads', documentLoader });
			const sha256 = text => createHash('sha256').update(text).digest('hex');
			const options = { type: 'RsaSignature2017', creator: actor.keyId, created: '2024-01-02T03:04:05Z' };
			const { type: _type, ...proof } = options;
			const input = sha256(await canonical({ ...proof, '@context': 'https://w3id.org/identity/v1' })) + sha256(await canonical(activity));
			return { ...activity, signature: { ...options, signatureValue: sign('sha256', Buffer.from(input), actor.privateKey).toString('base64') } };
		},
		/**
		 * Sends the activity on both routes and returns `{ direct, forwarded }`:
		 * posted by its actor, and signed by its actor with an LD signature and
		 * posted by `relay`. Only a forwarded activity is replaced by its
		 * compacted form before it is handled, so a difference between the two is
		 * an effect of the compaction. `build(route)` returns the activity and
		 * `observe(activity, result)` what it changed; `result` is the worker's.
		 */
		async onBothRoutes({ actor, relay }, build, observe) {
			const views = {};
			for (const route of ['direct', 'forwarded']) {
				const activity = await build(route);
				const send = route === 'direct' ? () => post(actor, activity) : async () => post(relay, await kit.ldSign(actor, activity));
				const { worker } = await kit.received(send, activity.id);
				const result = worker?.result ?? worker?.reason ?? null;
				views[route] = { result, ...await observe(activity, result) };
			}
			return views;
		},
		/** The row of the note stored for `uri`; a note is stored after its accepted activity has settled. */
		async storedNote(uri, result) {
			const read = () => ctx.sql('SELECT id, visibility, "visibleUserIds", "fileIds" FROM note WHERE uri = $1', [uri]);
			const [row] = (result === 'ok' ? await kit.until(read, rows => rows.length > 0) : await read()) ?? [];
			return row ?? null;
		},
		/** An Update of the registered actor's own Person. `featuredIsIri` declares `featured` as an IRI in the context, as Mastodon does. */
		personUpdate(actor, key, fields = {}, { featuredIsIri = false } = {}) {
			const inbox = `${ctx.loopback.origin}${acceptPath}`;
			return {
				'@context': [AS, 'https://w3id.org/security/v1', {
					toot: 'http://joinmastodon.org/ns#', featured: featuredIsIri ? { '@id': 'toot:featured', '@type': '@id' } : 'toot:featured',
					schema: 'http://schema.org#', PropertyValue: 'schema:PropertyValue', value: 'schema:value',
				}],
				id: `https://${hostOf(actor)}/activities/wm-dout-${key}`, type: 'Update', actor: actor.uri,
				object: { id: actor.uri, type: 'Person', preferredUsername: new URL(actor.uri).pathname.split('/').pop(), inbox, endpoints: { sharedInbox: inbox }, ...fields },
			};
		},
		/** Removes waiting, paused and delayed jobs of `queue` for which `predicate(job)` holds. */
		async removeWhere(queue, predicate) {
			const jobs = (await queue.getJobs(['delayed', 'waiting', 'paused'], 0, -1, true)).filter(job => job && predicate(job));
			await ctx.jobs.remove(jobs.map(job => ({ queue, id: String(job.id) })));
		},
		/**
		 * Promotes a job waiting for a retry until its attempts run out. Returns
		 * attemptsMade after each failed attempt and whether the job is gone then.
		 */
		async exhaustRetries(queue, { id, attemptsMade }) {
			const attempts = [attemptsMade];
			for (let promoted = 0; promoted < 8; promoted++) {
				const job = await queue.getJob(id);
				if (!job || (await job.getState()) !== 'delayed') break;
				const before = attempts.at(-1);
				await job.promote();
				const next = await ctx.eventually(async () => {
					const current = await queue.getJob(id);
					if (!current) return null;
					assert.ok((await current.getState()) === 'delayed' && current.attemptsMade > before);
					return current.attemptsMade;
				}, 'next failed attempt', 15000).catch(() => undefined);
				if (next == null) break;
				attempts.push(next);
			}
			return { attempts, removed: (await queue.getJob(id)) == null };
		},
		/** State a scenario of this domain must not leave behind. */
		async leftovers() {
			const delayedJobs = {};
			for (const name of Object.keys(noDelayedJobs)) {
				delayedJobs[name] = (await ctx.queues[name].getDelayed()).filter(job => job && JSON.stringify(job.data).includes(marker)).length;
			}
			return {
				followings: await count('following WHERE "followerId" = ANY($1) OR "followeeId" = ANY($1)', [remoteIds]),
				followRequests: await count('follow_request WHERE "followerId" = ANY($1) OR "followeeId" = ANY($1)', [remoteIds]),
				cachedRemoteFiles: await count('drive_file WHERE "userId" = ANY($1) AND NOT "isLink"', [remoteIds]),
				delayedJobs,
			};
		},
	};
	return kit;
}

async function inboxRefusals(ctx, kit) {
	const followee = await ctx.signup('doutfollowee');
	const blocked = await kit.remote('blockedin');
	const relay = await kit.remote('relay');
	const signer = await kit.remote('ldsigner');
	const fromRelay = activity => kit.received(() => post(relay, activity), activity.id);

	const follow = { '@context': AS, id: `https://${hostOf(blocked)}/follows/wm-dout`, type: 'Follow', actor: blocked.uri, object: `${ctx.f.base}/users/${followee.id}` };
	const blockedFollow = await kit.blocking([hostOf(blocked)], () => kit.received(() => post(blocked, follow), follow.id));
	const followRows = {
		followings: await kit.count('following WHERE "followerId" = $1', [blocked.id]),
		followRequests: await kit.count('follow_request WHERE "followerId" = $1', [blocked.id]),
		followNotifications: await kit.count('notification WHERE "notifieeId" = $1 AND "notifierId" = $2', [followee.id, blocked.id]),
	};

	// The relay signs the HTTP request; the activities name the LD signer as their actor.
	const ldSigned = await kit.ldSign(signer, removal(signer, 'ld-forwarded'));
	const ldSignedBlocked = await kit.ldSign(signer, removal(signer, 'ld-forwarded-blocked'));
	const otherType = removal(signer, 'ld-other-type', {
		signature: { type: 'EcdsaSecp256k1Signature2019', creator: signer.keyId, created: '2024-01-02T03:04:05Z', signatureValue: Buffer.from('wm dout').toString('base64') },
	});
	return {
		blockedFollow: { ...blockedFollow, ...followRows },
		activityIdOnAnotherHost: await fromRelay(removal(relay, 'elsewhere', { id: 'https://wm-dout-elsewhere.example.invalid/activities/elsewhere' })),
		forwardedWithoutLdSignature: await fromRelay(removal(signer, 'forwarded-unsigned')),
		forwardedLdSigned: await fromRelay(ldSigned),
		forwardedLdSignedFromBlockedHost: await kit.blocking([hostOf(signer)], () => fromRelay(ldSignedBlocked)),
		forwardedOtherLdSignatureType: await fromRelay(otherType),
	};
}

async function unknownActors(ctx, kit) {
	const origin = ctx.loopback.origin;
	const closed = await kit.closedOrigin();
	// One key signs for every actor: none of them is known, so the key is never checked against a stored one.
	const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
	ctx.loopback.route('GET', '/wm-dout/users/wmdoutgone', { status: 410, type: 'text/plain', body: 'wm dout gone' });
	ctx.loopback.route('GET', '/wm-dout/users/wmdoutbroken', { status: 500, type: 'text/plain', body: 'wm dout broken' });
	const keylessUri = `${origin}/wm-dout/users/wmdoutkeyless`;
	ctx.loopback.route('GET', '/wm-dout/users/wmdoutkeyless', {
		type: 'application/activity+json',
		body: {
			'@context': [AS, 'https://w3id.org/security/v1'], id: keylessUri, type: 'Person', preferredUsername: 'wmdoutkeyless', name: 'wm dout keyless',
			inbox: `${origin}${acceptPath}`, endpoints: { sharedInbox: `${origin}${acceptPath}` },
		},
	});
	const mark = ctx.loopback.requests.length;
	const from = async (username, actorOrigin, options) => {
		const uri = `${actorOrigin}/wm-dout/users/${username}`;
		const activity = {
			'@context': AS, id: `${actorOrigin}/wm-dout/activities/${username}`, type: 'Delete', actor: uri,
			object: { type: 'Tombstone', id: `${actorOrigin}/wm-dout/notes/none` },
		};
		const result = await kit.received(() => kit.sendSigned(activity, { keyId: `${uri}#main-key`, privateKey, algorithm: 'rsa-sha256' }), activity.id, options);
		const users = await ctx.sql('SELECT id, username, host FROM "user" WHERE uri = $1', [uri]);
		for (const user of users) ctx.alias(user.id, `u:wm:dout-${username}`);
		return { ...result, users, publicKeys: await kit.count('user_publickey WHERE "userId" = ANY($1)', [users.map(user => user.id)]) };
	};
	const results = {
		gone: await from('wmdoutgone', origin),
		// The failed attempt waits for a retry: admin/queue/inbox-delayed counts it until it is removed.
		failing: await from('wmdoutbroken', origin, { whileDelayed: () => kit.delayedAt('inbox') }),
		unreachable: await from('wmdoutclosed', closed),
		withoutPublicKey: await from('wmdoutkeyless', origin),
	};
	return {
		...results,
		inboxDelayedAfterRemoval: await kit.delayedAt('inbox'),
		requests: ctx.loopback.requests.slice(mark).filter(entry => entry.path.startsWith('/wm-dout/users/'))
			.map(entry => ({ method: entry.method, path: entry.path, status: entry.status, accept: entry.headers.accept ?? null })),
	};
}

async function failingInboxes(ctx, kit) {
	const sender = await ctx.signup('doutsender');
	const inboxPath = '/wm-dout/inbox/failing';
	const target = await kit.remote('failing', { inboxPath });
	const results = {};
	await kit.preservingLoopbackInstance(async () => {
		for (const status of [404, 410, 500]) {
			// A later route wins; removing it leaves the path unrouted (404).
			const restore = ctx.loopback.route('POST', inboxPath, { status, type: 'text/plain', body: `wm dout ${status}` });
			const mark = ctx.loopback.requests.length;
			try {
				// A specified note to one remote user is delivered to that user's inbox only.
				const delivery = await kit.delivered(sender.id,
					() => kit.createNote(sender, { text: `wm dout failing ${status}`, visibility: 'specified', visibleUserIds: [target.id] }, `failing-${status}`),
					{ whileDelayed: () => kit.delayedAt('deliver') });
				results[status] = {
					...delivery,
					requests: ctx.loopback.requests.slice(mark).filter(entry => entry.path === inboxPath).map(entry => entry.status),
					// The instance row is updated after the job has settled, without being awaited.
					instance: await kit.until(() => kit.instanceState(ctx.loopback.host), row => row?.latestStatus === status),
				};
			} finally {
				restore();
			}
		}
	});
	return { ...results, deliverDelayedAfterRemoval: await kit.delayedAt('deliver') };
}

async function blockedHostPorts(ctx, kit) {
	const sender = await ctx.signup('doutportsender');
	const target = await kit.remote('porttarget');
	// A peer served from the loopback server: its keyId has the loopback hostname without the port.
	const peer = await kit.remote('port', { host: '127.0.0.1', uri: `${ctx.loopback.origin}/wm-dout/users/wmdoutport` });
	const attempt = async key => {
		const mark = ctx.loopback.requests.length;
		const delivery = await kit.delivered(sender.id,
			() => kit.createNote(sender, { text: `wm dout port ${key}`, visibility: 'specified', visibleUserIds: [target.id] }, `port-${key}`));
		const accepted = ctx.loopback.requests.slice(mark).filter(entry => entry.path === acceptPath).length;
		const activity = {
			'@context': AS, id: `${ctx.loopback.origin}/wm-dout/activities/port-${key}`, type: 'Delete', actor: peer.uri,
			object: { type: 'Tombstone', id: `${ctx.loopback.origin}/wm-dout/notes/none` },
		};
		return { delivery: { ...delivery, accepted }, inbox: await kit.received(() => post(peer, activity), activity.id) };
	};
	return kit.preservingLoopbackInstance(async () => ({
		hostname: await kit.blocking(['127.0.0.1'], () => attempt('hostname')),
		hostWithPort: await kit.blocking([ctx.loopback.host], () => attempt('host-port')),
	}));
}

async function blockedRenote(ctx, kit) {
	const renoter = await ctx.signup('doutrenoter');
	// The author's inbox is on its own host, which is blocked below; no request leaves the fixture.
	const author = await kit.remote('blockedauthor', { inboxPath: null });
	const host = hostOf(author);
	const noteUri = `https://${host}/notes/wm-dout-blocked`;
	const create = {
		'@context': AS, id: `https://${host}/activities/create-wm-dout-blocked`, type: 'Create', actor: author.uri,
		object: { id: noteUri, type: 'Note', attributedTo: author.uri, to: [PUBLIC], cc: [], content: '<p>wm dout blocked author</p>', published: new Date(Date.now() - 5).toISOString(), attachment: [], tag: [] },
	};
	await kit.received(() => post(author, create), create.id);
	// Create does not wait for the note to be stored.
	const [note] = await kit.until(() => ctx.sql('SELECT id FROM note WHERE uri = $1', [noteUri]), rows => rows.length > 0) ?? [];
	assert.ok(note, 'the remote note is stored before its host is blocked');
	ctx.alias(note.id, 'n:wm:dout-blocked-author');
	const renote = await kit.blocking([host], () => kit.delivered(renoter.id, () => kit.createNote(renoter, { renoteId: note.id }, 'blocked-renote')));
	return { renote, renotes: await kit.count('note WHERE "renoteId" = $1 AND "userId" = $2', [note.id, renoter.id]) };
}

/** Every audience of a note and of a renote, received directly and forwarded; and other names of the public collection. */
async function forwardedAudiences(ctx, kit) {
	const mentioned = await ctx.signup('doutmentioned');
	const addressed = await ctx.signup('doutaddressed');
	const author = await ctx.signup('doutrenoted');
	const relay = await kit.remote('audiencerelay');
	const actor = await kit.remote('audiencesigner');
	const followers = `${actor.uri}/followers`;
	const userUri = user => `${ctx.f.base}/users/${user.id}`;
	const { body: { createdNote } } = await kit.createNote(author, { text: 'wm dout renoted' }, 'renoted');

	const audiences = {
		public: { to: [PUBLIC], cc: [] },
		publicMentioning: { to: [PUBLIC], cc: [followers, userUri(mentioned)] },
		publicAndUser: { to: [userUri(addressed), PUBLIC], cc: [followers] },
		home: { to: [followers], cc: [PUBLIC] },
		homeMentioning: { to: [followers], cc: [PUBLIC, userUri(mentioned)] },
		homeToUser: { to: [userUri(addressed)], cc: [PUBLIC] },
		followers: { to: [followers], cc: [] },
		followersMentioning: { to: [followers], cc: [userUri(mentioned)] },
		user: { to: [userUri(addressed)], cc: [] },
		twoUsers: { to: [userUri(addressed), userUri(mentioned)], cc: [] },
		nobody: { to: [], cc: [] },
	};
	const announce = (key, audience) => ({
		'@context': AS, id: `https://${hostOf(actor)}/renotes/wm-dout-${key}`, type: 'Announce', actor: actor.uri,
		published: new Date(Date.now() - 5).toISOString(), ...audience, object: `${ctx.f.base}/notes/${createdNote.id}`,
	});
	const audienceOf = uri => async (activity, result) => {
		const row = await kit.storedNote(uri(activity), result);
		return { visibility: row?.visibility ?? null, visibleUserIds: row?.visibleUserIds ?? null };
	};
	const ofNote = audienceOf(activity => activity.object.id);
	const results = { note: {}, renote: {}, namedAs: {} };
	for (const [key, audience] of Object.entries(audiences)) {
		results.note[key] = await kit.onBothRoutes({ actor, relay }, route => creation(actor, `${key}-${route}`, audience), ofNote);
		results.renote[key] = await kit.onBothRoutes({ actor, relay }, route => announce(`${key}-${route}`, audience), audienceOf(activity => activity.id));
	}
	for (const [index, name] of ['as:Public', 'as#Public', 'Public'].entries()) {
		const activity = creation(actor, `named-${index}`, { to: [name] });
		const { worker } = await kit.received(() => post(actor, activity), activity.id);
		results.namedAs[name] = { result: worker?.result ?? null, ...await ofNote(activity, worker?.result) };
	}
	return results;
}

/**
 * Attachments, poll choices and profile fields by their number: compaction
 * replaces an array of one element by the element.
 */
async function forwardedArrays(ctx, kit) {
	const relay = await kit.remote('arrayrelay');
	const actor = await kit.remote('arraysigner');
	const both = (build, observe) => kit.onBothRoutes({ actor, relay }, build, observe);
	const numbered = (count, item) => Array.from({ length: count }, (_, index) => item(index + 1));
	for (const n of [1, 2]) ctx.loopback.route('GET', `/wm-dout/files/${n}.png`, { type: 'image/png', body: ctx.uniquePng(`wm dout file ${n}`) });
	const attachments = count => numbered(count, n => ({ type: 'Document', mediaType: 'image/png', url: `${ctx.loopback.origin}/wm-dout/files/${n}.png`, name: null }));
	const choices = (count, votes) => numbered(count, n => ({ type: 'Note', name: `wm dout choice ${n}`, replies: { type: 'Collection', totalItems: votes * n } }));
	const pollOf = async uri => (await ctx.sql('SELECT p.choices, p.votes, p.multiple FROM poll p JOIN note n ON n.id = p."noteId" WHERE n.uri = $1', [uri]))[0] ?? null;

	const results = { noteAttachments: {}, pollChoices: {}, pollUpdates: {}, profileFields: {} };
	try {
		// Stored as links, so that no remote file is left.
		await ctx.withMeta({ cacheRemoteFiles: false }, async () => {
			for (const count of [0, 1, 2]) {
				results.noteAttachments[count] = await both(route => creation(actor, `files-${count}-${route}`, { attachment: attachments(count) }), async (activity, result) => {
					const row = await kit.storedNote(activity.object.id, result);
					return { files: row?.fileIds.length ?? null };
				});
			}
		});
	} finally {
		await kit.must('admin/delete-all-files-of-a-user', { userId: actor.id }, ctx.seed.users.admin);
	}
	for (const key of ['oneOf', 'anyOf']) {
		for (const count of [1, 2]) {
			const question = route => creation(actor, `${key}-${count}-${route}`, { type: 'Question', [key]: choices(count, 0) });
			results.pollChoices[`${key} ${count}`] = await both(question, async (activity, result) => {
				const row = await kit.storedNote(activity.object.id, result);
				return { stored: row != null, poll: row && await pollOf(activity.object.id) };
			});
			results.pollUpdates[`${key} ${count}`] = await both(async route => {
				const create = question(`updated-${route}`);
				await kit.received(() => post(actor, create), create.id);
				assert.ok(await kit.storedNote(create.object.id, 'ok'), 'the poll is stored before it is updated');
				return { '@context': AS, id: `${create.object.id}/update`, type: 'Update', actor: actor.uri, object: { ...create.object, [key]: choices(count, 3) } };
			}, async activity => ({ votes: (await pollOf(activity.object.id))?.votes ?? null }));
		}
	}
	// A dropped update leaves the fields of the update before it.
	for (const count of [2, 1, 0]) {
		results.profileFields[count] = await both(route => kit.personUpdate(actor, `fields-${count}-${route}`, {
			attachment: numbered(count, n => ({ type: 'PropertyValue', name: `wm dout ${route} ${n} of ${count}`, value: `value ${n}` })),
		}), async () => ({ fields: (await ctx.sql('SELECT fields FROM user_profile WHERE "userId" = $1', [actor.id]))[0].fields.map(field => field.name) }));
	}
	return results;
}

/**
 * The featured collection of an updated actor, given as a URL or as an object.
 * Compaction replaces the URL by an object when the sender's context declares
 * the term as an IRI. Every update starts from a known collection.
 */
async function forwardedFeatured(ctx, kit) {
	const relay = await kit.remote('featuredrelay');
	const actor = await kit.remote('featuredsigner');
	const path = '/wm-dout/featured/';
	const collection = key => {
		const id = `${ctx.loopback.origin}${path}${key}`;
		const body = { id, type: 'OrderedCollection', totalItems: 0, orderedItems: [] };
		ctx.loopback.route('GET', `${path}${key}`, { type: 'application/activity+json', body: { '@context': AS, ...body } });
		return body;
	};
	const previous = collection('previous').id;
	const cases = {
		url: { featured: key => collection(key).id },
		urlDeclaredAsIri: { iri: true, featured: key => collection(key).id },
		object: { featured: collection },
		null: { featured: () => null },
		missing: {},
	};
	const results = {};
	for (const [key, { featured, iri }] of Object.entries(cases)) {
		let mark;
		results[key] = await kit.onBothRoutes({ actor, relay }, async route => {
			await ctx.sql('UPDATE "user" SET featured = $2 WHERE id = $1', [actor.id, previous]);
			mark = ctx.loopback.requests.length;
			return kit.personUpdate(actor, `featured-${key}-${route}`, featured ? { featured: featured(`${key}-${route}`) } : {}, { featuredIsIri: iri });
		}, async () => ({
			featured: (await ctx.sql('SELECT featured FROM "user" WHERE id = $1', [actor.id]))[0].featured,
			fetched: ctx.loopback.requests.slice(mark).filter(entry => entry.path.startsWith(path)).map(entry => entry.path),
		}));
	}
	return results;
}

async function webhookFailures(ctx, kit) {
	const owner = await ctx.signup('douthookowner');
	const origin = ctx.loopback.origin;
	const closed = await kit.closedOrigin();
	const paths = { failing: '/wm-dout/hook/500', missing: '/wm-dout/hook/404' };
	ctx.loopback.route('POST', paths.failing, { status: 500, type: 'text/plain', body: 'wm dout hook 500' });
	ctx.loopback.route('POST', paths.missing, { status: 404, type: 'text/plain', body: 'wm dout hook 404' });
	const urls = { failing: `${origin}${paths.failing}`, missing: `${origin}${paths.missing}`, unreachable: `${closed}/wm-dout/hook/closed` };
	const mark = ctx.loopback.requests.length;
	const hooks = {};
	const queue = ctx.queues.webhookDeliver;
	try {
		for (const [key, url] of Object.entries(urls)) {
			// The webhookCreated event reaches the process through Redis; the call's idle wait covers it.
			const hook = await kit.must('i/webhooks/create', { name: `wm dout hook ${key}`, url, secret: `wm-dout-hook-${key}`, on: ['note'] }, owner);
			hooks[key] = ctx.alias(hook.id, `wh:wm:dout-${key}`);
		}
		const keyOf = job => Object.keys(hooks).find(key => hooks[key] === job.data?.webhookId) ?? null;
		const jobs = await ctx.jobs.capture(queue, () => kit.createNote(owner, { text: 'wm dout hook note' }, 'hook'), { match: job => job.data?.userId === owner.id, count: 3 });
		const stored = {};
		for (const job of jobs) {
			const { opts } = await queue.getJob(job.id);
			stored[keyOf(job)] = { attempts: opts.attempts, backoff: opts.backoff ?? null, removeOnComplete: opts.removeOnComplete ?? null, removeOnFail: opts.removeOnFail ?? null };
		}
		const settled = await ctx.jobs.release(queue, jobs, { timeout: 30000 });
		const first = Object.fromEntries(settled.map(job => [keyOf(job), settledView(job)]));
		// The failing receiver gets every attempt at once instead of after each backoff.
		const failing = settled.find(job => keyOf(job) === 'failing');
		const retries = failing?.status === 'delayed' ? await kit.exhaustRetries(queue, failing) : null;
		const latestStatus = async key => (await ctx.sql('SELECT "latestStatus" FROM webhook WHERE id = $1', [hooks[key]]))[0]?.latestStatus ?? null;
		// The webhook row is updated after the response, without being awaited; a refused connection is stored as 1.
		const expected = { failing: 500, missing: 404, unreachable: 1 };
		const rows = {};
		for (const key of Object.keys(hooks)) rows[key] = { latestStatus: await kit.until(() => latestStatus(key), value => value === expected[key]) };
		return {
			jobs: jobs.length,
			stored,
			first,
			retries,
			rows,
			active: (await ctx.sql('SELECT active FROM webhook WHERE id = ANY($1)', [Object.values(hooks)])).map(row => row.active),
			requests: Object.fromEntries(Object.entries(paths).map(([key, path]) => [key, ctx.loopback.requests.slice(mark).filter(entry => entry.path === path).length])),
		};
	} finally {
		await kit.removeWhere(queue, job => job.data?.userId === owner.id);
		await ctx.jobs.release(queue, []);
		for (const webhookId of Object.values(hooks)) await ctx.call('i/webhooks/delete', { webhookId }, owner);
	}
}

export default {
	name: 'delivery-outcomes',
	scenarios(ctx) {
		const kit = outcomeKit(ctx);
		const scenario = (name, run) => ({
			name,
			run: async () => {
				const observation = await run(ctx, kit);
				assert.deepEqual(await kit.leftovers(), { followings: 0, followRequests: 0, cachedRemoteFiles: 0, delayedJobs: noDelayedJobs }, `${name}: leftovers would change later scenarios`);
				return observation;
			},
		});
		return [
			scenario('inbox refuses blocked hosts, signers on another host and unverifiable forwards', inboxRefusals),
			scenario('inbox outcomes for unknown actors that fail, are unreachable or have no key', unknownActors),
			scenario('deliveries to inboxes answering 404, 410 and 500', failingInboxes),
			scenario('blockedHosts matches deliveries with the port and inbox keyIds without it', blockedHostPorts),
			scenario('a renote of a note from a blocked host is not delivered', blockedRenote),
			scenario('audiences of notes and renotes received directly and forwarded with an LD signature', forwardedAudiences),
			scenario('attachments, poll choices and profile fields received directly and forwarded with an LD signature', forwardedArrays),
			scenario('the featured collection of an actor updated directly and forwarded with an LD signature', forwardedFeatured),
			scenario('webhook deliveries to failing and unreachable receivers', webhookFailures),
		];
	},
};
