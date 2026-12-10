// Real API latency and SQL query-count benchmark for messaging/history
// (single DISTINCT ON query + batched MessagingMessageEntityService.packMany).
//
// Seeds 30,000 users and 500,000 messaging_message rows where:
//   - u1 has 120 unmuted DM partners (500 messages each = 60,000 rows),
//     20 muted DM partners (200 messages each = 4,000 rows, newer timestamps),
//     20 active groups (10 members each, 1,000 messages each = 20,000 rows),
//     and 1 quiet group (0 messages), with mixed attachments, isRead, and reads
//   - u2 has 0 DMs and 0 groups (empty fast-path)
//   - u3 belongs to 5 groups with 0 messages
//   - 416,000 background DM messages among other users
//
// Measures warm SQL query count (via probe-hooks x-regression-request), median
// latency across 11 runs, and canonical SHA-256 response digests across
// limit=10/50/100 and group=false/true.
//
// Usage (maintenance-env only, after node scripts/regression/build.mjs):
//   node scripts/regression/bench/messaging-history.mjs [--output <name>]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fixture } from '../harness.mjs';

const outArgIndex = process.argv.indexOf('--output');
const outputName = outArgIndex !== -1 && process.argv[outArgIndex + 1]
	? process.argv[outArgIndex + 1]
	: 'bench-messaging-history';

const f = await fixture({ output: outputName });
const out = [];
const summary = [];
const q = async (sql, params) => (await f.db.query(sql, params)).rows;
const token = k => `bt${String(k).padStart(3, '0')}`.padEnd(16, '0');
const userId = k => `u${String(k).padStart(9, '0')}`;

const call = async (endpoint, params, k, requestTag = null) => {
	const body = { ...params, i: token(k) };
	const headers = { 'content-type': 'application/json' };
	if (requestTag != null) headers['x-regression-request'] = requestTag;
	const response = await fetch(`${f.base}/api/${endpoint}`, {
		method: 'POST',
		headers,
		body: JSON.stringify(body),
	});
	return { status: response.status, body: await response.json() };
};

// Sort group.userIds (returned unordered by findBy) and normalize the ephemeral
// fixture base URL so before/after digests across separate runs match byte-for-byte.
const canonicalizeBody = (value) => {
	if (!Array.isArray(value)) return value;
	return value.map(row => (
		row?.group?.userIds
			? { ...row, group: { ...row.group, userIds: [...row.group.userIds].sort() } }
			: row
	));
};

const digestBody = (value) => {
	const text = JSON.stringify(canonicalizeBody(value)).replaceAll(f.base, '<BASE>');
	return createHash('sha256').update(text).digest('hex').slice(0, 16);
};

const TOTAL_USERS = 30_000;
const REMOTE_HOSTS = 100;
const DM_PARTNERS = 120;
const DM_MSGS_PER_PARTNER = 500;       // 60,000 rows
const MUTED_PARTNERS = 20;
const MUTED_MSGS_PER_PARTNER = 200;    //  4,000 rows
const ACTIVE_GROUPS = 20;
const GROUP_MSGS_PER_GROUP = 1_000;    // 20,000 rows
const GROUP_MEMBERS = 10;
const BACKGROUND_MSGS = 416_000;       // total = 500,000 messaging_message rows

const mutedSet = new Set(
	Array.from({ length: MUTED_PARTNERS }, (_, i) => userId(131 + i)),
);

try {
	await q(`SET session_replication_role = replica`);
	await q(`SET maintenance_work_mem = '512MB'`);
	console.time('load');

	// Seed 100 remote instances so remote user packing resolves instance metadata.
	await q(`INSERT INTO instance (id, "caughtAt", host, "lastCommunicatedAt", name, "softwareName", "softwareVersion")
		SELECT 'in' || lpad(h::text, 8, '0'),
		       '2021-01-01'::timestamptz,
		       'h' || h || '.example',
		       '2025-01-01'::timestamptz,
		       'Bench Instance ' || h,
		       'misskey',
		       '12.0.0'
		FROM generate_series(1, ${REMOTE_HOSTS}) h`);

	// Seed 30,000 users:
	//   - u1..u10: local accounts with tokens (u1 active, u2 empty, u3 quiet groups)
	//   - u11..u130: 120 DM partners of u1 (mix of local and remote, 50% with avatars)
	//   - u131..u150: 20 muted DM partners of u1
	//   - u151..u200: local group co-members
	//   - u201..u30000: background users (20% local, 80% remote)
	await q(`INSERT INTO "user" (
			id, "createdAt", "updatedAt", username, "usernameLower", name, host, token,
			"isAdmin", "isExplorable", "avatarId"
		)
		SELECT 'u' || lpad(k::text, 9, '0'),
		       '2020-01-01'::timestamptz + k * interval '1 min',
		       '2025-01-01'::timestamptz + k * interval '10 s',
		       'bench' || k,
		       'bench' || k,
		       'Bench User ' || k,
		       CASE
		           WHEN k <= 10 OR (k BETWEEN 151 AND 200) OR k % 5 = 0 THEN NULL
		           ELSE 'h' || (1 + (k % ${REMOTE_HOSTS})) || '.example'
		       END,
		       CASE WHEN k <= 10 THEN rpad('bt' || lpad(k::text, 3, '0'), 16, '0') END,
		       k = 1,
		       true,
		       CASE WHEN k % 2 = 0 THEN 'av' || lpad(k::text, 8, '0') END
		FROM generate_series(1, ${TOTAL_USERS}) k`);

	await q(`INSERT INTO user_profile ("userId", "userHost", description)
		SELECT id, host, 'Profile bio for ' || username
		FROM "user"
		WHERE id LIKE 'u%'`);

	// Avatars for even-numbered users and message attachments for u1's DMs/groups.
	await q(`INSERT INTO drive_file (
			id, "createdAt", "userId", "userHost", md5, name, type, size, blurhash, "storedInternal", url
		)
		SELECT 'av' || lpad(k::text, 8, '0'),
		       '2021-01-01'::timestamptz,
		       'u' || lpad(k::text, 9, '0'),
		       CASE
		           WHEN k <= 10 OR (k BETWEEN 151 AND 200) OR k % 5 = 0 THEN NULL
		           ELSE 'h' || (1 + (k % ${REMOTE_HOSTS})) || '.example'
		       END,
		       md5('av-' || k),
		       'avatar-' || k || '.png',
		       'image/png',
		       12345,
		       'LEHV6nWB2yk8pyo0adR*.7kCMdnj',
		       false,
		       'https://files.example/av-' || k || '.png'
		FROM generate_series(2, ${TOTAL_USERS}, 2) k`);

	// 200 attachment drive_files owned by u1 (referenced by latest DM/group messages).
	await q(`INSERT INTO drive_file (
			id, "createdAt", "userId", "userHost", md5, name, type, size, blurhash, "storedInternal", url
		)
		SELECT 'mf' || lpad(k::text, 8, '0'),
		       '2023-01-01'::timestamptz + k * interval '1 min',
		       '${userId(1)}',
		       NULL,
		       md5('mf-' || k),
		       'attachment-' || k || '.png',
		       'image/png',
		       54321,
		       'LEHV6nWB2yk8pyo0adR*.7kCMdnj',
		       false,
		       'https://files.example/mf-' || k || '.png'
		FROM generate_series(1, 200) k`);

	// 20 muted users for u1 (u131..u150).
	await q(`INSERT INTO muting (id, "createdAt", "muterId", "muteeId")
		SELECT 'mt' || lpad(j::text, 8, '0'),
		       '2023-06-01'::timestamptz + j * interval '1 s',
		       '${userId(1)}',
		       'u' || lpad((130 + j)::text, 9, '0')
		FROM generate_series(1, ${MUTED_PARTNERS}) j`);

	// 20 active groups (g1..g20) + 1 quiet group for u1 (g21) + 5 quiet groups for u3 (g22..g26).
	await q(`INSERT INTO user_group (id, "createdAt", name, "userId", "isPrivate")
		SELECT 'g' || lpad(g::text, 9, '0'),
		       '2022-01-01'::timestamptz + g * interval '1 hour',
		       'Bench Group ' || g,
		       CASE WHEN g <= 21 THEN '${userId(1)}' ELSE '${userId(3)}' END,
		       false
		FROM generate_series(1, 26) g`);

	// Join u1 to g1..g21 and 9 additional co-members (u151..u159) to each active group g1..g20.
	await q(`INSERT INTO user_group_joining (id, "createdAt", "userId", "userGroupId")
		SELECT 'ja' || lpad(g::text, 8, '0'),
		       '2022-01-02'::timestamptz + g * interval '1 s',
		       '${userId(1)}',
		       'g' || lpad(g::text, 9, '0')
		FROM generate_series(1, 21) g`);

	await q(`INSERT INTO user_group_joining (id, "createdAt", "userId", "userGroupId")
		SELECT 'jb' || lpad((g * 10 + m)::text, 8, '0'),
		       '2022-01-03'::timestamptz + (g * 10 + m) * interval '1 s',
		       'u' || lpad((150 + m)::text, 9, '0'),
		       'g' || lpad(g::text, 9, '0')
		FROM generate_series(1, ${ACTIVE_GROUPS}) g,
		     generate_series(1, ${GROUP_MEMBERS - 1}) m`);

	// Join u3 to 5 quiet groups (g22..g26, 0 messages).
	await q(`INSERT INTO user_group_joining (id, "createdAt", "userId", "userGroupId")
		SELECT 'jc' || lpad(g::text, 8, '0'),
		       '2022-01-04'::timestamptz + g * interval '1 s',
		       '${userId(3)}',
		       'g' || lpad(g::text, 9, '0')
		FROM generate_series(22, 26) g`);

	// 1) u1's 120 unmuted DM partners x 500 messages = 60,000 rows.
	//    Distinct createdAt per message and per partner's winning message (m = 500).
	await q(`INSERT INTO messaging_message (
			id, "createdAt", "userId", "recipientId", "groupId", text, "isRead", reads, "fileId"
		)
		SELECT 'da' || lpad(((p - 1) * ${DM_MSGS_PER_PARTNER} + m)::text, 8, '0'),
		       '2024-01-01'::timestamptz + ((m * 1000 + p) * interval '1 s'),
		       CASE WHEN (p + m) % 2 = 0 THEN '${userId(1)}' ELSE 'u' || lpad((10 + p)::text, 9, '0') END,
		       CASE WHEN (p + m) % 2 = 0 THEN 'u' || lpad((10 + p)::text, 9, '0') ELSE '${userId(1)}' END,
		       NULL,
		       'DM message ' || m || ' with partner ' || p,
		       (m < ${DM_MSGS_PER_PARTNER} OR p % 3 <> 0),
		       '{}'::varchar[],
		       CASE WHEN m = ${DM_MSGS_PER_PARTNER} AND p % 4 = 0 THEN 'mf' || lpad(p::text, 8, '0') END
		FROM generate_series(1, ${DM_PARTNERS}) p,
		     generate_series(1, ${DM_MSGS_PER_PARTNER}) m`);

	// 2) u1's 20 muted DM partners x 200 messages = 4,000 rows.
	//    Strictly newer timestamps (2025) so mute filtering is actively verified.
	await q(`INSERT INTO messaging_message (
			id, "createdAt", "userId", "recipientId", "groupId", text, "isRead", reads, "fileId"
		)
		SELECT 'dm' || lpad(((p - 1) * ${MUTED_MSGS_PER_PARTNER} + m)::text, 8, '0'),
		       '2025-01-01'::timestamptz + ((m * 100 + p) * interval '1 s'),
		       CASE WHEN (p + m) % 2 = 0 THEN '${userId(1)}' ELSE 'u' || lpad((130 + p)::text, 9, '0') END,
		       CASE WHEN (p + m) % 2 = 0 THEN 'u' || lpad((130 + p)::text, 9, '0') ELSE '${userId(1)}' END,
		       NULL,
		       'Muted DM message ' || m || ' with partner ' || p,
		       false,
		       '{}'::varchar[],
		       NULL
		FROM generate_series(1, ${MUTED_PARTNERS}) p,
		     generate_series(1, ${MUTED_MSGS_PER_PARTNER}) m`);

	// 3) u1's 20 active groups x 1,000 messages = 20,000 rows.
	//    Distinct createdAt per message and per group's winning message (m = 1000).
	await q(`INSERT INTO messaging_message (
			id, "createdAt", "userId", "recipientId", "groupId", text, "isRead", reads, "fileId"
		)
		SELECT 'gm' || lpad(((g - 1) * ${GROUP_MSGS_PER_GROUP} + m)::text, 8, '0'),
		       '2024-06-01'::timestamptz + ((m * 100 + g) * interval '1 s'),
		       CASE WHEN m % ${GROUP_MEMBERS} = 0 THEN '${userId(1)}' ELSE 'u' || lpad((150 + (m % ${GROUP_MEMBERS}))::text, 9, '0') END,
		       NULL,
		       'g' || lpad(g::text, 9, '0'),
		       'Group ' || g || ' message ' || m,
		       false,
		       CASE WHEN g % 2 = 0 THEN ARRAY['${userId(1)}', '${userId(151)}']::varchar[] ELSE '{}'::varchar[] END,
		       CASE WHEN m = ${GROUP_MSGS_PER_GROUP} AND g % 4 = 0 THEN 'mf' || lpad((150 + g)::text, 8, '0') END
		FROM generate_series(1, ${ACTIVE_GROUPS}) g,
		     generate_series(1, ${GROUP_MSGS_PER_GROUP}) m`);

	// 4) 416,000 background DM messages among users u201..u30000 (total 500,000 rows).
	await q(`INSERT INTO messaging_message (
			id, "createdAt", "userId", "recipientId", "groupId", text, "isRead", reads, "fileId"
		)
		SELECT 'bg' || lpad(k::text, 8, '0'),
		       '2023-01-01'::timestamptz + k * interval '2 s',
		       'u' || lpad((201 + (k % 29799))::text, 9, '0'),
		       'u' || lpad((201 + ((k + 1 + (k % 97)) % 29799))::text, 9, '0'),
		       NULL,
		       'Background DM ' || k,
		       true,
		       '{}'::varchar[],
		       NULL
		FROM generate_series(1, ${BACKGROUND_MSGS}) k`);

	await q(`RESET session_replication_role`);
	await q(`VACUUM (ANALYZE) "user", user_profile, drive_file, muting, user_group, user_group_joining, messaging_message, instance`);
	console.timeEnd('load');

	const totalMessages = DM_PARTNERS * DM_MSGS_PER_PARTNER
		+ MUTED_PARTNERS * MUTED_MSGS_PER_PARTNER
		+ ACTIVE_GROUPS * GROUP_MSGS_PER_GROUP
		+ BACKGROUND_MSGS;

	const cases = [
		['messaging/history (group=false, limit=10)', { group: false, limit: 10 }, 1, 10],
		['messaging/history (group=false, limit=50)', { group: false, limit: 50 }, 1, 50],
		['messaging/history (group=false, limit=100)', { group: false, limit: 100 }, 1, 100],
		['messaging/history (group=true, limit=10)', { group: true, limit: 10 }, 1, 10],
		['messaging/history (group=true, limit=50)', { group: true, limit: 50 }, 1, ACTIVE_GROUPS],
		['messaging/history (group=true, limit=100)', { group: true, limit: 100 }, 1, ACTIVE_GROUPS],
		['messaging/history (empty user, group=false, limit=10)', { group: false, limit: 10 }, 2, 0],
		['messaging/history (0 groups, group=true, limit=10)', { group: true, limit: 10 }, 2, 0],
		['messaging/history (quiet groups, group=true, limit=10)', { group: true, limit: 10 }, 3, 0],
	];

	out.push('# Messaging History Benchmark\n');
	out.push(`Dataset: ${TOTAL_USERS.toLocaleString()} users, ${totalMessages.toLocaleString()} messaging_message rows (u1: ${DM_PARTNERS} DM partners x ${DM_MSGS_PER_PARTNER}, ${MUTED_PARTNERS} muted partners x ${MUTED_MSGS_PER_PARTNER}, ${ACTIVE_GROUPS} active groups x ${GROUP_MSGS_PER_GROUP} + 1 quiet group).\n`);
	out.push('| case | status | rows | queries (warm) | median ms | min ms | runs | digest |');
	out.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |');

	const RUNS = 11;
	let tagCounter = 0;

	for (const [label, params, k, expectedRows] of cases) {
		// Probe + warm caches (instance cache, PG shared buffers).
		const t0 = performance.now();
		const first = await call('messaging/history', params, k);
		const probeMs = performance.now() - t0;
		assert.equal(first.status, 200, `${label}: HTTP ${first.status}: ${JSON.stringify(first.body).slice(0, 300)}`);
		assert.equal(first.body.length, expectedRows, `${label}: expected ${expectedRows} rows, got ${first.body.length}`);

		// Verify ordering, distinct partners/groups, and mute exclusion.
		const seenKeys = new Set();
		let prevTime = Infinity;
		for (const row of first.body) {
			const ts = Date.parse(row.createdAt);
			assert.ok(ts < prevTime, `${label}: expected strictly descending createdAt`);
			prevTime = ts;
			if (params.group) {
				assert.ok(row.groupId && row.group, `${label}: expected populated group`);
				assert.equal(row.group.userIds.length, GROUP_MEMBERS, `${label}: expected ${GROUP_MEMBERS} group members`);
				assert.ok(!seenKeys.has(row.groupId), `${label}: duplicate groupId ${row.groupId}`);
				seenKeys.add(row.groupId);
			} else {
				assert.equal(row.groupId, null, `${label}: unexpected groupId in direct mode`);
				assert.ok(row.recipientId && row.recipient, `${label}: expected populated recipient`);
				const partner = row.userId === userId(k) ? row.recipientId : row.userId;
				assert.ok(!mutedSet.has(partner), `${label}: muted partner ${partner} leaked into history`);
				assert.ok(!seenKeys.has(partner), `${label}: duplicate partner ${partner}`);
				seenKeys.add(partner);
			}
		}

		const warmups = probeMs >= 1000 ? 1 : 3;
		for (let i = 0; i < warmups; i++) {
			const res = await call('messaging/history', params, k);
			assert.equal(res.status, 200, `${label} warmup ${i}: HTTP ${res.status}`);
		}

		// Measure exact SQL query count on a warm request.
		const tag = `bench-${++tagCounter}`;
		const counted = await call('messaging/history', params, k, tag);
		await f.idle();
		assert.equal(counted.status, 200, `${label} counted: HTTP ${counted.status}`);
		const queryCount = await f.queries(tag);

		// Measure steady-state API latency across 11 runs.
		const times = [];
		let last = counted;
		for (let i = 0; i < RUNS; i++) {
			const start = performance.now();
			last = await call('messaging/history', params, k);
			times.push(performance.now() - start);
			assert.equal(last.status, 200, `${label} run ${i}: HTTP ${last.status}`);
		}
		times.sort((a, b) => a - b);
		const medianMs = times[Math.floor(RUNS / 2)];
		const minMs = times[0];
		const rowCount = last.body.length;
		const digest = digestBody(last.body);

		out.push(`| ${label} | ${last.status} | ${rowCount} | ${queryCount} | ${medianMs.toFixed(1)} | ${minMs.toFixed(1)} | ${RUNS} | \`${digest}\` |`);
		summary.push({ label, endpoint: 'messaging/history', params, status: last.status, rows: rowCount, queries: queryCount, medianMs: Number(medianMs.toFixed(2)), minMs: Number(minMs.toFixed(2)), runs: RUNS, digest });
	}

	await writeFile(resolve(f.output, 'report.md'), out.join('\n') + '\n');
	await writeFile(resolve(f.output, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
	console.log(out.join('\n'));
} finally {
	await f.stop();
}
