import { EventEmitter } from 'node:events';
import { jest } from '@jest/globals';
import { In } from 'typeorm';
import { AntennaService } from '@/core/AntennaService.js';
import { NoteReadService } from '@/core/NoteReadService.js';
import { UtilityService } from '@/core/UtilityService.js';
import type { Antenna } from '@/models/entities/Antenna.js';
import type { Note } from '@/models/entities/Note.js';
import type { User } from '@/models/entities/User.js';

function makeAntenna(overrides: Partial<Antenna> & Pick<Antenna, 'id' | 'userId' | 'src'>): Antenna {
	return {
		createdAt: new Date('2026-01-01T00:00:00Z'),
		user: null,
		name: overrides.id,
		userListId: null,
		userList: null,
		userGroupJoiningId: null,
		userGroupJoining: null,
		keywords: [],
		excludeKeywords: [],
		users: [],
		caseSensitive: false,
		withReplies: true,
		withFile: false,
		notify: false,
		hasUnreadNote: false,
		...overrides,
	};
}

function makeNote(overrides: Partial<Note> & Pick<Note, 'id' | 'userId'>): Note {
	return {
		createdAt: new Date('2026-01-01T00:00:00Z'),
		user: { id: overrides.userId, username: `u_${overrides.userId}`, host: null } as User,
		visibility: 'public',
		text: 'hello world',
		cw: null,
		replyId: null,
		renoteId: null,
		threadId: null,
		channelId: null,
		mentions: [],
		visibleUserIds: [],
		fileIds: [],
		tags: [],
		uri: null,
		url: null,
		...overrides,
	} as unknown as Note;
}

function createAntennaHarness(data: {
	antennas?: Antenna[];
	listJoinings?: { userListId: string; userId: string }[];
	groupJoinings?: { id: string; userGroupId: string; userId: string }[];
	blockings?: { blockerId: string; blockeeId: string }[];
	unreadAntennaIds?: string[];
} = {}) {
	const listJoinings = data.listJoinings ?? [];
	const groupJoinings = data.groupJoinings ?? [];
	const blockings = data.blockings ?? [];
	const unreadSet = new Set(data.unreadAntennaIds ?? []);

	const userListJoiningsRepository = {
		findBy: jest.fn(async (where: { userListId: string }) => listJoinings.filter(r => r.userListId === where.userListId)),
		find: jest.fn(async (opts: { where: { userListId: { _value?: string[] } } }) => {
			const ids = opts.where.userListId._value ?? [];
			return listJoinings.filter(r => ids.includes(r.userListId));
		}),
	};

	const userGroupJoiningsRepository = {
		findOneByOrFail: jest.fn(async (where: { id: string }) => {
			const found = groupJoinings.find(r => r.id === where.id);
			if (!found) throw new Error(`Missing userGroupJoining ${where.id}`);
			return found;
		}),
		findBy: jest.fn(async (where: { userGroupId: string }) => groupJoinings.filter(r => r.userGroupId === where.userGroupId)),
		find: jest.fn(async (opts: { where: { id?: { _value?: string[] }; userGroupId?: { _value?: string[] } } }) => {
			if (opts.where.id?._value) {
				const ids = opts.where.id._value;
				return groupJoinings.filter(r => ids.includes(r.id));
			}
			if (opts.where.userGroupId?._value) {
				const ids = opts.where.userGroupId._value;
				return groupJoinings.filter(r => ids.includes(r.userGroupId));
			}
			return [];
		}),
	};

	const blockingsRepository = {
		findBy: jest.fn(async (where: { blockerId: string }) => blockings.filter(r => r.blockerId === where.blockerId)),
	};

	const antennaNotesRepository = {
		findOne: jest.fn(async (opts: { where: { antennaId: { _value?: string[] }; read: boolean } }) => {
			const ids = opts.where.antennaId._value ?? [];
			const found = ids.find(id => unreadSet.has(id));
			return found ? { id: `unread-${found}` } : null;
		}),
		update: jest.fn(async () => ({})),
		createQueryBuilder: jest.fn(() => {
			let selectedIds: string[] = [];
			const qb = {
				select: () => qb,
				where: (_sql: string, params: { antennaIds: string[] }) => {
					selectedIds = params.antennaIds;
					return qb;
				},
				andWhere: () => qb,
				getRawMany: async () => selectedIds.filter(id => unreadSet.has(id)).map(antennaId => ({ antennaId })),
			};
			return qb;
		}),
	};

	const antennasRepository = {
		find: jest.fn(async () => data.antennas ?? []),
	};

	const redisSubscriber = new EventEmitter();
	const utilityService = new UtilityService({ host: 'misskey.example' } as never);
	const service = new AntennaService(
		redisSubscriber as never,
		{} as never,
		blockingsRepository as never,
		{} as never,
		antennaNotesRepository as never,
		antennasRepository as never,
		userGroupJoiningsRepository as never,
		userListJoiningsRepository as never,
		utilityService,
		{} as never,
		{} as never,
	);

	return {
		service,
		userListJoiningsRepository,
		userGroupJoiningsRepository,
		blockingsRepository,
		antennaNotesRepository,
		antennasRepository,
	};
}

describe('AntennaService.checkHitAntenna', () => {
	it('evaluates src, visibility, blocking, reply, file, and keyword rules', async () => {
		const { service } = createAntennaHarness({
			listJoinings: [{ userListId: 'list1', userId: 'u-listed' }],
			groupJoinings: [
				{ id: 'gj-owner', userGroupId: 'g1', userId: 'owner' },
				{ id: 'gj-member', userGroupId: 'g1', userId: 'u-grouped' },
			],
			blockings: [{ blockerId: 'u-blocker', blockeeId: 'owner' }],
		});

		const userOf = (id: string, username = id, host: string | null = null) => ({ id, username, host });

		// Specified visibility and blocking
		const allAntenna = makeAntenna({ id: 'a-all', userId: 'owner', src: 'all' });
		expect(await service.checkHitAntenna(allAntenna, makeNote({ id: 'n1', userId: 'u1', visibility: 'specified' }), userOf('u1'))).toBe(false);
		expect(await service.checkHitAntenna(allAntenna, makeNote({ id: 'n2', userId: 'u-blocker' }), userOf('u-blocker'))).toBe(false);

		// Followers visibility with array follower/following lists
		expect(await service.checkHitAntenna(allAntenna, makeNote({ id: 'n3', userId: 'u1', visibility: 'followers' }), userOf('u1'), ['other'], undefined)).toBe(false);
		expect(await service.checkHitAntenna(allAntenna, makeNote({ id: 'n4', userId: 'u1', visibility: 'followers' }), userOf('u1'), undefined, ['other'])).toBe(false);
		expect(await service.checkHitAntenna(allAntenna, makeNote({ id: 'n5', userId: 'u1', visibility: 'followers' }), userOf('u1'), ['owner'], ['u1'])).toBe(true);

		// Replies
		const noReplies = makeAntenna({ id: 'a-noreply', userId: 'owner', src: 'all', withReplies: false });
		expect(await service.checkHitAntenna(noReplies, makeNote({ id: 'n6', userId: 'u1', replyId: 'r0' }), userOf('u1'))).toBe(false);

		// src=home
		const homeAntenna = makeAntenna({ id: 'a-home', userId: 'owner', src: 'home' });
		expect(await service.checkHitAntenna(homeAntenna, makeNote({ id: 'n7', userId: 'u1' }), userOf('u1'), ['other'], undefined)).toBe(false);
		expect(await service.checkHitAntenna(homeAntenna, makeNote({ id: 'n8', userId: 'u1' }), userOf('u1'), undefined, ['other'])).toBe(false);
		expect(await service.checkHitAntenna(homeAntenna, makeNote({ id: 'n9', userId: 'u1' }), userOf('u1'), undefined, ['u1'])).toBe(true);

		// src=list
		const listAntenna = makeAntenna({ id: 'a-list', userId: 'owner', src: 'list', userListId: 'list1' });
		expect(await service.checkHitAntenna(listAntenna, makeNote({ id: 'n10', userId: 'u-listed' }), userOf('u-listed'))).toBe(true);
		expect(await service.checkHitAntenna(listAntenna, makeNote({ id: 'n11', userId: 'u-other' }), userOf('u-other'))).toBe(false);

		// src=group
		const groupAntenna = makeAntenna({ id: 'a-group', userId: 'owner', src: 'group', userGroupJoiningId: 'gj-owner' });
		expect(await service.checkHitAntenna(groupAntenna, makeNote({ id: 'n12', userId: 'u-grouped' }), userOf('u-grouped'))).toBe(true);
		expect(await service.checkHitAntenna(groupAntenna, makeNote({ id: 'n13', userId: 'u-other' }), userOf('u-other'))).toBe(false);

		const missingGroupAntenna = makeAntenna({ id: 'a-group-miss', userId: 'owner', src: 'group', userGroupJoiningId: 'gj-missing' });
		await expect(service.checkHitAntenna(missingGroupAntenna, makeNote({ id: 'n14', userId: 'u1' }), userOf('u1'))).rejects.toThrow('Missing userGroupJoining gj-missing');

		// src=users
		const usersAntenna = makeAntenna({ id: 'a-users', userId: 'owner', src: 'users', users: ['@Alice', '@bob@Remote.Example'] });
		expect(await service.checkHitAntenna(usersAntenna, makeNote({ id: 'n15', userId: 'u1' }), userOf('u1', 'alice', null))).toBe(true);
		expect(await service.checkHitAntenna(usersAntenna, makeNote({ id: 'n16', userId: 'u2' }), userOf('u2', 'carol', null))).toBe(false);

		// Keywords, excludeKeywords, withFile
		const kwAntenna = makeAntenna({ id: 'a-kw', userId: 'owner', src: 'all', keywords: [['Misskey', '']], excludeKeywords: [['spam']], caseSensitive: false, withFile: true });
		expect(await service.checkHitAntenna(kwAntenna, makeNote({ id: 'n17', userId: 'u1', text: null }), userOf('u1'))).toBe(false);
		expect(await service.checkHitAntenna(kwAntenna, makeNote({ id: 'n18', userId: 'u1', text: 'misskey', fileIds: [] }), userOf('u1'))).toBe(false);
		expect(await service.checkHitAntenna(kwAntenna, makeNote({ id: 'n19', userId: 'u1', text: 'misskey spam', fileIds: ['f1'] }), userOf('u1'))).toBe(false);
		expect(await service.checkHitAntenna(kwAntenna, makeNote({ id: 'n20', userId: 'u1', text: 'misskey ok', fileIds: ['f1'] }), userOf('u1'))).toBe(true);

		const csAntenna = makeAntenna({ id: 'a-cs', userId: 'owner', src: 'all', keywords: [['Misskey']], excludeKeywords: [['Spam']], caseSensitive: true });
		expect(await service.checkHitAntenna(csAntenna, makeNote({ id: 'n21', userId: 'u1', text: 'misskey' }), userOf('u1'))).toBe(false);
		expect(await service.checkHitAntenna(csAntenna, makeNote({ id: 'n22', userId: 'u1', text: 'Misskey spam' }), userOf('u1'))).toBe(true);
		expect(await service.checkHitAntenna(csAntenna, makeNote({ id: 'n23', userId: 'u1', text: 'Misskey Spam' }), userOf('u1'))).toBe(false);

		service.onApplicationShutdown();
	});
});

describe('NoteReadService.read', () => {
	function createReadHarness(options: {
		antennas?: Antenna[];
		listJoinings?: { userListId: string; userId: string }[];
		groupJoinings?: { id: string; userGroupId: string; userId: string }[];
		unreadAntennaIds?: string[];
		hasUnreadAntenna?: boolean;
		following?: string[];
		followingChannels?: string[];
		unreadCounts?: Record<string, number>;
	} = {}) {
		const antennaHarness = createAntennaHarness(options);
		const followingsRepository = {
			find: jest.fn(async () => (options.following ?? []).map(followeeId => ({ followeeId }))),
		};
		const channelFollowingsRepository = {
			find: jest.fn(async () => (options.followingChannels ?? []).map(followeeId => ({ followeeId }))),
		};
		const noteUnreadsRepository = {
			delete: jest.fn(async () => ({})),
			countBy: jest.fn(async (where: { isMentioned?: boolean; isSpecified?: boolean; noteChannelId?: unknown }) => {
				if (where.isMentioned) return options.unreadCounts?.mentions ?? 0;
				if (where.isSpecified) return options.unreadCounts?.specified ?? 0;
				return options.unreadCounts?.channels ?? 0;
			}),
		};
		const globalEventService = {
			publishMainStream: jest.fn(),
		};
		const notificationService = {
			readNotificationByQuery: jest.fn(async () => {}),
		};
		const userEntityService = {
			getHasUnreadAntenna: jest.fn(async () => options.hasUnreadAntenna ?? false),
		};

		const readService = new NoteReadService(
			{} as never,
			noteUnreadsRepository as never,
			{} as never,
			{} as never,
			followingsRepository as never,
			channelFollowingsRepository as never,
			antennaHarness.antennaNotesRepository as never,
			userEntityService as never,
			{} as never,
			globalEventService as never,
			notificationService as never,
			antennaHarness.service,
		);

		return {
			readService,
			antennaHarness,
			followingsRepository,
			channelFollowingsRepository,
			noteUnreadsRepository,
			globalEventService,
			notificationService,
			userEntityService,
		};
	}

	it('marks mentions, specified notes, channel notes, and antennas read and emits readAll events', async () => {
		const antennas = [
			makeAntenna({ id: 'a-list', userId: 'viewer', src: 'list', userListId: 'list1' }),
			makeAntenna({ id: 'a-group', userId: 'viewer', src: 'group', userGroupJoiningId: 'gj-viewer' }),
			makeAntenna({ id: 'a-other', userId: 'other-user', src: 'all' }),
		];
		const harness = createReadHarness({
			antennas,
			listJoinings: [{ userListId: 'list1', userId: 'u-listed' }],
			groupJoinings: [{ id: 'gj-viewer', userGroupId: 'g1', userId: 'u-grouped' }],
			unreadAntennaIds: ['a-group'],
			hasUnreadAntenna: false,
			following: ['u-listed'],
			followingChannels: ['ch1'],
		});

		const notes = [
			makeNote({ id: 'n-mention', userId: 'u-listed', mentions: ['viewer'], channelId: 'ch1' }),
			makeNote({ id: 'n-spec', userId: 'u-other', visibility: 'specified', visibleUserIds: ['viewer'] }),
			makeNote({ id: 'n-group', userId: 'u-grouped' }),
		];

		await harness.readService.read('viewer', notes);
		await new Promise(resolve => setImmediate(resolve));

		expect(harness.noteUnreadsRepository.delete).toHaveBeenCalledTimes(1);
		expect(harness.notificationService.readNotificationByQuery).toHaveBeenCalledTimes(1);
		expect(harness.antennaHarness.antennaNotesRepository.update).toHaveBeenCalledTimes(1);
		// Rows that are already read are left alone.
		expect(harness.antennaHarness.antennaNotesRepository.update).toHaveBeenCalledWith(
			{ antennaId: In(['a-list', 'a-group']), noteId: In(['n-mention', 'n-group']), read: false },
			{ read: true },
		);
		expect(harness.globalEventService.publishMainStream).toHaveBeenCalledWith('viewer', 'readAllUnreadMentions');
		expect(harness.globalEventService.publishMainStream).toHaveBeenCalledWith('viewer', 'readAllUnreadSpecifiedNotes');
		expect(harness.globalEventService.publishMainStream).toHaveBeenCalledWith('viewer', 'readAllChannels');
		expect(harness.globalEventService.publishMainStream).toHaveBeenCalledWith('viewer', 'readAntenna', antennas[0]);
		expect(harness.globalEventService.publishMainStream).not.toHaveBeenCalledWith('viewer', 'readAntenna', antennas[1]);
		expect(harness.globalEventService.publishMainStream).toHaveBeenCalledWith('viewer', 'readAllAntennas');

		harness.antennaHarness.service.onApplicationShutdown();
	});

	it('handles empty notes, users without antennas, and explicit info sets', async () => {
		const harness = createReadHarness({ antennas: [] });
		await harness.readService.read('viewer', []);
		expect(harness.noteUnreadsRepository.delete).not.toHaveBeenCalled();

		await harness.readService.read('viewer', [makeNote({ id: 'n1', userId: 'u1' })]);
		expect(harness.noteUnreadsRepository.delete).not.toHaveBeenCalled();

		await harness.readService.read(
			'viewer',
			[makeNote({ id: 'n2', userId: 'u1', channelId: 'ch1' })],
			{ following: new Set(['u1']), followingChannels: new Set(['ch1']) },
		);
		expect(harness.noteUnreadsRepository.delete).toHaveBeenCalledTimes(1);
		harness.antennaHarness.service.onApplicationShutdown();
	});

	it('covers batched antenna context hits, misses, and fallback paths', async () => {
		const harness = createAntennaHarness({
			listJoinings: [{ userListId: 'list1', userId: 'u-listed' }],
			groupJoinings: [
				{ id: 'gj-owner', userGroupId: 'g1', userId: 'owner' },
				{ id: 'gj-member', userGroupId: 'g1', userId: 'u-grouped' },
			],
		});
		const userOf = (id: string) => ({ id, username: id, host: null });
		const antennas = [
			makeAntenna({ id: 'a-list', userId: 'owner', src: 'list', userListId: 'list1' }),
			makeAntenna({ id: 'a-list-null', userId: 'owner', src: 'list', userListId: null }),
			makeAntenna({ id: 'a-group', userId: 'owner', src: 'group', userGroupJoiningId: 'gj-owner' }),
			makeAntenna({ id: 'a-group-miss', userId: 'owner', src: 'group', userGroupJoiningId: 'gj-missing' }),
			makeAntenna({ id: 'a-group-null', userId: 'owner', src: 'group', userGroupJoiningId: null }),
			makeAntenna({ id: 'a-all', userId: 'owner', src: 'all' }),
		];

		const context = await harness.service.createCheckContext(antennas);
		expect(harness.userListJoiningsRepository.find).toHaveBeenCalledTimes(1);
		expect(harness.userGroupJoiningsRepository.find).toHaveBeenCalledTimes(2);

		// Uses preloaded Sets without querying findBy or findOneByOrFail
		expect(await harness.service.checkHitAntenna(antennas[0], makeNote({ id: 'n1', userId: 'u-listed' }), userOf('u-listed'), undefined, new Set(['u-listed']), context)).toBe(true);
		expect(await harness.service.checkHitAntenna(antennas[0], makeNote({ id: 'n2', userId: 'u-other' }), userOf('u-other'), undefined, new Set(), context)).toBe(false);
		expect(await harness.service.checkHitAntenna(antennas[2], makeNote({ id: 'n3', userId: 'u-grouped' }), userOf('u-grouped'), undefined, new Set(), context)).toBe(true);
		expect(await harness.service.checkHitAntenna(antennas[2], makeNote({ id: 'n4', userId: 'u-other' }), userOf('u-other'), undefined, new Set(), context)).toBe(false);
		expect(harness.userListJoiningsRepository.findBy).not.toHaveBeenCalled();
		expect(harness.userGroupJoiningsRepository.findBy).not.toHaveBeenCalled();

		// Missing group joining stays absent from context and preserves throw semantics
		await expect(harness.service.checkHitAntenna(antennas[3], makeNote({ id: 'n5', userId: 'u1' }), userOf('u1'), undefined, new Set(), context)).rejects.toThrow('Missing userGroupJoining gj-missing');

		// Context with only missing group joining skips second group membership query
		const missingOnlyContext = await harness.service.createCheckContext([antennas[3]]);
		expect(missingOnlyContext.groupUsers.size).toBe(0);

		// Empty unread lookup returns empty set without querying
		expect(await harness.service.findUnreadAntennaIds([])).toEqual(new Set());
		expect(harness.antennaNotesRepository.createQueryBuilder).not.toHaveBeenCalled();

		// Set-based antennaUserFollowing for home and followers visibility
		const home = makeAntenna({ id: 'a-home', userId: 'owner', src: 'home' });
		expect(await harness.service.checkHitAntenna(home, makeNote({ id: 'n6', userId: 'u1', visibility: 'followers' }), userOf('u1'), undefined, new Set(['u1']))).toBe(true);
		expect(await harness.service.checkHitAntenna(home, makeNote({ id: 'n7', userId: 'u2', visibility: 'followers' }), userOf('u2'), undefined, new Set(['u1']))).toBe(false);

		harness.service.onApplicationShutdown();
	});
});
