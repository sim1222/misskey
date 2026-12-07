import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { root } from '../regression/harness.mjs';

// A stand-in for the application's pg driver: callback, promise and
// fire-and-forget queries that finish after a delay.
const fakePg = `
class Client {
	query(text, values, callback) {
		if (typeof values === 'function') callback = values;
		const delay = Number(/\\d+/.exec(text)?.[0] ?? 0);
		if (callback) { setTimeout(() => callback(null, { rows: [] }), delay); return undefined; }
		return new Promise(done => setTimeout(() => done({ rows: [] }), delay));
	}
}
module.exports = { Client };
`;

const application = `
const { Client } = require('pg');
const client = new Client();
process.on('message', message => {
	if (message === 'start:callback') client.query('SELECT 300', () => {});
	if (message === 'start:promise') client.query('SELECT 300').then(() => {});
	if (message === 'promisify') require('node:util').promisify(setImmediate)('value').then(value => process.send({ kind: 'promisified', value }));
	if (message === 'start:chain') setImmediate(() => client.query('SELECT 120', () => setImmediate(() => client.query('SELECT 120'))));
	if (message === 'start:http') {
		// Each request runs ?n= queries, one of them after the response; a timer
		// keeps querying in the background outside any request.
		const server = require('node:http').createServer(async (request, response) => {
			const n = Number(new URL(request.url, 'http://x').searchParams.get('n'));
			for (let i = 1; i < n; i++) await client.query('SELECT 1');
			response.end('ok');
			if (n > 0) setImmediate(() => client.query('SELECT 20'));
			// A timer armed by the request keeps its context and may fire after the count is read.
			if (request.url.includes('late')) setTimeout(() => client.query('SELECT 1'), 150);
		});
		setInterval(() => client.query('SELECT 1'), 5);
		server.listen(0, '127.0.0.1', () => process.send({ kind: 'http', port: server.address().port }));
	}
});
process.send('ready');
setInterval(() => {}, 1000);
`;

async function withApplication(run) {
	const directory = await mkdtemp(join(tmpdir(), 'misskey-probe-idle-'));
	try {
		await mkdir(join(directory, 'node_modules/pg'), { recursive: true });
		await writeFile(join(directory, 'node_modules/pg/index.js'), fakePg);
		await writeFile(join(directory, 'package.json'), '{"type":"commonjs"}');
		await writeFile(join(directory, 'app.cjs'), application);
		const child = fork(join(directory, 'app.cjs'), { cwd: directory, execArgv: ['--import', resolve(root, 'scripts/regression/probe-hooks.mjs')] });
		try {
			await once(child, 'message');
			await run(child);
		} finally { child.kill(); }
	} finally { await rm(directory, { recursive: true, force: true }); }
}

function idle(child) {
	const started = performance.now();
	return new Promise((done, reject) => {
		const timer = setTimeout(() => reject(new Error('idle timeout')), 5000);
		child.on('message', function receive(message) {
			if (message?.kind !== 'idle') return;
			clearTimeout(timer);
			child.off('message', receive);
			done(performance.now() - started);
		});
		child.send('regression:idle');
	});
}

test('idle waits for callback, promise and chained queries before answering', async () => {
	await withApplication(async child => {
		assert.ok(await idle(child) < 1000, 'an idle application answers promptly');
		for (const [kind, minimum] of [['callback', 280], ['promise', 280], ['chain', 230]]) {
			child.send(`start:${kind}`);
			await new Promise(done => setTimeout(done, 10));
			const elapsed = await idle(child);
			assert.ok(elapsed >= minimum, `${kind}: answered after ${Math.round(elapsed)}ms before work finished`);
		}
	});
});

test('setImmediate keeps its native promisified form', async () => {
	await withApplication(async child => {
		child.send('promisify');
		const [message] = await once(child, 'message', { signal: AbortSignal.timeout(5000) });
		assert.deepEqual(message, { kind: 'promisified', value: 'value' });
	});
});

function ask(child, request, kind) {
	return new Promise((done, reject) => {
		const timer = setTimeout(() => reject(new Error(`${kind} timeout`)), 5000);
		child.on('message', function receive(message) {
			if (message?.kind !== kind) return;
			clearTimeout(timer);
			child.off('message', receive);
			done(message);
		});
		child.send(request);
	});
}

test('queries are counted per tagged request, including work continued after the response', async () => {
	await withApplication(async child => {
		const { port } = await ask(child, 'start:http', 'http');
		for (const [id, n] of [['first', 3], ['second', 5], ['none', 0]]) {
			const response = await fetch(`http://127.0.0.1:${port}/?n=${n}`, { headers: { 'x-regression-request': id } });
			assert.equal(await response.text(), 'ok');
			await new Promise(done => setTimeout(done, 60));
			assert.deepEqual(await ask(child, { type: 'regression:queries', id }, 'queries'), { kind: 'queries', id, count: n }, `${id}: background queries must not be attributed`);
		}
		assert.deepEqual(await ask(child, { type: 'regression:queries', id: 'first' }, 'queries'), { kind: 'queries', id: 'first', count: null }, 'a count is read once');
		await fetch(`http://127.0.0.1:${port}/?n=2`);
		assert.deepEqual(await ask(child, { type: 'regression:queries', id: 'untagged' }, 'queries'), { kind: 'queries', id: 'untagged', count: null }, 'untagged requests are not tracked');
	});
});

test('a query that arrives after its count was read is reported, not lost', async () => {
	await withApplication(async child => {
		const { port } = await ask(child, 'start:http', 'http');
		await fetch(`http://127.0.0.1:${port}/?n=1&late`, { headers: { 'x-regression-request': 'late' } });
		await new Promise(done => setTimeout(done, 60));
		assert.equal((await ask(child, { type: 'regression:queries', id: 'late' }, 'queries')).count, 1);
		await new Promise(done => setTimeout(done, 200));
		const { errors } = await ask(child, 'regression:errors', 'runtimeErrors');
		assert.deepEqual(errors.map(error => [error.kind, error.message]), [['lateQuery', 'query after the count of request late was read']]);
	});
});
