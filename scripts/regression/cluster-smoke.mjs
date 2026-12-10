import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { cpus } from 'node:os';
import { resolve } from 'node:path';
import { eventually, fixture, requireBackend, root } from './harness.mjs';
import { startLoopback } from './loopback-server.mjs';
import { remoteActor } from './remote-actor.mjs';

/**
 * Process smoke test without a baseline (stats depend on the machine; the
 * deterministic parts are asserted here):
 * 1. a primary with two workers and the daemons: boot log, HTTP on the workers,
 *    the Janitor, serverStats and queueStats on the stream, and a stop through
 *    the shutdown hooks that takes the workers with it;
 * 2. one process stopped with a note still in the chart buffer, which the
 *    shutdown hook must write.
 * Results: .maintenance-regression/cluster-smoke/summary.json.
 */
const { WebSocket } = requireBackend('ws');
const workers = 2;
// boot/index.ts sets process.title, which replaces the command line in /proc/<pid>/cmdline.
const workerTitle = 'Misskey (worker)';
// The fixture preload (network-guard.cjs) answers SIGTERM itself with a coverage flush and
// exit(0) before the application's listeners run. NestJS enableShutdownHooks() gives SIGINT
// the same cleanup as SIGTERM: v12 lets its shutdown hooks finish, then raises the signal again.
const stopSignal = 'SIGINT';
const cleanExit = { code: null, signal: stopSignal };
const password = 'cluster-smoke-pass';
const ansi = /\x1b\[[0-9;]*m/g;
const serverStatsShape = { cpu: 'number', mem: { used: 'number', active: 'number' }, net: { rx: 'number', tx: 'number' }, fs: { r: 'number', w: 'number' } };

/** POSTs to the API, as `user` when given, and returns the status and the parsed body. */
async function call(f, endpoint, params = {}, user) {
	const response = await fetch(`${f.base}/api/${endpoint}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ ...params, ...(user ? { i: user.token } : {}) }),
		signal: AbortSignal.timeout(15000),
	});
	const text = await response.text();
	let body = text;
	try { body = text ? JSON.parse(text) : null; } catch {}
	return { status: response.status, body };
}

async function createAdmin(f) {
	const { status, body } = await call(f, 'admin/accounts/create', { username: 'clusteradmin', password });
	assert.equal(status, 200, `admin/accounts/create: ${JSON.stringify(body).slice(0, 300)}`);
	return body;
}

/** POST /api/meta on a new connection each time, so the requests can reach different workers. */
function metaStatus(f) {
	return new Promise((done, reject) => {
		const request = http.request(`${f.base}/api/meta`, { method: 'POST', agent: false, headers: { 'content-type': 'application/json' } }, response => {
			response.resume();
			response.on('end', () => done(response.statusCode));
		});
		request.on('error', reject);
		request.setTimeout(15000, () => request.destroy(new Error('/api/meta timed out')));
		request.end('{}');
	});
}

const applicationLog = async f => (await readFile(resolve(f.output, 'application.log'), 'utf8')).replace(ansi, '');

/** The value with every leaf replaced by its typeof. */
const shape = value => value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shape(item)])) : typeof value;

async function procStat(pid) {
	const text = await readFile(`/proc/${pid}/stat`, 'utf8');
	const [state, parent] = text.slice(text.lastIndexOf(')') + 2).split(' ');
	return { state, parent: Number(parent) };
}

/** Live child processes of `pid` titled as cluster workers, from Linux /proc. */
async function workerProcesses(pid) {
	const found = [];
	for (const entry of await readdir('/proc')) {
		if (!/^[0-9]+$/.test(entry)) continue;
		try {
			const { state, parent } = await procStat(entry);
			if (parent !== pid || state === 'Z') continue;
			// The title is followed by NUL padding up to the length of the original arguments.
			if ((await readFile(`/proc/${entry}/cmdline`, 'utf8')).split('\0')[0] === workerTitle) found.push(Number(entry));
		} catch {}
	}
	return found;
}

async function running(pid) {
	try { return !['Z', 'X'].includes((await procStat(pid)).state); } catch { return false; }
}

/**
 * Sends `stopSignal` to the application and waits until the process is gone,
 * so that f.stop() afterwards only reports its exit and tears the fixture down.
 */
async function interrupt(f) {
	process.kill(f.pid, stopSignal);
	await eventually(async () => assert.equal(await running(f.pid), false, 'still running'), `application exited on ${stopSignal}`, 20000);
}

/** An anonymous /streaming connection that collects channel events. */
async function streaming(base) {
	const socket = new WebSocket(`${base.replace('http:', 'ws:')}/streaming`);
	const messages = [];
	socket.on('message', data => messages.push(JSON.parse(String(data))));
	await once(socket, 'open');
	return {
		/** Subscribes to `channel` (also used as its id) and waits until the server confirms it. */
		async connect(channel) {
			socket.send(JSON.stringify({ type: 'connect', body: { channel, id: channel, params: {}, pong: true } }));
			await eventually(() => assert.ok(messages.some(message => message.type === 'connected' && message.body?.id === channel)), `${channel} channel connected`);
		},
		/** Bodies of the channel's `stats` events, oldest first. */
		stats: channel => messages.filter(message => message.type === 'channel' && message.body?.id === channel && message.body.type === 'stats').map(message => message.body.body),
		close: () => socket.terminate(),
	};
}

async function clustered(result) {
	result.cpus = cpus().length;
	// The primary starts min(clusterLimit, CPUs) workers.
	assert.ok(result.cpus >= workers, `the cluster smoke test needs at least ${workers} CPUs, found ${result.cpus}`);
	const janitorUser = 'clustersmokejanitor';
	const f = await fixture({
		output: 'cluster-smoke',
		cluster: { workers },
		// The Janitor runs when the daemons start (then every 30 minutes), so its rows must exist before.
		beforeStart: async db => {
			// attestation_challenge.userId references "user"; a remote user keeps the instance without local users for admin/accounts/create.
			await db.query(`INSERT INTO "user" (id, "createdAt", username, "usernameLower", host) VALUES ($1, now(), 'janitor', 'janitor', 'janitor.example.invalid')`, [janitorUser]);
			await db.query(`INSERT INTO attestation_challenge (id, "userId", challenge, "createdAt") VALUES ('expired', $1, $2, now() - interval '10 minutes'), ('recent', $1, $3, now() - interval '1 minute')`, [janitorUser, 'a'.repeat(64), 'b'.repeat(64)]);
		},
	});
	let loopback;
	let stream;
	let pids = [];
	try {
		await eventually(async () => {
			const log = await applicationLog(f);
			assert.ok(log.includes(`Starting ${workers} workers`), 'worker count logged');
			assert.ok(log.includes('All workers started'), 'workers started');
		}, 'cluster start logged', 60000);
		pids = await workerProcesses(f.pid);
		result.workerProcesses = pids.length;
		assert.equal(pids.length, workers, 'worker processes of the primary');

		result.meta = [await metaStatus(f), await metaStatus(f)];
		assert.deepEqual(result.meta, [200, 200]);

		// JanitorService deletes challenges created more than 5 minutes ago.
		await eventually(async () => {
			result.challenges = (await f.db.query('SELECT id FROM attestation_challenge ORDER BY id')).rows.map(row => row.id);
			assert.deepEqual(result.challenges, ['recent']);
		}, 'Janitor removed the expired attestation challenge', 60000);

		stream = await streaming(f.base);
		await stream.connect('serverStats');
		await stream.connect('queueStats');
		const serverStats = await eventually(() => {
			const [first] = stream.stats('serverStats');
			assert.ok(first, 'no serverStats event yet');
			return first;
		}, 'serverStats event', 20000);
		result.serverStats = shape(serverStats);
		assert.deepEqual(result.serverStats, serverStatsShape);

		// The queue stats tick every 10 seconds. Counting starts after one tick, when the
		// daemon's listeners for the deliver queue exist.
		await eventually(() => assert.ok(stream.stats('queueStats').length > 0, 'no queueStats event yet'), 'first queueStats event', 30000);
		const ticksBefore = stream.stats('queueStats').length;
		loopback = await startLoopback({ avoid: [f.base] });
		const inboxPath = '/cluster-smoke/inbox';
		loopback.route('POST', inboxPath, { status: 202 });
		const admin = await createAdmin(f);
		const target = await remoteActor(f, {
			id: 'clustersmokeremote', instanceId: 'clustersmokeinst', username: 'reported', host: 'cluster-smoke.example.invalid',
			template: admin.id, inboxUrl: `${loopback.origin}${inboxPath}`,
		});
		// The loopback host is registered up front, so both workers find it instead of registering it at the same time.
		await f.db.query(`INSERT INTO instance (id, host, "caughtAt", "lastCommunicatedAt", "infoUpdatedAt") VALUES ('clustersmokeloopback', $1, now(), now(), now())`, [loopback.host]);
		const deliveries = 3;
		for (let i = 1; i <= deliveries; i++) {
			const { status, body } = await call(f, 'users/report-abuse', { userId: target.id, comment: `cluster smoke report ${i}` }, admin);
			assert.equal(status, 204, `users/report-abuse: ${JSON.stringify(body)}`);
		}
		const { rows: reports } = await f.db.query('SELECT id FROM abuse_user_report WHERE "targetUserId" = $1', [target.id]);
		assert.equal(reports.length, deliveries);
		// Each forwarded report is one Flag deliver job.
		for (const { id } of reports) {
			const { status, body } = await call(f, 'admin/resolve-abuse-user-report', { reportId: id, forward: true }, admin);
			assert.equal(status, 204, `admin/resolve-abuse-user-report: ${JSON.stringify(body)}`);
		}
		const flags = () => loopback.requests.filter(entry => entry.path === inboxPath && entry.body?.type === 'Flag').length;
		await eventually(() => assert.ok(flags() >= deliveries, `${flags()} of ${deliveries} Flag deliveries`), 'Flag deliveries reached the loopback inbox', 30000);
		// Totals are taken once a later tick finds the deliver queue empty, so a job
		// processed twice is part of them instead of arriving after them.
		const delivered = stream.stats('queueStats').length;
		const ticks = await eventually(() => {
			const ticks = stream.stats('queueStats');
			assert.ok(ticks.slice(delivered).some(({ deliver }) => deliver.active + deliver.waiting + deliver.delayed === 0), 'deliver queue not empty yet');
			return ticks.slice(ticksBefore);
		}, 'deliver queue empty after the deliveries', 40000);
		result.queueStats = {
			deliveries,
			received: flags(),
			counted: ticks.reduce((sum, stats) => sum + stats.deliver.activeSincePrevTick, 0),
		};
		assert.equal(result.queueStats.received, deliveries, 'Flag deliveries received by the loopback inbox');
		assert.equal(result.queueStats.counted, deliveries, 'deliver jobs counted by queueStats');
		stream.close();
		await interrupt(f);
	} finally {
		try {
			stream?.close();
			await loopback?.close();
		} finally {
			result.exit = await f.stop();
		}
	}
	// A worker exits when the IPC channel to its primary closes.
	await eventually(async () => {
		result.workersLeft = (await Promise.all(pids.map(running))).filter(Boolean).length;
		assert.equal(result.workersLeft, 0);
	}, 'workers exited with the primary', 15000);
	assert.deepEqual(result.exit, cleanExit, `the primary stopped cleanly on ${stopSignal}`);
}

async function shutdownSave(result) {
	const f = await fixture({ output: 'cluster-smoke-shutdown' });
	const logPath = resolve(f.output, 'application.log');
	// __chart__notes is the hourly table of the notes chart; the tickCharts job writes only the totals.
	const localNotes = async db => (await db.query('SELECT coalesce(sum("___local_inc"), 0)::integer AS n FROM "__chart__notes"')).rows[0].n;
	let logged = 0;
	try {
		const admin = await createAdmin(f);
		const { status, body } = await call(f, 'notes/create', { text: 'cluster smoke shutdown save' }, admin);
		assert.equal(status, 200, `notes/create: ${JSON.stringify(body).slice(0, 300)}`);
		await f.idle();
		result.beforeStop = await localNotes(f.db);
		assert.equal(result.beforeStop, 0, 'the note is only in the chart buffer before the stop');
		logged = (await stat(logPath)).size;
		await interrupt(f);
	} finally {
		result.exit = await f.stop({ beforeDrop: async db => { result.afterStop = await localNotes(db); } });
	}
	const shutdownLog = (await readFile(logPath)).subarray(logged).toString('utf8').replace(ansi, '');
	result.notesUpdated = shutdownLog.includes('notes: Updated');
	result.errorLines = shutdownLog.split('\n').filter(line => /^ERR |\bERROR\b|\w*Error\b/.test(line));
	assert.equal(result.afterStop, 1, 'the shutdown hook saved the buffered note to the notes chart');
	assert.ok(result.notesUpdated, 'the notes chart logged its update while stopping');
	assert.deepEqual(result.errorLines, [], 'errors logged while stopping');
	assert.deepEqual(result.exit, cleanExit, `the application stopped cleanly on ${stopSignal}`);
}

const summary = { workers };
const failures = [];
for (const [name, run] of Object.entries({ clustered, shutdownSave })) {
	summary[name] = {};
	try {
		await run(summary[name]);
	} catch (error) {
		summary[name].failure = [error.message, error.cause?.message].filter(Boolean).join(': ');
		failures.push(error);
	}
}
const output = resolve(root, '.maintenance-regression/cluster-smoke');
await mkdir(output, { recursive: true });
await writeFile(resolve(output, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
if (failures.length === 1) throw failures[0];
if (failures.length) throw new AggregateError(failures, 'cluster smoke failed; see summary.json');
console.log(JSON.stringify({ workers, exits: [summary.clustered.exit, summary.shutdownSave.exit] }));
