import { jest } from '@jest/globals';
import { ChannelEntityService } from '@/core/entities/ChannelEntityService.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import ChannelsFeaturedEndpoint from '@/server/api/endpoints/channels/featured.js';
import ChannelsFollowedEndpoint from '@/server/api/endpoints/channels/followed.js';
import ChannelsOwnedEndpoint from '@/server/api/endpoints/channels/owned.js';
import type { ModuleRef } from '@nestjs/core';
import type { Config } from '@/config.js';
import type { Packed } from '@/misc/schema.js';
import type { Channel } from '@/models/entities/Channel.js';
import type { ChannelFollowing } from '@/models/entities/ChannelFollowing.js';
import type { DriveFile } from '@/models/entities/DriveFile.js';
import type { FollowRequest } from '@/models/entities/FollowRequest.js';
import type { Muting } from '@/models/entities/Muting.js';
import type { NoteUnread } from '@/models/entities/NoteUnread.js';
import type { Notification } from '@/models/entities/Notification.js';
import type { CacheableLocalUser, User } from '@/models/entities/User.js';
import type { UserProfile } from '@/models/entities/UserProfile.js';
import type { UserSecurityKey } from '@/models/entities/UserSecurityKey.js';

const BASE_TIME = new Date('2025-01-01T00:00:00.000Z');
const LATER_TIME = new Date('2025-02-01T12:34:56.000Z');
const TEST_CONFIG = {
	url: 'https://local.example',
	host: 'local.example',
	mediaProxy: undefined,
	proxyRemoteFiles: false,
} as unknown as Config;

function extractInValues<T>(op: unknown): T[] {
	if (Array.isArray(op)) return op as T[];
	if (op != null && typeof op === 'object' && 'value' in op) {
		const inner = (op as { value: unknown }).value;
		if (Array.isArray(inner)) return inner as T[];
		if (inner != null && typeof inner === 'object' && 'value' in inner && Array.isArray((inner as { value: unknown }).value)) {
			return (inner as { value: T[] }).value;
		}
	}
	return [];
}

function createModuleRef(entries: Record<string, unknown>): ModuleRef {
	return {
		get: (token: string) => {
			if (!(token in entries)) {
				throw new Error(`Unexpected ModuleRef token: ${token}`);
			}
			return entries[token];
		},
	} as unknown as ModuleRef;
}

function makeUser(id: string, overrides: Partial<User> = {}): User {
	return {
		id,
		createdAt: BASE_TIME,
		updatedAt: null,
		lastFetchedAt: null,
		lastActiveDate: null,
		hideOnlineStatus: true,
		username: `user_${id}`,
		usernameLower: `user_${id}`,
		name: `User ${id}`,
		host: null,
		uri: null,
		avatarId: null,
		avatar: null,
		bannerId: null,
		banner: null,
		isAdmin: false,
		isModerator: false,
		isBot: false,
		isCat: false,
		isLocked: false,
		isSilenced: false,
		isSuspended: false,
		isExplorable: true,
		isDeleted: false,
		emojis: [],
		followersCount: 1,
		followingCount: 2,
		notesCount: 3,
		driveCapacityOverrideMb: null,
		showTimelineReplies: false,
		...overrides,
	} as unknown as User;
}

function makeProfile(userId: string, overrides: Partial<UserProfile> = {}): UserProfile {
	return {
		userId,
		url: null,
		description: null,
		location: null,
		birthday: null,
		lang: null,
		fields: [],
		pinnedPageId: null,
		publicReactions: false,
		ffVisibility: 'public',
		twoFactorEnabled: false,
		usePasswordLessLogin: false,
		injectFeaturedNote: true,
		receiveAnnouncementEmail: true,
		alwaysMarkNsfw: false,
		autoSensitive: false,
		carefulBot: false,
		autoAcceptFollowed: false,
		noCrawle: false,
		integrations: {},
		mutedWords: [],
		mutedInstances: [],
		mutingNotificationTypes: [],
		emailNotificationTypes: [],
		email: `${userId}@local.example`,
		emailVerified: true,
		...overrides,
	} as unknown as UserProfile;
}

function makeDriveFile(id: string, overrides: Partial<DriveFile> = {}): DriveFile {
	return {
		id,
		createdAt: BASE_TIME,
		name: `${id}.png`,
		type: 'image/png',
		url: `https://local.example/files/${id}.png`,
		...overrides,
	} as unknown as DriveFile;
}

function makeChannel(id: string, overrides: Partial<Channel> = {}): Channel {
	return {
		id,
		createdAt: BASE_TIME,
		lastNotedAt: LATER_TIME,
		userId: 'owner1',
		user: null,
		name: `Channel ${id}`,
		description: `Description ${id}`,
		bannerId: null,
		banner: null,
		notesCount: 10,
		usersCount: 5,
		...overrides,
	} as unknown as Channel;
}

describe('UserEntityService unread helpers and packOne deduplication', () => {
	function createService(opts: {
		usersById?: Record<string, User>;
		profilesByUserId?: Record<string, UserProfile>;
		mutings?: Array<{ muterId: string; muteeId: string }>;
		securityKeys?: Array<{ id: string; userId: string; name: string; lastUsed: Date }>;
		channelFollowings?: Array<{ followerId: string; followeeId: string }>;
		noteUnreads?: Array<{
			id: string;
			userId: string;
			isSpecified?: boolean;
			isMentioned?: boolean;
			noteChannelId?: string | null;
		}>;
		unreadNotifications?: Array<{ id: string; notifieeId: string; notifierId: string | null }>;
		unreadMessages?: Array<{ recipientId: string; userId: string }>;
		followRequests?: Array<{ id: string; followeeId: string }>;
	} = {}) {
		const usersById = opts.usersById ?? {};
		const profilesByUserId = opts.profilesByUserId ?? {};
		const mutings = opts.mutings ?? [];
		const securityKeys = opts.securityKeys ?? [];
		const channelFollowings = opts.channelFollowings ?? [];
		const noteUnreads = opts.noteUnreads ?? [];
		const unreadNotifications = opts.unreadNotifications ?? [];
		const unreadMessages = opts.unreadMessages ?? [];
		const followRequests = opts.followRequests ?? [];

		const usersFind = jest.fn(async (query: { where: { id: unknown } }) => {
			const ids = extractInValues<string>(query.where.id);
			return ids.map(id => usersById[id]).filter((u): u is User => u != null);
		});
		const usersFindOneOrFail = jest.fn(async (query: { where: { id: string } }) => {
			const found = usersById[query.where.id];
			if (!found) throw new Error(`User not found: ${query.where.id}`);
			return found;
		});

		const securityKeysFind = jest.fn(async (query: { where: { userId: unknown } }) => {
			const ids = typeof query.where.userId === 'string'
				? [query.where.userId]
				: extractInValues<string>(query.where.userId);
			const idSet = new Set(ids);
			return securityKeys
				.filter(k => idSet.has(k.userId))
				.map(k => ({ id: k.id, userId: k.userId, name: k.name, lastUsed: k.lastUsed } as UserSecurityKey));
		});
		const securityKeysCountBy = jest.fn(async (where: { userId: string }) => (
			securityKeys.filter(k => k.userId === where.userId).length
		));
		const securityKeysCreateQueryBuilder = jest.fn(() => {
			let userIds: string[] = [];
			const qb = {
				select: () => qb,
				distinct: () => qb,
				where: (_sql: string, params: { userIds: string[] }) => {
					userIds = params.userIds;
					return qb;
				},
				getRawMany: async () => {
					const userIdSet = new Set(userIds);
					const matched = new Set(securityKeys.filter(k => userIdSet.has(k.userId)).map(k => k.userId));
					return Array.from(matched).map(id => ({ id }));
				},
			};
			return qb;
		});

		const makeEmptyRawQb = () => {
			const qb = {
				select: () => qb,
				where: () => qb,
				andWhere: () => qb,
				getRawMany: async () => [],
			};
			return qb;
		};

		const followingsCount = jest.fn(async () => 0);
		const followRequestsCount = jest.fn(async () => 0);
		const followRequestsFindOne = jest.fn(async (query: { where: { followeeId: string }; select?: { id: boolean } }) => {
			const found = followRequests.find(r => r.followeeId === query.where.followeeId);
			return found ? ({ id: found.id } as FollowRequest) : null;
		});
		const blockingsCount = jest.fn(async () => 0);

		const mutingsFindBy = jest.fn(async (where: { muterId: string }) => (
			mutings
				.filter(m => m.muterId === where.muterId)
				.map(m => ({ muterId: m.muterId, muteeId: m.muteeId } as Muting))
		));
		const mutingsFind = jest.fn(async (query: { where: { muterId: string }; select?: { muteeId: boolean } }) => (
			mutings
				.filter(m => m.muterId === query.where.muterId)
				.map(m => ({ muteeId: m.muteeId } as Muting))
		));
		const mutingsCount = jest.fn(async () => 0);

		const noteUnreadsFindOne = jest.fn(async (query: {
			where: {
				userId: string;
				isSpecified?: boolean;
				isMentioned?: boolean;
				noteChannelId?: unknown;
			};
			order?: Record<string, string>;
			select?: { id: boolean };
		}) => {
			const channelIds = query.where.noteChannelId != null
				? new Set(extractInValues<string>(query.where.noteChannelId))
				: null;
			const found = noteUnreads.find(u => (
				u.userId === query.where.userId &&
				(query.where.isSpecified === undefined || u.isSpecified === query.where.isSpecified) &&
				(query.where.isMentioned === undefined || u.isMentioned === query.where.isMentioned) &&
				(channelIds === null || (u.noteChannelId != null && channelIds.has(u.noteChannelId)))
			));
			return found ? ({ id: found.id } as NoteUnread) : null;
		});

		const channelFollowingsFind = jest.fn(async (query: { where: { followerId: string }; select?: { followeeId: boolean } }) => (
			channelFollowings
				.filter(cf => cf.followerId === query.where.followerId)
				.map(cf => ({ followeeId: cf.followeeId } as ChannelFollowing))
		));

		const notificationsFindOne = jest.fn(async (query: {
			where: { notifieeId: string; notifierId?: unknown; isRead: boolean };
			order?: Record<string, string>;
			select?: { id: boolean };
		}) => {
			const excluded = query.where.notifierId != null
				? new Set(extractInValues<string>(query.where.notifierId))
				: new Set<string>();
			const found = unreadNotifications.find(n => (
				n.notifieeId === query.where.notifieeId &&
				(n.notifierId == null || !excluded.has(n.notifierId))
			));
			return found ? ({ id: found.id } as Notification) : null;
		});

		const userNotePiningsCreateQueryBuilder = jest.fn(() => {
			const qb = {
				where: () => qb,
				innerJoinAndSelect: () => qb,
				orderBy: () => qb,
				getMany: async () => [],
			};
			return qb;
		});

		const userProfilesFindBy = jest.fn(async (where: { userId: unknown }) => {
			const ids = extractInValues<string>(where.userId);
			return ids.map(id => profilesByUserId[id]).filter((p): p is UserProfile => p != null);
		});
		const userProfilesFindOneByOrFail = jest.fn(async (where: { userId: string }) => {
			const found = profilesByUserId[where.userId];
			if (!found) throw new Error(`Profile not found: ${where.userId}`);
			return found;
		});

		const announcementReadsFindBy = jest.fn(async () => []);
		const announcementsCountBy = jest.fn(async () => 0);

		const messagingMessagesCount = jest.fn(async (query: {
			where: { recipientId: string; isRead: boolean; userId?: unknown };
			take?: number;
		}) => {
			const excluded = query.where.userId != null
				? new Set(extractInValues<string>(query.where.userId))
				: new Set<string>();
			return unreadMessages.filter(m => (
				m.recipientId === query.where.recipientId && !excluded.has(m.userId)
			)).length;
		});
		const userGroupJoiningsFindBy = jest.fn(async () => []);

		const moduleRef = createModuleRef({
			NoteEntityService: { packMany: jest.fn(async () => []) },
			DriveFileEntityService: { getPublicUrl: jest.fn((f: DriveFile) => f.url) },
			PageEntityService: { pack: jest.fn(async () => null) },
			CustomEmojiService: {
				populateEmojis: jest.fn(async () => []),
				prefetchEmojis: jest.fn(async () => {}),
			},
			AntennaService: {
				getAntennas: jest.fn(async () => []),
				hasUnreadNote: jest.fn(async () => false),
			},
		});

		const service = new UserEntityService(
			moduleRef,
			TEST_CONFIG,
			{ find: usersFind, findOneOrFail: usersFindOneOrFail } as never,
			{
				find: securityKeysFind,
				countBy: securityKeysCountBy,
				createQueryBuilder: securityKeysCreateQueryBuilder,
			} as never,
			{ count: followingsCount, createQueryBuilder: jest.fn(makeEmptyRawQb) } as never,
			{ count: followRequestsCount, findOne: followRequestsFindOne, createQueryBuilder: jest.fn(makeEmptyRawQb) } as never,
			{ count: blockingsCount, createQueryBuilder: jest.fn(makeEmptyRawQb) } as never,
			{ findBy: mutingsFindBy, find: mutingsFind, count: mutingsCount, createQueryBuilder: jest.fn(makeEmptyRawQb) } as never,
			{ findBy: jest.fn(async () => []), findOneBy: jest.fn(async () => null) } as never,
			{ findOne: noteUnreadsFindOne } as never,
			{ find: channelFollowingsFind } as never,
			{ findOne: notificationsFindOne } as never,
			{ createQueryBuilder: userNotePiningsCreateQueryBuilder } as never,
			{ findBy: userProfilesFindBy, findOneByOrFail: userProfilesFindOneByOrFail } as never,
			{ findBy: jest.fn(async () => []), findOneBy: jest.fn(async () => null) } as never,
			{ findBy: announcementReadsFindBy } as never,
			{ count: messagingMessagesCount } as never,
			{ findBy: userGroupJoiningsFindBy } as never,
			{ countBy: announcementsCountBy } as never,
			{} as never,
		);
		service.onModuleInit();

		return {
			service,
			mutingsFindBy,
			mutingsFind,
			securityKeysFind,
			securityKeysCountBy,
			channelFollowingsFind,
			noteUnreadsFindOne,
			notificationsFindOne,
			messagingMessagesCount,
			followRequestsFindOne,
		};
	}

	it('getHasUnreadMessagingMessage handles unprefetched (empty & non-empty mutes) and prefetched mutedUserIds', async () => {
		const hEmpty = createService({
			mutings: [],
			unreadMessages: [],
		});
		expect(await hEmpty.service.getHasUnreadMessagingMessage('me')).toBe(false);
		expect(hEmpty.mutingsFindBy).toHaveBeenCalledTimes(1);
		expect(hEmpty.mutingsFindBy).toHaveBeenCalledWith({ muterId: 'me' });
		expect(hEmpty.messagingMessagesCount.mock.calls[0][0].where.userId).toBeUndefined();

		const hMuted = createService({
			mutings: [{ muterId: 'me', muteeId: 'muted1' }],
			unreadMessages: [
				{ recipientId: 'me', userId: 'muted1' },
				{ recipientId: 'me', userId: 'friend1' },
			],
		});
		expect(await hMuted.service.getHasUnreadMessagingMessage('me')).toBe(true);
		expect(hMuted.mutingsFindBy).toHaveBeenCalledTimes(1);
		expect(extractInValues<string>(hMuted.messagingMessagesCount.mock.calls[0][0].where.userId)).toEqual(['muted1']);

		// Prefetched non-empty mutes skips mutingsRepository.findBy.
		hMuted.mutingsFindBy.mockClear();
		hMuted.messagingMessagesCount.mockClear();
		expect(await hMuted.service.getHasUnreadMessagingMessage('me', Promise.resolve(['muted1', 'friend1']))).toBe(false);
		expect(hMuted.mutingsFindBy).not.toHaveBeenCalled();
		expect(extractInValues<string>(hMuted.messagingMessagesCount.mock.calls[0][0].where.userId)).toEqual(['muted1', 'friend1']);

		// Prefetched empty mutes skips mutingsRepository.findBy and omits userId filter.
		hMuted.messagingMessagesCount.mockClear();
		expect(await hMuted.service.getHasUnreadMessagingMessage('me', Promise.resolve([]))).toBe(true);
		expect(hMuted.mutingsFindBy).not.toHaveBeenCalled();
		expect(hMuted.messagingMessagesCount.mock.calls[0][0].where.userId).toBeUndefined();
	});

	it('getHasUnreadNotification handles unprefetched (empty & non-empty mutes) and prefetched mutedUserIds', async () => {
		const hEmpty = createService({
			mutings: [],
			unreadNotifications: [],
		});
		expect(await hEmpty.service.getHasUnreadNotification('me')).toBe(false);
		expect(hEmpty.mutingsFindBy).toHaveBeenCalledTimes(1);
		expect(hEmpty.notificationsFindOne.mock.calls[0][0].where.notifierId).toBeUndefined();

		const hMuted = createService({
			mutings: [{ muterId: 'me', muteeId: 'muted1' }],
			unreadNotifications: [
				{ id: 'n1', notifieeId: 'me', notifierId: 'muted1' },
				{ id: 'n2', notifieeId: 'me', notifierId: 'friend1' },
			],
		});
		expect(await hMuted.service.getHasUnreadNotification('me')).toBe(true);
		expect(hMuted.mutingsFindBy).toHaveBeenCalledTimes(1);
		expect(extractInValues<string>(hMuted.notificationsFindOne.mock.calls[0][0].where.notifierId)).toEqual(['muted1']);

		// Prefetched non-empty mutes skips mutingsRepository.findBy.
		hMuted.mutingsFindBy.mockClear();
		hMuted.notificationsFindOne.mockClear();
		expect(await hMuted.service.getHasUnreadNotification('me', Promise.resolve(['muted1', 'friend1']))).toBe(false);
		expect(hMuted.mutingsFindBy).not.toHaveBeenCalled();
		expect(extractInValues<string>(hMuted.notificationsFindOne.mock.calls[0][0].where.notifierId)).toEqual(['muted1', 'friend1']);

		// Prefetched empty mutes skips mutingsRepository.findBy and omits notifierId filter.
		hMuted.notificationsFindOne.mockClear();
		expect(await hMuted.service.getHasUnreadNotification('me', Promise.resolve([]))).toBe(true);
		expect(hMuted.mutingsFindBy).not.toHaveBeenCalled();
		expect(hMuted.notificationsFindOne.mock.calls[0][0].where.notifierId).toBeUndefined();
	});

	it('getHasUnreadChannel skips note_unread when 0 channels followed and uses ordered findOne when >=1 followed', async () => {
		const hNoChannels = createService({
			channelFollowings: [],
			noteUnreads: [{ id: 'nu1', userId: 'me', noteChannelId: 'ch1' }],
		});
		expect(await hNoChannels.service.getHasUnreadChannel('me')).toBe(false);
		expect(hNoChannels.channelFollowingsFind).toHaveBeenCalledWith({
			where: { followerId: 'me' },
			select: { followeeId: true },
		});
		expect(hNoChannels.noteUnreadsFindOne).not.toHaveBeenCalled();

		const hUnread = createService({
			channelFollowings: [
				{ followerId: 'me', followeeId: 'ch1' },
				{ followerId: 'me', followeeId: 'ch2' },
			],
			noteUnreads: [{ id: 'nu1', userId: 'me', noteChannelId: 'ch2' }],
		});
		expect(await hUnread.service.getHasUnreadChannel('me')).toBe(true);
		expect(hUnread.noteUnreadsFindOne).toHaveBeenCalledTimes(1);
		const callArg = hUnread.noteUnreadsFindOne.mock.calls[0][0];
		expect(callArg.where.userId).toBe('me');
		expect(extractInValues<string>(callArg.where.noteChannelId)).toEqual(['ch1', 'ch2']);
		expect(callArg.order).toEqual({ noteChannelId: 'ASC', id: 'ASC' });
		expect(callArg.select).toEqual({ id: true });

		const hRead = createService({
			channelFollowings: [{ followerId: 'me', followeeId: 'ch1' }],
			noteUnreads: [{ id: 'nu1', userId: 'me', noteChannelId: 'ch_other' }],
		});
		expect(await hRead.service.getHasUnreadChannel('me')).toBe(false);
	});

	it('getHasPendingReceivedFollowRequest uses findOne with select id and returns true/false', async () => {
		const hHas = createService({
			followRequests: [{ id: 'fr1', followeeId: 'me' }],
		});
		expect(await hHas.service.getHasPendingReceivedFollowRequest('me')).toBe(true);
		expect(hHas.followRequestsFindOne).toHaveBeenCalledWith({
			where: { followeeId: 'me' },
			select: { id: true },
		});

		const hNone = createService({ followRequests: [] });
		expect(await hNone.service.getHasPendingReceivedFollowRequest('me')).toBe(false);
	});

	it('packOne deduplicates mutings and securityKeys queries and uses ordered findOne for unread flags', async () => {
		const meUser = makeUser('me');
		const otherUser = makeUser('other');
		const key1 = { id: 'k1', userId: 'me', name: 'YubiKey', lastUsed: BASE_TIME };

		// 1. detail: true, isMe: true, includeSecrets: true, twoFactorEnabled: true, >=1 keys, >=1 mutes, unread flags true.
		const hFull = createService({
			usersById: { me: meUser, other: otherUser },
			profilesByUserId: {
				me: makeProfile('me', { twoFactorEnabled: true }),
				other: makeProfile('other', { twoFactorEnabled: false }),
			},
			mutings: [{ muterId: 'me', muteeId: 'muted1' }],
			securityKeys: [key1],
			channelFollowings: [{ followerId: 'me', followeeId: 'ch1' }],
			noteUnreads: [
				{ id: 'nu_spec', userId: 'me', isSpecified: true, isMentioned: false, noteChannelId: null },
				{ id: 'nu_ment', userId: 'me', isSpecified: false, isMentioned: true, noteChannelId: null },
				{ id: 'nu_chan', userId: 'me', isSpecified: false, isMentioned: false, noteChannelId: 'ch1' },
			],
			followRequests: [{ id: 'fr1', followeeId: 'me' }],
		});

		const packedMe = await hFull.service.pack<true, true>(meUser, { id: 'me' }, { detail: true, includeSecrets: true });
		expect(packedMe.securityKeys).toBe(true);
		expect(packedMe.securityKeysList).toEqual([key1]);
		expect(packedMe.hasUnreadSpecifiedNotes).toBe(true);
		expect(packedMe.hasUnreadMentions).toBe(true);
		expect(packedMe.hasUnreadChannel).toBe(true);
		expect(packedMe.hasPendingReceivedFollowRequest).toBe(true);
		expect(hFull.mutingsFind).toHaveBeenCalledTimes(1);
		expect(hFull.mutingsFind).toHaveBeenCalledWith({
			where: { muterId: 'me' },
			select: { muteeId: true },
		});
		expect(hFull.mutingsFindBy).not.toHaveBeenCalled();
		expect(hFull.securityKeysFind).toHaveBeenCalledTimes(1);
		expect(hFull.securityKeysCountBy).not.toHaveBeenCalled();
		expect(hFull.noteUnreadsFindOne).toHaveBeenCalledWith({
			where: { userId: 'me', isSpecified: true },
			order: { id: 'DESC' },
			select: { id: true },
		});
		expect(hFull.noteUnreadsFindOne).toHaveBeenCalledWith({
			where: { userId: 'me', isMentioned: true },
			order: { id: 'DESC' },
			select: { id: true },
		});

		// 2. detail: false (covers opts.detail false branches on mutedUserIdsPromise & securityKeysListPromise).
		const packedLite = await hFull.service.pack(meUser, { id: 'me' }, { detail: false });
		expect(packedLite.id).toBe('me');

		// 3. detail: true, isMe: false (covers isMe false branch on mutedUserIdsPromise).
		const packedOther = await hFull.service.pack<false, true>(otherUser, { id: 'me' }, { detail: true });
		expect(packedOther.id).toBe('other');
		expect(packedOther.securityKeys).toBe(false);

		// 4. detail: true, isMe: true, includeSecrets: true, twoFactorEnabled: true, 0 keys, unread flags false.
		const hZeroKeys = createService({
			profilesByUserId: { me: makeProfile('me', { twoFactorEnabled: true }) },
			securityKeys: [],
		});
		const packedZero = await hZeroKeys.service.pack<true, true>(meUser, { id: 'me' }, { detail: true, includeSecrets: true });
		expect(packedZero.securityKeys).toBe(false);
		expect(packedZero.securityKeysList).toEqual([]);
		expect(packedZero.hasUnreadSpecifiedNotes).toBe(false);
		expect(packedZero.hasUnreadMentions).toBe(false);
		expect(hZeroKeys.securityKeysFind).toHaveBeenCalledTimes(1);
		expect(hZeroKeys.securityKeysCountBy).not.toHaveBeenCalled();

		// 5. detail: true, isMe: true, includeSecrets: false, twoFactorEnabled: true (exercises countBy fallback).
		const hNoSecretsHasKey = createService({
			profilesByUserId: { me: makeProfile('me', { twoFactorEnabled: true }) },
			securityKeys: [key1],
		});
		const packedNoSecrets = await hNoSecretsHasKey.service.pack<true, true>(meUser, { id: 'me' }, { detail: true, includeSecrets: false });
		expect(packedNoSecrets.securityKeys).toBe(true);
		expect(hNoSecretsHasKey.securityKeysFind).not.toHaveBeenCalled();
		expect(hNoSecretsHasKey.securityKeysCountBy).toHaveBeenCalledTimes(1);
		expect(hNoSecretsHasKey.securityKeysCountBy).toHaveBeenCalledWith({ userId: 'me' });

		// 6. detail: true, isMe: true, includeSecrets: true, twoFactorEnabled: false.
		const hNo2fa = createService({
			profilesByUserId: { me: makeProfile('me', { twoFactorEnabled: false }) },
			securityKeys: [key1],
		});
		const packedNo2fa = await hNo2fa.service.pack<true, true>(meUser, { id: 'me' }, { detail: true, includeSecrets: true });
		expect(packedNo2fa.securityKeys).toBe(false);
		expect(packedNo2fa.securityKeysList).toEqual([]);
		expect(hNo2fa.securityKeysFind).not.toHaveBeenCalled();
		expect(hNo2fa.securityKeysCountBy).not.toHaveBeenCalled();
	});

	it('packMany exercises hint.securityKeysList undefined (detail: false) and populated (detail + includeSecrets + 2FA)', async () => {
		const meUser = makeUser('me');
		const u2 = makeUser('u2');
		const key1 = { id: 'k1', userId: 'me', name: 'Key 1', lastUsed: BASE_TIME };

		const h = createService({
			usersById: { me: meUser, u2 },
			profilesByUserId: {
				me: makeProfile('me', { twoFactorEnabled: true }),
				u2: makeProfile('u2', { twoFactorEnabled: true }),
			},
			securityKeys: [key1],
		});

		// detail: false passes hint without hint.securityKeysList.
		const liteMany = await h.service.packMany([meUser], { id: 'me' }, { detail: false });
		expect(liteMany.map(u => u.id)).toEqual(['me']);

		// detail: true + includeSecrets: true populates hint.securityKeysList and hint.hasSecurityKeys.
		const detailedMany = await h.service.packMany([meUser, u2], { id: 'me' }, { detail: true, includeSecrets: true });
		expect(detailedMany).toHaveLength(2);
		expect(detailedMany[0].securityKeys).toBe(true);
		expect((detailedMany[0] as Packed<'MeDetailed'>).securityKeysList).toEqual([
			{ id: 'k1', name: 'Key 1', lastUsed: BASE_TIME },
		]);
		expect(detailedMany[1].securityKeys).toBe(false);
		expect((detailedMany[1] as Packed<'MeDetailed'>).securityKeysList).toEqual([]);
		// Security keys fetched once in batch by packMany, never re-fetched in packOne.
		expect(h.securityKeysFind).toHaveBeenCalledTimes(1);
		expect(h.securityKeysCountBy).not.toHaveBeenCalled();
	});
});

describe('ChannelEntityService', () => {
	function createService(opts: {
		channelsById?: Record<string, Channel>;
		driveFilesById?: Record<string, DriveFile>;
		unreadByUser?: Record<string, string[]>;
		followingByUser?: Record<string, string[]>;
	} = {}) {
		const channelsById = opts.channelsById ?? {};
		const driveFilesById = opts.driveFilesById ?? {};
		const unreadByUser = opts.unreadByUser ?? {};
		const followingByUser = opts.followingByUser ?? {};

		const channelsFindBy = jest.fn(async (where: { id: unknown }) => {
			const ids = extractInValues<string>(where.id);
			return ids.map(id => channelsById[id]).filter((c): c is Channel => c != null);
		});
		const channelsFindOneByOrFail = jest.fn(async (where: { id: string }) => {
			const found = channelsById[where.id];
			if (!found) throw new Error(`Channel not found: ${where.id}`);
			return found;
		});

		const driveFilesFindBy = jest.fn(async (where: { id: unknown }) => {
			const ids = extractInValues<string>(where.id);
			return ids.map(id => driveFilesById[id]).filter((f): f is DriveFile => f != null);
		});

		const noteUnreadsQuery = jest.fn(async (_sql: string, params: [string, string[]]) => {
			const [meId, channelIds] = params;
			const unreadSet = new Set(unreadByUser[meId] ?? []);
			return channelIds
				.filter(id => unreadSet.has(id))
				.map(channelId => ({ channelId }));
		});

		const channelFollowingsCreateQueryBuilder = jest.fn(() => {
			let followerId = '';
			let channelIds: string[] = [];
			const qb = {
				select: () => qb,
				where: (_sql: string, params: { followerId: string }) => {
					followerId = params.followerId;
					return qb;
				},
				andWhere: (_sql: string, params: { channelIds: string[] }) => {
					channelIds = params.channelIds;
					return qb;
				},
				getRawMany: async () => {
					const followingSet = new Set(followingByUser[followerId] ?? []);
					return channelIds
						.filter(id => followingSet.has(id))
						.map(channelId => ({ channelId }));
				},
			};
			return qb;
		});

		const getPublicUrl = jest.fn((file: DriveFile, _isThumb: boolean) => `https://cdn.example/${file.id}.png`);

		const service = new ChannelEntityService(
			{ findBy: channelsFindBy, findOneByOrFail: channelsFindOneByOrFail } as never,
			{ createQueryBuilder: channelFollowingsCreateQueryBuilder } as never,
			{ query: noteUnreadsQuery } as never,
			{ findBy: driveFilesFindBy } as never,
			{} as never,
			{ getPublicUrl } as never,
		);

		return {
			service,
			channelsFindBy,
			channelsFindOneByOrFail,
			driveFilesFindBy,
			noteUnreadsQuery,
			channelFollowingsCreateQueryBuilder,
			getPublicUrl,
		};
	}

	it('returns [] with zero DB calls for packMany([]) and omits user flags when me is null/undefined', async () => {
		const chNoBanner = makeChannel('ch1', { bannerId: null, lastNotedAt: null });
		const {
			service,
			channelsFindBy,
			driveFilesFindBy,
			noteUnreadsQuery,
			channelFollowingsCreateQueryBuilder,
		} = createService();

		expect(await service.packMany([])).toEqual([]);
		expect(channelsFindBy).not.toHaveBeenCalled();
		expect(driveFilesFindBy).not.toHaveBeenCalled();
		expect(noteUnreadsQuery).not.toHaveBeenCalled();
		expect(channelFollowingsCreateQueryBuilder).not.toHaveBeenCalled();

		const anonPacked = await service.packMany([chNoBanner], null);
		expect(channelsFindBy).not.toHaveBeenCalled();
		expect(driveFilesFindBy).not.toHaveBeenCalled();
		expect(noteUnreadsQuery).not.toHaveBeenCalled();
		expect(channelFollowingsCreateQueryBuilder).not.toHaveBeenCalled();
		expect(anonPacked).toEqual([{
			id: 'ch1',
			createdAt: BASE_TIME.toISOString(),
			lastNotedAt: null,
			name: 'Channel ch1',
			description: 'Description ch1',
			userId: 'owner1',
			bannerUrl: null,
			usersCount: 5,
			notesCount: 10,
		}]);
		expect('isFollowing' in anonPacked[0]).toBe(false);
		expect('hasUnreadNote' in anonPacked[0]).toBe(false);
	});

	it('batches channels, banners (valid/null/orphaned), unnest EXISTS unreads, and followings in packMany', async () => {
		const banner1 = makeDriveFile('b1');
		const ch1 = makeChannel('ch1', { bannerId: 'b1', lastNotedAt: LATER_TIME });
		const ch2 = makeChannel('ch2', { bannerId: 'b_orphaned', lastNotedAt: null });
		const ch3 = makeChannel('ch3', { bannerId: null, lastNotedAt: LATER_TIME });

		const {
			service,
			channelsFindBy,
			channelsFindOneByOrFail,
			driveFilesFindBy,
			noteUnreadsQuery,
			channelFollowingsCreateQueryBuilder,
			getPublicUrl,
		} = createService({
			channelsById: { ch2, ch3 },
			driveFilesById: { b1: banner1 },
			unreadByUser: { me: ['ch1', 'ch3'] },
			followingByUser: { me: ['ch1', 'ch2'] },
		});

		const packed = await service.packMany([ch1, 'ch2', 'ch3', 'ch2'], { id: 'me' });

		expect(channelsFindBy).toHaveBeenCalledTimes(1);
		expect(extractInValues<string>(channelsFindBy.mock.calls[0][0].id)).toEqual(['ch2', 'ch3']);
		expect(channelsFindOneByOrFail).not.toHaveBeenCalled();

		expect(driveFilesFindBy).toHaveBeenCalledTimes(1);
		expect(extractInValues<string>(driveFilesFindBy.mock.calls[0][0].id)).toEqual(['b1', 'b_orphaned']);
		expect(getPublicUrl).toHaveBeenCalledTimes(1);
		expect(getPublicUrl).toHaveBeenCalledWith(banner1, false);

		expect(noteUnreadsQuery).toHaveBeenCalledTimes(1);
		expect(noteUnreadsQuery.mock.calls[0][0]).toContain('unnest($2::varchar[])');
		expect(noteUnreadsQuery.mock.calls[0][0]).toContain('WHERE EXISTS');
		expect(noteUnreadsQuery.mock.calls[0][1]).toEqual(['me', ['ch1', 'ch2', 'ch3']]);

		expect(channelFollowingsCreateQueryBuilder).toHaveBeenCalledTimes(1);

		expect(packed).toEqual([
			{
				id: 'ch1',
				createdAt: BASE_TIME.toISOString(),
				lastNotedAt: LATER_TIME.toISOString(),
				name: 'Channel ch1',
				description: 'Description ch1',
				userId: 'owner1',
				bannerUrl: 'https://cdn.example/b1.png',
				usersCount: 5,
				notesCount: 10,
				isFollowing: true,
				hasUnreadNote: true,
			},
			{
				id: 'ch2',
				createdAt: BASE_TIME.toISOString(),
				lastNotedAt: null,
				name: 'Channel ch2',
				description: 'Description ch2',
				userId: 'owner1',
				bannerUrl: null,
				usersCount: 5,
				notesCount: 10,
				isFollowing: true,
				hasUnreadNote: false,
			},
			{
				id: 'ch3',
				createdAt: BASE_TIME.toISOString(),
				lastNotedAt: LATER_TIME.toISOString(),
				name: 'Channel ch3',
				description: 'Description ch3',
				userId: 'owner1',
				bannerUrl: null,
				usersCount: 5,
				notesCount: 10,
				isFollowing: false,
				hasUnreadNote: true,
			},
			{
				id: 'ch2',
				createdAt: BASE_TIME.toISOString(),
				lastNotedAt: null,
				name: 'Channel ch2',
				description: 'Description ch2',
				userId: 'owner1',
				bannerUrl: null,
				usersCount: 5,
				notesCount: 10,
				isFollowing: true,
				hasUnreadNote: false,
			},
		]);
	});

	it('falls back to findOneByOrFail for missing string IDs and delegates pack() to packMany()', async () => {
		const ch1 = makeChannel('ch1');
		const chLate = makeChannel('ch_late');
		const { service, channelsFindOneByOrFail } = createService({
			channelsById: { ch1 },
			unreadByUser: { me: ['ch1'] },
			followingByUser: { me: ['ch1'] },
		});

		await expect(service.packMany(['missing_ch'])).rejects.toThrow('Channel not found: missing_ch');
		expect(channelsFindOneByOrFail).toHaveBeenCalledWith({ id: 'missing_ch' });

		channelsFindOneByOrFail.mockImplementationOnce(async (where: { id: string }) => {
			if (where.id === 'ch_late') return chLate;
			throw new Error(`Unexpected id: ${where.id}`);
		});
		const packedLate = await service.packMany(['ch1', 'ch_late']);
		expect(packedLate.map(c => c.id)).toEqual(['ch1', 'ch_late']);

		const singlePacked = await service.pack(ch1, { id: 'me' });
		expect(singlePacked.id).toBe('ch1');
		expect(singlePacked.isFollowing).toBe(true);
		expect(singlePacked.hasUnreadNote).toBe(true);
	});
});

describe('Channel list endpoints use ChannelEntityService.packMany', () => {
	it('wires channels/featured, channels/followed, and channels/owned to packMany', async () => {
		const me = makeUser('me') as unknown as CacheableLocalUser;
		const ch1 = makeChannel('ch1');
		const ch2 = makeChannel('ch2');
		const packMany = jest.fn(async (srcs: (string | Channel)[]) => srcs.map(s => ({
			id: typeof s === 'string' ? s : s.id,
		} as Packed<'Channel'>)));

		// channels/featured
		const featuredQb = {
			where: () => featuredQb,
			orderBy: () => featuredQb,
			take: () => featuredQb,
			getMany: async () => [ch1, ch2],
		};
		const featuredEndpoint = new ChannelsFeaturedEndpoint(
			{ createQueryBuilder: () => featuredQb } as never,
			{ packMany } as never,
		);
		const featuredRes = await featuredEndpoint.exec({}, me, null);
		expect(featuredRes.map(c => c.id)).toEqual(['ch1', 'ch2']);
		expect(packMany).toHaveBeenCalledWith([ch1, ch2], me);

		// channels/followed
		packMany.mockClear();
		const followedQb = {
			andWhere: () => followedQb,
			take: () => followedQb,
			getMany: async () => [
				{ id: 'cf1', followeeId: 'ch1', followerId: 'me' },
				{ id: 'cf2', followeeId: 'ch2', followerId: 'me' },
			],
		};
		const followedEndpoint = new ChannelsFollowedEndpoint(
			{ createQueryBuilder: () => followedQb } as never,
			{ packMany } as never,
			{ makePaginationQuery: () => followedQb } as never,
		);
		const followedRes = await followedEndpoint.exec({ limit: 5 }, me, null);
		expect(followedRes.map(c => c.id)).toEqual(['ch1', 'ch2']);
		expect(packMany).toHaveBeenCalledWith(['ch1', 'ch2'], me);

		// channels/owned
		packMany.mockClear();
		const ownedQb = {
			andWhere: () => ownedQb,
			take: () => ownedQb,
			getMany: async () => [ch1],
		};
		const ownedEndpoint = new ChannelsOwnedEndpoint(
			{ createQueryBuilder: () => ownedQb } as never,
			{ packMany } as never,
			{ makePaginationQuery: () => ownedQb } as never,
		);
		const ownedRes = await ownedEndpoint.exec({ limit: 5 }, me, null);
		expect(ownedRes.map(c => c.id)).toEqual(['ch1']);
		expect(packMany).toHaveBeenCalledWith([ch1], me);
	});
});
