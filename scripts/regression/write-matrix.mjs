import assert from 'node:assert/strict';
import { access, cp, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { eventually, fixture, root } from './harness.mjs';
import { Observations, errorBody, verifyBaseline } from './observations.mjs';
import { coverage } from './coverage.mjs';
import { embeddedAids } from './aid.mjs';
import { seedReadFixture } from './read-seed.mjs';
import { fixtureQueues } from './remote-actor.mjs';
import { startLoopback } from './loopback-server.mjs';
import { startSmtpSink } from './smtp-sink.mjs';
import { createTlsFixture } from './tls-fixture.mjs';
import { withTextChunk } from './png-text.mjs';
import * as queueTools from './queue-tools.mjs';
import domains from './write-domains/index.mjs';

/**
 * Write-path matrix: on top of the read matrix's base seed, each domain in
 * write-domains/ runs scenarios that change state (endpoints, queue
 * processors, outbound HTTP and mail) and returns an observation of what
 * changed. Observations are compared with write-matrix-baseline.json.
 */
const phases = ['normal', 'late', 'last'];
const queueNames = ['deliver', 'inbox', 'db', 'objectStorage', 'system', 'endedPollNotification', 'webhookDeliver'];
const password = 'write-pass-24';
const baseline = resolve(root, 'scripts/regression/write-matrix-baseline.json');

const sortedErrors = errors => errors.map(error => JSON.stringify(error)).sort().map(error => JSON.parse(error));

// Queue keys whose existence depends on the moment of the scan: the lists of
// jobs in flight, and the keys Bull's timers set with a short expiry.
const transientQueueKeys = new Set(['active', 'wait', 'stalled', 'stalled-check', 'limiter']);
const maskSegment = segment => /^\d+$/.test(segment) ? '<n>'
	: /^([0-9a-z]{10}|[0-9a-f]{16,}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(segment) ? '<id>'
	: segment;

/**
 * The structure of a Redis key (without the fixture prefix), with job ids,
 * counters and AIDs replaced by placeholders; null for a key that exists only
 * for a moment.
 */
function keyShape(key) {
	const [head, ...rest] = key.split(':');
	if (head === 'queue') {
		const [name, ...parts] = rest;
		if (transientQueueKeys.has(parts.join(':')) || parts.at(-1) === 'lock') return null;
		return ['queue', name, ...parts.map(maskSegment)].join(':');
	}
	// ratelimiter: limit:<actor>:<limit key>[:min]. Each key expires with its own
	// window after the last call (seconds for :min), so the limit key is folded.
	if (head === 'limit') {
		if (rest.at(-1) === 'min') return null;
		const actor = rest[0]?.startsWith('ip-') ? 'ip-<hash>' : maskSegment(rest[0] ?? '');
		return ['limit', actor, ...(rest.length > 1 ? ['<key>'] : [])].join(':');
	}
	// TypeORM's query result cache: a named cache id is kept; an unlabelled query
	// cached by its SQL text embeds parameters (dates, ids) and expires on its own TTL.
	if (head === 'query') return key.includes(' -- PARAMETERS: ') ? null : key;
	// redis-lock keys exist only while a lock is held.
	if (head.startsWith('lock.')) return null;
	return key.replace(/https?:\/\/\S*/g, '<url>').split(':').map(maskSegment).join(':');
}

/** A member of a Bull repeat zset (name:jobId:endDate:tz:cron) with timestamps and hashes masked. */
const repeatMemberShape = member => member.split(':')
	.map(segment => /^\d{10,}$/.test(segment) ? '<n>' : /^[0-9a-f]{16,}$/.test(segment) ? '<id>' : segment)
	.join(':');

/** The shapes of the fixture's Redis keys and of the system queue's repeat entries, sorted and unique; no counts or TTLs. */
async function redisShapes(f) {
	const prefix = f.redisPrefix ?? f.name;
	const keys = new Set();
	let cursor = '0';
	do {
		const [next, found] = await f.redis.scan(cursor, 'MATCH', `${prefix}:*`, 'COUNT', 100);
		cursor = next;
		for (const key of found) keys.add(key.slice(prefix.length + 1));
	} while (cursor !== '0');
	const members = await f.redis.zrange(`${prefix}:queue:system:repeat`, 0, -1);
	const shapes = values => [...new Set(values.filter(value => value !== null))].sort();
	return { keyShapes: shapes([...keys].map(keyShape)), systemRepeatMemberShapes: shapes(members.map(repeatMemberShape)) };
}

async function main() {
	const started = Date.now();
	// A throw-away CA the application trusts, for SMTP servers that offer TLS.
	// NODE_EXTRA_CA_CERTS is read only when a process starts, and fixture()
	// passes this process's environment to the application.
	const tls = await createTlsFixture();
	const previousExtraCa = process.env.NODE_EXTRA_CA_CERTS;
	process.env.NODE_EXTRA_CA_CERTS = tls.caPath;
	const untrustTestCa = async () => {
		if (previousExtraCa === undefined) delete process.env.NODE_EXTRA_CA_CERTS;
		else process.env.NODE_EXTRA_CA_CERTS = previousExtraCa;
		await tls.cleanup();
	};
	let f;
	try {
		f = await fixture({ output: 'write-matrix' });
	} catch (error) {
		await untrustTestCa();
		throw error;
	}
	const o = new Observations(f.base);
	const queueList = fixtureQueues(f, queueNames);
	const queues = Object.fromEntries(queueNames.map((name, index) => [name, queueList[index]]));
	let loopback;
	let smtp;
	const sinks = [];
	// Applications started for one domain: { label, fixture }, stopped at the end.
	const dedicated = [];
	let completed = false;
	try {
		loopback = await startLoopback({ avoid: [f.base] });
		smtp = await startSmtpSink();
		// The origin first: aliases are replaced inside strings in insertion order.
		o.alias(loopback.origin, 'loopback');
		o.alias(loopback.host, 'loopback-host');
		for (const queue of queueList) await queueTools.track(queue);

		const seed = await seedReadFixture(f, o);
		// Notification, unread and antenna checks run on 2-second timers after writes.
		await delay(2500);
		await f.idle();

		const endpoints = new Map();
		const call = async (endpoint, params = {}, user, { headers = {}, raw = false } = {}) => {
			const multipart = params instanceof FormData;
			if (multipart && user) params.set('i', user.token);
			const response = await fetch(`${f.base}/api/${endpoint}`, {
				method: 'POST',
				headers: multipart ? headers : { 'content-type': 'application/json', ...headers },
				body: multipart ? params : JSON.stringify({ ...params, ...(user ? { i: user.token } : {}) }),
				signal: AbortSignal.timeout(15000),
			});
			const text = await response.text();
			await f.idle();
			endpoints.set(endpoint, [...new Set([...(endpoints.get(endpoint) ?? []), response.status])].sort());
			if (raw) return { status: response.status, headers: Object.fromEntries(response.headers), body: text };
			let body;
			try { body = text ? JSON.parse(text) : null; } catch { body = text; }
			return { status: response.status, body };
		};
		const sql = async (text, params) => (await f.db.query(text, params)).rows;
		const alias = (value, label) => {
			if (value != null && !o.aliases.has(value)) o.alias(value, label);
			return value;
		};
		const signup = async name => {
			assert.match(name, /^[a-z0-9_]{1,18}$/, `signup name ${name}`);
			const { status, body } = await call('signup', { username: `wm${name}`, password });
			assert.equal(status, 200, `signup wm${name}: ${JSON.stringify(body).slice(0, 300)}`);
			o.alias(body.id, `u:wm:${name}`);
			return { ...body, password };
		};
		const png = await readFile(resolve(root, 'packages/backend/test/resources/with-alpha.png'));
		const updateMeta = async values => {
			const { status, body } = await call('admin/update-meta', values, seed.users.admin);
			assert.equal(status, 204, `admin/update-meta: ${JSON.stringify(body).slice(0, 300)}`);
			// The meta cache is reloaded through an event; a read waits for the new values.
			await call('meta', {});
		};
		const runtimeErrors = {
			snapshot: async () => (await f.runtimeErrors()).errors.length,
			since: async mark => (await f.runtimeErrors()).errors.slice(mark),
			waitFor: (mark, count, timeout = 10000) => eventually(async () => {
				const errors = (await f.runtimeErrors()).errors.slice(mark);
				assert.ok(errors.length >= count, `${errors.length} of ${count} runtime errors`);
				return errors;
			}, `${count} runtime errors`, timeout),
		};
		const ctx = {
			f, o, seed, tools: seed.tools, loopback, smtp, queues, password, call, sql, alias, signup, runtimeErrors,
			eventually,
			errorBody: body => errorBody(body, { directory: f.directory }),
			uniquePng: text => withTextChunk(png, text),
			/** Queue helpers whose `settle` defaults to the fixture's idle. */
			jobs: {
				capture: (queue, action, options) => queueTools.capture(queue, action, { settle: f.idle, ...options }),
				release: (queue, jobs, options) => queueTools.release(queue, jobs, { settle: f.idle, ...options }),
				inject: (queue, name, data, options) => queueTools.inject(queue, name, data, { settle: f.idle, ...options }),
				pause: queueTools.pause,
				remove: queueTools.remove,
				drained: queueTools.drained,
			},
			/** PEM key and certificate for 127.0.0.1 issued by the CA the application trusts. */
			tls: { key: tls.keyPem, cert: tls.certPem },
			/** Starts another SMTP sink (see startSmtpSink), closed when the run ends. */
			async smtpSink(options) {
				const sink = await startSmtpSink(options);
				sinks.push(sink);
				return sink;
			},
			/**
			 * Starts another application on its own database, with fixture()
			 * options such as `config` overrides and `tmpDir`, for scenarios that
			 * need a configuration the shared fixture does not have. Its base URL
			 * and host are aliased as `<label>` and `<label>-host`; it is stopped
			 * when the run ends and its coverage is added to this run's.
			 */
			async dedicatedFixture(label, options = {}) {
				assert.match(label, /^[a-z0-9-]+$/, `dedicated fixture label ${label}`);
				assert.ok(!dedicated.some(entry => entry.label === label), `dedicated fixture ${label} started twice`);
				// A fixed port would be the shared fixture's port too.
				assert.ok(!process.env.REGRESSION_APP_PORT, `dedicated fixture ${label} needs a port of its own; unset REGRESSION_APP_PORT`);
				const g = await fixture({ ...options, output: `write-matrix-${label}` });
				dedicated.push({ label, fixture: g });
				// Observations of the temporary directory need the one the application writes to.
				if (g.tmpDir !== null) assert.equal(g.applicationTmpDir, g.tmpDir, `${label} application temporary directory`);
				// Observations replace the shared base URL and the loopback origin inside strings first.
				for (const other of [f.base, loopback.origin]) assert.ok(!g.base.startsWith(other) && !other.startsWith(g.base), `${label} base URL ${g.base} overlaps ${other}`);
				o.alias(g.base, label);
				o.alias(new URL(g.base).host, `${label}-host`);
				return g;
			},
			/** The SMTP settings that send mail to the sink. */
			smtpMeta: { enableEmail: true, email: 'write-matrix@example.invalid', smtpHost: smtp.host, smtpPort: smtp.port, smtpSecure: false, smtpUser: null, smtpPass: null, enableActiveEmailValidation: false },
			/** Applies meta updates as the admin, runs fn, and always restores the previous values. */
			async withMeta(updates, fn) {
				const [{ value: current }] = await sql('SELECT to_jsonb(m) AS value FROM meta m');
				for (const key of Object.keys(updates)) assert.ok(Object.hasOwn(current, key), `withMeta: no meta column ${key}`);
				const previous = Object.fromEntries(Object.keys(updates).map(key => [key, current[key]]));
				await updateMeta(updates);
				try { return await fn(); } finally { await updateMeta(previous); }
			},
		};

		const states = [];
		for (const domain of domains) states.push(await domain.setup?.(ctx));
		const planned = domains.flatMap((domain, index) => domain.scenarios(ctx, states[index]).map(scenario => ({ domain: domain.name, ...scenario })));
		for (const { domain, name, phase = 'normal' } of planned) {
			assert.ok(typeof name === 'string' && name.length, `${domain}: scenario without a name`);
			assert.ok(phases.includes(phase), `${domain} ${name}: unknown phase ${phase}`);
		}
		// Errors raised by the base seed and the domains' setup.
		const setupErrors = await runtimeErrors.since(0);
		o.record('write setup runtime errors', sortedErrors(setupErrors));
		// Ids of this run left inside recorded strings (messages, text bodies) differ on every run.
		const embedded = label => embeddedAids(o.values[label], started, Date.now()).map(id => `${label}: unaliased id ${id} inside a recorded string`);
		const problems = embedded('write setup runtime errors');
		let mark = setupErrors.length;
		let scenarios = 0;
		for (const phase of phases) {
			for (const scenario of planned.filter(planned => (planned.phase ?? 'normal') === phase)) {
				const label = `write ${scenario.domain} ${scenario.name}`;
				let observation;
				try {
					observation = await scenario.run();
				} catch (error) {
					throw new Error(`${label} failed: ${error.message}`, { cause: error });
				}
				await f.idle();
				for (const [name, queue] of Object.entries(queues)) {
					if (!await queue.isPaused()) continue;
					problems.push(`${label}: left the ${name} queue paused`);
					await queue.resume();
				}
				const errors = await runtimeErrors.since(mark);
				mark += errors.length;
				const value = { observation: observation ?? null, runtimeErrors: sortedErrors(errors) };
				for (const id of o.unknownIdentities(value)) problems.push(`${label}: unaliased id ${id}`);
				o.record(label, value);
				problems.push(...embedded(label));
				scenarios++;
			}
		}
		// After every phase, so that no domain has to be the last one to run.
		o.record('write redis key shapes', await redisShapes(f));
		problems.push(...embedded('write redis key shapes'));
		await writeFile(resolve(f.output, 'summary.json'), JSON.stringify({
			domains: domains.map(domain => domain.name),
			scenarios,
			phases: Object.fromEntries(phases.map(phase => [phase, planned.filter(scenario => (scenario.phase ?? 'normal') === phase).length])),
			observations: Object.keys(o.values).length,
			endpoints: Object.fromEntries([...endpoints].sort(([a], [b]) => a.localeCompare(b))),
			loopbackRequests: loopback.requests.length,
			mails: smtp.messages.length,
			problems,
		}, null, 2) + '\n');
		assert.deepEqual(problems, [], 'write matrix problems; see summary.json');
		if (!process.argv.includes('--record')) {
			await access(baseline).catch(() => assert.fail(`No ${baseline}; run with --record and review the candidate`));
		}
		await verifyBaseline(o.values, f.output, baseline);
		completed = true;
		console.log(JSON.stringify({ domains: domains.length, scenarios }));
	} finally {
		try {
			await Promise.allSettled([...queueList.map(queue => queue.close()), loopback?.close(), smtp?.close(), ...sinks.map(sink => sink.close())]);
			await writeFile(resolve(f.output, 'observations.json'), JSON.stringify(o.values, null, 2) + '\n');
		} finally {
			try {
				// Every application is stopped even when another one fails to stop.
				const stops = await Promise.allSettled([...dedicated.map(({ fixture: g }) => g.stop()), f.stop()]);
				const failure = stops.find(result => result.status === 'rejected');
				if (failure) throw failure.reason;
			} finally {
				await untrustTestCa();
			}
		}
		// The applications write their V8 coverage when they exit.
		for (const { label, fixture: g } of dedicated) await cp(resolve(g.output, 'v8'), resolve(f.output, 'v8', label), { recursive: true });
		// Coverage floors belong to the full regression run; this run only adds coverage.
		await coverage(f.output, [f.directory, ...dedicated.map(({ fixture: g }) => g.directory)], false);
	}
	assert.ok(completed);
}

await main();
