// Synthetic EXPLAIN benchmark for IDX_user_suspended_id and IDX_notification_notifieeId_id_unread.
// Loads 200k users and 5M notifications into a fresh fixture, drops the two indexes, and
// compares plans, timings and results before and after recreating them.
// Usage (maintenance-env only): node scripts/regression/bench/notification-indexes.mjs
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fixture } from '../harness.mjs';

const f = await fixture({ output: 'bench-notification-indexes' });
const out = [];
const q = async (sql, params) => (await f.db.query(sql, params)).rows;
const explain = async (label, sql, params) => {
	const rows = await q(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING ON) ${sql}`, params);
	const plan = rows.map(r => r['QUERY PLAN']).join('\n');
	out.push(`### ${label}\n${plan}\n`);
	return plan;
};
try {
	await q(`DROP INDEX "IDX_user_suspended_id"`);
	await q(`DROP INDEX "IDX_notification_notifieeId_id_unread"`);
	await q(`SET session_replication_role = replica`);
	await q(`SET maintenance_work_mem = '512MB'`);
	console.time('load');
	await q(`INSERT INTO "user" (id, "createdAt", username, "usernameLower", host, "isSuspended")
		SELECT 'u' || lpad(k::text, 9, '0'), '2020-01-01'::timestamptz + k * interval '1 min', 'bench' || k, 'bench' || k,
		       CASE WHEN k <= 10 OR k % 5 = 0 THEN NULL ELSE 'h' || (k % 2000) || '.example' END, k > 10 AND k % 1000 = 0
		FROM generate_series(1, 200000) k`);
	await q(`INSERT INTO user_profile ("userId", "userHost") SELECT id, host FROM "user" WHERE id LIKE 'u%'`);
	await q(`INSERT INTO muting (id, "createdAt", "muterId", "muteeId") SELECT 'm' || lpad(j::text, 9, '0'), now(), 'u000000010', 'u' || lpad((400 + j)::text, 9, '0') FROM generate_series(0, 49) j`);
	await q(`INSERT INTO notification (id, "createdAt", "notifieeId", "notifierId", type, "isRead")
		SELECT 'n' || lpad(i::text, 10, '0'), '2021-01-01'::timestamptz + i * interval '6 s',
		       'u' || lpad(ne::text, 9, '0'),
		       CASE WHEN i % 50 = 0 THEN NULL ELSE 'u' || lpad((11 + (i * 7919) % 199990)::text, 9, '0') END,
		       -- Note-free types, so the API can pack every notification.
		       (ARRAY['follow','receiveFollowRequest','followRequestAccepted'])[1 + i % 3]::notification_type_enum,
		       CASE WHEN ne = 4 THEN true ELSE i % 97 <> 0 END
		FROM (SELECT i, CASE WHEN i % 10 = 0 THEN 1 WHEN i % 10 = 5 THEN 4 WHEN i % 250 = 3 THEN 10
		                     ELSE 11 + floor(199990 * power(((i * 2654435761) % 1000003) / 1000003.0, 2))::bigint END AS ne
		      FROM generate_series(1::bigint, 5000000::bigint) i) s`);
	await q(`RESET session_replication_role`);
	await q(`VACUUM (ANALYZE) "user", user_profile, muting, notification`);
	console.timeEnd('load');
	out.push('## sizes\n' + JSON.stringify(await q(`SELECT (SELECT count(*) FROM "user") users, (SELECT count(*) FROM notification) ntf,
		(SELECT count(*) FROM notification WHERE "notifieeId"='u000000001') heavy, (SELECT count(*) FROM notification WHERE "notifieeId"='u000000001' AND NOT "isRead") heavy_unread,
		(SELECT count(*) FROM notification WHERE "notifieeId"='u000000004') allread, (SELECT count(*) FROM notification WHERE "notifieeId"='u000000010') viewer`)) + '\n');
	await q(`SET jit = off`);
	const mutes = (await q(`SELECT array_agg("muteeId") AS a FROM muting WHERE "muterId"='u000000010'`))[0].a;
	const susp = `SELECT "users"."id" FROM "user" "users" WHERE "users"."isSuspended" = TRUE`;
	const showSusp = `SELECT "user"."id" FROM "user" "user" WHERE "user"."isSuspended" = TRUE ORDER BY "user"."id" ASC LIMIT 10`;
	// TypeORM expands Not(In(mutes)) into one parameter per muted user.
	const muteList = mutes.map((_, index) => `$${index + 2}`).join(', ');
	const unreadCountSql = `SELECT COUNT(DISTINCT("Notification"."id")) AS "cnt" FROM "notification" "Notification" WHERE (("Notification"."notifieeId" = $1) AND (NOT("Notification"."notifierId" IN (${muteList}))) AND ("Notification"."isRead" = $${mutes.length + 2}))`;
	const unreadCountNoMute = `SELECT COUNT(DISTINCT("Notification"."id")) AS "cnt" FROM "notification" "Notification" WHERE (("Notification"."notifieeId" = $1) AND ("Notification"."isRead" = $2))`;
	const listCore = `SELECT "notification"."id" FROM "notification" "notification" LEFT JOIN "user" "notifier" ON "notifier"."id" = "notification"."notifierId"
		WHERE "notification"."notifieeId" = $1
		AND ("notification"."notifierId" NOT IN (SELECT "muting"."muteeId" FROM "muting" "muting" WHERE "muting"."muterId" = $1) OR "notification"."notifierId" IS NULL)
		AND ("notifier"."host" IS NULL OR NOT (( SELECT "user_profile"."mutedInstances" FROM "user_profile" "user_profile" WHERE "user_profile"."userId" = $1 )::jsonb ? "notifier"."host"))
		AND ("notification"."notifierId" NOT IN (${susp}) OR "notification"."notifierId" IS NULL)
		ORDER BY "notification"."id" DESC LIMIT 10`;
	const listUnread = listCore.replace('ORDER BY', 'AND "notification"."isRead" = false ORDER BY');
	// End-to-end: the real endpoints, so the SQL is exactly what the application sends.
	const tokens = { heavy: 'u000000001', allRead: 'u000000004', viewer: 'u000000010', admin: 'u000000005' };
	const token = who => `bt${who}`.padEnd(16, '0');
	for (const [who, id] of Object.entries(tokens)) await q(`UPDATE "user" SET token = $1 WHERE id = $2`, [token(who), id]);
	await q(`UPDATE "user" SET "isAdmin" = true WHERE id = 'u000000005'`);
	const calls = [
		...['heavy', 'allRead', 'viewer'].flatMap(who => [[`i (${who})`, 'i', {}, who], [`i/notifications (${who})`, 'i/notifications', { markAsRead: false }, who], [`i/notifications unreadOnly (${who})`, 'i/notifications', { markAsRead: false, unreadOnly: true }, who]]),
		['admin/show-users state=suspended', 'admin/show-users', { state: 'suspended', origin: 'combined', limit: 10 }, 'admin'],
	];
	const call = async (endpoint, params, who) => {
		const response = await fetch(`${f.base}/api/${endpoint}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...params, i: token(who) }) });
		return { status: response.status, body: await response.json() };
	};
	const api = async tag => {
		const results = {};
		for (const [label, endpoint, params, who] of calls) {
			// i/notifications allows 100 calls a minute per user: 2 warm-up and 9 timed calls, BEFORE and AFTER only.
			for (let i = 0; i < 2; i++) await call(endpoint, params, who);
			const times = [];
			let last;
			for (let i = 0; i < 9; i++) { const start = performance.now(); last = await call(endpoint, params, who); times.push(performance.now() - start); }
			times.sort((a, b) => a - b);
			out.push(`### ${tag} API ${label}: status ${last.status}, median ${times[4].toFixed(1)} ms, min ${times[0].toFixed(1)} ms\n`);
			results[label] = { status: last.status, body: label.startsWith('i (') ? { hasUnreadNotification: last.body.hasUnreadNotification } : last.body };
		}
		return results;
	};
	// One client: queries must not overlap.
	const sequential = async read => { const values = []; for (const id of ['u000000001', 'u000000004', 'u000000010']) values.push(await read(id)); return values; };
	const run = async tag => {
		await explain(`${tag} R1 suspended subquery`, susp);
		await explain(`${tag} R1 admin/show-users state=suspended`, showSusp);
		for (const [who, id] of [['heavy', 'u000000001'], ['all-read', 'u000000004'], ['viewer', 'u000000010']]) {
			await explain(`${tag} R2 unread count with mutes (${who})`, unreadCountSql, [id, ...mutes, false]);
			await explain(`${tag} R2 unread count no mutes (${who})`, unreadCountNoMute, [id, false]);
			await explain(`${tag} i/notifications core, simplified (${who})`, listCore, [id]);
			await explain(`${tag} i/notifications unreadOnly core, simplified (${who})`, listUnread, [id]);
		}
		return {
			susp: (await q(susp)).map(r => r.id).sort(),
			counts: await sequential(async id => [(await q(unreadCountSql, [id, ...mutes, false]))[0].cnt, (await q(unreadCountNoMute, [id, false]))[0].cnt]),
			lists: await sequential(async id => (await q(listCore, [id])).map(r => r.id)),
			unreadLists: await sequential(async id => (await q(listUnread, [id])).map(r => r.id)),
			showSusp: (await q(showSusp)).map(r => r.id),
			api: ['BEFORE', 'AFTER'].includes(tag) ? await api(tag) : null,
		};
	};
	for (let i = 0; i < 2; i++) await run('warmup');
	out.length = 1;
	const before = await run('BEFORE');
	await q(`CREATE INDEX "IDX_user_suspended_id" ON "user" ("id") WHERE "isSuspended" = true`);
	await q(`CREATE INDEX "IDX_notification_notifieeId_id_unread" ON "notification" ("notifieeId", "id") WHERE "isRead" = false`);
	await q(`ANALYZE "user", notification`);
	await run('warmup2');
	out.splice(out.findIndex(s => s.startsWith('### warmup2')));
	const after = await run('AFTER');
	out.push(`## results identical: ${JSON.stringify(before) === JSON.stringify(after)}\n`);
	out.push('## index sizes\n' + JSON.stringify(await q(`SELECT relname, pg_size_pretty(pg_relation_size(oid)) FROM pg_class WHERE relname IN ('IDX_user_suspended_id','IDX_notification_notifieeId_id_unread','notification')`)) + '\n');
	await writeFile(resolve(f.output, 'explain.md'), out.join('\n'));
	console.log('done', JSON.stringify(before) === JSON.stringify(after));
} finally {
	await f.stop();
}
