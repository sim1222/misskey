import { DataSource } from 'typeorm';
import { loadConfig } from '@/config.js';
import { QueryService } from '@/core/QueryService.js';
import type { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { Note } from '@/models/index.js';
import { entities } from '@/postgre.js';
import SearchByTagEndpoint, { candidateLimit, maxCandidateKeyLength } from '@/server/api/endpoints/notes/search-by-tag.js';

// Tags by how many notes have them. Every tenth of these notes also has the tag "tenth".
const tagged = { nothing: 0, few: 25, atlimit: candidateLimit, overlimit: candidateLimit + 1 };
type Tag = keyof typeof tagged;

describe('notes/search-by-tag', () => {
	const config = loadConfig();
	const statements: string[] = [];
	const ids = {} as Record<Tag, string[]>;
	const tenth = (tag: Tag) => ids[tag].filter(id => id.endsWith('0'));
	const newestFirst = (...lists: string[][]) => [...new Set(lists.flat())].sort().reverse();
	let db: DataSource;
	let endpoint: SearchByTagEndpoint;
	const read = async (params: Record<string, unknown>) => {
		statements.length = 0;
		return await endpoint.exec(params as never, null, null) as unknown as string[];
	};
	const candidateReads = () => statements.filter(sql => sql.startsWith('WITH "candidate" AS MATERIALIZED'));
	const pageReads = () => statements.filter(sql => sql.startsWith('SELECT DISTINCT'));
	const expectAmongCandidates = () => {
		expect(candidateReads()).toHaveLength(1);
		expect(pageReads()).toHaveLength(1);
		expect(pageReads()[0]).toContain('"note"."id" = ANY(');
		expect(pageReads()[0]).not.toContain('<@');
	};
	const expectAmongAll = (collected: number) => {
		expect(candidateReads()).toHaveLength(collected);
		expect(pageReads()).toHaveLength(1);
		expect(pageReads()[0]).not.toContain('"note"."id" = ANY(');
		expect(pageReads()[0]).toContain('<@ "note"."tags"');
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
		});
		await db.initialize();
		await db.query(`INSERT INTO "user" (id, "createdAt", username, "usernameLower") VALUES ('author', now(), 'author', 'author')`);
		for (const [tag, count] of Object.entries(tagged)) {
			const rows = await db.query(`INSERT INTO note (id, "createdAt", "userId", text, visibility, tags)
				SELECT $1 || lpad(k::text, 6, '0'), now(), 'author', 'hello', 'public', CASE WHEN k % 10 = 0 THEN ARRAY['tenth', $1] ELSE ARRAY[$1] END
				FROM generate_series(1, $2::integer) k RETURNING id`, [tag, count]);
			ids[tag as Tag] = newestFirst(rows.map((row: { id: string }) => row.id));
		}
		db.setOptions({ logging: ['query'], logger: { logQuery: (sql: string) => { statements.push(sql); }, logQueryError() {}, logQuerySlow() {}, logSchemaBuild() {}, logMigration() {}, log() {} } });
	});

	// Tags above the limit are remembered by the endpoint, so every test starts with a new one.
	beforeEach(() => {
		endpoint = new SearchByTagEndpoint(
			db.getRepository(Note),
			{ packMany: async (notes: Note[]) => notes.map(note => note.id) } as unknown as NoteEntityService,
			new QueryService(undefined as never, undefined as never, undefined as never, undefined as never, undefined as never, undefined as never, undefined as never),
		);
	});

	afterAll(async () => {
		await db.destroy();
	});

	test.each(Object.keys(tagged) as Tag[])('returns the same pages for %s', async tag => {
		const all = ids[tag];
		const [newer, older] = [all[2], all[all.length - 3]];
		expect(await read({ tag })).toEqual(all.slice(0, 10));
		expect(await read({ tag, limit: 100 })).toEqual(all.slice(0, 100));
		if (all.length === 0) return;
		expect(await read({ tag, untilId: newer, limit: 5 })).toEqual(all.slice(3, 8));
		expect(await read({ tag, sinceId: older, limit: 5 })).toEqual(all.slice(-8, -3).reverse());
		expect(await read({ tag, sinceId: older, untilId: newer, limit: 5 })).toEqual(all.slice(3, 8));
	});

	test.each(['nothing', 'few', 'atlimit'] as Tag[])('picks the page among the notes with %s', async tag => {
		for (let i = 0; i < 2; i++) {
			await read({ tag });
			expectAmongCandidates();
		}
	});

	test('picks the page among all notes above the limit, and does not collect the ids again', async () => {
		await read({ tag: 'overlimit' });
		expectAmongAll(1);
		for (const params of [{ tag: 'overlimit' }, { tag: 'OverLimit' }, { query: [['overlimit']] }]) {
			expect(await read(params)).toEqual(ids.overlimit.slice(0, 10));
			expectAmongAll(0);
		}
	});

	test('still collects the ids for other tags after one above the limit', async () => {
		await read({ tag: 'overlimit' });
		expect(await read({ tag: 'few' })).toEqual(ids.few.slice(0, 10));
		expectAmongCandidates();
	});

	test('combines tags with AND and groups with OR', async () => {
		expect(await read({ query: [['overlimit', 'tenth']] })).toEqual(tenth('overlimit').slice(0, 10));
		expectAmongCandidates();
		expect(await read({ query: [['few'], ['atlimit', 'tenth']], limit: 100 })).toEqual(newestFirst(ids.few, tenth('atlimit')).slice(0, 100));
		expectAmongCandidates();
		expect(await read({ query: [['few', 'few'], ['few']], limit: 100 })).toEqual(ids.few);
		expectAmongCandidates();
		expect(await read({ query: [['few'], ['atlimit']], untilId: ids.few[20] })).toEqual(newestFirst(ids.few.slice(21), ids.atlimit).slice(0, 10));
		expectAmongAll(1);
	});

	test('collects the ids with both operators for every tag', async () => {
		await read({ query: [['few', 'tenth'], ['nothing']] });
		for (const operator of ['<@', '&&']) expect(candidateReads()[0].split(`${operator} "note"."tags"`)).toHaveLength(4);
	});

	test('collects ids for tags up to a length', async () => {
		const other = 'x'.repeat(maxCandidateKeyLength - JSON.stringify([['few'], ['']]).length);
		expect(await read({ query: [['few'], [other]] })).toEqual(ids.few.slice(0, 10));
		expectAmongCandidates();
		expect(await read({ query: [['few'], [`${other}x`]] })).toEqual(ids.few.slice(0, 10));
		expectAmongAll(0);
	});

	test('returns nothing for a rejected tag', async () => {
		for (const params of [{ tag: 'few%' }, { query: [['few'], ['few', 'it\'s']] }]) {
			expect(await read(params)).toEqual([]);
			expect(statements).toHaveLength(0);
		}
	});
});
