import { Inject, Injectable } from '@nestjs/common';
import { In } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { FollowingsRepository } from '@/models/index.js';
import { awaitAll } from '@/misc/prelude/await-all.js';
import type { Packed } from '@/misc/schema.js';
import type { } from '@/models/entities/Blocking.js';
import type { User } from '@/models/entities/User.js';
import type { Following } from '@/models/entities/Following.js';
import { UserEntityService } from './UserEntityService.js';

type LocalFollowerFollowing = Following & {
	followerHost: null;
	followerInbox: null;
	followerSharedInbox: null;
};

type RemoteFollowerFollowing = Following & {
	followerHost: string;
	followerInbox: string;
	followerSharedInbox: string;
};

type LocalFolloweeFollowing = Following & {
	followeeHost: null;
	followeeInbox: null;
	followeeSharedInbox: null;
};

type RemoteFolloweeFollowing = Following & {
	followeeHost: string;
	followeeInbox: string;
	followeeSharedInbox: string;
};

@Injectable()
export class FollowingEntityService {
	constructor(
		@Inject(DI.followingsRepository)
		private followingsRepository: FollowingsRepository,

		private userEntityService: UserEntityService,
	) {
	}

	public isLocalFollower(following: Following): following is LocalFollowerFollowing {
		return following.followerHost == null;
	}

	public isRemoteFollower(following: Following): following is RemoteFollowerFollowing {
		return following.followerHost != null;
	}

	public isLocalFollowee(following: Following): following is LocalFolloweeFollowing {
		return following.followeeHost == null;
	}

	public isRemoteFollowee(following: Following): following is RemoteFolloweeFollowing {
		return following.followeeHost != null;
	}

	public async pack(
		src: Following['id'] | Following,
		me?: { id: User['id'] } | null | undefined,
		opts?: {
			populateFollowee?: boolean;
			populateFollower?: boolean;
		},
	): Promise<Packed<'Following'>> {
		const following = typeof src === 'object' ? src : await this.followingsRepository.findOneByOrFail({ id: src });

		if (opts == null) opts = {};

		return await awaitAll({
			id: following.id,
			createdAt: following.createdAt.toISOString(),
			followeeId: following.followeeId,
			followerId: following.followerId,
			followee: opts.populateFollowee ? this.userEntityService.pack(following.followee ?? following.followeeId, me, {
				detail: true,
			}) : undefined,
			follower: opts.populateFollower ? this.userEntityService.pack(following.follower ?? following.followerId, me, {
				detail: true,
			}) : undefined,
		});
	}

	public async packMany(
		followings: any[],
		me?: { id: User['id'] } | null | undefined,
		opts?: {
			populateFollowee?: boolean;
			populateFollower?: boolean;
		},
	): Promise<Packed<'Following'>[]> {
		if (followings.length === 0) return [];

		const missingIds = Array.from(new Set(
			followings.filter((x): x is Following['id'] => typeof x === 'string'),
		));
		let resolvedFollowings: Following[];
		if (missingIds.length > 0) {
			const fetched = await this.followingsRepository.findBy({ id: In(missingIds) });
			const fetchedById = new Map(fetched.map(x => [x.id, x] as const));
			resolvedFollowings = await Promise.all(followings.map(async x =>
				typeof x === 'object' ? x as Following :
				fetchedById.get(x) ?? await this.followingsRepository.findOneByOrFail({ id: x }),
			));
		} else {
			resolvedFollowings = followings as Following[];
		}

		const options = opts ?? {};
		const userSrcs: (User['id'] | User)[] = [];
		const followeeSlots: number[] = [];
		const followerSlots: number[] = [];

		if (options.populateFollowee) {
			for (const following of resolvedFollowings) {
				followeeSlots.push(userSrcs.length);
				userSrcs.push(following.followee ?? following.followeeId);
			}
		}
		if (options.populateFollower) {
			for (const following of resolvedFollowings) {
				followerSlots.push(userSrcs.length);
				userSrcs.push(following.follower ?? following.followerId);
			}
		}

		const packedUsers = userSrcs.length > 0
			? await this.userEntityService.packMany(userSrcs, me, { detail: true })
			: [];

		return resolvedFollowings.map((following, i) => ({
			id: following.id,
			createdAt: following.createdAt.toISOString(),
			followeeId: following.followeeId,
			followerId: following.followerId,
			followee: options.populateFollowee ? packedUsers[followeeSlots[i]] : undefined,
			follower: options.populateFollower ? packedUsers[followerSlots[i]] : undefined,
		}));
	}
}

