// Synthetic EXPLAIN and real API benchmark for:
// 1. QueryService.generateMutedNoteQuery: NOT IN (SELECT ...) -> NOT EXISTS anti-join
// 2. Pure-renote poll check in notes/timeline, notes/hybrid-timeline, notes/user-list-timeline,
//    and users/notes: 0 < (SELECT COUNT(*) FROM poll WHERE poll."noteId" = note.id) -> note.hasPoll = TRUE
//
// Compares BEFORE and AFTER SQL shapes on the exact same 1.5M-note / 350k-muted_note dataset
// (asserting exact row/order equality and capturing EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)),
// and times all 6 real API endpoints (median of 11 runs after 3 warmups for fast queries;
// adaptive run count when an unoptimized BEFORE query takes multiple seconds per call).
//
// Usage (maintenance-env only, after node scripts/regression/build.mjs):
//   node scripts/regression/bench/timeline-muted-note-and-poll.mjs
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fixture } from '../harness.mjs';

const outArgIndex = process.argv.indexOf('--output');
const outputName = outArgIndex !== -1 && process.argv[outArgIndex + 1]
	? process.argv[outArgIndex + 1]
	: 'bench-timeline-muted-note-and-poll';
const allowTimeout = process.argv.includes('--allow-timeout');

const f = await fixture({ output: outputName });
const out = [];
const mismatches = [];
const q = async (sql, params) => (await f.db.query(sql, params)).rows;
const token = k => `bt${String(k).padStart(3, '0')}`.padEnd(16, '0');
const call = async (endpoint, params, k = null) => {
	const body = k == null ? params : { ...params, i: token(k) };
	const response = await fetch(`${f.base}/api/${endpoint}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});
	return { status: response.status, body: await response.json() };
};

const explain = async (label, sql, params) => {
	const rows = await q(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${sql}`, params);
	out.push(`### ${label}\n\`\`\`\n${rows.map(row => row['QUERY PLAN']).join('\n')}\n\`\`\`\n`);
};

const timeSql = async (sql, params) => {
	const t0 = performance.now();
	const first = await q(sql, params);
	const probeMs = performance.now() - t0;
	if (probeMs >= 1500) {
		return { rows: first, medianMs: probeMs, runs: 1 };
	}
	const warmups = probeMs >= 250 ? 1 : 2;
	const runs = probeMs >= 250 ? 5 : 9;
	for (let i = 0; i < warmups; i++) await q(sql, params);
	const times = [];
	for (let i = 0; i < runs; i++) {
		const start = performance.now();
		await q(sql, params);
		times.push(performance.now() - start);
	}
	times.sort((a, b) => a - b);
	return { rows: first, medianMs: times[Math.floor(runs / 2)], runs };
};

const compareSql = async (title, shapes, cases) => {
	console.log(`SQL: ${title}`);
	out.push(`## ${title}\n`);
	const header = '| case | ' + shapes.map(([name]) => name).join(' | ') + ' |';
	const sep = '| --- |' + shapes.map(() => ' --- |').join('');
	const table = [header, sep];
	for (const [label, params] of cases) {
		const cells = [];
		let expected;
		for (const [name, sql] of shapes) {
			const { rows, medianMs, runs } = await timeSql(sql, params);
			const ids = rows.map(r => r.id);
			if (expected === undefined) expected = ids;
			else if (JSON.stringify(ids) !== JSON.stringify(expected)) {
				mismatches.push(`${title} / ${label} / ${name}: ${JSON.stringify(ids)} != ${JSON.stringify(expected)}`);
			}
			const runTag = runs === 9 ? '' : `, n=${runs}`;
			cells.push(`${medianMs.toFixed(2)} ms (${ids.length} rows${runTag})`);
			await explain(`${title} / ${label} / ${name}`, sql, params);
		}
		table.push(`| ${label} | ${cells.join(' | ')} |`);
	}
	out.splice(out.findIndex(s => s === `## ${title}\n`) + 1, 0, table.join('\n') + '\n');
};

const TOTAL_NOTES = 1_500_000;
const U1 = 'u000000001'; // 350k muted_note, 50 followed users, owns list L1 (overflows default 4MB work_mem)
const U2 = 'u000000002'; // 0 muted_note, same 50 followed users (zero-regression check)
const U3 = 'u000000003'; // prolific author with 5,000 consecutive pure renotes + 3 poll-only quotes
const U4 = 'u000000004'; // 40k muted_note, same 50 followed users (fits in 4MB work_mem as Hashed SubPlan)
const L1 = 'l000000001';
const UNTIL_TIMELINE_RENOTES = 'n0001495001';
const UNTIL_USER_RENOTES = 'n0001490001';
// Chosen with remainders mod 3 = (0, 1, 2) to cover all 3 include*Renotes=false clauses,
// and not divisible by 4 so none are muted for u1.
const TIMELINE_POLL_QUOTES = ['n0001494001', 'n0001492502', 'n0001491003'];
const USER_POLL_QUOTES = ['n0001489001', 'n0001487502', 'n0001486003'];

try {
	await q(`SET session_replication_role = replica`);
	await q(`SET maintenance_work_mem = '512MB'`);
	console.time('load');

	// 100k users: u1..u10 local, u11..u60 followees (even local, odd remote), others 20% local / 80% remote.
	await q(`INSERT INTO "user" (id, "createdAt", username, "usernameLower", host, token)
		SELECT 'u' || lpad(k::text, 9, '0'),
		       '2020-01-01'::timestamptz + k * interval '1 min',
		       'bench' || k,
		       'bench' || k,
		       CASE
		           WHEN k <= 10 THEN NULL
		           WHEN k <= 60 THEN CASE WHEN k % 2 = 0 THEN NULL ELSE 'h' || (k % 20) || '.example' END
		           WHEN k % 5 = 0 THEN NULL
		           ELSE 'h' || (k % 2000) || '.example'
		       END,
		       CASE WHEN k <= 10 THEN rpad('bt' || lpad(k::text, 3, '0'), 16, '0') END
		FROM generate_series(1, 100000) k`);
	await q(`INSERT INTO user_profile ("userId", "userHost")
		SELECT id, host FROM "user" WHERE id LIKE 'u%'`);

	// u1, u2, and u4 all follow u11..u60 (50 users each).
	await q(`INSERT INTO following (id, "createdAt", "followerId", "followeeId", "followerHost", "followeeHost")
		SELECT 'fl' || who || lpad(j::text, 6, '0'),
		       '2021-01-01'::timestamptz,
		       'u00000000' || who,
		       'u' || lpad((10 + j)::text, 9, '0'),
		       NULL,
		       CASE WHEN (10 + j) % 2 = 0 THEN NULL ELSE 'h' || ((10 + j) % 20) || '.example' END
		FROM generate_series(1, 50) j, (VALUES (1), (2), (4)) w(who)`);

	// u1 owns user list L1 containing u1 + u11..u30 (21 members).
	await q(`INSERT INTO user_list (id, "createdAt", "userId", name)
		VALUES ('${L1}', '2021-01-01'::timestamptz, '${U1}', 'bench-list')`);
	await q(`INSERT INTO user_list_joining (id, "createdAt", "userId", "userListId")
		SELECT 'lj' || lpad(k::text, 8, '0'), '2021-01-01'::timestamptz, uid, '${L1}'
		FROM (
			SELECT 0 AS k, '${U1}' AS uid
			UNION ALL
			SELECT j AS k, 'u' || lpad((10 + j)::text, 9, '0') AS uid FROM generate_series(1, 20) j
		) s`);

	// Seed 1,500,000 notes in 5 deterministic bands:
	//   Band 1 (1..1,480,000): background notes (20% pure renotes, 5% polls, mix of followed/local/remote/u3).
	//   Band 2 (1,480,001..1,485,000): normal public notes from u1, u3, u11..u60, and general users.
	//   Band 3 (1,485,001..1,490,000): 5,000 consecutive pure renotes by u3 (+ 3 poll-only quote renotes).
	//   Band 4 (1,490,001..1,495,000): 5,000 consecutive pure renotes by u1 and u11..u20 (1/3 by u1,
	//     1/3 renoting u1, 1/3 renoting local users) + 3 poll-only quote renotes.
	//   Band 5 (1,495,001..1,500,000): newest 5,000 realistic notes (~25% muted for u1).
	//
	// Anchor target notes at start of Band 2 (guaranteed non-renotes, public):
	//   n0001480001 -> author u1 (local)
	//   n0001480002 -> author u12 (local followee)
	//   n0001480003 -> author u11 (remote followee)
	await q(`INSERT INTO note (
			id, "createdAt", "userId", "userHost", visibility, text,
			"renoteId", "renoteUserId", "renoteUserHost", "hasPoll"
		)
		SELECT
			'n' || lpad(i::text, 10, '0') AS id,
			'2021-01-01'::timestamptz + i * interval '10 s' AS "createdAt",
			'u' || lpad(uid_num::text, 9, '0') AS "userId",
			CASE
				WHEN uid_num <= 10 THEN NULL
				WHEN uid_num <= 60 THEN CASE WHEN uid_num % 2 = 0 THEN NULL ELSE 'h' || (uid_num % 20) || '.example' END
				WHEN uid_num % 5 = 0 THEN NULL
				ELSE 'h' || (uid_num % 2000) || '.example'
			END AS "userHost",
			'public'::note_visibility_enum AS visibility,
			txt AS text,
			rn_id AS "renoteId",
			rn_uid AS "renoteUserId",
			rn_host AS "renoteUserHost",
			has_poll AS "hasPoll"
		FROM (
			SELECT
				i,
				CASE
					WHEN i = 1480001 THEN 1
					WHEN i = 1480002 THEN 12
					WHEN i = 1480003 THEN 11
					WHEN i BETWEEN 1480004 AND 1485000 THEN
						CASE
							WHEN i % 10 = 0 THEN 1
							WHEN i % 10 = 1 THEN 3
							WHEN i % 10 < 7 THEN 11 + (i % 50)
							ELSE 61 + (i % 500)
						END
					WHEN i BETWEEN 1485001 AND 1490000 THEN 3
					WHEN i BETWEEN 1490001 AND 1495000 THEN
						CASE
							WHEN i % 3 = 0 THEN 1
							ELSE 11 + (i % 10)
						END
					WHEN i > 1495000 THEN
						CASE
							WHEN i % 20 = 0 THEN 1
							WHEN i % 20 = 1 THEN 3
							WHEN i % 5 = 0 THEN 11 + (i % 50)
							ELSE 61 + ((i * 7919) % 99939)
						END
					ELSE
						CASE
							WHEN i % 50 = 0 THEN 1
							WHEN i % 50 = 1 THEN 3
							WHEN i % 10 = 0 THEN 11 + (i % 50)
							ELSE 61 + ((i * 7919) % 99939)
						END
				END AS uid_num,
				CASE
					WHEN i BETWEEN 1485001 AND 1495000 THEN NULL
					WHEN (i <= 1480000 OR i > 1495000) AND i > 10 AND i % 5 = 0 THEN NULL
					ELSE 'note ' || i
				END AS txt,
				CASE
					WHEN i BETWEEN 1485001 AND 1490000 THEN 'n0001480002'
					WHEN i BETWEEN 1490001 AND 1495000 THEN
						CASE
							WHEN i % 3 = 0 THEN 'n0001480003'
							WHEN i % 3 = 1 THEN 'n0001480001'
							ELSE 'n0001480002'
						END
					WHEN (i <= 1480000 OR i > 1495000) AND i > 10 AND i % 5 = 0 THEN 'n' || lpad((i - 1)::text, 10, '0')
					ELSE NULL
				END AS rn_id,
				CASE
					WHEN i BETWEEN 1485001 AND 1490000 THEN 'u000000012'
					WHEN i BETWEEN 1490001 AND 1495000 THEN
						CASE
							WHEN i % 3 = 0 THEN 'u000000011'
							WHEN i % 3 = 1 THEN 'u000000001'
							ELSE 'u000000012'
						END
					WHEN (i <= 1480000 OR i > 1495000) AND i > 10 AND i % 5 = 0 THEN 'u000000012'
					ELSE NULL
				END AS rn_uid,
				CASE
					WHEN i BETWEEN 1485001 AND 1490000 THEN NULL
					WHEN i BETWEEN 1490001 AND 1495000 THEN
						CASE
							WHEN i % 3 = 0 THEN 'h11.example'
							ELSE NULL
						END
					ELSE NULL
				END AS rn_host,
				CASE
					WHEN i IN (1486003, 1487502, 1489001, 1491003, 1492502, 1494001) THEN true
					WHEN i BETWEEN 1485001 AND 1495000 THEN false
					WHEN i % 20 = 2 THEN true
					ELSE false
				END AS has_poll
			FROM generate_series(1::bigint, ${TOTAL_NOTES}::bigint) i
		) s`);

	// Insert a matching poll row for every note with hasPoll = true (~75k rows).
	await q(`INSERT INTO poll ("noteId", "expiresAt", multiple, choices, votes, "noteVisibility", "userId", "userHost")
		SELECT id, NULL, false, ARRAY['yes', 'no']::varchar[], ARRAY[0, 0]::integer[], visibility::text::poll_notevisibility_enum, "userId", "userHost"
		FROM note
		WHERE "hasPoll" = true`);

	// 350,000 muted_note rows for u1 (every 4th note from 100,004..1,500,000, including Band 5),
	// and 40,000 muted_note rows for u4 (every 4th note from 1,340,004..1,500,000, fitting in 4MB work_mem).
	await q(`INSERT INTO muted_note (id, "noteId", "userId", reason)
		SELECT 'mn1' || lpad(g::text, 8, '0'),
		       'n' || lpad((100000 + g * 4)::text, 10, '0'),
		       '${U1}',
		       'word'::muted_note_reason_enum
		FROM generate_series(1, 350000) g
		UNION ALL
		SELECT 'mn4' || lpad(g::text, 8, '0'),
		       'n' || lpad((1340000 + g * 4)::text, 10, '0'),
		       '${U4}',
		       'word'::muted_note_reason_enum
		FROM generate_series(1, 40000) g`);

	await q(`RESET session_replication_role`);
	await q(`VACUUM (ANALYZE) "user", user_profile, following, user_list, user_list_joining, note, poll, muted_note`);
	console.timeEnd('load');
	await q(`SET jit = off`);

	const counts = await q(`SELECT
		(SELECT count(*) FROM "user") AS users,
		(SELECT count(*) FROM note) AS notes,
		(SELECT count(*) FROM note WHERE "renoteId" IS NOT NULL AND text IS NULL AND "fileIds" = '{}' AND NOT "hasPoll") AS pure_renotes,
		(SELECT count(*) FROM poll) AS polls,
		(SELECT count(*) FROM note WHERE "hasPoll" = true) AS notes_with_has_poll,
		(SELECT count(*) FROM muted_note WHERE "userId" = '${U1}') AS u1_muted_notes,
		(SELECT count(*) FROM muted_note WHERE "userId" = '${U4}') AS u4_muted_notes,
		(SELECT count(*) FROM muted_note WHERE "userId" = '${U2}') AS u2_muted_notes`);
	out.push('## Dataset\n' + JSON.stringify(counts[0]) + '\n');
	assert.equal(counts[0].polls, counts[0].notes_with_has_poll, 'poll row count must match hasPoll=true count');

	// Shared SQL fragments matching TypeORM's generated queries for the 6 endpoints.
	const mutedBefore = p => `note.id NOT IN (SELECT muted."noteId" FROM muted_note muted WHERE muted."userId" = ${p})`;
	const mutedAfter = p => `NOT EXISTS (SELECT 1 FROM muted_note muted WHERE muted."userId" = ${p} AND muted."noteId" = note.id)`;
	const pollBefore = `0 < (SELECT COUNT(*) FROM poll WHERE poll."noteId" = note.id)`;
	const pollAfter = `note."hasPoll" = TRUE`;

	const homeTimelineSql = (mutedPred, renotePreds, limit) => `
		SELECT note.id
		FROM note note
		INNER JOIN "user" "user" ON "user".id = note."userId"
		WHERE (note."userId" = $1 OR note."userId" IN (SELECT f."followeeId" FROM following f WHERE f."followerId" = $1))
		  AND (note."channelId" IS NULL)
		  AND (note."replyId" IS NULL OR note."replyUserId" = $1 OR note."userId" = $1 OR note."replyUserId" = note."userId")
		  AND (note.visibility IN ('public', 'home') OR note."userId" = $1 OR $1 = ANY(note."visibleUserIds") OR $1 = ANY(note.mentions)
		       OR (note.visibility = 'followers' AND (note."userId" IN (SELECT f."followeeId" FROM following f WHERE f."followerId" = $1) OR note."replyUserId" = $1)))
		  AND ${mutedPred}
		  ${renotePreds}
		ORDER BY note.id DESC
		LIMIT ${limit}`;

	const hybridTimelineSql = (mutedPred, renotePreds, limit) => `
		SELECT note.id
		FROM note note
		INNER JOIN "user" "user" ON "user".id = note."userId"
		WHERE (((note."userId" IN (SELECT f."followeeId" FROM following f WHERE f."followerId" = $1)) OR (note."userId" = $1))
		       OR ((note.visibility = 'public') AND (note."userHost" IS NULL)))
		  AND (note."channelId" IS NULL)
		  AND (note."replyId" IS NULL OR note."replyUserId" = $1 OR note."userId" = $1 OR note."replyUserId" = note."userId")
		  AND (note.visibility IN ('public', 'home') OR note."userId" = $1 OR $1 = ANY(note."visibleUserIds") OR $1 = ANY(note.mentions)
		       OR (note.visibility = 'followers' AND (note."userId" IN (SELECT f."followeeId" FROM following f WHERE f."followerId" = $1) OR note."replyUserId" = $1)))
		  AND ${mutedPred}
		  ${renotePreds}
		ORDER BY note.id DESC
		LIMIT ${limit}`;

	const localTimelineSql = (mutedPred, limit) => `
		SELECT note.id
		FROM note note
		INNER JOIN "user" "user" ON "user".id = note."userId"
		WHERE (note.visibility = 'public') AND (note."userHost" IS NULL)
		  AND (note."channelId" IS NULL)
		  AND (note."replyId" IS NULL OR note."replyUserId" = $1 OR note."userId" = $1 OR note."replyUserId" = note."userId")
		  AND ${mutedPred}
		ORDER BY note.id DESC
		LIMIT ${limit}`;

	const globalTimelineSql = (mutedPred, limit) => `
		SELECT note.id
		FROM note note
		INNER JOIN "user" "user" ON "user".id = note."userId"
		WHERE note.visibility = 'public'
		  AND note."channelId" IS NULL
		  AND (note."replyId" IS NULL OR note."replyUserId" = $1 OR note."userId" = $1 OR note."replyUserId" = note."userId")
		  AND ${mutedPred}
		ORDER BY note.id DESC
		LIMIT ${limit}`;

	const timelineRenoteFilter = pollPred => `
		AND note.id < $2
		AND (note."userId" != $1 OR note."renoteId" IS NULL OR note.text IS NOT NULL OR note."fileIds" != '{}' OR ${pollPred})
		AND (note."renoteUserId" != $1 OR note."renoteId" IS NULL OR note.text IS NOT NULL OR note."fileIds" != '{}' OR ${pollPred})
		AND (note."renoteUserHost" IS NOT NULL OR note."renoteId" IS NULL OR note.text IS NOT NULL OR note."fileIds" != '{}' OR ${pollPred})`;

	const userListTimelineSql = (pollPred, limit) => `
		SELECT note.id
		FROM note note
		INNER JOIN user_list_joining ulj ON ulj."userId" = note."userId"
		INNER JOIN "user" "user" ON "user".id = note."userId"
		WHERE ulj."userListId" = $3
		  AND (note.visibility IN ('public', 'home') OR note."userId" = $1 OR $1 = ANY(note."visibleUserIds") OR $1 = ANY(note.mentions)
		       OR (note.visibility = 'followers' AND (note."userId" IN (SELECT f."followeeId" FROM following f WHERE f."followerId" = $1) OR note."replyUserId" = $1)))
		  ${timelineRenoteFilter(pollPred)}
		ORDER BY note.id DESC
		LIMIT ${limit}`;

	const usersNotesSql = (pollPred, limit) => `
		SELECT note.id
		FROM note note
		INNER JOIN "user" "user" ON "user".id = note."userId"
		WHERE note."userId" = $1
		  AND note.id < $2
		  AND (note.visibility IN ('public', 'home'))
		  AND (note."userId" != $1 OR note."renoteId" IS NULL OR note.text IS NOT NULL OR note."fileIds" != '{}' OR ${pollPred})
		ORDER BY note.id DESC
		LIMIT ${limit}`;

	// Part 1a: Default work_mem (4MB) — compares u1 (350k muted, spills to Materialize SubPlan),
	// u4 (40k muted, Hashed SubPlan), and u2 (0 muted).
	await compareSql(
		'SQL muted_note (default work_mem=4MB): notes/timeline (limit 10)',
		[['BEFORE (NOT IN)', homeTimelineSql(mutedBefore('$1'), '', 10)], ['AFTER (NOT EXISTS)', homeTimelineSql(mutedAfter('$1'), '', 10)]],
		[['u1 (350k muted_note)', [U1]], ['u4 (40k muted_note)', [U4]], ['u2 (0 muted_note)', [U2]]],
	);

	// Part 1b: Generous work_mem (64MB, Hashed SubPlan regime) across all 4 timeline endpoints (limit 10 and 30).
	await q(`SET work_mem = '64MB'`);
	for (const limit of [10, 30]) {
		await compareSql(
			`SQL muted_note (work_mem=64MB): notes/timeline (limit ${limit})`,
			[['BEFORE (NOT IN)', homeTimelineSql(mutedBefore('$1'), '', limit)], ['AFTER (NOT EXISTS)', homeTimelineSql(mutedAfter('$1'), '', limit)]],
			[['u1 (350k muted_note)', [U1]], ['u2 (0 muted_note)', [U2]]],
		);
		await compareSql(
			`SQL muted_note (work_mem=64MB): notes/hybrid-timeline (limit ${limit})`,
			[['BEFORE (NOT IN)', hybridTimelineSql(mutedBefore('$1'), '', limit)], ['AFTER (NOT EXISTS)', hybridTimelineSql(mutedAfter('$1'), '', limit)]],
			[['u1 (350k muted_note)', [U1]], ['u2 (0 muted_note)', [U2]]],
		);
		await compareSql(
			`SQL muted_note (work_mem=64MB): notes/local-timeline (limit ${limit})`,
			[['BEFORE (NOT IN)', localTimelineSql(mutedBefore('$1'), limit)], ['AFTER (NOT EXISTS)', localTimelineSql(mutedAfter('$1'), limit)]],
			[['u1 (350k muted_note)', [U1]], ['u2 (0 muted_note)', [U2]]],
		);
		await compareSql(
			`SQL muted_note (work_mem=64MB): notes/global-timeline (limit ${limit})`,
			[['BEFORE (NOT IN)', globalTimelineSql(mutedBefore('$1'), limit)], ['AFTER (NOT EXISTS)', globalTimelineSql(mutedAfter('$1'), limit)]],
			[['u1 (350k muted_note)', [U1]], ['u2 (0 muted_note)', [U2]]],
		);
	}

	// Part 2: 5,000 consecutive pure renotes + poll-only quote renotes with include*Renotes=false.
	await compareSql(
		'SQL pure-renote poll check (work_mem=64MB): notes/timeline (5k pure renotes, all 3 include*Renotes=false)',
		[
			['BEFORE (NOT IN + 3x poll COUNT)', homeTimelineSql(mutedBefore('$1'), timelineRenoteFilter(pollBefore), 10)],
			['AFTER (NOT EXISTS + 3x hasPoll)', homeTimelineSql(mutedAfter('$1'), timelineRenoteFilter(pollAfter), 10)],
		],
		[['u1 (350k muted_note)', [U1, UNTIL_TIMELINE_RENOTES]], ['u2 (0 muted_note)', [U2, UNTIL_TIMELINE_RENOTES]]],
	);
	await compareSql(
		'SQL pure-renote poll check (work_mem=64MB): notes/hybrid-timeline (5k pure renotes, all 3 include*Renotes=false)',
		[
			['BEFORE (NOT IN + 3x poll COUNT)', hybridTimelineSql(mutedBefore('$1'), timelineRenoteFilter(pollBefore), 10)],
			['AFTER (NOT EXISTS + 3x hasPoll)', hybridTimelineSql(mutedAfter('$1'), timelineRenoteFilter(pollAfter), 10)],
		],
		[['u1 (350k muted_note)', [U1, UNTIL_TIMELINE_RENOTES]], ['u2 (0 muted_note)', [U2, UNTIL_TIMELINE_RENOTES]]],
	);
	await compareSql(
		'SQL pure-renote poll check: notes/user-list-timeline (5k pure renotes, all 3 include*Renotes=false)',
		[
			['BEFORE (3x poll COUNT)', userListTimelineSql(pollBefore, 10)],
			['AFTER (3x hasPoll)', userListTimelineSql(pollAfter, 10)],
		],
		[['u1 (list L1)', [U1, UNTIL_TIMELINE_RENOTES, L1]]],
	);
	await compareSql(
		'SQL pure-renote poll check: users/notes (5k pure renotes, includeMyRenotes=false)',
		[
			['BEFORE (poll COUNT)', usersNotesSql(pollBefore, 10)],
			['AFTER (hasPoll)', usersNotesSql(pollAfter, 10)],
		],
		[['u3 (author)', [U3, UNTIL_USER_RENOTES]]],
	);
	await q(`RESET work_mem`);

	// Part 3: Real API latency (median of 11 runs after 3 warmups; adaptive if a single call >= 1500ms).
	const renoteOff = {
		untilId: UNTIL_TIMELINE_RENOTES,
		includeMyRenotes: false,
		includeRenotedMyNotes: false,
		includeLocalRenotes: false,
		limit: 10,
	};
	const apiCases = [
		['notes/timeline u1 (350k muted) limit 10', 'notes/timeline', { limit: 10 }, 1],
		['notes/timeline u4 (40k muted) limit 10', 'notes/timeline', { limit: 10 }, 4],
		['notes/timeline u4 (40k muted) limit 30', 'notes/timeline', { limit: 30 }, 4],
		['notes/timeline u2 (0 muted) limit 10', 'notes/timeline', { limit: 10 }, 2],
		['notes/timeline u2 (0 muted) limit 30', 'notes/timeline', { limit: 30 }, 2],
		['notes/timeline u1 (5k pure renotes, renote flags=false)', 'notes/timeline', renoteOff, 1],
		['notes/timeline u4 (5k pure renotes, renote flags=false)', 'notes/timeline', renoteOff, 4],
		['notes/timeline u2 (5k pure renotes, renote flags=false)', 'notes/timeline', renoteOff, 2],
		['notes/hybrid-timeline u1 (350k muted) limit 10', 'notes/hybrid-timeline', { limit: 10 }, 1],
		['notes/hybrid-timeline u4 (40k muted) limit 10', 'notes/hybrid-timeline', { limit: 10 }, 4],
		['notes/hybrid-timeline u4 (40k muted) limit 30', 'notes/hybrid-timeline', { limit: 30 }, 4],
		['notes/hybrid-timeline u2 (0 muted) limit 10', 'notes/hybrid-timeline', { limit: 10 }, 2],
		['notes/hybrid-timeline u2 (0 muted) limit 30', 'notes/hybrid-timeline', { limit: 30 }, 2],
		['notes/hybrid-timeline u1 (5k pure renotes, renote flags=false)', 'notes/hybrid-timeline', renoteOff, 1],
		['notes/hybrid-timeline u4 (5k pure renotes, renote flags=false)', 'notes/hybrid-timeline', renoteOff, 4],
		['notes/hybrid-timeline u2 (5k pure renotes, renote flags=false)', 'notes/hybrid-timeline', renoteOff, 2],
		['notes/local-timeline u1 (350k muted) limit 10', 'notes/local-timeline', { limit: 10 }, 1],
		['notes/local-timeline u4 (40k muted) limit 10', 'notes/local-timeline', { limit: 10 }, 4],
		['notes/local-timeline u4 (40k muted) limit 30', 'notes/local-timeline', { limit: 30 }, 4],
		['notes/local-timeline u2 (0 muted) limit 10', 'notes/local-timeline', { limit: 10 }, 2],
		['notes/local-timeline u2 (0 muted) limit 30', 'notes/local-timeline', { limit: 30 }, 2],
		['notes/global-timeline u1 (350k muted) limit 10', 'notes/global-timeline', { limit: 10 }, 1],
		['notes/global-timeline u4 (40k muted) limit 10', 'notes/global-timeline', { limit: 10 }, 4],
		['notes/global-timeline u4 (40k muted) limit 30', 'notes/global-timeline', { limit: 30 }, 4],
		['notes/global-timeline u2 (0 muted) limit 10', 'notes/global-timeline', { limit: 10 }, 2],
		['notes/global-timeline u2 (0 muted) limit 30', 'notes/global-timeline', { limit: 30 }, 2],
		['notes/user-list-timeline u1 limit 10', 'notes/user-list-timeline', { listId: L1, limit: 10 }, 1],
		['notes/user-list-timeline u1 (5k pure renotes, renote flags=false)', 'notes/user-list-timeline', { listId: L1, ...renoteOff }, 1],
		['users/notes u3 limit 10', 'users/notes', { userId: U3, limit: 10 }, null],
		['users/notes u3 (5k pure renotes, includeMyRenotes=false)', 'users/notes', { userId: U3, untilId: UNTIL_USER_RENOTES, includeMyRenotes: false, limit: 10 }, null],
	];

	out.push('## Real API latency (median of 11 runs after 3 warmups; adaptive for slow >1.5s calls)\n');
	out.push('| case | status | median | min | runs | count |');
	out.push('| --- | --- | --- | --- | --- | --- |');
	const apiSnapshot = {};
	for (const [label, endpoint, params, k] of apiCases) {
		const t0 = performance.now();
		let last = await call(endpoint, params, k);
		const probeMs = performance.now() - t0;
		const isTimeout = last.status === 500 && JSON.stringify(last.body).includes('statement timeout');
		if (!(allowTimeout && isTimeout)) {
			assert.equal(last.status, 200, `${label} returned status ${last.status}: ${JSON.stringify(last.body)}`);
		}
		let times;
		if (isTimeout || probeMs >= 1500) {
			times = [probeMs];
		} else {
			const warmups = probeMs >= 250 ? 1 : 3;
			const runs = probeMs >= 250 ? 5 : 11;
			for (let i = 0; i < warmups; i++) await call(endpoint, params, k);
			times = [];
			for (let i = 0; i < runs; i++) {
				const start = performance.now();
				last = await call(endpoint, params, k);
				times.push(performance.now() - start);
			}
			times.sort((a, b) => a - b);
		}
		const medianMs = times[Math.floor(times.length / 2)];
		const minMs = times[0];
		const ids = Array.isArray(last.body) ? last.body.map(n => n.id) : [];
		const statusStr = isTimeout ? '500 (statement timeout)' : String(last.status);
		out.push(`| ${label} | ${statusStr} | ${medianMs.toFixed(1)} ms | ${minMs.toFixed(1)} ms | ${times.length} | ${ids.length} |`);
		apiSnapshot[label] = { status: last.status, timeout: isTimeout, medianMs: Number(medianMs.toFixed(2)), minMs: Number(minMs.toFixed(2)), runs: times.length, ids };
		console.log(`  API ${label}: status=${statusStr} median=${medianMs.toFixed(1)}ms (n=${times.length}) count=${ids.length}`);
	}

	// Semantic spot-checks on returned IDs (skipped only for cases that timed out under --allow-timeout):
	// 1) Muted notes (divisible by 4, >= 1340004) must never appear in u1/u4 timelines.
	for (const label of [
		'notes/timeline u1 (350k muted) limit 10',
		'notes/timeline u4 (40k muted) limit 30',
		'notes/hybrid-timeline u4 (40k muted) limit 30',
		'notes/local-timeline u4 (40k muted) limit 30',
		'notes/global-timeline u4 (40k muted) limit 30',
	]) {
		if (apiSnapshot[label].timeout) continue;
		for (const id of apiSnapshot[label].ids) {
			const num = Number(id.slice(1));
			assert.ok(!(num >= 1340004 && num % 4 === 0), `${label} returned muted note ${id}`);
		}
	}
	// 2) Poll-only quote renotes inside the 5,000 pure-renote runs must be retained
	//    across all three include*Renotes=false clauses (1491003: my renote, 1494001: renoted my note, 1492502: local renote).
	for (const label of [
		'notes/timeline u1 (5k pure renotes, renote flags=false)',
		'notes/hybrid-timeline u1 (5k pure renotes, renote flags=false)',
		'notes/user-list-timeline u1 (5k pure renotes, renote flags=false)',
	]) {
		if (apiSnapshot[label].timeout) continue;
		assert.deepEqual(apiSnapshot[label].ids.slice(0, 3), TIMELINE_POLL_QUOTES, `${label} must retain poll-only quote renotes`);
	}
	for (const label of [
		'notes/timeline u4 (5k pure renotes, renote flags=false)',
		'notes/timeline u2 (5k pure renotes, renote flags=false)',
	]) {
		assert.deepEqual(
			apiSnapshot[label].ids.slice(0, 2),
			TIMELINE_POLL_QUOTES.slice(0, 2),
			`${label} must retain followed poll-only quote renotes`,
		);
	}
	assert.deepEqual(
		apiSnapshot['users/notes u3 (5k pure renotes, includeMyRenotes=false)'].ids.slice(0, 3),
		USER_POLL_QUOTES,
		'users/notes must retain poll-only quote renotes',
	);

	out.push(`\n## SQL mismatches\n${mismatches.length === 0 ? 'none' : mismatches.join('\n')}\n`);
	assert.equal(mismatches.length, 0, `SQL mismatches found:\n${mismatches.join('\n')}`);
	await writeFile(resolve(f.output, 'explain.md'), out.join('\n') + '\n');
	await writeFile(resolve(f.output, 'api-results.json'), JSON.stringify(apiSnapshot, null, 2) + '\n');
	console.log(`done (${outputName}), SQL mismatches: ${mismatches.length}`);
} finally {
	await f.stop();
}
