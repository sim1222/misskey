import { Inject, Injectable } from '@nestjs/common';
import { In } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { AbuseUserReportsRepository } from '@/models/index.js';
import { awaitAll } from '@/misc/prelude/await-all.js';
import type { AbuseUserReport } from '@/models/entities/AbuseUserReport.js';
import type { User } from '@/models/entities/User.js';
import { UserEntityService } from './UserEntityService.js';

@Injectable()
export class AbuseUserReportEntityService {
	constructor(
		@Inject(DI.abuseUserReportsRepository)
		private abuseUserReportsRepository: AbuseUserReportsRepository,

		private userEntityService: UserEntityService,
	) {
	}

	public async pack(
		src: AbuseUserReport['id'] | AbuseUserReport,
	) {
		const report = typeof src === 'object' ? src : await this.abuseUserReportsRepository.findOneByOrFail({ id: src });

		return await awaitAll({
			id: report.id,
			createdAt: report.createdAt.toISOString(),
			comment: report.comment,
			resolved: report.resolved,
			reporterId: report.reporterId,
			targetUserId: report.targetUserId,
			assigneeId: report.assigneeId,
			reporter: this.userEntityService.pack(report.reporter ?? report.reporterId, null, {
				detail: true,
			}),
			targetUser: this.userEntityService.pack(report.targetUser ?? report.targetUserId, null, {
				detail: true,
			}),
			assignee: report.assigneeId ? this.userEntityService.pack(report.assignee ?? report.assigneeId, null, {
				detail: true,
			}) : null,
			forwarded: report.forwarded,
		});
	}

	public async packMany(
		reports: any[],
	) {
		if (reports.length === 0) return [];

		const missingIds = Array.from(new Set(
			reports.filter((x): x is AbuseUserReport['id'] => typeof x === 'string'),
		));
		let resolvedReports: AbuseUserReport[];
		if (missingIds.length > 0) {
			const fetched = await this.abuseUserReportsRepository.findBy({ id: In(missingIds) });
			const fetchedById = new Map(fetched.map(x => [x.id, x] as const));
			resolvedReports = await Promise.all(reports.map(async x =>
				typeof x === 'object' ? x as AbuseUserReport :
				fetchedById.get(x) ?? await this.abuseUserReportsRepository.findOneByOrFail({ id: x }),
			));
		} else {
			resolvedReports = reports as AbuseUserReport[];
		}

		const userSrcs: (User['id'] | User)[] = [];
		const reporterSlots: number[] = [];
		const targetUserSlots: number[] = [];
		const assigneeSlots: (number | null)[] = [];

		for (const report of resolvedReports) {
			reporterSlots.push(userSrcs.length);
			userSrcs.push(report.reporter ?? report.reporterId);

			targetUserSlots.push(userSrcs.length);
			userSrcs.push(report.targetUser ?? report.targetUserId);

			if (report.assigneeId) {
				assigneeSlots.push(userSrcs.length);
				userSrcs.push(report.assignee ?? report.assigneeId);
			} else {
				assigneeSlots.push(null);
			}
		}

		const packedUsers = await this.userEntityService.packMany(userSrcs, null, { detail: true });

		return resolvedReports.map((report, i) => ({
			id: report.id,
			createdAt: report.createdAt.toISOString(),
			comment: report.comment,
			resolved: report.resolved,
			reporterId: report.reporterId,
			targetUserId: report.targetUserId,
			assigneeId: report.assigneeId,
			reporter: packedUsers[reporterSlots[i]],
			targetUser: packedUsers[targetUserSlots[i]],
			assignee: assigneeSlots[i] != null ? packedUsers[assigneeSlots[i]!] : null,
			forwarded: report.forwarded,
		}));
	}
}
