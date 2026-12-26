import { DataSource } from 'typeorm';
import { loadConfig } from '@/config.js';
import { QueryService } from '@/core/QueryService.js';
import type { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import type { NoteReadService } from '@/core/NoteReadService.js';
import { Blocking, Following, Muting, Note, NoteThreadMuting, UserProfile } from '@/models/index.js';
import type { CacheableLocalUser } from '@/models/entities/User.js';
import { entities } from '@/postgre.js';
import MentionsEndpoint, { candidateLimit } from '@/server/api/endpoints/notes/mentions.js';

// Readers by how many notes are addressed to them.
const addressed = { nobody: 0, few: 25, atLimit: candidateLimit, overLimit: candidateLimit + 1 };
type Reader = keyof typeof addressed;

describe('notes/mentions', () => {
	const config = loadConfig();
	const statements: string[] = [];
	const ids = {} as Record<Reader, string[]>;
	let db: DataSource;
	let endpoint: MentionsEndpoint;
	const read = async (reader: Reader, params: Record<string, unknown> = {}) => {
		statements.length = 0;
		return await endpoint.exec(params as never, { id: reader } as CacheableLocalUser, null) as unknown as string[];
	};
	const candidateReads = () => statements.filter(sql => sql.startsWith('WITH "candidate" AS MATERIALIZED'));
	const pageReads = () => statements.filter(sql => sql.startsWith('SELECT DISTINCT'));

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
		});
		await db.initialize();
		await db.query(`INSERT INTO "user" (id, "createdAt", username, "usernameLower") SELECT name, now(), name, lower(name) FROM unnest($1::varchar[]) name`, [['author', ...Object.keys(addressed)]]);
		await db.query('INSERT INTO user_profile ("userId") SELECT id FROM "user"');
		for (const [reader, count] of Object.entries(addressed)) {
			// Half are mentions and half are addressed without one.
			const rows = await db.query(`INSERT INTO note (id, "createdAt", "userId", text, visibility, mentions, "visibleUserIds")
				SELECT $1 || lpad(k::text, 6, '0'), now(), 'author', 'hello', CASE WHEN k % 2 = 0 THEN 'public' ELSE 'specified' END::note_visibility_enum,
					CASE WHEN k % 2 = 0 THEN ARRAY[$1] ELSE '{}' END, CASE WHEN k % 2 = 1 THEN ARRAY[$1] ELSE '{}' END
				FROM generate_series(1, $2::integer) k RETURNING id`, [reader, count]);
			ids[reader as Reader] = rows.map((row: { id: string }) => row.id).sort().reverse();
		}
		db.setOptions({ logging: ['query'], logger: { logQuery: (sql: string) => { statements.push(sql); }, logQueryError() {}, logQuerySlow() {}, logSchemaBuild() {}, logMigration() {}, log() {} } });
	});

	// Readers above the limit are remembered by the endpoint, so every test starts with a new one.
	beforeEach(() => {
		const queryService = new QueryService(
			db.getRepository(UserProfile), db.getRepository(Following), undefined as never, undefined as never,
			db.getRepository(Blocking), db.getRepository(NoteThreadMuting), db.getRepository(Muting),
		);
		endpoint = new MentionsEndpoint(
			db.getRepository(Note), db.getRepository(Following),
			{ packMany: async (notes: Note[]) => notes.map(note => note.id) } as unknown as NoteEntityService,
			queryService,
			{ read: async () => {} } as unknown as NoteReadService,
		);
	});

	afterAll(async () => {
		await db.destroy();
	});

	test.each(Object.keys(addressed) as Reader[])('returns the same pages for %s', async reader => {
		const all = ids[reader];
		const [newer, older] = [all[2], all[all.length - 3]];
		expect(await read(reader)).toEqual(all.slice(0, 10));
		expect(await read(reader, { limit: 100 })).toEqual(all.slice(0, 100));
		expect(await read(reader, { visibility: 'specified', limit: 5 })).toEqual(all.filter(id => Number(id.slice(-6)) % 2 === 1).slice(0, 5));
		if (all.length === 0) return;
		expect(await read(reader, { untilId: newer, limit: 5 })).toEqual(all.slice(3, 8));
		expect(await read(reader, { sinceId: older, limit: 5 })).toEqual(all.slice(-8, -3).reverse());
		expect(await read(reader, { sinceId: older, untilId: newer, limit: 5 })).toEqual(all.slice(3, 8));
	});

	test.each(['nobody', 'few', 'atLimit'] as Reader[])('restricts the page to the notes addressed to %s', async reader => {
		for (let i = 0; i < 2; i++) {
			await read(reader);
			expect(candidateReads()).toHaveLength(1);
			expect(pageReads()).toHaveLength(1);
			expect(pageReads()[0]).toContain('"note"."id" = ANY(');
		}
	});

	test('does not restrict the page above the limit, nor collect the ids again', async () => {
		for (const collected of [1, 0]) {
			await read('overLimit');
			expect(candidateReads()).toHaveLength(collected);
			expect(pageReads()).toHaveLength(1);
			expect(pageReads()[0]).not.toContain('"note"."id" = ANY(');
		}
	});

	test('still restricts the page of other readers after one above the limit', async () => {
		await read('overLimit');
		expect(await read('few')).toEqual(ids.few.slice(0, 10));
		expect(candidateReads()).toHaveLength(1);
		expect(pageReads()[0]).toContain('"note"."id" = ANY(');
	});

	test.each(['nobody', 'few', 'overLimit'] as Reader[])('still fails on an unknown visibility for %s', async reader => {
		await expect(read(reader, { visibility: 'unknown' })).rejects.toMatchObject({ driverError: { code: '22P02' } });
	});
});
