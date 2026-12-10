// Synthetic EXPLAIN and real API benchmark for IDX_note_local_public_id
// on note ("id") WHERE "userHost" IS NULL AND "visibility" = 'public'.
//
// Seeds 50,000 users and 2,000,000 notes (97% remote, 2% local public with 15%
// carrying image/png attachments, 1% local home/followers), measured across:
//   - Stage 1 (steady-state, 1.8M mixed notes): default local-timeline
//     (limit 10/30, anonymous & signed-in), withFiles, fileType, mid-history
//     untilId/sinceId, and hybrid-timeline regression checks (5 & 50 followees).
//   - Stage 2 (200k recent remote-note tail burst, 2.0M total notes):
//     local-timeline during quiet local hours, CREATE INDEX build duration,
//     and pg_relation_size comparison vs the note table.
//
// Compares BEFORE (DROP INDEX) vs AFTER (CREATE INDEX) with EXPLAIN (ANALYZE,
// BUFFERS, COSTS OFF), median of 11 API runs after 2 warmups, and strict
// byte-for-byte JSON response digest equality.
//
// Usage (maintenance-env only, after node scripts/regression/build.mjs):
//   node scripts/regression/bench/local-timeline-index.mjs [--output <name>]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fixture } from '../harness.mjs';

const outArgIndex = process.argv.indexOf('--output');
const outputName = outArgIndex !== -1 && process.argv[outArgIndex + 1]
	? process.argv[outArgIndex + 1]
	: 'bench-local-timeline-index';

const f = await fixture({ output: outputName });
const out = [];
const q = async (sql, params) => (await f.db.query(sql, params)).rows;
const token = k => `bt${String(k).padStart(3, '0')}`.padEnd(16, '0');
const userId = k => `u${String(k).padStart(9, '0')}`;

const TOTAL_USERS = 50_000;
const REMOTE_HOSTS = 500;
const STEADY_NOTES = 1_800_000;
const BURST_NOTES = 200_000;
const TOTAL_NOTES = STEADY_NOTES + BURST_NOTES;
const MID_UNTIL_ID = 'n0000900001';
const MID_SINCE_ID = 'n0000900000';
const WARMUPS = 2;
const RUNS = 11;

const U_FIVE_FOLLOWEES = userId(1);
const U_FIFTY_FOLLOWEES = userId(2);

// Consistent host assignment shared across user, following, drive_file, and note inserts:
//   - 1..10: local viewer accounts (u1 follows 5, u2 follows 50)
//   - 11..30: 20 local followees
//   - 31..60: 30 remote followees
//   - 61..2060: 2,000 local authors
//   - 2061..50000: 47,940 remote authors across 500 hosts
const hostExpr = col => `CASE
	WHEN (${col}) <= 30 OR ((${col}) BETWEEN 61 AND 2060) THEN NULL
	ELSE 'h' || (1::bigint + ((${col})::bigint % ${REMOTE_HOSTS}::bigint)) || '.example'
END`;

const call = async (endpoint, params, k = null) => {
	const body = k == null ? params : { ...params, i: token(k) };
	const response = await fetch(`${f.base}/api/${endpoint}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});
	const raw = await response.text();
	return { status: response.status, raw, body: JSON.parse(raw) };
};

const sha256 = text => createHash('sha256').update(text).digest('hex');

const explain = async (label, sql, params = []) => {
	const rows = await q(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${sql}`, params);
	const plan = rows.map(row => row['QUERY PLAN']).join('\n');
	out.push(`### ${label}\n\`\`\`\n${plan}\n\`\`\`\n`);
	return plan;
};

// SQL shapes mirroring TypeORM queries built by notes/local-timeline and notes/hybrid-timeline.
const signedInFilters = p => `
	AND ("note"."channelId" IS NULL OR "note"."channelId" IN (SELECT cf."followeeId" FROM "channel_following" cf WHERE cf."followerId" = ${p}))
	AND ("note"."replyId" IS NULL OR "note"."replyUserId" = ${p} OR ("note"."replyId" IS NOT NULL AND "note"."userId" = ${p}) OR ("note"."replyId" IS NOT NULL AND "note"."replyUserId" = "note"."userId"))
	AND (("note"."visibility" = 'public' OR "note"."visibility" = 'home') OR "note"."userId" = ${p} OR ${p} = ANY("note"."visibleUserIds") OR ${p} = ANY("note"."mentions")
		OR ("note"."visibility" = 'followers' AND ("note"."userId" IN (SELECT fl."followeeId" FROM "following" fl WHERE fl."followerId" = ${p}) OR "note"."replyUserId" = ${p})))
	AND "note"."userId" NOT IN (SELECT mt."muteeId" FROM "muting" mt WHERE mt."muterId" = ${p})
	AND ("note"."replyUserId" IS NULL OR "note"."replyUserId" NOT IN (SELECT mt."muteeId" FROM "muting" mt WHERE mt."muterId" = ${p}))
	AND ("note"."renoteUserId" IS NULL OR "note"."renoteUserId" NOT IN (SELECT mt."muteeId" FROM "muting" mt WHERE mt."muterId" = ${p}))
	AND ("note"."userHost" IS NULL OR NOT ((SELECT up."mutedInstances" FROM "user_profile" up WHERE up."userId" = ${p})::jsonb ? "note"."userHost"))
	AND ("note"."replyUserHost" IS NULL OR NOT ((SELECT up."mutedInstances" FROM "user_profile" up WHERE up."userId" = ${p})::jsonb ? "note"."replyUserHost"))
	AND ("note"."renoteUserHost" IS NULL OR NOT ((SELECT up."mutedInstances" FROM "user_profile" up WHERE up."userId" = ${p})::jsonb ? "note"."renoteUserHost"))
	AND NOT EXISTS (SELECT 1 FROM "muted_note" muted WHERE muted."userId" = ${p} AND muted."noteId" = "note"."id")
	AND "note"."userId" NOT IN (SELECT bl."blockerId" FROM "blocking" bl WHERE bl."blockeeId" = ${p})
	AND ("note"."replyUserId" IS NULL OR "note"."replyUserId" NOT IN (SELECT bl."blockerId" FROM "blocking" bl WHERE bl."blockeeId" = ${p}))
	AND ("note"."renoteUserId" IS NULL OR "note"."renoteUserId" NOT IN (SELECT bl."blockerId" FROM "blocking" bl WHERE bl."blockeeId" = ${p}))`;

const localTimelineAnonSql = (extraWhere = '', orderDir = 'DESC', limit = 30) => `
	SELECT "note"."id"
	FROM "note" "note"
	INNER JOIN "user" "user" ON "user"."id" = "note"."userId"
	WHERE (("note"."visibility" = 'public') AND ("note"."userHost" IS NULL))
		AND "note"."channelId" IS NULL
		AND ("note"."replyId" IS NULL OR ("note"."replyId" IS NOT NULL AND "note"."replyUserId" = "note"."userId"))
		AND ("note"."visibility" = 'public' OR "note"."visibility" = 'home')
		${extraWhere}
	ORDER BY "note"."id" ${orderDir}
	LIMIT ${limit}`;

const localTimelineSignedInSql = (extraWhere = '', limit = 30) => `
	SELECT "note"."id"
	FROM "note" "note"
	INNER JOIN "user" "user" ON "user"."id" = "note"."userId"
	WHERE (("note"."visibility" = 'public') AND ("note"."userHost" IS NULL))
		${signedInFilters('$1')}
		${extraWhere}
	ORDER BY "note"."id" DESC
	LIMIT ${limit}`;

const hybridTimelineSql = (extraWhere = '', limit = 30) => `
	SELECT "note"."id"
	FROM "note" "note"
	INNER JOIN "user" "user" ON "user"."id" = "note"."userId"
	WHERE (((("note"."userId" IN (SELECT fl."followeeId" FROM "following" fl WHERE fl."followerId" = $1)) OR ("note"."userId" = $1))
		OR (("note"."visibility" = 'public') AND ("note"."userHost" IS NULL))))
		${signedInFilters('$1')}
		${extraWhere}
	ORDER BY "note"."id" DESC
	LIMIT ${limit}`;

const validateResponse = (label, endpoint, params, res) => {
	assert.equal(res.status, 200, `${label}: HTTP ${res.status}: ${res.raw.slice(0, 300)}`);
	assert.ok(Array.isArray(res.body), `${label}: expected array response`);
	const expectedLimit = params.limit ?? 10;
	assert.equal(res.body.length, expectedLimit, `${label}: expected ${expectedLimit} rows, got ${res.body.length}`);

	const ascending = Boolean(params.sinceId && !params.untilId);
	for (let i = 0; i < res.body.length; i++) {
		const note = res.body[i];
		if (i > 0) {
			const prev = res.body[i - 1].id;
			assert.ok(
				ascending ? note.id > prev : note.id < prev,
				`${label}: unexpected order ${prev} -> ${note.id} (ascending=${ascending})`,
			);
		}
		if (params.untilId) assert.ok(note.id < params.untilId, `${label}: note ${note.id} not < ${params.untilId}`);
		if (params.sinceId) assert.ok(note.id > params.sinceId, `${label}: note ${note.id} not > ${params.sinceId}`);
		if (endpoint === 'notes/local-timeline') {
			assert.equal(note.user.host, null, `${label}: remote note ${note.id} leaked into local-timeline`);
			assert.equal(note.visibility, 'public', `${label}: non-public note ${note.id} leaked into local-timeline`);
		}
		if (params.withFiles) {
			assert.ok(Array.isArray(note.fileIds) && note.fileIds.length > 0, `${label}: note ${note.id} missing files`);
		}
		if (params.fileType) {
			assert.ok(
				Array.isArray(note.files) && note.files.some(file => params.fileType.includes(file.type)),
				`${label}: note ${note.id} missing requested fileType ${params.fileType.join(',')}`,
			);
		}
	}
};

const runApiSuite = async (tag, cases) => {
	const results = {};
	for (const [label, endpoint, params, k] of cases) {
		for (let i = 0; i < WARMUPS; i++) {
			const warm = await call(endpoint, params, k);
			assert.equal(warm.status, 200, `${tag} ${label} warmup ${i}: HTTP ${warm.status}`);
		}
		const times = [];
		let last;
		for (let i = 0; i < RUNS; i++) {
			const start = performance.now();
			last = await call(endpoint, params, k);
			times.push(performance.now() - start);
			assert.equal(last.status, 200, `${tag} ${label} run ${i}: HTTP ${last.status}`);
		}
		validateResponse(`${tag} ${label}`, endpoint, params, last);
		times.sort((a, b) => a - b);
		const medianMs = times[Math.floor(RUNS / 2)];
		const minMs = times[0];
		const digest = sha256(last.raw);
		results[label] = {
			endpoint,
			params,
			status: last.status,
			rows: last.body.length,
			medianMs: Number(medianMs.toFixed(2)),
			minMs: Number(minMs.toFixed(2)),
			digest,
			raw: last.raw,
		};
		console.log(`  [${tag}] ${label}: median=${medianMs.toFixed(1)}ms min=${minMs.toFixed(1)}ms rows=${last.body.length} digest=${digest.slice(0, 16)}`);
	}
	return results;
};

const runExplains = async (tag, queries) => {
	for (const [label, sql, params] of queries) {
		await explain(`${tag} — ${label}`, sql, params);
	}
};

const formatComparisonTable = (title, cases, before, after) => {
	const lines = [
		`## ${title}\n`,
		'| case | rows | before median (ms) | after median (ms) | speedup | before min (ms) | after min (ms) | digest match |',
		'| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
	];
	const rows = [];
	for (const [label] of cases) {
		const b = before[label];
		const a = after[label];
		assert.equal(a.digest, b.digest, `Digest mismatch for ${label}: before=${b.digest} after=${a.digest}`);
		assert.equal(a.raw, b.raw, `Byte-for-byte JSON mismatch for ${label}`);
		const speedup = a.medianMs > 0 ? b.medianMs / a.medianMs : Infinity;
		lines.push(
			`| ${label} | ${a.rows} | ${b.medianMs.toFixed(1)} | ${a.medianMs.toFixed(1)} | ${speedup.toFixed(2)}x | ${b.minMs.toFixed(1)} | ${a.minMs.toFixed(1)} | \`${a.digest.slice(0, 16)}\` (exact) |`,
		);
		rows.push({
			label,
			endpoint: a.endpoint,
			params: a.params,
			rows: a.rows,
			beforeMedianMs: b.medianMs,
			afterMedianMs: a.medianMs,
			beforeMinMs: b.minMs,
			afterMinMs: a.minMs,
			speedup: Number(speedup.toFixed(2)),
			digest: a.digest,
			identical: a.raw === b.raw,
		});
	}
	lines.push('');
	return { markdown: lines.join('\n'), rows };
};

try {
	await q(`DROP INDEX IF EXISTS "IDX_note_local_public_id"`);
	await q(`SET session_replication_role = replica`);
	await q(`SET maintenance_work_mem = '512MB'`);
	console.time('load-stage1');

	// Seed 500 remote instances so remote user packing resolves instance metadata.
	await q(`INSERT INTO instance (id, "caughtAt", host, "lastCommunicatedAt", name, "softwareName", "softwareVersion")
		SELECT 'in' || lpad(h::text, 8, '0'),
		       '2021-01-01'::timestamptz,
		       'h' || h || '.example',
		       '2025-01-01'::timestamptz,
		       'Bench Instance ' || h,
		       'misskey',
		       '12.0.0'
		FROM generate_series(1::bigint, ${REMOTE_HOSTS}::bigint) h`);

	// Seed 50,000 users (2,030 local + 47,970 remote across 500 hosts).
	await q(`INSERT INTO "user" (
			id, "createdAt", "updatedAt", username, "usernameLower", name, host, token, "isExplorable"
		)
		SELECT 'u' || lpad(k::text, 9, '0'),
		       '2020-01-01'::timestamptz + k * interval '1 min',
		       '2025-01-01'::timestamptz + k * interval '5 s',
		       'bench' || k,
		       'bench' || k,
		       'Bench User ' || k,
		       ${hostExpr('k')},
		       CASE WHEN k <= 10 THEN rpad('bt' || lpad(k::text, 3, '0'), 16, '0') END,
		       true
		FROM generate_series(1::bigint, ${TOTAL_USERS}::bigint) k`);

	await q(`INSERT INTO user_profile ("userId", "userHost")
		SELECT id, host
		FROM "user"
		WHERE id LIKE 'u%'`);

	// Followings:
	//   - u1 follows 5 accounts (2 local: u11..u12, 3 remote: u31..u33)
	//   - u2 follows 50 accounts (20 local: u11..u30, 30 remote: u31..u60)
	await q(`INSERT INTO following (id, "createdAt", "followerId", "followeeId", "followerHost", "followeeHost")
		SELECT 'fl1' || lpad(idx::text, 7, '0'),
		       '2021-01-01'::timestamptz + idx * interval '1 s',
		       '${U_FIVE_FOLLOWEES}',
		       'u' || lpad(fid::text, 9, '0'),
		       NULL,
		       ${hostExpr('fid')}
		FROM unnest(ARRAY[11, 12, 31, 32, 33]::bigint[]) WITH ORDINALITY AS t(fid, idx)`);

	await q(`INSERT INTO following (id, "createdAt", "followerId", "followeeId", "followerHost", "followeeHost")
		SELECT 'fl2' || lpad(j::text, 7, '0'),
		       '2021-01-01'::timestamptz + j * interval '1 s',
		       '${U_FIFTY_FOLLOWEES}',
		       'u' || lpad((10::bigint + j)::text, 9, '0'),
		       NULL,
		       ${hostExpr('10::bigint + j')}
		FROM generate_series(1::bigint, 50::bigint) j`);

	// Give u1 10 muted users (5 local u701..u705 + 5 remote u3001..u3005, none followed).
	await q(`INSERT INTO muting (id, "createdAt", "muterId", "muteeId")
		SELECT 'mt' || lpad(idx::text, 8, '0'),
		       '2022-01-01'::timestamptz + idx * interval '1 s',
		       '${U_FIVE_FOLLOWEES}',
		       'u' || lpad(mid::text, 9, '0')
		FROM unnest(ARRAY[701, 702, 703, 704, 705, 3001, 3002, 3003, 3004, 3005]::bigint[]) WITH ORDINALITY AS t(mid, idx)`);

	// Seed 1,000 local and 1,000 remote PNG drive_file rows for attachments.
	await q(`INSERT INTO drive_file (
			id, "createdAt", "userId", "userHost", md5, name, type, size, blurhash, "storedInternal", url
		)
		SELECT 'lf' || lpad(k::text, 8, '0'),
		       '2021-01-01'::timestamptz + k * interval '1 min',
		       'u' || lpad((60::bigint + k)::text, 9, '0'),
		       NULL,
		       md5('lf-' || k),
		       'local-file-' || k || '.png',
		       'image/png',
		       16384,
		       'LEHV6nWB2yk8pyo0adR*.7kCMdnj',
		       false,
		       'https://files.example/lf-' || k || '.png'
		FROM generate_series(1::bigint, 1000::bigint) k`);

	await q(`INSERT INTO drive_file (
			id, "createdAt", "userId", "userHost", md5, name, type, size, blurhash, "storedInternal", url
		)
		SELECT 'rf' || lpad(k::text, 8, '0'),
		       '2021-01-01'::timestamptz + k * interval '1 min',
		       'u' || lpad((2060::bigint + k)::text, 9, '0'),
		       ${hostExpr('2060::bigint + k')},
		       md5('rf-' || k),
		       'remote-file-' || k || '.png',
		       'image/png',
		       16384,
		       'LEHV6nWB2yk8pyo0adR*.7kCMdnj',
		       false,
		       'https://files.example/rf-' || k || '.png'
		FROM generate_series(1::bigint, 1000::bigint) k`);

	// Stage 1: Seed 1,800,000 steady-state mixed notes:
	//   - 40,000 local public (i % 90 IN (0, 45); 15% = 6,000 with fileIds + attachedFileTypes='{image/png}')
	//   - 20,000 local home/followers (i % 90 = 30; 10,000 home + 10,000 followers)
	//   - 1,740,000 remote public (remaining rows; 15% with fileIds + attachedFileTypes='{image/png}')
	await q(`INSERT INTO note (
			id, "createdAt", "userId", "userHost", visibility, text, "fileIds", "attachedFileTypes"
		)
		SELECT 'n' || lpad(i::text, 10, '0'),
		       '2021-01-01'::timestamptz + i * interval '10 s',
		       'u' || lpad(uid_num::text, 9, '0'),
		       ${hostExpr('uid_num')},
		       vis::note_visibility_enum,
		       'Bench note ' || i,
		       fids,
		       ftypes
		FROM (
			SELECT i,
			       CASE
			           WHEN i % 90::bigint IN (0, 45) THEN
			               CASE WHEN (i / 45::bigint) % 10::bigint = 0
			                   THEN 11::bigint + (((i / 45::bigint) / 10::bigint) % 20::bigint)
			                   ELSE 61::bigint + (((i / 45::bigint) * 7919::bigint) % 2000::bigint)
			               END
			           WHEN i % 90::bigint = 30 THEN
			               CASE WHEN (i / 90::bigint) % 10::bigint = 0
			                   THEN 11::bigint + (((i / 90::bigint) / 10::bigint) % 20::bigint)
			                   ELSE 61::bigint + (((i / 90::bigint) * 7919::bigint) % 2000::bigint)
			               END
			           WHEN i % 50::bigint = 1 THEN
			               31::bigint + ((i / 50::bigint) % 30::bigint)
			           ELSE
			               2061::bigint + ((i * 7919::bigint) % 47940::bigint)
			       END AS uid_num,
			       CASE
			           WHEN i % 90::bigint = 30 THEN
			               CASE WHEN (i / 90::bigint) % 2::bigint = 0 THEN 'home' ELSE 'followers' END
			           ELSE 'public'
			       END AS vis,
			       CASE
			           WHEN i % 90::bigint IN (0, 45) AND ((i / 45::bigint) % 20::bigint) < 3 THEN
			               ARRAY['lf' || lpad((1::bigint + ((i / 45::bigint) % 1000::bigint))::text, 8, '0')]::varchar[]
			           WHEN i % 90::bigint NOT IN (0, 45, 30) AND (i % 20::bigint) < 3 THEN
			               ARRAY['rf' || lpad((1::bigint + (i % 1000::bigint))::text, 8, '0')]::varchar[]
			           ELSE '{}'::varchar[]
			       END AS fids,
			       CASE
			           WHEN (i % 90::bigint IN (0, 45) AND ((i / 45::bigint) % 20::bigint) < 3)
			             OR (i % 90::bigint NOT IN (0, 45, 30) AND (i % 20::bigint) < 3) THEN
			               ARRAY['image/png']::varchar[]
			           ELSE '{}'::varchar[]
			       END AS ftypes
			FROM generate_series(1::bigint, ${STEADY_NOTES}::bigint) i
		) s`);

	await q(`RESET session_replication_role`);
	await q(`VACUUM (ANALYZE) "user", user_profile, instance, following, muting, drive_file, note`);
	console.timeEnd('load-stage1');

	const steadyCases = [
		['local-timeline default (anon, limit=10)', 'notes/local-timeline', { limit: 10 }, null],
		['local-timeline default (anon, limit=30)', 'notes/local-timeline', { limit: 30 }, null],
		['local-timeline default (signed-in, limit=10)', 'notes/local-timeline', { limit: 10 }, 1],
		['local-timeline default (signed-in, limit=30)', 'notes/local-timeline', { limit: 30 }, 1],
		['local-timeline withFiles (anon, limit=30)', 'notes/local-timeline', { withFiles: true, limit: 30 }, null],
		['local-timeline fileType=image/png (anon, limit=30)', 'notes/local-timeline', { fileType: ['image/png'], limit: 30 }, null],
		['local-timeline untilId mid-history (anon, limit=30)', 'notes/local-timeline', { untilId: MID_UNTIL_ID, limit: 30 }, null],
		['local-timeline sinceId mid-history (anon, limit=30)', 'notes/local-timeline', { sinceId: MID_SINCE_ID, limit: 30 }, null],
		['hybrid-timeline (5 followees, default, limit=30)', 'notes/hybrid-timeline', { limit: 30 }, 1],
		['hybrid-timeline (5 followees, withFiles, limit=30)', 'notes/hybrid-timeline', { withFiles: true, limit: 30 }, 1],
		['hybrid-timeline (50 followees, default, limit=30)', 'notes/hybrid-timeline', { limit: 30 }, 2],
		['hybrid-timeline (50 followees, withFiles, limit=30)', 'notes/hybrid-timeline', { withFiles: true, limit: 30 }, 2],
	];

	const steadyExplains = [
		['local-timeline default (anon, limit=30)', localTimelineAnonSql('', 'DESC', 30), []],
		['local-timeline default (signed-in, limit=30)', localTimelineSignedInSql('', 30), [U_FIVE_FOLLOWEES]],
		['local-timeline withFiles (anon, limit=30)', localTimelineAnonSql(`AND "note"."fileIds" != '{}'`, 'DESC', 30), []],
		['local-timeline fileType=image/png (anon, limit=30)', localTimelineAnonSql(`AND "note"."fileIds" != '{}' AND ('image/png' = ANY("note"."attachedFileTypes"))`, 'DESC', 30), []],
		['local-timeline untilId mid-history (anon, limit=30)', localTimelineAnonSql(`AND "note"."id" < $1`, 'DESC', 30), [MID_UNTIL_ID]],
		['local-timeline sinceId mid-history (anon, limit=30)', localTimelineAnonSql(`AND "note"."id" > $1`, 'ASC', 30), [MID_SINCE_ID]],
		['hybrid-timeline (5 followees, default, limit=30)', hybridTimelineSql('', 30), [U_FIVE_FOLLOWEES]],
		['hybrid-timeline (5 followees, withFiles, limit=30)', hybridTimelineSql(`AND "note"."fileIds" != '{}'`, 30), [U_FIVE_FOLLOWEES]],
		['hybrid-timeline (50 followees, default, limit=30)', hybridTimelineSql('', 30), [U_FIFTY_FOLLOWEES]],
		['hybrid-timeline (50 followees, withFiles, limit=30)', hybridTimelineSql(`AND "note"."fileIds" != '{}'`, 30), [U_FIFTY_FOLLOWEES]],
	];

	console.log('Stage 1 (steady-state, 1.8M notes): BEFORE');
	await runExplains('Stage 1 BEFORE', steadyExplains);
	const steadyBefore = await runApiSuite('Stage 1 BEFORE', steadyCases);

	await q(`CREATE INDEX "IDX_note_local_public_id" ON "note" ("id") WHERE "userHost" IS NULL AND "visibility" = 'public'`);
	await q(`ANALYZE note`);

	console.log('Stage 1 (steady-state, 1.8M notes): AFTER');
	await runExplains('Stage 1 AFTER', steadyExplains);
	const steadyAfter = await runApiSuite('Stage 1 AFTER', steadyCases);

	// Stage 2: Append a tail burst of 200,000 recent remote notes -> exact 2,000,000 rows:
	//   - 1,940,000 remote (97.0%)
	//   -    40,000 local public (2.0%; 6,000 = 15.0% with fileIds + attachedFileTypes='{image/png}')
	//   -    20,000 local home/followers (1.0%)
	await q(`DROP INDEX "IDX_note_local_public_id"`);
	await q(`SET session_replication_role = replica`);
	console.time('load-stage2-burst');
	await q(`INSERT INTO note (
			id, "createdAt", "userId", "userHost", visibility, text, "fileIds", "attachedFileTypes"
		)
		SELECT 'n' || lpad(i::text, 10, '0'),
		       '2021-01-01'::timestamptz + i * interval '10 s',
		       'u' || lpad(uid_num::text, 9, '0'),
		       ${hostExpr('uid_num')},
		       'public'::note_visibility_enum,
		       'Burst remote note ' || i,
		       CASE WHEN (i % 20::bigint) < 3
		           THEN ARRAY['rf' || lpad((1::bigint + (i % 1000::bigint))::text, 8, '0')]::varchar[]
		           ELSE '{}'::varchar[]
		       END,
		       CASE WHEN (i % 20::bigint) < 3
		           THEN ARRAY['image/png']::varchar[]
		           ELSE '{}'::varchar[]
		       END
		FROM (
			SELECT i,
			       CASE
			           WHEN i % 200::bigint = 1 THEN 31::bigint + ((i / 200::bigint) % 30::bigint)
			           ELSE 2061::bigint + ((i * 7919::bigint) % 47940::bigint)
			       END AS uid_num
			FROM generate_series(${STEADY_NOTES + 1}::bigint, ${TOTAL_NOTES}::bigint) i
		) s`);
	await q(`RESET session_replication_role`);
	await q(`VACUUM (ANALYZE) note`);
	console.timeEnd('load-stage2-burst');

	const [dist] = await q(`SELECT
		count(*)::bigint AS total_notes,
		count(*) FILTER (WHERE "userHost" IS NOT NULL)::bigint AS remote_notes,
		count(*) FILTER (WHERE "userHost" IS NULL AND visibility = 'public')::bigint AS local_public_notes,
		count(*) FILTER (WHERE "userHost" IS NULL AND visibility IN ('home', 'followers'))::bigint AS local_nonpublic_notes,
		count(*) FILTER (WHERE "userHost" IS NULL AND visibility = 'public' AND "fileIds" != '{}' AND 'image/png' = ANY("attachedFileTypes"))::bigint AS local_public_with_files
		FROM note`);
	assert.equal(Number(dist.total_notes), TOTAL_NOTES, 'total note count mismatch');
	assert.equal(Number(dist.remote_notes), 1_940_000, 'remote note count mismatch (expected 97%)');
	assert.equal(Number(dist.local_public_notes), 40_000, 'local public note count mismatch (expected 2%)');
	assert.equal(Number(dist.local_nonpublic_notes), 20_000, 'local non-public note count mismatch (expected 1%)');
	assert.equal(Number(dist.local_public_with_files), 6_000, 'local public withFiles count mismatch (expected 15%)');

	const burstCases = [
		['local-timeline during 200k remote burst (anon, limit=10)', 'notes/local-timeline', { limit: 10 }, null],
		['local-timeline during 200k remote burst (anon, limit=30)', 'notes/local-timeline', { limit: 30 }, null],
		['local-timeline during 200k remote burst (signed-in, limit=30)', 'notes/local-timeline', { limit: 30 }, 1],
		['local-timeline during 200k remote burst + withFiles (anon, limit=30)', 'notes/local-timeline', { withFiles: true, limit: 30 }, null],
		['local-timeline during 200k remote burst + fileType=image/png (anon, limit=30)', 'notes/local-timeline', { fileType: ['image/png'], limit: 30 }, null],
	];

	const burstExplains = [
		['local-timeline during 200k remote burst (anon, limit=30)', localTimelineAnonSql('', 'DESC', 30), []],
		['local-timeline during 200k remote burst (signed-in, limit=30)', localTimelineSignedInSql('', 30), [U_FIVE_FOLLOWEES]],
		['local-timeline during 200k remote burst + withFiles (anon, limit=30)', localTimelineAnonSql(`AND "note"."fileIds" != '{}'`, 'DESC', 30), []],
		['local-timeline during 200k remote burst + fileType=image/png (anon, limit=30)', localTimelineAnonSql(`AND "note"."fileIds" != '{}' AND ('image/png' = ANY("note"."attachedFileTypes"))`, 'DESC', 30), []],
	];

	console.log('Stage 2 (200k remote tail burst, 2.0M notes): BEFORE');
	await runExplains('Stage 2 BEFORE', burstExplains);
	const burstBefore = await runApiSuite('Stage 2 BEFORE', burstCases);

	const createStart = performance.now();
	await q(`CREATE INDEX "IDX_note_local_public_id" ON "note" ("id") WHERE "userHost" IS NULL AND "visibility" = 'public'`);
	const createIndexMs = performance.now() - createStart;
	await q(`ANALYZE note`);

	console.log('Stage 2 (200k remote tail burst, 2.0M notes): AFTER');
	await runExplains('Stage 2 AFTER', burstExplains);
	const burstAfter = await runApiSuite('Stage 2 AFTER', burstCases);

	const [sizes] = await q(`SELECT
		pg_relation_size('"IDX_note_local_public_id"')::bigint AS index_bytes,
		pg_size_pretty(pg_relation_size('"IDX_note_local_public_id"')) AS index_size,
		pg_relation_size('note')::bigint AS note_bytes,
		pg_size_pretty(pg_relation_size('note')) AS note_size,
		pg_total_relation_size('note')::bigint AS note_total_bytes,
		pg_size_pretty(pg_total_relation_size('note')) AS note_total_size`);
	const indexPct = ((Number(sizes.index_bytes) / Number(sizes.note_bytes)) * 100).toFixed(2);

	const steadySummary = formatComparisonTable('Stage 1 — Steady-State (1,800,000 notes)', steadyCases, steadyBefore, steadyAfter);
	const burstSummary = formatComparisonTable('Stage 2 — 200k Remote-Note Tail Burst (2,000,000 notes)', burstCases, burstBefore, burstAfter);

	const header = [
		'# IDX_note_local_public_id Benchmark\n',
		`Dataset: ${TOTAL_USERS.toLocaleString()} users, ${Number(dist.total_notes).toLocaleString()} notes ` +
		`(${Number(dist.remote_notes).toLocaleString()} remote = 97.0%, ` +
		`${Number(dist.local_public_notes).toLocaleString()} local public = 2.0% ` +
		`[${Number(dist.local_public_with_files).toLocaleString()} = 15.0% with image/png], ` +
		`${Number(dist.local_nonpublic_notes).toLocaleString()} local home/followers = 1.0%, ` +
		`including ${BURST_NOTES.toLocaleString()} recent remote-note tail burst).\n`,
		`Timing: median of ${RUNS} API runs after ${WARMUPS} warmups; strict byte-for-byte JSON response equality verified.\n`,
		'## Index Size & Build Duration (2,000,000 notes)\n',
		`- \`IDX_note_local_public_id\`: **${sizes.index_size}** (${sizes.index_bytes} bytes, ${indexPct}% of \`note\` heap)`,
		`- \`note\` heap (\`pg_relation_size('note')\`): **${sizes.note_size}** (${sizes.note_bytes} bytes)`,
		`- \`note\` total (\`pg_total_relation_size('note')\`): **${sizes.note_total_size}** (${sizes.note_total_bytes} bytes)`,
		`- \`CREATE INDEX\` duration: **${createIndexMs.toFixed(1)} ms**\n`,
		steadySummary.markdown,
		burstSummary.markdown,
		'## EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)\n',
	];

	const report = header.join('\n') + out.join('\n') + '\n';
	const summaryData = {
		dataset: {
			users: TOTAL_USERS,
			totalNotes: Number(dist.total_notes),
			remoteNotes: Number(dist.remote_notes),
			localPublicNotes: Number(dist.local_public_notes),
			localNonPublicNotes: Number(dist.local_nonpublic_notes),
			localPublicWithFiles: Number(dist.local_public_with_files),
			tailBurstRemoteNotes: BURST_NOTES,
		},
		index: {
			name: 'IDX_note_local_public_id',
			indexBytes: Number(sizes.index_bytes),
			indexSize: sizes.index_size,
			noteBytes: Number(sizes.note_bytes),
			noteSize: sizes.note_size,
			noteTotalBytes: Number(sizes.note_total_bytes),
			noteTotalSize: sizes.note_total_size,
			indexPercentOfHeap: Number(indexPct),
			createIndexMs: Number(createIndexMs.toFixed(2)),
		},
		stage1SteadyState: steadySummary.rows,
		stage2RemoteBurst: burstSummary.rows,
	};

	await writeFile(resolve(f.output, 'explain.md'), report);
	await writeFile(resolve(f.output, 'summary.json'), JSON.stringify(summaryData, null, 2) + '\n');

	console.log('\n' + header.slice(0, -1).join('\n'));
} finally {
	await f.stop();
}
