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
