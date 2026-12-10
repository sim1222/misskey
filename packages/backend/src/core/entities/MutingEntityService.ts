import { Inject, Injectable } from '@nestjs/common';
import { In } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { MutingsRepository } from '@/models/index.js';
import { awaitAll } from '@/misc/prelude/await-all.js';
import type { Packed } from '@/misc/schema.js';
import type { } from '@/models/entities/Blocking.js';
import type { User } from '@/models/entities/User.js';
import type { Muting } from '@/models/entities/Muting.js';
import { UserEntityService } from './UserEntityService.js';

@Injectable()
export class MutingEntityService {
	constructor(
		@Inject(DI.mutingsRepository)
		private mutingsRepository: MutingsRepository,

		private userEntityService: UserEntityService,
	) {
	}

	public async pack(
		src: Muting['id'] | Muting,
		me?: { id: User['id'] } | null | undefined,
	): Promise<Packed<'Muting'>> {
		const muting = typeof src === 'object' ? src : await this.mutingsRepository.findOneByOrFail({ id: src });

		return await awaitAll({
			id: muting.id,
			createdAt: muting.createdAt.toISOString(),
			expiresAt: muting.expiresAt ? muting.expiresAt.toISOString() : null,
			muteeId: muting.muteeId,
			mutee: this.userEntityService.pack(muting.muteeId, me, {
				detail: true,
			}),
		});
	}

	public async packMany(
		mutings: any[],
		me: { id: User['id'] },
	): Promise<Packed<'Muting'>[]> {
		if (mutings.length === 0) return [];

		const missingIds = Array.from(new Set(
			mutings.filter((x): x is Muting['id'] => typeof x === 'string'),
		));
		let resolvedMutings: Muting[];
		if (missingIds.length > 0) {
			const fetched = await this.mutingsRepository.findBy({ id: In(missingIds) });
			const fetchedById = new Map(fetched.map(x => [x.id, x] as const));
			resolvedMutings = await Promise.all(mutings.map(async x =>
				typeof x === 'object' ? x as Muting :
				fetchedById.get(x) ?? await this.mutingsRepository.findOneByOrFail({ id: x }),
			));
		} else {
			resolvedMutings = mutings as Muting[];
		}

		const packedMutees = await this.userEntityService.packMany(
			resolvedMutings.map(m => m.mutee ?? m.muteeId),
			me,
			{ detail: true },
		);

		return resolvedMutings.map((muting, i) => ({
			id: muting.id,
			createdAt: muting.createdAt.toISOString(),
			expiresAt: muting.expiresAt ? muting.expiresAt.toISOString() : null,
			muteeId: muting.muteeId,
			mutee: packedMutees[i],
		}));
	}
}

