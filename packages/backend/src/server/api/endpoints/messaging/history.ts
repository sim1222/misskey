import { Inject, Injectable } from '@nestjs/common';
import { In } from 'typeorm';
import { Endpoint } from '@/server/api/endpoint-base.js';
import type { MessagingMessage } from '@/models/entities/MessagingMessage.js';
import type { MutingsRepository, UserGroupJoiningsRepository, MessagingMessagesRepository } from '@/models/index.js';
import { MessagingMessageEntityService } from '@/core/entities/MessagingMessageEntityService.js';
import { DI } from '@/di-symbols.js';

export const meta = {
	tags: ['messaging'],

	requireCredential: true,

	kind: 'read:messaging',

	res: {
		type: 'array',
		optional: false, nullable: false,
		items: {
			type: 'object',
			optional: false, nullable: false,
			ref: 'MessagingMessage',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		limit: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
		group: { type: 'boolean', default: false },
	},
	required: [],
} as const;

// eslint-disable-next-line import/no-default-export
@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> {
	constructor(
		@Inject(DI.messagingMessagesRepository)
		private messagingMessagesRepository: MessagingMessagesRepository,

		@Inject(DI.mutingsRepository)
		private mutingsRepository: MutingsRepository,

		@Inject(DI.userGroupJoiningsRepository)
		private userGroupJoiningsRepository: UserGroupJoiningsRepository,

		private messagingMessageEntityService: MessagingMessageEntityService,
	) {
		super(meta, paramDef, async (ps, me) => {
			let ids: MessagingMessage['id'][];

			if (ps.group) {
				const groups = await this.userGroupJoiningsRepository.find({
					where: { userId: me.id },
					select: { userGroupId: true },
				}).then(xs => xs.map(x => x.userGroupId));

				if (groups.length === 0) {
					return [];
				}

				const rows: { id: MessagingMessage['id'] }[] = await this.messagingMessagesRepository.query(
					`SELECT latest.id
					FROM (
						SELECT DISTINCT ON (m."groupId") m.id, m."createdAt"
						FROM messaging_message m
						WHERE m."groupId" = ANY($1::varchar[])
						ORDER BY m."groupId", m."createdAt" DESC
					) latest
					ORDER BY latest."createdAt" DESC
					LIMIT $2`,
					[groups, ps.limit],
				);
				ids = rows.map(r => r.id);
			} else {
				const muteIds = await this.mutingsRepository.find({
					where: { muterId: me.id },
					select: { muteeId: true },
				}).then(xs => xs.map(x => x.muteeId));

				const rows: { id: MessagingMessage['id'] }[] = muteIds.length > 0
					? await this.messagingMessagesRepository.query(
						`SELECT latest.id
						FROM (
							SELECT DISTINCT ON (
								CASE WHEN m."userId" = $1 THEN m."recipientId" ELSE m."userId" END
							) m.id, m."createdAt"
							FROM messaging_message m
							WHERE (m."userId" = $1 OR m."recipientId" = $1)
								AND m."groupId" IS NULL
								AND m."userId" <> ALL($2::varchar[])
								AND m."recipientId" <> ALL($2::varchar[])
							ORDER BY
								CASE WHEN m."userId" = $1 THEN m."recipientId" ELSE m."userId" END,
								m."createdAt" DESC
						) latest
						ORDER BY latest."createdAt" DESC
						LIMIT $3`,
						[me.id, muteIds, ps.limit],
					)
					: await this.messagingMessagesRepository.query(
						`SELECT latest.id
						FROM (
							SELECT DISTINCT ON (
								CASE WHEN m."userId" = $1 THEN m."recipientId" ELSE m."userId" END
							) m.id, m."createdAt"
							FROM messaging_message m
							WHERE (m."userId" = $1 OR m."recipientId" = $1)
								AND m."groupId" IS NULL
							ORDER BY
								CASE WHEN m."userId" = $1 THEN m."recipientId" ELSE m."userId" END,
								m."createdAt" DESC
						) latest
						ORDER BY latest."createdAt" DESC
						LIMIT $2`,
						[me.id, ps.limit],
					);
				ids = rows.map(r => r.id);
			}

			if (ids.length === 0) {
				return [];
			}

			// Fetch full MessagingMessage entities by PK and preserve the winning createdAt DESC order.
			const messages = await this.messagingMessagesRepository.findBy({
				id: In(ids),
			});
			const messageById = new Map(messages.map(m => [m.id, m] as const));
			const history = ids
				.map(id => messageById.get(id))
				.filter((m): m is MessagingMessage => m != null);

			return await this.messagingMessageEntityService.packMany(history, me);
		});
	}
}
