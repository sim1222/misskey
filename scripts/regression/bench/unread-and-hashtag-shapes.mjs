// Synthetic EXPLAIN benchmark comparing query shapes and candidate indexes for:
// - the antenna unread flag of `i` (findOneBy ... LIMIT 1 over the user's antennas),
// - the unread notification flag when the user mutes someone (COUNT with NOT IN),
// - hashtag lookups: hashtags/users (tag = ANY(user.tags)), hashtags/search (name LIKE 'q%'),
//   and the hashtag timeline (notes/search-by-tag, tag <@ note.tags).
// Each candidate's result is compared with the current statement's result.
// Usage (maintenance-env only): node scripts/regression/bench/unread-and-hashtag-shapes.mjs
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fixture } from '../harness.mjs';

const f = await fixture({ output: 'bench-unread-and-hashtag-shapes' });
const out = [];
const mismatches = [];
const q = async (sql, params) => (await f.db.query(sql, params)).rows;
const explain = async (label, sql, params) => {
	const rows = await q(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${sql}`, params);
	out.push(`### ${label}\n${rows.map(row => row['QUERY PLAN']).join('\n')}\n`);
};
const time = async (sql, params) => {
	for (let i = 0; i < 2; i++) await q(sql, params);
	const times = [];
	for (let i = 0; i < 7; i++) { const start = performance.now(); await q(sql, params); times.push(performance.now() - start); }
	return times.sort((a, b) => a - b)[3];
};
// Runs every shape for every case, records median times, and checks each shape's answer against the first.
const compare = async (title, shapes, cases, answer) => {
	out.push(`## ${title}\n`);
	const table = ['| case | ' + shapes.map(([name]) => name).join(' | ') + ' |', '| --- |' + shapes.map(() => ' --- |').join('')];
	for (const [label, params] of cases) {
		const cells = [];
		let expected;
		for (const [name, sql] of shapes) {
			const value = answer(await q(sql, params));
			if (expected === undefined) expected = value;
			else if (JSON.stringify(value) !== JSON.stringify(expected)) mismatches.push(`${title} / ${label} / ${name}: ${JSON.stringify(value)} != ${JSON.stringify(expected)}`);
			cells.push(`${(await time(sql, params)).toFixed(2)} ms`);
			await explain(`${title} / ${label} / ${name}`, sql, params);
		}
		table.push(`| ${label} | ${cells.join(' | ')} |`);
	}
	out.splice(out.findIndex(s => s === `## ${title}\n`) + 1, 0, table.join('\n') + '\n');
};

try {
	await q(`SET session_replication_role = replica`);
	await q(`SET maintenance_work_mem = '512MB'`);
	console.time('load');
	// 200k users; 20k carry profile tags: 'popular' on 2000, 'rare' on 3, the rest spread over 5000 tags.
	await q(`INSERT INTO "user" (id, "createdAt", "updatedAt", username, "usernameLower", host, "followersCount", tags)
		SELECT 'u' || lpad(k::text, 9, '0'), '2020-01-01'::timestamptz + k * interval '1 min', '2026-01-01'::timestamptz - k * interval '1 min', 'bench' || k, 'bench' || k,
		       CASE WHEN k <= 20 OR k % 5 = 0 THEN NULL ELSE 'h' || (k % 2000) || '.example' END, (k * 7919) % 5000,
		       CASE WHEN k % 10 <> 3 THEN '{}'::varchar[]
		            WHEN k % 100 = 3 THEN ARRAY['popular', 't' || (k % 5000)]::varchar[]
		            WHEN k IN (13, 50013, 150013) THEN ARRAY['rare']::varchar[]
		            ELSE ARRAY['t' || (k % 5000)]::varchar[] END
		FROM generate_series(1, 200000) k`);
	await q(`INSERT INTO user_profile ("userId", "userHost") SELECT id, host FROM "user" WHERE id LIKE 'u%'`);
	// 300k hashtags with md5-like names; prefix 'ab' matches about 1/256 of them.
	await q(`INSERT INTO hashtag (id, name, "mentionedUserIds", "mentionedUsersCount", "mentionedLocalUserIds", "mentionedRemoteUserIds", "attachedUserIds", "attachedLocalUserIds", "attachedRemoteUserIds")
		SELECT 'g' || lpad(k::text, 9, '0'), substr(md5(k::text), 1, 6 + k % 10), '{}', k % 97, '{}', '{}', '{}', '{}', '{}'
		FROM generate_series(1, 300000) k ON CONFLICT DO NOTHING`);
	// 2M notes; 1% tagged 'popular', 40 tagged 'rare' (half of them early), 20% with another tag.
	await q(`INSERT INTO note (id, "createdAt", "userId", "userHost", visibility, text, tags)
		SELECT 'n' || lpad(i::text, 10, '0'), '2021-01-01'::timestamptz + i * interval '15 s',
		       'u' || lpad((21 + (i * 7919) % 199979)::text, 9, '0'), NULL, 'public', 'note ' || i,
		       CASE WHEN i % 100 = 7 THEN ARRAY['popular']::varchar[]
		            WHEN i % 50000 = 11 OR i < 20 THEN ARRAY['rare']::varchar[]
		            WHEN i % 5 = 0 THEN ARRAY['t' || (i % 5000)]::varchar[]
		            ELSE '{}'::varchar[] END
		FROM generate_series(1::bigint, 2000000::bigint) i`);
	// Antennas: u1 has 3 antennas with 500k read rows; u2 has 1 antenna with 300k read rows;
	// u3 has 2 antennas with a 300k unread backlog; u4 has 1 antenna whose single unread row is the oldest.
	// 2000 other antennas hold 1.4M rows, half unread.
	await q(`INSERT INTO antenna (id, "createdAt", "userId", name, src, "withFile", notify, keywords, "excludeKeywords", users, "caseSensitive", "withReplies")
		SELECT id, now(), uid, id, 'all'::antenna_src_enum, false, false, '[["x"]]'::jsonb, '[]'::jsonb, '{}'::varchar[], false, false FROM (VALUES
			('a1x', 'u000000001'), ('a1y', 'u000000001'), ('a1z', 'u000000001'), ('a2x', 'u000000002'),
			('a3x', 'u000000003'), ('a3y', 'u000000003'), ('a4x', 'u000000004')) v(id, uid)
		UNION ALL SELECT 'o' || lpad(k::text, 9, '0'), now(), 'u' || lpad((20 + k)::text, 9, '0'), 'o' || k, 'all', false, false, '[["x"]]', '[]', '{}', false, false
		FROM generate_series(1, 2000) k`);
	await q(`INSERT INTO antenna_note (id, "noteId", "antennaId", read)
		SELECT 'x' || lpad(g::text, 10, '0'), 'n' || lpad(g::text, 10, '0'), a, rd FROM (
			SELECT g, (ARRAY['a1x','a1y','a1z'])[1 + g % 3] AS a, true AS rd FROM generate_series(1, 500000) g
			UNION ALL SELECT 500000 + g, 'a2x', true FROM generate_series(1, 300000) g
			UNION ALL SELECT 800000 + g, (ARRAY['a3x','a3y'])[1 + g % 2], false FROM generate_series(1, 300000) g
			UNION ALL SELECT 1100000 + g, 'a4x', g <> 1 FROM generate_series(1, 50000) g
			UNION ALL SELECT 1200000 + g, 'o' || lpad((1 + g % 2000)::text, 9, '0'), g % 2 = 0 FROM generate_series(1, 1400000) g) s`);
	// Notifications: u5 has 500k all read and mutes 50 users; u6 has 20k with 200 unread only from muted users;
	// u7 has 20k with 200 unread, the newest from a non-muted user. 2M notifications for everyone else, 1% unread.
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
	await q(`VACUUM (ANALYZE) "user", user_profile, hashtag, note, antenna, antenna_note, muting, notification`);
	console.timeEnd('load');
	await q(`SET jit = off`);
	out.push('## rows\n' + JSON.stringify(await q(`SELECT
		(SELECT count(*) FROM antenna_note) antenna_note, (SELECT count(*) FROM antenna_note WHERE NOT read) antenna_unread,
		(SELECT count(*) FROM notification) notification, (SELECT count(*) FROM hashtag) hashtag,
		(SELECT count(*) FROM hashtag WHERE name LIKE 'ab%') hashtag_ab, (SELECT count(*) FROM "user" WHERE 'popular' = ANY(tags)) users_popular,
		(SELECT count(*) FROM note WHERE tags @> '{popular}') notes_popular, (SELECT count(*) FROM note WHERE tags @> '{rare}') notes_rare,
		(SELECT datcollate FROM pg_database WHERE datname = current_database()) collation`)) + '\n');

	const exists = rows => rows.length > 0;
	const ids = rows => rows.map(row => row.id);

	// Antenna unread flag. TypeORM sends IN with one parameter per antenna; a single antenna still uses IN ($1).
	const antennaIn = n => Array.from({ length: n }, (_, i) => `$${i + 1}`).join(', ');
	const antennaCases = [['u1: 3 antennas, all read', ['a1x', 'a1y', 'a1z']], ['u2: 1 antenna, all read', ['a2x']], ['u3: 2 antennas, 300k unread', ['a3x', 'a3y']], ['u4: 1 antenna, oldest row unread', ['a4x']]];
	const antennaShapes = (n, tag) => [
		[`current${tag}`, `SELECT "AntennaNote"."id" FROM "antenna_note" "AntennaNote" WHERE (("AntennaNote"."antennaId" IN (${antennaIn(n)})) AND ("AntennaNote"."read" = false)) LIMIT 1`],
		[`order antennaId${tag}`, `SELECT "AntennaNote"."id" FROM "antenna_note" "AntennaNote" WHERE (("AntennaNote"."antennaId" IN (${antennaIn(n)})) AND ("AntennaNote"."read" = false)) ORDER BY "AntennaNote"."antennaId" ASC LIMIT 1`],
		[`order antennaId, id${tag}`, `SELECT "AntennaNote"."id" FROM "antenna_note" "AntennaNote" WHERE (("AntennaNote"."antennaId" IN (${antennaIn(n)})) AND ("AntennaNote"."read" = false)) ORDER BY "AntennaNote"."antennaId" ASC, "AntennaNote"."id" ASC LIMIT 1`],
	];
	const antennaRound = async tag => {
		for (const n of [1, 2, 3]) {
			const cases = antennaCases.filter(([, list]) => list.length === n);
			await compare(`antenna unread, ${n} antenna(s)${tag}`, antennaShapes(n, ''), cases, exists);
		}
	};
	await antennaRound(' — existing indexes');
	await q(`CREATE INDEX "bench_antenna_note_antennaId_unread" ON antenna_note ("antennaId") WHERE read = false`);
	await q(`ANALYZE antenna_note`);
	await antennaRound(' — partial (antennaId)');
	await q(`DROP INDEX "bench_antenna_note_antennaId_unread"`);
	await q(`CREATE INDEX "bench_antenna_note_antennaId_id_unread" ON antenna_note ("antennaId", id) WHERE read = false`);
	await q(`ANALYZE antenna_note`);
	await antennaRound(' — partial (antennaId, id)');
	out.push('## antenna index size\n' + JSON.stringify(await q(`SELECT pg_size_pretty(pg_relation_size('"bench_antenna_note_antennaId_id_unread"')) idx, pg_size_pretty(pg_relation_size('antenna_note')) tbl`)) + '\n');

	// Unread notification flag with mutes. TypeORM expands Not(In(mutes)) to one parameter per muted user.
	const mutes = (await q(`SELECT array_agg("muteeId" ORDER BY "muteeId") AS a FROM muting WHERE "muterId" = 'u000000005'`))[0].a;
	const muteList = mutes.map((_, i) => `$${i + 2}`).join(', ');
	const where = `(("Notification"."notifieeId" = $1) AND (NOT("Notification"."notifierId" IN (${muteList}))) AND ("Notification"."isRead" = false))`;
	const notificationShapes = [
		['current COUNT', `SELECT COUNT(DISTINCT("Notification"."id")) AS "cnt" FROM "notification" "Notification" WHERE ${where}`],
		['LIMIT 1', `SELECT "Notification"."id" FROM "notification" "Notification" WHERE ${where} LIMIT 1`],
		['ORDER BY id DESC LIMIT 1', `SELECT "Notification"."id" FROM "notification" "Notification" WHERE ${where} ORDER BY "Notification"."id" DESC LIMIT 1`],
	];
	const notificationCases = [['u5: 500k all read', 'u000000005'], ['u6: unread only from muted', 'u000000006'], ['u7: unread from others', 'u000000007'], ['typical user', 'u000000100']]
		.map(([label, id]) => [label, [id, ...mutes]]);
	await compare('unread notification with mutes', notificationShapes, notificationCases, rows => ('cnt' in (rows[0] ?? {}) ? Number(rows[0].cnt) > 0 : rows.length > 0));

	// hashtags/users: the query as TypeORM sends it for sort '+follower', origin 'local', limit 10, and a candidate.
	const usersByTag = cond => `SELECT "user"."id" FROM "user" "user" WHERE ${cond} AND "user"."host" IS NULL ORDER BY "user"."followersCount" DESC, "user"."id" ASC LIMIT 10`;
	const tagCases = [['popular (2000 users)', ['popular']], ['rare (3 users)', ['rare']], ['absent', ['nothing']]];
	const userShapes = [['current = ANY', usersByTag(`$1 = ANY("user"."tags")`)], ['@> ARRAY', usersByTag(`"user"."tags" @> ARRAY[$1]::varchar[]`)]];
	await compare('hashtags/users — existing indexes', userShapes, tagCases, ids);
	await q(`CREATE INDEX "bench_user_tags_gin" ON "user" USING gin (tags)`);
	await q(`ANALYZE "user"`);
	await compare('hashtags/users — GIN on user.tags', userShapes, tagCases, ids);
	out.push('## user GIN size\n' + JSON.stringify(await q(`SELECT pg_size_pretty(pg_relation_size('bench_user_tags_gin')) idx, pg_size_pretty(pg_relation_size('"user"')) tbl`)) + '\n');

	// hashtags/search: prefix LIKE. The count() ordering of the real endpoint is left out; only the scan matters here.
	const searchSql = `SELECT "tag"."id" FROM "hashtag" "tag" WHERE "tag"."name" like $1 ORDER BY "tag"."id"`;
	const prefixCases = [['ab%', ['ab%']], ['abc1%', ['abc1%']], ['zz%', ['zz%']]];
	await compare('hashtags/search — existing indexes', [['LIKE', searchSql]], prefixCases, ids);
	await q(`CREATE INDEX "bench_hashtag_name_pattern" ON hashtag (name varchar_pattern_ops)`);
	await q(`ANALYZE hashtag`);
	await compare('hashtags/search — varchar_pattern_ops', [['LIKE', searchSql]], prefixCases, ids);

	// notes/search-by-tag core: newest notes with the tag.
	const byTag = `SELECT "note"."id" FROM "note" "note" WHERE $1 <@ "note"."tags" ORDER BY "note"."id" DESC LIMIT 10`;
	await compare('notes/search-by-tag core', [['<@', byTag]], [['popular', [['popular']]], ['rare', [['rare']]], ['absent', [['nothing']]]], ids);

	out.push(`## mismatches\n${mismatches.length === 0 ? 'none' : mismatches.join('\n')}\n`);
	await writeFile(resolve(f.output, 'explain.md'), out.join('\n') + '\n');
	console.log('done, mismatches:', mismatches.length);
} finally {
	await f.stop();
}
