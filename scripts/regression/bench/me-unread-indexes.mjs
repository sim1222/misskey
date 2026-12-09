// Synthetic benchmark for two candidate partial indexes behind the unread flags of `i`
// (every page load): antenna_note ("antennaId") WHERE NOT read, and
// messaging_message ("recipientId") WHERE NOT "isRead". Compares the real `i` endpoint
// (status, unread flags, time) before and after the indexes.
// Usage (maintenance-env only): node scripts/regression/bench/me-unread-indexes.mjs
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fixture } from '../harness.mjs';

const f = await fixture({ output: 'bench-me-unread-indexes' });
const out = [];
const q = async (sql, params) => (await f.db.query(sql, params)).rows;
// antennas: 3 antennas with 500k read rows; messages: 100k received messages, all read; light: little of either.
const users = { antennas: 'u000000001', messages: 'u000000003', light: 'u000000010' };
const token = id => `bt${id.slice(-3)}`.padEnd(16, '0');
const call = async (endpoint, params, id) => {
	const response = await fetch(`${f.base}/api/${endpoint}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...params, i: token(id) }) });
	return { status: response.status, body: await response.json() };
};
try {
	// The migrations create the messaging index; measure without it first.
	await q(`DROP INDEX "IDX_messaging_message_recipientId_unread"`);
	await q(`SET session_replication_role = replica`);
	await q(`SET maintenance_work_mem = '512MB'`);
	console.time('load');
	await q(`INSERT INTO "user" (id, "createdAt", username, "usernameLower", host, token)
		SELECT 'u' || lpad(k::text, 9, '0'), '2020-01-01'::timestamptz + k * interval '1 min', 'bench' || k, 'bench' || k,
		       CASE WHEN k <= 20 OR k % 5 = 0 THEN NULL ELSE 'h' || (k % 2000) || '.example' END,
		       CASE WHEN k <= 20 THEN rpad('bt' || lpad(k::text, 3, '0'), 16, '0') END
		FROM generate_series(1, 200000) k`);
	await q(`INSERT INTO user_profile ("userId", "userHost") SELECT id, host FROM "user" WHERE id LIKE 'u%'`);
	await q(`RESET session_replication_role`);
	// The application keeps antennas in memory and learns about new ones through events, so the measured users' antennas go through the API.
	const antennaParams = { src: 'all', keywords: [['bench']], excludeKeywords: [], users: [], caseSensitive: false, withReplies: false, withFile: false, notify: false };
	const mine = { antennas: [], light: [] };
	for (const [who, count] of [['antennas', 3], ['light', 1]]) {
		for (let i = 0; i < count; i++) mine[who].push((await call('antennas/create', { name: `bench ${who} ${i}`, ...antennaParams }, users[who])).body.id);
	}
	await f.idle();
	await q(`SET session_replication_role = replica`);
	await q(`INSERT INTO antenna (id, "createdAt", "userId", name, src, "withFile", notify, keywords, "excludeKeywords", users, "caseSensitive", "withReplies")
		SELECT 'a' || lpad(k::text, 9, '0'), now(), 'u' || lpad((20 + k)::text, 9, '0'), 'ant' || k, 'all', false, false, '[["x"]]', '[]', '{}', false, false
		FROM generate_series(1, 2000) k`);
	// Other users' antennas accumulate unread rows (half of 1.4M); the measured user's are all read.
	await q(`INSERT INTO antenna_note (id, "noteId", "antennaId", read)
		SELECT 'x' || lpad(g::text, 10, '0'), 'n' || lpad(g::text, 10, '0'), a, rd FROM (
			SELECT g, ($1::varchar[])[1 + g % 3] AS a, true AS rd FROM generate_series(1, 500000) g
			UNION ALL SELECT 500000 + g, $2::varchar, g % 50 <> 0 FROM generate_series(1, 2000) g
			UNION ALL SELECT 600000 + g, 'a' || lpad((1 + g % 2000)::text, 9, '0'), g % 2 = 0 FROM generate_series(1, 1400000) g) s`, [mine.antennas, mine.light[0]]);
	await q(`INSERT INTO messaging_message (id, "createdAt", "userId", "recipientId", text, "isRead")
		SELECT 'm' || lpad(g::text, 10, '0'), '2021-01-01'::timestamptz + g * interval '10 s',
		       'u' || lpad((21 + (g * 7919) % 199979)::text, 9, '0'),
		       CASE WHEN g % 20 < 2 THEN 'u000000003' WHEN g % 1000 = 7 THEN 'u000000010' ELSE 'u' || lpad((21 + (g * 104729) % 199979)::text, 9, '0') END,
		       'message ' || g,
		       CASE WHEN g % 20 < 2 THEN true ELSE g % 10 <> 0 END
		FROM generate_series(1::bigint, 1000000::bigint) g`);
	await q(`RESET session_replication_role`);
	await q(`VACUUM (ANALYZE) "user", user_profile, antenna, antenna_note, messaging_message`);
	console.timeEnd('load');
	out.push('## rows\n' + JSON.stringify(await q(`SELECT
		(SELECT count(*) FROM antenna_note WHERE "antennaId" = ANY($1)) AS antennas_user_rows,
		(SELECT count(*) FROM antenna_note WHERE NOT read) AS antenna_unread_total,
		(SELECT count(*) FROM messaging_message WHERE "recipientId" = 'u000000003') AS messages_user_received,
		(SELECT count(*) FROM messaging_message WHERE NOT "isRead") AS messages_unread_total`, [mine.antennas])) + '\n');

	const explain = async (tag, label, sql, params) => {
		const rows = await q(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${sql}`, params);
		out.push(`### ${tag} ${label}\n${rows.map(row => row['QUERY PLAN']).join('\n')}\n`);
	};
	// The statements TypeORM sends for the two flags (findOneBy with In(), count() with take dropped).
	const antennaSql = `SELECT "AntennaNote"."id" FROM "antenna_note" "AntennaNote" WHERE (("AntennaNote"."antennaId" IN ($1, $2, $3)) AND ("AntennaNote"."read" = $4)) LIMIT 1`;
	const messageSql = `SELECT COUNT(DISTINCT("MessagingMessage"."id")) AS "cnt" FROM "messaging_message" "MessagingMessage" WHERE (("MessagingMessage"."recipientId" = $1) AND ("MessagingMessage"."isRead" = $2))`;
	const plans = async tag => {
		await explain(tag, 'antenna unread (antennas)', antennaSql, [...mine.antennas, false]);
		await explain(tag, 'messaging unread (messages)', messageSql, [users.messages, false]);
	};
	const api = async tag => {
		await plans(tag);
		const results = {};
		for (const [who, id] of Object.entries(users)) {
			for (let i = 0; i < 3; i++) await call('i', {}, id);
			const times = [];
			let last;
			for (let i = 0; i < 11; i++) { const start = performance.now(); last = await call('i', {}, id); times.push(performance.now() - start); }
			times.sort((a, b) => a - b);
			out.push(`### ${tag} API i (${who}): status ${last.status}, median ${times[5].toFixed(1)} ms, min ${times[0].toFixed(1)} ms`);
			results[who] = { status: last.status, flags: Object.fromEntries(Object.entries(last.body).filter(([key]) => key.startsWith('hasUnread') || key === 'hasPendingReceivedFollowRequest')) };
		}
		return results;
	};
	const before = await api('BEFORE');
	await q(`CREATE INDEX "IDX_antenna_note_antennaId_unread" ON "antenna_note" ("antennaId") WHERE "read" = false`);
	await q(`CREATE INDEX "IDX_messaging_message_recipientId_unread" ON "messaging_message" ("recipientId") WHERE "isRead" = false AND "recipientId" IS NOT NULL`);
	await q(`ANALYZE antenna_note, messaging_message`);
	const after = await api('AFTER');
	out.push(`\n## flags: ${JSON.stringify(after)}`);
	out.push(`## responses identical: ${JSON.stringify(before) === JSON.stringify(after)}`);
	out.push('## index size\n' + JSON.stringify(await q(`SELECT relname, pg_size_pretty(pg_relation_size(oid)) FROM pg_class WHERE relname IN ('IDX_antenna_note_antennaId_unread', 'IDX_messaging_message_recipientId_unread', 'antenna_note', 'messaging_message')`)));
	await writeFile(resolve(f.output, 'explain.md'), out.join('\n') + '\n');
	console.log('done', JSON.stringify(before) === JSON.stringify(after));
} finally {
	await f.stop();
}
