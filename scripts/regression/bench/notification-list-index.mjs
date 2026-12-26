// Synthetic benchmark for a candidate IDX_notification_notifieeId_id on notification ("notifieeId", id).
// i/notifications orders by id and limits to 10; without the index the planner walks the
// primary key backwards and filters by notifiee, which reads far for users whose
// notifications are few or old. Compares the real endpoints (status, body, time) and plans.
// Usage (maintenance-env only): node scripts/regression/bench/notification-list-index.mjs
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fixture } from '../harness.mjs';

const f = await fixture({ output: 'bench-notification-list-index' });
const out = [];
const q = async (sql, params) => (await f.db.query(sql, params)).rows;
const users = { heavy: 'u000000001', mid: 'u000000012', sparse: 'u000000006', old: 'u000000007' };
try {
	await q(`SET session_replication_role = replica`);
	await q(`SET maintenance_work_mem = '512MB'`);
	console.time('load');
	await q(`INSERT INTO "user" (id, "createdAt", username, "usernameLower", host, token)
		SELECT 'u' || lpad(k::text, 9, '0'), '2020-01-01'::timestamptz + k * interval '1 min', 'bench' || k, 'bench' || k,
		       CASE WHEN k <= 10 OR k % 5 = 0 THEN NULL ELSE 'h' || (k % 2000) || '.example' END,
		       CASE WHEN k <= 12 THEN ('bt' || lpad(k::text, 3, '0'))::text END
		FROM generate_series(1, 200000) k`);
	await q(`UPDATE "user" SET token = rpad(token, 16, '0') WHERE token IS NOT NULL`);
	await q(`INSERT INTO user_profile ("userId", "userHost") SELECT id, host FROM "user" WHERE id LIKE 'u%'`);
	// heavy: every 10th of 5M; sparse: 200 spread over all ids; old: 30 among the first 1%; the rest skewed.
	await q(`INSERT INTO notification (id, "createdAt", "notifieeId", "notifierId", type, "isRead")
		SELECT 'n' || lpad(i::text, 10, '0'), '2021-01-01'::timestamptz + i * interval '6 s',
		       'u' || lpad(ne::text, 9, '0'),
		       CASE WHEN i % 50 = 0 THEN NULL ELSE 'u' || lpad((12 + (i * 7919) % 199980)::text, 9, '0') END,
		       (ARRAY['follow','receiveFollowRequest','followRequestAccepted'])[1 + i % 3]::notification_type_enum,
		       i % 97 <> 0
		FROM (SELECT i, CASE WHEN i % 10 = 0 THEN 1 WHEN i % 25000 = 1 THEN 6 WHEN i < 50000 AND i % 1667 = 2 THEN 7
		                     ELSE 12 + floor(199980 * power(((i * 2654435761) % 1000003) / 1000003.0, 2))::bigint END AS ne
		      FROM generate_series(1::bigint, 5000000::bigint) i) s`);
	await q(`RESET session_replication_role`);
	// The index has been in the schema since migration 1796880000000; start from the previous state.
	await q(`CREATE INDEX "IDX_3c601b70a1066d2c8b517094cb" ON "notification" ("notifieeId")`);
	await q(`DROP INDEX "IDX_notification_notifieeId_id"`);
	await q(`VACUUM (ANALYZE) "user", user_profile, notification`);
	console.timeEnd('load');
	out.push('## notifications per user\n' + JSON.stringify(await q(`SELECT "notifieeId", count(*) FROM notification WHERE "notifieeId" = ANY($1) GROUP BY 1 ORDER BY 1`, [Object.values(users)])) + '\n');
	await q(`SET jit = off`);

	const token = id => `bt${String(Number(id.slice(1))).padStart(3, '0')}`.padEnd(16, '0');
	const call = async (endpoint, params, id) => {
		const response = await fetch(`${f.base}/api/${endpoint}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...params, i: token(id) }) });
		return { status: response.status, body: await response.json() };
	};
	// A cursor in the middle of each user's notifications, for deep paging.
	const middle = {};
	for (const [who, id] of Object.entries(users)) {
		const [row] = await q(`SELECT id FROM notification WHERE "notifieeId" = $1 ORDER BY id OFFSET (SELECT count(*) / 2 FROM notification WHERE "notifieeId" = $1) LIMIT 1`, [id]);
		middle[who] = row.id;
	}
	const cases = Object.entries(users).flatMap(([who, id]) => [
		[`i/notifications (${who})`, { markAsRead: false }, id],
		[`i/notifications untilId middle (${who})`, { markAsRead: false, untilId: middle[who] }, id],
		[`i/notifications following, limit 30 (${who})`, { markAsRead: false, limit: 30, includeTypes: ['follow'] }, id],
	]);
	// i/notifications allows 100 calls a minute per user: 2 warm-up and 7 timed calls, BEFORE and AFTER only.
	const api = async tag => {
		const results = {};
		for (const [label, params, id] of cases) {
			for (let i = 0; i < 2; i++) await call('i/notifications', params, id);
			const times = [];
			let last;
			for (let i = 0; i < 7; i++) { const start = performance.now(); last = await call('i/notifications', params, id); times.push(performance.now() - start); }
			times.sort((a, b) => a - b);
			out.push(`### ${tag} API ${label}: status ${last.status}, median ${times[3].toFixed(1)} ms, min ${times[0].toFixed(1)} ms`);
			results[label] = last;
		}
		return results;
	};
	const before = await api('BEFORE');
	await q(`CREATE INDEX "IDX_notification_notifieeId_id" ON "notification" ("notifieeId", "id")`);
	await q(`ANALYZE notification`);
	// The rate limit window is one minute.
	await new Promise(done => setTimeout(done, 61000));
	const after = await api('AFTER');
	out.push(`\n## responses identical: ${JSON.stringify(before) === JSON.stringify(after)}`);
	out.push('## index size\n' + JSON.stringify(await q(`SELECT relname, pg_size_pretty(pg_relation_size(oid)) FROM pg_class WHERE relname IN ('IDX_notification_notifieeId_id', 'IDX_notification_notifieeId_id_unread', 'notification')`)));
	await writeFile(resolve(f.output, 'explain.md'), out.join('\n') + '\n');
	console.log('done', JSON.stringify(before) === JSON.stringify(after));
} finally {
	await f.stop();
}
