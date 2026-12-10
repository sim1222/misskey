// Synthetic EXPLAIN, SQL comparison, and real API benchmark for:
//   1) notes/conversation (recursive CTE replacing per-hop sequential findOneBy)
//   2) admin/announcements/list (single GROUP BY replacing per-announcement countBy)
//
// Dataset:
//   - 2,000 local users (u1 is admin/moderator with token; u1..u20 author the thread)
//   - 120-hop reply thread (n000000001 root -> ... -> n000000121 leaf, 120 ancestors)
//     plus 100,000 background notes for realistic note PK B-tree depth
//   - 100 announcements (20 with 0 reads; 80 with 230..1020 reads totaling 50,000
//     announcement_read rows)
//
// Compares:
//   - Legacy per-hop / per-announcement SQL loops vs recursive CTE / GROUP BY
//     (query counts, median latency, and strict deep-equal result verification)
//   - EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) plans for the new SQL queries
//   - Real API warm query count (via probe-hooks x-regression-request), median/min
//     latency across 11 runs after 2 warmups, response invariants, and canonical
//     SHA-256 digests for cross-build byte-for-byte JSON equality
//
// Usage (maintenance-env only, after node scripts/regression/build.mjs):
//   node scripts/regression/bench/conversation-and-announcements.mjs [--output <name>]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fixture } from '../harness.mjs';

const outArgIndex = process.argv.indexOf('--output');
const outputName = outArgIndex !== -1 && process.argv[outArgIndex + 1]
	? process.argv[outArgIndex + 1]
	: 'bench-conversation-and-announcements';

const f = await fixture({ output: outputName });
const out = [];
const summary = {
	sqlComparison: [],
	api: [],
};

const q = async (sql, params = []) => (await f.db.query(sql, params)).rows;
const userId = k => `u${String(k).padStart(9, '0')}`;
const noteId = k => `n${String(k).padStart(9, '0')}`;
const announcementId = k => `a${String(k).padStart(9, '0')}`;
const token = k => `bt${String(k).padStart(3, '0')}`.padEnd(16, '0');

const TOTAL_USERS = 2_000;
const THREAD_HOPS = 120;
const THREAD_NOTES = THREAD_HOPS + 1; // n1 (root) .. n121 (leaf with 120 ancestors)
const BACKGROUND_NOTES = 100_000;
const TOTAL_ANNOUNCEMENTS = 100;
const WARMUPS = 2;
const RUNS = 11;

const ROOT_NOTE_ID = noteId(1);
const LEAF_NOTE_ID = noteId(THREAD_NOTES);
const LEAF_REPLY_ID = noteId(THREAD_NOTES - 1);

// Deterministic read count per announcement k (1..100):
//   - Every 5th announcement (20 total) has 0 reads.
//   - Remaining 80 announcements (idx 0..79) have 230 + idx * 10 reads -> exact sum 50,000.
const expectedReadsForAnnouncement = (k) => {
	if (k % 5 === 0) return 0;
	const idx = k - 1 - Math.floor((k - 1) / 5);
	return 230 + idx * 10;
};

const expectedReadsById = new Map();
let totalExpectedReads = 0;
for (let k = 1; k <= TOTAL_ANNOUNCEMENTS; k++) {
	const count = expectedReadsForAnnouncement(k);
	expectedReadsById.set(announcementId(k), count);
	totalExpectedReads += count;
}
assert.equal(totalExpectedReads, 50_000, 'seeded announcement_read total must equal 50,000');

const call = async (endpoint, params, k = null, requestTag = null) => {
	const headers = { 'content-type': 'application/json' };
	if (requestTag != null) headers['x-regression-request'] = requestTag;
	const body = k == null ? params : { ...params, i: token(k) };
	const response = await fetch(`${f.base}/api/${endpoint}`, {
		method: 'POST',
		headers,
		body: JSON.stringify(body),
	});
	const raw = await response.text();
	return { status: response.status, raw, body: JSON.parse(raw) };
};

const digestRaw = (raw) => {
	const normalized = raw.replaceAll(f.base, '<BASE>');
	return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
};

const parseExecutionMs = (plan) => {
	const match = plan.match(/Execution Time:\s+([0-9.]+)\s+ms/);
	return match ? Number(match[1]) : null;
};

const explain = async (label, sql, params = []) => {
	const rows = await q(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${sql}`, params);
	const plan = rows.map(row => row['QUERY PLAN']).join('\n');
	const execMs = parseExecutionMs(plan);
	out.push(`### ${label}\n\`\`\`\n${plan}\n\`\`\`\n`);
	return { plan, execMs };
};

const medianOf = (values) => {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
};

const CONVERSATION_CTE_SQL = `WITH RECURSIVE chain(id, "replyId", depth) AS (
	SELECT n.id, n."replyId", 1::bigint
	FROM note n
	WHERE n.id = $1
	UNION ALL
	SELECT parent.id, parent."replyId", c.depth + 1
	FROM note parent
	JOIN chain c ON parent.id = c."replyId"
	WHERE c.depth < $2::bigint
)
SELECT id
FROM chain
ORDER BY depth ASC
OFFSET $3::bigint
LIMIT $4`;

const ANNOUNCEMENTS_GROUP_BY_SQL = `SELECT "read"."announcementId" AS "announcementId", COUNT(*)::int AS "reads"
FROM "announcement_read" "read"
WHERE "read"."announcementId" = ANY($1::varchar[])
GROUP BY "read"."announcementId"`;

// Direct SQL runners mirroring legacy loops vs optimized queries.
const runLegacyConversationSql = async (startReplyId, rawOffset, limit) => {
	const ids = [];
	let queries = 0;
	let i = 0;
	let cursor = startReplyId;
	while (cursor != null) {
		i++;
		queries++;
		const rows = await q(`SELECT id, "replyId" FROM note WHERE id = $1`, [cursor]);
		if (rows.length === 0) break;
		const p = rows[0];
		if (i > rawOffset) ids.push(p.id);
		if (ids.length === limit) break;
		cursor = p.replyId;
	}
	return { ids, queries };
};

const runCteConversationSql = async (startReplyId, rawOffset, limit) => {
	const offset = Math.max(0, rawOffset);
	const maxDepth = offset + limit;
	const rows = await q(CONVERSATION_CTE_SQL, [startReplyId, maxDepth, offset, limit]);
	const ids = rows.map(r => r.id);
	let queries = 1;
	if (ids.length > 0) {
		queries++;
		const fetched = await q(`SELECT id FROM note WHERE id = ANY($1::varchar[])`, [ids]);
		const fetchedSet = new Set(fetched.map(r => r.id));
		return { ids: ids.filter(id => fetchedSet.has(id)), queries };
	}
	return { ids, queries };
};

const runLegacyAnnouncementReadsSql = async (ids) => {
	const result = {};
	let queries = 0;
	for (const id of ids) {
		queries++;
		const [row] = await q(
			`SELECT COUNT(*)::int AS cnt FROM announcement_read WHERE "announcementId" = $1`,
			[id],
		);
		result[id] = row.cnt;
	}
	return { result, queries };
};

const runBatchedAnnouncementReadsSql = async (ids) => {
	const result = {};
	if (ids.length === 0) return { result, queries: 0 };
	const rows = await q(ANNOUNCEMENTS_GROUP_BY_SQL, [ids]);
	const map = new Map(rows.map(r => [r.announcementId, r.reads]));
	for (const id of ids) {
		result[id] = map.get(id) ?? 0;
	}
	return { result, queries: 1 };
};

try {
	await q(`SET session_replication_role = replica`);
	await q(`SET maintenance_work_mem = '512MB'`);
	console.time('load');

	// Seed 2,000 local users (u1 is admin + moderator with API token).
	await q(`INSERT INTO "user" (
			id, "createdAt", "updatedAt", username, "usernameLower", name, host, token,
			"isAdmin", "isModerator", "isExplorable"
		)
		SELECT 'u' || lpad(k::text, 9, '0'),
		       '2020-01-01'::timestamptz + k * interval '1 min',
		       '2025-01-01'::timestamptz + k * interval '5 s',
		       'bench' || k,
		       'bench' || k,
		       'Bench User ' || k,
		       NULL,
		       CASE WHEN k = 1 THEN '${token(1)}' END,
		       k = 1,
		       k = 1,
		       true
		FROM generate_series(1, ${TOTAL_USERS}) k`);

	await q(`INSERT INTO user_profile ("userId", "userHost", description)
		SELECT id, host, 'Profile bio for ' || username
		FROM "user"
		WHERE id LIKE 'u%'`);

	// Seed 120-hop reply thread: n000000001 (root) -> ... -> n000000121 (leaf).
	await q(`INSERT INTO note (
			id, "createdAt", "userId", "userHost", "replyId", "replyUserId", visibility, text
		)
		SELECT 'n' || lpad(i::text, 9, '0'),
		       '2024-01-01'::timestamptz + i * interval '1 min',
		       'u' || lpad((1 + ((i - 1) % 20))::text, 9, '0'),
		       NULL,
		       CASE WHEN i > 1 THEN 'n' || lpad((i - 1)::text, 9, '0') END,
		       CASE WHEN i > 1 THEN 'u' || lpad((1 + ((i - 2) % 20))::text, 9, '0') END,
		       'public'::note_visibility_enum,
		       'Thread hop ' || i
		FROM generate_series(1, ${THREAD_NOTES}) i`);

	// Seed 100,000 background notes for realistic note PK B-tree depth.
	await q(`INSERT INTO note (
			id, "createdAt", "userId", "userHost", visibility, text
		)
		SELECT 'bg' || lpad(i::text, 8, '0'),
		       '2023-01-01'::timestamptz + i * interval '5 s',
		       'u' || lpad((1 + (i % ${TOTAL_USERS}))::text, 9, '0'),
		       NULL,
		       'public'::note_visibility_enum,
		       'Background note ' || i
		FROM generate_series(1, ${BACKGROUND_NOTES}) i`);

	// Seed 100 announcements (20 with 0 reads, 80 with 230..1020 reads = 50,000 total reads).
	await q(`INSERT INTO announcement (
			id, "createdAt", "updatedAt", title, text, "imageUrl"
		)
		SELECT 'a' || lpad(k::text, 9, '0'),
		       '2024-06-01'::timestamptz + k * interval '1 hour',
		       CASE WHEN k % 3 = 0 THEN '2024-07-01'::timestamptz + k * interval '1 hour' END,
		       'Announcement ' || k,
		       'Announcement body ' || k,
		       CASE WHEN k % 4 = 0 THEN 'https://files.example/ann-' || k || '.png' END
		FROM generate_series(1, ${TOTAL_ANNOUNCEMENTS}) k`);

	await q(`INSERT INTO announcement_read (
			id, "createdAt", "userId", "announcementId"
		)
		SELECT 'ar' || lpad((row_number() OVER ())::text, 8, '0'),
		       '2024-08-01'::timestamptz + (k * 2000 + u) * interval '1 s',
		       'u' || lpad(u::text, 9, '0'),
		       'a' || lpad(k::text, 9, '0')
		FROM (
			SELECT k,
			       CASE
			           WHEN k % 5 = 0 THEN 0
			           ELSE 230 + (k - 1 - ((k - 1) / 5)) * 10
			       END AS read_count
			FROM generate_series(1, ${TOTAL_ANNOUNCEMENTS}) k
		) spec,
		LATERAL generate_series(1, spec.read_count) u`);

	await q(`RESET session_replication_role`);
	await q(`VACUUM (ANALYZE) "user", user_profile, note, announcement, announcement_read`);
	console.timeEnd('load');

	const [{ cnt: readRowCount }] = await q(`SELECT COUNT(*)::int AS cnt FROM announcement_read WHERE id LIKE 'ar%'`);
	assert.equal(readRowCount, 50_000, `expected 50,000 announcement_read rows, got ${readRowCount}`);

	out.push('# Conversation CTE & Admin Announcements Read-Count Benchmark\n');
	out.push(`Dataset: ${TOTAL_USERS.toLocaleString()} users, ${THREAD_HOPS}-hop reply thread (+ ${BACKGROUND_NOTES.toLocaleString()} background notes), ${TOTAL_ANNOUNCEMENTS} announcements with ${readRowCount.toLocaleString()} announcement_read rows.\n`);

	// 1) EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) for the optimized queries.
	out.push('## EXPLAIN Plans\n');
	await explain('notes/conversation CTE (offset=0, limit=10)', CONVERSATION_CTE_SQL, [LEAF_REPLY_ID, 10, 0, 10]);
	await explain('notes/conversation CTE (offset=0, limit=100)', CONVERSATION_CTE_SQL, [LEAF_REPLY_ID, 100, 0, 100]);
	await explain('notes/conversation CTE (offset=50, limit=50)', CONVERSATION_CTE_SQL, [LEAF_REPLY_ID, 100, 50, 50]);
	await explain('notes/conversation CTE (offset=50, limit=100)', CONVERSATION_CTE_SQL, [LEAF_REPLY_ID, 150, 50, 100]);

	const allAnnouncementIds = Array.from({ length: TOTAL_ANNOUNCEMENTS }, (_, i) => announcementId(TOTAL_ANNOUNCEMENTS - i));
	await explain('admin/announcements/list GROUP BY (100 announcements / 50k reads)', ANNOUNCEMENTS_GROUP_BY_SQL, [allAnnouncementIds]);

	// 2) Direct SQL Comparison (Legacy N+1 loop vs Optimized CTE / GROUP BY).
	out.push('## Direct SQL Comparison (Legacy vs Optimized)\n');
	out.push('| case | legacy queries | new queries | legacy median ms | new median ms | speedup | exact match |');
	out.push('| --- | ---: | ---: | ---: | ---: | ---: | :---: |');

	const convSqlCases = [
		['conversation SQL (offset=0, limit=10)', 0, 10],
		['conversation SQL (offset=0, limit=50)', 0, 50],
		['conversation SQL (offset=0, limit=100)', 0, 100],
		['conversation SQL (offset=50, limit=10)', 50, 10],
		['conversation SQL (offset=50, limit=50)', 50, 50],
		['conversation SQL (offset=50, limit=100)', 50, 100],
		['conversation SQL (offset=-5, limit=10)', -5, 10],
		['conversation SQL (offset=200, limit=10)', 200, 10],
	];

	for (const [label, rawOffset, limit] of convSqlCases) {
		const legacyTimes = [];
		const newTimes = [];
		let legacyRes;
		let newRes;

		for (let i = 0; i < WARMUPS + RUNS; i++) {
			const t0 = performance.now();
			legacyRes = await runLegacyConversationSql(LEAF_REPLY_ID, rawOffset, limit);
			const dtLegacy = performance.now() - t0;

			const t1 = performance.now();
			newRes = await runCteConversationSql(LEAF_REPLY_ID, rawOffset, limit);
			const dtNew = performance.now() - t1;

			if (i >= WARMUPS) {
				legacyTimes.push(dtLegacy);
				newTimes.push(dtNew);
			}
		}

		assert.deepEqual(newRes.ids, legacyRes.ids, `${label}: CTE ids diverged from legacy loop`);
		const legacyMed = medianOf(legacyTimes);
		const newMed = medianOf(newTimes);
		const speedup = legacyMed / Math.max(newMed, 0.001);

		out.push(`| ${label} | ${legacyRes.queries} | ${newRes.queries} | ${legacyMed.toFixed(2)} | ${newMed.toFixed(2)} | ${speedup.toFixed(1)}x | YES |`);
		summary.sqlComparison.push({
			label,
			legacyQueries: legacyRes.queries,
			newQueries: newRes.queries,
			legacyMedianMs: Number(legacyMed.toFixed(2)),
			newMedianMs: Number(newMed.toFixed(2)),
			speedup: Number(speedup.toFixed(2)),
			exactMatch: true,
		});
	}

	const annSqlCases = [
		['announcements reads SQL (limit=10)', allAnnouncementIds.slice(0, 10)],
		['announcements reads SQL (limit=50)', allAnnouncementIds.slice(0, 50)],
		['announcements reads SQL (limit=100)', allAnnouncementIds.slice(0, 100)],
	];

	for (const [label, ids] of annSqlCases) {
		const legacyTimes = [];
		const newTimes = [];
		let legacyRes;
		let newRes;

		for (let i = 0; i < WARMUPS + RUNS; i++) {
			const t0 = performance.now();
			legacyRes = await runLegacyAnnouncementReadsSql(ids);
			const dtLegacy = performance.now() - t0;

			const t1 = performance.now();
			newRes = await runBatchedAnnouncementReadsSql(ids);
			const dtNew = performance.now() - t1;

			if (i >= WARMUPS) {
				legacyTimes.push(dtLegacy);
				newTimes.push(dtNew);
			}
		}

		assert.deepEqual(newRes.result, legacyRes.result, `${label}: GROUP BY read counts diverged from legacy loop`);
		const legacyMed = medianOf(legacyTimes);
		const newMed = medianOf(newTimes);
		const speedup = legacyMed / Math.max(newMed, 0.001);

		out.push(`| ${label} | ${legacyRes.queries} | ${newRes.queries} | ${legacyMed.toFixed(2)} | ${newMed.toFixed(2)} | ${speedup.toFixed(1)}x | YES |`);
		summary.sqlComparison.push({
			label,
			legacyQueries: legacyRes.queries,
			newQueries: newRes.queries,
			legacyMedianMs: Number(legacyMed.toFixed(2)),
			newMedianMs: Number(newMed.toFixed(2)),
			speedup: Number(speedup.toFixed(2)),
			exactMatch: true,
		});
	}

	// 3) Real API Latency, Query Counts & Exact JSON Equality Verification.
	out.push('\n## Real API Benchmark\n');
	out.push('| case | status | rows | queries (warm) | median ms | min ms | runs | digest |');
	out.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |');

	const expectedConversationIds = (rawOffset, limit) => {
		const offset = Math.max(0, rawOffset);
		const outIds = [];
		for (let hop = offset + 1; hop <= THREAD_HOPS && outIds.length < limit; hop++) {
			outIds.push(noteId(THREAD_NOTES - hop));
		}
		return outIds;
	};

	const apiCases = [
		{
			key: 'conv_0_10_anon',
			label: 'notes/conversation (120-hop, offset=0, limit=10, anon)',
			endpoint: 'notes/conversation',
			params: { noteId: LEAF_NOTE_ID, offset: 0, limit: 10 },
			userK: null,
			verify: (body) => assert.deepEqual(body.map(n => n.id), expectedConversationIds(0, 10)),
		},
		{
			key: 'conv_0_50_anon',
			label: 'notes/conversation (120-hop, offset=0, limit=50, anon)',
			endpoint: 'notes/conversation',
			params: { noteId: LEAF_NOTE_ID, offset: 0, limit: 50 },
			userK: null,
			verify: (body) => assert.deepEqual(body.map(n => n.id), expectedConversationIds(0, 50)),
		},
		{
			key: 'conv_0_100_anon',
			label: 'notes/conversation (120-hop, offset=0, limit=100, anon)',
			endpoint: 'notes/conversation',
			params: { noteId: LEAF_NOTE_ID, offset: 0, limit: 100 },
			userK: null,
			verify: (body) => assert.deepEqual(body.map(n => n.id), expectedConversationIds(0, 100)),
		},
		{
			key: 'conv_0_100_user',
			label: 'notes/conversation (120-hop, offset=0, limit=100, signed-in)',
			endpoint: 'notes/conversation',
			params: { noteId: LEAF_NOTE_ID, offset: 0, limit: 100 },
			userK: 1,
			verify: (body) => assert.deepEqual(body.map(n => n.id), expectedConversationIds(0, 100)),
		},
		{
			key: 'conv_50_10_anon',
			label: 'notes/conversation (120-hop, offset=50, limit=10, anon)',
			endpoint: 'notes/conversation',
			params: { noteId: LEAF_NOTE_ID, offset: 50, limit: 10 },
			userK: null,
			verify: (body) => assert.deepEqual(body.map(n => n.id), expectedConversationIds(50, 10)),
		},
		{
			key: 'conv_50_50_anon',
			label: 'notes/conversation (120-hop, offset=50, limit=50, anon)',
			endpoint: 'notes/conversation',
			params: { noteId: LEAF_NOTE_ID, offset: 50, limit: 50 },
			userK: null,
			verify: (body) => assert.deepEqual(body.map(n => n.id), expectedConversationIds(50, 50)),
		},
		{
			key: 'conv_50_100_anon',
			label: 'notes/conversation (120-hop, offset=50, limit=100, anon)',
			endpoint: 'notes/conversation',
			params: { noteId: LEAF_NOTE_ID, offset: 50, limit: 100 },
			userK: null,
			verify: (body) => assert.deepEqual(body.map(n => n.id), expectedConversationIds(50, 100)),
		},
		{
			key: 'conv_neg_10_anon',
			label: 'notes/conversation (120-hop, offset=-5, limit=10, anon)',
			endpoint: 'notes/conversation',
			params: { noteId: LEAF_NOTE_ID, offset: -5, limit: 10 },
			userK: null,
			verify: (body) => assert.deepEqual(body.map(n => n.id), expectedConversationIds(0, 10)),
		},
		{
			key: 'conv_past_end_anon',
			label: 'notes/conversation (120-hop, offset=200, limit=10, anon)',
			endpoint: 'notes/conversation',
			params: { noteId: LEAF_NOTE_ID, offset: 200, limit: 10 },
			userK: null,
			verify: (body) => assert.deepEqual(body, []),
		},
		{
			key: 'conv_root_anon',
			label: 'notes/conversation (root note, replyId=null, anon)',
			endpoint: 'notes/conversation',
			params: { noteId: ROOT_NOTE_ID, offset: 0, limit: 10 },
			userK: null,
			verify: (body) => assert.deepEqual(body, []),
		},
		{
			key: 'ann_limit_10',
			label: 'admin/announcements/list (limit=10, 50k reads)',
			endpoint: 'admin/announcements/list',
			params: { limit: 10 },
			userK: 1,
			verify: (body) => {
				assert.equal(body.length, 10);
				for (const row of body) {
					assert.equal(row.reads, expectedReadsById.get(row.id), `reads mismatch for ${row.id}`);
				}
			},
		},
		{
			key: 'ann_limit_50',
			label: 'admin/announcements/list (limit=50, 50k reads)',
			endpoint: 'admin/announcements/list',
			params: { limit: 50 },
			userK: 1,
			verify: (body) => {
				assert.equal(body.length, 50);
				for (const row of body) {
					assert.equal(row.reads, expectedReadsById.get(row.id), `reads mismatch for ${row.id}`);
				}
			},
		},
		{
			key: 'ann_limit_100',
			label: 'admin/announcements/list (limit=100, 50k reads)',
			endpoint: 'admin/announcements/list',
			params: { limit: 100 },
			userK: 1,
			verify: (body) => {
				assert.equal(body.length, 100);
				let zeroCount = 0;
				let sumReads = 0;
				for (const row of body) {
					const expected = expectedReadsById.get(row.id);
					assert.equal(row.reads, expected, `reads mismatch for ${row.id}`);
					if (row.reads === 0) zeroCount++;
					sumReads += row.reads;
				}
				assert.equal(zeroCount, 20, 'expected 20 announcements with 0 reads');
				assert.equal(sumReads, 50_000, 'expected total reads across 100 announcements to equal 50,000');
			},
		},
		{
			key: 'ann_empty',
			label: 'admin/announcements/list (empty page, untilId=a000000001)',
			endpoint: 'admin/announcements/list',
			params: { limit: 10, untilId: announcementId(1) },
			userK: 1,
			verify: (body) => assert.deepEqual(body, []),
		},
	];

	const rawByKey = new Map();
	let tagCounter = 0;

	for (const entry of apiCases) {
		for (let i = 0; i < WARMUPS; i++) {
			const warm = await call(entry.endpoint, entry.params, entry.userK);
			assert.equal(warm.status, 200, `${entry.label} warmup ${i}: HTTP ${warm.status}: ${warm.raw.slice(0, 300)}`);
		}

		const tag = `bench-${++tagCounter}`;
		const counted = await call(entry.endpoint, entry.params, entry.userK, tag);
		await f.idle();
		assert.equal(counted.status, 200, `${entry.label} counted: HTTP ${counted.status}: ${counted.raw.slice(0, 300)}`);
		entry.verify(counted.body);
		const queryCount = await f.queries(tag);

		const times = [];
		let last = counted;
		for (let i = 0; i < RUNS; i++) {
			const start = performance.now();
			last = await call(entry.endpoint, entry.params, entry.userK);
			times.push(performance.now() - start);
			assert.equal(last.status, 200, `${entry.label} run ${i}: HTTP ${last.status}`);
		}

		const medianMs = medianOf(times);
		const minMs = Math.min(...times);
		const digest = digestRaw(last.raw);
		rawByKey.set(entry.key, last.raw);

		out.push(`| ${entry.label} | ${last.status} | ${last.body.length} | ${queryCount} | ${medianMs.toFixed(1)} | ${minMs.toFixed(1)} | ${RUNS} | \`${digest}\` |`);
		summary.api.push({
			key: entry.key,
			label: entry.label,
			endpoint: entry.endpoint,
			params: entry.params,
			status: last.status,
			rows: last.body.length,
			queries: queryCount,
			medianMs: Number(medianMs.toFixed(2)),
			minMs: Number(minMs.toFixed(2)),
			runs: RUNS,
			digest,
		});
	}

	// Verify negative offset produces byte-for-byte identical JSON to offset=0.
	assert.equal(
		rawByKey.get('conv_neg_10_anon'),
		rawByKey.get('conv_0_10_anon'),
		'negative offset response must match offset=0 byte-for-byte',
	);

	await writeFile(resolve(f.output, 'report.md'), out.join('\n') + '\n');
	await writeFile(resolve(f.output, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
	console.log(out.join('\n'));
} finally {
	await f.stop();
}
