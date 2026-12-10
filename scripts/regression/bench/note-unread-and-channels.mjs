// Synthetic EXPLAIN and real API benchmark for note_unread partial/composite
// indexes, UserEntityService unread/dedup cleanup, and ChannelEntityService.packMany.
//
// Seeds 200,000 users, 100 channels (25 with banners), and 1,500,502 note_unread
// rows across target profiles:
//   - u1 (channel-heavy): 200,000 channel unreads across 5 followed channels,
//     0 specified, 0 mentions, 20 mutings, 10 received follow requests, 2FA + 2 security keys.
//   - u2 (1-channel user): 200,000 unreads in unfollowed channels, 0 unreads in
//     1 followed channel, 1 specified unread, 1 mention unread.
//   - u3 (50-channel user): 50 followed channels with 50,000 unreads concentrated
//     in 2 channels (25,000 each) and 0 unreads in the remaining 48 channels.
//   - u4 (channel owner): owns 50 channels (20 with lastNotedAt for featured),
//     follows 10 of them, has unreads in 5 of them.
//
// Compares BEFORE (without the 3 new partial indexes) vs AFTER (with all 3
// partial indexes) using EXPLAIN (ANALYZE, BUFFERS, COSTS OFF), median of 11
// API runs after 2 warmups, exact query counts, byte-for-byte JSON equality
// across i, channels/featured, channels/followed, channels/owned, and
// channels/show, plus index sizes and CREATE INDEX build times.
//
// Usage (maintenance-env only, after node scripts/regression/build.mjs):
//   node scripts/regression/bench/note-unread-and-channels.mjs [--output <name>]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fixture } from '../harness.mjs';

const outArgIndex = process.argv.indexOf('--output');
const outputName = outArgIndex !== -1 && process.argv[outArgIndex + 1]
	? process.argv[outArgIndex + 1]
	: 'bench-note-unread-and-channels';

const f = await fixture({ output: outputName });
const out = [];
const q = async (sql, params) => (await f.db.query(sql, params)).rows;
const userId = k => `u${String(k).padStart(9, '0')}`;
const channelId = k => `c${String(k).padStart(9, '0')}`;
const token = k => `bt${String(k).padStart(3, '0')}`.padEnd(16, '0');

const TOTAL_USERS = 200_000;
const TOTAL_CHANNELS = 100;
const BANNER_FILES = 25;
const U1_CHANNEL_UNREADS = 200_000;
const U2_UNFOLLOWED_UNREADS = 200_000;
const U3_CHANNEL_UNREADS = 50_000;
const U4_CHANNEL_UNREADS = 500;
const BACKGROUND_UNREADS = 1_050_000;
const WARMUPS = 2;
const RUNS = 11;

const U_HEAVY = userId(1);
const U_ONE_CHANNEL = userId(2);
const U_FIFTY_CHANNELS = userId(3);
const U_OWNER = userId(4);

const U1_FOLLOWED_CHANNELS = Array.from({ length: 5 }, (_, i) => channelId(i + 1));
const U2_FOLLOWED_CHANNELS = [channelId(99)];
const U3_FOLLOWED_CHANNELS = Array.from({ length: 50 }, (_, i) => channelId(i + 1));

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

// SQL statements mirroring legacy vs optimized queries.
const SQL = {
	legacyHasUnreadSpecified: `SELECT COUNT(DISTINCT("NoteUnread"."id")) AS "cnt" FROM "note_unread" "NoteUnread" WHERE "NoteUnread"."userId" = $1 AND "NoteUnread"."isSpecified" = true`,
	newHasUnreadSpecified: `SELECT "NoteUnread"."id" FROM "note_unread" "NoteUnread" WHERE "NoteUnread"."userId" = $1 AND "NoteUnread"."isSpecified" = true ORDER BY "NoteUnread"."id" DESC LIMIT 1`,
	legacyHasUnreadMentions: `SELECT COUNT(DISTINCT("NoteUnread"."id")) AS "cnt" FROM "note_unread" "NoteUnread" WHERE "NoteUnread"."userId" = $1 AND "NoteUnread"."isMentioned" = true`,
	newHasUnreadMentions: `SELECT "NoteUnread"."id" FROM "note_unread" "NoteUnread" WHERE "NoteUnread"."userId" = $1 AND "NoteUnread"."isMentioned" = true ORDER BY "NoteUnread"."id" DESC LIMIT 1`,
	legacyHasUnreadChannelOne: `SELECT "NoteUnread"."id" FROM "note_unread" "NoteUnread" WHERE "NoteUnread"."userId" = $1 AND "NoteUnread"."noteChannelId" IN ($2) LIMIT 1`,
	newHasUnreadChannelOne: `SELECT "NoteUnread"."id" FROM "note_unread" "NoteUnread" WHERE "NoteUnread"."userId" = $1 AND "NoteUnread"."noteChannelId" IN ($2) ORDER BY "NoteUnread"."noteChannelId" ASC, "NoteUnread"."id" ASC LIMIT 1`,
	legacyHasUnreadChannelMany: `SELECT "NoteUnread"."id" FROM "note_unread" "NoteUnread" WHERE "NoteUnread"."userId" = $1 AND "NoteUnread"."noteChannelId" = ANY($2::varchar[]) LIMIT 1`,
	newHasUnreadChannelMany: `SELECT "NoteUnread"."id" FROM "note_unread" "NoteUnread" WHERE "NoteUnread"."userId" = $1 AND "NoteUnread"."noteChannelId" = ANY($2::varchar[]) ORDER BY "NoteUnread"."noteChannelId" ASC, "NoteUnread"."id" ASC LIMIT 1`,
	channelPackDistinct: `SELECT DISTINCT "noteChannelId" AS "channelId" FROM "note_unread" WHERE "userId" = $1 AND "noteChannelId" = ANY($2::varchar[])`,
	channelPackExists: `SELECT c.id AS "channelId" FROM unnest($2::varchar[]) AS c(id) WHERE EXISTS (SELECT 1 FROM "note_unread" u WHERE u."userId" = $1 AND u."noteChannelId" = c.id)`,
	legacyPendingFollowRequest: `SELECT COUNT(DISTINCT("FollowRequest"."id")) AS "cnt" FROM "follow_request" "FollowRequest" WHERE "FollowRequest"."followeeId" = $1`,
	newPendingFollowRequest: `SELECT "FollowRequest"."id" FROM "follow_request" "FollowRequest" WHERE "FollowRequest"."followeeId" = $1 LIMIT 1`,
};

const apiCases = [
	{ key: 'i_u1', label: 'i (u1: 200k channel unreads, 0 spec/mention, 2FA)', endpoint: 'i', params: {}, userK: 1 },
	{ key: 'i_u2', label: 'i (u2: 1 followed ch, 200k unfollowed unreads, 1 spec/mention)', endpoint: 'i', params: {}, userK: 2 },
	{ key: 'i_u3', label: 'i (u3: 50 followed ch, 50k unreads in 2 ch)', endpoint: 'i', params: {}, userK: 3 },
	{ key: 'featured_anon', label: 'channels/featured (anonymous)', endpoint: 'channels/featured', params: {}, userK: null },
	{ key: 'featured_u3', label: 'channels/featured (u3)', endpoint: 'channels/featured', params: {}, userK: 3 },
	{ key: 'followed_u2', label: 'channels/followed (u2: 1 channel)', endpoint: 'channels/followed', params: { limit: 5 }, userK: 2 },
	{ key: 'followed_u3', label: 'channels/followed (u3: 50 channels)', endpoint: 'channels/followed', params: { limit: 50 }, userK: 3 },
	{ key: 'owned_u4', label: 'channels/owned (u4: 50 channels)', endpoint: 'channels/owned', params: { limit: 50 }, userK: 4 },
	{ key: 'show_u3', label: 'channels/show (u3: c000000001)', endpoint: 'channels/show', params: { channelId: channelId(1) }, userK: 3 },
];

const validateResponse = (entry, res) => {
	assert.equal(res.status, 200, `${entry.label}: HTTP ${res.status}: ${res.raw.slice(0, 300)}`);
	const b = res.body;
	if (entry.key === 'i_u1') {
		assert.equal(b.hasUnreadSpecifiedNotes, false);
		assert.equal(b.hasUnreadMentions, false);
		assert.equal(b.hasUnreadChannel, true);
		assert.equal(b.hasPendingReceivedFollowRequest, true);
		assert.equal(b.securityKeys, true);
		assert.equal(b.securityKeysList.length, 2);
	} else if (entry.key === 'i_u2') {
		assert.equal(b.hasUnreadSpecifiedNotes, true);
		assert.equal(b.hasUnreadMentions, true);
		assert.equal(b.hasUnreadChannel, false);
		assert.equal(b.hasPendingReceivedFollowRequest, false);
	} else if (entry.key === 'i_u3') {
		assert.equal(b.hasUnreadSpecifiedNotes, false);
		assert.equal(b.hasUnreadMentions, false);
		assert.equal(b.hasUnreadChannel, true);
		assert.equal(b.hasPendingReceivedFollowRequest, false);
	} else if (entry.key === 'featured_anon') {
		assert.equal(b.length, 10);
		assert.equal('isFollowing' in b[0], false);
		assert.equal('hasUnreadNote' in b[0], false);
	} else if (entry.key === 'featured_u3') {
		assert.equal(b.length, 10);
		assert.ok(b.every(ch => ch.isFollowing === true));
		assert.equal(b.filter(ch => ch.hasUnreadNote === true).length, 2);
	} else if (entry.key === 'followed_u2') {
		assert.equal(b.length, 1);
		assert.equal(b[0].id, channelId(99));
		assert.equal(b[0].isFollowing, true);
		assert.equal(b[0].hasUnreadNote, false);
	} else if (entry.key === 'followed_u3') {
		assert.equal(b.length, 50);
		assert.ok(b.every(ch => ch.isFollowing === true));
		assert.equal(b.filter(ch => ch.hasUnreadNote === true).length, 2);
		assert.equal(b.filter(ch => ch.bannerUrl != null).length, BANNER_FILES);
	} else if (entry.key === 'owned_u4') {
		assert.equal(b.length, 50);
		assert.equal(b.filter(ch => ch.isFollowing === true).length, 10);
		assert.equal(b.filter(ch => ch.hasUnreadNote === true).length, 5);
		assert.equal(b.filter(ch => ch.bannerUrl != null).length, BANNER_FILES);
	} else if (entry.key === 'show_u3') {
		assert.equal(b.id, channelId(1));
		assert.equal(b.isFollowing, true);
		assert.equal(b.hasUnreadNote, true);
		assert.ok(b.bannerUrl != null);
	}
};

let tagCounter = 0;
const runApiSuite = async (tag) => {
	const results = {};
	for (const entry of apiCases) {
		for (let i = 0; i < WARMUPS; i++) {
			const warm = await call(entry.endpoint, entry.params, entry.userK);
			assert.equal(warm.status, 200, `${tag} ${entry.label} warmup ${i}: HTTP ${warm.status}`);
		}

		const requestTag = `note-unread-channels-${++tagCounter}`;
		const counted = await call(entry.endpoint, entry.params, entry.userK, requestTag);
		await f.idle();
		validateResponse(entry, counted);
		const queryCount = await f.queries(requestTag);

		const times = [];
		let last = counted;
		for (let i = 0; i < RUNS; i++) {
			const start = performance.now();
			last = await call(entry.endpoint, entry.params, entry.userK);
			times.push(performance.now() - start);
			assert.equal(last.status, 200, `${tag} ${entry.label} run ${i}: HTTP ${last.status}`);
		}
		validateResponse(entry, last);
		times.sort((a, b) => a - b);
		const medianMs = times[Math.floor(RUNS / 2)];
		const minMs = times[0];
		const digest = sha256(last.raw);

		results[entry.key] = {
			key: entry.key,
			label: entry.label,
			endpoint: entry.endpoint,
			status: last.status,
			queries: queryCount,
			medianMs: Number(medianMs.toFixed(2)),
			minMs: Number(minMs.toFixed(2)),
			digest,
			raw: last.raw,
		};
		console.log(`  [${tag}] ${entry.label}: median=${medianMs.toFixed(1)}ms min=${minMs.toFixed(1)}ms queries=${queryCount} digest=${digest.slice(0, 16)}`);
	}
	return results;
};

const runSqlExplains = async (tag) => {
	const results = {};
	results.legacySpecifiedU1 = await explain(`${tag} — legacy hasUnreadSpecifiedNotes (u1, 200k channel unreads)`, SQL.legacyHasUnreadSpecified, [U_HEAVY]);
	results.newSpecifiedU1 = await explain(`${tag} — new hasUnreadSpecifiedNotes (u1, 200k channel unreads)`, SQL.newHasUnreadSpecified, [U_HEAVY]);
	results.newSpecifiedU2 = await explain(`${tag} — new hasUnreadSpecifiedNotes (u2, 1 specified hit)`, SQL.newHasUnreadSpecified, [U_ONE_CHANNEL]);

	results.legacyMentionsU1 = await explain(`${tag} — legacy hasUnreadMentions (u1, 200k channel unreads)`, SQL.legacyHasUnreadMentions, [U_HEAVY]);
	results.newMentionsU1 = await explain(`${tag} — new hasUnreadMentions (u1, 200k channel unreads)`, SQL.newHasUnreadMentions, [U_HEAVY]);
	results.newMentionsU2 = await explain(`${tag} — new hasUnreadMentions (u2, 1 mention hit)`, SQL.newHasUnreadMentions, [U_ONE_CHANNEL]);

	results.legacyChannelU2 = await explain(`${tag} — legacy getHasUnreadChannel (u2, 1 channel, 200k unfollowed unreads)`, SQL.legacyHasUnreadChannelOne, [U_ONE_CHANNEL, U2_FOLLOWED_CHANNELS[0]]);
	results.newChannelU2 = await explain(`${tag} — new getHasUnreadChannel (u2, 1 channel, ordered)`, SQL.newHasUnreadChannelOne, [U_ONE_CHANNEL, U2_FOLLOWED_CHANNELS[0]]);
	results.newChannelU1 = await explain(`${tag} — new getHasUnreadChannel (u1, 5 channels, ordered)`, SQL.newHasUnreadChannelMany, [U_HEAVY, U1_FOLLOWED_CHANNELS]);
	results.newChannelU3 = await explain(`${tag} — new getHasUnreadChannel (u3, 50 channels, ordered)`, SQL.newHasUnreadChannelMany, [U_FIFTY_CHANNELS, U3_FOLLOWED_CHANNELS]);

	results.packDistinctU3 = await explain(`${tag} — ChannelEntityService.packMany SELECT DISTINCT (u3, 50 ch, 50k unreads in 2 ch)`, SQL.channelPackDistinct, [U_FIFTY_CHANNELS, U3_FOLLOWED_CHANNELS]);
	results.packExistsU3 = await explain(`${tag} — ChannelEntityService.packMany unnest+EXISTS (u3, 50 ch, 50k unreads in 2 ch)`, SQL.channelPackExists, [U_FIFTY_CHANNELS, U3_FOLLOWED_CHANNELS]);

	results.legacyFollowReqU1 = await explain(`${tag} — legacy getHasPendingReceivedFollowRequest (u1)`, SQL.legacyPendingFollowRequest, [U_HEAVY]);
	results.newFollowReqU1 = await explain(`${tag} — new getHasPendingReceivedFollowRequest (u1)`, SQL.newPendingFollowRequest, [U_HEAVY]);
	return results;
};

try {
	await q(`DROP INDEX IF EXISTS "IDX_note_unread_userId_channelId_id"`);
	await q(`DROP INDEX IF EXISTS "IDX_note_unread_userId_id_mentioned"`);
	await q(`DROP INDEX IF EXISTS "IDX_note_unread_userId_id_specified"`);
	await q(`SET session_replication_role = replica`);
	await q(`SET maintenance_work_mem = '512MB'`);
	console.time('load-dataset');

	// Seed 200,000 users; u1..u20 have API tokens and hideOnlineStatus=true for deterministic JSON digests.
	await q(`INSERT INTO "user" (
			id, "createdAt", username, "usernameLower", host, token, "hideOnlineStatus"
		)
		SELECT 'u' || lpad(k::text, 9, '0'),
		       '2020-01-01'::timestamptz + (k::bigint * interval '1 min'),
		       'bench' || k,
		       'bench' || k,
		       CASE WHEN k <= 100::bigint OR (k::bigint % 5::bigint) = 0::bigint THEN NULL ELSE 'h' || (k::bigint % 2000::bigint) || '.example' END,
		       CASE WHEN k <= 20::bigint THEN rpad('bt' || lpad(k::text, 3, '0'), 16, '0') END,
		       CASE WHEN k <= 20::bigint THEN true ELSE false END
		FROM generate_series(1::bigint, ${TOTAL_USERS}::bigint) k`);

	await q(`INSERT INTO user_profile ("userId", "userHost", "twoFactorEnabled")
		SELECT id, host, CASE WHEN id = '${U_HEAVY}' THEN true ELSE false END
		FROM "user"
		WHERE id LIKE 'u%'`);

	// Security keys for u1 (2FA enabled) to exercise packOne securityKeys deduplication.
	await q(`INSERT INTO user_security_key (id, "userId", "publicKey", "lastUsed", name)
		SELECT 'sk' || lpad(k::text, 8, '0'),
		       '${U_HEAVY}',
		       'pub_' || k,
		       '2025-01-01'::timestamptz + (k::bigint * interval '1 day'),
		       'Key ' || k
		FROM generate_series(1::bigint, 2::bigint) k`);

	// Mutings and pending received follow requests for u1.
	await q(`INSERT INTO muting (id, "createdAt", "muterId", "muteeId")
		SELECT 'mt' || lpad(k::text, 8, '0'),
		       '2024-01-01'::timestamptz + (k::bigint * interval '1 min'),
		       '${U_HEAVY}',
		       'u' || lpad((100::bigint + k::bigint)::text, 9, '0')
		FROM generate_series(1::bigint, 20::bigint) k`);

	await q(`INSERT INTO follow_request (id, "createdAt", "followeeId", "followerId")
		SELECT 'fr' || lpad(k::text, 8, '0'),
		       '2024-06-01'::timestamptz + (k::bigint * interval '1 min'),
		       '${U_HEAVY}',
		       'u' || lpad((200::bigint + k::bigint)::text, 9, '0')
		FROM generate_series(1::bigint, 10::bigint) k`);

	// Seed 25 banner drive files for channels c000000001..c000000025.
	await q(`INSERT INTO drive_file (
			id, "createdAt", "userId", md5, name, type, size, "storedInternal", url
		)
		SELECT 'bf' || lpad(k::text, 8, '0'),
		       '2024-01-01'::timestamptz + (k::bigint * interval '1 min'),
		       '${U_OWNER}',
		       md5('banner-' || k),
		       'banner-' || k || '.png',
		       'image/png',
		       4096,
		       false,
		       'https://local.example/files/banner-' || k || '.png'
		FROM generate_series(1::bigint, ${BANNER_FILES}::bigint) k`);

	// Seed 100 channels: c1..c50 owned by u4 (c1..c20 have lastNotedAt so top 10 are featured; c1..c25 have banners).
	await q(`INSERT INTO channel (
			id, "createdAt", "lastNotedAt", "userId", name, description, "bannerId", "notesCount", "usersCount"
		)
		SELECT 'c' || lpad(k::text, 9, '0'),
		       '2023-01-01'::timestamptz + (k::bigint * interval '1 hour'),
		       CASE
		           WHEN k <= 20::bigint THEN '2025-06-01'::timestamptz - (k::bigint * interval '1 hour')
		           ELSE NULL
		       END,
		       CASE
		           WHEN k <= 50::bigint THEN '${U_OWNER}'
		           ELSE 'u' || lpad((k::bigint)::text, 9, '0')
		       END,
		       'Bench Channel ' || k,
		       'Synthetic channel ' || k,
		       CASE WHEN k <= ${BANNER_FILES}::bigint THEN 'bf' || lpad(k::text, 8, '0') ELSE NULL END,
		       (1000::bigint - k::bigint)::int,
		       (200::bigint - k::bigint)::int
		FROM generate_series(1::bigint, ${TOTAL_CHANNELS}::bigint) k`);

	// Channel followings:
	//   - u1 follows c1..c5 (5 channels)
	//   - u2 follows c99 (1 channel)
	//   - u3 follows c1..c50 (50 channels)
	//   - u4 follows c1..c10 (10 channels)
	await q(`INSERT INTO channel_following (id, "createdAt", "followerId", "followeeId")
		SELECT 'cf1' || lpad(k::text, 7, '0'), '2024-01-01'::timestamptz + (k::bigint * interval '1 min'), '${U_HEAVY}', 'c' || lpad(k::text, 9, '0')
		FROM generate_series(1::bigint, 5::bigint) k
		UNION ALL
		SELECT 'cf20000001', '2024-01-01'::timestamptz, '${U_ONE_CHANNEL}', '${channelId(99)}'
		UNION ALL
		SELECT 'cf3' || lpad(k::text, 7, '0'), '2024-01-01'::timestamptz + (k::bigint * interval '1 min'), '${U_FIFTY_CHANNELS}', 'c' || lpad(k::text, 9, '0')
		FROM generate_series(1::bigint, 50::bigint) k
		UNION ALL
		SELECT 'cf4' || lpad(k::text, 7, '0'), '2024-01-01'::timestamptz + (k::bigint * interval '1 min'), '${U_OWNER}', 'c' || lpad(k::text, 9, '0')
		FROM generate_series(1::bigint, 10::bigint) k`);

	// Seed 1,500,502 note_unread rows across strictly disjoint id/noteId ranges:
	//   Block 1 (      1..  200,000): u1 -> 200k channel unreads (c1..c5), 0 specified, 0 mentions
	//   Block 2 (200,001..  400,000): u2 -> 200k unfollowed channel unreads (c51..c90), 0 in c99
	//   Block 3 (400,001..  400,002): u2 -> 1 specified + 1 mention (noteChannelId IS NULL)
	//   Block 4 (400,003..  450,002): u3 -> 50k channel unreads in c1 & c2 (25k each), 0 in c3..c50
	//   Block 5 (450,003..  450,502): u4 -> 500 channel unreads in c1..c5
	//   Block 6 (450,503..1,500,502): background users u101..u200000 -> 1,050,000 mixed unreads
	const b1End = U1_CHANNEL_UNREADS;
	const b2Start = b1End + 1;
	const b2End = b1End + U2_UNFOLLOWED_UNREADS;
	const b3Start = b2End + 1;
	const b3End = b2End + 2;
	const b4Start = b3End + 1;
	const b4End = b3End + U3_CHANNEL_UNREADS;
	const b5Start = b4End + 1;
	const b5End = b4End + U4_CHANNEL_UNREADS;
	const b6Start = b5End + 1;
	const b6End = b5End + BACKGROUND_UNREADS;

	await q(`INSERT INTO note_unread (id, "userId", "noteId", "isMentioned", "isSpecified", "noteUserId", "noteChannelId")
		SELECT 'nu' || lpad(g::text, 10, '0'),
		       '${U_HEAVY}',
		       'n' || lpad(g::text, 10, '0'),
		       false,
		       false,
		       'u' || lpad((101::bigint + ((g::bigint * 7919::bigint) % 10000::bigint))::text, 9, '0'),
		       'c' || lpad((1::bigint + ((g::bigint - 1::bigint) % 5::bigint))::text, 9, '0')
		FROM generate_series(1::bigint, ${b1End}::bigint) g`);

	await q(`INSERT INTO note_unread (id, "userId", "noteId", "isMentioned", "isSpecified", "noteUserId", "noteChannelId")
		SELECT 'nu' || lpad(g::text, 10, '0'),
		       '${U_ONE_CHANNEL}',
		       'n' || lpad(g::text, 10, '0'),
		       false,
		       false,
		       'u' || lpad((101::bigint + ((g::bigint * 7919::bigint) % 10000::bigint))::text, 9, '0'),
		       'c' || lpad((51::bigint + ((g::bigint - 1::bigint) % 40::bigint))::text, 9, '0')
		FROM generate_series(${b2Start}::bigint, ${b2End}::bigint) g`);

	await q(`INSERT INTO note_unread (id, "userId", "noteId", "isMentioned", "isSpecified", "noteUserId", "noteChannelId")
		VALUES
		  ('nu' || lpad((${b3Start}::bigint)::text, 10, '0'), '${U_ONE_CHANNEL}', 'n' || lpad((${b3Start}::bigint)::text, 10, '0'), false, true, 'u000000101', NULL),
		  ('nu' || lpad((${b3End}::bigint)::text, 10, '0'), '${U_ONE_CHANNEL}', 'n' || lpad((${b3End}::bigint)::text, 10, '0'), true, false, 'u000000102', NULL)`);

	await q(`INSERT INTO note_unread (id, "userId", "noteId", "isMentioned", "isSpecified", "noteUserId", "noteChannelId")
		SELECT 'nu' || lpad(g::text, 10, '0'),
		       '${U_FIFTY_CHANNELS}',
		       'n' || lpad(g::text, 10, '0'),
		       false,
		       false,
		       'u' || lpad((101::bigint + ((g::bigint * 7919::bigint) % 10000::bigint))::text, 9, '0'),
		       'c' || lpad((1::bigint + ((g::bigint - 1::bigint) % 2::bigint))::text, 9, '0')
		FROM generate_series(${b4Start}::bigint, ${b4End}::bigint) g`);

	await q(`INSERT INTO note_unread (id, "userId", "noteId", "isMentioned", "isSpecified", "noteUserId", "noteChannelId")
		SELECT 'nu' || lpad(g::text, 10, '0'),
		       '${U_OWNER}',
		       'n' || lpad(g::text, 10, '0'),
		       false,
		       false,
		       'u' || lpad((101::bigint + ((g::bigint * 7919::bigint) % 10000::bigint))::text, 9, '0'),
		       'c' || lpad((1::bigint + ((g::bigint - 1::bigint) % 5::bigint))::text, 9, '0')
		FROM generate_series(${b5Start}::bigint, ${b5End}::bigint) g`);

	await q(`INSERT INTO note_unread (id, "userId", "noteId", "isMentioned", "isSpecified", "noteUserId", "noteChannelId")
		SELECT 'nu' || lpad(g::text, 10, '0'),
		       'u' || lpad((101::bigint + ((g::bigint * 104729::bigint) % 199899::bigint))::text, 9, '0'),
		       'n' || lpad(g::text, 10, '0'),
		       (g::bigint % 20::bigint) IN (1::bigint, 2::bigint, 3::bigint),
		       (g::bigint % 20::bigint) IN (4::bigint, 5::bigint),
		       'u' || lpad((101::bigint + ((g::bigint * 7919::bigint) % 199899::bigint))::text, 9, '0'),
		       CASE
		           WHEN (g::bigint % 20::bigint) >= 6::bigint THEN 'c' || lpad((1::bigint + ((g::bigint * 31::bigint) % ${TOTAL_CHANNELS}::bigint))::text, 9, '0')
		           ELSE NULL
		       END
		FROM generate_series(${b6Start}::bigint, ${b6End}::bigint) g`);

	await q(`RESET session_replication_role`);
	await q(`VACUUM (ANALYZE) "user", user_profile, user_security_key, muting, follow_request, drive_file, channel, channel_following, note_unread`);
	console.timeEnd('load-dataset');

	const [dist] = await q(`SELECT
		(SELECT count(*) FROM "user" WHERE id LIKE 'u%') AS total_users,
		(SELECT count(*) FROM channel WHERE id LIKE 'c%') AS total_channels,
		(SELECT count(*) FROM note_unread) AS total_unreads,
		(SELECT count(*) FROM note_unread WHERE "isSpecified" = true) AS specified_unreads,
		(SELECT count(*) FROM note_unread WHERE "isMentioned" = true) AS mentioned_unreads,
		(SELECT count(*) FROM note_unread WHERE "noteChannelId" IS NOT NULL) AS channel_unreads`);

	console.log('Running BEFORE EXPLAIN and API suite (without the 3 new partial indexes)...');
	const sqlBefore = await runSqlExplains('BEFORE (no new indexes)');
	const apiBefore = await runApiSuite('BEFORE (no new indexes)');

	console.log('Creating 3 partial/composite indexes on note_unread...');
	const tSpecStart = performance.now();
	await q(`CREATE INDEX "IDX_note_unread_userId_id_specified" ON "note_unread" ("userId", "id") WHERE "isSpecified" = true`);
	const createSpecMs = performance.now() - tSpecStart;

	const tMentStart = performance.now();
	await q(`CREATE INDEX "IDX_note_unread_userId_id_mentioned" ON "note_unread" ("userId", "id") WHERE "isMentioned" = true`);
	const createMentMs = performance.now() - tMentStart;

	const tChanStart = performance.now();
	await q(`CREATE INDEX "IDX_note_unread_userId_channelId_id" ON "note_unread" ("userId", "noteChannelId", "id") WHERE "noteChannelId" IS NOT NULL`);
	const createChanMs = performance.now() - tChanStart;

	await q(`ANALYZE note_unread`);

	const [sizes] = await q(`SELECT
		pg_relation_size('"IDX_note_unread_userId_id_specified"') AS spec_bytes,
		pg_size_pretty(pg_relation_size('"IDX_note_unread_userId_id_specified"')) AS spec_size,
		pg_relation_size('"IDX_note_unread_userId_id_mentioned"') AS ment_bytes,
		pg_size_pretty(pg_relation_size('"IDX_note_unread_userId_id_mentioned"')) AS ment_size,
		pg_relation_size('"IDX_note_unread_userId_channelId_id"') AS chan_bytes,
		pg_size_pretty(pg_relation_size('"IDX_note_unread_userId_channelId_id"')) AS chan_size,
		pg_relation_size('"note_unread"') AS table_bytes,
		pg_size_pretty(pg_relation_size('"note_unread"')) AS table_size,
		pg_total_relation_size('"note_unread"') AS total_bytes,
		pg_size_pretty(pg_total_relation_size('"note_unread"')) AS total_size`);

	console.log('Running AFTER EXPLAIN and API suite (with all 3 partial indexes)...');
	const sqlAfter = await runSqlExplains('AFTER (indexed)');
	assert.ok(sqlAfter.newSpecifiedU1.plan.includes('IDX_note_unread_userId_id_specified'), `Expected IDX_note_unread_userId_id_specified for u1:\n${sqlAfter.newSpecifiedU1.plan}`);
	assert.ok(sqlAfter.newMentionsU1.plan.includes('IDX_note_unread_userId_id_mentioned'), `Expected IDX_note_unread_userId_id_mentioned for u1:\n${sqlAfter.newMentionsU1.plan}`);
	assert.ok(sqlAfter.newChannelU2.plan.includes('IDX_note_unread_userId_channelId_id'), `Expected IDX_note_unread_userId_channelId_id for u2 (1 channel):\n${sqlAfter.newChannelU2.plan}`);
	assert.ok(sqlAfter.newChannelU3.plan.includes('IDX_note_unread_userId_channelId_id'), `Expected IDX_note_unread_userId_channelId_id for u3 (50 channels):\n${sqlAfter.newChannelU3.plan}`);
	assert.ok(sqlAfter.packExistsU3.plan.includes('IDX_note_unread_userId_channelId_id'), `Expected IDX_note_unread_userId_channelId_id for packMany unnest+EXISTS:\n${sqlAfter.packExistsU3.plan}`);

	const apiAfter = await runApiSuite('AFTER (indexed)');

	const apiLines = [
		'## Real API Latency & Query Count (Before vs After Partial Indexes)\n',
		'| case | queries | before median (ms) | after median (ms) | speedup | before min (ms) | after min (ms) | digest match |',
		'| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
	];
	const apiRows = [];
	for (const entry of apiCases) {
		const b = apiBefore[entry.key];
		const a = apiAfter[entry.key];
		assert.equal(a.digest, b.digest, `Digest mismatch for ${entry.label}: before=${b.digest} after=${a.digest}`);
		assert.equal(a.raw, b.raw, `Byte-for-byte JSON mismatch for ${entry.label}`);
		const speedup = a.medianMs > 0 ? b.medianMs / a.medianMs : Infinity;
		apiLines.push(
			`| ${entry.label} | ${a.queries} | ${b.medianMs.toFixed(1)} | ${a.medianMs.toFixed(1)} | ${speedup.toFixed(2)}x | ${b.minMs.toFixed(1)} | ${a.minMs.toFixed(1)} | \`${a.digest.slice(0, 16)}\` (exact) |`,
		);
		apiRows.push({
			key: entry.key,
			label: entry.label,
			endpoint: entry.endpoint,
			queries: a.queries,
			beforeMedianMs: b.medianMs,
			afterMedianMs: a.medianMs,
			beforeMinMs: b.minMs,
			afterMinMs: a.minMs,
			speedup: Number(speedup.toFixed(2)),
			digest: a.digest,
			identical: a.raw === b.raw,
		});
	}
	apiLines.push('');

	const sqlSummaryPairs = [
		['hasUnreadSpecifiedNotes (u1, 200k ch unreads)', sqlBefore.legacySpecifiedU1.execMs, sqlAfter.newSpecifiedU1.execMs],
		['hasUnreadMentions (u1, 200k ch unreads)', sqlBefore.legacyMentionsU1.execMs, sqlAfter.newMentionsU1.execMs],
		['getHasUnreadChannel (u2, 1 ch, 200k unfollowed)', sqlBefore.legacyChannelU2.execMs, sqlAfter.newChannelU2.execMs],
		['getHasUnreadChannel (u3, 50 ch)', sqlBefore.newChannelU3.execMs, sqlAfter.newChannelU3.execMs],
		['ChannelEntityService.packMany (u3: DISTINCT vs unnest+EXISTS)', sqlAfter.packDistinctU3.execMs, sqlAfter.packExistsU3.execMs],
		['getHasPendingReceivedFollowRequest (u1: COUNT vs LIMIT 1)', sqlBefore.legacyFollowReqU1.execMs, sqlAfter.newFollowReqU1.execMs],
	];

	const sqlLines = [
		'## SQL EXPLAIN Execution Time Summary\n',
		'| query | before / baseline (ms) | after / optimized (ms) | speedup |',
		'| --- | ---: | ---: | ---: |',
		...sqlSummaryPairs.map(([label, bMs, aMs]) => {
			const sp = aMs > 0 ? bMs / aMs : Infinity;
			return `| ${label} | ${bMs.toFixed(2)} | ${aMs.toFixed(2)} | ${sp.toFixed(1)}x |`;
		}),
		'',
	];

	const tableBytes = Number(sizes.table_bytes);
	const pct = bytes => ((Number(bytes) / tableBytes) * 100).toFixed(1);

	const header = [
		'# `note_unread` Partial/Composite Indexes, `i` Cleanup & `ChannelEntityService.packMany` Benchmark\n',
		`Dataset: ${Number(dist.total_users).toLocaleString()} users, ${Number(dist.total_channels).toLocaleString()} channels, ` +
		`${Number(dist.total_unreads).toLocaleString()} \`note_unread\` rows (${Number(dist.specified_unreads).toLocaleString()} specified, ` +
		`${Number(dist.mentioned_unreads).toLocaleString()} mentioned, ${Number(dist.channel_unreads).toLocaleString()} channel).\n`,
		`Timing: median of ${RUNS} API runs after ${WARMUPS} warmups; strict byte-for-byte JSON equality verified.\n`,
		'## Index Sizes & `CREATE INDEX` Build Times\n',
		`- \`IDX_note_unread_userId_id_specified\`: **${sizes.spec_size}** (${sizes.spec_bytes} bytes, ${pct(sizes.spec_bytes)}% of \`note_unread\` heap), build time: **${createSpecMs.toFixed(1)} ms**`,
		`- \`IDX_note_unread_userId_id_mentioned\`: **${sizes.ment_size}** (${sizes.ment_bytes} bytes, ${pct(sizes.ment_bytes)}% of \`note_unread\` heap), build time: **${createMentMs.toFixed(1)} ms**`,
		`- \`IDX_note_unread_userId_channelId_id\`: **${sizes.chan_size}** (${sizes.chan_bytes} bytes, ${pct(sizes.chan_bytes)}% of \`note_unread\` heap), build time: **${createChanMs.toFixed(1)} ms**`,
		`- \`note_unread\` heap (\`pg_relation_size\`): **${sizes.table_size}** (${sizes.table_bytes} bytes)`,
		`- \`note_unread\` total (\`pg_total_relation_size\`): **${sizes.total_size}** (${sizes.total_bytes} bytes)\n`,
		apiLines.join('\n'),
		sqlLines.join('\n'),
		'## EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)\n',
	];

	const report = header.join('\n') + out.join('\n') + '\n';
	const summaryData = {
		dataset: {
			users: Number(dist.total_users),
			channels: Number(dist.total_channels),
			totalUnreads: Number(dist.total_unreads),
			specifiedUnreads: Number(dist.specified_unreads),
			mentionedUnreads: Number(dist.mentioned_unreads),
			channelUnreads: Number(dist.channel_unreads),
		},
		indexes: {
			specified: {
				name: 'IDX_note_unread_userId_id_specified',
				bytes: Number(sizes.spec_bytes),
				size: sizes.spec_size,
				percentOfHeap: Number(pct(sizes.spec_bytes)),
				createIndexMs: Number(createSpecMs.toFixed(2)),
			},
			mentioned: {
				name: 'IDX_note_unread_userId_id_mentioned',
				bytes: Number(sizes.ment_bytes),
				size: sizes.ment_size,
				percentOfHeap: Number(pct(sizes.ment_bytes)),
				createIndexMs: Number(createMentMs.toFixed(2)),
			},
			channel: {
				name: 'IDX_note_unread_userId_channelId_id',
				bytes: Number(sizes.chan_bytes),
				size: sizes.chan_size,
				percentOfHeap: Number(pct(sizes.chan_bytes)),
				createIndexMs: Number(createChanMs.toFixed(2)),
			},
			tableHeapBytes: Number(sizes.table_bytes),
			tableHeapSize: sizes.table_size,
			tableTotalBytes: Number(sizes.total_bytes),
			tableTotalSize: sizes.total_size,
		},
		apiComparison: apiRows,
		sqlExplainSummary: sqlSummaryPairs.map(([label, beforeMs, afterMs]) => ({
			label,
			beforeMs,
			afterMs,
			speedup: Number((afterMs > 0 ? beforeMs / afterMs : Infinity).toFixed(2)),
		})),
	};

	await writeFile(resolve(f.output, 'explain.md'), report);
	await writeFile(resolve(f.output, 'summary.json'), JSON.stringify(summaryData, null, 2) + '\n');
	console.log('\n' + header.slice(0, -1).join('\n'));
} finally {
	await f.stop();
}
