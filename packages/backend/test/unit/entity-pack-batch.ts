import { jest } from '@jest/globals';
import { CustomEmojiService } from '@/core/CustomEmojiService.js';
import { ReactionService } from '@/core/ReactionService.js';
import { UtilityService } from '@/core/UtilityService.js';
import { DriveFileEntityService } from '@/core/entities/DriveFileEntityService.js';
import { MessagingMessageEntityService } from '@/core/entities/MessagingMessageEntityService.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { NoteFavoriteEntityService } from '@/core/entities/NoteFavoriteEntityService.js';
import { NoteReactionEntityService } from '@/core/entities/NoteReactionEntityService.js';
import { NotificationEntityService } from '@/core/entities/NotificationEntityService.js';
import type { ModuleRef } from '@nestjs/core';
import type { Config } from '@/config.js';
import type { Packed } from '@/misc/schema.js';
import type { AccessToken } from '@/models/entities/AccessToken.js';
import type { Channel } from '@/models/entities/Channel.js';
import type { DriveFile } from '@/models/entities/DriveFile.js';
import type { Emoji } from '@/models/entities/Emoji.js';
import type { MessagingMessage } from '@/models/entities/MessagingMessage.js';
import type { Note } from '@/models/entities/Note.js';
import type { NoteFavorite } from '@/models/entities/NoteFavorite.js';
import type { NoteReaction } from '@/models/entities/NoteReaction.js';
import type { Notification } from '@/models/entities/Notification.js';
import type { Poll } from '@/models/entities/Poll.js';
import type { PollVote } from '@/models/entities/PollVote.js';
import type { User } from '@/models/entities/User.js';
import type { UserGroup } from '@/models/entities/UserGroup.js';
import type { UserGroupJoining } from '@/models/entities/UserGroupJoining.js';

const BASE_TIME = new Date('2025-01-01T00:00:00.000Z');
const TEST_CONFIG = {
	url: 'https://local.example',
	host: 'local.example',
	mediaProxy: undefined,
	proxyRemoteFiles: false,
} as unknown as Config;

const pureReactionService = Object.create(ReactionService.prototype) as ReactionService;

function extractInValues<T>(op: unknown): T[] {
	if (Array.isArray(op)) return op as T[];
	if (op != null && typeof op === 'object' && 'value' in op && Array.isArray((op as { value: unknown }).value)) {
		return (op as { value: T[] }).value;
	}
	return [];
}

function extractHostValue(op: unknown): string | null {
	if (op == null) return null;
	if (typeof op === 'string') return op;
	if (typeof op === 'object' && 'type' in op && (op as { type: unknown }).type === 'isNull') {
		return null;
	}
	return null;
}

function makeUser(id: string, overrides: Partial<User> = {}): User {
	return {
		id,
		username: `user_${id}`,
		usernameLower: `user_${id}`,
		host: null,
		emojis: [],
		isCat: false,
		...overrides,
	} as unknown as User;
}

function makePackedUser(id: string, overrides: Partial<Packed<'UserLite'>> = {}): Packed<'UserLite'> {
	return {
		id,
		name: `User ${id}`,
		username: `user_${id}`,
		host: null,
		avatarUrl: null,
		avatarBlurhash: null,
		avatarColor: null,
		isCat: false,
		emojis: [],
		onlineStatus: 'offline',
		...overrides,
	} as unknown as Packed<'UserLite'>;
}

function makeDriveFile(id: string, overrides: Partial<DriveFile> = {}): DriveFile {
	return {
		id,
		createdAt: BASE_TIME,
		name: `${id}.png`,
		type: 'image/png',
		md5: 'd41d8cd98f00b204e9800998ecf8427e',
		size: 128,
		isSensitive: false,
		blurhash: null,
		properties: {},
		url: `https://local.example/files/${id}.png`,
		thumbnailUrl: null,
		webpublicUrl: null,
		webpublicType: null,
		comment: null,
		folderId: null,
		userId: null,
		user: null,
		userHost: null,
		uri: null,
		isLink: false,
		...overrides,
	} as unknown as DriveFile;
}

function makePackedDriveFile(id: string): Packed<'DriveFile'> {
	return {
		id,
		createdAt: BASE_TIME.toISOString(),
		name: `${id}.png`,
		type: 'image/png',
		md5: 'd41d8cd98f00b204e9800998ecf8427e',
		size: 128,
		isSensitive: false,
		blurhash: null,
		properties: {},
		url: `https://local.example/files/${id}.png`,
		thumbnailUrl: `https://local.example/files/${id}.png`,
		comment: null,
		folderId: null,
		folder: null,
		userId: null,
		user: null,
	};
}

function makePackedFolder(id: string): Packed<'DriveFolder'> {
	return {
		id,
		createdAt: BASE_TIME.toISOString(),
		name: `folder_${id}`,
		parentId: null,
	};
}

function makeNote(id: string, overrides: Partial<Note> = {}): Note {
	return {
		id,
		createdAt: BASE_TIME,
		replyId: null,
		reply: null,
		renoteId: null,
		renote: null,
		threadId: null,
		text: `note ${id}`,
		name: null,
		cw: null,
		userId: 'u1',
		user: null,
		userHost: null,
		localOnly: false,
		renoteCount: 0,
		repliesCount: 0,
		reactions: {},
		visibility: 'public',
		uri: null,
		url: null,
		fileIds: [],
		attachedFileTypes: [],
		visibleUserIds: [],
		mentions: [],
		mentionedRemoteUsers: '[]',
		emojis: [],
		tags: [],
		hasPoll: false,
		channelId: null,
		channel: null,
		...overrides,
	} as unknown as Note;
}

function makePackedNote(id: string, userId = 'u1'): Packed<'Note'> {
	return {
		id,
		createdAt: BASE_TIME.toISOString(),
		userId,
		user: makePackedUser(userId),
		text: `note ${id}`,
		cw: null,
		visibility: 'public',
		renoteCount: 0,
		repliesCount: 0,
		reactions: {},
		emojis: [],
		fileIds: [],
		files: [],
		replyId: null,
		renoteId: null,
	};
}

function makeFavorite(id: string, noteId: string, overrides: Partial<NoteFavorite> = {}): NoteFavorite {
	return {
		id,
		createdAt: BASE_TIME,
		userId: 'me',
		user: null,
		noteId,
		note: null,
		...overrides,
	} as unknown as NoteFavorite;
}

function makeNoteReaction(id: string, userId: string, noteId: string, overrides: Partial<NoteReaction> = {}): NoteReaction {
	return {
		id,
		createdAt: BASE_TIME,
		userId,
		user: null,
		noteId,
		note: null,
		reaction: 'like',
		...overrides,
	} as unknown as NoteReaction;
}

function makeNotification(id: string, type: Notification['type'], overrides: Partial<Notification> = {}): Notification {
	return {
		id,
		createdAt: BASE_TIME,
		notifieeId: 'me',
		notifiee: null,
		notifierId: 'u1',
		notifier: null,
		type,
		isRead: false,
		noteId: null,
		note: null,
		followRequestId: null,
		followRequest: null,
		userGroupInvitationId: null,
		userGroupInvitation: null,
		reaction: null,
		choice: null,
		customBody: null,
		customHeader: null,
		customIcon: null,
		appAccessTokenId: null,
		appAccessToken: null,
		...overrides,
	} as unknown as Notification;
}

function makeMessage(id: string, overrides: Partial<MessagingMessage> = {}): MessagingMessage {
	return {
		id,
		createdAt: BASE_TIME,
		userId: 'u1',
		user: null,
		recipientId: null,
		recipient: null,
		groupId: null,
		group: null,
		text: `msg ${id}`,
		isRead: false,
		uri: null,
		reads: [],
		fileId: null,
		file: null,
		...overrides,
	} as unknown as MessagingMessage;
}

function makeUserGroup(id: string, overrides: Partial<UserGroup> = {}): UserGroup {
	return {
		id,
		createdAt: BASE_TIME,
		name: `group_${id}`,
		userId: 'owner1',
		user: null,
		isPrivate: false,
		...overrides,
	} as unknown as UserGroup;
}

function makeEmoji(name: string, host: string | null): Emoji {
	const base = host == null ? 'https://local.example' : `https://${host}`;
	return {
		id: `${name}_${host ?? 'local'}`,
		name,
		host,
		originalUrl: `${base}/emoji/${name}.png`,
		publicUrl: `${base}/emoji/${name}.webp`,
	} as unknown as Emoji;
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

describe('CustomEmojiService', () => {
	function createService(dbEmojis: Emoji[] = []) {
		const find = jest.fn(async (opts: { where: Array<{ name: unknown; host: unknown }> }) => {
			const matched: Emoji[] = [];
			for (const cond of opts.where) {
				const names = new Set(extractInValues<string>(cond.name));
				const host = extractHostValue(cond.host);
				for (const emoji of dbEmojis) {
					if (names.has(emoji.name) && emoji.host === host) {
						matched.push(emoji);
					}
				}
			}
			return matched;
		});
		const findOneBy = jest.fn(async (cond: { name: string; host: unknown }) => {
			const host = extractHostValue(cond.host);
			return dbEmojis.find(e => e.name === cond.name && e.host === host) ?? null;
		});

		const service = new CustomEmojiService(
			TEST_CONFIG,
			{} as never,
			{ find, findOneBy } as never,
			{} as never,
			{} as never,
			new UtilityService(TEST_CONFIG),
			pureReactionService,
		);

		return { service, find, findOneBy };
	}

	it('aggregates and deduplicates emojis from notes, replies, renotes, reactions, and users', () => {
		const { service } = createService();

		expect(service.aggregateNoteEmojis([])).toEqual([]);

		const replyNote = makeNote('reply1', {
			userHost: 'reply.example',
			emojis: ['reply_emoji', 'dup_local@local.example', 'invalid emoji!'],
			reactions: {
				'👍': 1,
				':bad!:': 1,
				':reply_react@.:': 2,
				':reply_remote@other.example:': 1,
			},
			user: makeUser('u_reply', { host: 'reply.example', emojis: ['reply_user_emoji'] }),
		});

		const renoteNote = makeNote('renote1', {
			userHost: null,
			emojis: ['renote_emoji'],
			reactions: {
				':renote_react@.:': 1,
			},
			user: makeUser('u_renote', { emojis: ['renote_user_emoji'] }),
		});

		const mainNote = makeNote('n1', {
			userHost: null,
			emojis: ['dup_local', 'dup_local'],
			reactions: {
				'❤️': 1,
				':main_react@.:': 1,
			},
			user: makeUser('u1', { emojis: ['main_user_emoji', 'dup_local'] }),
			reply: replyNote,
			renote: renoteNote,
		});

		const noteWithoutUser = makeNote('n2', {
			userHost: null,
			emojis: [],
			reactions: {},
			user: null,
		});

		// Default options (undefined) includes user emojis.
		const withUsersDefault = service.aggregateNoteEmojis([mainNote, noteWithoutUser]);
		expect(withUsersDefault).toEqual([
			{ name: 'dup_local', host: null },
			{ name: 'main_react', host: null },
			{ name: 'main_user_emoji', host: null },
			{ name: 'renote_emoji', host: null },
			{ name: 'renote_react', host: null },
			{ name: 'renote_user_emoji', host: null },
			{ name: 'reply_emoji', host: 'reply.example' },
			{ name: 'reply_react', host: null },
			{ name: 'reply_remote', host: 'other.example' },
			{ name: 'reply_user_emoji', host: 'reply.example' },
		]);

		// Explicit empty options object defaults includeUserEmojis to true.
		expect(service.aggregateNoteEmojis([mainNote], {})).toEqual(withUsersDefault);
		expect(service.aggregateNoteEmojis([mainNote], { includeUserEmojis: true })).toEqual(withUsersDefault);

		// includeUserEmojis: false omits user emojis from note, renote, and reply.
		const withoutUsers = service.aggregateNoteEmojis([mainNote], { includeUserEmojis: false });
		expect(withoutUsers).toEqual([
			{ name: 'dup_local', host: null },
			{ name: 'main_react', host: null },
			{ name: 'renote_emoji', host: null },
			{ name: 'renote_react', host: null },
			{ name: 'reply_emoji', host: 'reply.example' },
			{ name: 'reply_react', host: null },
			{ name: 'reply_remote', host: 'other.example' },
		]);
	});

	it('prefetches local/remote emojis, deduplicates keys, and negative-caches misses', async () => {
		const localA = makeEmoji('local_a', null);
		const localB = makeEmoji('local_b', null);
		const remoteC = makeEmoji('remote_c', 'remote.example');
		const { service, find, findOneBy } = createService([localA, localB, remoteC]);

		// Empty input performs 0 DB queries.
		await service.prefetchEmojis([]);
		expect(find).not.toHaveBeenCalled();

		// Batch with duplicate uncached keys, multiple local names on same host, remote host, and a missing emoji.
		await service.prefetchEmojis([
			{ name: 'local_a', host: null },
			{ name: 'local_a', host: null },
			{ name: 'local_b', host: null },
			{ name: 'remote_c', host: 'remote.example' },
			{ name: 'missing_x', host: null },
		]);

		expect(find).toHaveBeenCalledTimes(1);
		const firstWhere = find.mock.calls[0][0].where;
		expect(firstWhere).toHaveLength(2);
		const localCond = firstWhere.find(c => extractHostValue(c.host) === null)!;
		const remoteCond = firstWhere.find(c => extractHostValue(c.host) === 'remote.example')!;
		expect(extractInValues<string>(localCond.name)).toEqual(['local_a', 'local_b', 'missing_x']);
		expect(extractInValues<string>(remoteCond.name)).toEqual(['remote_c']);

		// Re-fetching already cached positive and negative (null) entries performs 0 DB queries.
		await service.prefetchEmojis([
			{ name: 'local_a', host: null },
			{ name: 'remote_c', host: 'remote.example' },
			{ name: 'missing_x', host: null },
		]);
		expect(find).toHaveBeenCalledTimes(1);

		// populateEmoji uses both positive and negative cache entries without hitting findOneBy.
		expect(await service.populateEmoji('local_a', null)).toEqual({
			name: 'local_a',
			url: localA.publicUrl,
		});
		expect(await service.populateEmoji('missing_x', null)).toBeNull();
		expect(findOneBy).not.toHaveBeenCalled();

		// A new uncached miss triggers a single DB query returning 0 rows and caches null.
		await service.prefetchEmojis([
			{ name: 'local_a', host: null },
			{ name: 'missing_x', host: null },
			{ name: 'missing_y', host: 'remote.example' },
		]);
		expect(find).toHaveBeenCalledTimes(2);
		expect(find.mock.calls[1][0].where).toHaveLength(1);
		expect(extractInValues<string>(find.mock.calls[1][0].where[0].name)).toEqual(['missing_y']);

		// Negative cache prevents a second query for missing_y.
		await service.prefetchEmojis([{ name: 'missing_y', host: 'remote.example' }]);
		expect(find).toHaveBeenCalledTimes(2);
	});
});

describe('DriveFileEntityService', () => {
	function createService(opts: {
		filesById?: Record<string, DriveFile>;
		omitUserIds?: Set<string>;
		omitFolderIds?: Set<string>;
	} = {}) {
		const filesById = opts.filesById ?? {};
		const omitUserIds = opts.omitUserIds ?? new Set<string>();
		const omitFolderIds = opts.omitFolderIds ?? new Set<string>();

		const findBy = jest.fn(async (where: { id: unknown }) => {
			const ids = extractInValues<string>(where.id);
			return ids.map(id => filesById[id]).filter((f): f is DriveFile => f != null);
		});
		const findOneBy = jest.fn(async (where: { id: string }) => filesById[where.id] ?? null);
		const findOneByOrFail = jest.fn(async (where: { id: string }) => {
			const file = filesById[where.id];
			if (!file) throw new Error(`File not found: ${where.id}`);
			return file;
		});

		const userPack = jest.fn(async (src: string | User) => makePackedUser(typeof src === 'string' ? src : src.id));
		const userPackMany = jest.fn(async (users: (string | User)[]) => users
			.map(u => (typeof u === 'string' ? u : u.id))
			.filter(id => !omitUserIds.has(id))
			.map(id => makePackedUser(id)));
		const folderPack = jest.fn(async (id: string) => {
			if (omitFolderIds.has(id)) throw new Error(`Folder not found: ${id}`);
			return makePackedFolder(id);
		});

		const service = new DriveFileEntityService(
			TEST_CONFIG,
			{} as never,
			{} as never,
			{ findBy, findOneBy, findOneByOrFail } as never,
			{ pack: userPack, packMany: userPackMany } as never,
			new UtilityService(TEST_CONFIG),
			{ pack: folderPack } as never,
		);

		return { service, findBy, findOneBy, findOneByOrFail, userPack, userPackMany, folderPack };
	}

	it('handles pack and packNullable for found, missing, and entity inputs', async () => {
		const f1 = makeDriveFile('f1', { userId: 'u1', folderId: 'dir1' });
		const { service, findOneBy, findOneByOrFail, userPack, folderPack } = createService({
			filesById: { f1 },
		});

		expect(await service.packNullable('missing')).toBeNull();
		expect(findOneBy).toHaveBeenCalledWith({ id: 'missing' });

		const packedFromNullableId = await service.packNullable('f1', { detail: true, withUser: true });
		expect(packedFromNullableId?.id).toBe('f1');
		expect(packedFromNullableId?.folder?.id).toBe('dir1');
		expect(packedFromNullableId?.user?.id).toBe('u1');
		expect(userPack).toHaveBeenCalledWith('u1');
		expect(folderPack).toHaveBeenCalledWith('dir1', { detail: true });

		const packedFromNullableObj = await service.packNullable(f1);
		expect(packedFromNullableObj?.folder).toBeNull();
		expect(packedFromNullableObj?.user).toBeNull();
		expect(packedFromNullableObj?.userId).toBeNull();

		const packedFromId = await service.pack('f1');
		expect(packedFromId.id).toBe('f1');
		expect(findOneByOrFail).toHaveBeenCalledWith({ id: 'f1' });

		const packedFromObj = await service.pack(f1, { self: true });
		expect(packedFromObj.url).toBe(f1.url);
	});

	it('handles empty, all-missing, and mixed string/entity inputs in packMany', async () => {
		const f1 = makeDriveFile('f1');
		const f2 = makeDriveFile('f2');
		const { service, findBy, userPackMany, folderPack } = createService({
			filesById: { f1, f2 },
		});

		expect(await service.packMany([])).toEqual([]);
		expect(findBy).not.toHaveBeenCalled();

		// All missing IDs (and a defensive null entry) resolve to empty array.
		expect(await service.packMany(['missing1', null as unknown as DriveFile])).toEqual([]);
		expect(findBy).toHaveBeenCalledTimes(1);

		// Mixed entities, duplicate string IDs, and missing ID preserve order/duplicates and omit missing.
		const packed = await service.packMany([f1, 'f2', 'missing2', 'f2']);
		expect(packed.map(p => p.id)).toEqual(['f1', 'f2', 'f2']);
		expect(extractInValues<string>(findBy.mock.calls[1][0].id)).toEqual(['f2', 'missing2']);
		expect(userPackMany).not.toHaveBeenCalled();
		expect(folderPack).not.toHaveBeenCalled();
	});

	it('deduplicates and upgrades users under withUser and skips user batching under detail-only', async () => {
		const u1NoAvatar = makeUser('u1');
		const u1NoAvatar2 = makeUser('u1');
		const u1WithAvatar = makeUser('u1', { avatar: makeDriveFile('av1') });
		const u2Direct = makeUser('u2');

		const files = [
			makeDriveFile('f1', { userId: 'u1', user: null }),
			makeDriveFile('f2', { userId: 'u1', user: null }),
			makeDriveFile('f3', { userId: 'u1', user: u1NoAvatar }),
			makeDriveFile('f4', { userId: 'u1', user: u1NoAvatar2 }),
			makeDriveFile('f5', { userId: 'u1', user: u1WithAvatar }),
			makeDriveFile('f6', { userId: 'u1', user: u1NoAvatar }),
			makeDriveFile('f7', { userId: 'u2', user: u2Direct }),
			makeDriveFile('f8', { userId: null, user: null }),
		];

		const { service, userPackMany, folderPack } = createService();
		const packedWithUsers = await service.packMany(files, { withUser: true });

		expect(userPackMany).toHaveBeenCalledTimes(1);
		expect(userPackMany).toHaveBeenCalledWith([u1WithAvatar, u2Direct], null, { detail: false });
		expect(folderPack).not.toHaveBeenCalled();
		expect(packedWithUsers[0].user?.id).toBe('u1');
		expect(packedWithUsers[1].user?.id).toBe('u1');
		expect(packedWithUsers[0].user).not.toBe(packedWithUsers[1].user);
		expect(packedWithUsers[7].user).toBeNull();
		expect(packedWithUsers[7].userId).toBeNull();

		// detail: true without withUser skips userEntityService.packMany (covers line 279 branch).
		userPackMany.mockClear();
		const folderFiles = [
			makeDriveFile('ff1', { folderId: 'dir1', userId: 'u1' }),
			makeDriveFile('ff2', { folderId: 'dir1', userId: 'u2' }),
			makeDriveFile('ff3', { folderId: null, userId: 'u3' }),
		];
		const packedFolders = await service.packMany(folderFiles, { detail: true });
		expect(userPackMany).not.toHaveBeenCalled();
		expect(folderPack).toHaveBeenCalledTimes(1);
		expect(folderPack).toHaveBeenCalledWith('dir1', { detail: true });
		expect(packedFolders[0].folder?.id).toBe('dir1');
		expect(packedFolders[1].folder?.id).toBe('dir1');
		expect(packedFolders[0].folder).not.toBe(packedFolders[1].folder);
		expect(packedFolders[2].folder).toBeNull();

		// Combined withUser + detail with an omitted user in hint triggers userEntityService.pack fallback.
		const fallbackHarness = createService({ omitUserIds: new Set(['u_miss']) });
		const packedFallback = await fallbackHarness.service.packMany([
			makeDriveFile('fb1', { userId: 'u_miss', folderId: 'dir2' }),
		], { withUser: true, detail: true });
		expect(fallbackHarness.userPack).toHaveBeenCalledWith('u_miss');
		expect(packedFallback[0].user?.id).toBe('u_miss');
		expect(packedFallback[0].folder?.id).toBe('dir2');
	});
});

describe('NoteEntityService', () => {
	function createService(opts: {
		notesById?: Record<string, Note>;
		driveFilesById?: Record<string, DriveFile>;
		pollsByNoteId?: Record<string, Poll>;
		pollVotes?: PollVote[];
		channelsById?: Record<string, Channel>;
		followingPairs?: Array<[string, string]>; // [followerId, followeeId]
		myReactions?: NoteReaction[];
	} = {}) {
		const notesById = opts.notesById ?? {};
		const driveFilesById = opts.driveFilesById ?? {};
		const pollsByNoteId = opts.pollsByNoteId ?? {};
		const pollVotes = opts.pollVotes ?? [];
		const channelsById = opts.channelsById ?? {};
		const followingSet = new Set((opts.followingPairs ?? []).map(([follower, followee]) => `${follower}->${followee}`));
		const myReactions = opts.myReactions ?? [];

		const notesFindBy = jest.fn(async (where: { id: unknown }) => {
			const ids = extractInValues<string>(where.id);
			return ids.map(id => notesById[id]).filter((n): n is Note => n != null);
		});
		const notesFindOneByOrFail = jest.fn(async (where: { id: string }) => {
			const found = notesById[where.id];
			if (!found) throw new Error(`Note not found: ${where.id}`);
			return found;
		});

		const followingsFindOneBy = jest.fn(async (where: { followeeId: string; followerId: string }) => (
			followingSet.has(`${where.followerId}->${where.followeeId}`) ? { id: 'f' } : null
		));
		const followingsCreateQueryBuilder = jest.fn(() => {
			let followerId = '';
			let authorIds: string[] = [];
			const qb = {
				select: () => qb,
				where: (_sql: string, params: { meId: string }) => {
					followerId = params.meId;
					return qb;
				},
				andWhere: (_sql: string, params: { authorIds: string[] }) => {
					authorIds = params.authorIds;
					return qb;
				},
				getRawMany: async () => authorIds
					.filter(id => followingSet.has(`${followerId}->${id}`))
					.map(id => ({ id })),
			};
			return qb;
		});

		const pollsFindBy = jest.fn(async (where: { noteId: unknown }) => {
			const ids = extractInValues<string>(where.noteId);
			return ids.map(id => pollsByNoteId[id]).filter((p): p is Poll => p != null);
		});
		const pollsFindOneByOrFail = jest.fn(async (where: { noteId: string }) => {
			const found = pollsByNoteId[where.noteId];
			if (!found) throw new Error(`Poll not found: ${where.noteId}`);
			return found;
		});

		const pollVotesFindBy = jest.fn(async (where: { userId: string; noteId: unknown }) => {
			const ids = typeof where.noteId === 'string'
				? [where.noteId]
				: extractInValues<string>(where.noteId);
			const idSet = new Set(ids);
			return pollVotes.filter(v => v.userId === where.userId && idSet.has(v.noteId));
		});

		const reactionsFindBy = jest.fn(async (where: { userId: string; noteId: unknown }) => {
			const ids = new Set(extractInValues<string>(where.noteId));
			return myReactions.filter(r => r.userId === where.userId && ids.has(r.noteId));
		});
		const reactionsFindOneBy = jest.fn(async (where: { userId: string; noteId: string }) => (
			myReactions.find(r => r.userId === where.userId && r.noteId === where.noteId) ?? null
		));

		const channelsFindBy = jest.fn(async (where: { id: unknown }) => {
			const ids = extractInValues<string>(where.id);
			return ids.map(id => channelsById[id]).filter((c): c is Channel => c != null);
		});
		const channelsFindOneBy = jest.fn(async (where: { id: string }) => channelsById[where.id] ?? null);

		const driveFilesFindBy = jest.fn(async (where: { id: unknown }) => {
			const ids = extractInValues<string>(where.id);
			return ids.map(id => driveFilesById[id]).filter((f): f is DriveFile => f != null);
		});

		const userPack = jest.fn(async (src: string | User) => makePackedUser(typeof src === 'string' ? src : src.id));
		const userPackMany = jest.fn(async (users: (string | User)[]) => users.map(u => makePackedUser(typeof u === 'string' ? u : u.id)));
		const driveFilePackMany = jest.fn(async (srcs: (string | DriveFile)[]) => srcs.map(s => makePackedDriveFile(typeof s === 'string' ? s : s.id)));
		const aggregateNoteEmojis = jest.fn(() => [] as { name: string; host: string | null }[]);
		const prefetchEmojis = jest.fn(async () => {});
		const populateEmojis = jest.fn(async () => []);

		const moduleRef = createModuleRef({
			UserEntityService: { pack: userPack, packMany: userPackMany },
			DriveFileEntityService: { packMany: driveFilePackMany },
			CustomEmojiService: { aggregateNoteEmojis, prefetchEmojis, populateEmojis },
			ReactionService: pureReactionService,
		});

		const service = new NoteEntityService(
			moduleRef,
			{} as never,
			{} as never,
			{ findBy: notesFindBy, findOneByOrFail: notesFindOneByOrFail } as never,
			{ findOneBy: followingsFindOneBy, createQueryBuilder: followingsCreateQueryBuilder } as never,
			{ findBy: pollsFindBy, findOneByOrFail: pollsFindOneByOrFail } as never,
			{ findBy: pollVotesFindBy } as never,
			{ findBy: reactionsFindBy, findOneBy: reactionsFindOneBy } as never,
			{ findBy: channelsFindBy, findOneBy: channelsFindOneBy } as never,
			{ findBy: driveFilesFindBy } as never,
		);
		service.onModuleInit();

		return {
			service,
			notesFindBy,
			notesFindOneByOrFail,
			followingsFindOneBy,
			followingsCreateQueryBuilder,
			pollsFindBy,
			pollsFindOneByOrFail,
			pollVotesFindBy,
			reactionsFindBy,
			reactionsFindOneBy,
			channelsFindBy,
			channelsFindOneBy,
			driveFilesFindBy,
			userPack,
			userPackMany,
			driveFilePackMany,
		};
	}

	it('makes cats speak like cats in the text of a note only', async () => {
		const { service, userPack } = createService();
		userPack.mockImplementation(async (src: string | User) => makePackedUser(typeof src === 'string' ? src : src.id, { isCat: src === 'cat' }));
		const text = 'なんな <b>な</b> [な](https://nana.example) #なな `な` @nana $[tada nana]';
		const note = (id: string, userId: string, overrides: Partial<Note> = {}) => makeNote(id, { userId, text, cw: 'な', ...overrides });
		const spoken = 'にゃんにゃ **にゃ** [にゃ](https://nana.example) #なな `な` @nana $[tada nyanya]';

		// The same note is packed for several viewers in a row, and another text may come between them.
		const texts = [];
		for (const packed of [note('n1', 'cat'), note('n1', 'cat'), note('n2', 'cat', { text: 'な' }), note('n1', 'cat'), note('n3', 'dog'), note('n4', 'cat', { text: '' }), note('n5', 'cat', { text: null })]) {
			const { text, cw } = await service.pack(packed, { id: 'me' });
			texts.push([text, cw]);
		}
		expect(texts).toEqual([[spoken, 'な'], [spoken, 'な'], ['にゃ', 'な'], [spoken, 'な'], [text, 'な'], ['', 'な'], [null, 'な']]);
	});

	it('packs the notes of a cat whose links have no host', async () => {
		const { service, userPackMany } = createService();
		userPackMany.mockImplementation(async (users: (string | User)[]) => users.map(user => makePackedUser(typeof user === 'string' ? user : user.id, { isCat: true })));
		const texts = ['[な](https://.)', '[な](http://,)', '?[な](https://...)', '**[な](https://...)** [な](https://nana.example)'];
		const packed = await service.packMany(texts.map((text, index) => makeNote(`n${index}`, { userId: 'cat', text })), { id: 'me' });
		expect(packed.map(note => note.text)).toEqual(['[にゃ](https://.)', '[にゃ](http://,)', '?[にゃ](https://...)', '**[にゃ](https://...)** [にゃ](https://nana.example)']);
	});

	it('handles packMany([]) and string-ID resolution including missing-ID fallback', async () => {
		const n1 = makeNote('n1', { userId: 'u1' });
		const nLate = makeNote('n_late', { userId: 'u2' });
		const { service, notesFindBy, notesFindOneByOrFail, userPackMany } = createService({
			notesById: { n1 },
		});

		expect(await service.packMany([])).toEqual([]);
		expect(notesFindBy).not.toHaveBeenCalled();

		// preparePackHints with only missing string IDs returns {} (line 486 branch).
		expect(await service.preparePackHints(['missing_only'])).toEqual({});
		expect(notesFindBy).toHaveBeenCalledTimes(1);
		expect(userPackMany).not.toHaveBeenCalled();

		// packMany with all missing IDs falls back to findOneByOrFail and propagates the error.
		await expect(service.packMany(['missing_only'])).rejects.toThrow('Note not found: missing_only');
		expect(notesFindOneByOrFail).toHaveBeenCalledWith({ id: 'missing_only' });

		// packMany with mixed string IDs (found, duplicate, and missing that resolves via fallback).
		notesFindOneByOrFail.mockImplementationOnce(async (where: { id: string }) => {
			if (where.id === 'n_late') return nLate;
			throw new Error(`Unexpected id: ${where.id}`);
		});
		const packed = await service.packMany(['n1', 'n1', 'n_late']);
		expect(packed.map(p => p.id)).toEqual(['n1', 'n1', 'n_late']);
		expect(notesFindOneByOrFail).toHaveBeenCalledWith({ id: 'n_late' });
	});

	it('handles packFiles partial-hint fallback and unhinted single-note pack fallbacks', async () => {
		const fHit = makeDriveFile('f_hit');
		const ch1 = { id: 'ch1', name: 'General' } as Channel;
		const pollSingle = {
			noteId: 'n_poll',
			multiple: false,
			expiresAt: null,
			choices: ['A', 'B'],
			votes: [1, 1],
		} as Poll;
		const note = makeNote('n_poll', {
			userId: 'u1',
			visibility: 'followers',
			fileIds: ['f_hit', 'f_null', 'f_unlisted'],
			channelId: 'ch1',
			hasPoll: true,
		});
		const {
			service,
			driveFilePackMany,
			pollsFindOneByOrFail,
			pollVotesFindBy,
			reactionsFindOneBy,
			channelsFindOneBy,
			followingsFindOneBy,
		} = createService({
			pollsByNoteId: { n_poll: pollSingle },
			pollVotes: [
				{ userId: 'me', noteId: 'n_poll', choice: 0 } as PollVote,
				{ userId: 'me', noteId: 'n_poll', choice: 1 } as PollVote,
			],
			channelsById: { ch1 },
			followingPairs: [['me', 'u1']],
			myReactions: [makeNoteReaction('r1', 'me', 'n_poll', { reaction: 'like' })],
		});

		// Partial hint exercises packFiles line 206: hit object, null omission, and undefined -> ID fallback,
		// as well as fallback paths for poll, pollVotes, myReactions (undefined in map), channel, and following.
		const packed = await service.pack(note, { id: 'me' }, {
			_hint_: {
				driveFiles: new Map<string, DriveFile | null>([
					['f_hit', fHit],
					['f_null', null],
				]),
				myReactions: new Map(),
			},
		});

		expect(driveFilePackMany).toHaveBeenCalledWith([fHit, 'f_unlisted']);
		expect(packed.files?.map(f => f.id)).toEqual(['f_hit', 'f_unlisted']);
		expect(packed.channel).toEqual({ id: 'ch1', name: 'General' });
		expect(packed.myReaction).toBe('👍');
		expect((packed.poll?.choices as Array<{ isVoted: boolean }>).map(c => c.isVoted)).toEqual([true, false]);
		expect(packed.isHidden).toBeUndefined();
		expect(pollsFindOneByOrFail).toHaveBeenCalledTimes(1);
		expect(pollVotesFindBy).toHaveBeenCalledTimes(1);
		expect(reactionsFindOneBy).toHaveBeenCalledTimes(1);
		expect(channelsFindOneBy).toHaveBeenCalledTimes(1);
		expect(followingsFindOneBy).toHaveBeenCalledTimes(1);

		// Without hint: raw fileIds passed to packMany, and non-follower hides followers-only note.
		driveFilePackMany.mockClear();
		const hiddenNote = makeNote('n_hidden', {
			userId: 'u_unfollowed',
			visibility: 'followers',
			fileIds: ['f_raw'],
			text: 'secret',
		});
		const packedHidden = await service.pack(hiddenNote, { id: 'me' });
		expect(driveFilePackMany).toHaveBeenCalledWith(['f_raw']);
		expect(packedHidden.isHidden).toBe(true);
		expect(packedHidden.text).toBeNull();
	});

	it('covers detail: false, skipHide, multi-hop renotes, polls, channels, files, and followers hints in packMany', async () => {
		const chPreloaded = { id: 'ch_pre', name: 'Preloaded' } as Channel;
		const chFetched = { id: 'ch_db', name: 'FromDB' } as Channel;
		const u1Obj = makeUser('u1');
		const f1 = makeDriveFile('f1');

		const myBaseNote = makeNote('my_base', { userId: 'me' });
		const otherBaseNote = makeNote('other_base', { userId: 'u_other' });

		// Followers-only note that is a reply to me AND ALSO referenced as another note's reply
		// (enters nonDetailHideCheckedNoteIds so following MUST be checked).
		const followersBoth = makeNote('f_both', {
			userId: 'u_unfollowed',
			visibility: 'followers',
			replyId: 'my_base',
			text: 'followers reply also replied-to',
		});
		const parentOfFollowersBoth = makeNote('p_both', {
			userId: 'u1',
			user: u1Obj,
			replyId: 'f_both',
		});
		// Followers-only note that is only packed with detail: true and replies to me (exempt from following query).
		const followersExemptReply = makeNote('f_exempt_reply', {
			userId: 'u_exempt_1',
			visibility: 'followers',
			replyId: 'my_base',
			reply: myBaseNote,
		});
		// Followers-only note mentioning me (exempt from following query).
		const followersExemptMention = makeNote('f_exempt_mention', {
			userId: 'u_exempt_2',
			visibility: 'followers',
			mentions: ['me'],
		});
		// Followers-only note replying to another user (requires following check -> followed -> visible).
		const followersFollowed = makeNote('f_followed', {
			userId: 'u_followed',
			visibility: 'followers',
			replyId: 'other_base',
			channelId: 'ch_db',
			fileIds: ['f1', 'f_missing'],
			hasPoll: true,
		});
		// Followers-only note whose reply target is missing from DB (optional-chaining nullish branch).
		const followersMissingReply = makeNote('f_missing_reply', {
			userId: 'u_followed',
			visibility: 'followers',
			replyId: 'no_such_reply',
		});
		// Own followers-only note (exempt) with preloaded channel and missing channel on another note.
		const ownFollowers = makeNote('f_own', {
			userId: 'me',
			visibility: 'followers',
			channelId: 'ch_pre',
			channel: chPreloaded,
		});
		const dupPreloadedChannelNote = makeNote('n_ch_dup', {
			userId: 'u1',
			channelId: 'ch_pre',
			channel: chPreloaded,
		});
		const missingChannelNote = makeNote('n_ch_miss', {
			userId: 'u1',
			channelId: 'ch_missing',
		});

		// 5-hop renote chain (n_hop0 -> n_hop1 -> n_hop2 -> n_hop3 -> n_hop4 -> n_hop5) to hit MAX_HOPS = 4,
		// plus a renote pointing to a missing note ID.
		const hop5 = makeNote('hop5', { userId: 'u1' });
		const hop4 = makeNote('hop4', { userId: 'u1', renoteId: 'hop5' });
		const hop3 = makeNote('hop3', { userId: 'u1', renoteId: 'hop4' });
		const hop2 = makeNote('hop2', { userId: 'u1', renoteId: 'hop3' });
		const hop1 = makeNote('hop1', { userId: 'u1', renoteId: 'hop2', renote: hop2 });
		const hop0 = makeNote('hop0', { userId: 'u1', renoteId: 'hop1' });
		const dupRenote = makeNote('dup_rn', { userId: 'u1', renoteId: 'hop1' });
		const missingRenote = makeNote('miss_rn', { userId: 'u1', renoteId: 'gone_note' });

		const pollMulti = {
			noteId: 'f_followed',
			multiple: true,
			expiresAt: null,
			choices: ['X', 'Y'],
			votes: [2, 3],
		} as Poll;

		const {
			service,
			notesFindBy,
			followingsFindOneBy,
			followingsCreateQueryBuilder,
			pollsFindBy,
			pollVotesFindBy,
			reactionsFindBy,
			channelsFindBy,
			driveFilesFindBy,
		} = createService({
			notesById: {
				my_base: myBaseNote,
				other_base: otherBaseNote,
				f_both: followersBoth,
				hop1,
				hop2,
				hop3,
				hop4,
				hop5,
			},
			driveFilesById: { f1 },
			pollsByNoteId: { f_followed: pollMulti },
			pollVotes: [
				{ userId: 'me', noteId: 'f_followed', choice: 0 } as PollVote,
				{ userId: 'me', noteId: 'f_followed', choice: 1 } as PollVote,
			],
			channelsById: { ch_db: chFetched },
			followingPairs: [['me', 'u_followed']],
			myReactions: [makeNoteReaction('mr1', 'me', 'f_followed', { reaction: ':star:' })],
		});

		const packed = await service.packMany([
			parentOfFollowersBoth,
			followersBoth,
			followersExemptReply,
			followersExemptMention,
			followersFollowed,
			ownFollowers,
			dupPreloadedChannelNote,
			missingChannelNote,
			hop0,
			dupRenote,
		], { id: 'me' });

		expect(packed).toHaveLength(10);
		// parentOfFollowersBoth.reply (detail: false) is hidden because u_unfollowed is not followed.
		expect(packed[0].reply?.isHidden).toBe(true);
		// followersFollowed is visible, has poll with both choices voted, channel from DB, f1 only (f_missing omitted), and myReaction.
		expect(packed[4].isHidden).toBeUndefined();
		expect((packed[4].poll?.choices as Array<{ isVoted: boolean }>).map(c => c.isVoted)).toEqual([true, true]);
		expect(packed[4].channel).toEqual({ id: 'ch_db', name: 'FromDB' });
		expect(packed[4].files?.map(f => f.id)).toEqual(['f1']);
		expect(packed[4].myReaction).toBe(':star@.:');
		// ownFollowers has preloaded channel and no reaction (negative hint).
		expect(packed[5].channel).toEqual({ id: 'ch_pre', name: 'Preloaded' });
		expect(packed[5].myReaction).toBeUndefined();
		// missingChannelNote gets undefined channel from negative channel hint.
		expect(packed[7].channel).toBeUndefined();
		expect(followingsFindOneBy).not.toHaveBeenCalled();
		expect(followingsCreateQueryBuilder).toHaveBeenCalledTimes(1);
		expect(pollsFindBy).toHaveBeenCalledTimes(1);
		expect(pollVotesFindBy).toHaveBeenCalledTimes(1);
		expect(reactionsFindBy).toHaveBeenCalledTimes(1);
		expect(channelsFindBy).toHaveBeenCalledTimes(1);
		expect(driveFilesFindBy).toHaveBeenCalledTimes(1);
		expect(notesFindBy).toHaveBeenCalled();

		// preparePackHints with missing reply & missing renote handles absent targets gracefully.
		const missingTargetHint = await service.preparePackHints([followersMissingReply, missingRenote], { id: 'me' });
		expect(missingTargetHint.followingAuthors?.get('u_followed')).toBe(true);
		expect(missingTargetHint.notes?.has('gone_note')).toBe(false);

		// detail: false + skipHide: true skips Stage 1 hops, polls, reactions, and followers check.
		pollsFindBy.mockClear();
		pollVotesFindBy.mockClear();
		reactionsFindBy.mockClear();
		followingsCreateQueryBuilder.mockClear();
		const shallowPacked = await service.packMany([followersFollowed], { id: 'me' }, { detail: false, skipHide: true });
		expect(shallowPacked[0].reply).toBeUndefined();
		expect(shallowPacked[0].poll).toBeUndefined();
		expect(shallowPacked[0].isHidden).toBeUndefined();
		expect(pollsFindBy).not.toHaveBeenCalled();
		expect(pollVotesFindBy).not.toHaveBeenCalled();
		expect(reactionsFindBy).not.toHaveBeenCalled();
		expect(followingsCreateQueryBuilder).not.toHaveBeenCalled();

		// detail: false with skipHide: false still checks followers visibility when me is logged in.
		const shallowHideChecked = await service.packMany([followersExemptReply], { id: 'me' }, { detail: false, skipHide: false });
		expect(shallowHideChecked[0].isHidden).toBe(true);
		expect(followingsCreateQueryBuilder).toHaveBeenCalledTimes(1);

		// Logged-out (me: null) with poll skips pollVotes and myReactions queries.
		pollsFindBy.mockClear();
		pollVotesFindBy.mockClear();
		reactionsFindBy.mockClear();
		const anonHint = await service.preparePackHints([followersFollowed], null, { detail: true, skipHide: true });
		expect(anonHint.polls?.has('f_followed')).toBe(true);
		expect(anonHint.pollVotes).toBeUndefined();
		expect(anonHint.myReactions).toBeUndefined();
		expect(pollsFindBy).toHaveBeenCalledTimes(1);
		expect(pollVotesFindBy).not.toHaveBeenCalled();
		expect(reactionsFindBy).not.toHaveBeenCalled();
	});
});

describe('NoteFavoriteEntityService', () => {
	function createService(favoritesById: Record<string, NoteFavorite> = {}) {
		const find = jest.fn(async (opts: { where: { id: unknown }; relations: { note: boolean } }) => {
			const ids = extractInValues<string>(opts.where.id);
			return ids.map(id => favoritesById[id]).filter((f): f is NoteFavorite => f != null);
		});
		const findOneByOrFail = jest.fn(async (where: { id: string }) => {
			const fav = favoritesById[where.id];
			if (!fav) throw new Error(`Favorite not found: ${where.id}`);
			return fav;
		});
		const notePack = jest.fn(async (src: string | Note | null) => makePackedNote(src == null ? 'null' : typeof src === 'string' ? src : src.id));
		const notePackMany = jest.fn(async (srcs: (string | Note)[]) => srcs.map(s => makePackedNote(typeof s === 'string' ? s : s.id)));

		const service = new NoteFavoriteEntityService(
			{ find, findOneByOrFail } as never,
			{ pack: notePack, packMany: notePackMany } as never,
		);

		return { service, find, findOneByOrFail, notePackMany };
	}

	it('returns [] for empty input without DB queries', async () => {
		const { service, find, notePackMany } = createService();
		expect(await service.packMany([])).toEqual([]);
		expect(find).not.toHaveBeenCalled();
		expect(notePackMany).not.toHaveBeenCalled();
	});

	it('batch-fetches string IDs and falls back to findOneByOrFail for missing IDs', async () => {
		const fav1 = makeFavorite('fav1', 'n1', { note: makeNote('n1') });
		const favLate = makeFavorite('fav_late', 'n2', { note: null });
		const { service, find, findOneByOrFail, notePackMany } = createService({ fav1 });

		findOneByOrFail.mockImplementationOnce(async (where: { id: string }) => {
			if (where.id === 'fav_late') return favLate;
			throw new Error(`Unexpected id: ${where.id}`);
		});

		const packed = await service.packMany(['fav1', 'fav1', 'fav_late'], { id: 'me' });
		expect(find).toHaveBeenCalledTimes(1);
		expect(extractInValues<string>(find.mock.calls[0][0].where.id)).toEqual(['fav1', 'fav_late']);
		expect(find.mock.calls[0][0].relations).toEqual({ note: true });
		expect(findOneByOrFail).toHaveBeenCalledWith({ id: 'fav_late' });
		expect(notePackMany).toHaveBeenCalledWith([fav1.note, 'n2'], { id: 'me' });
		expect(packed.map(p => ({ id: p.id, noteId: p.noteId, packedNoteId: p.note.id }))).toEqual([
			{ id: 'fav1', noteId: 'n1', packedNoteId: 'n1' },
			{ id: 'fav1', noteId: 'n1', packedNoteId: 'n1' },
			{ id: 'fav_late', noteId: 'n2', packedNoteId: 'n2' },
		]);
		expect(packed[0].note).not.toBe(packed[1].note);

		// Missing ID whose fallback fails rejects as expected.
		await expect(service.packMany(['missing_fav'])).rejects.toThrow('Favorite not found: missing_fav');
	});

	it('deduplicates and upgrades preloaded notes across entity inputs', async () => {
		const n1 = makeNote('n1');
		const n2 = makeNote('n2');
		const favorites = [
			makeFavorite('f1', 'n1', { note: null }),
			makeFavorite('f2', 'n1', { note: null }),
			makeFavorite('f3', 'n1', { note: n1 }),
			makeFavorite('f4', 'n1', { note: makeNote('n1') }),
			makeFavorite('f5', 'n2', { note: n2 }),
		];

		const { service, find, notePackMany } = createService();
		const packed = await service.packMany(favorites, { id: 'me' });

		expect(find).not.toHaveBeenCalled();
		expect(notePackMany).toHaveBeenCalledTimes(1);
		expect(notePackMany).toHaveBeenCalledWith([n1, n2], { id: 'me' });
		expect(packed.map(p => p.id)).toEqual(['f1', 'f2', 'f3', 'f4', 'f5']);
		expect(packed[0].note).toEqual(packed[2].note);
		expect(packed[0].note).not.toBe(packed[2].note);
	});
});

describe('NoteReactionEntityService', () => {
	function createService(reactionsById: Record<string, NoteReaction> = {}) {
		const findBy = jest.fn(async (where: { id: unknown }) => {
			const ids = extractInValues<string>(where.id);
			return ids.map(id => reactionsById[id]).filter((r): r is NoteReaction => r != null);
		});
		const findOneByOrFail = jest.fn(async (where: { id: string }) => {
			const reaction = reactionsById[where.id];
			if (!reaction) throw new Error(`Reaction not found: ${where.id}`);
			return reaction;
		});

		const userPack = jest.fn(async (src: string | User) => makePackedUser(typeof src === 'string' ? src : src.id));
		const userPackMany = jest.fn(async (users: (string | User)[]) => users.map(u => makePackedUser(typeof u === 'string' ? u : u.id)));
		const notePack = jest.fn(async (src: string | Note | null) => makePackedNote(src == null ? 'null' : typeof src === 'string' ? src : src.id));
		const notePackMany = jest.fn(async (notes: (string | Note)[]) => notes.map(n => makePackedNote(typeof n === 'string' ? n : n.id)));

		const moduleRef = createModuleRef({
			UserEntityService: { pack: userPack, packMany: userPackMany },
			NoteEntityService: { pack: notePack, packMany: notePackMany },
			ReactionService: pureReactionService,
		});

		const service = new NoteReactionEntityService(
			moduleRef,
			{ findBy, findOneByOrFail } as never,
		);
		service.onModuleInit();

		return { service, findBy, findOneByOrFail, userPackMany, notePackMany };
	}

	it('returns [] for empty input without DB queries', async () => {
		const { service, findBy, userPackMany, notePackMany } = createService();
		expect(await service.packMany([])).toEqual([]);
		expect(findBy).not.toHaveBeenCalled();
		expect(userPackMany).not.toHaveBeenCalled();
		expect(notePackMany).not.toHaveBeenCalled();
	});

	it('batch-fetches string IDs and falls back to findOneByOrFail for missing IDs', async () => {
		const r1 = makeNoteReaction('r1', 'u1', 'n1', { reaction: 'like' });
		const rLate = makeNoteReaction('r_late', 'u2', 'n2', { reaction: ':custom:' });
		const { service, findBy, findOneByOrFail, userPackMany, notePackMany } = createService({ r1 });

		findOneByOrFail.mockImplementationOnce(async (where: { id: string }) => {
			if (where.id === 'r_late') return rLate;
			throw new Error(`Unexpected id: ${where.id}`);
		});

		const packed = await service.packMany(['r1', 'r1', 'r_late'], { id: 'me' });
		expect(findBy).toHaveBeenCalledTimes(1);
		expect(extractInValues<string>(findBy.mock.calls[0][0].id)).toEqual(['r1', 'r_late']);
		expect(findOneByOrFail).toHaveBeenCalledWith({ id: 'r_late' });
		expect(userPackMany).toHaveBeenCalledWith(['u1', 'u2'], { id: 'me' }, { detail: false });
		expect(notePackMany).not.toHaveBeenCalled();
		expect(packed.map(p => ({ id: p.id, type: p.type, userId: p.user.id }))).toEqual([
			{ id: 'r1', type: '👍', userId: 'u1' },
			{ id: 'r1', type: '👍', userId: 'u1' },
			{ id: 'r_late', type: ':custom@.:', userId: 'u2' },
		]);
		expect('note' in packed[0]).toBe(false);

		await expect(service.packMany(['missing_r'])).rejects.toThrow('Reaction not found: missing_r');
	});

	it('deduplicates and upgrades users and notes for withNote: false and withNote: true', async () => {
		const u1NoAvatar = makeUser('u1');
		const u1NoAvatar2 = makeUser('u1');
		const u1WithAvatar = makeUser('u1', { avatar: makeDriveFile('av1') });
		const u2Direct = makeUser('u2');
		const n1 = makeNote('n1');
		const n2 = makeNote('n2');

		const reactions = [
			makeNoteReaction('r1', 'u1', 'n1', { user: null, note: null }),
			makeNoteReaction('r2', 'u1', 'n1', { user: null, note: null }),
			makeNoteReaction('r3', 'u1', 'n1', { user: u1NoAvatar, note: n1 }),
			makeNoteReaction('r4', 'u1', 'n1', { user: u1NoAvatar2, note: makeNote('n1') }),
			makeNoteReaction('r5', 'u1', 'n2', { user: u1WithAvatar, note: n2 }),
			makeNoteReaction('r6', 'u1', 'n2', { user: u1NoAvatar, note: null }),
			makeNoteReaction('r7', 'u2', 'n2', { user: u2Direct, note: n2 }),
		];

		const { service, findBy, userPackMany, notePackMany } = createService();

		const packedWithoutNote = await service.packMany(reactions, null, { withNote: false });
		expect(findBy).not.toHaveBeenCalled();
		expect(userPackMany).toHaveBeenCalledWith([u1WithAvatar, u2Direct], null, { detail: false });
		expect(notePackMany).not.toHaveBeenCalled();
		expect(packedWithoutNote[0].user).not.toBe(packedWithoutNote[1].user);
		expect('note' in packedWithoutNote[0]).toBe(false);

		userPackMany.mockClear();
		const packedWithNote = await service.packMany(reactions, { id: 'me' }, { withNote: true }) as Array<Packed<'NoteReaction'> & { note?: Packed<'Note'> }>;
		expect(userPackMany).toHaveBeenCalledWith([u1WithAvatar, u2Direct], { id: 'me' }, { detail: false });
		expect(notePackMany).toHaveBeenCalledWith([n1, n2], { id: 'me' });
		expect(packedWithNote[0].note?.id).toBe('n1');
		expect(packedWithNote[2].note?.id).toBe('n1');
		expect(packedWithNote[0].note).not.toBe(packedWithNote[2].note);
		expect(packedWithNote[4].note?.id).toBe('n2');
	});
});

describe('NotificationEntityService', () => {
	function createService(opts: {
		notificationsById?: Record<string, Notification>;
		tokensById?: Record<string, AccessToken>;
		omitUserIds?: Set<string>;
		omitTokenIdsInFindBy?: Set<string>;
	} = {}) {
		const notificationsById = opts.notificationsById ?? {};
		const tokensById = opts.tokensById ?? {};
		const omitUserIds = opts.omitUserIds ?? new Set<string>();
		const omitTokenIdsInFindBy = opts.omitTokenIdsInFindBy ?? new Set<string>();

		const notificationsFindOneByOrFail = jest.fn(async (where: { id: string }) => {
			const found = notificationsById[where.id];
			if (!found) throw new Error(`Notification not found: ${where.id}`);
			return found;
		});
		const tokensFindBy = jest.fn(async (where: { id: unknown }) => {
			const ids = extractInValues<string>(where.id);
			return ids
				.filter(id => !omitTokenIdsInFindBy.has(id))
				.map(id => tokensById[id])
				.filter((t): t is AccessToken => t != null);
		});
		const tokensFindOneByOrFail = jest.fn(async (where: { id: string }) => {
			const found = tokensById[where.id];
			if (!found) throw new Error(`AccessToken not found: ${where.id}`);
			return found;
		});

		const userPack = jest.fn(async (src: string | User) => makePackedUser(typeof src === 'string' ? src : src.id));
		const userPackMany = jest.fn(async (users: (string | User)[]) => users
			.map(u => (typeof u === 'string' ? u : u.id))
			.filter(id => !omitUserIds.has(id))
			.map(id => makePackedUser(id)));
		const notePack = jest.fn(async (src: string | Note | null) => makePackedNote(src == null ? 'null' : typeof src === 'string' ? src : src.id));
		const notePackMany = jest.fn(async (notes: (string | Note)[]) => notes.map(n => makePackedNote(typeof n === 'string' ? n : n.id)));
		const invitationPack = jest.fn(async (id: string) => ({ id }));

		const moduleRef = createModuleRef({
			UserEntityService: { pack: userPack, packMany: userPackMany },
			NoteEntityService: { pack: notePack, packMany: notePackMany },
			UserGroupInvitationEntityService: { pack: invitationPack },
		});

		const service = new NotificationEntityService(
			moduleRef,
			{ findOneByOrFail: notificationsFindOneByOrFail } as never,
			{ findBy: tokensFindBy, findOneByOrFail: tokensFindOneByOrFail } as never,
		);
		service.onModuleInit();

		return {
			service,
			notificationsFindOneByOrFail,
			tokensFindBy,
			tokensFindOneByOrFail,
			userPack,
			userPackMany,
			notePack,
			notePackMany,
			invitationPack,
		};
	}

	it('handles packMany([]), single pack(id/entity), and app accessToken fallback', async () => {
		const token1 = { id: 'tok1', name: 'App One', iconUrl: 'https://local.example/icon1.png' } as AccessToken;
		const notifApp = makeNotification('notif_app', 'app', {
			notifierId: null,
			customBody: 'hello',
			appAccessTokenId: 'tok1',
		});
		const notifMention = makeNotification('notif_mention', 'mention', {
			notifierId: 'u1',
			notifier: null,
			noteId: 'n1',
			note: null,
		});

		const {
			service,
			notificationsFindOneByOrFail,
			tokensFindOneByOrFail,
			userPack,
			notePack,
			notePackMany,
		} = createService({
			notificationsById: { notif_app: notifApp },
			tokensById: { tok1: token1 },
		});

		expect(await service.packMany([], 'me')).toEqual([]);
		expect(notePackMany).not.toHaveBeenCalled();

		// pack by string ID fetches notification and falls back to accessTokensRepository.findOneByOrFail.
		const packedApp = await service.pack('notif_app');
		expect(notificationsFindOneByOrFail).toHaveBeenCalledWith({ id: 'notif_app' });
		expect(tokensFindOneByOrFail).toHaveBeenCalledWith({ id: 'tok1' });
		expect(packedApp).toMatchObject({
			id: 'notif_app',
			type: 'app',
			user: null,
			body: 'hello',
			header: 'App One',
			icon: 'https://local.example/icon1.png',
		});

		// pack by entity object without hint delegates user and note packing.
		const packedMention = await service.pack(notifMention, { _hintForEachNotes_: {} });
		expect(userPack).toHaveBeenCalledWith('u1');
		expect(notePack).toHaveBeenCalledWith('n1', { id: 'me' }, { detail: true, _hint_: {} });
		expect(packedMention.note?.id).toBe('n1');
	});

	it('skips noteEntityService.packMany and userEntityService.packMany when targets are empty and falls back on missing accessToken', async () => {
		const tokHit = { id: 'tok_hit', name: 'Hit App', iconUrl: 'https://local.example/hit.png' } as AccessToken;
		const tokFallback = { id: 'tok_fb', name: 'Fallback App', iconUrl: 'https://local.example/fb.png' } as AccessToken;

		const {
			service,
			tokensFindBy,
			tokensFindOneByOrFail,
			userPackMany,
			notePackMany,
		} = createService({
			tokensById: { tok_hit: tokHit, tok_fb: tokFallback },
			omitTokenIdsInFindBy: new Set(['tok_fb']),
		});

		const appOnly = [
			makeNotification('a1', 'app', { notifierId: null, appAccessTokenId: 'tok_hit', customBody: 'b1' }),
			makeNotification('a2', 'app', {
				notifierId: null,
				appAccessTokenId: 'tok_fb',
				customBody: 'b2',
				customHeader: 'Custom',
				customIcon: 'https://local.example/custom.png',
			}),
		];

		const packed = await service.packMany(appOnly, 'me');
		expect(userPackMany).not.toHaveBeenCalled();
		expect(notePackMany).not.toHaveBeenCalled();
		expect(tokensFindBy).toHaveBeenCalledTimes(1);
		expect(tokensFindOneByOrFail).toHaveBeenCalledTimes(1);
		expect(tokensFindOneByOrFail).toHaveBeenCalledWith({ id: 'tok_fb' });
		expect(packed[0]).toMatchObject({ header: 'Hit App', icon: 'https://local.example/hit.png' });
		expect(packed[1]).toMatchObject({ header: 'Custom', icon: 'https://local.example/custom.png' });

		// When findBy returns [] for a token ID, hint.accessTokens is omitted and packOne falls back to findOneByOrFail.
		tokensFindOneByOrFail.mockClear();
		const fallbackOnly = await service.packMany([
			makeNotification('a3', 'app', { notifierId: null, appAccessTokenId: 'tok_fb', customBody: 'b3' }),
		], 'me');
		expect(tokensFindOneByOrFail).toHaveBeenCalledWith({ id: 'tok_fb' });
		expect(fallbackOnly[0]).toMatchObject({ header: 'Fallback App' });
	});

	it('deduplicates notifiers and notes across all notification types and handles non-matching notifieeId', async () => {
		const u1NoAvatar = makeUser('u1');
		const u1NoAvatar2 = makeUser('u1');
		const u1WithAvatar = makeUser('u1', { avatar: makeDriveFile('av1') });
		const u2Direct = makeUser('u2');
		const n1 = makeNote('n1');
		const n2 = makeNote('n2');

		const notifications: Notification[] = [
			makeNotification('m1', 'mention', { notifierId: 'u1', notifier: null, noteId: 'n1', note: null }),
			makeNotification('m2', 'reply', { notifierId: 'u1', notifier: null, noteId: 'n1', note: null }),
			makeNotification('m3', 'renote', { notifierId: 'u1', notifier: u1NoAvatar, noteId: 'n1', note: n1 }),
			makeNotification('m4', 'quote', { notifierId: 'u1', notifier: u1NoAvatar2, noteId: 'n1', note: makeNote('n1') }),
			makeNotification('m5', 'reaction', { notifierId: 'u1', notifier: u1WithAvatar, noteId: 'n2', note: n2, reaction: '👍' }),
			makeNotification('m6', 'pollVote', { notifierId: 'u1', notifier: u1NoAvatar, noteId: 'n2', note: null, choice: 0 }),
			makeNotification('m7', 'pollEnded', { notifierId: null, noteId: 'n2', note: n2 }),
			makeNotification('m8', 'follow', { notifierId: 'u2', notifier: u2Direct }),
			makeNotification('m9', 'groupInvited', { notifierId: 'u_miss', notifier: null, userGroupInvitationId: 'inv1' }),
			// Defensive: note notification for a different notifieeId must not reuse me's packed note hint.
			makeNotification('m10', 'mention', { notifieeId: 'other_user', notifierId: 'u2', notifier: null, noteId: 'n1', note: n1 }),
			// Defensive: note notification with neither note nor noteId is skipped during note collection.
			makeNotification('m11', 'follow', { notifierId: null }),
		];

		const { service, userPack, userPackMany, notePack, notePackMany, invitationPack } = createService({
			omitUserIds: new Set(['u_miss']),
		});

		const packed = await service.packMany(notifications, 'me');
		expect(packed).toHaveLength(11);
		expect(userPackMany).toHaveBeenCalledWith([u1WithAvatar, u2Direct, 'u_miss'], null, { detail: false });
		expect(notePackMany).toHaveBeenCalledWith([n1, n2], { id: 'me' }, { detail: true });
		// m9 notifier was omitted from hint.users -> falls back to userEntityService.pack.
		expect(userPack).toHaveBeenCalledWith('u_miss');
		expect(invitationPack).toHaveBeenCalledWith('inv1');
		// m10 has notifieeId !== 'me' -> falls back to noteEntityService.pack with other_user.
		expect(notePack).toHaveBeenCalledWith(n1, { id: 'other_user' }, { detail: true, _hint_: undefined });
		expect(packed[0].note?.id).toBe('n1');
		expect(packed[1].note?.id).toBe('n1');
		expect(packed[0].note).not.toBe(packed[1].note);
		expect(packed[4].reaction).toBe('👍');
		expect(packed[5].choice).toBe(0);

		// Note notification with null note & null noteId (defensive guard on line 159) is not batched.
		notePackMany.mockClear();
		const nullNoteNotif = makeNotification('m_null_note', 'mention', {
			notifierId: 'u1',
			noteId: null,
			note: null,
		});
		await service.packMany([nullNoteNotif], 'me');
		expect(notePackMany).not.toHaveBeenCalled();
	});
});

describe('MessagingMessageEntityService', () => {
	function createService(opts: {
		messagesById?: Record<string, MessagingMessage>;
		groupsById?: Record<string, UserGroup>;
		joinings?: UserGroupJoining[];
		omitUserIds?: Set<string>;
		omitFileIds?: Set<string>;
	} = {}) {
		const messagesById = opts.messagesById ?? {};
		const groupsById = opts.groupsById ?? {};
		const joinings = opts.joinings ?? [];
		const omitUserIds = opts.omitUserIds ?? new Set<string>();
		const omitFileIds = opts.omitFileIds ?? new Set<string>();

		const msgFindBy = jest.fn(async (where: { id: unknown }) => {
			const ids = extractInValues<string>(where.id);
			return ids.map(id => messagesById[id]).filter((m): m is MessagingMessage => m != null);
		});
		const msgFindOneByOrFail = jest.fn(async (where: { id: string }) => {
			const found = messagesById[where.id];
			if (!found) throw new Error(`Message not found: ${where.id}`);
			return found;
		});
		const groupFindBy = jest.fn(async (where: { id: unknown }) => {
			const ids = extractInValues<string>(where.id);
			return ids.map(id => groupsById[id]).filter((g): g is UserGroup => g != null);
		});
		const joiningsFind = jest.fn(async (query: { where: { userGroupId: unknown } }) => {
			const ids = new Set(extractInValues<string>(query.where.userGroupId));
			return joinings.filter(j => ids.has(j.userGroupId));
		});

		const userPack = jest.fn(async (src: string | User) => makePackedUser(typeof src === 'string' ? src : src.id));
		const userPackMany = jest.fn(async (users: (string | User)[]) => users
			.map(u => (typeof u === 'string' ? u : u.id))
			.filter(id => !omitUserIds.has(id))
			.map(id => makePackedUser(id)));
		const groupPack = jest.fn(async (src: string | UserGroup) => {
			const id = typeof src === 'string' ? src : src.id;
			return {
				id,
				createdAt: BASE_TIME.toISOString(),
				name: `fallback_${id}`,
				ownerId: 'owner1',
				userIds: ['u1'],
			};
		});
		const filePack = jest.fn(async (src: string | DriveFile) => makePackedDriveFile(typeof src === 'string' ? src : src.id));
		const filePackMany = jest.fn(async (files: (string | DriveFile)[]) => files
			.map(f => (typeof f === 'string' ? f : f.id))
			.filter(id => !omitFileIds.has(id))
			.map(id => makePackedDriveFile(id)));

		const service = new MessagingMessageEntityService(
			{ findBy: msgFindBy, findOneByOrFail: msgFindOneByOrFail } as never,
			{ findBy: groupFindBy } as never,
			{ find: joiningsFind } as never,
			{ pack: userPack, packMany: userPackMany } as never,
			{ pack: groupPack } as never,
			{ pack: filePack, packMany: filePackMany } as never,
		);

		return {
			service,
			msgFindBy,
			msgFindOneByOrFail,
			groupFindBy,
			joiningsFind,
			userPack,
			userPackMany,
			groupPack,
			filePack,
			filePackMany,
		};
	}

	it('handles pack for entity and string ID with default and explicit options', async () => {
		const msg = makeMessage('m1', {
			userId: 'u1',
			user: makeUser('u1'),
			recipientId: 'u2',
			recipient: makeUser('u2'),
			groupId: 'g1',
			group: makeUserGroup('g1'),
			fileId: 'f1',
		});
		const { service, msgFindOneByOrFail, userPack, groupPack, filePack } = createService({
			messagesById: { m1: msg },
		});

		const packedById = await service.pack('m1', { id: 'me' });
		expect(msgFindOneByOrFail).toHaveBeenCalledWith({ id: 'm1' });
		expect(packedById.user?.id).toBe('u1');
		expect(packedById.recipient?.id).toBe('u2');
		expect(packedById.group?.id).toBe('g1');
		expect(packedById.file?.id).toBe('f1');
		expect(userPack).toHaveBeenCalledTimes(2);
		expect(groupPack).toHaveBeenCalledTimes(1);
		expect(filePack).toHaveBeenCalledWith('f1');

		userPack.mockClear();
		groupPack.mockClear();
		const packedWithoutRelations = await service.pack(makeMessage('m2', {
			userId: 'u1',
			recipientId: 'u2',
			groupId: 'g1',
			fileId: null,
		}), null, { populateRecipient: false, populateGroup: false });
		expect(packedWithoutRelations.recipient).toBeUndefined();
		expect(packedWithoutRelations.group).toBeUndefined();
		expect(packedWithoutRelations.file).toBeNull();
		expect(userPack).toHaveBeenCalledWith('u1', null);
		expect(groupPack).not.toHaveBeenCalled();
	});

	it('handles packMany([]) and string-ID batch fetch with missing-ID fallback', async () => {
		const m1 = makeMessage('m1', { userId: 'u1', recipientId: 'u2' });
		const mLate = makeMessage('m_late', { userId: 'u2', recipientId: 'u1' });
		const mObj = makeMessage('m_obj', { userId: 'u1', recipientId: 'u2' });

		const { service, msgFindBy, msgFindOneByOrFail, userPackMany } = createService({
			messagesById: { m1 },
		});

		expect(await service.packMany([])).toEqual([]);
		expect(msgFindBy).not.toHaveBeenCalled();
		expect(userPackMany).not.toHaveBeenCalled();

		msgFindOneByOrFail.mockImplementationOnce(async (where: { id: string }) => {
			if (where.id === 'm_late') return mLate;
			throw new Error(`Unexpected id: ${where.id}`);
		});

		const packed = await service.packMany([mObj, 'm1', 'm1', 'm_late'], { id: 'me' });
		expect(msgFindBy).toHaveBeenCalledTimes(1);
		expect(extractInValues<string>(msgFindBy.mock.calls[0][0].id)).toEqual(['m1', 'm_late']);
		expect(msgFindOneByOrFail).toHaveBeenCalledWith({ id: 'm_late' });
		expect(packed.map(p => p.id)).toEqual(['m_obj', 'm1', 'm1', 'm_late']);

		await expect(service.packMany(['missing_msg'])).rejects.toThrow('Message not found: missing_msg');
	});

	it('packs direct messages, upgrades duplicate user entities, and honors populateRecipient: false', async () => {
		const u1NoAvatar = makeUser('u1');
		const u1NoAvatar2 = makeUser('u1');
		const u1WithAvatar = makeUser('u1', { avatar: makeDriveFile('av1') });
		const u2Direct = makeUser('u2');
		const u3Direct = makeUser('u3');

		const messages = [
			makeMessage('d1', { userId: 'u1', user: null, recipientId: 'u2', recipient: null }),
			makeMessage('d2', { userId: 'u1', user: null, recipientId: 'u2', recipient: u2Direct }),
			makeMessage('d3', { userId: 'u1', user: u1NoAvatar, recipientId: 'u3', recipient: u3Direct }),
			makeMessage('d4', { userId: 'u1', user: u1NoAvatar2, recipientId: null }),
			makeMessage('d5', { userId: 'u1', user: u1WithAvatar, recipientId: 'u1', recipient: u1NoAvatar }),
		];

		const { service, groupFindBy, joiningsFind, filePackMany, userPackMany } = createService();
		const packed = await service.packMany(messages, { id: 'me' });

		expect(groupFindBy).not.toHaveBeenCalled();
		expect(joiningsFind).not.toHaveBeenCalled();
		expect(filePackMany).not.toHaveBeenCalled();
		expect(userPackMany).toHaveBeenCalledWith([u1WithAvatar, u2Direct, u3Direct], { id: 'me' }, { detail: false });
		expect(packed[0].user?.id).toBe('u1');
		expect(packed[1].user?.id).toBe('u1');
		expect(packed[0].user).not.toBe(packed[1].user);
		expect(packed[0].recipient?.id).toBe('u2');
		expect(packed[3].recipient).toBeUndefined();

		// populateRecipient: false skips recipient collection and returns recipient: undefined.
		userPackMany.mockClear();
		const withoutRecipient = await service.packMany([
			makeMessage('d_norec', { userId: 'u1', recipientId: 'u_only_recipient' }),
		], null, { populateRecipient: false, populateGroup: false });
		expect(userPackMany).toHaveBeenCalledWith(['u1'], null, { detail: false });
		expect(withoutRecipient[0].recipient).toBeUndefined();
	});

	it('packs group messages with joinings, preloaded groups, missing-group fallback, and populateGroup: false', async () => {
		const gPreloaded = makeUserGroup('g_pre', { name: 'Preloaded Group', userId: 'owner_pre' });
		const gDb = makeUserGroup('g_db', { name: 'DB Group', userId: 'owner_db' });
		const gEmpty = makeUserGroup('g_empty', { name: 'Empty Group', userId: 'owner_empty' });

		const { service, groupFindBy, joiningsFind, groupPack } = createService({
			groupsById: { g_db: gDb, g_empty: gEmpty },
			joinings: [
				{ id: 'j1', userGroupId: 'g_db', userId: 'u1' } as UserGroupJoining,
				{ id: 'j2', userGroupId: 'g_db', userId: 'u2' } as UserGroupJoining,
				{ id: 'j3', userGroupId: 'g_pre', userId: 'u3' } as UserGroupJoining,
			],
		});

		const messages = [
			makeMessage('gm1', { userId: 'u1', groupId: 'g_pre', group: gPreloaded }),
			makeMessage('gm2', { userId: 'u1', groupId: 'g_db', group: null }),
			makeMessage('gm3', { userId: 'u2', groupId: 'g_db', group: null }),
			makeMessage('gm4', { userId: 'u1', groupId: 'g_empty', group: null }),
			makeMessage('gm5', { userId: 'u1', groupId: 'g_missing', group: null }),
		];

		const packed = await service.packMany(messages, { id: 'me' });

		expect(groupFindBy).toHaveBeenCalledTimes(1);
		expect(extractInValues<string>(groupFindBy.mock.calls[0][0].id)).toEqual(['g_db', 'g_empty', 'g_missing']);
		expect(joiningsFind).toHaveBeenCalledTimes(1);
		expect(packed[0].group).toEqual({
			id: 'g_pre',
			createdAt: BASE_TIME.toISOString(),
			name: 'Preloaded Group',
			ownerId: 'owner_pre',
			userIds: ['u3'],
		});
		expect(packed[1].group?.userIds).toEqual(['u1', 'u2']);
		expect(packed[2].group?.userIds).toEqual(['u1', 'u2']);
		expect(packed[1].group?.userIds).not.toBe(packed[2].group?.userIds);
		expect(packed[3].group?.userIds).toEqual([]);
		// Missing group falls back to userGroupEntityService.pack.
		expect(groupPack).toHaveBeenCalledWith('g_missing');
		expect(packed[4].group?.name).toBe('fallback_g_missing');

		// All-preloaded group skips userGroupsRepository.findBy while still fetching joinings.
		groupFindBy.mockClear();
		joiningsFind.mockClear();
		const preloadedOnly = await service.packMany([
			makeMessage('gm_pre', { userId: 'u1', groupId: 'g_pre', group: gPreloaded }),
		]);
		expect(groupFindBy).not.toHaveBeenCalled();
		expect(joiningsFind).toHaveBeenCalledTimes(1);
		expect(preloadedOnly[0].group?.userIds).toEqual(['u3']);

		// populateGroup: false skips both group and joining queries.
		groupFindBy.mockClear();
		joiningsFind.mockClear();
		const noGroup = await service.packMany([
			makeMessage('gm_nogrp', { userId: 'u1', groupId: 'g_db', group: null }),
		], null, { populateRecipient: true, populateGroup: false });
		expect(groupFindBy).not.toHaveBeenCalled();
		expect(joiningsFind).not.toHaveBeenCalled();
		expect(noGroup[0].group).toBeUndefined();
	});

	it('deduplicates attached files and falls back on missing files or omitted users', async () => {
		const f1 = makeDriveFile('f1');
		const f2 = makeDriveFile('f2');

		const messages = [
			makeMessage('fm1', { userId: 'u_miss', recipientId: 'u_rec_miss', fileId: 'f1', file: null }),
			makeMessage('fm2', { userId: 'u1', fileId: 'f1', file: null }),
			makeMessage('fm3', { userId: 'u1', fileId: 'f1', file: f1 }),
			makeMessage('fm4', { userId: 'u1', fileId: 'f1', file: makeDriveFile('f1') }),
			makeMessage('fm5', { userId: 'u1', fileId: 'f2', file: f2 }),
			makeMessage('fm6', { userId: 'u1', fileId: 'f_missing', file: null }),
		];

		const { service, filePack, filePackMany, userPack } = createService({
			omitUserIds: new Set(['u_miss', 'u_rec_miss']),
			omitFileIds: new Set(['f_missing']),
		});

		const packed = await service.packMany(messages, { id: 'me' });

		expect(filePackMany).toHaveBeenCalledTimes(1);
		expect(filePackMany).toHaveBeenCalledWith([f1, f2, 'f_missing']);
		// Missing file falls back to driveFileEntityService.pack.
		expect(filePack).toHaveBeenCalledTimes(1);
		expect(filePack).toHaveBeenCalledWith('f_missing');
		// Omitted users fall back to userEntityService.pack for both sender and recipient.
		expect(userPack).toHaveBeenCalledWith('u_miss', { id: 'me' });
		expect(userPack).toHaveBeenCalledWith('u_rec_miss', { id: 'me' });
		expect(packed[0].file?.id).toBe('f1');
		expect(packed[2].file?.id).toBe('f1');
		expect(packed[0].file).not.toBe(packed[2].file);
		expect(packed[5].file?.id).toBe('f_missing');
	});
});
