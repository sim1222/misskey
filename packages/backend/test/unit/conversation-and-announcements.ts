import { jest } from '@jest/globals';
import NotesConversationEndpoint, { meta as conversationMeta } from '@/server/api/endpoints/notes/conversation.js';
import AdminAnnouncementsListEndpoint from '@/server/api/endpoints/admin/announcements/list.js';
import { ApiError } from '@/server/api/error.js';
import { IdentifiableError } from '@/misc/identifiable-error.js';
import type { Packed } from '@/misc/schema.js';
import type { Announcement } from '@/models/entities/Announcement.js';
import type { Note } from '@/models/entities/Note.js';
import type { CacheableLocalUser } from '@/models/entities/User.js';

const BASE_TIME = new Date('2025-01-01T00:00:00.000Z');
const LATER_TIME = new Date('2025-02-01T12:34:56.000Z');

function extractInValues<T>(op: unknown): T[] {
	if (Array.isArray(op)) return op as T[];
	if (op != null && typeof op === 'object' && 'value' in op) {
		const inner = (op as { value: unknown }).value;
		if (Array.isArray(inner)) return inner as T[];
	}
	return [];
}

function makeNote(id: string, replyId: string | null = null): Note {
	return {
		id,
		createdAt: BASE_TIME,
		replyId,
		renoteId: null,
		userId: 'user1',
		text: `Note ${id}`,
		visibility: 'public',
	} as unknown as Note;
}

function makeAnnouncement(id: string, overrides: Partial<Announcement> = {}): Announcement {
	return {
		id,
		createdAt: BASE_TIME,
		updatedAt: null,
		title: `Title ${id}`,
		text: `Body ${id}`,
		imageUrl: null,
		...overrides,
	} as unknown as Announcement;
}

function makeUser(id: string): CacheableLocalUser {
	return {
		id,
		username: `user${id}`,
		host: null,
		isAdmin: true,
		isModerator: true,
	} as unknown as CacheableLocalUser;
}

describe('notes/conversation recursive CTE endpoint', () => {
	function createHarness(opts: {
		notesById?: Record<string, Note>;
		getNoteError?: Error;
		cteRows?: { id: string }[];
		findByRows?: Note[];
	} = {}) {
		const notesById = opts.notesById ?? {};

		const getNote = jest.fn(async (noteId: string) => {
			if (opts.getNoteError) throw opts.getNoteError;
			const found = notesById[noteId];
			if (!found) {
				throw new IdentifiableError('9725d0ce-ba28-4dde-95a7-2cbb2c15de24', 'No such note.');
			}
			return found;
		});

		const query = jest.fn(async (_sql: string, params: [string, number, number, number]) => {
			if (opts.cteRows !== undefined) return opts.cteRows;
			const [startId, maxDepth, offset, limit] = params;
			const chain: { id: string }[] = [];
			let cursor: string | null = startId;
			let depth = 0;
			while (cursor != null && depth < maxDepth) {
				const current: Note | undefined = notesById[cursor];
				if (!current) break;
				depth++;
				chain.push({ id: current.id });
				cursor = current.replyId;
			}
			return chain.slice(offset, offset + limit);
		});

		const findBy = jest.fn(async (where: { id: unknown }) => {
			if (opts.findByRows !== undefined) return opts.findByRows;
			const ids = extractInValues<string>(where.id);
			// Return in reversed order to verify the endpoint restores CTE depth ASC order.
			return ids
				.map(id => notesById[id])
				.filter((n): n is Note => n != null)
				.reverse();
		});

		const packMany = jest.fn(async (notes: Note[]) => notes.map(n => ({
			id: n.id,
			text: n.text,
		} as Packed<'Note'>)));

		const endpoint = new NotesConversationEndpoint(
			{ query, findBy } as never,
			{ packMany } as never,
			{ getNote } as never,
		);

		return { endpoint, getNote, query, findBy, packMany };
	}

	it('returns [] immediately without running the CTE when note.replyId is null', async () => {
		const root = makeNote('root1', null);
		const { endpoint, query, findBy, packMany } = createHarness({
			notesById: { root1: root },
		});

		const res = await endpoint.exec({ noteId: 'root1' }, null, null);
		expect(res).toEqual([]);
		expect(query).not.toHaveBeenCalled();
		expect(findBy).not.toHaveBeenCalled();
		expect(packMany).not.toHaveBeenCalled();
	});

	it('traverses ancestors via recursive CTE with bigint bounds and preserves depth ASC order', async () => {
		const p5 = makeNote('p5', null);
		const p4 = makeNote('p4', 'p5');
		const p3 = makeNote('p3', 'p4');
		const p2 = makeNote('p2', 'p3');
		const p1 = makeNote('p1', 'p2');
		const leaf = makeNote('leaf1', 'p1');
		const me = makeUser('me1');

		const { endpoint, query, findBy, packMany } = createHarness({
			notesById: { leaf1: leaf, p1, p2, p3, p4, p5 },
		});

		// Default offset=0, limit=10
		const all = await endpoint.exec({ noteId: 'leaf1' }, me, null);
		expect(all.map(n => n.id)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
		expect(query).toHaveBeenCalledTimes(1);
		const [sql, params] = query.mock.calls[0];
		expect(sql).toContain('WITH RECURSIVE chain');
		expect(sql).toContain('1::bigint');
		expect(sql).toContain('$2::bigint');
		expect(sql).toContain('OFFSET $3::bigint');
		expect(sql).toContain('LIMIT $4');
		expect(params).toEqual(['p1', 10, 0, 10]);
		expect(extractInValues<string>(findBy.mock.calls[0][0].id)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
		expect(packMany).toHaveBeenCalledWith([p1, p2, p3, p4, p5], me);

		// Positive offset & limit
		query.mockClear();
		findBy.mockClear();
		packMany.mockClear();
		const sliced = await endpoint.exec({ noteId: 'leaf1', offset: 1, limit: 3 }, me, null);
		expect(sliced.map(n => n.id)).toEqual(['p2', 'p3', 'p4']);
		expect(query.mock.calls[0][1]).toEqual(['p1', 4, 1, 3]);
		expect(extractInValues<string>(findBy.mock.calls[0][0].id)).toEqual(['p2', 'p3', 'p4']);
		expect(packMany).toHaveBeenCalledWith([p2, p3, p4], me);
	});

	it('clamps negative offset to 0 before passing OFFSET and maxDepth to PostgreSQL', async () => {
		const p3 = makeNote('p3', null);
		const p2 = makeNote('p2', 'p3');
		const p1 = makeNote('p1', 'p2');
		const leaf = makeNote('leaf1', 'p1');

		const { endpoint, query, packMany } = createHarness({
			notesById: { leaf1: leaf, p1, p2, p3 },
		});

		const res = await endpoint.exec({ noteId: 'leaf1', offset: -5, limit: 2 }, null, null);
		expect(res.map(n => n.id)).toEqual(['p1', 'p2']);
		expect(query.mock.calls[0][1]).toEqual(['p1', 2, 0, 2]);
		expect(packMany).toHaveBeenCalledWith([p1, p2], null);
	});

	it('returns [] without calling findBy or packMany when offset is past the end of the thread', async () => {
		const p1 = makeNote('p1', null);
		const leaf = makeNote('leaf1', 'p1');

		const { endpoint, query, findBy, packMany } = createHarness({
			notesById: { leaf1: leaf, p1 },
		});

		const res = await endpoint.exec({ noteId: 'leaf1', offset: 50, limit: 10 }, null, null);
		expect(res).toEqual([]);
		expect(query).toHaveBeenCalledTimes(1);
		expect(query.mock.calls[0][1]).toEqual(['p1', 60, 50, 10]);
		expect(findBy).not.toHaveBeenCalled();
		expect(packMany).not.toHaveBeenCalled();
	});

	it('drops concurrently deleted notes missing from findBy while preserving order of remaining notes', async () => {
		const p1 = makeNote('p1', 'p2');
		const p2 = makeNote('p2', 'p3');
		const p3 = makeNote('p3', null);
		const leaf = makeNote('leaf1', 'p1');

		const { endpoint, packMany } = createHarness({
			notesById: { leaf1: leaf, p1, p2, p3 },
			cteRows: [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }],
			// Simulate p2 deleted concurrently between the CTE and findBy, and reversed return order.
			findByRows: [p3, p1],
		});

		const res = await endpoint.exec({ noteId: 'leaf1', offset: 0, limit: 10 }, null, null);
		expect(res.map(n => n.id)).toEqual(['p1', 'p3']);
		expect(packMany).toHaveBeenCalledWith([p1, p3], null);
	});

	it('maps missing note error to noSuchNote and rethrows unexpected errors', async () => {
		const missingHarness = createHarness();
		await expect(missingHarness.endpoint.exec({ noteId: 'missing1' }, null, null))
			.rejects.toMatchObject({
				id: conversationMeta.errors.noSuchNote.id,
				code: conversationMeta.errors.noSuchNote.code,
			});

		await expect(missingHarness.endpoint.exec({ noteId: 'missing1' }, null, null))
			.rejects.toBeInstanceOf(ApiError);

		const unexpectedHarness = createHarness({
			getNoteError: new Error('db connection lost'),
		});
		await expect(unexpectedHarness.endpoint.exec({ noteId: 'leaf1' }, null, null))
			.rejects.toThrow('db connection lost');
	});
});

describe('admin/announcements/list batched GROUP BY endpoint', () => {
	function createHarness(opts: {
		announcements: Announcement[];
		readCounts?: { announcementId: string; reads: number }[];
	}) {
		const announcementQb = {
			take: jest.fn((_limit: number): unknown => announcementQb),
			getMany: jest.fn(async () => opts.announcements),
		};
		const createAnnouncementQb = jest.fn(() => announcementQb);

		const readQb = {
			select: jest.fn((_col: string, _alias?: string): unknown => readQb),
			addSelect: jest.fn((_expr: string, _alias?: string): unknown => readQb),
			where: jest.fn((_cond: string, _params?: Record<string, unknown>): unknown => readQb),
			groupBy: jest.fn((_col: string): unknown => readQb),
			getRawMany: jest.fn(async () => opts.readCounts ?? []),
		};
		const createReadQb = jest.fn(() => readQb);

		const makePaginationQuery = jest.fn((qb: unknown) => qb);

		const endpoint = new AdminAnnouncementsListEndpoint(
			{ createQueryBuilder: createAnnouncementQb } as never,
			{ createQueryBuilder: createReadQb } as never,
			{ makePaginationQuery } as never,
		);

		return {
			endpoint,
			announcementQb,
			createAnnouncementQb,
			take: announcementQb.take,
			getMany: announcementQb.getMany,
			createReadQb,
			select: readQb.select,
			addSelect: readQb.addSelect,
			where: readQb.where,
			groupBy: readQb.groupBy,
			getRawMany: readQb.getRawMany,
			makePaginationQuery,
		};
	}

	it('returns [] immediately without querying announcement_read when no announcements match', async () => {
		const mod = makeUser('mod1');
		const { endpoint, take, createReadQb } = createHarness({ announcements: [] });

		const res = await endpoint.exec({ limit: 20, untilId: 'ann0' }, mod, null);
		expect(res).toEqual([]);
		expect(take).toHaveBeenCalledWith(20);
		expect(createReadQb).not.toHaveBeenCalled();
	});

	it('batches read counts via a single GROUP BY query and defaults missing rows to 0', async () => {
		const mod = makeUser('mod1');
		const ann1 = makeAnnouncement('ann1', { updatedAt: null, imageUrl: null });
		const ann2 = makeAnnouncement('ann2', { updatedAt: LATER_TIME, imageUrl: 'https://local.example/banner.png' });
		const ann3 = makeAnnouncement('ann3', { updatedAt: null, imageUrl: null });

		const {
			endpoint,
			announcementQb,
			createReadQb,
			select,
			addSelect,
			where,
			groupBy,
			getRawMany,
			makePaginationQuery,
			take,
		} = createHarness({
			announcements: [ann1, ann2, ann3],
			readCounts: [
				{ announcementId: 'ann1', reads: 42 },
				{ announcementId: 'ann3', reads: 1 },
			],
		});

		const res = await endpoint.exec({ limit: 10, sinceId: 'ann0', untilId: 'ann9' }, mod, null);

		expect(makePaginationQuery).toHaveBeenCalledWith(announcementQb, 'ann0', 'ann9');
		expect(take).toHaveBeenCalledWith(10);
		expect(createReadQb).toHaveBeenCalledTimes(1);
		expect(createReadQb).toHaveBeenCalledWith('read');
		expect(select).toHaveBeenCalledWith('read.announcementId', 'announcementId');
		expect(addSelect).toHaveBeenCalledWith('COUNT(*)::int', 'reads');
		expect(where).toHaveBeenCalledWith('read.announcementId IN (:...ids)', {
			ids: ['ann1', 'ann2', 'ann3'],
		});
		expect(groupBy).toHaveBeenCalledWith('read.announcementId');
		expect(getRawMany).toHaveBeenCalledTimes(1);

		expect(res).toEqual([
			{
				id: 'ann1',
				createdAt: BASE_TIME.toISOString(),
				updatedAt: null,
				title: 'Title ann1',
				text: 'Body ann1',
				imageUrl: null,
				reads: 42,
			},
			{
				id: 'ann2',
				createdAt: BASE_TIME.toISOString(),
				updatedAt: LATER_TIME.toISOString(),
				title: 'Title ann2',
				text: 'Body ann2',
				imageUrl: 'https://local.example/banner.png',
				reads: 0,
			},
			{
				id: 'ann3',
				createdAt: BASE_TIME.toISOString(),
				updatedAt: null,
				title: 'Title ann3',
				text: 'Body ann3',
				imageUrl: null,
				reads: 1,
			},
		]);
	});
});
