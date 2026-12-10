import { Inject, Injectable } from '@nestjs/common';
import { In } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { FollowRequestsRepository } from '@/models/index.js';
import { awaitAll } from '@/misc/prelude/await-all.js';
import type { Packed } from '@/misc/schema.js';
import type { } from '@/models/entities/Blocking.js';
import type { User } from '@/models/entities/User.js';
import type { FollowRequest } from '@/models/entities/FollowRequest.js';
import { UserEntityService } from './UserEntityService.js';

@Injectable()
export class FollowRequestEntityService {
	constructor(
		@Inject(DI.followRequestsRepository)
		private followRequestsRepository: FollowRequestsRepository,

		private userEntityService: UserEntityService,
	) {
	}

	public async pack(
		src: FollowRequest['id'] | FollowRequest,
		me?: { id: User['id'] } | null | undefined,
	) {
		const request = typeof src === 'object' ? src : await this.followRequestsRepository.findOneByOrFail({ id: src });

		return {
			id: request.id,
			follower: await this.userEntityService.pack(request.followerId, me),
			followee: await this.userEntityService.pack(request.followeeId, me),
		};
	}

	public async packMany(
		requests: (FollowRequest['id'] | FollowRequest)[],
		me?: { id: User['id'] } | null | undefined,
	) {
		if (requests.length === 0) return [];

		const missingIds = Array.from(new Set(
			requests.filter((x): x is FollowRequest['id'] => typeof x === 'string'),
		));
		let resolvedRequests: FollowRequest[];
		if (missingIds.length > 0) {
			const fetched = await this.followRequestsRepository.findBy({ id: In(missingIds) });
			const fetchedById = new Map(fetched.map(x => [x.id, x] as const));
			resolvedRequests = await Promise.all(requests.map(async x =>
				typeof x === 'object' ? x :
				fetchedById.get(x) ?? await this.followRequestsRepository.findOneByOrFail({ id: x }),
			));
		} else {
			resolvedRequests = requests as FollowRequest[];
		}

		const userSrcs: (User['id'] | User)[] = [];
		for (const req of resolvedRequests) {
			userSrcs.push(req.follower ?? req.followerId);
			userSrcs.push(req.followee ?? req.followeeId);
		}

		const packedUsers = await this.userEntityService.packMany(userSrcs, me);

		return resolvedRequests.map((req, i) => ({
			id: req.id,
			follower: packedUsers[i * 2],
			followee: packedUsers[i * 2 + 1],
		}));
	}
}

