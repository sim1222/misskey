import type { User } from '@/models/entities/User.js';
import { Inject, Injectable } from '@nestjs/common';
import { In } from 'typeorm';
import { ModuleRef } from '@nestjs/core';
import { DI } from '@/di-symbols.js';
import type { AccessTokensRepository, NotificationsRepository } from '@/models/index.js';
import { awaitAll } from '@/misc/prelude/await-all.js';
import type { AccessToken } from '@/models/entities/AccessToken.js';
import type { Notification } from '@/models/entities/Notification.js';
import type { Note } from '@/models/entities/Note.js';
import type { Packed } from '@/misc/schema.js';
import type { OnModuleInit } from '@nestjs/common';
import type { UserEntityService } from './UserEntityService.js';
import type { NoteEntityService, NotePackHint } from './NoteEntityService.js';
import type { UserGroupInvitationEntityService } from './UserGroupInvitationEntityService.js';

const NOTE_NOTIFICATION_TYPES = new Set<Notification['type']>([
	'mention',
	'reply',
	'renote',
	'quote',
	'reaction',
	'pollVote',
	'pollEnded',
]);

type NotificationPackHint = {
	users?: Map<User['id'], Packed<'UserLite'>>;
	notes?: Map<Note['id'], Packed<'Note'>>;
	noteHintMeId?: User['id'];
	accessTokens?: Map<AccessToken['id'], AccessToken>;
};

@Injectable()
export class NotificationEntityService implements OnModuleInit {
	private userEntityService: UserEntityService;
	private noteEntityService: NoteEntityService;
	private userGroupInvitationEntityService: UserGroupInvitationEntityService;

	constructor(
		private moduleRef: ModuleRef,

		@Inject(DI.notificationsRepository)
		private notificationsRepository: NotificationsRepository,

		@Inject(DI.accessTokensRepository)
		private accessTokensRepository: AccessTokensRepository,

		//private userEntityService: UserEntityService,
		//private noteEntityService: NoteEntityService,
		//private userGroupInvitationEntityService: UserGroupInvitationEntityService,
	) {
	}

	onModuleInit() {
		this.userEntityService = this.moduleRef.get('UserEntityService');
		this.noteEntityService = this.moduleRef.get('NoteEntityService');
		this.userGroupInvitationEntityService = this.moduleRef.get('UserGroupInvitationEntityService');
	}

	public async pack(
		src: Notification['id'] | Notification,
		options?: {
			_hintForEachNotes_?: NotePackHint;
		},
	): Promise<Packed<'Notification'>> {
		return await this.packOne(src, options);
	}

	private async packOne(
		src: Notification['id'] | Notification,
		options?: {
			_hintForEachNotes_?: NotePackHint;
		},
		hint?: NotificationPackHint,
	): Promise<Packed<'Notification'>> {
		const notification = typeof src === 'object' ? src : await this.notificationsRepository.findOneByOrFail({ id: src });
		const token = notification.appAccessTokenId
			? (hint?.accessTokens?.get(notification.appAccessTokenId)
				?? await this.accessTokensRepository.findOneByOrFail({ id: notification.appAccessTokenId }))
			: null;

		const packNote = () => {
			const noteId = notification.note ? notification.note.id : notification.noteId!;
			if (hint?.notes?.has(noteId) && hint.noteHintMeId === notification.notifieeId) {
				return Promise.resolve({ ...hint.notes.get(noteId)! });
			}
			return this.noteEntityService.pack(notification.note ?? notification.noteId!, { id: notification.notifieeId }, {
				detail: true,
				_hint_: options?._hintForEachNotes_,
			});
		};

		return await awaitAll({
			id: notification.id,
			createdAt: notification.createdAt.toISOString(),
			type: notification.type,
			isRead: notification.isRead,
			userId: notification.notifierId,
			user: notification.notifierId
				? (hint?.users?.has(notification.notifierId)
					? Promise.resolve({ ...hint.users.get(notification.notifierId)! })
					: this.userEntityService.pack(notification.notifier ?? notification.notifierId))
				: null,
			...(notification.type === 'mention' ? {
				note: packNote(),
			} : {}),
			...(notification.type === 'reply' ? {
				note: packNote(),
			} : {}),
			...(notification.type === 'renote' ? {
				note: packNote(),
			} : {}),
			...(notification.type === 'quote' ? {
				note: packNote(),
			} : {}),
			...(notification.type === 'reaction' ? {
				note: packNote(),
				reaction: notification.reaction,
			} : {}),
			...(notification.type === 'pollVote' ? {
				note: packNote(),
				choice: notification.choice,
			} : {}),
			...(notification.type === 'pollEnded' ? {
				note: packNote(),
			} : {}),
			...(notification.type === 'groupInvited' ? {
				invitation: this.userGroupInvitationEntityService.pack(notification.userGroupInvitationId!),
			} : {}),
			...(notification.type === 'app' ? {
				body: notification.customBody,
				header: notification.customHeader ?? token?.name,
				icon: notification.customIcon ?? token?.iconUrl,
			} : {}),
		});
	}

	public async packMany(
		notifications: Notification[],
		meId: User['id'],
	): Promise<Packed<'Notification'>[]> {
		if (notifications.length === 0) return [];

		const notifierInputsById = new Map<User['id'], User | User['id']>();
		const noteInputsById = new Map<Note['id'], Note | Note['id']>();
		const tokenIdSet = new Set<AccessToken['id']>();

		for (const notification of notifications) {
			if (notification.notifierId != null) {
				const existing = notifierInputsById.get(notification.notifierId);
				if (existing == null) {
					notifierInputsById.set(notification.notifierId, notification.notifier ?? notification.notifierId);
				} else if (notification.notifier != null && (typeof existing === 'string' || (existing.avatar === undefined && notification.notifier.avatar !== undefined))) {
					notifierInputsById.set(notification.notifierId, notification.notifier);
				}
			}

			if (NOTE_NOTIFICATION_TYPES.has(notification.type) && notification.notifieeId === meId && (notification.note != null || notification.noteId != null)) {
				const noteId = notification.note ? notification.note.id : notification.noteId!;
				const existing = noteInputsById.get(noteId);
				if (existing == null || (typeof existing === 'string' && notification.note != null)) {
					noteInputsById.set(noteId, notification.note ?? noteId);
				}
			}

			if (notification.appAccessTokenId != null) {
				tokenIdSet.add(notification.appAccessTokenId);
			}
		}

		const notifierInputs = Array.from(notifierInputsById.values());
		const noteInputs = Array.from(noteInputsById.values());
		const tokenIds = Array.from(tokenIdSet);

		const [packedUsers, packedNotes, accessTokens] = await Promise.all([
			notifierInputs.length > 0
				? this.userEntityService.packMany(notifierInputs, null, { detail: false })
				: Promise.resolve([] as Packed<'UserLite'>[]),
			noteInputs.length > 0
				? this.noteEntityService.packMany(noteInputs, { id: meId }, { detail: true })
				: Promise.resolve([] as Packed<'Note'>[]),
			tokenIds.length > 0
				? this.accessTokensRepository.findBy({ id: In(tokenIds) })
				: Promise.resolve([] as AccessToken[]),
		]);

		const hint: NotificationPackHint = {
			noteHintMeId: meId,
		};
		if (packedUsers.length > 0) {
			hint.users = new Map(packedUsers.map(u => [u.id, u] as const));
		}
		if (packedNotes.length > 0) {
			hint.notes = new Map(packedNotes.map(n => [n.id, n] as const));
		}
		if (accessTokens.length > 0) {
			hint.accessTokens = new Map(accessTokens.map(t => [t.id, t] as const));
		}

		return await Promise.all(notifications.map(x => this.packOne(x, undefined, hint)));
	}
}
