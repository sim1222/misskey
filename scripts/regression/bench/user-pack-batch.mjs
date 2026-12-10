// Real API latency and SQL query-count benchmark for batched UserEntityService.packMany,
// UserEntityService.getRelationMany, and batched entity/endpoint callers.
//
// Seeds 50,000 users (local + remote, 50% with avatars & banners, 20% with 1-3 pinned notes,
// 10% with twoFactorEnabled + security keys, and realistic following / follow_request /
// blocking / muting graphs), then measures warm API median latency, exact SQL query count
// (via probe-hooks x-regression-request), and SHA-256 response digests across key endpoints.
//
// Usage (maintenance-env only, after node scripts/regression/build.mjs):
//   node scripts/regression/bench/user-pack-batch.mjs [--output <name>]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fixture } from '../harness.mjs';

const outArgIndex = process.argv.indexOf('--output');
const outputName = outArgIndex !== -1 && process.argv[outArgIndex + 1]
	? process.argv[outArgIndex + 1]
	: 'bench-user-pack-batch';

const f = await fixture({ output: outputName });
const out = [];
const summary = [];
const q = async (sql, params) => (await f.db.query(sql, params)).rows;
const token = k => `bt${String(k).padStart(3, '0')}`.padEnd(16, '0');
const userId = k => `u${String(k).padStart(9, '0')}`;

const call = async (endpoint, params, k = null, requestTag = null) => {
	const body = k == null ? params : { ...params, i: token(k) };
	const headers = { 'content-type': 'application/json' };
	if (requestTag != null) headers['x-regression-request'] = requestTag;
	const response = await fetch(`${f.base}/api/${endpoint}`, {
		method: 'POST',
		headers,
		body: JSON.stringify(body),
	});
	return { status: response.status, body: await response.json() };
};

// Normalize the fixture's ephemeral port and volatile onlineStatus so before/after digests
// taken across separate fixture runs match byte-for-byte.
const normalizeBody = (value) => {
	const text = JSON.stringify(value).replaceAll(f.base, '<BASE>');
	return createHash('sha256').update(text).digest('hex').slice(0, 16);
};

const TOTAL_USERS = 50_000;
const REMOTE_HOSTS = 200;

try {
	await q(`SET session_replication_role = replica`);
	await q(`SET maintenance_work_mem = '512MB'`);
	console.time('load');

	// Seed 200 remote instances so remote user packing resolves instance metadata.
	await q(`INSERT INTO instance (id, "caughtAt", host, "lastCommunicatedAt", name, "softwareName", "softwareVersion")
		SELECT 'in' || lpad(h::text, 8, '0'),
		       '2021-01-01'::timestamptz,
		       'h' || h || '.example',
		       '2025-01-01'::timestamptz,
		       'Bench Instance ' || h,
		       'misskey',
		       '12.0.0'
		FROM generate_series(1, ${REMOTE_HOSTS}) h`);

	// Seed 50,000 users:
	//   - u1: local admin (signed-in benchmark viewer)
	//   - u2..u10: local benchmark accounts with tokens
	//   - 20% local, 80% remote across 200 hosts
	//   - 50% (even k) have avatarId and bannerId
	//   - 2,000 users (k % 25 = 0) carry profile hashtag 'benchtag'
	await q(`INSERT INTO "user" (
			id, "createdAt", "updatedAt", username, "usernameLower", name, host, token,
			"isAdmin", "isExplorable", "avatarId", "bannerId", tags,
			"followersCount", "followingCount", "notesCount"
		)
		SELECT 'u' || lpad(k::text, 9, '0'),
		       '2020-01-01'::timestamptz + k * interval '1 min',
		       '2025-01-01'::timestamptz + k * interval '10 s',
		       'bench' || k,
		       'bench' || k,
		       'Bench User ' || k,
		       CASE WHEN k <= 10 OR k % 5 = 0 THEN NULL ELSE 'h' || (1 + (k % ${REMOTE_HOSTS})) || '.example' END,
		       CASE WHEN k <= 10 THEN rpad('bt' || lpad(k::text, 3, '0'), 16, '0') END,
		       k = 1,
		       true,
		       CASE WHEN k % 2 = 0 THEN 'av' || lpad(k::text, 8, '0') END,
		       CASE WHEN k % 2 = 0 THEN 'bn' || lpad(k::text, 8, '0') END,
		       CASE WHEN k % 25 = 0 THEN ARRAY['benchtag']::varchar[] ELSE '{}'::varchar[] END,
		       (k * 17) % 500,
		       (k * 13) % 200,
		       (k * 7) % 100
		FROM generate_series(1, ${TOTAL_USERS}) k`);

	// Profiles for all 50,000 users; 10% have twoFactorEnabled = true.
	await q(`INSERT INTO user_profile ("userId", "userHost", description, "twoFactorEnabled")
		SELECT id,
		       host,
		       'Profile bio for ' || username,
		       (substring(id from 2)::integer % 10 = 0)
		FROM "user"
		WHERE id LIKE 'u%'`);

	// Security keys for half of the 2FA-enabled users (k % 20 = 0).
	await q(`INSERT INTO user_security_key (id, "userId", "publicKey", "lastUsed", name)
		SELECT 'sk' || lpad(k::text, 8, '0'),
		       'u' || lpad(k::text, 9, '0'),
		       md5('pk-' || k),
		       '2025-01-01'::timestamptz,
		       'Key ' || k
		FROM generate_series(20, ${TOTAL_USERS}, 20) k`);

	// Avatars and banners for all even-numbered users (25,000 avatars + 25,000 banners).
	await q(`INSERT INTO drive_file (
			id, "createdAt", "userId", "userHost", md5, name, type, size, blurhash, "storedInternal", url
		)
		SELECT 'av' || lpad(k::text, 8, '0'),
		       '2021-01-01'::timestamptz,
		       'u' || lpad(k::text, 9, '0'),
		       CASE WHEN k <= 10 OR k % 5 = 0 THEN NULL ELSE 'h' || (1 + (k % ${REMOTE_HOSTS})) || '.example' END,
		       md5('av-' || k),
		       'avatar-' || k || '.png',
		       'image/png',
		       12345,
		       'LEHV6nWB2yk8pyo0adR*.7kCMdnj',
		       false,
		       'https://files.example/av-' || k || '.png'
		FROM generate_series(2, ${TOTAL_USERS}, 2) k`);

	await q(`INSERT INTO drive_file (
			id, "createdAt", "userId", "userHost", md5, name, type, size, blurhash, "storedInternal", url
		)
		SELECT 'bn' || lpad(k::text, 8, '0'),
		       '2021-01-01'::timestamptz,
		       'u' || lpad(k::text, 9, '0'),
		       CASE WHEN k <= 10 OR k % 5 = 0 THEN NULL ELSE 'h' || (1 + (k % ${REMOTE_HOSTS})) || '.example' END,
		       md5('bn-' || k),
		       'banner-' || k || '.png',
		       'image/png',
		       23456,
		       'LEHV6nWB2yk8pyo0adR*.7kCMdnj',
		       false,
		       'https://files.example/bn-' || k || '.png'
		FROM generate_series(2, ${TOTAL_USERS}, 2) k`);

	// 20% of users (k % 5 = 0) get 1-3 pinned notes (total 20,000 notes & pins).
	await q(`INSERT INTO note (id, "createdAt", "userId", "userHost", visibility, text)
		SELECT 'pn' || lpad((k * 10 + p)::text, 8, '0'),
		       '2024-01-01'::timestamptz + (k * 10 + p) * interval '1 s',
		       'u' || lpad(k::text, 9, '0'),
		       NULL,
		       'public',
		       'Pinned note ' || p || ' of bench' || k
		FROM generate_series(5, ${TOTAL_USERS}, 5) k,
		     LATERAL generate_series(1, 1 + (k / 5) % 3) p`);

	await q(`INSERT INTO user_note_pining (id, "createdAt", "userId", "noteId")
		SELECT 'up' || lpad((k * 10 + p)::text, 8, '0'),
		       '2024-01-01'::timestamptz + (k * 10 + p) * interval '1 s',
		       'u' || lpad(k::text, 9, '0'),
		       'pn' || lpad((k * 10 + p)::text, 8, '0')
		FROM generate_series(5, ${TOTAL_USERS}, 5) k,
		     LATERAL generate_series(1, 1 + (k / 5) % 3) p`);

	// Realistic relation graphs for viewer u1 and followers of u2:
	//   - u1 follows u11..u310 (300 followees)
	//   - u151..u450 follow u1 (300 followers -> 160 mutuals)
	//   - u11..u510 follow u2 (500 followers of u2 for users/followers benchmark)
	//   - background following edges across the 50k user graph (50,000 rows)
	await q(`INSERT INTO following (id, "createdAt", "followerId", "followeeId", "followerHost", "followeeHost")
		SELECT 'fa' || lpad(j::text, 8, '0'),
		       '2022-01-01'::timestamptz + j * interval '1 s',
		       '${userId(1)}',
		       'u' || lpad((10 + j)::text, 9, '0'),
		       NULL,
		       CASE WHEN (10 + j) % 5 = 0 THEN NULL ELSE 'h' || (1 + ((10 + j) % ${REMOTE_HOSTS})) || '.example' END
		FROM generate_series(1, 300) j`);

	await q(`INSERT INTO following (id, "createdAt", "followerId", "followeeId", "followerHost", "followeeHost")
		SELECT 'fb' || lpad(j::text, 8, '0'),
		       '2022-02-01'::timestamptz + j * interval '1 s',
		       'u' || lpad((150 + j)::text, 9, '0'),
		       '${userId(1)}',
		       CASE WHEN (150 + j) % 5 = 0 THEN NULL ELSE 'h' || (1 + ((150 + j) % ${REMOTE_HOSTS})) || '.example' END,
		       NULL
		FROM generate_series(1, 300) j`);

	await q(`INSERT INTO following (id, "createdAt", "followerId", "followeeId", "followerHost", "followeeHost")
		SELECT 'fc' || lpad(j::text, 8, '0'),
		       '2022-03-01'::timestamptz + j * interval '1 s',
		       'u' || lpad((10 + j)::text, 9, '0'),
		       '${userId(2)}',
		       CASE WHEN (10 + j) % 5 = 0 THEN NULL ELSE 'h' || (1 + ((10 + j) % ${REMOTE_HOSTS})) || '.example' END,
		       NULL
		FROM generate_series(1, 500) j`);

	await q(`INSERT INTO following (id, "createdAt", "followerId", "followeeId", "followerHost", "followeeHost")
		SELECT 'fd' || lpad(k::text, 8, '0'),
		       '2022-04-01'::timestamptz + k * interval '1 s',
		       'u' || lpad((1000 + (k % 48000))::text, 9, '0'),
		       'u' || lpad((1000 + ((k * 7919) % 48000))::text, 9, '0'),
		       NULL,
		       NULL
		FROM generate_series(1, 50000) k
		ON CONFLICT DO NOTHING`);

	// Follow requests (outgoing & incoming for u1):
	await q(`INSERT INTO follow_request (id, "createdAt", "followerId", "followeeId")
		SELECT 'ra' || lpad(j::text, 8, '0'),
		       '2023-01-01'::timestamptz + j * interval '1 s',
		       '${userId(1)}',
		       'u' || lpad((500 + j)::text, 9, '0')
		FROM generate_series(1, 50) j`);

	await q(`INSERT INTO follow_request (id, "createdAt", "followerId", "followeeId")
		SELECT 'rb' || lpad(j::text, 8, '0'),
		       '2023-02-01'::timestamptz + j * interval '1 s',
		       'u' || lpad((600 + j)::text, 9, '0'),
		       '${userId(1)}'
		FROM generate_series(1, 50) j`);

	// Blockings (outgoing & incoming for u1):
	await q(`INSERT INTO blocking (id, "createdAt", "blockerId", "blockeeId")
		SELECT 'ba' || lpad(j::text, 8, '0'),
		       '2023-03-01'::timestamptz + j * interval '1 s',
		       '${userId(1)}',
		       'u' || lpad((700 + j)::text, 9, '0')
		FROM generate_series(1, 50) j`);

	await q(`INSERT INTO blocking (id, "createdAt", "blockerId", "blockeeId")
		SELECT 'bb' || lpad(j::text, 8, '0'),
		       '2023-04-01'::timestamptz + j * interval '1 s',
		       'u' || lpad((800 + j)::text, 9, '0'),
		       '${userId(1)}'
		FROM generate_series(1, 50) j`);

	// Mutings for u1:
	await q(`INSERT INTO muting (id, "createdAt", "muterId", "muteeId")
		SELECT 'ma' || lpad(j::text, 8, '0'),
		       '2023-05-01'::timestamptz + j * interval '1 s',
		       '${userId(1)}',
		       'u' || lpad((900 + j)::text, 9, '0')
		FROM generate_series(1, 50) j`);

	await q(`RESET session_replication_role`);
	await q(`VACUUM (ANALYZE) "user", user_profile, user_security_key, drive_file, note, user_note_pining, following, follow_request, blocking, muting, instance`);
	console.timeEnd('load');

	// Build mixed-relation ID lists for users/relation (includes following, followed, mutual,
	// pending requests in both directions, blocking, blocked, muted, strangers, duplicate, and unknown).
	const relationIds100 = [
		...Array.from({ length: 15 }, (_, i) => userId(11 + i)),   // isFollowing
		...Array.from({ length: 15 }, (_, i) => userId(160 + i)),  // mutual
		...Array.from({ length: 10 }, (_, i) => userId(320 + i)),  // isFollowed
		...Array.from({ length: 10 }, (_, i) => userId(501 + i)),  // followRequest from you
		...Array.from({ length: 10 }, (_, i) => userId(601 + i)),  // followRequest to you
		...Array.from({ length: 10 }, (_, i) => userId(701 + i)),  // isBlocking
		...Array.from({ length: 10 }, (_, i) => userId(801 + i)),  // isBlocked
		...Array.from({ length: 10 }, (_, i) => userId(901 + i)),  // isMuted
		...Array.from({ length: 8 }, (_, i) => userId(2000 + i)),  // strangers
		userId(11),                                                // duplicate
		'mxnonexist01',                                            // unknown ID
	];
	const relationIds20 = [
		userId(11), userId(12), userId(160), userId(161),
		userId(320), userId(321), userId(501), userId(502),
		userId(601), userId(602), userId(701), userId(702),
		userId(801), userId(802), userId(901), userId(902),
		userId(2000), userId(2001), userId(11), 'mxnonexist01',
	];
	const showIds50 = Array.from({ length: 50 }, (_, i) => userId(11 + i * 2));

	const cases = [
		['users (limit=30, signed-in)', 'users', { limit: 30, origin: 'combined' }, 1],
		['users (limit=30, anonymous)', 'users', { limit: 30, origin: 'combined' }, null],
		['users (limit=100, signed-in)', 'users', { limit: 100, origin: 'combined' }, 1],
		['users (limit=100, anonymous)', 'users', { limit: 100, origin: 'combined' }, null],
		['admin/show-users (limit=100)', 'admin/show-users', { limit: 100, origin: 'combined' }, 1],
		['users/relation (20 IDs)', 'users/relation', { userId: relationIds20 }, 1],
		['users/relation (100 IDs)', 'users/relation', { userId: relationIds100 }, 1],
		['users/followers (limit=100, signed-in)', 'users/followers', { userId: userId(2), limit: 100 }, 1],
		['hashtags/users (limit=100, signed-in)', 'hashtags/users', { tag: 'benchtag', limit: 100, origin: 'combined', sort: '+createdAt' }, 1],
		['users/show (userIds=50, signed-in)', 'users/show', { userIds: showIds50 }, 1],
		['blocking/list (limit=50)', 'blocking/list', { limit: 50 }, 1],
		['mute/list (limit=50)', 'mute/list', { limit: 50 }, 1],
		['following/requests/list (50 reqs)', 'following/requests/list', {}, 1],
	];

	out.push('# User Pack & Relation Batching Benchmark\n');
	out.push(`Dataset: ${TOTAL_USERS.toLocaleString()} users (50% avatars & banners, 20% 1-3 pinned notes, 10% 2FA, ${REMOTE_HOSTS} remote instances).\n`);
	out.push('| case | status | rows | queries (warm) | median ms | min ms | runs | digest |');
	out.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |');

	let tagCounter = 0;
	for (const [label, endpoint, params, k] of cases) {
		// Probe + warm caches (instance cache, emoji cache, PG shared buffers).
		const t0 = performance.now();
		const first = await call(endpoint, params, k);
		const probeMs = performance.now() - t0;
		assert.equal(first.status, 200, `${label}: HTTP ${first.status}: ${JSON.stringify(first.body).slice(0, 300)}`);

		const warmups = probeMs >= 500 ? 1 : 3;
		const runs = probeMs >= 500 ? 5 : 11;
		for (let i = 0; i < warmups; i++) {
			const res = await call(endpoint, params, k);
			assert.equal(res.status, 200, `${label} warmup ${i}: HTTP ${res.status}`);
		}

		// Measure exact SQL query count on a warm request.
		const tag = `bench-${++tagCounter}`;
		const counted = await call(endpoint, params, k, tag);
		await f.idle();
		assert.equal(counted.status, 200, `${label} counted: HTTP ${counted.status}`);
		const queryCount = await f.queries(tag);

		// Measure steady-state API latency.
		const times = [];
		let last = counted;
		for (let i = 0; i < runs; i++) {
			const start = performance.now();
			last = await call(endpoint, params, k);
			times.push(performance.now() - start);
			assert.equal(last.status, 200, `${label} run ${i}: HTTP ${last.status}`);
		}
		times.sort((a, b) => a - b);
		const medianMs = times[Math.floor(runs / 2)];
		const minMs = times[0];
		const rowCount = Array.isArray(last.body) ? last.body.length : 1;
		const digest = normalizeBody(last.body);

		out.push(`| ${label} | ${last.status} | ${rowCount} | ${queryCount} | ${medianMs.toFixed(1)} | ${minMs.toFixed(1)} | ${runs} | \`${digest}\` |`);
		summary.push({ label, endpoint, status: last.status, rows: rowCount, queries: queryCount, medianMs: Number(medianMs.toFixed(2)), minMs: Number(minMs.toFixed(2)), runs, digest });
	}

	await writeFile(resolve(f.output, 'report.md'), out.join('\n') + '\n');
	await writeFile(resolve(f.output, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
	console.log(out.join('\n'));
} finally {
	await f.stop();
}
