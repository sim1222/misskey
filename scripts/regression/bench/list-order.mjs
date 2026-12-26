// Synthetic benchmark for lists that filter by one column and return the newest rows: i/notifications and
// the drive root (drive/files). Compares the previous index on notification (the migration's down) with the
// current one (up) on the real endpoint, and the previous and current SQL of the drive root, with the
// returned rows, the plans, the index sizes and the cost of writing notifications.
// Usage (maintenance-env only, after node scripts/regression/build.mjs): node scripts/regression/bench/list-order.mjs
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fixture } from '../harness.mjs';
import { notificationListIndex1796880000000 } from '../../../packages/backend/migration/1796880000000-notification-list-index.js';

const f = await fixture({ output: 'bench-list-order' });
const out = [];
const say = line => { out.push(line); console.log(line); };
const q = async (sql, params) => (await f.db.query(sql, params)).rows;
const token = k => `bt${String(k).padStart(3, '0')}`.padEnd(16, '0');
const user = k => 'u' + String(k).padStart(9, '0');
const call = async (endpoint, params, k) => {
	const response = await fetch(`${f.base}/api/${endpoint}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...params, i: token(k) }) });
	return { status: response.status, body: await response.json() };
};
const timed = async (endpoint, params, k) => {
	for (let i = 0; i < 2; i++) await call(endpoint, params, k);
	const times = [];
	let last;
	for (let i = 0; i < 7; i++) { const start = performance.now(); last = await call(endpoint, params, k); times.push(performance.now() - start); }
	assert.equal(last.status, 200, `${endpoint}: ${JSON.stringify(last.body)}`);
	return { rows: last.body, median: times.sort((a, b) => a - b)[3] };
};
const explain = async (sql, params) => {
	const [{ 'QUERY PLAN': [{ Plan: plan, 'Execution Time': ms }] }] = await q(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
	const scans = [];
	const visit = node => { if (/Scan/.test(node['Node Type'])) scans.push(`${node['Node Type']} ${node['Index Name'] ?? node['Relation Name'] ?? ''}`.trim()); node.Plans?.forEach(visit); };
	visit(plan);
	return `${ms.toFixed(2)} ms, ${plan['Shared Hit Blocks'] + plan['Shared Read Blocks']} buffers, ${[...new Set(scans)].join(' + ')}`;
};
const migration = new notificationListIndex1796880000000();
const migrate = direction => migration[direction]({ query: sql => q(sql) });

try {
	console.time('load');
	await q(`SET session_replication_role = replica`);
	await q(`SET maintenance_work_mem = '256MB'`);
	await q(`SET synchronous_commit = off`);
	await q(`INSERT INTO "user" (id, "createdAt", username, "usernameLower", host, token)
		SELECT 'u' || lpad(k::text, 9, '0'), '2020-01-01'::timestamptz + k * interval '1 min', 'bench' || k, 'bench' || k,
		       CASE WHEN k <= 1000 THEN NULL ELSE 'h' || (k % 2000) || '.example' END,
		       CASE WHEN k <= 20 THEN rpad('bt' || lpad(k::text, 3, '0'), 16, '0') END
		FROM generate_series(1, 20000) k`);
	await q(`INSERT INTO user_profile ("userId", "userHost") SELECT id, host FROM "user" WHERE id LIKE 'u%'`);
	// 2M notifications for about 500 recipients.
	await q(`INSERT INTO notification (id, "createdAt", "notifieeId", "notifierId", type, "isRead")
		SELECT 't' || lpad(k::text, 9, '0'), '2021-01-01'::timestamptz + k * interval '30 s',
		       'u' || lpad((CASE WHEN k <= 40 THEN 1 WHEN k BETWEEN 1000 AND 60999 AND k % 4 = 0 THEN 2 WHEN k % 400000 = 77 THEN 3
		                         ELSE 10 + (k * 7919) % 500 END)::text, 9, '0'),
		       'u' || lpad((1000 + (k * 31) % 19000)::text, 9, '0'),
		       (ARRAY['follow', 'receiveFollowRequest', 'followRequestAccepted'])[1 + k % 3]::notification_type_enum, true
		FROM generate_series(1::bigint, 2000000) k`);
	// 1M drive files of about 2,000 owners, 1% in a folder.
	await q(`INSERT INTO drive_folder (id, "createdAt", name, "userId") SELECT 'd' || k, now(), 'd' || k, 'u' || lpad(k::text, 9, '0') FROM generate_series(1, 4) k`);
	await q(`INSERT INTO drive_file (id, "createdAt", "userId", "userHost", md5, name, type, size, "storedInternal", url, "isLink", "folderId")
		SELECT 'f' || lpad(k::text, 9, '0'), '2021-01-01'::timestamptz + k * interval '60 s', 'u' || lpad(o::text, 9, '0'),
		       CASE WHEN o <= 1000 THEN NULL ELSE 'h' || (o % 2000) || '.example' END, md5(k::text), 'n' || k, 'image/png', 1000, false,
		       'https://files.example/' || k, false, CASE WHEN o <= 4 AND k % 100 = 53 THEN 'd' || o END
		FROM (SELECT k, CASE WHEN k <= 12 THEN 1 WHEN k BETWEEN 1000 AND 30999 AND k % 2 = 0 THEN 2 WHEN k % 200000 = 77 THEN 3 WHEN k % 50 = 3 THEN 4
		                     ELSE 1001 + (k * 7919) % 2000 END AS o FROM generate_series(1::bigint, 1000000) k) s`);
	await q(`RESET session_replication_role`);
	await q(`VACUUM (ANALYZE) "user", user_profile, notification, drive_file`);
	await q(`SET jit = off`);
	console.timeEnd('load');

	const cases = [[1, '40'], [2, '15,000'], [3, '5'], [12, '4,000']].flatMap(([k, has]) => [
		[`i/notifications (has ${has})`, { markAsRead: false }, k],
		[`i/notifications includeTypes, limit 30 (has ${has})`, { markAsRead: false, includeTypes: ['follow'], limit: 30 }, k],
	]);
	const measure = async tag => {
		const results = [];
		for (const [label, params, k] of cases) {
			const { rows, median } = await timed('i/notifications', params, k);
			say(`- ${tag} ${label}: ${rows.length} rows, median ${median.toFixed(1)} ms`);
			results.push(rows);
		}
		for (const k of [1, 2, 3, 12]) say(`- ${tag} plan, notification of u${k}: ${await explain(`SELECT * FROM notification WHERE "notifieeId" = $1 ORDER BY id DESC LIMIT 11`, [user(k)])}`);
		const [{ size }] = await q(`SELECT sum(pg_relation_size(indexrelid))::bigint AS size FROM pg_index WHERE indrelid = 'notification'::regclass`);
		say(`- ${tag} indexes of notification: ${(size / 1048576).toFixed(0)} MB; ${await writeCost()}`);
		return JSON.stringify(results);
	};
	// Inserts 20,000 unread notifications and marks them as read, five times, always rolled back.
	const writeCost = async () => {
		const steps = [['insert', `INSERT INTO notification (id, "createdAt", "notifieeId", "notifierId", type, "isRead")
			SELECT 'w' || lpad(k::text, 9, '0'), now(), 'u' || lpad((10 + (k * 7919) % 500)::text, 9, '0'), 'u' || lpad((1000 + k % 19000)::text, 9, '0'), 'follow', false FROM generate_series(1, 20000) k`],
		['mark as read', `UPDATE notification SET "isRead" = true WHERE id >= 'w'`]];
		const cost = steps.map(() => []);
		for (let round = 0; round < 5; round++) {
			await q('BEGIN');
			await q(`SET LOCAL session_replication_role = replica`);
			for (const [index, [, sql]] of steps.entries()) {
				const [{ lsn }] = await q('SELECT pg_current_wal_insert_lsn()::text AS lsn');
				const start = performance.now();
				await q(sql);
				const ms = performance.now() - start;
				cost[index].push([ms, Number((await q('SELECT pg_current_wal_insert_lsn() - $1::pg_lsn AS bytes', [lsn]))[0].bytes)]);
			}
			await q('ROLLBACK');
			await q('VACUUM notification');
		}
		return steps.map(([name], index) => {
			const [ms, wal] = [0, 1].map(part => cost[index].map(run => run[part]).sort((a, b) => a - b)[2]);
			return `${name} 20,000: median ${ms.toFixed(0)} ms, ${(wal / 1048576).toFixed(1)} MB of WAL`;
		}).join('; ');
	};
	await migrate('down');
	await q(`ANALYZE notification`);
	const before = await measure('previous index');
	console.time('migration up');
	await migrate('up');
	console.timeEnd('migration up');
	await q(`ANALYZE notification`);
	const after = await measure('current index');
	say(`- responses identical: ${before === after}`);
	const [{ size }] = await q(`SELECT pg_size_pretty(pg_relation_size('"IDX_notification_notifieeId_id"')) AS size`);
	say(`- size of IDX_notification_notifieeId_id: ${size}`);

	let same = true;
	for (const k of [1, 2, 3, 5, 4]) {
		for (const [page, condition, direction] of [['newest', '', 'DESC'], ['untilId', `AND id < 'f000500000'`, 'DESC'], ['sinceId', `AND id > 'f000020000'`, 'ASC']]) {
			const root = `SELECT * FROM drive_file WHERE "userId" = $1 AND "folderId" IS NULL ${condition} ORDER BY`;
			const previous = `${root} id ${direction} LIMIT 10`;
			const current = `${root} "folderId" ${direction}, id ${direction} LIMIT 10`;
			same &&= JSON.stringify(await q(previous, [user(k)])) === JSON.stringify(await q(current, [user(k)]));
			say(`- drive root of u${k}, ${page}: previous ${await explain(previous, [user(k)])}; current ${await explain(current, [user(k)])}`);
		}
	}
	say(`- drive root rows identical: ${same}`);
	for (const k of [1, 2, 3, 5, 4]) {
		const { rows, median } = await timed('drive/files', {}, k);
		say(`- drive/files (u${k}): ${rows.length} rows, median ${median.toFixed(1)} ms`);
	}
	await writeFile(resolve(f.output, 'list-order.md'), out.join('\n') + '\n');
} finally {
	await f.stop();
}
