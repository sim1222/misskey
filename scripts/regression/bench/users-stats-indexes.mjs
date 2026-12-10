// Synthetic EXPLAIN and real API benchmark for IDX_note_replyUserId,
// IDX_note_renoteUserId, and users/stats COUNT consolidation.
//
// Seeds 50,000 users (10,000 local + 40,000 remote across 500 hosts),
// 1,500,000 notes (~25.7% replies, ~31.2% renotes), 200,000 following rows
// (local + remote mix), plus drive_file / note_reaction / poll_vote /
// note_favorite / page / page_like rows across 4 target user profiles:
//   - empty   (u1): 0 notes, 0 followings/followers, 0 drive files (driveUsage = null)
//   - typical (u2): 100 notes, 40 replies / 60 renotes received, 60 following / 80 followers
//   - heavy   (u3): 40,000 notes, 3,000 replies / 4,000 renotes received, 4,000 following / 6,000 followers
//   - popular (u4): 2,000 notes, 25,000 replies / 35,000 renotes received, 500 following / 15,000 followers
//
// Compares BEFORE (without IDX_note_replyUserId and IDX_note_renoteUserId, plus
// legacy separate SQL COUNTs) vs AFTER (with both partial indexes and consolidated
// SQL) using EXPLAIN (ANALYZE, BUFFERS, COSTS OFF), median of 9 API runs after
// 2 warmups, exact query count verification (19 -> 15), exact JSON equality
// against legacy 19-query SQL output, index sizes, and CREATE INDEX build times.
//
// Usage (maintenance-env only, after node scripts/regression/build.mjs):
//   node scripts/regression/bench/users-stats-indexes.mjs [--output <name>]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fixture } from '../harness.mjs';

const outArgIndex = process.argv.indexOf('--output');
const outputName = outArgIndex !== -1 && process.argv[outArgIndex + 1]
	? process.argv[outArgIndex + 1]
	: 'bench-users-stats-indexes';

const f = await fixture({ output: outputName });
const out = [];
const q = async (sql, params) => (await f.db.query(sql, params)).rows;
const userId = k => `u${String(k).padStart(9, '0')}`;

const TOTAL_USERS = 50_000;
const LOCAL_USERS = 10_000;
const REMOTE_HOSTS = 500;
const TOTAL_NOTES = 1_500_000;
const TOTAL_FOLLOWINGS = 200_000;
const WARMUPS = 2;
const RUNS = 9;
const LEGACY_QUERY_COUNT = 19;
const EXPECTED_QUERY_COUNT = 15;

const U_EMPTY = userId(1);
const U_TYPICAL = userId(2);
const U_HEAVY = userId(3);
const U_POPULAR = userId(4);

const targetUsers = [
	{ key: 'empty', label: '0-note user (u1)', id: U_EMPTY },
	{ key: 'typical', label: 'typical user (u2)', id: U_TYPICAL },
	{ key: 'heavy', label: 'heavy user (u3)', id: U_HEAVY },
	{ key: 'popular', label: 'popular replied/renoted user (u4)', id: U_POPULAR },
];

const expectedStats = {
	empty: {
		notesCount: 0,
		repliesCount: 0,
		renotesCount: 0,
		repliedCount: 0,
		renotedCount: 0,
		pollVotesCount: 0,
		pollVotedCount: 0,
		localFollowingCount: 0,
		remoteFollowingCount: 0,
		localFollowersCount: 0,
		remoteFollowersCount: 0,
		sentReactionsCount: 0,
		receivedReactionsCount: 0,
		noteFavoritesCount: 0,
		pageLikesCount: 0,
		pageLikedCount: 0,
		driveFilesCount: 0,
		driveUsage: null,
		followingCount: 0,
		followersCount: 0,
	},
	typical: {
		notesCount: 100,
		repliesCount: 25,
		renotesCount: 30,
		repliedCount: 40,
		renotedCount: 60,
		pollVotesCount: 5,
		pollVotedCount: 8,
		localFollowingCount: 25,
		remoteFollowingCount: 35,
		localFollowersCount: 30,
		remoteFollowersCount: 50,
		sentReactionsCount: 15,
		receivedReactionsCount: 20,
		noteFavoritesCount: 4,
		pageLikesCount: 1,
		pageLikedCount: 3,
		driveFilesCount: 10,
		driveUsage: 40_960,
		followingCount: 60,
		followersCount: 80,
	},
	heavy: {
		notesCount: 40_000,
		repliesCount: 10_000,
		renotesCount: 12_000,
		repliedCount: 3_000,
		renotedCount: 4_000,
		pollVotesCount: 50,
		pollVotedCount: 100,
		localFollowingCount: 1_500,
		remoteFollowingCount: 2_500,
		localFollowersCount: 2_000,
		remoteFollowersCount: 4_000,
		sentReactionsCount: 200,
		receivedReactionsCount: 500,
		noteFavoritesCount: 20,
		pageLikesCount: 1,
		pageLikedCount: 30,
		driveFilesCount: 50,
		driveUsage: 409_600,
		followingCount: 4_000,
		followersCount: 6_000,
	},
	popular: {
		notesCount: 2_000,
		repliesCount: 200,
		renotesCount: 300,
		repliedCount: 25_000,
		renotedCount: 35_000,
		pollVotesCount: 10,
		pollVotedCount: 200,
		localFollowingCount: 200,
		remoteFollowingCount: 300,
		localFollowersCount: 5_000,
		remoteFollowersCount: 10_000,
		sentReactionsCount: 50,
		receivedReactionsCount: 1_000,
		noteFavoritesCount: 12,
		pageLikesCount: 1,
		pageLikedCount: 40,
		driveFilesCount: 20,
		driveUsage: 327_680,
		followingCount: 500,
		followersCount: 15_000,
	},
};

// Consistent host assignment across user, following, drive_file, and note inserts:
//   - 1..10,000: local users (host IS NULL), including u1..u4
//   - 10,001..50,000: remote users distributed across 500 hosts
const hostExpr = col => `CASE
	WHEN (${col}) <= ${LOCAL_USERS}::bigint THEN NULL
	ELSE 'h' || (1::bigint + (((${col}) - ${LOCAL_USERS + 1}::bigint) % ${REMOTE_HOSTS}::bigint)) || '.example'
END`;

const call = async (endpoint, params, requestTag = null) => {
	const headers = { 'content-type': 'application/json' };
	if (requestTag != null) headers['x-regression-request'] = requestTag;
	const response = await fetch(`${f.base}/api/${endpoint}`, {
		method: 'POST',
		headers,
		body: JSON.stringify(params),
	});
	const raw = await response.text();
	return { status: response.status, raw, body: JSON.parse(raw) };
};

const sha256 = text => createHash('sha256').update(text).digest('hex');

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

// SQL statements mirroring TypeORM queries before and after consolidation.
const SQL = {
	repliedCount: `SELECT COUNT(*)::int AS "cnt" FROM "note" "note" WHERE "note"."replyUserId" = $1`,
	renotedCount: `SELECT COUNT(*)::int AS "cnt" FROM "note" "note" WHERE "note"."renoteUserId" = $1`,
	legacyNotesCount: `SELECT COUNT(DISTINCT("note"."id")) AS "cnt" FROM "note" "note" WHERE "note"."userId" = $1`,
	legacyRepliesCount: `SELECT COUNT(DISTINCT("note"."id")) AS "cnt" FROM "note" "note" WHERE "note"."userId" = $1 AND "note"."replyId" IS NOT NULL`,
	legacyRenotesCount: `SELECT COUNT(DISTINCT("note"."id")) AS "cnt" FROM "note" "note" WHERE "note"."userId" = $1 AND "note"."renoteId" IS NOT NULL`,
	consolidatedNoteStats: `SELECT COUNT(*)::int AS "notesCount", COUNT("note"."replyId")::int AS "repliesCount", COUNT("note"."renoteId")::int AS "renotesCount" FROM "note" "note" WHERE "note"."userId" = $1`,
	legacyLocalFollowing: `SELECT COUNT(DISTINCT("following"."id")) AS "cnt" FROM "following" "following" WHERE "following"."followerId" = $1 AND "following"."followeeHost" IS NULL`,
	legacyRemoteFollowing: `SELECT COUNT(DISTINCT("following"."id")) AS "cnt" FROM "following" "following" WHERE "following"."followerId" = $1 AND "following"."followeeHost" IS NOT NULL`,
	consolidatedFollowingStats: `SELECT COUNT(*) FILTER (WHERE "following"."followeeHost" IS NULL)::int AS "localFollowingCount", COUNT(*) FILTER (WHERE "following"."followeeHost" IS NOT NULL)::int AS "remoteFollowingCount" FROM "following" "following" WHERE "following"."followerId" = $1`,
	legacyLocalFollowers: `SELECT COUNT(DISTINCT("following"."id")) AS "cnt" FROM "following" "following" WHERE "following"."followeeId" = $1 AND "following"."followerHost" IS NULL`,
	legacyRemoteFollowers: `SELECT COUNT(DISTINCT("following"."id")) AS "cnt" FROM "following" "following" WHERE "following"."followeeId" = $1 AND "following"."followerHost" IS NOT NULL`,
	consolidatedFollowersStats: `SELECT COUNT(*) FILTER (WHERE "following"."followerHost" IS NULL)::int AS "localFollowersCount", COUNT(*) FILTER (WHERE "following"."followerHost" IS NOT NULL)::int AS "remoteFollowersCount" FROM "following" "following" WHERE "following"."followeeId" = $1`,
	pollVotesCount: `SELECT COUNT(DISTINCT("vote"."id")) AS "cnt" FROM "poll_vote" "vote" WHERE "vote"."userId" = $1`,
	pollVotedCount: `SELECT COUNT(DISTINCT("vote"."id")) AS "cnt" FROM "poll_vote" "vote" INNER JOIN "note" "note" ON "note"."id" = "vote"."noteId" WHERE "note"."userId" = $1`,
	sentReactionsCount: `SELECT COUNT(DISTINCT("reaction"."id")) AS "cnt" FROM "note_reaction" "reaction" WHERE "reaction"."userId" = $1`,
	receivedReactionsCount: `SELECT COUNT(DISTINCT("reaction"."id")) AS "cnt" FROM "note_reaction" "reaction" INNER JOIN "note" "note" ON "note"."id" = "reaction"."noteId" WHERE "note"."userId" = $1`,
	noteFavoritesCount: `SELECT COUNT(DISTINCT("favorite"."id")) AS "cnt" FROM "note_favorite" "favorite" WHERE "favorite"."userId" = $1`,
	pageLikesCount: `SELECT COUNT(DISTINCT("like"."id")) AS "cnt" FROM "page_like" "like" WHERE "like"."userId" = $1`,
	pageLikedCount: `SELECT COUNT(DISTINCT("like"."id")) AS "cnt" FROM "page_like" "like" INNER JOIN "page" "page" ON "page"."id" = "like"."pageId" WHERE "page"."userId" = $1`,
	driveFilesCount: `SELECT COUNT(DISTINCT("file"."id")) AS "cnt" FROM "drive_file" "file" WHERE "file"."userId" = $1`,
	driveUsage: `SELECT SUM("file"."size") AS "sum" FROM "drive_file" "file" WHERE "file"."userId" = $1 AND "file"."isLink" = FALSE`,
};

// Executes the exact legacy 19-query SQL set (1 user lookup + 18 stats queries)
// to produce ground-truth output matching pre-consolidation users/stats.
const computeLegacyStats = async (uid) => {
	const userRows = await q(`SELECT "id" FROM "user" WHERE "id" = $1 LIMIT 1`, [uid]);
	assert.equal(userRows.length, 1, `legacy user lookup failed for ${uid}`);
	const countOf = async (sql) => {
		const [row] = await q(sql, [uid]);
		return Number(row.cnt);
	};

	const notesCount = await countOf(SQL.legacyNotesCount);
	const repliesCount = await countOf(SQL.legacyRepliesCount);
	const renotesCount = await countOf(SQL.legacyRenotesCount);
	const repliedCount = await countOf(SQL.repliedCount);
	const renotedCount = await countOf(SQL.renotedCount);
	const pollVotesCount = await countOf(SQL.pollVotesCount);
	const pollVotedCount = await countOf(SQL.pollVotedCount);
	const localFollowingCount = await countOf(SQL.legacyLocalFollowing);
	const remoteFollowingCount = await countOf(SQL.legacyRemoteFollowing);
	const localFollowersCount = await countOf(SQL.legacyLocalFollowers);
	const remoteFollowersCount = await countOf(SQL.legacyRemoteFollowers);
	const sentReactionsCount = await countOf(SQL.sentReactionsCount);
	const receivedReactionsCount = await countOf(SQL.receivedReactionsCount);
	const noteFavoritesCount = await countOf(SQL.noteFavoritesCount);
	const pageLikesCount = await countOf(SQL.pageLikesCount);
	const pageLikedCount = await countOf(SQL.pageLikedCount);
	const driveFilesCount = await countOf(SQL.driveFilesCount);
	const [{ sum }] = await q(SQL.driveUsage, [uid]);
	const parsedUsage = parseInt(sum, 10);
	const driveUsage = Number.isNaN(parsedUsage) ? null : parsedUsage;

	return {
		notesCount,
		repliesCount,
		renotesCount,
		repliedCount,
		renotedCount,
		pollVotesCount,
		pollVotedCount,
		localFollowingCount,
		remoteFollowingCount,
		localFollowersCount,
		remoteFollowersCount,
		sentReactionsCount,
		receivedReactionsCount,
		noteFavoritesCount,
		pageLikesCount,
		pageLikedCount,
		driveFilesCount,
		driveUsage,
		followingCount: localFollowingCount + remoteFollowingCount,
		followersCount: localFollowersCount + remoteFollowersCount,
	};
};

let tagCounter = 0;
const runApiSuite = async (tag) => {
	const results = {};
	for (const user of targetUsers) {
		for (let i = 0; i < WARMUPS; i++) {
			const warm = await call('users/stats', { userId: user.id });
			assert.equal(warm.status, 200, `${tag} ${user.label} warmup ${i}: HTTP ${warm.status}`);
		}

		const requestTag = `users-stats-${++tagCounter}`;
		const counted = await call('users/stats', { userId: user.id }, requestTag);
		await f.idle();
		assert.equal(counted.status, 200, `${tag} ${user.label} counted: HTTP ${counted.status}`);
		const queryCount = await f.queries(requestTag);

		const times = [];
		let last = counted;
		for (let i = 0; i < RUNS; i++) {
			const start = performance.now();
			last = await call('users/stats', { userId: user.id });
			times.push(performance.now() - start);
			assert.equal(last.status, 200, `${tag} ${user.label} run ${i}: HTTP ${last.status}`);
		}
		times.sort((a, b) => a - b);
		const medianMs = times[Math.floor(RUNS / 2)];
		const minMs = times[0];
		const digest = sha256(last.raw);

		results[user.key] = {
			label: user.label,
			userId: user.id,
			status: last.status,
			queries: queryCount,
			medianMs: Number(medianMs.toFixed(2)),
			minMs: Number(minMs.toFixed(2)),
			digest,
			raw: last.raw,
			body: last.body,
		};
		console.log(`  [${tag}] ${user.label}: median=${medianMs.toFixed(1)}ms min=${minMs.toFixed(1)}ms queries=${queryCount} digest=${digest.slice(0, 16)}`);
	}
	return results;
};

try {
	await q(`DROP INDEX IF EXISTS "IDX_note_replyUserId"`);
	await q(`DROP INDEX IF EXISTS "IDX_note_renoteUserId"`);
	await q(`SET session_replication_role = replica`);
	await q(`SET maintenance_work_mem = '512MB'`);
	console.time('load-dataset');

	// Seed 50,000 users (10,000 local + 40,000 remote across 500 hosts).
	await q(`INSERT INTO "user" (
			id, "createdAt", "updatedAt", username, "usernameLower", name, host, "isExplorable"
		)
		SELECT 'u' || lpad(k::text, 9, '0'),
		       '2020-01-01'::timestamptz + k * interval '1 min',
		       '2025-01-01'::timestamptz + k * interval '5 s',
		       'bench' || k,
		       'bench' || k,
		       'Bench User ' || k,
		       ${hostExpr('k')},
		       true
		FROM generate_series(1::bigint, ${TOTAL_USERS}::bigint) k`);

	await q(`INSERT INTO user_profile ("userId", "userHost")
		SELECT id, host
		FROM "user"
		WHERE id LIKE 'u%'`);

	// Seed 1,500,000 notes across 7 strictly disjoint ID blocks:
	//   Block 1 (      1..    100):     100 notes authored by U_TYPICAL (25 replies, 30 renotes, 5 both)
	//   Block 2 (    101.. 40,100):  40,000 notes authored by U_HEAVY (10,000 replies, 12,000 renotes, 1,000 both)
	//   Block 3 ( 40,101.. 42,100):   2,000 notes authored by U_POPULAR (200 replies, 300 renotes)
	//   Block 4 ( 42,101.. 42,200):     100 replies/renotes received by U_TYPICAL (40 replies + 60 renotes)
	//   Block 5 ( 42,201.. 49,200):   7,000 replies/renotes received by U_HEAVY (3,000 replies + 4,000 renotes)
	//   Block 6 ( 49,201..109,200):  60,000 replies/renotes received by U_POPULAR (25,000 replies + 35,000 renotes)
	//   Block 7 (109,201..1,500,000): 1,390,800 background notes (~25% replies, ~30% renotes, targeting u101..u50000)
	await q(`INSERT INTO note (
			id, "createdAt", "userId", "userHost", visibility, text,
			"replyId", "replyUserId", "replyUserHost",
			"renoteId", "renoteUserId", "renoteUserHost"
		)
		SELECT 'n' || lpad(i::text, 10, '0'),
		       '2021-01-01'::timestamptz + i * interval '10 s',
		       '${U_TYPICAL}',
		       NULL,
		       'public'::note_visibility_enum,
		       'Typical user note ' || i,
		       CASE WHEN i <= 25::bigint THEN 'n' || lpad((109200::bigint + i)::text, 10, '0') END,
		       CASE WHEN i <= 25::bigint THEN 'u' || lpad((100::bigint + i)::text, 9, '0') END,
		       NULL,
		       CASE WHEN i BETWEEN 21::bigint AND 50::bigint THEN 'n' || lpad((109300::bigint + i)::text, 10, '0') END,
		       CASE WHEN i BETWEEN 21::bigint AND 50::bigint THEN 'u' || lpad((200::bigint + i)::text, 9, '0') END,
		       NULL
		FROM generate_series(1::bigint, 100::bigint) i`);

	await q(`INSERT INTO note (
			id, "createdAt", "userId", "userHost", visibility, text,
			"replyId", "replyUserId", "replyUserHost",
			"renoteId", "renoteUserId", "renoteUserHost"
		)
		SELECT 'n' || lpad(i::text, 10, '0'),
		       '2021-01-01'::timestamptz + i * interval '10 s',
		       '${U_HEAVY}',
		       NULL,
		       'public'::note_visibility_enum,
		       'Heavy user note ' || i,
		       CASE WHEN r <= 10000::bigint THEN 'n' || lpad((109201::bigint + ((i * 7919::bigint) % 100000::bigint))::text, 10, '0') END,
		       CASE WHEN r <= 10000::bigint THEN 'u' || lpad(reply_uid::text, 9, '0') END,
		       CASE WHEN r <= 10000::bigint THEN ${hostExpr('reply_uid')} END,
		       CASE WHEN r BETWEEN 9001::bigint AND 21000::bigint THEN 'n' || lpad((109201::bigint + ((i * 6151::bigint) % 100000::bigint))::text, 10, '0') END,
		       CASE WHEN r BETWEEN 9001::bigint AND 21000::bigint THEN 'u' || lpad(renote_uid::text, 9, '0') END,
		       CASE WHEN r BETWEEN 9001::bigint AND 21000::bigint THEN ${hostExpr('renote_uid')} END
		FROM (
			SELECT i,
			       i - 100::bigint AS r,
			       101::bigint + ((i * 3571::bigint) % 49900::bigint) AS reply_uid,
			       101::bigint + ((i * 4219::bigint) % 49900::bigint) AS renote_uid
			FROM generate_series(101::bigint, 40100::bigint) i
		) s`);

	await q(`INSERT INTO note (
			id, "createdAt", "userId", "userHost", visibility, text,
			"replyId", "replyUserId", "replyUserHost",
			"renoteId", "renoteUserId", "renoteUserHost"
		)
		SELECT 'n' || lpad(i::text, 10, '0'),
		       '2021-01-01'::timestamptz + i * interval '10 s',
		       '${U_POPULAR}',
		       NULL,
		       'public'::note_visibility_enum,
		       'Popular user note ' || i,
		       CASE WHEN r <= 200::bigint THEN 'n' || lpad((109201::bigint + ((i * 7919::bigint) % 100000::bigint))::text, 10, '0') END,
		       CASE WHEN r <= 200::bigint THEN 'u' || lpad(reply_uid::text, 9, '0') END,
		       CASE WHEN r <= 200::bigint THEN ${hostExpr('reply_uid')} END,
		       CASE WHEN r BETWEEN 201::bigint AND 500::bigint THEN 'n' || lpad((109201::bigint + ((i * 6151::bigint) % 100000::bigint))::text, 10, '0') END,
		       CASE WHEN r BETWEEN 201::bigint AND 500::bigint THEN 'u' || lpad(renote_uid::text, 9, '0') END,
		       CASE WHEN r BETWEEN 201::bigint AND 500::bigint THEN ${hostExpr('renote_uid')} END
		FROM (
			SELECT i,
			       i - 40100::bigint AS r,
			       101::bigint + ((i * 3571::bigint) % 49900::bigint) AS reply_uid,
			       101::bigint + ((i * 4219::bigint) % 49900::bigint) AS renote_uid
			FROM generate_series(40101::bigint, 42100::bigint) i
		) s`);

	const seedReceivedBlock = async (startId, endId, replyCount, targetUid, replyNoteId, renoteNoteId) => {
		await q(`INSERT INTO note (
				id, "createdAt", "userId", "userHost", visibility, text,
				"replyId", "replyUserId", "replyUserHost",
				"renoteId", "renoteUserId", "renoteUserHost"
			)
			SELECT 'n' || lpad(i::text, 10, '0'),
			       '2021-01-01'::timestamptz + i * interval '10 s',
			       'u' || lpad(author_uid::text, 9, '0'),
			       ${hostExpr('author_uid')},
			       'public'::note_visibility_enum,
			       'Inbound note ' || i,
			       CASE WHEN r <= ${replyCount}::bigint THEN '${replyNoteId}' END,
			       CASE WHEN r <= ${replyCount}::bigint THEN '${targetUid}' END,
			       NULL,
			       CASE WHEN r > ${replyCount}::bigint THEN '${renoteNoteId}' END,
			       CASE WHEN r > ${replyCount}::bigint THEN '${targetUid}' END,
			       NULL
			FROM (
				SELECT i,
				       i - ${startId - 1}::bigint AS r,
				       101::bigint + ((i * 7919::bigint) % 49900::bigint) AS author_uid
				FROM generate_series(${startId}::bigint, ${endId}::bigint) i
			) s`);
	};

	await seedReceivedBlock(42_101, 42_200, 40, U_TYPICAL, 'n0000000001', 'n0000000002');
	await seedReceivedBlock(42_201, 49_200, 3_000, U_HEAVY, 'n0000000101', 'n0000000102');
	await seedReceivedBlock(49_201, 109_200, 25_000, U_POPULAR, 'n0000040101', 'n0000040102');

	await q(`INSERT INTO note (
			id, "createdAt", "userId", "userHost", visibility, text,
			"replyId", "replyUserId", "replyUserHost",
			"renoteId", "renoteUserId", "renoteUserHost"
		)
		SELECT 'n' || lpad(i::text, 10, '0'),
		       '2021-01-01'::timestamptz + i * interval '10 s',
		       'u' || lpad(author_uid::text, 9, '0'),
		       ${hostExpr('author_uid')},
		       'public'::note_visibility_enum,
		       'Background note ' || i,
		       CASE WHEN is_reply THEN 'n' || lpad((109201::bigint + ((i * 7919::bigint) % 100000::bigint))::text, 10, '0') END,
		       CASE WHEN is_reply THEN 'u' || lpad(reply_uid::text, 9, '0') END,
		       CASE WHEN is_reply THEN ${hostExpr('reply_uid')} END,
		       CASE WHEN is_renote THEN 'n' || lpad((109201::bigint + ((i * 6151::bigint) % 100000::bigint))::text, 10, '0') END,
		       CASE WHEN is_renote THEN 'u' || lpad(renote_uid::text, 9, '0') END,
		       CASE WHEN is_renote THEN ${hostExpr('renote_uid')} END
		FROM (
			SELECT i,
			       (i % 4::bigint = 0::bigint) AS is_reply,
			       (i % 10::bigint IN (1::bigint, 3::bigint, 7::bigint)) AS is_renote,
			       101::bigint + ((i * 7919::bigint) % 49900::bigint) AS author_uid,
			       101::bigint + ((i * 3571::bigint) % 49900::bigint) AS reply_uid,
			       101::bigint + ((i * 4219::bigint) % 49900::bigint) AS renote_uid
			FROM generate_series(109201::bigint, ${TOTAL_NOTES}::bigint) i
		) s`);

	// Seed 200,000 following rows with guaranteed unique (followerId, followeeId) pairs:
	//   - Target users: 25,640 rows (local + remote followings & followers for u2, u3, u4)
	//   - Background:  174,360 rows strictly among u101..u50000
	const seedTargetFollowings = async (prefix, direction, targetUid, localCount, remoteCount) => {
		if (direction === 'outgoing') {
			await q(`INSERT INTO following (id, "createdAt", "followerId", "followeeId", "followerHost", "followeeHost")
				SELECT '${prefix}l' || lpad(j::text, 6, '0'),
				       '2022-01-01'::timestamptz + j * interval '1 s',
				       '${targetUid}',
				       'u' || lpad((100::bigint + j)::text, 9, '0'),
				       NULL,
				       NULL
				FROM generate_series(1::bigint, ${localCount}::bigint) j`);
			await q(`INSERT INTO following (id, "createdAt", "followerId", "followeeId", "followerHost", "followeeHost")
				SELECT '${prefix}r' || lpad(j::text, 6, '0'),
				       '2022-01-01'::timestamptz + j * interval '1 s',
				       '${targetUid}',
				       'u' || lpad((${LOCAL_USERS}::bigint + j)::text, 9, '0'),
				       NULL,
				       ${hostExpr(`${LOCAL_USERS}::bigint + j`)}
				FROM generate_series(1::bigint, ${remoteCount}::bigint) j`);
		} else {
			await q(`INSERT INTO following (id, "createdAt", "followerId", "followeeId", "followerHost", "followeeHost")
				SELECT '${prefix}l' || lpad(j::text, 6, '0'),
				       '2022-02-01'::timestamptz + j * interval '1 s',
				       'u' || lpad((100::bigint + j)::text, 9, '0'),
				       '${targetUid}',
				       NULL,
				       NULL
				FROM generate_series(1::bigint, ${localCount}::bigint) j`);
			await q(`INSERT INTO following (id, "createdAt", "followerId", "followeeId", "followerHost", "followeeHost")
				SELECT '${prefix}r' || lpad(j::text, 6, '0'),
				       '2022-02-01'::timestamptz + j * interval '1 s',
				       'u' || lpad((${LOCAL_USERS}::bigint + j)::text, 9, '0'),
				       '${targetUid}',
				       ${hostExpr(`${LOCAL_USERS}::bigint + j`)},
				       NULL
				FROM generate_series(1::bigint, ${remoteCount}::bigint) j`);
		}
	};

	await seedTargetFollowings('fto', 'outgoing', U_TYPICAL, 25, 35);
	await seedTargetFollowings('fti', 'incoming', U_TYPICAL, 30, 50);
	await seedTargetFollowings('fho', 'outgoing', U_HEAVY, 1_500, 2_500);
	await seedTargetFollowings('fhi', 'incoming', U_HEAVY, 2_000, 4_000);
	await seedTargetFollowings('fpo', 'outgoing', U_POPULAR, 200, 300);
	await seedTargetFollowings('fpi', 'incoming', U_POPULAR, 5_000, 10_000);

	const BG_FOLLOWINGS = TOTAL_FOLLOWINGS - (60 + 80 + 4_000 + 6_000 + 500 + 15_000);
	await q(`INSERT INTO following (id, "createdAt", "followerId", "followeeId", "followerHost", "followeeHost")
		SELECT 'fbg' || lpad(k::text, 7, '0'),
		       '2022-03-01'::timestamptz + k * interval '1 s',
		       'u' || lpad(follower_uid::text, 9, '0'),
		       'u' || lpad(followee_uid::text, 9, '0'),
		       ${hostExpr('follower_uid')},
		       ${hostExpr('followee_uid')}
		FROM (
			SELECT k,
			       101::bigint + (k / 10::bigint) AS follower_uid,
			       101::bigint + (((k / 10::bigint) + 1::bigint + (k % 10::bigint) * 4999::bigint) % 49900::bigint) AS followee_uid
			FROM generate_series(0::bigint, ${BG_FOLLOWINGS - 1}::bigint) k
		) s`);

	// Seed secondary tables exercised by users/stats (none for U_EMPTY so driveUsage = null is verified).
	const seedDriveFiles = async (prefix, uid, count, size) => {
		await q(`INSERT INTO drive_file (
				id, "createdAt", "userId", "userHost", md5, name, type, size, "storedInternal", url, "isLink"
			)
			SELECT '${prefix}' || lpad(j::text, 7, '0'),
			       '2023-01-01'::timestamptz + j * interval '1 s',
			       '${uid}',
			       NULL,
			       md5('${prefix}-' || j),
			       'file-' || j || '.png',
			       'image/png',
			       ${size},
			       false,
			       'https://files.example/${prefix}-' || j || '.png',
			       false
			FROM generate_series(1::bigint, ${count}::bigint) j`);
	};

	await seedDriveFiles('dft', U_TYPICAL, 10, 4_096);
	await seedDriveFiles('dfh', U_HEAVY, 50, 8_192);
	await seedDriveFiles('dfp', U_POPULAR, 20, 16_384);

	const seedReactionsAndVotes = async (prefix, uid, noteStartId, sentReact, recvReact, sentVotes, recvVotes, favorites) => {
		await q(`INSERT INTO note_reaction (id, "createdAt", "userId", "noteId", reaction)
			SELECT '${prefix}s' || lpad(j::text, 6, '0'),
			       '2023-02-01'::timestamptz + j * interval '1 s',
			       '${uid}',
			       'n' || lpad((109200::bigint + j)::text, 10, '0'),
			       '👍'
			FROM generate_series(1::bigint, ${sentReact}::bigint) j`);

		await q(`INSERT INTO note_reaction (id, "createdAt", "userId", "noteId", reaction)
			SELECT '${prefix}r' || lpad(j::text, 6, '0'),
			       '2023-02-02'::timestamptz + j * interval '1 s',
			       'u' || lpad((500::bigint + j)::text, 9, '0'),
			       'n' || lpad((${noteStartId - 1}::bigint + j)::text, 10, '0'),
			       '❤️'
			FROM generate_series(1::bigint, ${recvReact}::bigint) j`);

		await q(`INSERT INTO poll_vote (id, "createdAt", "userId", "noteId", choice)
			SELECT '${prefix}v' || lpad(j::text, 6, '0'),
			       '2023-03-01'::timestamptz + j * interval '1 s',
			       '${uid}',
			       'n' || lpad((109200::bigint + j)::text, 10, '0'),
			       0
			FROM generate_series(1::bigint, ${sentVotes}::bigint) j`);

		await q(`INSERT INTO poll_vote (id, "createdAt", "userId", "noteId", choice)
			SELECT '${prefix}w' || lpad(j::text, 6, '0'),
			       '2023-03-02'::timestamptz + j * interval '1 s',
			       'u' || lpad((500::bigint + j)::text, 9, '0'),
			       'n' || lpad((${noteStartId - 1}::bigint + j)::text, 10, '0'),
			       0
			FROM generate_series(1::bigint, ${recvVotes}::bigint) j`);

		await q(`INSERT INTO note_favorite (id, "createdAt", "userId", "noteId")
			SELECT '${prefix}f' || lpad(j::text, 6, '0'),
			       '2023-04-01'::timestamptz + j * interval '1 s',
			       '${uid}',
			       'n' || lpad((109200::bigint + j)::text, 10, '0')
			FROM generate_series(1::bigint, ${favorites}::bigint) j`);
	};

	await seedReactionsAndVotes('rt', U_TYPICAL, 1, 15, 20, 5, 8, 4);
	await seedReactionsAndVotes('rh', U_HEAVY, 101, 200, 500, 50, 100, 20);
	await seedReactionsAndVotes('rp', U_POPULAR, 40_101, 50, 1_000, 10, 200, 12);

	// Pages & page_like rows (1 background page liked by u2/u3/u4, plus 1 owned page each).
	await q(`INSERT INTO page (
			id, "createdAt", "updatedAt", title, name, "alignCenter", font, "userId", visibility
		) VALUES
			('pgbg000001', '2023-05-01'::timestamptz, '2023-05-01'::timestamptz, 'Background Page', 'bg-page', false, 'sans-serif', '${userId(500)}', 'public'),
			('pgty000001', '2023-05-01'::timestamptz, '2023-05-01'::timestamptz, 'Typical Page', 'typical-page', false, 'sans-serif', '${U_TYPICAL}', 'public'),
			('pghv000001', '2023-05-01'::timestamptz, '2023-05-01'::timestamptz, 'Heavy Page', 'heavy-page', false, 'sans-serif', '${U_HEAVY}', 'public'),
			('pgpp000001', '2023-05-01'::timestamptz, '2023-05-01'::timestamptz, 'Popular Page', 'popular-page', false, 'sans-serif', '${U_POPULAR}', 'public')`);

	await q(`INSERT INTO page_like (id, "createdAt", "userId", "pageId") VALUES
			('plst000001', '2023-05-02'::timestamptz, '${U_TYPICAL}', 'pgbg000001'),
			('plsh000001', '2023-05-02'::timestamptz, '${U_HEAVY}', 'pgbg000001'),
			('plsp000001', '2023-05-02'::timestamptz, '${U_POPULAR}', 'pgbg000001')`);

	const seedPageLiked = async (prefix, pageId, count) => {
		await q(`INSERT INTO page_like (id, "createdAt", "userId", "pageId")
			SELECT '${prefix}' || lpad(j::text, 7, '0'),
			       '2023-05-03'::timestamptz + j * interval '1 s',
			       'u' || lpad((500::bigint + j)::text, 9, '0'),
			       '${pageId}'
			FROM generate_series(1::bigint, ${count}::bigint) j`);
	};

	await seedPageLiked('plt', 'pgty000001', 3);
	await seedPageLiked('plh', 'pghv000001', 30);
	await seedPageLiked('plp', 'pgpp000001', 40);

	await q(`RESET session_replication_role`);
	await q(`VACUUM (ANALYZE) "user", user_profile, note, following, drive_file, note_reaction, poll_vote, note_favorite, page, page_like`);
	console.timeEnd('load-dataset');

	// Verify exact seeded counts and reply/renote distribution.
	const [dist] = await q(`SELECT
		(SELECT count(*)::bigint FROM "user") AS total_users,
		(SELECT count(*)::bigint FROM note) AS total_notes,
		(SELECT count(*)::bigint FROM note WHERE "replyUserId" IS NOT NULL) AS reply_notes,
		(SELECT count(*)::bigint FROM note WHERE "renoteUserId" IS NOT NULL) AS renote_notes,
		(SELECT count(*)::bigint FROM following) AS total_followings`);
	assert.equal(Number(dist.total_users), TOTAL_USERS, 'total user count mismatch');
	assert.equal(Number(dist.total_notes), TOTAL_NOTES, 'total note count mismatch');
	assert.equal(Number(dist.total_followings), TOTAL_FOLLOWINGS, 'total following count mismatch');

	// Verify legacy 19-query SQL produces exact expected ground-truth stats for all 4 profiles.
	const legacyStatsByKey = {};
	for (const user of targetUsers) {
		const legacy = await computeLegacyStats(user.id);
		assert.deepEqual(legacy, expectedStats[user.key], `legacy SQL ground-truth mismatch for ${user.label}`);
		legacyStatsByKey[user.key] = legacy;
	}

	// BEFORE: EXPLAIN without IDX_note_replyUserId and IDX_note_renoteUserId, plus
	// legacy separate COUNTs vs consolidated COUNTs.
	const sqlBefore = {};
	const consolidationResults = [];
	const diagnosticExplains = [];

	console.log('Running BEFORE EXPLAINs (no replyUserId/renoteUserId indexes + SQL consolidation)...');
	for (const user of targetUsers) {
		const repliedBefore = await explain(`BEFORE (no index) — repliedCount (${user.label})`, SQL.repliedCount, [user.id]);
		const renotedBefore = await explain(`BEFORE (no index) — renotedCount (${user.label})`, SQL.renotedCount, [user.id]);
		sqlBefore[user.key] = {
			repliedMs: repliedBefore.execMs,
			renotedMs: renotedBefore.execMs,
		};

		const lNotes = await explain(`CONSOLIDATION BEFORE — notesCount (${user.label})`, SQL.legacyNotesCount, [user.id]);
		const lReplies = await explain(`CONSOLIDATION BEFORE — repliesCount (${user.label})`, SQL.legacyRepliesCount, [user.id]);
		const lRenotes = await explain(`CONSOLIDATION BEFORE — renotesCount (${user.label})`, SQL.legacyRenotesCount, [user.id]);
		const cNoteStats = await explain(`CONSOLIDATION AFTER — noteStats (${user.label})`, SQL.consolidatedNoteStats, [user.id]);

		const lLocalFollowing = await explain(`CONSOLIDATION BEFORE — localFollowingCount (${user.label})`, SQL.legacyLocalFollowing, [user.id]);
		const lRemoteFollowing = await explain(`CONSOLIDATION BEFORE — remoteFollowingCount (${user.label})`, SQL.legacyRemoteFollowing, [user.id]);
		const cFollowingStats = await explain(`CONSOLIDATION AFTER — followingStats (${user.label})`, SQL.consolidatedFollowingStats, [user.id]);

		const lLocalFollowers = await explain(`CONSOLIDATION BEFORE — localFollowersCount (${user.label})`, SQL.legacyLocalFollowers, [user.id]);
		const lRemoteFollowers = await explain(`CONSOLIDATION BEFORE — remoteFollowersCount (${user.label})`, SQL.legacyRemoteFollowers, [user.id]);
		const cFollowersStats = await explain(`CONSOLIDATION AFTER — followersStats (${user.label})`, SQL.consolidatedFollowersStats, [user.id]);

		const legacyNotesSum = Number(((lNotes.execMs ?? 0) + (lReplies.execMs ?? 0) + (lRenotes.execMs ?? 0)).toFixed(2));
		const legacyFollowingSum = Number(((lLocalFollowing.execMs ?? 0) + (lRemoteFollowing.execMs ?? 0)).toFixed(2));
		const legacyFollowersSum = Number(((lLocalFollowers.execMs ?? 0) + (lRemoteFollowers.execMs ?? 0)).toFixed(2));

		consolidationResults.push({
			user: user.label,
			noteStatsBefore3Ms: legacyNotesSum,
			noteStatsAfter1Ms: cNoteStats.execMs,
			followingBefore2Ms: legacyFollowingSum,
			followingAfter1Ms: cFollowingStats.execMs,
			followersBefore2Ms: legacyFollowersSum,
			followersAfter1Ms: cFollowersStats.execMs,
		});
	}

	// Diagnostic EXPLAINs for secondary JOIN counts to record whether any bottleneck remains.
	for (const user of [targetUsers[2], targetUsers[3]]) {
		const pollVoted = await explain(`DIAGNOSTIC — pollVotedCount (${user.label})`, SQL.pollVotedCount, [user.id]);
		const recvReact = await explain(`DIAGNOSTIC — receivedReactionsCount (${user.label})`, SQL.receivedReactionsCount, [user.id]);
		diagnosticExplains.push({
			user: user.label,
			pollVotedMs: pollVoted.execMs,
			receivedReactionsMs: recvReact.execMs,
		});
	}

	console.log('Running BEFORE API suite (without IDX_note_replyUserId / IDX_note_renoteUserId)...');
	const apiBefore = await runApiSuite('BEFORE (no indexes)');

	// Create both partial indexes and measure build durations.
	console.log('Creating partial indexes IDX_note_replyUserId and IDX_note_renoteUserId...');
	const replyIdxStart = performance.now();
	await q(`CREATE INDEX "IDX_note_replyUserId" ON "note" ("replyUserId") WHERE "replyUserId" IS NOT NULL`);
	const createReplyIndexMs = performance.now() - replyIdxStart;

	const renoteIdxStart = performance.now();
	await q(`CREATE INDEX "IDX_note_renoteUserId" ON "note" ("renoteUserId") WHERE "renoteUserId" IS NOT NULL`);
	const createRenoteIndexMs = performance.now() - renoteIdxStart;

	await q(`ANALYZE note`);

	const [sizes] = await q(`SELECT
		pg_relation_size('"IDX_note_replyUserId"')::bigint AS reply_idx_bytes,
		pg_size_pretty(pg_relation_size('"IDX_note_replyUserId"')) AS reply_idx_size,
		pg_relation_size('"IDX_note_renoteUserId"')::bigint AS renote_idx_bytes,
		pg_size_pretty(pg_relation_size('"IDX_note_renoteUserId"')) AS renote_idx_size,
		pg_relation_size('note')::bigint AS note_bytes,
		pg_size_pretty(pg_relation_size('note')) AS note_size,
		pg_total_relation_size('note')::bigint AS note_total_bytes,
		pg_size_pretty(pg_total_relation_size('note')) AS note_total_size`);

	const replyIdxPct = ((Number(sizes.reply_idx_bytes) / Number(sizes.note_bytes)) * 100).toFixed(2);
	const renoteIdxPct = ((Number(sizes.renote_idx_bytes) / Number(sizes.note_bytes)) * 100).toFixed(2);

	// AFTER: EXPLAIN with both partial indexes.
	const sqlAfter = {};
	console.log('Running AFTER EXPLAINs (with IDX_note_replyUserId and IDX_note_renoteUserId)...');
	for (const user of targetUsers) {
		const repliedAfter = await explain(`AFTER (indexed) — repliedCount (${user.label})`, SQL.repliedCount, [user.id]);
		const renotedAfter = await explain(`AFTER (indexed) — renotedCount (${user.label})`, SQL.renotedCount, [user.id]);
		assert.ok(
			repliedAfter.plan.includes('IDX_note_replyUserId'),
			`Expected IDX_note_replyUserId in plan for ${user.label}:\n${repliedAfter.plan}`,
		);
		assert.ok(
			!repliedAfter.plan.includes('Seq Scan on note'),
			`Unexpected Seq Scan on note for repliedCount (${user.label}):\n${repliedAfter.plan}`,
		);
		assert.ok(
			renotedAfter.plan.includes('IDX_note_renoteUserId'),
			`Expected IDX_note_renoteUserId in plan for ${user.label}:\n${renotedAfter.plan}`,
		);
		assert.ok(
			!renotedAfter.plan.includes('Seq Scan on note'),
			`Unexpected Seq Scan on note for renotedCount (${user.label}):\n${renotedAfter.plan}`,
		);
		sqlAfter[user.key] = {
			repliedMs: repliedAfter.execMs,
			renotedMs: renotedAfter.execMs,
		};
	}

	console.log('Running AFTER API suite (with IDX_note_replyUserId and IDX_note_renoteUserId)...');
	const apiAfter = await runApiSuite('AFTER (indexed)');

	// Verify exact JSON equality (before vs after, and API vs legacy 19-query SQL) and query count (19 -> 15).
	const apiComparisonLines = [
		'## Real API Latency & Query Count (`POST /api/users/stats`)\n',
		`Query count per request: **${LEGACY_QUERY_COUNT} (legacy) -> ${EXPECTED_QUERY_COUNT} (consolidated)** (-${LEGACY_QUERY_COUNT - EXPECTED_QUERY_COUNT} queries). Both \`before\` and \`after\` API timings run the consolidated ${EXPECTED_QUERY_COUNT}-query handler (\`before\` without the 2 partial indexes, \`after\` with \`IDX_note_replyUserId\` and \`IDX_note_renoteUserId\`).\n`,
		`| user profile | queries | before (${EXPECTED_QUERY_COUNT}q, no indexes) median (ms) | after (${EXPECTED_QUERY_COUNT}q, indexed) median (ms) | speedup | before (${EXPECTED_QUERY_COUNT}q, no indexes) min (ms) | after (${EXPECTED_QUERY_COUNT}q, indexed) min (ms) | JSON & digest match |`,
		'| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
	];
	const apiComparisonRows = [];

	for (const user of targetUsers) {
		const b = apiBefore[user.key];
		const a = apiAfter[user.key];
		const legacy = legacyStatsByKey[user.key];

		assert.equal(b.queries, EXPECTED_QUERY_COUNT, `before query count for ${user.label}: expected ${EXPECTED_QUERY_COUNT}, got ${b.queries}`);
		assert.equal(a.queries, EXPECTED_QUERY_COUNT, `after query count for ${user.label}: expected ${EXPECTED_QUERY_COUNT}, got ${a.queries}`);
		assert.equal(a.digest, b.digest, `Digest mismatch for ${user.label}: before=${b.digest} after=${a.digest}`);
		assert.equal(a.raw, b.raw, `Byte-for-byte JSON mismatch for ${user.label}`);
		assert.deepEqual(a.body, legacy, `API body mismatch vs legacy 19-query SQL for ${user.label}`);
		assert.equal(JSON.stringify(a.body), JSON.stringify(legacy), `Canonical JSON mismatch vs legacy 19-query SQL for ${user.label}`);

		const speedup = a.medianMs > 0 ? b.medianMs / a.medianMs : Infinity;
		apiComparisonLines.push(
			`| ${user.label} | ${LEGACY_QUERY_COUNT} -> ${a.queries} | ${b.medianMs.toFixed(1)} | ${a.medianMs.toFixed(1)} | ${speedup.toFixed(2)}x | ${b.minMs.toFixed(1)} | ${a.minMs.toFixed(1)} | \`${a.digest.slice(0, 16)}\` (exact) |`,
		);
		apiComparisonRows.push({
			key: user.key,
			label: user.label,
			userId: user.id,
			legacyQueries: LEGACY_QUERY_COUNT,
			queries: a.queries,
			beforeMedianMs: b.medianMs,
			afterMedianMs: a.medianMs,
			beforeMinMs: b.minMs,
			afterMinMs: a.minMs,
			speedup: Number(speedup.toFixed(2)),
			digest: a.digest,
			identical: a.raw === b.raw,
			matchesLegacySql: true,
		});
	}
	apiComparisonLines.push('');

	const indexExplainLines = [
		'## SQL EXPLAIN Execution Time — `repliedCount` & `renotedCount` (Before vs After Partial Indexes)\n',
		'| user profile | repliedCount before (ms) | repliedCount after (ms) | replied speedup | renotedCount before (ms) | renotedCount after (ms) | renoted speedup |',
		'| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
	];
	const indexExplainRows = [];
	for (const user of targetUsers) {
		const b = sqlBefore[user.key];
		const a = sqlAfter[user.key];
		const repSpeedup = a.repliedMs > 0 ? b.repliedMs / a.repliedMs : Infinity;
		const renSpeedup = a.renotedMs > 0 ? b.renotedMs / a.renotedMs : Infinity;
		indexExplainLines.push(
			`| ${user.label} | ${b.repliedMs.toFixed(2)} | ${a.repliedMs.toFixed(2)} | ${repSpeedup.toFixed(1)}x | ${b.renotedMs.toFixed(2)} | ${a.renotedMs.toFixed(2)} | ${renSpeedup.toFixed(1)}x |`,
		);
		indexExplainRows.push({
			key: user.key,
			label: user.label,
			repliedBeforeMs: b.repliedMs,
			repliedAfterMs: a.repliedMs,
			repliedSpeedup: Number(repSpeedup.toFixed(2)),
			renotedBeforeMs: b.renotedMs,
			renotedAfterMs: a.renotedMs,
			renotedSpeedup: Number(renSpeedup.toFixed(2)),
		});
	}
	indexExplainLines.push('');

	const consolidationLines = [
		'## SQL EXPLAIN Execution Time — COUNT Consolidation (Legacy Separate Queries vs Single Aggregate)\n',
		'| user profile | noteStats 3->1 (ms) | followingStats 2->1 (ms) | followersStats 2->1 (ms) |',
		'| --- | --- | --- | --- |',
		...consolidationResults.map(r =>
			`| ${r.user} | ${r.noteStatsBefore3Ms.toFixed(2)} -> ${r.noteStatsAfter1Ms.toFixed(2)} | ${r.followingBefore2Ms.toFixed(2)} -> ${r.followingAfter1Ms.toFixed(2)} | ${r.followersBefore2Ms.toFixed(2)} -> ${r.followersAfter1Ms.toFixed(2)} |`,
		),
		'',
	];

	const diagnosticLines = [
		'## Diagnostic SQL EXPLAIN — Secondary JOIN Counts (`pollVotedCount` & `receivedReactionsCount`)\n',
		'| user profile | pollVotedCount (ms) | receivedReactionsCount (ms) |',
		'| --- | ---: | ---: |',
		...diagnosticExplains.map(r =>
			`| ${r.user} | ${r.pollVotedMs.toFixed(2)} | ${r.receivedReactionsMs.toFixed(2)} |`,
		),
		'',
	];

	const replySharePct = ((Number(dist.reply_notes) / Number(dist.total_notes)) * 100).toFixed(1);
	const renoteSharePct = ((Number(dist.renote_notes) / Number(dist.total_notes)) * 100).toFixed(1);

	const header = [
		'# IDX_note_replyUserId, IDX_note_renoteUserId & users/stats COUNT Consolidation Benchmark\n',
		`Dataset: ${TOTAL_USERS.toLocaleString()} users (${LOCAL_USERS.toLocaleString()} local, ${(TOTAL_USERS - LOCAL_USERS).toLocaleString()} remote), ` +
		`${Number(dist.total_notes).toLocaleString()} notes (${Number(dist.reply_notes).toLocaleString()} = ${replySharePct}% replies, ` +
		`${Number(dist.renote_notes).toLocaleString()} = ${renoteSharePct}% renotes), ` +
		`${Number(dist.total_followings).toLocaleString()} following rows.\n`,
		`Timing: median of ${RUNS} API runs after ${WARMUPS} warmups; strict byte-for-byte JSON equality and legacy 19-query SQL equivalence verified.\n`,
		'## Index Sizes & `CREATE INDEX` Build Times (1,500,000 notes)\n',
		`- \`IDX_note_replyUserId\`: **${sizes.reply_idx_size}** (${sizes.reply_idx_bytes} bytes, ${replyIdxPct}% of \`note\` heap), build time: **${createReplyIndexMs.toFixed(1)} ms**`,
		`- \`IDX_note_renoteUserId\`: **${sizes.renote_idx_size}** (${sizes.renote_idx_bytes} bytes, ${renoteIdxPct}% of \`note\` heap), build time: **${createRenoteIndexMs.toFixed(1)} ms**`,
		`- \`note\` heap (\`pg_relation_size('note')\`): **${sizes.note_size}** (${sizes.note_bytes} bytes)`,
		`- \`note\` total (\`pg_total_relation_size('note')\`): **${sizes.note_total_size}** (${sizes.note_total_bytes} bytes)\n`,
		apiComparisonLines.join('\n'),
		indexExplainLines.join('\n'),
		consolidationLines.join('\n'),
		diagnosticLines.join('\n'),
		'## EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)\n',
	];

	const report = header.join('\n') + out.join('\n') + '\n';
	const summaryData = {
		dataset: {
			users: Number(dist.total_users),
			localUsers: LOCAL_USERS,
			remoteUsers: TOTAL_USERS - LOCAL_USERS,
			totalNotes: Number(dist.total_notes),
			replyNotes: Number(dist.reply_notes),
			renoteNotes: Number(dist.renote_notes),
			totalFollowings: Number(dist.total_followings),
		},
		indexes: {
			replyUserId: {
				name: 'IDX_note_replyUserId',
				bytes: Number(sizes.reply_idx_bytes),
				size: sizes.reply_idx_size,
				percentOfHeap: Number(replyIdxPct),
				createIndexMs: Number(createReplyIndexMs.toFixed(2)),
			},
			renoteUserId: {
				name: 'IDX_note_renoteUserId',
				bytes: Number(sizes.renote_idx_bytes),
				size: sizes.renote_idx_size,
				percentOfHeap: Number(renoteIdxPct),
				createIndexMs: Number(createRenoteIndexMs.toFixed(2)),
			},
			noteHeapBytes: Number(sizes.note_bytes),
			noteHeapSize: sizes.note_size,
			noteTotalBytes: Number(sizes.note_total_bytes),
			noteTotalSize: sizes.note_total_size,
		},
		queryCountReduction: {
			legacy: LEGACY_QUERY_COUNT,
			consolidated: EXPECTED_QUERY_COUNT,
			saved: LEGACY_QUERY_COUNT - EXPECTED_QUERY_COUNT,
		},
		apiComparison: apiComparisonRows,
		indexExplainComparison: indexExplainRows,
		consolidationExplainComparison: consolidationResults,
		diagnosticExplains,
	};

	await writeFile(resolve(f.output, 'explain.md'), report);
	await writeFile(resolve(f.output, 'summary.json'), JSON.stringify(summaryData, null, 2) + '\n');

	console.log('\n' + header.slice(0, -1).join('\n'));
} finally {
	await f.stop();
}
