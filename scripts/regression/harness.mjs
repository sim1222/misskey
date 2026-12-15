import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { isAbsolute, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../../', import.meta.url));
export const requireBackend = createRequire(resolve(root, 'packages/backend/package.json'));

export function localHost(host) {
	assert.ok(['localhost', '127.0.0.1', '::1'].includes(host), 'Regression services must be on loopback');
	return host;
}

export async function eventually(check, description, timeout = 10000, fatal = () => false) {
	const deadline = Date.now() + timeout;
	let error;
	do {
		if (fatal()) throw new Error(`Aborted: ${description}; application exited`, { cause: error });
		try { return await check(); } catch (e) { error = e; }
		await delay(50);
	} while (Date.now() < deadline);
	throw new Error(`Timed out: ${description}`, { cause: error });
}

// The application writes notifications after the API has responded. Waiting for
// the row keeps the next action from being assigned an earlier notification id.
export async function notified(f, action, { notifieeId, notifierId, type }) {
	const count = async () => (await f.db.query('SELECT count(*)::integer AS n FROM notification WHERE "notifieeId"=$1 AND "notifierId" IS NOT DISTINCT FROM $2 AND type=$3', [notifieeId, notifierId, type])).rows[0].n;
	const before = await count();
	const result = await action();
	await eventually(async () => assert.equal(await count(), before + 1), `${type} notification written`);
	return result;
}

const plannerSetting = /^(enable_[a-z]+|random_page_cost|seq_page_cost|jit|cpu_[a-z_]+_cost)$/;

/** SQL that applies planner (or time zone) settings to a fixture database before the application connects. */
export function databaseSettingStatements(database, settings) {
	assert.match(database, /^regression_[0-9]+_[a-f0-9]+$/, 'Settings only apply to a fixture database');
	return Object.entries(settings).map(([key, value]) => {
		if (key === 'timezone') {
			assert.match(String(value), /^[A-Za-z]+(\/[A-Za-z_]+)*$/, `Unsupported planner setting ${key}=${value}`);
			return `ALTER DATABASE "${database}" SET timezone = '${value}'`;
		}
		assert.ok(plannerSetting.test(key) && /^(on|off|[0-9]+(\.[0-9]+)?)$/.test(String(value)), `Unsupported planner setting ${key}=${value}`);
		return `ALTER DATABASE "${database}" SET ${key} = ${value}`;
	});
}

const configOverrideChecks = new Map([
	['mediaProxy', value => typeof value === 'string'],
	['proxyRemoteFiles', value => typeof value === 'boolean'],
	['maxFileSize', value => Number.isSafeInteger(value) && value > 0],
]);

/**
 * Checks the configuration keys a fixture may override. Keys that point the
 * application elsewhere (url, db, redis, allowedPrivateNetworks) are never allowed.
 * @param {Record<string, unknown>} overrides
 * @returns {Record<string, unknown>} the same overrides
 */
export function validateConfigOverrides(overrides) {
	assert.ok(overrides !== null && typeof overrides === 'object' && Object.getPrototypeOf(overrides) === Object.prototype, 'Configuration overrides must be a plain object');
	for (const [key, value] of Object.entries(overrides)) {
		assert.ok(configOverrideChecks.has(key), `Unsupported configuration override ${key}`);
		assert.ok(configOverrideChecks.get(key)(value), `Unsupported configuration override ${key}=${JSON.stringify(value)}`);
	}
	return overrides;
}

/**
 * Checks a fixture's cluster option: null (one process without daemons) or
 * `{ workers }` with 1 to 8 workers (the primary then runs the daemons).
 * @param {{ workers: number } | null} cluster
 * @returns {{ workers: number } | null} the same value
 */
export function validateCluster(cluster) {
	if (cluster === null) return null;
	assert.ok(typeof cluster === 'object' && Object.getPrototypeOf(cluster) === Object.prototype && Object.keys(cluster).join() === 'workers', 'Cluster option must be null or { workers }');
	assert.ok(Number.isInteger(cluster.workers) && cluster.workers >= 1 && cluster.workers <= 8, `Cluster workers must be an integer from 1 to 8, not ${String(cluster.workers)}`);
	return cluster;
}

const effectiveTimeZone = 'process.stdout.write(String(Intl.DateTimeFormat().resolvedOptions().timeZone))';

/**
 * Checks a fixture's application time zone: null (the application inherits TZ)
 * or a zone name such as `America/St_Johns` that a process started with it as
 * TZ runs in. Node falls back to UTC for an unknown TZ, which would hide the
 * setting. Intl accepts a name in any letter case (`America/ST_JOHNS`), but TZ
 * needs the exact spelling, so a child process started with the name must
 * report the zone Intl resolves it to (aliases such as `US/Eastern` resolve to
 * the same zone in both).
 * @param {string | null} tz
 * @returns {string | null} the same value
 */
export function validateTimeZone(tz) {
	if (tz === null) return null;
	assert.ok(typeof tz === 'string' && /^[A-Z][A-Za-z0-9_+-]*(\/[A-Z][A-Za-z0-9_+-]*)*$/.test(tz), `Unsupported time zone ${JSON.stringify(tz)}`);
	let expected;
	try {
		expected = new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone;
	} catch {
		assert.fail(`Unknown time zone ${tz}`);
	}
	const child = spawnSync(process.execPath, ['-e', effectiveTimeZone], { env: { ...process.env, TZ: tz }, encoding: 'utf8', timeout: 10000 });
	assert.ok(child.status === 0 && child.stdout === expected, `Time zone ${tz} is not the exact name TZ needs: a process started with TZ=${tz} runs in ${JSON.stringify(child.stdout ?? '')}, not ${expected}${child.error ? ` (${child.error.message})` : ''}`);
	return tz;
}

/**
 * Checks a fixture's temporary directory option: null (the application inherits
 * TMPDIR), true (a new directory under the OS temporary directory that stop()
 * removes) or an absolute path that the caller owns and that stop() keeps.
 * @param {true | string | null} tmpDir
 * @returns {true | string | null} the same value
 */
export function validateTmpDir(tmpDir) {
	if (tmpDir === null || tmpDir === true) return tmpDir;
	assert.ok(typeof tmpDir === 'string' && isAbsolute(tmpDir), `tmpDir must be null, true or an absolute path, not ${JSON.stringify(tmpDir)}`);
	return tmpDir;
}

/**
 * Checks a fixture's omitRedisPrefix option. Without a prefix of its own the
 * application's keys go under its host and port, which tell fixtures apart
 * only while each has its own port: a fixed REGRESSION_APP_PORT (any non-empty
 * value) gives every run the same one, so the two are never combined.
 * @param {boolean} omitRedisPrefix
 * @param {string | undefined} fixedPort the value of REGRESSION_APP_PORT
 * @returns {boolean} the same value
 */
export function validateOmitRedisPrefix(omitRedisPrefix, fixedPort) {
	assert.ok(typeof omitRedisPrefix === 'boolean', 'omitRedisPrefix must be a boolean');
	assert.ok(!omitRedisPrefix || !fixedPort, `omitRedisPrefix cannot be used with REGRESSION_APP_PORT=${fixedPort}: fixtures on the same port would share their Redis keys`);
	return omitRedisPrefix;
}

/**
 * The environment variables a fixture sets on its application process: TZ and
 * TMPDIR, each only when given, so the application otherwise inherits them.
 * @param {{ tz?: string | null, tmpDir?: string | null }} settings
 * @returns {Record<string, string>}
 */
export function applicationEnvironment({ tz = null, tmpDir = null } = {}) {
	const environment = {};
	if (tz !== null) environment.TZ = tz;
	if (tmpDir !== null) environment.TMPDIR = tmpDir;
	return environment;
}

/**
 * The application configuration of a fixture database `name` served at `base`.
 * Redis keys go under the fixture name, unless `omitRedisPrefix` leaves the
 * prefix to the application's default (see applicationRedisPrefix).
 */
export function fixtureConfig({ name, base, port, cluster = null, database, redis, overrides = {}, omitRedisPrefix = false }) {
	return {
		url: base, port, id: 'aid', clusterLimit: cluster?.workers ?? 1,
		// Only the loopback fixture servers are allowed as outbound targets.
		allowedPrivateNetworks: ['127.0.0.0/8', '::1/128'],
		db: { host: database.host, port: database.port, user: database.user, pass: database.password, db: name },
		redis: omitRedisPrefix ? { ...redis } : { ...redis, prefix: name },
		...overrides,
	};
}

/**
 * The prefix of every Redis key the application writes, as its loadConfig()
 * derives it: `redis.prefix`, or else the host of `url` including the port.
 * Queues add `:queue` to it.
 * @param {{ url: string, redis: { prefix?: string } }} config
 * @returns {string}
 */
export function applicationRedisPrefix(config) {
	return config.redis.prefix || new URL(config.url).host;
}

/**
 * Deletes the Redis keys `<prefix>:*` with SCAN, never FLUSHDB or FLUSHALL, so
 * other fixtures that share the server keep their keys.
 * @param {{ scan: Function, del: Function }} redis an ioredis client
 * @param {string} prefix
 */
export async function deleteKeysWithPrefix(redis, prefix) {
	assert.ok(typeof prefix === 'string' && prefix.length > 0, 'A Redis key prefix is required');
	let cursor = '0';
	do {
		const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}:*`, 'COUNT', 100);
		cursor = next;
		if (keys.length) await redis.del(...keys);
	} while (cursor !== '0');
}

/**
 * Claims a Redis prefix that is not named after the fixture (one the
 * application derives from its host and port): resolves to `prefix` once a
 * SCAN of `<prefix>:*` to its end finds no key, so the caller may delete the
 * keys under it when it stops. Keys there were left by another run (one killed
 * before it stopped, on a port now reused); the claim then fails, naming a few,
 * and leaves them in place instead of mixing them into this run or deleting them.
 * @param {{ scan: Function }} redis an ioredis client
 * @param {string} prefix
 * @returns {Promise<string>} the same prefix
 */
export async function claimUnusedRedisPrefix(redis, prefix) {
	assert.ok(typeof prefix === 'string' && prefix.length > 0, 'A Redis key prefix is required');
	const found = [];
	let cursor = '0';
	do {
		const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}:*`, 'COUNT', 100);
		cursor = next;
		found.push(...keys);
	} while (cursor !== '0' && found.length === 0);
	assert.ok(found.length === 0, `Redis already holds keys under ${prefix}: (${found.slice(0, 5).join(', ')}${found.length > 5 ? ', ...' : ''}), left by another run; they are kept. Delete them once no fixture serves that port.`);
	return prefix;
}

/**
 * Starts a fixture's application once its database is ready: `prepare()`
 * (migrations and checks), then the caller's `beforeStart(db)` for rows the
 * application must find when it boots, then `launch()`.
 */
export async function startAfterPrepare({ prepare, beforeStart, db, launch }) {
	await prepare();
	if (beforeStart) await beforeStart(db);
	return launch();
}

/**
 * Tears a fixture down: `stopApplication()` first, then the caller's
 * `beforeDrop(db)` to read what the application wrote while exiting, then
 * `release()` (database, Redis keys, files), which also runs when a step throws.
 * @returns {Promise<{ code: number | null, signal: string | null }>} the application's exit
 */
export async function teardown({ stopApplication, beforeDrop, db, release }) {
	let exit;
	try {
		exit = await stopApplication();
		if (beforeDrop) await beforeDrop(db);
	} finally {
		await release();
	}
	return exit;
}

/**
 * Stops a child process with SIGTERM, then SIGKILL after `graceMs`, and waits up
 * to `drainMs` for its output pipes to close (forked children such as cluster
 * workers hold them open until they exit too).
 * @param {import('node:child_process').ChildProcess | undefined} child
 * @returns {Promise<{ code: number | null, signal: string | null }>} how it exited
 */
export async function stopProcess(child, { graceMs = 10000, drainMs = 5000 } = {}) {
	if (!child) return { code: null, signal: null };
	const outputs = [child.stdout, child.stderr].filter(stream => stream && !stream.destroyed);
	const drained = Promise.all(outputs.map(stream => once(stream, 'close'))).catch(() => {});
	if (child.exitCode === null && child.signalCode === null) {
		const exited = once(child, 'exit');
		child.kill('SIGTERM');
		const timer = setTimeout(() => child.kill('SIGKILL'), graceMs);
		try { await exited; } finally { clearTimeout(timer); }
	}
	await Promise.race([drained, delay(drainMs, undefined, { ref: false })]);
	return { code: child.exitCode, signal: child.signalCode };
}

// The charts of ChartManagementService, each saved once per chartsSave().
const chartCount = 12;

/**
 * Starts the built application on a new database. `cluster: { workers }` starts
 * the primary with its workers and the daemons; the process hooks (idle,
 * queries, queryLog, chartsSave, runtimeErrors, endpoints) then do not reach the workers.
 * `beforeStart(db)` runs after the migrations; `stop({ beforeDrop })` stops the
 * application, runs `beforeDrop(db)` before the database is dropped and
 * returns the application's exit `{ code, signal }`.
 * Options for the application: `tz` sets its TZ (validateTimeZone);
 * `omitRedisPrefix` leaves `redis.prefix` out of its configuration, so its keys
 * go under the URL's host and port (`f.redisPrefix`; refused with
 * REGRESSION_APP_PORT, and the start fails if keys are already there, see
 * validateOmitRedisPrefix and claimUnusedRedisPrefix); `tmpDir` sets its TMPDIR
 * (validateTmpDir; `f.tmpDir`). Without cluster, `f.applicationTmpDir` is the
 * temporary directory the application reports once it is ready.
 */
export async function fixture({ output: outputName = 'latest', databaseSettings = {}, config: overrides = {}, cluster = null, beforeStart = null, tz = null, omitRedisPrefix = false, tmpDir: tmpDirOption = null } = {}) {
	validateConfigOverrides(overrides);
	validateCluster(cluster);
	assert.ok(beforeStart === null || typeof beforeStart === 'function', 'beforeStart must be a function');
	validateTimeZone(tz);
	validateOmitRedisPrefix(omitRedisPrefix, process.env.REGRESSION_APP_PORT);
	validateTmpDir(tmpDirOption);
	const { Client } = requireBackend('pg');
	const Redis = requireBackend('ioredis');
	const adminOptions = {
		host: localHost(process.env.REGRESSION_PG_HOST ?? '127.0.0.1'),
		port: Number(process.env.REGRESSION_PG_PORT ?? 54318),
		user: process.env.REGRESSION_PG_USER ?? 'postgres',
		password: process.env.REGRESSION_PG_PASSWORD ?? '',
		database: 'postgres',
	};
	const redisOptions = {
		host: localHost(process.env.REGRESSION_REDIS_HOST ?? '127.0.0.1'),
		port: Number(process.env.REGRESSION_REDIS_PORT ?? 56318),
	};
	const name = `regression_${process.pid}_${randomBytes(6).toString('hex')}`;
	assert.match(name, /^regression_[0-9]+_[a-f0-9]+$/);
	assert.match(outputName, /^[a-z0-9-]+$/);
	const output = resolve(root, '.maintenance-regression', outputName);
	await rm(output, { recursive: true, force: true });
	await mkdir(output, { recursive: true });
	const directory = await mkdtemp(resolve(root, '.maintenance-regression/fixture-'));
	const backend = resolve(directory, 'packages/backend');
	const admin = new Client(adminOptions);
	const redis = new Redis({ ...redisOptions, protocol: 2 });
	let db;
	let child;
	let created = false;
	let log;
	// With omitRedisPrefix the application derives the prefix from its URL, so it is
	// unknown (and no key is deleted) until the port is chosen and the prefix claimed.
	let redisPrefix = omitRedisPrefix ? null : name;
	let tmpDir = typeof tmpDirOption === 'string' ? tmpDirOption : null;
	let createdTmpDir = false;
	const release = async () => {
		// Output that arrives after the wait in stopProcess must not be written to the ended log.
		for (const stream of [child?.stdout, child?.stderr]) {
			if (log) stream?.unpipe(log);
			stream?.destroy();
		}
		if (log) await new Promise(done => log.end(done));
		await db?.end();
		if (created) {
			await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
		}
		// Only this fixture's keys: its random name, or the host and port it alone serves.
		if (redisPrefix !== null) await deleteKeysWithPrefix(redis, redisPrefix);
		await redis.quit();
		await admin.end();
		await rm(directory, { recursive: true, force: true });
		if (createdTmpDir) await rm(tmpDir, { recursive: true, force: true });
	};
	const stop = ({ beforeDrop = null } = {}) => teardown({ stopApplication: () => stopProcess(child), beforeDrop, db, release });
	try {
		await admin.connect();
		const { rows: [version] } = await admin.query("SELECT current_setting('server_version_num')::integer AS number, version() AS description");
		assert.ok(version.number >= 180000 && version.number < 190000, 'Regression tests require PostgreSQL 18');
		await writeFile(resolve(output, 'postgres-version.json'), JSON.stringify(version, null, 2) + '\n');
		await admin.query(`CREATE DATABASE "${name}"`);
		created = true;
		for (const statement of databaseSettingStatements(name, databaseSettings)) await admin.query(statement);
		await writeFile(resolve(output, 'database-settings.json'), JSON.stringify(databaseSettings, null, 2) + '\n');
		await writeFile(resolve(output, 'config-overrides.json'), JSON.stringify(overrides, null, 2) + '\n');
		db = new Client({ ...adminOptions, database: name });
		await db.connect();
		const listener = createServer();
		listener.listen(0, '127.0.0.1');
		await once(listener, 'listening');
		// A fixed port keeps the host (shown as the instance name and seeding identicons) equal
		// between two runs that compare screenshots.
		const port = Number(process.env.REGRESSION_APP_PORT) || listener.address().port;
		await new Promise((done, reject) => listener.close(error => error ? reject(error) : done()));
		const base = `http://127.0.0.1:${port}`;
		await mkdir(backend, { recursive: true });
		await mkdir(resolve(directory, '.config'));
		// Real copies keep loadConfig() and media writes inside the fixture. Symlinking
		// application JS would resolve its paths back to the developer's configuration.
		await cp(resolve(root, 'packages/backend/built'), resolve(backend, 'built'), { recursive: true });
		await cp(resolve(root, 'packages/backend/package.json'), resolve(backend, 'package.json'));
		await cp(resolve(root, 'packages/backend/ormconfig.js'), resolve(backend, 'ormconfig.js'));
		await cp(resolve(root, '.node-version'), resolve(directory, '.node-version'));
		await symlink(resolve(root, 'packages/backend/node_modules'), resolve(backend, 'node_modules'), 'dir');
		await symlink(resolve(root, 'packages/backend/migration'), resolve(backend, 'migration'), 'dir');
		await symlink(resolve(root, 'packages/backend/assets'), resolve(backend, 'assets'), 'dir');
		await symlink(resolve(root, 'built'), resolve(directory, 'built'), 'dir');
		await symlink(resolve(root, 'packages/client'), resolve(directory, 'packages/client'), 'dir');
		const config = fixtureConfig({ name, base, port, cluster, database: adminOptions, redis: redisOptions, overrides, omitRedisPrefix });
		// stop() deletes a derived prefix's keys only once the claim has found none there.
		redisPrefix = omitRedisPrefix ? await claimUnusedRedisPrefix(redis, applicationRedisPrefix(config)) : applicationRedisPrefix(config);
		await writeFile(resolve(directory, '.config/default.yml'), JSON.stringify(config));
		if (tmpDirOption === true) {
			tmpDir = await mkdtemp(resolve(tmpdir(), `${name}-tmp-`));
			createdTmpDir = true;
		}
		const env = { ...process.env, NODE_ENV: 'production', MK_DISABLE_CLUSTERING: '1', MK_NO_DAEMONS: '1' };
		if (cluster) {
			delete env.MK_DISABLE_CLUSTERING;
			delete env.MK_NO_DAEMONS;
		}
		delete env.MK_ONLY_SERVER;
		delete env.MK_ONLY_QUEUE;
		const run = (args, extra = {}, ipc = false) => spawn(process.execPath, ['--require', resolve(root, 'scripts/regression/network-guard.cjs'), ...args], { cwd: backend, env: { ...env, ...extra }, stdio: ipc ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'] });
		const prepare = async () => {
			const migrate = run(['node_modules/typeorm/cli.js', 'migration:run', '-d', 'ormconfig.js']);
			let migrationLog = '';
			migrate.stdout.on('data', data => { migrationLog += data; });
			migrate.stderr.on('data', data => { migrationLog += data; });
			const [code] = await once(migrate, 'exit');
			await writeFile(resolve(output, 'migrations.log'), migrationLog);
			assert.equal(code, 0, `Fixture migrations failed; see ${output}/migrations.log`);
			await mkdir(resolve(output, 'v8'), { recursive: true });
			// Run the compiled crypto helper in the same fixture/build and collect its
			// real V8 coverage alongside the server, including malformed/invalid chains.
			const contracts = run([resolve(root, 'scripts/regression/certificate-contracts.mjs'), resolve(backend, 'built')], { NODE_V8_COVERAGE: resolve(output, 'v8') });
			let contractLog = '';
			contracts.stdout.on('data', data => { contractLog += data; });
			contracts.stderr.on('data', data => { contractLog += data; });
			const [contractCode] = await once(contracts, 'exit');
			await writeFile(resolve(output, 'certificate-contracts.log'), contractLog);
			assert.equal(contractCode, 0, `Certificate compatibility failed; see ${output}/certificate-contracts.log`);
		};
		const launch = async () => {
			log = createWriteStream(resolve(output, 'application.log'));
			child = run(['--import', resolve(root, 'scripts/regression/probe-hooks.mjs'), 'built/boot/index.js'], { NODE_V8_COVERAGE: resolve(output, 'v8'), ...applicationEnvironment({ tz, tmpDir }) }, true);
			child.stdout.pipe(log, { end: false });
			child.stderr.pipe(log, { end: false });
			await eventually(async () => {
				assert.equal(child.exitCode, null, 'Application exited');
				const response = await fetch(`${base}/api/meta`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
				assert.equal(response.status, 200);
			}, 'HTTP application readiness', 60000, () => child.exitCode !== null);
		};
		await startAfterPrepare({ prepare, beforeStart, db, launch });
		if (cluster) {
			const unavailable = async () => { throw new Error('not available with cluster'); };
			return { base, db, redis, name, redisPrefix, tmpDir, output, directory, pid: child.pid, stop, idle: unavailable, queries: unavailable, queryLog: unavailable, chartsSave: unavailable, runtimeErrors: unavailable };
		}
		const query = (request, kind, timeout = 10000) => new Promise((done, reject) => {
			const timer = setTimeout(() => { child.off('message', receive); reject(new Error(`IPC timeout: ${kind}`)); }, timeout);
			function receive(message) {
				if (message?.kind === kind) { clearTimeout(timer); child.off('message', receive); done(message); }
			}
			child.on('message', receive);
			child.send(request);
		});
		const message = await query('regression:metadata', 'metadata');
		assert.equal(message.kind, 'metadata');
		// Resolves once the application has no queued immediates or database queries
		// left from earlier requests; fixtures use it before observing derived rows.
		const idle = async () => {
			const state = await query('regression:idle', 'idle');
			assert.equal(state.timedOut, false, `Application did not become idle (${state.busy} pending operations)`);
		};
		// pg queries issued for the request sent with header x-regression-request: id
		// (read once; call after idle so work continued after the response is included).
		const queries = async id => (await query({ type: 'regression:queries', id }, 'queries')).count;
		// The same read with the statements: { count, texts }, where texts holds each
		// query's SQL in the order issued, whitespace collapsed and $n placeholders
		// kept; parameter values are never captured. Use it instead of queries(id),
		// not after it, since a request is read once.
		const queryLog = async id => {
			const { count, texts } = await query({ type: 'regression:queries', id, texts: true }, 'queries');
			return { count, texts };
		};
		// Writes the chart buffers now, as the 20-minute interval would, and resolves
		// once every save has settled and the application is idle, with
		// { saved, errors }: the messages of the rejected saves. A rejected save
		// fails unless allowErrors, which leaves the errors to the caller.
		const chartsSave = async ({ allowErrors = false } = {}) => {
			const result = await query('regression:charts-save', 'chartsSaved', 30000);
			assert.ok(!result.error, result.error);
			if (!allowErrors) assert.deepEqual(result.errors, [], 'Chart saves failed');
			assert.equal(result.timedOut, false, 'Chart saves or the work after them did not finish');
			// No saves at all would mean the probe wrapped another copy of the chart module.
			assert.equal(result.saved, chartCount, `Expected ${chartCount} chart saves, found ${result.saved}`);
			return { saved: result.saved, errors: result.errors };
		};
		return { base, db, redis, name, redisPrefix, tmpDir, applicationTmpDir: message.tmpdir, output, directory, pid: child.pid, stop, idle, queries, queryLog, chartsSave, endpoints: message.endpoints, runtimeErrors: () => query('regression:errors', 'runtimeErrors') };
	} catch (error) {
		await stop();
		throw error;
	}
}
