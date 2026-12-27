import { Brackets, DataSource } from 'typeorm';
import { loadConfig } from '@/config.js';
import { NoteCandidates } from '@/misc/note-candidates.js';
import { Note } from '@/models/index.js';
import { entities } from '@/postgre.js';

describe('NoteCandidates', () => {
	const config = loadConfig();
	let db: DataSource;
	let reads = 0;
	const upTo = (id: string) => new Brackets(qb => { qb.where('note.id <= :id', { id }); });
	const create = (options: Partial<ConstructorParameters<typeof NoteCandidates>[1]> = {}) => new NoteCandidates(db.getRepository(Note), { limit: 2, rememberFor: 1000 * 60, ...options });
	const readsOf = async (action: () => Promise<unknown>) => {
		reads = 0;
		await action();
		return reads;
	};

	beforeAll(async () => {
		db = new DataSource({
			type: 'postgres',
			host: config.db.host,
			port: config.db.port,
			username: config.db.user,
			password: config.db.pass,
			database: config.db.db,
			synchronize: true,
			dropSchema: true,
			entities,
			// One connection, so that a setting applies to every statement.
			extra: { max: 1 },
		});
		await db.initialize();
		await db.query(`INSERT INTO "user" (id, "createdAt", username, "usernameLower") VALUES ('author', now(), 'author', 'author')`);
		await db.query(`INSERT INTO note (id, "createdAt", "userId", visibility) SELECT id, now(), 'author', 'public' FROM unnest(ARRAY['1', '2', '3']) id`);
		db.setOptions({ logging: ['query'], logger: { logQuery: () => { reads++; }, logQueryError() {}, logQuerySlow() {}, logSchemaBuild() {}, logMigration() {}, log() {} } });
	});

	afterAll(async () => {
		await db.destroy();
	});

	test('finds all ids up to the limit', async () => {
		const candidates = create();
		expect(await candidates.find('none', upTo('0'))).toEqual([]);
		expect((await candidates.find('two', upTo('2')))!.sort()).toEqual(['1', '2']);
		expect(await candidates.find('three', upTo('3'))).toBeNull();
	});

	test('reads again below the limit, but not for a remembered key', async () => {
		const candidates = create();
		for (const expected of [1, 1]) expect(await readsOf(() => candidates.find('two', upTo('2')))).toBe(expected);
		for (const expected of [1, 0]) expect(await readsOf(() => candidates.find('three', upTo('3')))).toBe(expected);
		expect(await readsOf(() => candidates.find('two', upTo('2')))).toBe(1);
	});

	test('reads again when the memory has expired', async () => {
		const candidates = create({ rememberFor: -1 });
		for (const expected of [1, 1]) expect(await readsOf(() => candidates.find('three', upTo('3')))).toBe(expected);
	});

	test('remembers a limited number of keys and drops the oldest', async () => {
		const candidates = create({ maxRemembered: 2 });
		for (const key of ['a', 'b', 'c']) await candidates.find(key, upTo('3'));
		for (const [key, expected] of [['b', 0], ['c', 0], ['a', 1], ['c', 0], ['b', 1]] as const) {
			expect(await readsOf(() => candidates.find(key, upTo('3')))).toBe(expected);
		}
	});

	test('drops no other key when requests find the same one at once', async () => {
		const candidates = create({ maxRemembered: 2 });
		await candidates.find('a', upTo('3'));
		await candidates.find('b', upTo('3'));
		await Promise.all([candidates.find('c', upTo('3')), candidates.find('c', upTo('3'))]);
		expect(await readsOf(() => candidates.find('b', upTo('3')))).toBe(0);
	});

	test('does without candidates when the statement is canceled, and tries again', async () => {
		const candidates = create();
		await db.query('SET statement_timeout = 100');
		try {
			expect(await candidates.find('two', new Brackets(qb => { qb.where('note.id IN (SELECT \'1\' FROM pg_sleep(10))'); }))).toBeNull();
		} finally {
			await db.query('RESET statement_timeout');
		}
		expect((await candidates.find('two', upTo('2')))!.sort()).toEqual(['1', '2']);
	});

	test('fails on any other error', async () => {
		await expect(create().find('invalid', new Brackets(qb => { qb.where('note.visibility = :visibility', { visibility: 'unknown' }); }))).rejects.toMatchObject({ driverError: { code: '22P02' } });
	});
});
