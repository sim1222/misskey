import { Inject, Injectable } from '@nestjs/common';
import { In } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { BlockingsRepository } from '@/models/index.js';
import { awaitAll } from '@/misc/prelude/await-all.js';
import type { Packed } from '@/misc/schema.js';
import type { Blocking } from '@/models/entities/Blocking.js';
import type { User } from '@/models/entities/User.js';
import { UserEntityService } from './UserEntityService.js';

@Injectable()
export class BlockingEntityService {
	constructor(
		@Inject(DI.blockingsRepository)
		private blockingsRepository: BlockingsRepository,

		private userEntityService: UserEntityService,
	) {
	}

	public async pack(
		src: Blocking['id'] | Blocking,
		me?: { id: User['id'] } | null | undefined,
	): Promise<Packed<'Blocking'>> {
		const blocking = typeof src === 'object' ? src : await this.blockingsRepository.findOneByOrFail({ id: src });

		return await awaitAll({
			id: blocking.id,
			createdAt: blocking.createdAt.toISOString(),
			blockeeId: blocking.blockeeId,
			blockee: this.userEntityService.pack(blocking.blockeeId, me, {
				detail: true,
			}),
		});
	}

	public async packMany(
		blockings: any[],
		me: { id: User['id'] },
	): Promise<Packed<'Blocking'>[]> {
		if (blockings.length === 0) return [];

		const missingIds = Array.from(new Set(
			blockings.filter((x): x is Blocking['id'] => typeof x === 'string'),
		));
		let resolvedBlockings: Blocking[];
		if (missingIds.length > 0) {
			const fetched = await this.blockingsRepository.findBy({ id: In(missingIds) });
			const fetchedById = new Map(fetched.map(x => [x.id, x] as const));
			resolvedBlockings = await Promise.all(blockings.map(async x =>
				typeof x === 'object' ? x as Blocking :
				fetchedById.get(x) ?? await this.blockingsRepository.findOneByOrFail({ id: x }),
			));
		} else {
			resolvedBlockings = blockings as Blocking[];
		}

		const packedBlockees = await this.userEntityService.packMany(
			resolvedBlockings.map(b => b.blockee ?? b.blockeeId),
			me,
			{ detail: true },
		);

		return resolvedBlockings.map((blocking, i) => ({
			id: blocking.id,
			createdAt: blocking.createdAt.toISOString(),
			blockeeId: blocking.blockeeId,
			blockee: packedBlockees[i],
		}));
	}
}
