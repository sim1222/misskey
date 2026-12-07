import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture, root } from './harness.mjs';
import { Observations, verifyBaseline } from './observations.mjs';
import { coverage } from './coverage.mjs';
import { flagVariants, offsetVariants, orderTies, pagingVariants, rowDigests, shapeOf, unordered } from './read-matrix-cases.mjs';
import { seedReadFixture } from './read-seed.mjs';
import timelines from './read-domains/timelines.mjs';

// Planner variant: force index paths so new indexes are exercised on a small seed.
const variants = {
	normal: {},
	planner: { enable_seqscan: 'off', enable_bitmapscan: 'off', jit: 'off' },
};
const variant = process.argv[process.argv.indexOf('--variant') + 1];
assert.ok(process.argv.includes('--variant') && Object.hasOwn(variants, variant), `Usage: read-matrix.mjs --variant ${Object.keys(variants).join('|')} [--record]`);

// Each domain owns its specs, seed-shape checks and (optionally) extra seed.
// Domains run in this order; reads with side effects (settle) go after all others.
const domains = [timelines];
const endpoints = seed => {
	const all = domains.flatMap(domain => domain.specs(seed));
	return [...all.filter(spec => !spec.settle), ...all.filter(spec => spec.settle)];
};
const expectedShort = new Set(domains.flatMap(domain => domain.expectedShort ?? []));
const expectedInert = new Set(domains.flatMap(domain => domain.expectedInert ?? []));
const expectations = domains.flatMap(domain => domain.expectations ?? []);

const f = await fixture({ output: `read-matrix-${variant}`, databaseSettings: variants[variant] });
const o = new Observations(f.base);
let completed = false;
try {
	for (const [name, value] of Object.entries(variants[variant])) {
		const { rows: [row] } = await f.db.query(`SHOW ${name}`);
		assert.equal(row[name], value, `planner setting ${name} not applied`);
	}
	const seed = await seedReadFixture(f, o);
	// Domain seeds build on the base seed in domain order and add their own entities.
	for (const domain of domains) if (domain.seed) Object.assign(seed, await domain.seed(f, o, seed));
	// Notification, unread and antenna checks run on 2-second timers after writes.
	await delay(2500);
	await f.idle();
	const read = async (endpoint, params, viewer, tag) => {
		const response = await fetch(`${f.base}/api/${endpoint}`, {
			method: 'POST', headers: { 'content-type': 'application/json', ...(tag ? { 'x-regression-request': tag } : {}) },
			body: JSON.stringify({ ...params, ...(viewer ? { i: seed.users[viewer].token } : {}) }), signal: AbortSignal.timeout(15000),
		});
		const text = await response.text();
		return { status: response.status, body: text ? JSON.parse(text) : null };
	};
	let cases = 0;
	const full = new Map();
	const short = [];
	const problems = [];
	for (const spec of endpoints(seed)) {
		// Spec options (all optional): paging 'id+date' | 'id' | 'offset' | 'none'; fullLimit (null when the
		// endpoint takes no limit); status of the full read; order { ties: row => key } | 'unordered';
		// shape for wall-clock dependent responses; verify(body, context) returning problems.
		const paging = spec.paging ?? (spec.dates === false ? 'id' : 'id+date');
		const fullLimit = spec.fullLimit === undefined ? 100 : spec.fullLimit;
		const sized = params => fullLimit === null ? params : { ...params, limit: fullLimit };
		const arrange = rows => spec.order === 'unordered' ? unordered(rows) : spec.order?.ties ? orderTies(rows, spec.order.ties) : rows;
		const observe = body => spec.shape ? { shape: shapeOf(body) } : { rows: rowDigests(Array.isArray(body) ? arrange(o.normalize(body)) : o.normalize(body)) };
		for (const viewer of spec.viewers) {
			for (const flags of flagVariants(spec.flags ?? {}, spec.extra ?? [])) {
				const base = `${spec.endpoint}${spec.label ? ` ${spec.label}` : ''} as ${viewer ?? 'anonymous'}`;
				const combination = `${base} ${flags.label}`;
				const params = { ...spec.params, ...flags.params };
				// Cursors come from the full list under the same flags.
				// Reads that mark notes as read do their writes only the first time, so
				// their first read is counted too; the fixed case order keeps it deterministic.
				const first = spec.settle ? `first ${full.size}` : undefined;
				const list = await read(spec.endpoint, sized(params), viewer, first);
				assert.equal(list.status, spec.status ?? 200, `${combination}: ${JSON.stringify(list.body).slice(0, 300)}`);
				if (spec.settle) {
					await f.idle();
					o.record(`${combination} first queries`, await f.queries(first));
				}
				if (!spec.shape) assert.deepEqual(o.unknownIdentities(list.body), [], `${combination}: ids outside the seed`);
				const isList = Array.isArray(list.body) && !spec.shape;
				full.set(combination, isList ? arrange(o.normalize(list.body)).map(row => String(row?.id ?? JSON.stringify(row)).replace(/^<|>$/g, '')) : []);
				if (isList && fullLimit !== null && list.body.length >= fullLimit) problems.push(`full list truncated at ${fullLimit}: ${combination}`);
				for (const problem of spec.verify?.(list.body, { viewer, flags: flags.label, seed }) ?? []) problems.push(`${combination}: ${problem}`);
				if (!spec.shape) {
					// Query count of the repeated full read: the first read warms caches,
					// and the largest page exposes queries that grow with the row count.
					const tag = `q${full.size}`;
					const again = await read(spec.endpoint, sized(params), viewer, tag);
					await f.idle();
					assert.deepEqual(again, list, `${combination}: a repeated read must return the same response`);
					const count = await f.queries(tag);
					assert.equal(typeof count, 'number', `${combination}: no query count`);
					o.record(`${combination} queries`, count);
				}
				const isDefault = flags.label === 'flags default';
				if (isList && paging !== 'none' && list.body.length < 4) short.push(combination);
				const cursors = [{ label: 'deleted', id: seed.notes['stranger/deleted'].id }, { label: 'muted-word', id: seed.notes['followee/muted-word'].id }];
				const variants = !isList || paging === 'none' ? [{ label: 'default', params: {} }]
					: paging === 'offset' ? offsetVariants(list.body, { reduced: !isDefault })
					: pagingVariants(list.body, { dates: paging === 'id+date', reduced: !isDefault, cursors });
				for (const { label, params: page } of variants) {
					const { status, body } = await read(spec.endpoint, { ...params, ...page }, viewer);
					if (spec.settle) await f.idle();
					// Default flags keep the stage-one case names.
					const name = isDefault ? `${base} ${label}` : `${base} {${flags.label}} ${label}`;
					// Every id must come from the seed; numbering by appearance would let one
					// misplaced row shift the aliases of all later cases.
					if (!spec.shape) assert.deepEqual(o.unknownIdentities(body), [], `${name}: ids outside the seed`);
					o.record(name, { status, ...observe(body) });
					cases++;
				}
			}
		}
	}
	// Seed-shape checks: report every problem at once.
	const inert = [];
	for (const spec of endpoints(seed)) {
		const base = `${spec.endpoint}${spec.label ? ` ${spec.label}` : ''}`;
		for (const flags of flagVariants(spec.flags ?? {}, spec.extra ?? []).slice(1)) {
			const changes = spec.viewers.some(viewer => {
				const as = `${base} as ${viewer ?? 'anonymous'}`;
				return JSON.stringify(full.get(`${as} ${flags.label}`)) !== JSON.stringify(full.get(`${as} flags default`));
			});
			if (!changes) inert.push(`${base} ${flags.label}`);
		}
	}
	for (const combination of inert) if (!expectedInert.has(combination)) problems.push(`flag combination changes no list: ${combination}`);
	for (const combination of expectedInert) if (!inert.includes(combination)) problems.push(`expected-inert flag combination now changes a list: ${combination}`);
	for (const combination of short) if (!expectedShort.has(combination)) problems.push(`list too short for cursor cases: ${combination}`);
	for (const combination of expectedShort) if (!short.includes(combination)) problems.push(`expected-short list now pages: ${combination}`);
	for (const [combination, { includes = [], excludes = [] }] of expectations) {
		const rows = full.get(combination);
		if (!rows) { problems.push(`no case ${combination}`); continue; }
		for (const alias of includes) if (!rows.includes(alias)) problems.push(`${combination} should include ${alias}`);
		for (const alias of excludes) if (rows.includes(alias)) problems.push(`${combination} should exclude ${alias}`);
	}
	await writeFile(resolve(f.output, 'summary.json'), JSON.stringify({ variant, cases, observations: Object.keys(o.values).length, short, inert, problems }, null, 2) + '\n');
	assert.deepEqual(problems, [], 'seed shapes that the matrix does not exercise');
	const runtime = await f.runtimeErrors();
	o.record('unhandled runtime errors', runtime.errors);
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
