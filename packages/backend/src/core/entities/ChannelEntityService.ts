import { Inject, Injectable } from '@nestjs/common';
import { In } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { ChannelFollowingsRepository, ChannelsRepository, DriveFilesRepository, NoteUnreadsRepository } from '@/models/index.js';
import type { Packed } from '@/misc/schema.js';
import type { } from '@/models/entities/Blocking.js';
import type { User } from '@/models/entities/User.js';
import type { Channel } from '@/models/entities/Channel.js';
import { UserEntityService } from './UserEntityService.js';
import { DriveFileEntityService } from './DriveFileEntityService.js';

@Injectable()
export class ChannelEntityService {
	constructor(
		@Inject(DI.channelsRepository)
		private channelsRepository: ChannelsRepository,

		@Inject(DI.channelFollowingsRepository)
		private channelFollowingsRepository: ChannelFollowingsRepository,

		@Inject(DI.noteUnreadsRepository)
		private noteUnreadsRepository: NoteUnreadsRepository,

		@Inject(DI.driveFilesRepository)
		private driveFilesRepository: DriveFilesRepository,

		private userEntityService: UserEntityService,
		private driveFileEntityService: DriveFileEntityService,
	) {
	}

	public async pack(
		src: Channel['id'] | Channel,
		me?: { id: User['id'] } | null | undefined,
	): Promise<Packed<'Channel'>> {
		return (await this.packMany([src], me))[0];
	}

	public async packMany(
		srcs: (Channel['id'] | Channel)[],
		me?: { id: User['id'] } | null | undefined,
	): Promise<Packed<'Channel'>[]> {
		if (srcs.length === 0) return [];

		const missingIds = Array.from(new Set(
			srcs.filter((src): src is Channel['id'] => typeof src === 'string'),
		));
		const channelsById = new Map<Channel['id'], Channel>();
		if (missingIds.length > 0) {
			const fetched = await this.channelsRepository.findBy({ id: In(missingIds) });
			for (const channel of fetched) {
				channelsById.set(channel.id, channel);
			}
		}

		const channels: Channel[] = [];
		for (const src of srcs) {
			if (typeof src === 'object') {
				channels.push(src);
			} else {
				const found = channelsById.get(src);
				channels.push(found ?? await this.channelsRepository.findOneByOrFail({ id: src }));
			}
		}

		const uniqueChannelIds = Array.from(new Set(channels.map(c => c.id)));
		const bannerIds = Array.from(new Set(
			channels.map(c => c.bannerId).filter((id): id is string => id != null),
		));
		const meId = me ? me.id : null;

		const [banners, unreadRows, followingRows] = await Promise.all([
			bannerIds.length > 0
				? this.driveFilesRepository.findBy({ id: In(bannerIds) })
				: Promise.resolve([]),
			meId != null
				// Semi-join via unnest + EXISTS stops after 1 index tuple per channel,
				// avoiding scanning all unread rows in high-volume channels.
				? this.noteUnreadsRepository.query(
					`SELECT c.id AS "channelId"
					FROM unnest($2::varchar[]) AS c(id)
					WHERE EXISTS (
						SELECT 1
						FROM "note_unread" u
						WHERE u."userId" = $1
							AND u."noteChannelId" = c.id
					)`,
					[meId, uniqueChannelIds],
				) as Promise<{ channelId: Channel['id'] }[]>
				: Promise.resolve([]),
			meId != null
				? this.channelFollowingsRepository.createQueryBuilder('following')
					.select('following.followeeId', 'channelId')
					.where('following.followerId = :followerId', { followerId: meId })
					.andWhere('following.followeeId IN (:...channelIds)', { channelIds: uniqueChannelIds })
					.getRawMany<{ channelId: Channel['id'] }>()
				: Promise.resolve([]),
		]);

		const bannersById = new Map(banners.map(f => [f.id, f] as const));
		const unreadChannelIds = new Set(unreadRows.map(r => r.channelId));
		const followingChannelIds = new Set(followingRows.map(r => r.channelId));

		return channels.map(channel => {
			const banner = channel.bannerId ? bannersById.get(channel.bannerId) ?? null : null;

			return {
				id: channel.id,
				createdAt: channel.createdAt.toISOString(),
				lastNotedAt: channel.lastNotedAt ? channel.lastNotedAt.toISOString() : null,
				name: channel.name,
				description: channel.description,
				userId: channel.userId,
				bannerUrl: banner ? this.driveFileEntityService.getPublicUrl(banner, false) : null,
				usersCount: channel.usersCount,
				notesCount: channel.notesCount,

				...(meId != null ? {
					isFollowing: followingChannelIds.has(channel.id),
					hasUnreadNote: unreadChannelIds.has(channel.id),
				} : {}),
			};
		});
	}
}

