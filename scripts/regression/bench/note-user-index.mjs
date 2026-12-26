// Synthetic benchmark for IDX_note_userId_id on note ("userId", id).
//
// Query shape: the notes of one author in id order with a LIMIT (users/notes, the ActivityPub outbox,
// notes/search of a user, note export, account deletion). With only an index on ("userId") the planner
// may instead walk the primary key and filter by author, expecting to meet enough of the author's notes
// soon. When fewer notes than the LIMIT are left in that direction, the walk reads the rest of the table.
//
// The plan is chosen when the author's rows are overestimated, which this data provokes with the default
// planner settings and the statistics ANALYZE collects by itself: 400 authors write nearly everything and
// 15,000 authors wrote one note each, so the sample finds too few distinct authors, and every author
// outside the most common values is estimated at several hundred notes. Nothing is set by hand.
//
// Three index sets are compared on the same rows and statistics: ("userId") alone, both indexes, and
// ("userId", id) alone. For each, the responses of the real endpoints (compared byte for byte), their
// time, and EXPLAIN (ANALYZE, BUFFERS) of the statement TypeORM sent for them.
//
// Usage (maintenance-env only, after node scripts/regression/build.mjs):
//   node scripts/regression/bench/note-user-index.mjs [--output <name>]
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fixture } from '../harness.mjs';

const outArgIndex = process.argv.indexOf('--output');
const outputName = outArgIndex !== -1 && process.argv[outArgIndex + 1] ? process.argv[outArgIndex + 1] : 'bench-note-user-index';

const TOTAL = 1_000_000;
const SINGLE = { name: 'IDX_5b87d9d19127bd5d92026017a7', columns: '("userId")' };
const COMPOSITE = { name: 'IDX_note_userId_id', columns: '("userId", "id")' };
const indexSets = [
	{ key: '("userId")', present: [SINGLE] },
	{ key: 'both', present: [SINGLE, COMPOSITE] },
	{ key: '("userId", id)', present: [COMPOSITE] },
];

const userId = k => `u${String(k).padStart(9, '0')}`;
const authors = {
	dormant: userId(1), // 12 notes, the oldest of the table
	newcomer: userId(2), // 12 notes, the newest of the table
	scattered: userId(3), // 12 notes spread over the table
	heavy: userId(4), // 5% of all notes
	inactive: userId(5), // 1% of all notes, all in the oldest tenth
	typical: userId(1200), // one of the 400 authors
};
const VIEWER = userId(50);
const VIEWER_TOKEN = 'bt050'.padEnd(16, '0');
const LIST = 'l000000001';

const f = await fixture({ output: outputName });
const q = async (sql, params) => (await f.db.query(sql, params)).rows;
const median = values => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
const log = [];

async function seed() {
	await q(`SET session_replication_role = replica`);
	// Each index set builds its own after loading.
	await q(`DROP INDEX IF EXISTS "${SINGLE.name}", "${COMPOSITE.name}"`);
	await q(`INSERT INTO "user" (id, "createdAt", username, "usernameLower", host, token)
		SELECT 'u' || lpad(k::text, 9, '0'), '2020-01-01'::timestamptz + k * interval '1 min', 'bench' || k, 'bench' || k,
		       CASE WHEN k > 1000 AND k % 5 <> 0 THEN 'h' || (k % 500) || '.example' END,
		       CASE WHEN k = 50 THEN '${VIEWER_TOKEN}' END
		FROM (SELECT generate_series(1, 1400) UNION ALL SELECT generate_series(100001, 115000)) s(k)`);
	await q(`INSERT INTO user_profile ("userId", "userHost") SELECT id, host FROM "user" WHERE id LIKE 'u%'`);
	await q(`INSERT INTO drive_file (id, "createdAt", "userId", md5, name, type, size, "storedInternal", url, "isLink")
		SELECT 'f' || lpad(j::text, 9, '0'), '2020-06-01'::timestamptz + j * interval '1 s', '${authors.heavy}', md5(j::text),
		       'file-' || j || '.png', 'image/png', 1000, false, 'https://files.example/' || j || '.png', false
		FROM generate_series(0, 999) j`);
	// The author of every note first, so that replies and renotes can carry their target's author.
	await q(`CREATE TEMP TABLE authored AS
		SELECT i, 'u' || lpad((CASE
			WHEN i <= 96 AND i % 8 = 0 THEN 1
			WHEN i > ${TOTAL} - 96 AND i % 8 = 0 THEN 2
			WHEN i % 83333 = 41 THEN 3
			WHEN i % 20 = 1 THEN 4
			WHEN i <= ${TOTAL} / 10 AND i % 10 = 5 THEN 5
			WHEN i % 200 IN (7, 57, 157) THEN 100001 + (i / 200 * 3 + i % 200 / 57) % 15000
			ELSE 1001 + floor(400 * power((hashint8(i)::bigint + 2147483648) / 4294967296.0, 1.2)) END)::text, 9, '0') AS author
		FROM generate_series(1::bigint, ${TOTAL}::bigint) i`);
	await q(`CREATE UNIQUE INDEX ON authored (i)`);
	await q(`ANALYZE authored`);
	const step = TOTAL / 10;
	for (let from = 0; from < TOTAL; from += step) await q(`INSERT INTO note (id, "createdAt", "userId", "userHost", visibility, text, "replyId", "replyUserId", "replyUserHost", "renoteId", "renoteUserId", "renoteUserHost", "fileIds", "attachedFileTypes")
		SELECT 'n' || lpad(s.i::text, 10, '0'), '2021-01-01'::timestamptz + s.i * interval '15 s', s.author, u.host,
		       (CASE WHEN s.shown < 70 THEN 'public' WHEN s.shown < 90 THEN 'home' WHEN s.shown < 97 THEN 'followers' ELSE 'specified' END)::note_visibility_enum,
		       CASE WHEN s.kind <> 'renote' THEN 'note ' || s.i || ' ' || repeat(md5(s.i::text), 4) END,
		       CASE WHEN s.kind = 'reply' THEN 'n' || lpad(s.target::text, 10, '0') END,
		       CASE WHEN s.kind = 'reply' THEN t.author END, CASE WHEN s.kind = 'reply' THEN tu.host END,
		       CASE WHEN s.kind = 'renote' THEN 'n' || lpad(s.target::text, 10, '0') END,
		       CASE WHEN s.kind = 'renote' THEN t.author END, CASE WHEN s.kind = 'renote' THEN tu.host END,
		       CASE WHEN s.file THEN ARRAY['f' || lpad((s.i % 1000)::text, 9, '0')] ELSE '{}' END,
		       CASE WHEN s.file THEN ARRAY['image/png'] ELSE '{}' END
		FROM (
			SELECT i, author, greatest(1, i - 1 - (hashint8(i + 1)::bigint + 2147483648) % 5000) AS target,
			       (hashint8(i + 2)::bigint + 2147483648) % 100 AS shown,
			       CASE WHEN i < 6000 THEN 'note' WHEN i % 10 < 3 THEN 'reply' WHEN i % 7 = 0 THEN 'renote' ELSE 'note' END AS kind,
			       i % 11 = 0 AS file
			FROM authored WHERE i > ${from} AND i <= ${from + step}
		) s
		JOIN "user" u ON u.id = s.author
		JOIN authored t ON t.i = s.target
		JOIN "user" tu ON tu.id = t.author
		ORDER BY s.i`);
	await q(`DROP TABLE authored`);
	// The viewer mutes 50 authors, is blocked by 20, follows 100 and has a list of 20.
	const members = (prefix, from, count) => `SELECT '${prefix}' || lpad(j::text, 8, '0') AS id, '2021-01-01'::timestamptz AS at, 'u' || lpad((${from} + j)::text, 9, '0') AS member FROM generate_series(1, ${count}) j`;
	await q(`INSERT INTO muting (id, "createdAt", "muterId", "muteeId") SELECT id, at, '${VIEWER}', member FROM (${members('mt', 1000, 50)}) s`);
	await q(`INSERT INTO blocking (id, "createdAt", "blockerId", "blockeeId") SELECT id, at, member, '${VIEWER}' FROM (${members('bl', 1050, 20)}) s`);
	await q(`INSERT INTO following (id, "createdAt", "followerId", "followeeId", "followeeHost") SELECT s.id, s.at, '${VIEWER}', s.member, u.host FROM (${members('fl', 1100, 100)}) s JOIN "user" u ON u.id = s.member`);
	await q(`INSERT INTO user_list (id, "createdAt", "userId", name) VALUES ('${LIST}', '2021-01-01', '${VIEWER}', 'bench')`);
	await q(`INSERT INTO user_list_joining (id, "createdAt", "userId", "userListId") SELECT id, at, member, '${LIST}' FROM (${members('lj', 1300, 20)}) s`);
	await q(`RESET session_replication_role`);
	// Every index set is planned with the statistics of this ANALYZE.
	await q(`ALTER TABLE note SET (autovacuum_enabled = off)`);
	await q(`VACUUM (ANALYZE) "user", user_profile, drive_file, muting, blocking, following, user_list, user_list_joining, note`);
}

/** Builds the given author indexes anew, without the other one, and returns their build times and sizes. */
async function useIndexes(present) {
	await q(`DROP INDEX IF EXISTS "${SINGLE.name}", "${COMPOSITE.name}"`);
	const built = [];
	for (const { name, columns } of present) {
		const start = performance.now();
		await q(`CREATE INDEX "${name}" ON note ${columns}`);
		const ms = performance.now() - start;
		const [{ bytes }] = await q('SELECT pg_relation_size($1::regclass)::int AS bytes', [`"${name}"`]);
		built.push({ name, ms, bytes });
	}
	return built;
}

let requests = 0;
async function request({ path, params, viewer = false, get = false }, tag) {
	const headers = tag ? { 'x-regression-request': tag } : {};
	const response = get
		? await fetch(`${f.base}${path}`, { headers })
		: await fetch(`${f.base}${path}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(viewer ? { ...params, i: VIEWER_TOKEN } : params) });
	const body = await response.text();
	assert.equal(response.status, 200, `${path}: ${body.slice(0, 300)}`);
	return body;
}

/**
 * Values for the placeholders of a logged statement (the harness never records them): each is found by
 * the condition it appears in, and what is left can only be the viewer.
 */
function bind(text, { author, params = {}, viewer }) {
	const values = [];
	const conditions = [
		[/"note"\."id" < \$(\d+)/gi, params.untilId],
		[/"note"\."id" > \$(\d+)/gi, params.sinceId],
		[/"muteeId" != \$(\d+)/gi, author],
		[/ILIKE \$(\d+)/gi, `%${params.query}%`],
		[/"userListId" = \$(\d+)/gi, params.listId],
	];
	for (const [pattern, value] of conditions) {
		for (const [, n] of text.matchAll(pattern)) values[n - 1] ??= value;
	}
	const own = author && /"note"\."userId" = \$(\d+)/i.exec(text);
	if (own) values[own[1] - 1] ??= author;
	const count = Math.max(0, ...Array.from(text.matchAll(/\$(\d+)/g), match => Number(match[1])));
	for (let n = 0; n < count; n++) {
		if (values[n] !== undefined) continue;
		assert.ok(viewer, `No value for $${n + 1} in ${text}`);
		values[n] = VIEWER;
	}
	return values;
}

/** The scans of the outer note relation: which index, how many rows it read, how many it was expected to return. */
function noteScans(plan) {
	const scans = [];
	const visit = node => {
		if (node.Alias?.toLowerCase() === 'note' && /Scan$/.test(node['Node Type'])) {
			// A bitmap heap scan names its index in the bitmap index scan below it, or below a BitmapAnd.
			const index = node['Index Name'] ?? JSON.stringify(node.Plans ?? []).match(/"Index Name":"([^"]+)"/)?.[1] ?? 'none';
			const read = (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) * node['Actual Loops'];
			scans.push({ index, node: node['Node Type'], direction: node['Scan Direction'], read: Math.round(read), estimated: node['Plan Rows'] });
			return;
		}
		node.Plans?.forEach(visit);
	};
	visit(plan);
	return scans;
}

const indexNames = {
	[SINGLE.name]: '("userId")', [COMPOSITE.name]: '("userId", id)', PK_96d0c172a4fba276b1bbed43058: 'primary key',
	IDX_52ccc804d7c69037d558bac4c9: '("renoteId")', none: 'no index',
};

async function explain(label, sql, values) {
	const [row] = await q(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, values);
	const [{ Plan: plan, 'Execution Time': ms }] = row['QUERY PLAN'];
	const text = (await q(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, values)).map(r => r['QUERY PLAN']).join('\n');
	log.push(`### ${label}\n\n\`\`\`sql\n${sql}\n\`\`\`\n\n\`\`\`\n${text}\n\`\`\`\n`);
	return { ms, buffers: plan['Shared Hit Blocks'] + plan['Shared Read Blocks'], scans: noteScans(plan) };
}

const scanText = ({ ms, buffers, scans }) => `${scans.map(s => `${s.node}${s.direction === 'Backward' ? ' Backward' : ''} on ${indexNames[s.index] ?? s.index}: ${s.read} rows read`).join(' + ') || 'note not scanned'}, ${buffers} buffers, ${ms.toFixed(1)} ms`;

const table = (title, first, rows) => [`## ${title}`, '', `| ${first} | ${indexSets.map(set => set.key).join(' | ')} |`, `| --- |${indexSets.map(() => ' --- |').join('')}`, ...rows.map(cells => `| ${cells.join(' | ')} |`), ''].join('\n');

/** Every request of the endpoints, in each index set; the first statement that reads note is explained. */
async function measureRequests(cases, results) {
	for (const spec of cases) {
		const tag = `r${++requests}`;
		await request(spec);
		const body = await request(spec, tag);
		await f.idle();
		const { texts } = await f.queryLog(tag);
		const statement = texts.find(text => /FROM "note"/.test(text));
		const times = [];
		for (let run = 0; run < 3; run++) {
			const start = performance.now();
			assert.equal(await request(spec), body, `${spec.label}: a repeated read differs`);
			times.push(performance.now() - start);
		}
		const plan = await explain(`${results.key}: ${spec.label}`, statement, bind(statement, spec));
		results.requests[spec.label] = { body, ms: median(times), plan };
	}
}

/** Other statements that look notes up by author. */
const jobStatements = {
	'export or deletion, first 100': [`SELECT * FROM "note" "note" WHERE "note"."userId" = $1 ORDER BY "note"."id" ASC LIMIT 100`, a => [a.dormant]],
	'export or deletion, after the last': [`SELECT * FROM "note" "note" WHERE "note"."userId" = $1 AND "note"."id" > $2 ORDER BY "note"."id" ASC LIMIT 100`, a => [a.dormant, a.newest.dormant]],
	'COUNT of one author (heavy)': [`SELECT COUNT(1) AS "cnt" FROM "note" "note" WHERE "note"."userId" = $1`, a => [a.heavy]],
	'COUNT of one author (typical)': [`SELECT COUNT(1) AS "cnt" FROM "note" "note" WHERE "note"."userId" = $1`, a => [a.typical]],
	'users/stats counts (typical)': [`SELECT COUNT(*)::int, COUNT("note"."replyId")::int, COUNT("note"."renoteId")::int FROM "note" "note" WHERE "note"."userId" = $1`, a => [a.typical]],
	'IN list of 5 authors, unordered (no current caller)': [`SELECT "note"."id" FROM "note" "note" WHERE "note"."userId" IN ($1, $2, $3, $4, $5)`, () => [1200, 1210, 1220, 1230, 1240].map(userId)],
	'renotes of one note by one author': [`SELECT * FROM "note" "note" WHERE "note"."userId" = $1 AND "note"."renoteId" = $2`, a => [a.typical, a.renoted]],
};

/** Deletes an author in a rolled back transaction and returns the time the cascade took to find and delete the notes. */
async function cascade(author) {
	await q('BEGIN');
	try {
		const [row] = await q(`EXPLAIN (ANALYZE, FORMAT JSON) DELETE FROM "user" WHERE id = $1`, [author]);
		return row['QUERY PLAN'][0].Triggers.find(t => t['Constraint Name'] === 'FK_5b87d9d19127bd5d92026017a7b').Time;
	} finally {
		await q('ROLLBACK');
	}
}

/** Time and WAL of 50,000 new notes by random authors, rolled back. */
async function insertCost() {
	await q('CHECKPOINT');
	await q('BEGIN');
	try {
		await q('SET LOCAL session_replication_role = replica');
		const [{ lsn }] = await q('SELECT pg_current_wal_insert_lsn() AS lsn');
		const start = performance.now();
		await q(`INSERT INTO note (id, "createdAt", "userId", visibility, text)
			SELECT 'o' || lpad(i::text, 10, '0'), '2030-01-01'::timestamptz + i * interval '1 s', 'u' || lpad((1001 + (hashint8(i)::bigint + 2147483648) % 400)::text, 9, '0'), 'public', md5(i::text)
			FROM generate_series(1::bigint, 50000::bigint) i`);
		const ms = performance.now() - start;
		const [{ wal }] = await q('SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), $1)::bigint AS wal', [lsn]);
		return { ms, wal: Number(wal) };
	} finally {
		await q('ROLLBACK');
		await q('VACUUM note');
	}
}

try {
	console.time('seed');
	await seed();
	console.timeEnd('seed');

	const a = { ...authors, newest: {} };
	const window = {};
	for (const [who, id] of Object.entries(authors)) {
		const rows = await q(`SELECT id FROM note WHERE "userId" = $1 AND visibility IN ('public', 'home') ORDER BY id`, [id]);
		window[who] = { count: rows.length, oldest: rows[0], early: rows[4], late: rows.at(-5), newest: rows.at(-1) };
		a.newest[who] = rows.at(-1).id;
	}
	[{ renoted: a.renoted }] = await q(`SELECT "renoteId" AS renoted FROM note WHERE "userId" = $1 AND "renoteId" IS NOT NULL ORDER BY id DESC LIMIT 1`, [authors.typical]);

	const notesOf = (who, label, params, viewer) => ({ label: `${who}: ${label}`, path: '/api/users/notes', author: authors[who], params: { userId: authors[who], ...params }, viewer });
	const paging = ['dormant', 'newcomer', 'scattered', 'typical', 'heavy', 'inactive'].flatMap(who => [
		notesOf(who, 'first page', {}),
		notesOf(who, 'untilId, 4 older notes left', { untilId: window[who].early.id }),
		notesOf(who, 'sinceId, 4 newer notes left', { sinceId: window[who].late.id }),
		notesOf(who, 'untilId of the oldest, limit 1', { untilId: window[who].oldest.id, limit: 1 }),
		notesOf(who, 'sinceId of the newest, limit 1', { sinceId: window[who].newest.id, limit: 1 }),
	]);
	const loggedIn = [
		notesOf('dormant', 'first page, logged in', {}, true),
		notesOf('dormant', 'sinceId, logged in', { sinceId: window.dormant.late.id }, true),
		notesOf('newcomer', 'untilId, logged in', { untilId: window.newcomer.early.id }, true),
	];
	const filters = [
		notesOf('typical', 'withFiles', { withFiles: true }),
		notesOf('typical', 'includeReplies: false', { includeReplies: false }),
		notesOf('typical', 'includeMyRenotes: false', { includeMyRenotes: false }),
		notesOf('dormant', 'withFiles', { withFiles: true }),
	];
	const others = [
		{ label: 'dormant: outbox page', get: true, path: `/users/${authors.dormant}/outbox?page=true`, author: authors.dormant },
		{ label: 'dormant: outbox since the newest', get: true, path: `/users/${authors.dormant}/outbox?page=true&since_id=${window.dormant.newest.id}`, author: authors.dormant, params: { sinceId: window.dormant.newest.id } },
		{ label: 'dormant: notes/search', path: '/api/notes/search', author: authors.dormant, params: { userId: authors.dormant, query: 'note' }, viewer: true },
		{ label: 'viewer: notes/timeline', path: '/api/notes/timeline', params: {}, viewer: true },
		{ label: 'viewer: notes/user-list-timeline', path: '/api/notes/user-list-timeline', params: { listId: LIST }, viewer: true },
	];
	const groups = { 'Paging by id, anonymous': paging, 'Paging by id, logged in': loggedIn, 'Filters': filters, 'Other endpoints': others };

	// The first insert makes room in the indexes that every set shares; without it only the first set would pay for that.
	await insertCost();
	const all = [];
	for (const { key, present } of indexSets) {
		console.time(key);
		const results = { key, requests: {}, jobs: {} };
		all.push(results);
		results.built = await useIndexes(present);
		await measureRequests(Object.values(groups).flat(), results);
		for (const [label, [sql, values]] of Object.entries(jobStatements)) results.jobs[label] = await explain(`${key}: ${label}`, sql, values(a));
		results.jobs['cascade to the notes when deleting an author (typical)'] = { trigger: await cascade(authors.typical) };
		results.insert = await insertCost();
		console.timeEnd(key);
	}

	const [before, , after] = all;
	const differing = Object.keys(before.requests).filter(label => all.some(set => set.requests[label].body !== before.requests[label].body));
	const overestimated = before.requests['dormant: first page'].plan.scans[0];
	const report = [
		'# note ("userId", id)', '',
		`${TOTAL} notes; visible notes per author: ${Object.entries(window).map(([who, { count }]) => `${who} ${count}`).join(', ')}.`, '',
		`Statistics of note."userId" as ANALYZE left them: ${JSON.stringify((await q(`SELECT n_distinct, (SELECT count(DISTINCT "userId") FROM note)::int AS actual_distinct, array_length(most_common_vals::text::text[], 1) AS mcv, (SELECT sum(x) FROM unnest(most_common_freqs) x) AS mcv_share FROM pg_stats WHERE tablename = 'note' AND attname = 'userId'`))[0])}; estimate for the dormant author: ${overestimated.estimated} visible notes of 12.`, '',
		`Responses that differ between the index sets: ${differing.length ? differing.join('; ') : 'none'} (${Object.keys(before.requests).length} requests).`, '',
		...Object.entries(groups).map(([title, cases]) => table(title, 'request', cases.map(({ label }) => [label, ...all.map(set => `${scanText(set.requests[label].plan)}; API ${set.requests[label].ms.toFixed(1)} ms`)]))),
		table('Other statements by author', 'statement', Object.keys(before.jobs).map(label => [label, ...all.map(set => set.jobs[label].trigger === undefined ? scanText(set.jobs[label]) : `${set.jobs[label].trigger.toFixed(1)} ms`)])),
		table('Cost', '', [
			['size when built', ...all.map(set => set.built.map(({ name, bytes }) => `${indexNames[name]} ${(bytes / 2 ** 20).toFixed(1)} MiB (${(bytes / TOTAL).toFixed(1)} bytes a row)`).join(', '))],
			['build time', ...all.map(set => set.built.map(({ name, ms }) => `${indexNames[name]} ${ms.toFixed(0)} ms`).join(', '))],
			['insert of 50,000 notes', ...all.map(set => `${set.insert.ms.toFixed(0)} ms, ${(set.insert.wal / 2 ** 20).toFixed(1)} MiB of WAL`)],
		]),
	].join('\n');
	await writeFile(resolve(f.output, 'report.md'), report);
	await writeFile(resolve(f.output, 'explain.md'), log.join('\n'));
	console.log(report);

	assert.deepEqual(differing, [], 'The responses must not depend on the indexes');
	assert.ok(before.requests['dormant: first page'].plan.scans[0].read > TOTAL / 2, 'The data no longer provokes the primary key walk it is meant to show');
	const walks = paging.concat(loggedIn).filter(({ label }) => after.requests[label].plan.scans.some(s => s.index !== COMPOSITE.name && s.read > 1000));
	assert.deepEqual(walks.map(s => s.label), [], 'With ("userId", id) alone, paging must not walk the table');
} finally {
	await f.stop();
}
