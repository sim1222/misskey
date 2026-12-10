import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import http from 'node:http';
import { eventually, requireBackend } from './harness.mjs';

/**
 * Registers a previously discovered remote ActivityPub actor in the fixture and
 * returns a client that posts activities signed with its key. Public-key
 * resolution never leaves the fixture, so no external fetch is attempted.
 */
// `inboxUrl` points the actor's inbox and shared inbox at another server (e.g. a loopback peer that records
// deliveries); `uri` overrides the actor id for peers that serve the actor document themselves.
export async function remoteActor(f, { id, instanceId, username, host, template, inbox, path = username, inboxUrl, uri: actorUri }) {
	const signature = requireBackend('@peertube/http-signature');
	const uri = actorUri ?? `https://${host}/users/${path}`;
	const keyId = `${uri}#main-key`;
	const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
	const { rows: [row] } = await f.db.query('SELECT to_jsonb(u) AS value FROM "user" u WHERE id=$1', [template]);
	const actor = { ...row.value, id, username, usernameLower: username.toLowerCase(), host, uri, inbox: inboxUrl ?? `https://${host}/inbox`, sharedInbox: inboxUrl ?? `https://${host}/inbox`, token: null, lastFetchedAt: new Date().toISOString(), followersCount: 0, followingCount: 0, notesCount: 0, isAdmin: false, isModerator: false };
	await f.db.query('INSERT INTO "user" SELECT * FROM jsonb_populate_record(NULL::"user", $1::jsonb)', [JSON.stringify(actor)]);
	const { rows: [profile] } = await f.db.query('SELECT to_jsonb(p) AS value FROM user_profile p WHERE "userId"=$1', [template]);
	await f.db.query('INSERT INTO user_profile SELECT * FROM jsonb_populate_record(NULL::user_profile, $1::jsonb)', [JSON.stringify({ ...profile.value, userId: id, password: null })]);
	await f.db.query('INSERT INTO user_publickey ("userId", "keyId", "keyPem") VALUES ($1,$2,$3)', [id, keyId, publicKey]);
	await f.db.query('INSERT INTO instance (id,host,"caughtAt","lastCommunicatedAt","infoUpdatedAt") SELECT $1, $2::varchar, now(), now(), now() WHERE NOT EXISTS (SELECT 1 FROM instance WHERE host = $2::varchar)', [instanceId, host]);

	/**
	 * Posts a signed activity; accepted ones are awaited until the inbox worker and its writes have finished.
	 * With `wait: false` only the HTTP status is awaited (e.g. while the inbox queue is paused to capture the job).
	 */
	// `queue` waits on another inbox queue than the one given at registration (e.g. after that one was closed).
	async function post(activity, { expected = 202, tamper = false, signingKey = privateKey, name = activity.type, queue = inbox, wait = true } = {}) {
		const awaitWorker = wait && expected === 202;
		let completed;
		let timer;
		let processed = null;
		if (awaitWorker) {
			// Bull's queue.once('global:completed') starts the Redis SUBSCRIBE asynchronously and discards the promise;
			// wait for it to finish before POSTing so a fast worker cannot publish before this client subscribes.
			await queue.isReady();
			await queue._registerEvent('global:completed');
			await queue.registeredEvents?.completed;
			processed = new Promise((done, reject) => {
				completed = (_id, result) => { clearTimeout(timer); done(JSON.parse(result)); };
				queue.once('global:completed', completed);
				timer = setTimeout(() => { queue.off('global:completed', completed); reject(new Error(`Inbox worker timeout: ${name}`)); }, 15000);
			});
		}
		const body = JSON.stringify(activity);
		const headers = { host: new URL(f.base).host, date: new Date().toUTCString(), digest: `SHA-256=${createHash('sha256').update(body).digest('base64')}`, 'content-type': 'application/activity+json' };
		const status = await new Promise((done, reject) => {
			const request = http.request(`${f.base}/inbox`, { method: 'POST', headers }, response => {
				response.resume(); response.on('end', () => done(response.statusCode));
			});
			request.on('error', reject);
			request.setTimeout(10000, () => request.destroy(new Error('Signed inbox request timed out')));
			signature.sign(request, { key: signingKey, keyId, headers: ['(request-target)', 'host', 'date', 'digest'] });
			if (tamper) request.setHeader('host', 'tampered.invalid');
			request.end(body);
		});
		if (status !== expected) { clearTimeout(timer); if (completed) queue.off('global:completed', completed); }
		assert.equal(status, expected, name);
		const workerResult = processed ? await processed : null;
		if (awaitWorker) await eventually(async () => {
			assert.equal(await queue.getWaitingCount(), 0);
			assert.equal(await queue.getActiveCount(), 0);
			assert.equal(await queue.getDelayedCount(), 0, 'Inbox processing failed and scheduled a retry');
		}, `inbox processed: ${name}`);
		// The worker can report completion before the writes it started have finished.
		if (awaitWorker) await f.idle();
		return { status, workerResult };
	}
	return { id, uri, keyId, privateKey, post };
}

/**
 * The Bull key prefix of a fixture application's queues: `prefix` when given,
 * else the application's Redis prefix (`f.redisPrefix`, or `f.name` for
 * fixtures that do not report one) followed by `:queue`, as the application builds it.
 */
export function fixtureQueuePrefix(f, { prefix } = {}) {
	if (prefix === undefined) return `${f.redisPrefix ?? f.name}:queue`;
	assert.ok(typeof prefix === 'string' && prefix.length > 0, 'A queue prefix must be a non-empty string');
	return prefix;
}

/**
 * Bull queues of the fixture application, for waiting on inbox processing and
 * reading deliveries. `prefix` replaces the Bull key prefix (fixtureQueuePrefix).
 */
export function fixtureQueues(f, names, { prefix } = {}) {
	const Bull = requireBackend('bull');
	const queuePrefix = fixtureQueuePrefix(f, { prefix });
	return names.map(name => new Bull(name, { prefix: queuePrefix, redis: { host: '127.0.0.1', port: Number(process.env.REGRESSION_REDIS_PORT ?? 56318) } }));
}
