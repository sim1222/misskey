// Synthetic EXPLAIN and real API benchmark for:
//   - IDX_user_usernameLower_pattern ON "user" ("usernameLower" varchar_pattern_ops)
//   - IDX_user_host_pattern ON "user" ("host" varchar_pattern_ops) WHERE "host" IS NOT NULL
//   - IDX_user_profile_email_verified ON "user_profile" ("email") WHERE "emailVerified" = true
//
// Under a non-C collation (e.g. en_US.utf8), standard B-tree indexes on
// user."usernameLower" and user."host" cannot serve LIKE 'prefix%' predicates,
// and user_profile."email" has no index.
//
// Seeds 200,000 user + user_profile rows (190,000 remote across 2,000 hosts,
// 10,000 local with 5,000 verified and 2,000 unverified emails, realistic
// updatedAt ties, and 100 followed users for a signed-in test viewer).
//
// Compares BEFORE (without the 3 new indexes) vs AFTER (with all 3 indexes)
// using EXPLAIN (ANALYZE, BUFFERS, COSTS OFF), median of 9 API runs after 2
// warmups, strict byte-for-byte JSON equality across:
//   - users/search-by-username-and-host (username, host, host+username, anon/signed-in, detail false/true)
//   - users/search (@abc across combined, local, remote)
//   - admin/show-users (username='abc', default id sort and +updatedAt)
//   - email-address/available (verified, unverified, nonexistent)
// plus index sizes and CREATE INDEX build times.
//
// Usage (maintenance-env only, after node scripts/regression/build.mjs):
//   node scripts/regression/bench/user-prefix-and-email-indexes.mjs [--output <name>]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fixture } from '../harness.mjs';

const outArgIndex = process.argv.indexOf('--output');
const outputName = outArgIndex !== -1 && process.argv[outArgIndex + 1]
	? process.argv[outArgIndex + 1]
	: 'bench-user-prefix-and-email-indexes';

const f = await fixture({ output: outputName });
const out = [];
const q = async (sql, params = []) => (await f.db.query(sql, params)).rows;
const userId = k => `u${String(k).padStart(9, '0')}`;
const token = k => `bt${String(k).padStart(3, '0')}`.padEnd(16, '0');

const TOTAL_USERS = 200_000;
const LOCAL_USERS = 10_000;
const REMOTE_USERS = TOTAL_USERS - LOCAL_USERS;
const REMOTE_HOSTS = 2_000;
const HOST_STRIDE = 137; // coprime to 2000; spreads h12* matches across distinct updatedAt buckets in top-N while keeping realistic ties overall
const VERIFIED_EMAILS = 5_000;
const UNVERIFIED_EMAILS = 2_000;
const FOLLOWED_COUNT = 100;
const WARMUPS = 2;
const RUNS = 9;

const U_ADMIN_K = 1;
const U_VIEWER_K = 2;
const U_VIEWER = userId(U_VIEWER_K);

const EMAIL_VERIFIED = 'verified2500@example.invalid';
const EMAIL_UNVERIFIED = 'unverified6000@example.invalid';
const EMAIL_NONEXISTENT = 'nobody@example.invalid';

const hostExpr = col => `CASE
	WHEN (${col})::bigint <= ${LOCAL_USERS}::bigint THEN NULL
	ELSE 'h' || (1::bigint + ((((${col})::bigint - ${LOCAL_USERS + 1}::bigint) * ${HOST_STRIDE}::bigint) % ${REMOTE_HOSTS}::bigint)) || '.example'
END`;

const call = async (endpoint, params, k = null) => {
	const body = k == null ? params : { ...params, i: token(k) };
	const response = await fetch(`${f.base}/api/${endpoint}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});
	const raw = await response.text();
	return { status: response.status, raw, body: raw ? JSON.parse(raw) : null };
};

const sha256 = text => createHash('sha256').update(text).digest('hex');

const parseExecutionMs = plan => {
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

// SQL shapes mirroring TypeORM queries issued by the four benchmarked endpoints.
const SQL = {
	searchByUsernameAnon: `
		SELECT "user".*
		FROM "user" "user"
		WHERE "user"."isSuspended" = FALSE
			AND "user"."usernameLower" LIKE $1
			AND "user"."updatedAt" IS NOT NULL
		ORDER BY "user"."updatedAt" DESC
		LIMIT 10`,
	searchByUsernameFollowed: `
		SELECT "user".*
		FROM "user" "user"
		WHERE "user"."id" IN (SELECT "following"."followeeId" FROM "following" "following" WHERE "following"."followerId" = $1)
			AND "user"."id" != $1
			AND "user"."isSuspended" = FALSE
			AND "user"."usernameLower" LIKE $2
			AND ("user"."updatedAt" IS NULL OR "user"."updatedAt" > $3)
		ORDER BY "user"."usernameLower" ASC
		LIMIT 10`,
	searchByUsernameOthers: `
		SELECT "user".*
		FROM "user" "user"
		WHERE "user"."id" NOT IN (SELECT "following"."followeeId" FROM "following" "following" WHERE "following"."followerId" = $1)
			AND "user"."id" != $1
			AND "user"."isSuspended" = FALSE
			AND "user"."usernameLower" LIKE $2
			AND "user"."updatedAt" IS NOT NULL
		ORDER BY "user"."updatedAt" DESC
		LIMIT 6`,
	searchByHost: `
		SELECT "user".*
		FROM "user" "user"
		WHERE "user"."isSuspended" = FALSE
			AND "user"."host" LIKE $1
			AND "user"."updatedAt" IS NOT NULL
		ORDER BY "user"."updatedAt" DESC
		LIMIT 10`,
	searchByHostAndUsername: `
		SELECT "user".*
		FROM "user" "user"
		WHERE "user"."isSuspended" = FALSE
			AND "user"."host" LIKE $1
			AND "user"."usernameLower" LIKE $2
			AND "user"."updatedAt" IS NOT NULL
		ORDER BY "user"."updatedAt" DESC
		LIMIT 10`,
	usersSearchAtPrefix: (originFilter = '') => `
		SELECT "user".*
		FROM "user" "user"
		WHERE "user"."usernameLower" LIKE $1
			AND ("user"."updatedAt" IS NULL OR "user"."updatedAt" > $2)
			AND "user"."isSuspended" = FALSE
			${originFilter}
		ORDER BY "user"."updatedAt" DESC NULLS LAST
		LIMIT 10`,
	adminShowUsersDefault: `
		SELECT "user".*
		FROM "user" "user"
		WHERE "user"."usernameLower" LIKE $1
		ORDER BY "user"."id" ASC
		LIMIT 10`,
	adminShowUsersUpdatedAt: `
		SELECT "user".*
		FROM "user" "user"
		WHERE "user"."usernameLower" LIKE $1
		ORDER BY "user"."updatedAt" DESC NULLS LAST
		LIMIT 10`,
	emailAvailableCount: `
		SELECT COUNT(DISTINCT("UserProfile"."userId")) AS "cnt"
		FROM "user_profile" "UserProfile"
		WHERE "UserProfile"."emailVerified" = $1
			AND "UserProfile"."email" = $2`,
};

const apiCases = [
	// users/search-by-username-and-host
	{ label: 'search-by-username-and-host username=abc (anon, detail=false)', endpoint: 'users/search-by-username-and-host', params: { username: 'abc', detail: false }, userK: null },
	{ label: 'search-by-username-and-host username=abc (anon, detail=true)', endpoint: 'users/search-by-username-and-host', params: { username: 'abc', detail: true }, userK: null },
	{ label: 'search-by-username-and-host username=abc (signed-in, detail=false)', endpoint: 'users/search-by-username-and-host', params: { username: 'abc', detail: false }, userK: U_VIEWER_K },
	{ label: 'search-by-username-and-host username=abc (signed-in, detail=true)', endpoint: 'users/search-by-username-and-host', params: { username: 'abc', detail: true }, userK: U_VIEWER_K },
	{ label: 'search-by-username-and-host username=a (anon, detail=false)', endpoint: 'users/search-by-username-and-host', params: { username: 'a', detail: false }, userK: null },
	{ label: 'search-by-username-and-host username=a (anon, detail=true)', endpoint: 'users/search-by-username-and-host', params: { username: 'a', detail: true }, userK: null },
	{ label: 'search-by-username-and-host username=a (signed-in, detail=false)', endpoint: 'users/search-by-username-and-host', params: { username: 'a', detail: false }, userK: U_VIEWER_K },
	{ label: 'search-by-username-and-host username=a (signed-in, detail=true)', endpoint: 'users/search-by-username-and-host', params: { username: 'a', detail: true }, userK: U_VIEWER_K },
	{ label: 'search-by-username-and-host host=h12 (anon, detail=false)', endpoint: 'users/search-by-username-and-host', params: { host: 'h12', detail: false }, userK: null },
	{ label: 'search-by-username-and-host host=h12 (anon, detail=true)', endpoint: 'users/search-by-username-and-host', params: { host: 'h12', detail: true }, userK: null },
	{ label: 'search-by-username-and-host host=h12 (signed-in, detail=true)', endpoint: 'users/search-by-username-and-host', params: { host: 'h12', detail: true }, userK: U_VIEWER_K },
	{ label: 'search-by-username-and-host host=h12 username=abc (anon, detail=false)', endpoint: 'users/search-by-username-and-host', params: { host: 'h12', username: 'abc', detail: false }, userK: null },
	{ label: 'search-by-username-and-host host=h12 username=abc (anon, detail=true)', endpoint: 'users/search-by-username-and-host', params: { host: 'h12', username: 'abc', detail: true }, userK: null },
	{ label: 'search-by-username-and-host host=h12 username=abc (signed-in, detail=true)', endpoint: 'users/search-by-username-and-host', params: { host: 'h12', username: 'abc', detail: true }, userK: U_VIEWER_K },
	// users/search (@abc)
	{ label: 'users/search @abc (origin=combined)', endpoint: 'users/search', params: { query: '@abc', origin: 'combined' }, userK: null },
	{ label: 'users/search @abc (origin=local)', endpoint: 'users/search', params: { query: '@abc', origin: 'local' }, userK: null },
	{ label: 'users/search @abc (origin=remote)', endpoint: 'users/search', params: { query: '@abc', origin: 'remote' }, userK: null },
	// admin/show-users
	{ label: 'admin/show-users username=abc (default sort)', endpoint: 'admin/show-users', params: { username: 'abc' }, userK: U_ADMIN_K },
	{ label: 'admin/show-users username=abc (sort=+updatedAt)', endpoint: 'admin/show-users', params: { username: 'abc', sort: '+updatedAt' }, userK: U_ADMIN_K },
	// email-address/available
	{ label: 'email-address/available (verified)', endpoint: 'email-address/available', params: { emailAddress: EMAIL_VERIFIED }, userK: null },
	{ label: 'email-address/available (unverified)', endpoint: 'email-address/available', params: { emailAddress: EMAIL_UNVERIFIED }, userK: null },
	{ label: 'email-address/available (nonexistent)', endpoint: 'email-address/available', params: { emailAddress: EMAIL_NONEXISTENT }, userK: null },
];

const validateResponse = (tag, entry, res) => {
	assert.equal(res.status, 200, `${tag} ${entry.label}: HTTP ${res.status}: ${res.raw.slice(0, 300)}`);
	const { endpoint, params } = entry;
	if (endpoint === 'email-address/available') {
		if (params.emailAddress === EMAIL_VERIFIED) {
			assert.deepEqual(res.body, { available: false, reason: 'used' }, `${tag} ${entry.label}: unexpected response`);
		} else {
			assert.deepEqual(res.body, { available: true, reason: null }, `${tag} ${entry.label}: unexpected response`);
		}
		return;
	}

	assert.ok(Array.isArray(res.body), `${tag} ${entry.label}: expected array response`);
	assert.equal(res.body.length, 10, `${tag} ${entry.label}: expected 10 rows, got ${res.body.length}`);

	for (const user of res.body) {
		if (params.username) {
			assert.ok(
				user.username.toLowerCase().startsWith(params.username.toLowerCase()),
				`${tag} ${entry.label}: username ${user.username} does not start with ${params.username}`,
			);
		}
		if (params.host) {
			assert.ok(
				typeof user.host === 'string' && user.host.toLowerCase().startsWith(params.host.toLowerCase()),
				`${tag} ${entry.label}: host ${String(user.host)} does not start with ${params.host}`,
			);
		}
		if (endpoint === 'users/search') {
			assert.ok(user.username.toLowerCase().startsWith('abc'), `${tag} ${entry.label}: username ${user.username} does not start with abc`);
			if (params.origin === 'local') assert.equal(user.host, null, `${tag} ${entry.label}: remote user leaked into origin=local`);
			if (params.origin === 'remote') assert.notEqual(user.host, null, `${tag} ${entry.label}: local user leaked into origin=remote`);
		}
	}
};

const runApiSuite = async tag => {
	const results = {};
	for (const entry of apiCases) {
		for (let i = 0; i < WARMUPS; i++) {
			const warm = await call(entry.endpoint, entry.params, entry.userK);
			assert.equal(warm.status, 200, `${tag} ${entry.label} warmup ${i}: HTTP ${warm.status}`);
		}
		const times = [];
		let last;
		for (let i = 0; i < RUNS; i++) {
			const start = performance.now();
			last = await call(entry.endpoint, entry.params, entry.userK);
			times.push(performance.now() - start);
			assert.equal(last.status, 200, `${tag} ${entry.label} run ${i}: HTTP ${last.status}`);
		}
		validateResponse(tag, entry, last);
		times.sort((a, b) => a - b);
		const medianMs = times[Math.floor(RUNS / 2)];
		const minMs = times[0];
		const digest = sha256(last.raw);
		const rowCount = Array.isArray(last.body) ? last.body.length : 1;
		results[entry.label] = {
			endpoint: entry.endpoint,
			params: entry.params,
			status: last.status,
			rows: rowCount,
			medianMs: Number(medianMs.toFixed(2)),
			minMs: Number(minMs.toFixed(2)),
			digest,
			raw: last.raw,
		};
		console.log(`  [${tag}] ${entry.label}: median=${medianMs.toFixed(1)}ms min=${minMs.toFixed(1)}ms rows=${rowCount} digest=${digest.slice(0, 16)}`);
	}
	return results;
};

try {
	// Verify non-C collation so standard B-tree indexes genuinely cannot serve LIKE 'prefix%'.
	const [dbInfo] = await q(`SELECT datcollate, datctype FROM pg_database WHERE datname = current_database()`);
	assert.ok(
		dbInfo.datcollate !== 'C' && dbInfo.datcollate !== 'POSIX',
		`Benchmark requires a non-C collation (e.g. en_US.utf8), got ${dbInfo.datcollate}`,
	);
	console.log(`Database collation: ${dbInfo.datcollate} (ctype: ${dbInfo.datctype})`);

	// Start BEFORE without the 3 new indexes created by migration 1796850000000.
	await q(`DROP INDEX IF EXISTS "IDX_user_profile_email_verified"`);
	await q(`DROP INDEX IF EXISTS "IDX_user_host_pattern"`);
	await q(`DROP INDEX IF EXISTS "IDX_user_usernameLower_pattern"`);

	await q(`SET session_replication_role = replica`);
	await q(`SET maintenance_work_mem = '512MB'`);
	console.time('load');

	// Seed 2,000 remote instances so remote user packing resolves instance metadata cleanly.
	await q(`INSERT INTO instance (id, "caughtAt", host, "lastCommunicatedAt", name, "softwareName", "softwareVersion")
		SELECT 'in' || lpad(h::text, 8, '0'),
		       '2021-01-01'::timestamptz,
		       'h' || h || '.example',
		       now() - interval '1 hour',
		       'Bench Instance ' || h,
		       'misskey',
		       '12.0.0'
		FROM generate_series(1::bigint, ${REMOTE_HOSTS}::bigint) h`);

	// Seed 200,000 users:
	//   - k = 1..10,000: 10,000 local users (u1 = admin, u2 = signed-in viewer)
	//   - k = 10,001..200,000: 190,000 remote users across 2,000 hosts
	//   - updatedAt: 10-user buckets across active rows (~20k buckets -> realistic ties),
	//     coarse 1-day buckets for ~10% inactive rows (>30d ago), and ~2% NULL updatedAt.
	const anchor = new Date(Date.now() - 60 * 60 * 1000).toISOString();
	await q(`INSERT INTO "user" (
			id, "createdAt", "updatedAt", username, "usernameLower", name, host, token, "isAdmin", "isModerator", "isSuspended", "isExplorable"
		)
		SELECT 'u' || lpad(k::text, 9, '0'),
		       '2020-01-01'::timestamptz + k * interval '1 min',
		       CASE
		           WHEN k > 2000::bigint AND k % 50::bigint = 48::bigint THEN NULL
		           WHEN k > 2000::bigint AND k % 10::bigint = 9::bigint THEN $1::timestamptz - (45::bigint + ((k / 5000::bigint) % 45::bigint)) * interval '1 day'
		           ELSE $1::timestamptz - ((k - 1::bigint) / 10::bigint) * interval '90 s'
		       END,
		       uname,
		       uname,
		       'Bench User ' || k,
		       ${hostExpr('k')},
		       CASE WHEN k <= 2::bigint THEN rpad('bt' || lpad(k::text, 3, '0'), 16, '0') END,
		       k = ${U_ADMIN_K}::bigint,
		       k = ${U_ADMIN_K}::bigint,
		       k > 2000::bigint AND k % 100::bigint = 97::bigint,
		       true
		FROM (
			SELECT k,
			       CASE
			           WHEN k = ${U_ADMIN_K}::bigint THEN 'benchadmin'
			           WHEN k = ${U_VIEWER_K}::bigint THEN 'benchviewer'
			           WHEN k % 199::bigint = 0::bigint THEN 'abc' || lpad(k::text, 6, '0')
			           WHEN k % 10::bigint = 3::bigint THEN 'a' || chr(98 + (((k / 10::bigint) % 24::bigint)::int)) || 'u' || lpad(k::text, 6, '0')
			           ELSE chr(98 + ((k % 25::bigint)::int)) || 'user' || lpad(k::text, 6, '0')
			       END AS uname
			FROM generate_series(1::bigint, ${TOTAL_USERS}::bigint) k
		) s`, [anchor]);

	// Seed 200,000 user_profile rows:
	//   - k = 1..5,000 (local): 5,000 verified emails
	//   - k = 5,001..7,000 (local): 2,000 unverified emails
	//   - k = 7,001..200,000: NULL email, emailVerified = false
	await q(`INSERT INTO user_profile ("userId", "userHost", email, "emailVerified")
		SELECT 'u' || lpad(k::text, 9, '0'),
		       ${hostExpr('k')},
		       CASE
		           WHEN k <= ${VERIFIED_EMAILS}::bigint THEN 'verified' || k || '@example.invalid'
		           WHEN k <= ${VERIFIED_EMAILS + UNVERIFIED_EMAILS}::bigint THEN 'unverified' || k || '@example.invalid'
		           ELSE NULL
		       END,
		       k <= ${VERIFIED_EMAILS}::bigint
		FROM generate_series(1::bigint, ${TOTAL_USERS}::bigint) k`);

	// Seed 100 followed users for signed-in viewer (u2):
	//   - 4 matching abc% (exercises followed + others two-query path in search-by-username-and-host)
	//   - 12 matching a% (non-abc%; exercises followed-only short-circuit when searching username='a')
	//   - 42 local + 42 remote non-'a' users
	const followedKs = [
		199, 398, 597, 796,
		3, 13, 23, 33, 43, 53, 63, 73, 83, 93, 103, 113,
		...Array.from({ length: 42 }, (_, idx) => 500 + 20 * (idx + 1)),
		...Array.from({ length: 42 }, (_, idx) => 10_500 + 20 * (idx + 1)),
	];
	assert.equal(followedKs.length, FOLLOWED_COUNT, 'expected exact 100 followed user IDs');
	assert.equal(new Set(followedKs).size, FOLLOWED_COUNT, 'followed user IDs must be distinct');

	await q(`INSERT INTO following (id, "createdAt", "followerId", "followeeId", "followerHost", "followeeHost")
		SELECT 'fl' || lpad(idx::text, 8, '0'),
		       '2022-01-01'::timestamptz + idx * interval '1 s',
		       $1,
		       'u' || lpad(fid::text, 9, '0'),
		       NULL,
		       ${hostExpr('fid')}
		FROM unnest($2::bigint[]) WITH ORDINALITY AS t(fid, idx)`, [U_VIEWER, followedKs]);

	await q(`RESET session_replication_role`);
	await q(`VACUUM (ANALYZE) "user", user_profile, instance, following`);
	console.timeEnd('load');

	// Disable active email validation (MX lookup) so email-address/available benchmarks DB lookup cleanly offline.
	const metaRes = await call('admin/update-meta', { enableActiveEmailValidation: false }, U_ADMIN_K);
	assert.equal(metaRes.status, 204, `admin/update-meta failed: HTTP ${metaRes.status}: ${metaRes.raw}`);

	// Verify seeded dataset counts & realistic updatedAt ties.
	const [dist] = await q(`SELECT
		(SELECT count(*)::bigint FROM "user") AS total_users,
		(SELECT count(*)::bigint FROM "user" WHERE host IS NULL) AS local_users,
		(SELECT count(*)::bigint FROM "user" WHERE host IS NOT NULL) AS remote_users,
		(SELECT count(DISTINCT host)::bigint FROM "user" WHERE host IS NOT NULL) AS distinct_hosts,
		(SELECT count(*)::bigint FROM "user" WHERE "usernameLower" LIKE 'abc%') AS abc_users,
		(SELECT count(*)::bigint FROM "user" WHERE "usernameLower" LIKE 'a%') AS a_users,
		(SELECT count(*)::bigint FROM "user" WHERE host LIKE 'h12%') AS h12_users,
		(SELECT count(*)::bigint FROM "user" WHERE host LIKE 'h12%' AND "usernameLower" LIKE 'abc%') AS h12_abc_users,
		(SELECT count(*)::bigint FROM (SELECT "updatedAt" FROM "user" WHERE "updatedAt" IS NOT NULL GROUP BY "updatedAt" HAVING count(*) > 1) t) AS updated_at_tie_groups,
		(SELECT count(*)::bigint FROM user_profile) AS total_profiles,
		(SELECT count(*)::bigint FROM user_profile WHERE "emailVerified" = true) AS verified_emails,
		(SELECT count(*)::bigint FROM user_profile WHERE email IS NOT NULL AND "emailVerified" = false) AS unverified_emails,
		(SELECT count(*)::bigint FROM following WHERE "followerId" = $1) AS followed_users`, [U_VIEWER]);

	assert.equal(Number(dist.total_users), TOTAL_USERS, 'total user count mismatch');
	assert.equal(Number(dist.local_users), LOCAL_USERS, 'local user count mismatch');
	assert.equal(Number(dist.remote_users), REMOTE_USERS, 'remote user count mismatch');
	assert.equal(Number(dist.distinct_hosts), REMOTE_HOSTS, 'distinct remote host count mismatch');
	assert.equal(Number(dist.total_profiles), TOTAL_USERS, 'total user_profile count mismatch');
	assert.equal(Number(dist.verified_emails), VERIFIED_EMAILS, 'verified email count mismatch');
	assert.equal(Number(dist.unverified_emails), UNVERIFIED_EMAILS, 'unverified email count mismatch');
	assert.equal(Number(dist.followed_users), FOLLOWED_COUNT, 'followed users count mismatch');
	assert.ok(Number(dist.updated_at_tie_groups) > 10_000, `expected realistic updatedAt ties, got ${dist.updated_at_tie_groups}`);

	const activeThreshold = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
	const explainCases = [
		['search-by-username-and-host username=abc (anon)', SQL.searchByUsernameAnon, ['abc%']],
		['search-by-username-and-host username=a (anon)', SQL.searchByUsernameAnon, ['a%']],
		['search-by-username-and-host username=abc (signed-in followed)', SQL.searchByUsernameFollowed, [U_VIEWER, 'abc%', activeThreshold]],
		['search-by-username-and-host username=abc (signed-in others)', SQL.searchByUsernameOthers, [U_VIEWER, 'abc%']],
		['search-by-username-and-host host=h12', SQL.searchByHost, ['h12%']],
		['search-by-username-and-host host=h12 username=abc', SQL.searchByHostAndUsername, ['h12%', 'abc%']],
		['users/search @abc (origin=combined)', SQL.usersSearchAtPrefix(''), ['abc%', activeThreshold]],
		['users/search @abc (origin=local)', SQL.usersSearchAtPrefix('AND "user"."host" IS NULL'), ['abc%', activeThreshold]],
		['users/search @abc (origin=remote)', SQL.usersSearchAtPrefix('AND "user"."host" IS NOT NULL'), ['abc%', activeThreshold]],
		['admin/show-users username=abc (default sort)', SQL.adminShowUsersDefault, ['abc%']],
		['admin/show-users username=abc (sort=+updatedAt)', SQL.adminShowUsersUpdatedAt, ['abc%']],
		['email-address/available (verified)', SQL.emailAvailableCount, [true, EMAIL_VERIFIED]],
		['email-address/available (unverified)', SQL.emailAvailableCount, [true, EMAIL_UNVERIFIED]],
		['email-address/available (nonexistent)', SQL.emailAvailableCount, [true, EMAIL_NONEXISTENT]],
	];

	const runExplains = async tag => {
		const times = {};
		for (const [label, sql, params] of explainCases) {
			const { execMs } = await explain(`${tag} — ${label}`, sql, params);
			times[label] = execMs;
		}
		return times;
	};

	console.log('BEFORE (without pattern & partial email indexes):');
	const beforeExplain = await runExplains('BEFORE');
	const beforeApi = await runApiSuite('BEFORE');

	// Create the 3 indexes individually and measure each build duration.
	const indexDefs = [
		{
			name: 'IDX_user_usernameLower_pattern',
			table: 'user',
			sql: `CREATE INDEX "IDX_user_usernameLower_pattern" ON "user" ("usernameLower" varchar_pattern_ops)`,
		},
		{
			name: 'IDX_user_host_pattern',
			table: 'user',
			sql: `CREATE INDEX "IDX_user_host_pattern" ON "user" ("host" varchar_pattern_ops) WHERE "host" IS NOT NULL`,
		},
		{
			name: 'IDX_user_profile_email_verified',
			table: 'user_profile',
			sql: `CREATE INDEX "IDX_user_profile_email_verified" ON "user_profile" ("email") WHERE "emailVerified" = true`,
		},
	];

	const buildTimesMs = {};
	for (const def of indexDefs) {
		const start = performance.now();
		await q(def.sql);
		buildTimesMs[def.name] = Number((performance.now() - start).toFixed(2));
	}
	await q(`ANALYZE "user", user_profile`);

	console.log('AFTER (with pattern & partial email indexes):');
	const afterExplain = await runExplains('AFTER');
	const afterApi = await runApiSuite('AFTER');

	const sizeRows = await q(`SELECT
		relname,
		pg_relation_size(oid)::bigint AS relation_bytes,
		pg_size_pretty(pg_relation_size(oid)) AS relation_size,
		pg_total_relation_size(oid)::bigint AS total_bytes,
		pg_size_pretty(pg_total_relation_size(oid)) AS total_size
		FROM pg_class
		WHERE relname IN (
			'IDX_user_usernameLower_pattern',
			'IDX_user_host_pattern',
			'IDX_user_profile_email_verified',
			'user',
			'user_profile'
		)
		ORDER BY relname`);
	const sizeByName = Object.fromEntries(sizeRows.map(r => [r.relname, r]));

	const apiTableLines = [
		'## Real API Latency & Exact JSON Equality\n',
		'| case | rows | before median (ms) | after median (ms) | speedup | before min (ms) | after min (ms) | digest match |',
		'| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
	];
	const apiSummaryRows = [];
	for (const entry of apiCases) {
		const b = beforeApi[entry.label];
		const a = afterApi[entry.label];
		assert.equal(a.digest, b.digest, `Digest mismatch for ${entry.label}: before=${b.digest} after=${a.digest}`);
		assert.equal(a.raw, b.raw, `Byte-for-byte JSON mismatch for ${entry.label}`);
		const speedup = a.medianMs > 0 ? b.medianMs / a.medianMs : Infinity;
		apiTableLines.push(
			`| ${entry.label} | ${a.rows} | ${b.medianMs.toFixed(1)} | ${a.medianMs.toFixed(1)} | ${speedup.toFixed(2)}x | ${b.minMs.toFixed(1)} | ${a.minMs.toFixed(1)} | \`${a.digest.slice(0, 16)}\` (exact) |`,
		);
		apiSummaryRows.push({
			label: entry.label,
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

	const explainTableLines = [
		'## EXPLAIN Execution Time Summary\n',
		'| query | before (ms) | after (ms) | speedup |',
		'| --- | ---: | ---: | ---: |',
	];
	const explainSummaryRows = [];
	for (const [label] of explainCases) {
		const b = beforeExplain[label];
		const a = afterExplain[label];
		const speedup = b != null && a != null && a > 0 ? b / a : null;
		explainTableLines.push(
			`| ${label} | ${b != null ? b.toFixed(3) : 'n/a'} | ${a != null ? a.toFixed(3) : 'n/a'} | ${speedup != null ? `${speedup.toFixed(2)}x` : 'n/a'} |`,
		);
		explainSummaryRows.push({
			label,
			beforeMs: b,
			afterMs: a,
			speedup: speedup != null ? Number(speedup.toFixed(2)) : null,
		});
	}

	const indexSummary = indexDefs.map(def => {
		const idx = sizeByName[def.name];
		const tbl = sizeByName[def.table];
		const pctOfHeap = Number(((Number(idx.relation_bytes) / Number(tbl.relation_bytes)) * 100).toFixed(2));
		return {
			name: def.name,
			table: def.table,
			indexBytes: Number(idx.relation_bytes),
			indexSize: idx.relation_size,
			tableHeapBytes: Number(tbl.relation_bytes),
			tableHeapSize: tbl.relation_size,
			tableTotalBytes: Number(tbl.total_bytes),
			tableTotalSize: tbl.total_size,
			indexPercentOfHeap: pctOfHeap,
			createIndexMs: buildTimesMs[def.name],
		};
	});

	const header = [
		'# User Prefix Pattern & Partial Verified Email Indexes Benchmark\n',
		`Collation: \`${dbInfo.datcollate}\` (ctype: \`${dbInfo.datctype}\`).\n`,
		`Dataset: ${Number(dist.total_users).toLocaleString()} users (${Number(dist.remote_users).toLocaleString()} remote across ${Number(dist.distinct_hosts).toLocaleString()} hosts, ` +
		`${Number(dist.local_users).toLocaleString()} local with ${Number(dist.verified_emails).toLocaleString()} verified & ${Number(dist.unverified_emails).toLocaleString()} unverified emails, ` +
		`${Number(dist.updated_at_tie_groups).toLocaleString()} updatedAt tie groups, ${Number(dist.followed_users)} followed users for signed-in viewer; ` +
		`prefix matches: abc=${Number(dist.abc_users).toLocaleString()}, a=${Number(dist.a_users).toLocaleString()}, h12=${Number(dist.h12_users).toLocaleString()}, h12+abc=${Number(dist.h12_abc_users).toLocaleString()}).\n`,
		`Timing: median of ${RUNS} API runs after ${WARMUPS} warmups; strict byte-for-byte JSON response equality verified.\n`,
		'## Index Sizes & Build Times\n',
		'| index | table | index size | % of table heap | table heap | table total | CREATE INDEX (ms) |',
		'| --- | --- | ---: | ---: | ---: | ---: | ---: |',
		...indexSummary.map(s =>
			`| \`${s.name}\` | \`${s.table}\` | ${s.indexSize} | ${s.indexPercentOfHeap.toFixed(2)}% | ${s.tableHeapSize} | ${s.tableTotalSize} | ${s.createIndexMs.toFixed(1)} |`,
		),
		'',
		...apiTableLines,
		'',
		...explainTableLines,
		'',
		'## EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)\n',
	];

	const report = header.join('\n') + out.join('\n') + '\n';
	const summaryData = {
		collation: dbInfo,
		dataset: {
			totalUsers: Number(dist.total_users),
			localUsers: Number(dist.local_users),
			remoteUsers: Number(dist.remote_users),
			distinctHosts: Number(dist.distinct_hosts),
			abcUsers: Number(dist.abc_users),
			aUsers: Number(dist.a_users),
			h12Users: Number(dist.h12_users),
			h12AbcUsers: Number(dist.h12_abc_users),
			updatedAtTieGroups: Number(dist.updated_at_tie_groups),
			totalProfiles: Number(dist.total_profiles),
			verifiedEmails: Number(dist.verified_emails),
			unverifiedEmails: Number(dist.unverified_emails),
			followedUsers: Number(dist.followed_users),
		},
		indexes: indexSummary,
		api: apiSummaryRows,
		explain: explainSummaryRows,
	};

	await writeFile(resolve(f.output, 'explain.md'), report);
	await writeFile(resolve(f.output, 'summary.json'), JSON.stringify(summaryData, null, 2) + '\n');

	console.log('\n' + header.slice(0, -1).join('\n'));
} finally {
	await f.stop();
}
