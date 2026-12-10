import { Inject, Injectable } from '@nestjs/common';
import { In } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { ModerationLogsRepository } from '@/models/index.js';
import { awaitAll } from '@/misc/prelude/await-all.js';
import type { Packed } from '@/misc/schema.js';
import type { } from '@/models/entities/Blocking.js';
import type { User } from '@/models/entities/User.js';
import type { ModerationLog } from '@/models/entities/ModerationLog.js';
import { UserEntityService } from './UserEntityService.js';

@Injectable()
export class ModerationLogEntityService {
	constructor(
		@Inject(DI.moderationLogsRepository)
		private moderationLogsRepository: ModerationLogsRepository,

		private userEntityService: UserEntityService,
	) {
	}

	public async pack(
		src: ModerationLog['id'] | ModerationLog,
	) {
		const log = typeof src === 'object' ? src : await this.moderationLogsRepository.findOneByOrFail({ id: src });

		return await awaitAll({
			id: log.id,
			createdAt: log.createdAt.toISOString(),
			type: log.type,
			info: log.info,
			userId: log.userId,
			user: this.userEntityService.pack(log.user ?? log.userId, null, {
				detail: true,
			}),
		});
	}

	public async packMany(
		reports: any[],
	) {
		if (reports.length === 0) return [];

		const missingIds = Array.from(new Set(
			reports.filter((x): x is ModerationLog['id'] => typeof x === 'string'),
		));
		let resolvedLogs: ModerationLog[];
		if (missingIds.length > 0) {
			const fetched = await this.moderationLogsRepository.findBy({ id: In(missingIds) });
			const fetchedById = new Map(fetched.map(x => [x.id, x] as const));
			resolvedLogs = await Promise.all(reports.map(async x =>
				typeof x === 'object' ? x as ModerationLog :
				fetchedById.get(x) ?? await this.moderationLogsRepository.findOneByOrFail({ id: x }),
			));
		} else {
			resolvedLogs = reports as ModerationLog[];
		}

		const packedUsers = await this.userEntityService.packMany(
			resolvedLogs.map(log => log.user ?? log.userId),
			null,
			{ detail: true },
		);

		return resolvedLogs.map((log, i) => ({
			id: log.id,
			createdAt: log.createdAt.toISOString(),
			type: log.type,
			info: log.info,
			userId: log.userId,
			user: packedUsers[i],
		}));
	}
}

