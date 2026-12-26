import { Brackets } from 'typeorm';
import { Inject, Injectable } from '@nestjs/common';
import type { NotesRepository, FollowingsRepository } from '@/models/index.js';
import type { Note } from '@/models/entities/Note.js';
import type { User } from '@/models/entities/User.js';
import { Cache } from '@/misc/cache.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { QueryService } from '@/core/QueryService.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { MetaService } from '@/core/MetaService.js';
import { NoteReadService } from '@/core/NoteReadService.js';
import { DI } from '@/di-symbols.js';

export const meta = {
	tags: ['notes'],

	requireCredential: true,

	res: {
		type: 'array',
		optional: false, nullable: false,
		items: {
			type: 'object',
			optional: false, nullable: false,
			ref: 'Note',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		following: { type: 'boolean', default: false },
		limit: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
		sinceId: { type: 'string', format: 'misskey:id' },
		untilId: { type: 'string', format: 'misskey:id' },
		visibility: { type: 'string' },
	},
	required: [],
} as const;

/** Up to this many notes addressed to the reader, the page is picked among their ids. */
export const candidateLimit = 3000;

// eslint-disable-next-line import/no-default-export
@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> {
	/** Readers seen above candidateLimit within the last hour, whose ids are not collected again. */
	private overLimitCache = new Cache<true>(1000 * 60 * 60);

	constructor(
		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

		@Inject(DI.followingsRepository)
		private followingsRepository: FollowingsRepository,

		private noteEntityService: NoteEntityService,
		private queryService: QueryService,
		private noteReadService: NoteReadService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const followingQuery = this.followingsRepository.createQueryBuilder('following')
				.select('following.followeeId')
				.where('following.followerId = :followerId', { followerId: me.id });

			const query = this.queryService.makePaginationQuery(this.notesRepository.createQueryBuilder('note'), ps.sinceId, ps.untilId)
				.andWhere(new Brackets(qb => { qb
					.where(`'{"${me.id}"}' <@ note.mentions`)
					.orWhere(`'{"${me.id}"}' <@ note.visibleUserIds`);
				}))
				.innerJoinAndSelect('note.user', 'user')
				.leftJoinAndSelect('user.avatar', 'avatar')
				.leftJoinAndSelect('user.banner', 'banner')
				.leftJoinAndSelect('note.reply', 'reply')
				.leftJoinAndSelect('note.renote', 'renote')
				.leftJoinAndSelect('reply.user', 'replyUser')
				.leftJoinAndSelect('replyUser.avatar', 'replyUserAvatar')
				.leftJoinAndSelect('replyUser.banner', 'replyUserBanner')
				.leftJoinAndSelect('renote.user', 'renoteUser')
				.leftJoinAndSelect('renoteUser.avatar', 'renoteUserAvatar')
				.leftJoinAndSelect('renoteUser.banner', 'renoteUserBanner');

			this.queryService.generateVisibilityQuery(query, me);
			this.queryService.generateMutedUserQuery(query, me);
			this.queryService.generateMutedNoteThreadQuery(query, me);
			this.queryService.generateBlockedUserQuery(query, me);

			if (ps.visibility) {
				query.andWhere('note.visibility = :visibility', { visibility: ps.visibility });
			}

			if (ps.following) {
				query.andWhere(`((note.userId IN (${ followingQuery.getQuery() })) OR (note.userId = :meId))`, { meId: me.id });
				query.setParameters(followingQuery.getParameters());
			}

			const candidateIds = await this.findCandidateIds(me.id);
			if (candidateIds) query.andWhere('note.id = ANY(:candidateIds)', { candidateIds });

			const mentions = await query.take(ps.limit).getMany();

			this.noteReadService.read(me.id, mentions);

			return await this.noteEntityService.packMany(mentions, me);
		});
	}

	/** The ids of all notes addressed to the reader, or null when the reader is above candidateLimit. */
	private async findCandidateIds(userId: User['id']): Promise<Note['id'][] | null> {
		if (this.overLimitCache.get(userId)) return null;

		// For a single id, <@ implies &&, so the result is the same. Both together lower the number of rows the planner
		// expects, and with it the chance of JIT compilation and parallel workers for this short read.
		const addressedToUser = new Brackets(qb => { qb
			.where(`('{"${userId}"}' <@ note.mentions AND '{"${userId}"}' && note.mentions)`)
			.orWhere(`('{"${userId}"}' <@ note.visibleUserIds AND '{"${userId}"}' && note.visibleUserIds)`);
		});

		// A materialized CTE is planned as if all of its rows were needed, so the outer LIMIT does not turn it into a
		// sequential scan, and it still stops fetching notes at that LIMIT.
		const candidates = await this.notesRepository.manager.createQueryBuilder()
			.addCommonTableExpression(this.notesRepository.createQueryBuilder('note').select('note.id', 'id').where(addressedToUser), 'candidate', { materialized: true })
			.select('candidate.id', 'id')
			.from('candidate', 'candidate')
			.limit(candidateLimit + 1)
			.getRawMany<{ id: Note['id'] }>();

		if (candidates.length > candidateLimit) {
			this.overLimitCache.set(userId, true);
			return null;
		}

		return candidates.map(candidate => candidate.id);
	}
}
