import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { root } from '../harness.mjs';
import { remoteActor } from '../remote-actor.mjs';

/**
 * Chart values. Every write scenario adds to the charts, so no global value is
 * recorded as is: only deltas inside this domain's window, the groups this
 * domain owns (its users and its hashtag), and whether the values written by
 * tickCharts and resyncCharts equal the same quantities computed in SQL at the
 * same moment. Chart buffers are written on demand through fixture.chartsSave().
 * Remote follows (other domains count shared inboxes) and the processors run
 * in the last phase, which creates no notes.
 *
 * Not covered: the save on shutdown (the cluster smoke test stops the process).
 */
const AS = 'https://www.w3.org/ns/activitystreams';
const hashtag = 'wmchartstag';
const cleanGroup = 'wmchartsclean';
const day = 24 * 60 * 60;

const column = key => `___${key.replaceAll('.', '_')}`;
const tempColumn = key => `unique_temp___${key.replaceAll('.', '_')}`;
const hourTable = chart => `__chart__${chart.table}`;
const dayTable = chart => `__chart_day__${chart.table}`;
const numeric = value => value == null ? 0 : Number(value);
const spanStart = span => {
	const unit = span === 'hour' ? 60 * 60 : day;
	return Math.floor(Date.now() / 1000 / unit) * unit;
};

const entityFiles = ['notes', 'users', 'drive', 'active-users', 'hashtag', 'federation', 'per-user-notes', 'per-user-following', 'per-user-drive', 'per-user-reactions'];
// Retried deliveries left by other scenarios commit to ap_request, federation
// (stalled, deliveredInstances, inboxInstances) and instance at any time, so
// the local-activity window reads only these.
const globalCharts = ['notes', 'users', 'drive', 'active_users', 'hashtag'];
const perUserCharts = { notes: 'per_user_notes', following: 'per_user_following', drive: 'per_user_drive', reactions: 'per_user_reaction' };
/**
 * v12 behavior, pinned as is: a change to a drive file without an owner
 * (admin/emoji/copy, the importCustomEmojis job, admin/drive/cleanup) is
 * committed to per_user_drive under group null. Every other group updated in
 * the same save adds it to its own rows and drops it from the buffer; the save
 * of group null looks up the current hour and day rows without a group
 * condition, so it updates whichever row it finds, or, when the span has none
 * yet, inserts one without a group and rejects. Which of these happens depends
 * on timing, so a save that may meet such a change accepts this rejection (on
 * either table) and nothing else, and its outcome is not recorded.
 */
const ownerlessDriveRejection = /^null value in column "group" of relation "__chart(_day)?__per_user_drive" violates not-null constraint$/;

/** FederationChart.tickMinor as SQL. $1: the blocked hosts; $2: a host left out of the count, or null. */
const hostCount = (side, extra = '') => `SELECT count(DISTINCT f."${side}")::int AS n FROM following f
	WHERE f."${side}" IS NOT NULL AND NOT (f."${side}" = ANY($1::varchar[]))
	AND f."${side}" NOT IN (SELECT host FROM instance WHERE "isSuspended")
	AND f."${side}" IS DISTINCT FROM $2::varchar ${extra}`;
const activeCount = side => `SELECT count(i.id)::int AS n FROM instance i
	WHERE i.host IN (SELECT "${side}" FROM following WHERE "${side}" IS NOT NULL)
	AND NOT (i.host = ANY($1::varchar[])) AND NOT i."isSuspended"
	AND i."lastCommunicatedAt" > now() - interval '30 days'
	AND i.host IS DISTINCT FROM $2::varchar`;
const federationSql = {
	sub: hostCount('followeeHost'),
	pub: hostCount('followerHost'),
	pubsub: hostCount('followeeHost', 'AND f."followeeHost" IN (SELECT "followerHost" FROM following WHERE "followerHost" IS NOT NULL)'),
	subActive: activeCount('followeeHost'),
	pubActive: activeCount('followerHost'),
};
/** NotesChart and UsersChart tickMajor (resyncCharts) as SQL. */
const resyncSql = {
	notes: {
		'local.total': 'SELECT count(*)::int AS n FROM note WHERE "userHost" IS NULL',
		'remote.total': 'SELECT count(*)::int AS n FROM note WHERE "userHost" IS NOT NULL',
	},
	users: {
		'local.total': 'SELECT count(*)::int AS n FROM "user" WHERE host IS NULL',
		'remote.total': 'SELECT count(*)::int AS n FROM "user" WHERE host IS NOT NULL',
	},
};
// suspended is suspended after the follows; stale last communicated 31 days ago; blocked is in meta.blockedHosts during the tick.
const remoteKeys = ['mutual', 'oneway', 'suspended', 'stale', 'blocked'];
const remoteHost = key => `wm-charts-${key}.example.invalid`;

/**
 * Schema facts of each chart, read from the built entity modules and checked
 * against the hour and day tables: which keys are summed over rows, carried
 * into a new row (accumulate), unique sets or intersections.
 */
async function describeCharts(ctx) {
	const charts = {};
	for (const file of entityFiles) {
		const { name, schema, entity } = await import(pathToFileURL(resolve(root, 'packages/backend/built/core/chart/charts/entities', `${file}.js`)).href);
		assert.ok(entity?.day?.options?.columns, `${file}: entity schema options`);
		const keys = Object.keys(schema);
		const chart = {
			table: name.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`),
			grouped: entity.day.options.columns.group != null,
			keys,
			unique: keys.filter(key => schema[key].uniqueIncrement),
			intersection: keys.filter(key => schema[key].intersection),
			accumulate: keys.filter(key => schema[key].accumulate),
		};
		chart.additive = keys.filter(key => ![chart.unique, chart.intersection, chart.accumulate].some(list => list.includes(key)));
		for (const table of [hourTable(chart), dayTable(chart)]) {
			const present = new Set((await ctx.sql('SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1', [table])).map(row => row.name));
			const expected = ['date', ...(chart.grouped ? ['group'] : []), ...keys.map(column), ...chart.unique.map(tempColumn)];
			assert.deepEqual(expected.filter(name => !present.has(name)), [], `${table}: columns missing for the ${name} schema`);
		}
		charts[chart.table] = chart;
	}
	assert.deepEqual(Object.keys(federationSql), charts.federation.accumulate, 'federation keys written by tickCharts');
	for (const table of Object.keys(resyncSql)) assert.deepEqual(Object.keys(resyncSql[table]), charts[table].accumulate, `${table} keys written by resyncCharts`);
	for (const table of globalCharts) assert.ok(!charts[table].grouped || !charts[table].accumulate.length, `${table}: a grouped chart has no single latest row`);
	return charts;
}

/**
 * Additive keys summed over the rows (in date order); accumulate keys from the
 * latest row, since a new row starts from the previous one's value.
 */
function fold(chart, rows, keys = [...chart.additive, ...chart.accumulate]) {
	const latest = rows.at(-1);
	return Object.fromEntries(keys.map(key => [key, chart.accumulate.includes(key)
		? numeric(latest?.[column(key)])
		: rows.reduce((sum, row) => sum + numeric(row[column(key)]), 0)]));
}

/** For each unique key, the `ids` found in the union of the rows' temporary sets. */
function members(chart, rows, ids) {
	return Object.fromEntries(chart.unique.map(key => {
		const found = new Set(rows.flatMap(row => row[tempColumn(key)] ?? []));
		return [key, ids.filter(id => found.has(id))];
	}));
}

const dayRows = async (ctx, chart) => ctx.sql(`SELECT * FROM "${dayTable(chart)}" ORDER BY date${chart.grouped ? ', "group"' : ''}`);

const latestRow = async (ctx, table, group) => (await ctx.sql(`SELECT * FROM "${table}"${group ? ' WHERE "group" = $1' : ''} ORDER BY date DESC LIMIT 1`, group ? [group] : []))[0] ?? null;

/** The day rows of a group this domain owns, every key folded; null when the chart has no row for it. */
async function groupView(ctx, chart, group, ids) {
	const rows = await ctx.sql(`SELECT * FROM "${dayTable(chart)}" WHERE "group" = $1 ORDER BY date`, [group]);
	if (!rows.length) return null;
	const values = fold(chart, rows, chart.keys.filter(key => !chart.intersection.includes(key)));
	return chart.unique.length ? { ...values, members: members(chart, rows, ids) } : values;
}

const flatten = (value, prefix = '') => Object.entries(value ?? {}).flatMap(([key, item]) =>
	item && typeof item === 'object' && !Array.isArray(item) ? flatten(item, `${prefix}${key}.`) : [[`${prefix}${key}`, item]]);

/**
 * Compares the single value of every key that `endpoint` serves for the
 * current span with the table's latest row, gap-filled as getChart does when
 * that row belongs to an earlier span (accumulate keys carried, others 0).
 * The row and the span are read around the call; one retry when either moved.
 */
async function servedLatest(ctx, chart, span, endpoint, params = {}, group = null) {
	const table = span === 'hour' ? hourTable(chart) : dayTable(chart);
	for (let attempt = 0; attempt < 2; attempt++) {
		const start = spanStart(span);
		const before = await latestRow(ctx, table, group);
		const response = await ctx.call(endpoint, { span, limit: 1, ...params });
		const after = await latestRow(ctx, table, group);
		if (start !== spanStart(span) || !isDeepStrictEqual(before, after)) continue;
		if (response.status !== 200) return { status: response.status, body: ctx.errorBody(response.body) };
		const served = Object.fromEntries(flatten(response.body));
		const current = before?.date === start;
		const expected = Object.fromEntries(chart.keys.map(key => [key, before && (current || chart.accumulate.includes(key)) ? numeric(before[column(key)]) : 0]));
		const keysMatch = isDeepStrictEqual(Object.keys(served).sort(), [...chart.keys].sort());
		return {
			status: response.status,
			keysMatch,
			equal: keysMatch && chart.keys.every(key => Array.isArray(served[key]) && served[key].length === 1 && served[key][0] === expected[key]),
			valueTypes: [...new Set(Object.values(served).flat().map(value => typeof value))].sort(),
		};
	}
	throw new Error(`${endpoint}: the ${span} or its latest row changed during both attempts`);
}

/** Inserts a row with `values`; other NOT NULL columns without a default get 0 or an empty array. */
async function insertRow(ctx, table, values) {
	const columns = await ctx.sql(`SELECT column_name AS name, is_nullable = 'YES' AS nullable, column_default IS NOT NULL AS "hasDefault", data_type AS type
		FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1`, [table]);
	for (const name of Object.keys(values)) assert.ok(columns.some(row => row.name === name), `${table}: no column ${name}`);
	const row = { ...values };
	for (const { name, nullable, hasDefault, type } of columns) {
		if (Object.hasOwn(row, name) || nullable || hasDefault) continue;
		if (type === 'ARRAY') row[name] = [];
		else if (['smallint', 'integer', 'bigint'].includes(type)) row[name] = 0;
		else assert.fail(`${table}.${name}: NOT NULL ${type} without a default`);
	}
	const names = Object.keys(row);
	await ctx.sql(`INSERT INTO "${table}" (${names.map(name => `"${name}"`).join(', ')}) VALUES (${names.map((_, index) => `$${index + 1}`).join(', ')})`, names.map(name => row[name]));
}

async function must(ctx, endpoint, params, user) {
	const response = await ctx.call(endpoint, params, user);
	assert.ok([200, 204].includes(response.status), `${endpoint}: ${response.status} ${JSON.stringify(response.body).slice(0, 300)}`);
	return response.body;
}

async function post(ctx, user, params, label) {
	const { createdNote } = await must(ctx, 'notes/create', params, user);
	return ctx.alias(createdNote.id, `n:wm:${label}`);
}

async function upload(ctx, user, label) {
	const form = new FormData();
	form.set('file', new Blob([ctx.uniquePng(`wm ${label}`)], { type: 'image/png' }), `${label}.png`);
	const file = await must(ctx, 'drive/files/create', form, user);
	return ctx.alias(file.id, `f:wm:${label}`);
}

/** Runs `action` with the deliver queue paused and drops the `type` activity it queues for `userId` (.invalid inboxes retry for hours). */
async function withoutDelivery(ctx, userId, type, action) {
	let jobs = [];
	try {
		jobs = await ctx.jobs.capture(ctx.queues.deliver, action, { match: job => job.data.user?.id === userId && job.data.content?.type === type });
	} finally {
		await ctx.jobs.remove(jobs);
		await ctx.jobs.release(ctx.queues.deliver);
	}
}

/** A remote actor on wm-charts-<key>.example.invalid that `local` follows (accepted), and that follows `local` unless one-way. */
async function remotePeer(ctx, local, key) {
	const remote = await remoteActor(ctx.f, {
		id: ctx.alias(`wmchartsremote${key}`, `u:wm:charts-remote-${key}`), instanceId: ctx.alias(`wmchartsinst${key}`, `instance:wm:charts-${key}`),
		username: `wmcharts${key}`, host: remoteHost(key), template: ctx.seed.users.stranger.id, inbox: ctx.queues.inbox,
	});
	await withoutDelivery(ctx, local.id, 'Follow', () => must(ctx, 'following/create', { userId: remote.id }, local));
	const follow = { type: 'Follow', id: `${ctx.f.base}/follows/${local.id}/${remote.id}`, actor: `${ctx.f.base}/users/${local.id}`, object: remote.uri };
	await remote.post({ '@context': AS, id: `${remote.uri}/accepts/${local.id}`, type: 'Accept', actor: remote.uri, object: follow });
	if (key !== 'oneway') {
		await withoutDelivery(ctx, local.id, 'Accept', () => remote.post({ '@context': AS, id: `${remote.uri}/follows/${local.id}`, type: 'Follow', actor: remote.uri, object: `${ctx.f.base}/users/${local.id}` }));
	}
	return remote;
}

export default {
	name: 'charts',
	scenarios(ctx) {
		const state = {};
		let described;
		const chartsOf = async () => described ??= await describeCharts(ctx);
		/** Writes the chart buffers; `ownerless` accepts the per_user_drive rejection of ownerlessDriveRejection, and only that. */
		const save = async ({ ownerless = false } = {}) => {
			assert.equal(typeof ctx.f.chartsSave, 'function', 'the charts domain needs fixture.chartsSave()');
			const { errors } = await ctx.f.chartsSave({ allowErrors: ownerless });
			assert.deepEqual(errors.filter(message => !ownerlessDriveRejection.test(message)), [], 'Chart saves failed');
		};
		const sqlCount = async (text, params) => (await ctx.sql(text, params))[0].n;

		return [
			{
				name: 'charts accumulate local activity',
				run: async () => {
					const charts = await chartsOf();
					// Earlier domains leave ownerless drive changes in the buffer. A group saved
					// with them takes them out of it (see ownerlessDriveRejection), so this
					// domain saves one of its own before the users it records exist.
					await upload(ctx, await ctx.signup('chartsflush'), 'charts-flush');
					await save({ ownerless: true });
					const before = await Promise.all(globalCharts.map(table => dayRows(ctx, charts[table])));
					const a = state.chartsa = await ctx.signup('chartsa');
					const b = await ctx.signup('chartsb');
					// Per-user note and reaction charts count only a user whose followersCount is
					// non-zero in the token cache, filled by the first authenticated call: chartsb
					// follows chartsa before chartsa's first call (v12 behavior, pinned as is).
					await must(ctx, 'following/create', { userId: a.id }, b);
					// Drive sizes are added in kilobytes to integer columns and round per save,
					// so every drive change is saved on its own.
					const kept = await upload(ctx, a, 'charts-a');
					await save();
					const deleted = await upload(ctx, b, 'charts-b');
					await save();
					await must(ctx, 'drive/files/delete', { fileId: deleted }, b);
					await save();
					const publicNote = await post(ctx, a, { text: 'wm charts public' }, 'charts-public');
					const reply = await post(ctx, b, { text: 'wm charts reply', replyId: publicNote }, 'charts-reply');
					await post(ctx, b, { renoteId: publicNote }, 'charts-renote');
					await post(ctx, a, { text: 'wm charts file', fileIds: [kept] }, 'charts-file');
					await post(ctx, a, { text: `wm charts #${hashtag}` }, 'charts-tag');
					await must(ctx, 'notes/reactions/create', { noteId: reply, reaction: '👍' }, a);
					await must(ctx, 'notes/reactions/create', { noteId: publicNote, reaction: '👍' }, b);
					await must(ctx, 'notes/timeline', { limit: 1 }, a);
					await save();
					const after = await Promise.all(globalCharts.map(table => dayRows(ctx, charts[table])));

					const ours = [a.id, b.id];
					const totals = Object.fromEntries(globalCharts.map((table, index) => {
						const chart = charts[table];
						const view = {};
						if (chart.additive.length || chart.accumulate.length) {
							const [from, to] = [fold(chart, before[index]), fold(chart, after[index])];
							view.delta = Object.fromEntries(Object.keys(to).map(key => [key, to[key] - from[key]]));
						}
						if (chart.unique.length) view.members = members(chart, after[index], ours);
						return [table, view];
					}));
					const perUser = {};
					for (const [label, user] of [['chartsa', a], ['chartsb', b]]) {
						perUser[label] = {};
						for (const [name, table] of Object.entries(perUserCharts)) perUser[label][name] = await groupView(ctx, charts[table], user.id, ours);
					}
					return { totals, hashtag: await groupView(ctx, charts.hashtag, hashtag, ours), perUser };
				},
			},
			{
				// Remote follows: the late phase counts every remote shared inbox.
				name: 'chart tick and resync match the database',
				phase: 'last',
				run: async () => {
					const charts = await chartsOf();
					const local = await ctx.signup('chartsfed');
					for (const key of remoteKeys) await remotePeer(ctx, local, key);
					await must(ctx, 'admin/federation/update-instance', { host: remoteHost('suspended'), isSuspended: true }, ctx.seed.users.admin);
					// Every inbox request sets lastCommunicatedAt, so this follows the last one.
					await ctx.sql(`UPDATE instance SET "lastCommunicatedAt" = now() - interval '31 days' WHERE host = $1`, [remoteHost('stale')]);
					const relations = {};
					for (const key of remoteKeys) {
						[relations[key]] = await ctx.sql(`SELECT
							EXISTS (SELECT 1 FROM following WHERE "followerId" = $1 AND "followeeHost" = $2) AS "localFollows",
							EXISTS (SELECT 1 FROM following WHERE "followeeId" = $1 AND "followerHost" = $2) AS "followsLocal",
							(SELECT "isSuspended" FROM instance WHERE host = $2) AS suspended,
							(SELECT "lastCommunicatedAt" > now() - interval '30 days' FROM instance WHERE host = $2) AS "communicatedWithin30Days"`, [local.id, remoteHost(key)]);
					}
					// Buffered increments saved after the resync would be added on top of its values.
					// admin/drive/cleanup (an earlier domain, same phase) leaves ownerless drive changes.
					await save({ ownerless: true });
					// Read before withMeta restores blockedHosts: the hourly cron tick would rewrite the row.
					const checked = await ctx.withMeta({ blockedHosts: [remoteHost('blocked')] }, async () => {
						const jobs = {};
						for (const name of ['tickCharts', 'resyncCharts']) jobs[name] = (await ctx.jobs.inject(ctx.queues.system, name, {})).status;
						const [{ blockedHosts }] = await ctx.sql('SELECT "blockedHosts" FROM meta');
						assert.ok(blockedHosts.includes(remoteHost('blocked')), 'blockedHosts applied');
						const count = (key, host = null) => sqlCount(federationSql[key], [blockedHosts, host]);

						const federation = charts.federation;
						const rows = { hour: await latestRow(ctx, hourTable(federation)), day: await latestRow(ctx, dayTable(federation)) };
						const expected = {};
						for (const key of federation.accumulate) expected[key] = await count(key);
						const matches = Object.fromEntries(Object.entries(rows).map(([span, row]) => [span,
							Object.fromEntries(federation.accumulate.map(key => [key, row != null && numeric(row[column(key)]) === expected[key]]))]));
						// A host is counted when leaving it out of the SQL lowers the chart's value by one.
						const hosts = {};
						for (const key of remoteKeys) {
							hosts[key] = {};
							for (const name of federation.accumulate) hosts[key][name] = numeric(rows.hour?.[column(name)]) - await count(name, remoteHost(key)) === 1;
						}

						const resync = {};
						for (const [table, queries] of Object.entries(resyncSql)) {
							const chart = charts[table];
							const resynced = { hour: await latestRow(ctx, hourTable(chart)), day: await latestRow(ctx, dayTable(chart)) };
							resync[table] = {};
							for (const [span, row] of Object.entries(resynced)) {
								resync[table][span] = {};
								for (const [key, text] of Object.entries(queries)) resync[table][span][key] = row != null && numeric(row[column(key)]) === await sqlCount(text);
							}
						}
						return { jobs, federation: matches, hosts, resync };
					});
					return { relations, ...checked };
				},
			},
			{
				// Window: (now - 3 days, now - 1 day). Rows two and four days before the current hour stay inside and outside it.
				name: 'cleanCharts clears unique temporaries only inside its window',
				phase: 'last',
				run: async () => {
					const chart = (await chartsOf()).hashtag;
					const [temp, count] = [tempColumn('local.users'), column('local.users')];
					const hour = spanStart('hour');
					const dates = { twoDaysAgo: hour - 2 * day, fourDaysAgo: hour - 4 * day };
					const tables = { hour: hourTable(chart), day: dayTable(chart) };
					const read = async (table, date) => (await ctx.sql(`SELECT cardinality("${temp}") AS members, "${count}" AS count FROM "${table}" WHERE "group" = $1 AND date = $2`, [cleanGroup, date]))[0];
					try {
						for (const table of Object.values(tables)) {
							for (const date of Object.values(dates)) {
								await insertRow(ctx, table, { date, group: cleanGroup, [temp]: ['wmchartscleanmember'], [count]: 1 });
								assert.equal((await read(table, date))?.members, 1, `${table}: synthetic row`);
							}
						}
						const job = await ctx.jobs.inject(ctx.queues.system, 'cleanCharts', {});
						const rows = {};
						for (const [span, table] of Object.entries(tables)) {
							rows[span] = {};
							for (const [name, date] of Object.entries(dates)) {
								const row = await read(table, date);
								rows[span][name] = { tempCleared: row?.members === 0, countKept: numeric(row?.count) === 1 };
							}
						}
						return { job: job.status, rows };
					} finally {
						for (const table of Object.values(tables)) await ctx.sql(`DELETE FROM "${table}" WHERE "group" = $1`, [cleanGroup]);
					}
				},
			},
			{
				// After the tick scenario, which wrote the current hour's federation row.
				name: 'charts API serves the saved hour',
				phase: 'last',
				run: async () => {
					const charts = await chartsOf();
					assert.ok(state.chartsa, 'chartsa from the local activity scenario');
					return {
						federation: await servedLatest(ctx, charts.federation, 'hour', 'charts/federation'),
						userNotes: await servedLatest(ctx, charts.per_user_notes, 'day', 'charts/user/notes', { userId: state.chartsa.id }, state.chartsa.id),
					};
				},
			},
		];
	},
};
