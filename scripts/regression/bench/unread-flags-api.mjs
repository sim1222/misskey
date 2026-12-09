// Times the real unread flags after the rewrite (AntennaService.hasUnreadNote and the ordered unread
// notification lookup): `i`, antennas/list and antennas/show, on the data of unread-and-hashtag-shapes.mjs.
// Usage (maintenance-env only, after node scripts/regression/build.mjs): node scripts/regression/bench/unread-flags-api.mjs
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fixture } from '../harness.mjs';

const f = await fixture({ output: 'bench-unread-flags-api' });
const out = [];
const q = async (sql, params) => (await f.db.query(sql, params)).rows;
const token = k => `bt${String(k).padStart(3, '0')}`.padEnd(16, '0');
const call = async (endpoint, params, k) => {
	const response = await fetch(`${f.base}/api/${endpoint}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...params, i: token(k) }) });
	return { status: response.status, body: await response.json() };
};
try {
	await q(`SET session_replication_role = replica`);
	await q(`SET maintenance_work_mem = '512MB'`);
	console.time('load');
	await q(`INSERT INTO "user" (id, "createdAt", username, "usernameLower", host, token)
		SELECT 'u' || lpad(k::text, 9, '0'), '2020-01-01'::timestamptz + k * interval '1 min', 'bench' || k, 'bench' || k,
		       CASE WHEN k <= 20 OR k % 5 = 0 THEN NULL ELSE 'h' || (k % 2000) || '.example' END,
		       CASE WHEN k <= 20 THEN rpad('bt' || lpad(k::text, 3, '0'), 16, '0') END
		FROM generate_series(1, 200000) k`);
	await q(`INSERT INTO user_profile ("userId", "userHost") SELECT id, host FROM "user" WHERE id LIKE 'u%'`);
	await q(`INSERT INTO muting (id, "createdAt", "muterId", "muteeId")
		SELECT 'm' || who || lpad(j::text, 6, '0'), now(), 'u00000000' || who, 'u' || lpad((400 + j)::text, 9, '0')
		FROM generate_series(0, 49) j, (VALUES (5), (6), (7)) w(who)`);
	await q(`INSERT INTO notification (id, "createdAt", "notifieeId", "notifierId", type, "isRead")
		SELECT 'f' || lpad(i::text, 10, '0'), '2021-01-01'::timestamptz + i * interval '6 s', ne,
		       CASE WHEN i % 50 = 0 THEN NULL WHEN ne = 'u000000006' AND i % 100 = 1 THEN 'u' || lpad((400 + i % 50)::text, 9, '0')
		            ELSE 'u' || lpad((1000 + (i * 7919) % 190000)::text, 9, '0') END,
		       'follow', CASE WHEN ne = 'u000000005' THEN true WHEN ne IN ('u000000006', 'u000000007') THEN i % 100 <> 1 ELSE i % 97 <> 0 END
		FROM (SELECT i, CASE WHEN i <= 500000 THEN 'u000000005' WHEN i <= 520000 THEN 'u000000006' WHEN i <= 540000 THEN 'u000000007'
		                     ELSE 'u' || lpad((21 + (i * 104729) % 199979)::text, 9, '0') END AS ne
		      FROM generate_series(1::bigint, 2540000::bigint) i) s`);
	await q(`RESET session_replication_role`);
	// The application keeps antennas in memory and learns about new ones through events, so measured antennas go through the API.
	const antennaParams = { src: 'all', keywords: [['bench']], excludeKeywords: [], users: [], caseSensitive: false, withReplies: false, withFile: false, notify: true };
	const mine = {};
	for (const [k, count] of [[1, 3], [2, 1], [3, 2], [4, 1]]) {
		mine[k] = [];
		for (let i = 0; i < count; i++) mine[k].push((await call('antennas/create', { name: `bench ${k} ${i}`, ...antennaParams }, k)).body.id);
	}
	await f.idle();
	await q(`SET session_replication_role = replica`);
	await q(`INSERT INTO antenna (id, "createdAt", "userId", name, src, "withFile", notify, keywords, "excludeKeywords", users, "caseSensitive", "withReplies")
		SELECT 'o' || lpad(k::text, 9, '0'), now(), 'u' || lpad((20 + k)::text, 9, '0'), 'o' || k, 'all', false, false, '[["x"]]', '[]', '{}', false, false
		FROM generate_series(1, 2000) k`);
	// u1: 3 antennas, 500k read rows; u2: 1 antenna, 300k read; u3: 2 antennas, 300k unread; u4: 1 antenna whose oldest row is unread.
	await q(`INSERT INTO antenna_note (id, "noteId", "antennaId", read)
		SELECT 'x' || lpad(g::text, 10, '0'), 'n' || lpad(g::text, 10, '0'), a, rd FROM (
			SELECT g, ($1::varchar[])[1 + g % 3] AS a, true AS rd FROM generate_series(1, 500000) g
			UNION ALL SELECT 500000 + g, $2::varchar, true FROM generate_series(1, 300000) g
			UNION ALL SELECT 800000 + g, ($3::varchar[])[1 + g % 2], false FROM generate_series(1, 300000) g
			UNION ALL SELECT 1100000 + g, $4::varchar, g <> 1 FROM generate_series(1, 50000) g
			UNION ALL SELECT 1200000 + g, 'o' || lpad((1 + g % 2000)::text, 9, '0'), g % 2 = 0 FROM generate_series(1, 1400000) g) s`, [mine[1], mine[2][0], mine[3], mine[4][0]]);
	await q(`RESET session_replication_role`);
	await q(`VACUUM (ANALYZE) "user", user_profile, antenna, antenna_note, muting, notification`);
	console.timeEnd('load');

	const flags = body => Object.fromEntries(Object.entries(body).filter(([key]) => key.startsWith('hasUnread')));
	const cases = [
		...[1, 2, 3, 4, 5, 6, 7, 10].map(k => [`i (u${k})`, 'i', {}, k, flags]),
		['antennas/list (u1)', 'antennas/list', {}, 1, body => body.map(a => a.hasUnreadNote)],
		['antennas/show (u2)', 'antennas/show', { antennaId: mine[2][0] }, 2, body => body.hasUnreadNote],
		['antennas/show (u4)', 'antennas/show', { antennaId: mine[4][0] }, 4, body => body.hasUnreadNote],
	];
	for (const [label, endpoint, params, k, pick] of cases) {
		for (let i = 0; i < 3; i++) await call(endpoint, params, k);
		const times = [];
		let last;
		for (let i = 0; i < 11; i++) { const start = performance.now(); last = await call(endpoint, params, k); times.push(performance.now() - start); }
		times.sort((a, b) => a - b);
		out.push(`- ${label}: status ${last.status}, median ${times[5].toFixed(1)} ms, min ${times[0].toFixed(1)} ms, ${JSON.stringify(pick(last.body))}`);
	}
	await writeFile(resolve(f.output, 'api.md'), out.join('\n') + '\n');
	console.log(out.join('\n'));
} finally {
	await f.stop();
}
