import { IsNull } from 'typeorm';
import { loadConfig } from '@/config.js';
import { createPostgreDataSource } from '@/postgre.js';
import { User } from '@/models/entities/User.js';

it('skips missing find filters and reserves IS NULL for explicit IsNull()', async () => {
	const db = createPostgreDataSource(loadConfig());
	await db['buildMetadatas']();
	const query = (host?: string | null | ReturnType<typeof IsNull>) => db.getRepository(User)
		.createQueryBuilder('u').setFindOptions({ where: { username: 'alice', host } as any }).getQueryAndParameters();
	for (const host of [undefined, null]) {
		const [sql, values] = query(host);
		expect(sql.slice(sql.indexOf(' WHERE '))).toBe(' WHERE (("u"."username" = $1))');
		expect(values).toEqual(['alice']);
	}
	expect(query(IsNull())[0]).toContain('"u"."host" IS NULL');
	expect(query('example.test')[1]).toEqual(['alice', 'example.test']);
});
