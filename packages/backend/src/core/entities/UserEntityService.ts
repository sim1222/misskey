import { forwardRef, Inject, Injectable } from '@nestjs/common';
import { In, Not } from 'typeorm';
import Ajv from 'ajv';
import { ModuleRef } from '@nestjs/core';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import type { Packed } from '@/misc/schema.js';
import type { Promiseable } from '@/misc/prelude/await-all.js';
import { awaitAll } from '@/misc/prelude/await-all.js';
import { USER_ACTIVE_THRESHOLD, USER_ONLINE_THRESHOLD } from '@/const.js';
import { Cache } from '@/misc/cache.js';
import type { Instance } from '@/models/entities/Instance.js';
import type { ILocalUser, IRemoteUser, User } from '@/models/entities/User.js';
import { birthdaySchema, descriptionSchema, localUsernameSchema, locationSchema, nameSchema, passwordSchema } from '@/models/entities/User.js';
import type { UserNotePining } from '@/models/entities/UserNotePining.js';
import type { UserProfile } from '@/models/entities/UserProfile.js';
import type { UserSecurityKey } from '@/models/entities/UserSecurityKey.js';
import type { UsersRepository, UserSecurityKeysRepository, FollowingsRepository, FollowRequestsRepository, BlockingsRepository, MutingsRepository, DriveFilesRepository, NoteUnreadsRepository, ChannelFollowingsRepository, NotificationsRepository, UserNotePiningsRepository, UserProfilesRepository, InstancesRepository, AnnouncementReadsRepository, MessagingMessagesRepository, UserGroupJoiningsRepository, AnnouncementsRepository, PagesRepository } from '@/models/index.js';
import type { OnModuleInit } from '@nestjs/common';
import type { AntennaService } from '../AntennaService.js';
import type { CustomEmojiService } from '../CustomEmojiService.js';
import type { NoteEntityService } from './NoteEntityService.js';
import type { DriveFileEntityService } from './DriveFileEntityService.js';
import type { PageEntityService } from './PageEntityService.js';

type IsUserDetailed<Detailed extends boolean> = Detailed extends true ? Packed<'UserDetailed'> : Packed<'UserLite'>;
type IsMeAndIsUserDetailed<ExpectsMe extends boolean | null, Detailed extends boolean> =
	Detailed extends true ? 
		ExpectsMe extends true ? Packed<'MeDetailed'> :
		ExpectsMe extends false ? Packed<'UserDetailedNotMe'> :
		Packed<'UserDetailed'> :
	Packed<'UserLite'>;

type UserRelation = {
	id: User['id'];
	isFollowing: boolean;
	isFollowed: boolean;
	hasPendingFollowRequestFromYou: boolean;
	hasPendingFollowRequestToYou: boolean;
	isBlocking: boolean;
	isBlocked: boolean;
	isMuted: boolean;
};

type UserPackHint = {
	users?: Map<User['id'], User>;
	instances?: Map<string, Instance | null>;
	profiles?: Map<User['id'], UserProfile>;
	pins?: Map<User['id'], UserNotePining[]>;
	packedPinnedNotes?: Map<User['id'], Packed<'Note'>[]>;
	relations?: Map<User['id'], UserRelation>;
	hasSecurityKeys?: Map<User['id'], boolean>;
	securityKeysList?: Map<User['id'], Pick<UserSecurityKey, 'id' | 'name' | 'lastUsed'>[]>;
};

const ajv = new Ajv();

function isLocalUser(user: User): user is ILocalUser;
function isLocalUser<T extends { host: User['host'] }>(user: T): user is T & { host: null; };
function isLocalUser(user: User | { host: User['host'] }): boolean {
	return user.host == null;
}

function isRemoteUser(user: User): user is IRemoteUser;
function isRemoteUser<T extends { host: User['host'] }>(user: T): user is T & { host: string; };
function isRemoteUser(user: User | { host: User['host'] }): boolean {
	return !isLocalUser(user);
}

@Injectable()
export class UserEntityService implements OnModuleInit {
	private noteEntityService: NoteEntityService;
	private driveFileEntityService: DriveFileEntityService;
	private pageEntityService: PageEntityService;
	private customEmojiService: CustomEmojiService;
	private antennaService: AntennaService;
	private userInstanceCache: Cache<Instance | null>;

	constructor(
		private moduleRef: ModuleRef,

		@Inject(DI.config)
		private config: Config,

		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,

		@Inject(DI.userSecurityKeysRepository)
		private userSecurityKeysRepository: UserSecurityKeysRepository,

		@Inject(DI.followingsRepository)
		private followingsRepository: FollowingsRepository,

		@Inject(DI.followRequestsRepository)
		private followRequestsRepository: FollowRequestsRepository,

		@Inject(DI.blockingsRepository)
		private blockingsRepository: BlockingsRepository,

		@Inject(DI.mutingsRepository)
		private mutingsRepository: MutingsRepository,

		@Inject(DI.driveFilesRepository)
		private driveFilesRepository: DriveFilesRepository,

		@Inject(DI.noteUnreadsRepository)
		private noteUnreadsRepository: NoteUnreadsRepository,

		@Inject(DI.channelFollowingsRepository)
		private channelFollowingsRepository: ChannelFollowingsRepository,

		@Inject(DI.notificationsRepository)
		private notificationsRepository: NotificationsRepository,

		@Inject(DI.userNotePiningsRepository)
		private userNotePiningsRepository: UserNotePiningsRepository,

		@Inject(DI.userProfilesRepository)
		private userProfilesRepository: UserProfilesRepository,

		@Inject(DI.instancesRepository)
		private instancesRepository: InstancesRepository,

		@Inject(DI.announcementReadsRepository)
		private announcementReadsRepository: AnnouncementReadsRepository,

		@Inject(DI.messagingMessagesRepository)
		private messagingMessagesRepository: MessagingMessagesRepository,

		@Inject(DI.userGroupJoiningsRepository)
		private userGroupJoiningsRepository: UserGroupJoiningsRepository,

		@Inject(DI.announcementsRepository)
		private announcementsRepository: AnnouncementsRepository,

		@Inject(DI.pagesRepository)
		private pagesRepository: PagesRepository,

		//private noteEntityService: NoteEntityService,
		//private driveFileEntityService: DriveFileEntityService,
		//private pageEntityService: PageEntityService,
		//private customEmojiService: CustomEmojiService,
		//private antennaService: AntennaService,
	) {
		this.userInstanceCache = new Cache<Instance | null>(1000 * 60 * 60 * 3);
	}

	onModuleInit() {
		this.noteEntityService = this.moduleRef.get('NoteEntityService');
		this.driveFileEntityService = this.moduleRef.get('DriveFileEntityService');
		this.pageEntityService = this.moduleRef.get('PageEntityService');
		this.customEmojiService = this.moduleRef.get('CustomEmojiService');
		this.antennaService = this.moduleRef.get('AntennaService');
	}

	//#region Validators
	public validateLocalUsername = ajv.compile(localUsernameSchema);
	public validatePassword = ajv.compile(passwordSchema);
	public validateName = ajv.compile(nameSchema);
	public validateDescription = ajv.compile(descriptionSchema);
	public validateLocation = ajv.compile(locationSchema);
	public validateBirthday = ajv.compile(birthdaySchema);
	//#endregion

	public isLocalUser = isLocalUser;
	public isRemoteUser = isRemoteUser;

	public async getRelation(me: User['id'], target: User['id']) {
		return awaitAll({
			id: target,
			isFollowing: this.followingsRepository.count({
				where: {
					followerId: me,
					followeeId: target,
				},
				take: 1,
			}).then(n => n > 0),
			isFollowed: this.followingsRepository.count({
				where: {
					followerId: target,
					followeeId: me,
				},
				take: 1,
			}).then(n => n > 0),
			hasPendingFollowRequestFromYou: this.followRequestsRepository.count({
				where: {
					followerId: me,
					followeeId: target,
				},
				take: 1,
			}).then(n => n > 0),
			hasPendingFollowRequestToYou: this.followRequestsRepository.count({
				where: {
					followerId: target,
					followeeId: me,
				},
				take: 1,
			}).then(n => n > 0),
			isBlocking: this.blockingsRepository.count({
				where: {
					blockerId: me,
					blockeeId: target,
				},
				take: 1,
			}).then(n => n > 0),
			isBlocked: this.blockingsRepository.count({
				where: {
					blockerId: target,
					blockeeId: me,
				},
				take: 1,
			}).then(n => n > 0),
			isMuted: this.mutingsRepository.count({
				where: {
					muterId: me,
					muteeId: target,
				},
				take: 1,
			}).then(n => n > 0),
		});
	}

	public async getRelationMany(me: User['id'], targets: User['id'][]): Promise<Map<User['id'], UserRelation>> {
		const uniqueTargets = Array.from(new Set(targets));
		const relations = new Map<User['id'], UserRelation>();
		if (uniqueTargets.length === 0) {
			return relations;
		}

		// Select only the target ID column so PostgreSQL can serve each batch query
		// via an Index Only Scan on the composite unique indexes.
		const [
			followings,
			followed,
			followReqsFromYou,
			followReqsToYou,
			blockings,
			blocked,
			mutings,
		] = await Promise.all([
			this.followingsRepository.createQueryBuilder('following')
				.select('following.followeeId', 'id')
				.where('following.followerId = :me', { me })
				.andWhere('following.followeeId IN (:...targets)', { targets: uniqueTargets })
				.getRawMany<{ id: User['id'] }>(),
			this.followingsRepository.createQueryBuilder('following')
				.select('following.followerId', 'id')
				.where('following.followerId IN (:...targets)', { targets: uniqueTargets })
				.andWhere('following.followeeId = :me', { me })
				.getRawMany<{ id: User['id'] }>(),
			this.followRequestsRepository.createQueryBuilder('followRequest')
				.select('followRequest.followeeId', 'id')
				.where('followRequest.followerId = :me', { me })
				.andWhere('followRequest.followeeId IN (:...targets)', { targets: uniqueTargets })
				.getRawMany<{ id: User['id'] }>(),
			this.followRequestsRepository.createQueryBuilder('followRequest')
				.select('followRequest.followerId', 'id')
				.where('followRequest.followerId IN (:...targets)', { targets: uniqueTargets })
				.andWhere('followRequest.followeeId = :me', { me })
				.getRawMany<{ id: User['id'] }>(),
			this.blockingsRepository.createQueryBuilder('blocking')
				.select('blocking.blockeeId', 'id')
				.where('blocking.blockerId = :me', { me })
				.andWhere('blocking.blockeeId IN (:...targets)', { targets: uniqueTargets })
				.getRawMany<{ id: User['id'] }>(),
			this.blockingsRepository.createQueryBuilder('blocking')
				.select('blocking.blockerId', 'id')
				.where('blocking.blockerId IN (:...targets)', { targets: uniqueTargets })
				.andWhere('blocking.blockeeId = :me', { me })
				.getRawMany<{ id: User['id'] }>(),
			this.mutingsRepository.createQueryBuilder('muting')
				.select('muting.muteeId', 'id')
				.where('muting.muterId = :me', { me })
				.andWhere('muting.muteeId IN (:...targets)', { targets: uniqueTargets })
				.getRawMany<{ id: User['id'] }>(),
		]);

		const followingSet = new Set(followings.map(x => x.id));
		const followedSet = new Set(followed.map(x => x.id));
		const followReqFromYouSet = new Set(followReqsFromYou.map(x => x.id));
		const followReqToYouSet = new Set(followReqsToYou.map(x => x.id));
		const blockingSet = new Set(blockings.map(x => x.id));
		const blockedSet = new Set(blocked.map(x => x.id));
		const mutingSet = new Set(mutings.map(x => x.id));

		for (const target of uniqueTargets) {
			relations.set(target, {
				id: target,
				isFollowing: followingSet.has(target),
				isFollowed: followedSet.has(target),
				hasPendingFollowRequestFromYou: followReqFromYouSet.has(target),
				hasPendingFollowRequestToYou: followReqToYouSet.has(target),
				isBlocking: blockingSet.has(target),
				isBlocked: blockedSet.has(target),
				isMuted: mutingSet.has(target),
			});
		}

		return relations;
	}

	public async getHasUnreadMessagingMessage(userId: User['id'], prefetchedMutedUserIds?: Promise<User['id'][]>): Promise<boolean> {
		const mutedUserIds = await (prefetchedMutedUserIds ?? this.mutingsRepository.findBy({
			muterId: userId,
		}).then(mute => mute.map(x => x.muteeId)));

		const joinings = await this.userGroupJoiningsRepository.findBy({ userId: userId });

		const groupQs = Promise.all(joinings.map(j => this.messagingMessagesRepository.createQueryBuilder('message')
			.where('message.groupId = :groupId', { groupId: j.userGroupId })
			.andWhere('message.userId != :userId', { userId: userId })
			.andWhere('NOT (:userId = ANY(message.reads))', { userId: userId })
			.andWhere('message.createdAt > :joinedAt', { joinedAt: j.createdAt }) // 自分が加入する前の会話については、未読扱いしない
			.getOne().then(x => x != null)));

		const [withUser, withGroups] = await Promise.all([
			this.messagingMessagesRepository.count({
				where: {
					recipientId: userId,
					isRead: false,
					...(mutedUserIds.length > 0 ? { userId: Not(In(mutedUserIds)) } : {}),
				},
				take: 1,
			}).then(count => count > 0),
			groupQs,
		]);

		return withUser || withGroups.some(x => x);
	}

	public async getHasUnreadAnnouncement(userId: User['id']): Promise<boolean> {
		const reads = await this.announcementReadsRepository.findBy({
			userId: userId,
		});

		const count = await this.announcementsRepository.countBy(reads.length > 0 ? {
			id: Not(In(reads.map(read => read.announcementId))),
		} : {});

		return count > 0;
	}

	public async getHasUnreadAntenna(userId: User['id']): Promise<boolean> {
		const myAntennas = (await this.antennaService.getAntennas()).filter(a => a.userId === userId);

		return await this.antennaService.hasUnreadNote(myAntennas.map(x => x.id));
	}

	public async getHasUnreadChannel(userId: User['id']): Promise<boolean> {
		const channels = await this.channelFollowingsRepository.find({
			where: { followerId: userId },
			select: { followeeId: true },
		});

		// The order makes the planner walk the partial composite index instead of scanning all unread rows.
		const unread = channels.length > 0 ? await this.noteUnreadsRepository.findOne({
			where: {
				userId: userId,
				noteChannelId: In(channels.map(x => x.followeeId)),
			},
			order: { noteChannelId: 'ASC', id: 'ASC' },
			select: { id: true },
		}) : null;

		return unread != null;
	}

	public async getHasUnreadNotification(userId: User['id'], prefetchedMutedUserIds?: Promise<User['id'][]>): Promise<boolean> {
		const mutedUserIds = await (prefetchedMutedUserIds ?? this.mutingsRepository.findBy({
			muterId: userId,
		}).then(mute => mute.map(m => m.muteeId)));

		// The order makes the planner walk the partial unread index instead of counting every unread row.
		const unread = await this.notificationsRepository.findOne({
			where: {
				notifieeId: userId,
				...(mutedUserIds.length > 0 ? { notifierId: Not(In(mutedUserIds)) } : {}),
				isRead: false,
			},
			order: { id: 'DESC' },
			select: { id: true },
		});

		return unread != null;
	}

	public async getHasPendingReceivedFollowRequest(userId: User['id']): Promise<boolean> {
		const request = await this.followRequestsRepository.findOne({
			where: { followeeId: userId },
			select: { id: true },
		});

		return request != null;
	}

	public getOnlineStatus(user: User): 'unknown' | 'online' | 'active' | 'offline' {
		if (user.hideOnlineStatus) return 'unknown';
		if (user.lastActiveDate == null) return 'unknown';
		const elapsed = Date.now() - user.lastActiveDate.getTime();
		return (
			elapsed < USER_ONLINE_THRESHOLD ? 'online' :
			elapsed < USER_ACTIVE_THRESHOLD ? 'active' :
			'offline'
		);
	}

	public async getAvatarUrl(user: User): Promise<string> {
		if (user.avatar) {
			return this.driveFileEntityService.getPublicUrl(user.avatar, true) ?? this.getIdenticonUrl(user.id);
		} else if (user.avatarId) {
			const avatar = await this.driveFilesRepository.findOneByOrFail({ id: user.avatarId });
			return this.driveFileEntityService.getPublicUrl(avatar, true) ?? this.getIdenticonUrl(user.id);
		} else {
			return this.getIdenticonUrl(user.id);
		}
	}

	public getAvatarUrlSync(user: User): string {
		if (user.avatar) {
			return this.driveFileEntityService.getPublicUrl(user.avatar, true) ?? this.getIdenticonUrl(user.id);
		} else {
			return this.getIdenticonUrl(user.id);
		}
	}

	public getIdenticonUrl(userId: User['id']): string {
		return `${this.config.url}/identicon/${userId}`;
	}

	public async pack<ExpectsMe extends boolean | null = null, D extends boolean = false>(
		src: User['id'] | User,
		me?: { id: User['id'] } | null | undefined,
		options?: {
			detail?: D,
			includeSecrets?: boolean,
		},
	): Promise<IsMeAndIsUserDetailed<ExpectsMe, D>> {
		return await this.packOne<ExpectsMe, D>(src, me, options);
	}

	private async packOne<ExpectsMe extends boolean | null = null, D extends boolean = false>(
		src: User['id'] | User,
		me?: { id: User['id'] } | null | undefined,
		options?: {
			detail?: D,
			includeSecrets?: boolean,
		},
		hint?: UserPackHint,
	): Promise<IsMeAndIsUserDetailed<ExpectsMe, D>> {
		const opts = Object.assign({
			detail: false,
			includeSecrets: false,
		}, options);

		let user: User;

		if (typeof src === 'object' && src != null) {
			user = src;
			if (src.avatar === undefined && src.avatarId) src.avatar = await this.driveFilesRepository.findOneBy({ id: src.avatarId }) ?? null;
			if ((hint == null || opts.detail) && src.banner === undefined && src.bannerId) src.banner = await this.driveFilesRepository.findOneBy({ id: src.bannerId }) ?? null;
		} else if (typeof src === 'string' && hint?.users?.has(src)) {
			user = hint.users.get(src)!;
		} else {
			user = await this.usersRepository.findOneOrFail({
				where: { id: src },
				relations: {
					avatar: true,
					banner: true,
				},
			});
		}

		const meId = me ? me.id : null;
		const isMe = meId === user.id;

		const relation = meId && !isMe && opts.detail
			? (hint?.relations?.get(user.id) ?? await this.getRelation(meId, user.id))
			: null;
		const pins = opts.detail
			? (hint?.pins?.get(user.id) ?? await this.userNotePiningsRepository.createQueryBuilder('pin')
				.where('pin.userId = :userId', { userId: user.id })
				.innerJoinAndSelect('pin.note', 'note')
				.orderBy('pin.id', 'DESC')
				.getMany())
			: [];
		const profile = opts.detail
			? (hint?.profiles?.get(user.id) ?? await this.userProfilesRepository.findOneByOrFail({ userId: user.id }))
			: null;

		const followingCount = profile == null ? null :
			(profile.ffVisibility === 'public') || isMe ? user.followingCount :
			(profile.ffVisibility === 'followers') && (relation && relation.isFollowing) ? user.followingCount :
			null;

		const followersCount = profile == null ? null :
			(profile.ffVisibility === 'public') || isMe ? user.followersCount :
			(profile.ffVisibility === 'followers') && (relation && relation.isFollowing) ? user.followersCount :
			null;

		const falsy = opts.detail ? false : undefined;

		const formatInstance = (instance: Instance | null) => instance ? {
			name: instance.name,
			softwareName: instance.softwareName,
			softwareVersion: instance.softwareVersion,
			iconUrl: instance.iconUrl,
			faviconUrl: instance.faviconUrl,
			themeColor: instance.themeColor,
		} : undefined;

		const mutedUserIdsPromise = opts.detail && isMe
			? this.mutingsRepository.find({
				where: { muterId: user.id },
				select: { muteeId: true },
			}).then(mute => mute.map(m => m.muteeId))
			: undefined;

		const hintedSecurityKeysList = hint?.securityKeysList?.get(user.id);
		const securityKeysListPromise = opts.detail && opts.includeSecrets && profile!.twoFactorEnabled && hintedSecurityKeysList === undefined
			? this.userSecurityKeysRepository.find({
				where: { userId: user.id },
				select: { id: true, name: true, lastUsed: true },
			})
			: null;

		const packed = {
			id: user.id,
			name: user.name,
			username: user.username,
			host: user.host,
			avatarUrl: this.getAvatarUrlSync(user),
			avatarBlurhash: user.avatar?.blurhash ?? null,
			avatarColor: null, // 後方互換性のため
			isAdmin: user.isAdmin ?? falsy,
			isModerator: user.isModerator ?? falsy,
			isBot: user.isBot ?? falsy,
			isCat: user.isCat ?? falsy,
			instance: user.host ? (
				hint?.instances?.has(user.host)
					? formatInstance(hint.instances.get(user.host)!)
					: this.userInstanceCache.fetch(user.host,
						() => this.instancesRepository.findOneBy({ host: user.host! }),
						v => v != null,
					).then(formatInstance)
			) : undefined,
			emojis: this.customEmojiService.populateEmojis(user.emojis, user.host),
			onlineStatus: this.getOnlineStatus(user),
			driveCapacityOverrideMb: user.driveCapacityOverrideMb,

			...(opts.detail ? {
				url: profile!.url,
				uri: user.uri,
				createdAt: user.createdAt.toISOString(),
				updatedAt: user.updatedAt ? user.updatedAt.toISOString() : null,
				lastFetchedAt: user.lastFetchedAt ? user.lastFetchedAt.toISOString() : null,
				bannerUrl: user.banner ? this.driveFileEntityService.getPublicUrl(user.banner, false) : null,
				bannerBlurhash: user.banner?.blurhash ?? null,
				bannerColor: null, // 後方互換性のため
				isLocked: user.isLocked,
				isSilenced: user.isSilenced ?? falsy,
				isSuspended: user.isSuspended ?? falsy,
				description: profile!.description,
				location: profile!.location,
				birthday: profile!.birthday,
				lang: profile!.lang,
				fields: profile!.fields,
				followersCount: followersCount ?? 0,
				followingCount: followingCount ?? 0,
				notesCount: user.notesCount,
				pinnedNoteIds: pins.map(pin => pin.noteId),
				pinnedNotes: hint?.packedPinnedNotes?.has(user.id)
					? [...hint.packedPinnedNotes.get(user.id)!]
					: this.noteEntityService.packMany(pins.map(pin => pin.note!), me, {
						detail: true,
					}),
				pinnedPageId: profile!.pinnedPageId,
				pinnedPage: profile!.pinnedPageId ? this.pageEntityService.pack(profile!.pinnedPageId, me) : null,
				publicReactions: profile!.publicReactions,
				ffVisibility: profile!.ffVisibility,
				twoFactorEnabled: profile!.twoFactorEnabled,
				usePasswordLessLogin: profile!.usePasswordLessLogin,
				securityKeys: profile!.twoFactorEnabled
					? (hint?.hasSecurityKeys?.has(user.id)
						? hint.hasSecurityKeys.get(user.id)!
						: securityKeysListPromise
							? securityKeysListPromise.then(list => list.length >= 1)
							: this.userSecurityKeysRepository.countBy({
								userId: user.id,
							}).then(result => result >= 1))
					: false,
			} : {}),

			...(opts.detail && isMe ? {
				avatarId: user.avatarId,
				bannerId: user.bannerId,
				injectFeaturedNote: profile!.injectFeaturedNote,
				receiveAnnouncementEmail: profile!.receiveAnnouncementEmail,
				alwaysMarkNsfw: profile!.alwaysMarkNsfw,
				autoSensitive: profile!.autoSensitive,
				carefulBot: profile!.carefulBot,
				autoAcceptFollowed: profile!.autoAcceptFollowed,
				noCrawle: profile!.noCrawle,
				isExplorable: user.isExplorable,
				isDeleted: user.isDeleted,
				hideOnlineStatus: user.hideOnlineStatus,
				hasUnreadSpecifiedNotes: this.noteUnreadsRepository.findOne({
					where: { userId: user.id, isSpecified: true },
					order: { id: 'DESC' },
					select: { id: true },
				}).then(unread => unread != null),
				hasUnreadMentions: this.noteUnreadsRepository.findOne({
					where: { userId: user.id, isMentioned: true },
					order: { id: 'DESC' },
					select: { id: true },
				}).then(unread => unread != null),
				hasUnreadAnnouncement: this.getHasUnreadAnnouncement(user.id),
				hasUnreadAntenna: this.getHasUnreadAntenna(user.id),
				hasUnreadChannel: this.getHasUnreadChannel(user.id),
				hasUnreadMessagingMessage: this.getHasUnreadMessagingMessage(user.id, mutedUserIdsPromise),
				hasUnreadNotification: this.getHasUnreadNotification(user.id, mutedUserIdsPromise),
				hasPendingReceivedFollowRequest: this.getHasPendingReceivedFollowRequest(user.id),
				integrations: profile!.integrations,
				mutedWords: profile!.mutedWords,
				mutedInstances: profile!.mutedInstances,
				mutingNotificationTypes: profile!.mutingNotificationTypes,
				emailNotificationTypes: profile!.emailNotificationTypes,
				showTimelineReplies: user.showTimelineReplies ?? falsy,
			} : {}),

			...(opts.includeSecrets ? {
				email: profile!.email,
				emailVerified: profile!.emailVerified,
				securityKeysList: profile!.twoFactorEnabled
					? (hintedSecurityKeysList !== undefined
						? [...hintedSecurityKeysList]
						: securityKeysListPromise!)
					: [],
			} : {}),

			...(relation ? {
				isFollowing: relation.isFollowing,
				isFollowed: relation.isFollowed,
				hasPendingFollowRequestFromYou: relation.hasPendingFollowRequestFromYou,
				hasPendingFollowRequestToYou: relation.hasPendingFollowRequestToYou,
				isBlocking: relation.isBlocking,
				isBlocked: relation.isBlocked,
				isMuted: relation.isMuted,
			} : {}),
		} as Promiseable<Packed<'User'>> as Promiseable<IsMeAndIsUserDetailed<ExpectsMe, D>>;

		return await awaitAll(packed);
	}

	public async packMany<D extends boolean = false>(
		users: (User['id'] | User)[],
		me?: { id: User['id'] } | null | undefined,
		options?: {
			detail?: D,
			includeSecrets?: boolean,
		},
	): Promise<IsUserDetailed<D>[]> {
		if (users.length === 0) return [];

		const opts = Object.assign({
			detail: false,
			includeSecrets: false,
		}, options);

		// Stage 1: Batch-fetch any string-ID users with avatar and banner relations.
		const missingUserIds = Array.from(new Set(
			users.filter((u): u is User['id'] => typeof u === 'string'),
		));
		const fetchedUsersById = new Map<User['id'], User>();
		if (missingUserIds.length > 0) {
			const fetchedUsers = await this.usersRepository.find({
				where: { id: In(missingUserIds) },
				relations: {
					avatar: true,
					banner: true,
				},
			});
			for (const u of fetchedUsers) {
				fetchedUsersById.set(u.id, u);
			}
		}

		const validUsers: User[] = [];
		for (const src of users) {
			if (typeof src === 'object' && src != null) {
				validUsers.push(src);
			} else if (typeof src === 'string') {
				const found = fetchedUsersById.get(src);
				if (found != null) validUsers.push(found);
			}
		}

		const uniqueUserIds = Array.from(new Set(validUsers.map(u => u.id)));
		const meId = me ? me.id : null;
		const nonMeUserIds = meId != null ? uniqueUserIds.filter(id => id !== meId) : [];

		// Collect unloaded avatar/banner file IDs, uncached remote hosts, and custom emojis.
		const missingFileIds = new Set<string>();
		const uncachedHosts = new Set<string>();
		const emojiTargets: { name: string; host: string | null }[] = [];
		const selfHostLower = this.config.host.toLowerCase();

		for (const u of validUsers) {
			if (u.avatar === undefined && u.avatarId) missingFileIds.add(u.avatarId);
			if (opts.detail && u.banner === undefined && u.bannerId) missingFileIds.add(u.bannerId);
			if (u.host != null && this.userInstanceCache.get(u.host) == null) {
				uncachedHosts.add(u.host);
			}
			if (u.emojis && u.emojis.length > 0) {
				for (const emojiName of u.emojis) {
					const match = emojiName.match(/^(\w+)(?:@([\w.-]+))?$/);
					if (!match) continue;
					const name = match[1];
					const rawHost = match[2];
					const host = rawHost === '.' ? null
						: rawHost === undefined ? u.host
						: rawHost.toLowerCase() === selfHostLower ? null
						: (rawHost || u.host);
					emojiTargets.push({ name, host: host != null ? host.toLowerCase() : null });
				}
			}
		}

		// Stage 2: Fetch independent per-batch relations in parallel.
		const missingFileIdList = Array.from(missingFileIds);
		const uncachedHostList = Array.from(uncachedHosts);

		const [
			driveFiles,
			fetchedInstances,
			,
			profiles,
			allPins,
			relations,
		] = await Promise.all([
			missingFileIdList.length > 0
				? this.driveFilesRepository.findBy({ id: In(missingFileIdList) })
				: Promise.resolve([]),
			uncachedHostList.length > 0
				? this.instancesRepository.findBy({ host: In(uncachedHostList) })
				: Promise.resolve([]),
			emojiTargets.length > 0
				? this.customEmojiService.prefetchEmojis(emojiTargets)
				: Promise.resolve(),
			opts.detail && uniqueUserIds.length > 0
				? this.userProfilesRepository.findBy({ userId: In(uniqueUserIds) })
				: Promise.resolve([]),
			opts.detail && uniqueUserIds.length > 0
				? this.userNotePiningsRepository.createQueryBuilder('pin')
					.where('pin.userId IN (:...userIds)', { userIds: uniqueUserIds })
					.innerJoinAndSelect('pin.note', 'note')
					.orderBy('pin.id', 'DESC')
					.getMany()
				: Promise.resolve([]),
			opts.detail && meId != null && nonMeUserIds.length > 0
				? this.getRelationMany(meId, nonMeUserIds)
				: Promise.resolve(undefined),
		]);

		// Populate missing avatar/banner relations identically to pack()'s findOneBy(...) ?? null.
		if (missingFileIdList.length > 0) {
			const driveFilesById = new Map(driveFiles.map(f => [f.id, f] as const));
			for (const u of validUsers) {
				if (u.avatar === undefined && u.avatarId) {
					u.avatar = driveFilesById.get(u.avatarId) ?? null;
				}
				if (opts.detail && u.banner === undefined && u.bannerId) {
					u.banner = driveFilesById.get(u.bannerId) ?? null;
				}
			}
		}

		// Populate instance cache and per-batch instance map (avoids repeated misses for absent hosts).
		const instancesByHost = new Map<string, Instance | null>();
		if (uncachedHostList.length > 0) {
			for (const host of uncachedHostList) {
				instancesByHost.set(host, null);
			}
			for (const inst of fetchedInstances) {
				this.userInstanceCache.set(inst.host, inst);
				instancesByHost.set(inst.host, inst);
			}
		}

		const hint: UserPackHint = {
			users: fetchedUsersById,
			instances: instancesByHost,
		};

		if (opts.detail) {
			const profilesByUserId = new Map<User['id'], UserProfile>();
			const twoFactorUserIds: User['id'][] = [];
			for (const profile of profiles) {
				profilesByUserId.set(profile.userId, profile);
				if (profile.twoFactorEnabled) {
					twoFactorUserIds.push(profile.userId);
				}
			}

			// Grouping in iteration order preserves exact pin.id DESC ordering per user.
			const pinsByUserId = new Map<User['id'], UserNotePining[]>();
			const packedPinnedNotesByUserId = new Map<User['id'], Packed<'Note'>[]>();
			for (const userId of uniqueUserIds) {
				pinsByUserId.set(userId, []);
				packedPinnedNotesByUserId.set(userId, []);
			}
			for (const pin of allPins) {
				pinsByUserId.get(pin.userId)!.push(pin);
			}

			// Attach already-loaded author entities to pinned notes so NoteEntityService.pack
			// does not re-fetch each pin author and their avatar/banner one by one.
			if (allPins.length > 0) {
				const usersById = new Map(validUsers.map(u => [u.id, u] as const));
				for (const pin of allPins) {
					const pinNote = pin.note!;
					if (pinNote.user == null) {
						const author = usersById.get(pinNote.userId);
						if (author != null) pinNote.user = author;
					}
				}
			}

			// Stage 3: Pack all pinned notes in one batch and fetch security keys for 2FA users.
			const hasSecurityKeysByUserId = new Map<User['id'], boolean>();
			const securityKeysListByUserId = new Map<User['id'], Pick<UserSecurityKey, 'id' | 'name' | 'lastUsed'>[]>();

			const [packedAllPinnedNotes] = await Promise.all([
				allPins.length > 0
					? this.noteEntityService.packMany(allPins.map(pin => pin.note!), me, { detail: true })
					: Promise.resolve([] as Packed<'Note'>[]),
				(async () => {
					if (twoFactorUserIds.length === 0) return;
					if (opts.includeSecrets) {
						const keys = await this.userSecurityKeysRepository.find({
							where: { userId: In(twoFactorUserIds) },
							select: {
								id: true,
								name: true,
								lastUsed: true,
								userId: true,
							},
						});
						for (const userId of twoFactorUserIds) {
							securityKeysListByUserId.set(userId, []);
							hasSecurityKeysByUserId.set(userId, false);
						}
						for (const key of keys) {
							securityKeysListByUserId.get(key.userId)!.push({
								id: key.id,
								name: key.name,
								lastUsed: key.lastUsed,
							});
							hasSecurityKeysByUserId.set(key.userId, true);
						}
					} else {
						const keyRows = await this.userSecurityKeysRepository.createQueryBuilder('key')
							.select('key.userId', 'id')
							.distinct(true)
							.where('key.userId IN (:...userIds)', { userIds: twoFactorUserIds })
							.getRawMany<{ id: User['id'] }>();
						const keyUserSet = new Set(keyRows.map(r => r.id));
						for (const userId of twoFactorUserIds) {
							hasSecurityKeysByUserId.set(userId, keyUserSet.has(userId));
						}
					}
				})(),
			]);

			for (let i = 0; i < allPins.length; i++) {
				packedPinnedNotesByUserId.get(allPins[i].userId)!.push(packedAllPinnedNotes[i]);
			}

			hint.profiles = profilesByUserId;
			hint.pins = pinsByUserId;
			hint.packedPinnedNotes = packedPinnedNotesByUserId;
			hint.relations = relations;
			hint.hasSecurityKeys = hasSecurityKeysByUserId;
			if (opts.includeSecrets) {
				hint.securityKeysList = securityKeysListByUserId;
			}
		}

		// Stage 4: Assemble results in exact input order, preserving MeDetailed and fallback semantics.
		return await Promise.all(users.map(u => this.packOne(u, me, options, hint)));
	}
}
