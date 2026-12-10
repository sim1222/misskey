import { Inject, Injectable } from '@nestjs/common';
import { In } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { MessagingMessagesRepository, UserGroupJoiningsRepository, UserGroupsRepository } from '@/models/index.js';
import type { Packed } from '@/misc/schema.js';
import type { } from '@/models/entities/Blocking.js';
import type { DriveFile } from '@/models/entities/DriveFile.js';
import type { User } from '@/models/entities/User.js';
import type { UserGroup } from '@/models/entities/UserGroup.js';
import type { UserGroupJoining } from '@/models/entities/UserGroupJoining.js';
import type { MessagingMessage } from '@/models/entities/MessagingMessage.js';
import { UserEntityService } from './UserEntityService.js';
import { DriveFileEntityService } from './DriveFileEntityService.js';
import { UserGroupEntityService } from './UserGroupEntityService.js';

type MessagingMessagePackOptions = {
	populateRecipient?: boolean,
	populateGroup?: boolean,
};

type PackedUserGroupWithMembers = Packed<'UserGroup'> & {
	userIds: User['id'][];
};

type MessagingMessagePackHint = {
	users?: Map<User['id'], Packed<'UserLite'>>;
	groups?: Map<UserGroup['id'], PackedUserGroupWithMembers>;
	files?: Map<DriveFile['id'], Packed<'DriveFile'>>;
};

@Injectable()
export class MessagingMessageEntityService {
	constructor(
		@Inject(DI.messagingMessagesRepository)
		private messagingMessagesRepository: MessagingMessagesRepository,

		@Inject(DI.userGroupsRepository)
		private userGroupsRepository: UserGroupsRepository,

		@Inject(DI.userGroupJoiningsRepository)
		private userGroupJoiningsRepository: UserGroupJoiningsRepository,

		private userEntityService: UserEntityService,
		private userGroupEntityService: UserGroupEntityService,
		private driveFileEntityService: DriveFileEntityService,
	) {
	}

	private async packMessage(
		message: MessagingMessage,
		me: { id: User['id'] } | null | undefined,
		opts: MessagingMessagePackOptions,
		hint?: MessagingMessagePackHint,
	): Promise<Packed<'MessagingMessage'>> {
		const userPromise = hint?.users?.has(message.userId)
			? Promise.resolve({ ...hint.users.get(message.userId)! })
			: this.userEntityService.pack(message.user ?? message.userId, me);

		const recipientPromise = message.recipientId && opts.populateRecipient
			? (hint?.users?.has(message.recipientId)
				? Promise.resolve({ ...hint.users.get(message.recipientId)! })
				: this.userEntityService.pack(message.recipient ?? message.recipientId, me))
			: Promise.resolve(undefined);

		const groupPromise = message.groupId && opts.populateGroup
			? (hint?.groups?.has(message.groupId)
				? (() => {
					const group = hint.groups.get(message.groupId)!;
					return Promise.resolve({ ...group, userIds: [...group.userIds] });
				})()
				: this.userGroupEntityService.pack(message.group ?? message.groupId))
			: Promise.resolve(undefined);

		const filePromise = message.fileId
			? (hint?.files?.has(message.fileId)
				? Promise.resolve({ ...hint.files.get(message.fileId)! })
				: this.driveFileEntityService.pack(message.fileId))
			: Promise.resolve(null);

		const [user, recipient, group, file] = await Promise.all([
			userPromise,
			recipientPromise,
			groupPromise,
			filePromise,
		]);

		return {
			id: message.id,
			createdAt: message.createdAt.toISOString(),
			text: message.text,
			userId: message.userId,
			user,
			recipientId: message.recipientId,
			recipient,
			groupId: message.groupId,
			group,
			fileId: message.fileId,
			file,
			isRead: message.isRead,
			reads: message.reads,
		};
	}

	public async pack(
		src: MessagingMessage['id'] | MessagingMessage,
		me?: { id: User['id'] } | null | undefined,
		options?: MessagingMessagePackOptions,
	): Promise<Packed<'MessagingMessage'>> {
		const opts = options ?? {
			populateRecipient: true,
			populateGroup: true,
		};

		const message = typeof src === 'object' ? src : await this.messagingMessagesRepository.findOneByOrFail({ id: src });

		return await this.packMessage(message, me, opts);
	}

	public async packMany(
		messages: (MessagingMessage['id'] | MessagingMessage)[],
		me?: { id: User['id'] } | null | undefined,
		options?: MessagingMessagePackOptions,
	): Promise<Packed<'MessagingMessage'>[]> {
		if (messages.length === 0) return [];

		const opts = options ?? {
			populateRecipient: true,
			populateGroup: true,
		};

		// Stage 1: Batch-fetch any string-ID messages in a single query.
		const missingMessageIds = Array.from(new Set(
			messages.filter((m): m is MessagingMessage['id'] => typeof m === 'string'),
		));
		const fetchedMessagesById = new Map<MessagingMessage['id'], MessagingMessage>();
		if (missingMessageIds.length > 0) {
			const fetched = await this.messagingMessagesRepository.findBy({
				id: In(missingMessageIds),
			});
			for (const msg of fetched) {
				fetchedMessagesById.set(msg.id, msg);
			}
		}

		// Preserve input order and fall back to findOneByOrFail on any missing ID to match pack().
		const resolved = await Promise.all(messages.map(async src => {
			if (typeof src === 'object') return src;
			const found = fetchedMessagesById.get(src);
			if (found != null) return found;
			return await this.messagingMessagesRepository.findOneByOrFail({ id: src });
		}));

		// Stage 2: Collect unique users, recipients, groups, and drive files across the batch.
		const userInputsById = new Map<User['id'], User | User['id']>();
		const addUserInput = (id: User['id'], entity: User | null | undefined): void => {
			const existing = userInputsById.get(id);
			if (existing == null) {
				userInputsById.set(id, entity ?? id);
			} else if (entity != null && (typeof existing === 'string' || (existing.avatar === undefined && entity.avatar !== undefined))) {
				userInputsById.set(id, entity);
			}
		};

		const groupEntitiesById = new Map<UserGroup['id'], UserGroup>();
		const allGroupIds = new Set<UserGroup['id']>();
		const fileInputsById = new Map<DriveFile['id'], DriveFile | DriveFile['id']>();

		for (const msg of resolved) {
			addUserInput(msg.userId, msg.user);
			if (msg.recipientId && opts.populateRecipient) {
				addUserInput(msg.recipientId, msg.recipient);
			}
			if (msg.groupId && opts.populateGroup) {
				allGroupIds.add(msg.groupId);
				if (msg.group != null) {
					groupEntitiesById.set(msg.groupId, msg.group);
				}
			}
			if (msg.fileId) {
				const existingFile = fileInputsById.get(msg.fileId);
				if (existingFile == null || (typeof existingFile === 'string' && msg.file != null)) {
					fileInputsById.set(msg.fileId, msg.file ?? msg.fileId);
				}
			}
		}

		const userInputs = Array.from(userInputsById.values());
		const uniqueGroupIds = Array.from(allGroupIds);
		const missingGroupIds = uniqueGroupIds.filter(id => !groupEntitiesById.has(id));
		const fileInputs = Array.from(fileInputsById.values());

		const [packedUsers, fetchedGroups, groupJoinings, packedFiles] = await Promise.all([
			this.userEntityService.packMany(userInputs, me, { detail: false }),
			missingGroupIds.length > 0
				? this.userGroupsRepository.findBy({ id: In(missingGroupIds) })
				: Promise.resolve([] as UserGroup[]),
			uniqueGroupIds.length > 0
				? this.userGroupJoiningsRepository.find({
					where: { userGroupId: In(uniqueGroupIds) },
					select: { userGroupId: true, userId: true },
				})
				: Promise.resolve([] as UserGroupJoining[]),
			fileInputs.length > 0
				? this.driveFileEntityService.packMany(fileInputs)
				: Promise.resolve([] as Packed<'DriveFile'>[]),
		]);

		for (const group of fetchedGroups) {
			groupEntitiesById.set(group.id, group);
		}

		const memberIdsByGroupId = new Map<UserGroup['id'], User['id'][]>();
		for (const joining of groupJoinings) {
			let list = memberIdsByGroupId.get(joining.userGroupId);
			if (list == null) {
				list = [];
				memberIdsByGroupId.set(joining.userGroupId, list);
			}
			list.push(joining.userId);
		}

		const packedGroupsById = new Map<UserGroup['id'], PackedUserGroupWithMembers>();
		for (const groupId of uniqueGroupIds) {
			const group = groupEntitiesById.get(groupId);
			if (group == null) continue;
			packedGroupsById.set(groupId, {
				id: group.id,
				createdAt: group.createdAt.toISOString(),
				name: group.name,
				ownerId: group.userId,
				userIds: memberIdsByGroupId.get(groupId) ?? [],
			});
		}

		const hint: MessagingMessagePackHint = {
			users: new Map(packedUsers.map(u => [u.id, u] as const)),
			groups: packedGroupsById,
			files: new Map(packedFiles.map(f => [f.id, f] as const)),
		};

		// Stage 3: Assemble results in exact input order, falling back to pack() on any miss.
		return await Promise.all(resolved.map(msg => this.packMessage(msg, me, opts, hint)));
	}
}

