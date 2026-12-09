// Synthetic benchmark for two hashtag lookups that cannot use an index today:
// - hashtags/users filters with `tag = ANY(user.tags)`; a candidate GIN on user.tags needs `user.tags @> ARRAY[tag]`.
// - hashtags/search filters with `name LIKE 'q%'`; under a non-C collation the unique name index cannot serve it,
//   a candidate `name varchar_pattern_ops` index can.
// Neither endpoint has a total order (ties on the sort key; hashtags/search sorts by a constant), so the
// bodies are compared before and after the indexes, with more matches than the limit.
// Usage (maintenance-env only): node scripts/regression/bench/hashtag-indexes.mjs
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fixture } from '../harness.mjs';

const f = await fixture({ output: 'bench-hashtag-indexes' });
const out = [];
const q = async (sql, params) => (await f.db.query(sql, params)).rows;
const explain = async (label, sql, params) => {
	const rows = await q(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${sql}`, params);
	out.push(`### ${label}\n${rows.map(row => row['QUERY PLAN']).join('\n')}\n`);
};
const call = async (endpoint, params) => {
	const response = await fetch(`${f.base}/api/${endpoint}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params) });
	return { status: response.status, body: await response.json() };
};
const timed = async (run, n = 7) => {
	for (let i = 0; i < 2; i++) await run();
	const times = [];
	let last;
	for (let i = 0; i < n; i++) { const start = performance.now(); last = await run(); times.push(performance.now() - start); }
	return { last, median: times.sort((a, b) => a - b)[Math.floor(n / 2)] };
};

try {
	await q(`SET session_replication_role = replica`);
	await q(`SET maintenance_work_mem = '512MB'`);
	console.time('load');
	// 200k users, 1 in 10 with profile tags; followersCount takes 20 values, so the sort ties a lot.
	await q(`INSERT INTO "user" (id, "createdAt", "updatedAt", username, "usernameLower", host, "followersCount", tags)
		SELECT 'u' || lpad(k::text, 9, '0'), '2020-01-01'::timestamptz + k * interval '1 min', now() - (k % 9) * interval '1 day', 'bench' || k, 'bench' || k,
		       CASE WHEN k <= 20 OR k % 5 = 0 THEN NULL ELSE 'h' || (k % 2000) || '.example' END, k % 20,
		       CASE WHEN k % 10 <> 3 THEN '{}'::varchar[]
		            WHEN k % 100 = 3 THEN ARRAY['popular', 't' || (k % 5000)]::varchar[]
		            WHEN k IN (13, 50013, 150013) THEN ARRAY['rare']::varchar[]
		            ELSE ARRAY['t' || (k % 5000)]::varchar[] END
		FROM generate_series(1, 200000) k`);
	await q(`INSERT INTO user_profile ("userId", "userHost") SELECT id, host FROM "user" WHERE id LIKE 'u%'`);
	await q(`INSERT INTO hashtag (id, name, "mentionedUserIds", "mentionedUsersCount", "mentionedLocalUserIds", "mentionedRemoteUserIds", "attachedUserIds", "attachedLocalUserIds", "attachedRemoteUserIds")
		SELECT 'g' || lpad(k::text, 9, '0'), substr(md5(k::text), 1, 6 + k % 10), '{}', k % 97, '{}', '{}', '{}', '{}', '{}'
		FROM generate_series(1, 300000) k ON CONFLICT DO NOTHING`);
	await q(`RESET session_replication_role`);
	await q(`VACUUM (ANALYZE) "user", user_profile, hashtag`);
	console.timeEnd('load');
	await q(`SET jit = off`);
	out.push('## rows\n' + JSON.stringify(await q(`SELECT (SELECT count(*) FROM "user" WHERE 'popular' = ANY(tags)) popular_users,
		(SELECT count(*) FROM hashtag) hashtags, (SELECT count(*) FROM hashtag WHERE name LIKE 'ab%') ab, (SELECT count(*) FROM hashtag WHERE name LIKE 'a%') a,
		(SELECT datcollate FROM pg_database WHERE datname = current_database()) collation`)) + '\n');

	const sorts = ['+follower', '-follower', '+createdAt', '-createdAt', '+updatedAt', '-updatedAt'];
	const userCases = [
		...sorts.map(sort => ({ tag: 'popular', sort, origin: 'combined', state: 'all', limit: 10 })),
		{ tag: 'popular', sort: '+follower', origin: 'local', state: 'all', limit: 100 },
		{ tag: 'popular', sort: '-follower', origin: 'remote', state: 'alive', limit: 30 },
		{ tag: 'rare', sort: '+follower', origin: 'combined', state: 'all', limit: 10 },
		{ tag: 'nothing', sort: '+follower', origin: 'combined', state: 'all', limit: 10 },
	];
	const searchCases = [{ query: 'ab', limit: 10 }, { query: 'ab', limit: 100, offset: 20 }, { query: 'a', limit: 10 }, { query: 'abc1', limit: 10 }, { query: 'zz', limit: 10 }];
	// The statement hashtags/users sends, with the tag condition swappable. TypeORM selects every user column.
	const sortSql = { '+follower': '"followersCount" DESC', '-follower': '"followersCount" ASC', '+createdAt': '"createdAt" DESC', '-createdAt': '"createdAt" ASC', '+updatedAt': '"updatedAt" DESC', '-updatedAt': '"updatedAt" ASC' };
	const usersSql = (c, cond) => `SELECT "user".* FROM "user" "user" WHERE ${cond}${c.state === 'alive' ? ` AND "user"."updatedAt" > now() - interval '5 days'` : ''}${c.origin === 'local' ? ' AND "user"."host" IS NULL' : c.origin === 'remote' ? ' AND "user"."host" IS NOT NULL' : ''} ORDER BY "user".${sortSql[c.sort]} LIMIT ${c.limit}`;
	const anyCond = `$1 = ANY("user"."tags")`;
	const containsCond = `"user"."tags" @> ARRAY[$1]::varchar[]`;

	const run = async tag => {
		const result = { api: {}, sql: {} };
		for (const c of userCases) {
			const label = `hashtags/users ${JSON.stringify(c)}`;
			const { last, median } = await timed(() => call('hashtags/users', c));
			out.push(`- ${tag} API ${label}: status ${last.status}, ${last.body.length} users, median ${median.toFixed(1)} ms`);
			result.api[label] = last.body.map(user => user.id);
			for (const [name, cond] of [['= ANY', anyCond], ['@>', containsCond]]) {
				const sql = usersSql(c, cond);
				const t = await timed(() => q(sql, [c.tag]));
				out.push(`- ${tag} SQL ${name} ${label}: median ${t.median.toFixed(2)} ms`);
				result.sql[`${name} ${label}`] = t.last.map(row => row.id);
			}
		}
		for (const c of searchCases) {
			const label = `hashtags/search ${JSON.stringify(c)}`;
			const { last, median } = await timed(() => call('hashtags/search', c));
			out.push(`- ${tag} API ${label}: status ${last.status}, ${last.body.length} tags, median ${median.toFixed(1)} ms`);
			result.api[label] = last.body;
		}
		await explain(`${tag} hashtags/users popular +follower, = ANY`, usersSql(userCases[0], anyCond), ['popular']);
		await explain(`${tag} hashtags/users popular +follower, @>`, usersSql(userCases[0], containsCond), ['popular']);
		await explain(`${tag} hashtags/users rare +follower, @>`, usersSql(userCases[8], containsCond), ['rare']);
		// The statement hashtags/search sends: tag.count resolves to count(tag), constant within each id group.
		await explain(`${tag} hashtags/search ab`, `SELECT "tag"."id", "tag"."name" FROM "hashtag" "tag" WHERE "tag"."name" like $1 GROUP BY "tag"."id" ORDER BY "tag"."count" DESC LIMIT 10`, ['ab%']);
		return result;
	};

	const before = await run('BEFORE');
	await q(`CREATE INDEX "bench_user_tags" ON "user" USING gin ("tags")`);
	await q(`CREATE INDEX "bench_hashtag_name_pattern" ON "hashtag" ("name" varchar_pattern_ops)`);
	await q(`ANALYZE "user", hashtag`);
	const after = await run('AFTER');

	const differences = [];
	for (const [key, value] of Object.entries(before.api)) if (JSON.stringify(value) !== JSON.stringify(after.api[key])) differences.push(`API ${key}`);
	// Every candidate statement must return what the current statement returned before the index.
	for (const [key, value] of Object.entries(after.sql)) {
		const reference = before.sql[`= ANY ${key.replace(/^(= ANY|@>) /, '')}`];
		if (JSON.stringify(value) !== JSON.stringify(reference)) differences.push(`AFTER SQL ${key}`);
	}
	for (const [key, value] of Object.entries(before.sql)) {
		const reference = before.sql[`= ANY ${key.replace(/^(= ANY|@>) /, '')}`];
		if (JSON.stringify(value) !== JSON.stringify(reference)) differences.push(`BEFORE SQL ${key}`);
	}
	out.push(`\n## differences\n${differences.length ? differences.join('\n') : 'none'}\n`);
	out.push('## index sizes\n' + JSON.stringify(await q(`SELECT relname, pg_size_pretty(pg_relation_size(oid)) FROM pg_class WHERE relname IN ('bench_user_tags', 'bench_hashtag_name_pattern', 'user', 'hashtag')`)) + '\n');
	await writeFile(resolve(f.output, 'explain.md'), out.join('\n') + '\n');
	console.log('done, differences:', differences.length);
} finally {
	await f.stop();
}
