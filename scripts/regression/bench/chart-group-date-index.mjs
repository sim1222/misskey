// Synthetic benchmark of the ("group", date) index of the grouped chart tables.
//
// Seeds the hour and day tables of the hashtag and per-user drive charts in
// time order, with every index in place, so that all of them have grown the
// way they do in use: groups with a row in every span, a pool of groups that
// come back after some tens or hundreds of spans, and five groups of interest:
//   - active:  a row in every span, the current one included
//   - gap:     one row a few spans ago, the one before it near the oldest span
//   - retired: a row in every span of the older 60%, none since
//   - stale:   a single row near the oldest span
//   - none:    no row
//
// It then runs the built Chart class (getLatestLog, getChartRaw, save, clean)
// and its exact SQL with two sets of indexes:
//   - before: UNIQUE constraint (date, "group") + UNIQUE index (date, "group")
//   - after:  UNIQUE constraint (date, "group") + index ("group", date)
// Each measurement drops the other index in a transaction that is rolled back,
// so both sets see the same rows. Rows, chart values, SQL and log lines must be
// identical. A third set, "single", keeps only the index ("group", date) and
// shows what clean() loses without the constraint's index.
// clean() is also measured without its condition on rows that still have items,
// which must leave the same rows.
//
// Data lives in RAM here, so compare buffers, dirtied pages and WAL as well as
// times: they show what storage would have to do.
//
// Usage (maintenance-env only, after node scripts/regression/build.mjs):
//   node scripts/regression/bench/chart-group-date-index.mjs [--output <name>]
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fixture, requireBackend, root } from '../harness.mjs';

const outArgIndex = process.argv.indexOf('--output');
const outputName = outArgIndex !== -1 && process.argv[outArgIndex + 1] ? process.argv[outArgIndex + 1] : 'bench-chart-group-date-index';

const { DataSource } = requireBackend('typeorm');
const FakeTimers = requireBackend('@sinonjs/fake-timers');
const builtChart = file => import(pathToFileURL(resolve(root, 'packages/backend/built/core/chart', file)).href);
const { default: Chart } = await builtChart('core.js');

class BenchChart extends Chart {
	async tickMajor() { return {}; }
	async tickMinor() { return {}; }
}

const now = Date.UTC(2026, 2, 1, 12, 30);
const units = { hour: 60 * 60, day: 24 * 60 * 60 };
const spanStart = span => Math.floor(now / 1000 / units[span]) * units[span];
const scale = {
	hashtag: { hour: { spans: 1200, regular: 300, occasional: 500 }, day: { spans: 500, regular: 300, occasional: 700 } },
	// A long history of small spans.
	perUserDrive: { hour: { spans: 12000, regular: 10, occasional: 40 }, day: { spans: 300, regular: 300, occasional: 700 } },
};
const pool = 20000;
const groups = { active: 'activegrp0', gap: 'gapgroup00', retired: 'retiredgr0', stale: 'stalegrp00', none: 'nogroup000' };
const oldIndexes = {
	'__chart__hashtag': 'IDX_25a97c02003338124b2b75fdbc', '__chart_day__hashtag': 'IDX_8f589cf056ff51f09d6096f645',
	'__chart__per_user_drive': 'IDX_30bf67687f483ace115c5ca642', '__chart_day__per_user_drive': 'IDX_62aa5047b5aec92524f24c701d',
};
const newIndex = table => `IDX_${table}_group_date`;

const lines = [];
const print = (line = '') => { lines.push(line); console.log(line); };
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const ms = value => value >= 100 ? value.toFixed(0) : value >= 1 ? value.toFixed(1) : value.toFixed(3);
const mb = bytes => `${(Number(bytes) / 1024 / 1024).toFixed(1)} MB`;

const f = await fixture({ output: outputName });
const clock = FakeTimers.install({ now, toFake: ['Date'] });
let source;
try {
	const charts = {};
	for (const file of ['hashtag', 'per-user-drive']) {
		const module = await builtChart(`charts/entities/${file}.js`);
		charts[module.name] = { ...module };
	}

	let captured = null;
	const ignore = () => {};
	// One connection: a transaction opened with source.query() covers the queries the charts send.
	source = await new DataSource({
		type: 'postgres', host: f.db.host, port: f.db.port, username: f.db.user, password: f.db.password ?? '', database: f.name,
		entities: Object.values(charts).flatMap(({ entity }) => [entity.hour, entity.day]),
		extra: { max: 1, idleTimeoutMillis: 0 },
		logging: true,
		logger: { logQuery: (text, values) => captured?.push({ text, values }), logQueryError: ignore, logQuerySlow: ignore, logSchemaBuild: ignore, logMigration: ignore, log: ignore },
	}).initialize();
	const q = (text, values) => source.query(text, values);
	const capture = async run => {
		captured = [];
		try { return { result: await run(), sql: captured }; } finally { captured = null; }
	};

	const logs = [];
	for (const module of Object.values(charts)) {
		module.chart = new BenchChart(source, async () => ignore, { info: message => logs.push(message) }, module.name, module.schema, true);
		module.tables = { hour: module.entity.hour.options.name, day: module.entity.day.options.name };
	}
	const allTables = Object.values(charts).flatMap(({ tables }) => Object.values(tables));

	// Seed with the constraint, the old and the new index all in place.
	for (const table of allTables) await q(`CREATE UNIQUE INDEX "${oldIndexes[table]}" ON "${table}" ("date", "group")`);
	for (const [name, { tables }] of Object.entries(charts)) {
		for (const [span, table] of Object.entries(tables)) {
			const { spans, regular, occasional } = scale[name][span];
			const age = `s * ${units[span]}`;
			// Rows younger than two days still hold members of one or both counters, as after yesterday's clean().
			const [columns, values] = name === 'hashtag'
				? ['"___local_users", "___remote_users", "unique_temp___local_users", "unique_temp___remote_users"', `1, 2, CASE WHEN ${age} < 172800 AND s % 3 <> 0 THEN ARRAY['u000000001'] ELSE '{}' END, CASE WHEN ${age} < 172800 AND s % 3 <> 1 THEN ARRAY['u000000002', 'u000000003'] ELSE '{}' END`]
				: ['"___totalCount", "___totalSize", "___incCount", "___incSize"', 's, s * 10, 1, 10'];
			await q(`INSERT INTO "${table}" ("date", "group", ${columns})
				SELECT ${spanStart(span)} - ${age}, "group", ${values} FROM (
					SELECT s, substr(md5('g' || n), 1, 10) AS "group" FROM generate_series(1, ${spans}) s CROSS JOIN LATERAL (
						SELECT n FROM generate_series(1, ${regular}) n
						UNION ALL SELECT ${regular} + 1 + (s * ${occasional} + k) % ${pool} FROM generate_series(1, ${occasional}) k
					) members
					UNION ALL SELECT s, '${groups.active}' FROM generate_series(0, ${spans}) s
					UNION ALL SELECT s, '${groups.gap}' FROM unnest(ARRAY[4, ${spans} - 5]) s
					UNION ALL SELECT s, '${groups.retired}' FROM generate_series(${spans * 0.4}::int, ${spans}) s
					UNION ALL SELECT ${spans} - 5, '${groups.stale}'
				) rows ORDER BY s DESC, md5("group" || s)`);
			await q(`VACUUM (ANALYZE) "${table}"`);
			await q('CHECKPOINT');
		}
	}

	const size = async relation => Number((await q(`SELECT pg_relation_size($1::regclass) AS n`, [`"${relation}"`]))[0].n);
	const constraintOf = async table => (await q(`SELECT conname FROM pg_constraint WHERE conrelid = $1::regclass AND contype = 'u'`, [`"${table}"`]))[0].conname;
	print('### Rows and sizes (every index grown by inserts in time order)');
	print();
	print('| table | rows | heap | constraint (date, group) | old index (date, group) | new index (group, date) |');
	print('| --- | ---: | ---: | ---: | ---: | ---: |');
	for (const table of allTables) {
		const [{ n }] = await q(`SELECT count(*)::int AS n FROM "${table}"`);
		print(`| ${table} | ${n} | ${mb(await size(table))} | ${mb(await size(await constraintOf(table)))} | ${mb(await size(oldIndexes[table]))} | ${mb(await size(newIndex(table)))} |`);
	}

	/** Runs `run` with one set of indexes on `tables` and rolls everything back. */
	const withIndexes = async (state, tables, run) => {
		await q('BEGIN');
		try {
			for (const table of tables) {
				await q(`DROP INDEX "${state === 'before' ? newIndex(table) : oldIndexes[table]}"`);
				if (state === 'single') {
					await q(`ALTER TABLE "${table}" DROP CONSTRAINT "${await constraintOf(table)}"`);
				}
			}
			return await run();
		} finally {
			await q('ROLLBACK');
		}
	};

	const explain = async ({ text, values }) => (await q(`EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON) ${text}`, values))[0]['QUERY PLAN'][0];
	const flatten = node => [node, ...(node.Plans ?? []).flatMap(flatten)];
	const indexNames = Object.fromEntries((await Promise.all(allTables.map(async table => [
		[oldIndexes[table], '(date, group)'], [newIndex(table), '(group, date)'], [await constraintOf(table), '(date, group)'],
	]))).flat());
	/** What a plan did: the scan nodes, the index searches (skip scans), the buffers and the pages and WAL it wrote. */
	const facts = plan => {
		const nodes = flatten(plan.Plan);
		return {
			ms: plan['Execution Time'],
			buffers: plan.Plan['Shared Hit Blocks'] + plan.Plan['Shared Read Blocks'],
			dirtied: plan.Plan['Shared Dirtied Blocks'],
			wal: plan.Plan['WAL Bytes'] ?? 0,
			searches: nodes.reduce((sum, node) => sum + (node['Index Searches'] ?? 0), 0),
			plan: nodes.filter(node => /Scan|Sort/.test(node['Node Type'])).map(node => `${node['Node Type']}${node['Scan Direction'] === 'Backward' ? ' Backward' : ''}${node['Index Name'] ? ` ${indexNames[node['Index Name']] ?? 'primary key'}` : ''}`).join(' < '),
		};
	};
	const typical = async (statement, runs = 5) => {
		await explain(statement);
		const samples = [];
		for (let i = 0; i < runs; i++) samples.push(facts(await explain(statement)));
		return { ...samples.at(-1), ms: median(samples.map(sample => sample.ms)) };
	};

	const kind = text => {
		const where = text.slice(text.indexOf(' WHERE ') + 1);
		if (/BETWEEN/.test(where)) return 'range';
		if (/ORDER BY/.test(where) && /LIMIT 1/.test(where)) return / < /.test(where) ? 'latest row before the range' : 'latest row';
		return 'row of a span';
	};

	print();
	print('### Reads (median of 5)');
	for (const { chart, tables } of Object.values(charts)) {
		for (const [span, table] of Object.entries(tables)) {
			const repository = span === 'hour' ? chart.repositoryForHour : chart.repositoryForDay;
			const start = spanStart(span);
			const past = new Date((start - 200 * units[span]) * 1000);
			const reads = Object.entries(groups).flatMap(([label, group]) => [
				[label, () => chart.getLatestLog(group, span)],
				[label, () => chart.getChartRaw(span, 30, null, group)],
				[`${label}, past cursor`, () => chart.getChartRaw(span, 30, past, group)],
				[label, () => repository.findOneBy({ date: start, group })],
			]);
			// The order without a group is compared too.
			const ungrouped = [
				() => chart.getLatestLog(null, span),
				() => chart.getChartRaw(span, 30, null, null),
				() => repository.findOneBy({ date: start - units[span] }),
			];

			const observed = {};
			for (const state of ['before', 'after']) {
				observed[state] = await withIndexes(state, [table], async () => {
					const all = [];
					for (const [label, run] of reads) {
						const { result, sql } = await capture(run);
						all.push({ label, result, sql });
					}
					const order = [];
					for (const run of ungrouped) order.push(await capture(run));
					const plans = new Map();
					for (const { label, sql } of all) {
						for (const statement of sql) {
							const key = `${kind(statement.text)} | ${label}`;
							if (!plans.has(key)) plans.set(key, await typical(statement));
						}
					}
					return { all, order, plans };
				});
			}
			assert.deepEqual(observed.after.all, observed.before.all, `${table}: rows, chart values and SQL`);
			assert.deepEqual(observed.after.order, observed.before.order, `${table}: order without a group`);

			print();
			print(`\`${table}\``);
			print();
			print('| query | group | before: plan | buffers | searches | ms | after: plan | buffers | searches | ms |');
			print('| --- | --- | --- | ---: | ---: | ---: | --- | ---: | ---: | ---: |');
			for (const [key, before] of observed.before.plans) {
				const after = observed.after.plans.get(key);
				print(`| ${key} | ${before.plan} | ${before.buffers} | ${before.searches} | ${ms(before.ms)} | ${after.plan} | ${after.buffers} | ${after.searches} | ${ms(after.ms)} |`);
				// Groups with at most two rows must use the new index; the other plans are only reported.
				if (/^latest row( before the range)? \| (gap|stale|none)/.test(key)) {
					assert.match(after.plan, /\(group, date\)$/, `${table}: ${key}`);
					assert.ok(after.buffers <= 8, `${table}: ${key} read ${after.buffers} buffers`);
				}
			}
		}
	}

	/** Alternates the index sets, each time after a VACUUM and a checkpoint (so WAL includes full pages). */
	const compareWrites = async (tables, run, { rounds = 5, states = ['before', 'after'] } = {}) => {
		const samples = Object.fromEntries(states.map(state => [state, []]));
		for (let round = 0; round < rounds; round++) {
			for (const state of round % 2 ? states.toReversed() : states) {
				for (const table of tables) await q(`VACUUM "${table}"`);
				await q('CHECKPOINT');
				samples[state].push(await withIndexes(state, tables, run));
			}
		}
		return samples;
	};
	const writeHeader = () => {
		print('| write | indexes | ms | buffers | dirtied pages | WAL |');
		print('| --- | --- | ---: | ---: | ---: | ---: |');
	};
	const writeRows = (label, samples) => {
		for (const [state, all] of Object.entries(samples)) {
			const mid = key => median(all.map(sample => sample[key]));
			print(`| ${label} | ${state} | ${ms(mid('ms'))} | ${mid('buffers')} | ${mid('dirtied')} | ${mb(mid('wal'))} |`);
		}
	};

	print();
	print('### Writes (median of 5, rolled back)');
	print();
	writeHeader();
	const { chart: hashtagChart, tables: hashtagTables } = charts.hashtag;
	for (const [span, table] of Object.entries(hashtagTables)) {
		const { regular, occasional } = scale.hashtag[span];
		const insert = {
			text: `INSERT INTO "${table}" ("date", "group") SELECT ${spanStart(span) + units[span]}, substr(md5('g' || n), 1, 10) FROM generate_series(1, ${regular + occasional}) n ORDER BY md5(n::text)`,
			values: [],
		};
		writeRows(`insert one ${span} of ${regular + occasional} rows into ${table}`, await compareWrites([table], async () => facts(await explain(insert))));
	}
	const [{ sql: cleanSql }] = [await capture(async () => {
		await q('BEGIN');
		try { await hashtagChart.clean(); } finally { await q('ROLLBACK'); }
	})];
	const cleanStatements = cleanSql.filter(({ text }) => text.startsWith('UPDATE'));
	assert.equal(cleanStatements.length, 2);
	const checksum = table => q(`SELECT count(*)::int AS rows, sum(hashtextextended(t::text, 0)) AS hash FROM "${table}" t`);
	// The statement without the condition on rows that still have items.
	const everyRow = ({ text, values }) => {
		assert.match(text, / AND \(cardinality\(/);
		return { text: text.slice(0, text.indexOf(' AND (cardinality(')), values };
	};
	const cleanPlans = {};
	for (const [index, table] of Object.values(hashtagTables).entries()) {
		const statement = cleanStatements.find(({ text }) => text.includes(`"${table}"`));
		assert.ok(statement, `clean() statement ${index}`);
		const sums = new Set();
		const clean = variant => async () => {
			const result = facts(await explain(variant));
			sums.add(JSON.stringify(await checksum(table)));
			return result;
		};
		writeRows(`clean() of every row, ${table}`, await compareWrites([table], clean(everyRow(statement))));
		const samples = await compareWrites([table], clean(statement), { states: ['before', 'after', 'single'] });
		writeRows(`clean() of rows with items, ${table}`, samples);
		assert.equal(sums.size, 1, `${table}: rows after clean()`);
		cleanPlans[table] = Object.fromEntries(Object.entries(samples).map(([state, all]) => [state, all[0].plan]));
	}
	print();
	print('Scan of clean(): ' + Object.entries(cleanPlans).map(([table, plans]) => `\`${table}\` ${Object.entries(plans).map(([state, plan]) => `${state} ${plan}`).join('; ')}`).join('. '));

	// save() end to end: claims, inserts and updates of the hour and the day rows.
	const members = await q(`SELECT substr(md5('g' || n), 1, 10) AS "group" FROM generate_series(1, 400) n`);
	const saved = [...members.map(row => row.group), groups.active, groups.gap, groups.stale, ...Array.from({ length: 5 }, (_, i) => `newgroup${i}`)];
	print();
	print(`### save() of ${saved.length} groups (median of 5, one connection, rolled back)`);
	print();
	print('| indexes | ms | statements | buffers | WAL |');
	print('| --- | ---: | ---: | ---: | ---: |');
	/** Buffers and WAL of this connection so far; the counters are flushed outside transactions only. */
	const backendTotals = async () => {
		await q('SELECT pg_stat_force_next_flush()');
		const [row] = await q(`SELECT (SELECT sum(hits + reads)::int FROM pg_stat_get_backend_io(pg_backend_pid()) WHERE object = 'relation') AS buffers, (SELECT wal_bytes::int8 FROM pg_stat_get_backend_wal(pg_backend_pid())) AS wal`);
		return { buffers: Number(row.buffers), wal: Number(row.wal) };
	};
	const saveOnce = async () => {
		logs.length = 0;
		for (const group of saved) hashtagChart.commit({ 'local.users': ['u000000009'], 'remote.users': [] }, group);
		const started = performance.now();
		const { sql } = await capture(() => hashtagChart.save());
		const elapsed = performance.now() - started;
		const written = {};
		for (const [span, table] of Object.entries(hashtagTables)) {
			written[span] = await q(`SELECT "group", "___local_users", "___remote_users", "unique_temp___local_users" FROM "${table}" WHERE "date" = $1 ORDER BY "group"`, [spanStart(span)]);
		}
		return { ms: elapsed, statements: sql.length, outcome: { written, logs: [...logs].sort() } };
	};
	const saves = { before: [], after: [] };
	for (let round = 0; round < 5; round++) {
		for (const state of round % 2 ? ['after', 'before'] : ['before', 'after']) {
			for (const table of Object.values(hashtagTables)) await q(`VACUUM "${table}"`);
			await q('CHECKPOINT');
			const start = await backendTotals();
			const sample = await withIndexes(state, Object.values(hashtagTables), saveOnce);
			const end = await backendTotals();
			saves[state].push({ ...sample, buffers: end.buffers - start.buffers, wal: end.wal - start.wal });
		}
	}
	for (const [state, all] of Object.entries(saves)) {
		for (const { outcome } of all) assert.deepEqual(outcome, saves.before[0].outcome, `${state}: rows and logs written by save()`);
		const mid = key => median(all.map(sample => sample[key]));
		print(`| ${state} | ${ms(mid('ms'))} | ${all[0].statements} | ${mid('buffers')} | ${mb(mid('wal'))} |`);
	}

	const table = hashtagTables.hour;
	const byId = { text: `UPDATE "${table}" SET "___local_users" = "___local_users" + 1 WHERE id = $1`, values: [(await q(`SELECT id FROM "${table}" WHERE "group" = $1 ORDER BY date DESC LIMIT 1`, [groups.active]))[0].id] };
	print();
	writeHeader();
	writeRows('update one row by id', await compareWrites([table], async () => facts(await explain(byId)), { rounds: 9 }));

	print();
	print('### Rebuilt indexes and their growth');
	print();
	print('| `' + table + '` | new index (group, date) | old index (date, group) |');
	print('| --- | ---: | ---: |');
	const both = async label => print(`| ${label} | ${mb(await size(newIndex(table)))} | ${mb(await size(oldIndexes[table]))} |`);
	const built = {};
	for (const index of [newIndex(table), oldIndexes[table]]) {
		const started = performance.now();
		await q(`REINDEX INDEX "${index}"`);
		built[index] = performance.now() - started;
	}
	await both('rebuilt');
	const { spans, regular, occasional } = scale.hashtag.hour;
	for (const percent of [5, 10, 20]) {
		const from = spans * (percent === 5 ? 0 : percent / 200) + 2;
		await q(`INSERT INTO "${table}" ("date", "group")
			SELECT ${spanStart('hour')} + s * 3600, substr(md5('g' || n), 1, 10) FROM generate_series(${from}::int, ${spans * percent / 100 + 1}) s CROSS JOIN LATERAL (
				SELECT n FROM generate_series(1, ${regular}) n
				UNION ALL SELECT ${regular} + 1 + (${pool * spans} - s * ${occasional} + k) % ${pool} FROM generate_series(1, ${occasional}) k
			) members ORDER BY s, md5(n::text || s)`);
		await both(`rebuilt, then ${percent}% more rows`);
	}
	print();
	print(`Rebuild time: new ${ms(built[newIndex(table)])} ms, old ${ms(built[oldIndexes[table]])} ms.`);

	await writeFile(resolve(f.output, 'report.md'), lines.join('\n') + '\n');
	console.log(`\nWritten to ${f.output}/report.md`);
} finally {
	clock.uninstall();
	await source?.destroy();
	await f.stop();
}
