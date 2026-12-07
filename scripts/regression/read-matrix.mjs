import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture, root } from './harness.mjs';
import { Observations, verifyBaseline } from './observations.mjs';
import { coverage } from './coverage.mjs';
import { pagingVariants, rowDigests } from './read-matrix-cases.mjs';
import { seedReadFixture } from './read-seed.mjs';

// Planner variant: force index paths so new indexes are exercised on a small seed.
const variants = {
	normal: {},
	planner: { enable_seqscan: 'off', enable_bitmapscan: 'off', jit: 'off' },
};
const variant = process.argv[process.argv.indexOf('--variant') + 1];
assert.ok(process.argv.includes('--variant') && Object.hasOwn(variants, variant), `Usage: read-matrix.mjs --variant ${Object.keys(variants).join('|')} [--record]`);

const endpoints = ({ users }) => [
	{ endpoint: 'notes/timeline', viewers: ['viewer', 'viewer2', 'stranger'] },
	{ endpoint: 'notes/hybrid-timeline', viewers: ['viewer', 'viewer2', 'stranger'] },
	{ endpoint: 'notes/local-timeline', viewers: ['viewer', 'stranger', null] },
	{ endpoint: 'notes/global-timeline', viewers: ['viewer', 'stranger', null] },
	...['followee', 'stranger', 'muted', 'blocker', 'viewer'].map(target => ({ endpoint: 'users/notes', label: `of ${target}`, params: { userId: users[target].id }, viewers: ['viewer', 'stranger', null] })),
];

const f = await fixture({ output: `read-matrix-${variant}`, databaseSettings: variants[variant] });
const o = new Observations(f.base);
let completed = false;
try {
	for (const [name, value] of Object.entries(variants[variant])) {
		const { rows: [row] } = await f.db.query(`SHOW ${name}`);
		assert.equal(row[name], value, `planner setting ${name} not applied`);
	}
	const seed = await seedReadFixture(f, o);
	// Notification, unread and antenna checks run on 2-second timers after writes.
	await delay(2500);
	await f.idle();
	const read = async (endpoint, params, viewer) => {
		const response = await fetch(`${f.base}/api/${endpoint}`, {
			method: 'POST', headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ ...params, ...(viewer ? { i: seed.users[viewer].token } : {}) }), signal: AbortSignal.timeout(15000),
		});
		const text = await response.text();
		return { status: response.status, body: text ? JSON.parse(text) : null };
	};
	let cases = 0;
	for (const spec of endpoints(seed)) {
		for (const viewer of spec.viewers) {
			const full = await read(spec.endpoint, { ...spec.params, limit: 100 }, viewer);
			assert.equal(full.status, 200, `${spec.endpoint} ${viewer}: ${JSON.stringify(full.body).slice(0, 300)}`);
			for (const { label, params } of pagingVariants(full.body, { dates: true })) {
				const { status, body } = await read(spec.endpoint, { ...spec.params, ...params }, viewer);
				const name = `${spec.endpoint}${spec.label ? ` ${spec.label}` : ''} as ${viewer ?? 'anonymous'} ${label}`;
				// Every id must come from the seed; numbering by appearance would let one
				// misplaced row shift the aliases of all later cases.
				assert.deepEqual(o.unknownIdentities(body), [], `${name}: ids outside the seed`);
				o.record(name, { status, rows: rowDigests(o.normalize(body)) });
				cases++;
			}
		}
	}
	const runtime = await f.runtimeErrors();
	o.record('unhandled runtime errors', runtime.errors);
	await writeFile(resolve(f.output, 'summary.json'), JSON.stringify({ variant, cases, observations: Object.keys(o.values).length }, null, 2) + '\n');
	await verifyBaseline(o.values, f.output, resolve(root, 'scripts/regression/read-matrix-baseline.json'));
	completed = true;
	console.log(JSON.stringify({ variant, cases }));
} finally {
	await writeFile(resolve(f.output, 'observations.json'), JSON.stringify(o.values, null, 2) + '\n');
	await f.stop();
	// Coverage floors belong to the full regression run; this run only adds coverage.
	await coverage(f.output, f.directory, false);
}
assert.ok(completed);
