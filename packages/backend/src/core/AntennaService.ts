import { Inject, Injectable } from '@nestjs/common';
import { Redis } from 'ioredis';
import { In } from 'typeorm';
import type { Antenna } from '@/models/entities/Antenna.js';
import type { Note } from '@/models/entities/Note.js';
import type { User } from '@/models/entities/User.js';
import { IdService } from '@/core/IdService.js';
import { isUserRelated } from '@/misc/is-user-related.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import * as Acct from '@/misc/acct.js';
import { Cache } from '@/misc/cache.js';
import type { Packed } from '@/misc/schema.js';
import { DI } from '@/di-symbols.js';
import type { MutingsRepository, BlockingsRepository, NotesRepository, AntennaNotesRepository, AntennasRepository, UserGroupJoiningsRepository, UserListJoiningsRepository } from '@/models/index.js';
import { UtilityService } from './UtilityService.js';
import type { OnApplicationShutdown } from '@nestjs/common';

export type AntennaCheckContext = {
	listUsers: Map<string, Set<User['id']>>;
	groupUsers: Map<string, Set<User['id']>>;
};

function hasUser(users: User['id'][] | ReadonlySet<User['id']>, id: User['id']): boolean {
	return Array.isArray(users) ? users.includes(id) : users.has(id);
}

@Injectable()
export class AntennaService implements OnApplicationShutdown {
	private antennasFetched: boolean;
	private antennas: Antenna[];
	private blockingCache: Cache<User['id'][]>;

	constructor(
		@Inject(DI.redisSubscriber)
		private redisSubscriber: Redis,

		@Inject(DI.mutingsRepository)
		private mutingsRepository: MutingsRepository,

		@Inject(DI.blockingsRepository)
		private blockingsRepository: BlockingsRepository,

		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

		@Inject(DI.antennaNotesRepository)
		private antennaNotesRepository: AntennaNotesRepository,

		@Inject(DI.antennasRepository)
		private antennasRepository: AntennasRepository,

		@Inject(DI.userGroupJoiningsRepository)
		private userGroupJoiningsRepository: UserGroupJoiningsRepository,

		@Inject(DI.userListJoiningsRepository)
		private userListJoiningsRepository: UserListJoiningsRepository,

		private utilityService: UtilityService,
		private idService: IdService,
		private globalEventServie: GlobalEventService,
	) {
		this.antennasFetched = false;
		this.antennas = [];
		this.blockingCache = new Cache<User['id'][]>(1000 * 60 * 5);

		this.onRedisMessage = this.onRedisMessage.bind(this);
		this.redisSubscriber.on('message', this.onRedisMessage);
	}

	public onApplicationShutdown(signal?: string | undefined) {
		this.redisSubscriber.off('message', this.onRedisMessage);
	}

	private async onRedisMessage(_: string, data: string): Promise<void> {
		const obj = JSON.parse(data);

		if (obj.channel === 'internal') {
			const { type, body } = obj.message;
			switch (type) {
				case 'antennaCreated':
					this.antennas.push(body);
					break;
				case 'antennaUpdated':
					this.antennas[this.antennas.findIndex(a => a.id === body.id)] = body;
					break;
				case 'antennaDeleted':
					this.antennas = this.antennas.filter(a => a.id !== body.id);
					break;
				default:
					break;
			}
		}
	}

	public async addNoteToAntenna(antenna: Antenna, note: Note, noteUser: { id: User['id']; }): Promise<void> {
		// 通知しない設定になっているか、自分自身の投稿なら既読にする
		const read = !antenna.notify || (antenna.userId === noteUser.id);
	
		this.antennaNotesRepository.insert({
			id: this.idService.genId(),
			antennaId: antenna.id,
			noteId: note.id,
			read: read,
		});
	
		this.globalEventServie.publishAntennaStream(antenna.id, 'note', note);
	
		if (!read) {
			const mutings = await this.mutingsRepository.find({
				where: {
					muterId: antenna.userId,
				},
				select: { muteeId: true },
			});
	
			// Copy
			const _note: Note = {
				...note,
			};
	
			if (note.replyId != null) {
				_note.reply = await this.notesRepository.findOneByOrFail({ id: note.replyId });
			}
			if (note.renoteId != null) {
				_note.renote = await this.notesRepository.findOneByOrFail({ id: note.renoteId });
			}
	
			if (isUserRelated(_note, new Set<string>(mutings.map(x => x.muteeId)))) {
				return;
			}
	
			// 2秒経っても既読にならなかったら通知
			setTimeout(async () => {
				if (await this.hasUnreadNote([antenna.id])) {
					this.globalEventServie.publishMainStream(antenna.userId, 'unreadAntenna', antenna);
				}
			}, 2000);
		}
	}

	// NOTE: フォローしているユーザーのノート、リストのユーザーのノート、グループのユーザーのノート指定はパフォーマンス上の理由で無効になっている

	/**
	 * Preload list and group memberships once before checking a batch of antennas.
	 */
	public async createCheckContext(antennas: Antenna[]): Promise<AntennaCheckContext> {
		const listUsers = new Map<string, Set<User['id']>>();
		const groupUsers = new Map<string, Set<User['id']>>();

		const listIds = new Set<string>();
		const groupJoiningIds = new Set<string>();
		for (const antenna of antennas) {
			if (antenna.src === 'list' && antenna.userListId != null) {
				listIds.add(antenna.userListId);
			} else if (antenna.src === 'group' && antenna.userGroupJoiningId != null) {
				groupJoiningIds.add(antenna.userGroupJoiningId);
			}
		}

		if (listIds.size > 0) {
			for (const listId of listIds) listUsers.set(listId, new Set());
			const rows = await this.userListJoiningsRepository.find({
				where: { userListId: In([...listIds]) },
				select: { userListId: true, userId: true },
			});
			for (const row of rows) listUsers.get(row.userListId)!.add(row.userId);
		}

		if (groupJoiningIds.size > 0) {
			const joinings = await this.userGroupJoiningsRepository.find({
				where: { id: In([...groupJoiningIds]) },
				select: { id: true, userGroupId: true },
			});
			const groupIds = new Set(joinings.map(j => j.userGroupId));
			if (groupIds.size > 0) {
				const membersByGroup = new Map<string, Set<User['id']>>();
				for (const groupId of groupIds) membersByGroup.set(groupId, new Set());
				const members = await this.userGroupJoiningsRepository.find({
					where: { userGroupId: In([...groupIds]) },
					select: { userGroupId: true, userId: true },
				});
				for (const member of members) membersByGroup.get(member.userGroupId)!.add(member.userId);
				for (const joining of joinings) groupUsers.set(joining.id, membersByGroup.get(joining.userGroupId)!);
			}
		}

		return { listUsers, groupUsers };
	}

	/**
	 * noteUserFollowers / antennaUserFollowing はどちらか一方が指定されていればよい
	 */
	public async checkHitAntenna(antenna: Antenna, note: (Note | Packed<'Note'>), noteUser: { id: User['id']; username: string; host: string | null; }, noteUserFollowers?: User['id'][], antennaUserFollowing?: User['id'][] | ReadonlySet<User['id']>, context?: AntennaCheckContext): Promise<boolean> {
		if (note.visibility === 'specified') return false;
	
		// アンテナ作成者がノート作成者にブロックされていたらスキップ
		const blockings = await this.blockingCache.fetch(noteUser.id, () => this.blockingsRepository.findBy({ blockerId: noteUser.id }).then(res => res.map(x => x.blockeeId)));
		if (blockings.some(blocking => blocking === antenna.userId)) return false;
	
		if (note.visibility === 'followers') {
			if (noteUserFollowers && !noteUserFollowers.includes(antenna.userId)) return false;
			if (antennaUserFollowing && !hasUser(antennaUserFollowing, note.userId)) return false;
		}
	
		if (!antenna.withReplies && note.replyId != null) return false;
	
		if (antenna.src === 'home') {
			if (noteUserFollowers && !noteUserFollowers.includes(antenna.userId)) return false;
			if (antennaUserFollowing && !hasUser(antennaUserFollowing, note.userId)) return false;
		} else if (antenna.src === 'list') {
			const cached = context?.listUsers.get(antenna.userListId!);
			if (cached) {
				if (!cached.has(note.userId)) return false;
			} else {
				const listUsers = (await this.userListJoiningsRepository.findBy({
					userListId: antenna.userListId!,
				})).map(x => x.userId);

				if (!listUsers.includes(note.userId)) return false;
			}
		} else if (antenna.src === 'group') {
			const cached = context?.groupUsers.get(antenna.userGroupJoiningId!);
			if (cached) {
				if (!cached.has(note.userId)) return false;
			} else {
				const joining = await this.userGroupJoiningsRepository.findOneByOrFail({ id: antenna.userGroupJoiningId! });

				const groupUsers = (await this.userGroupJoiningsRepository.findBy({
					userGroupId: joining.userGroupId,
				})).map(x => x.userId);

				if (!groupUsers.includes(note.userId)) return false;
			}
		} else if (antenna.src === 'users') {
			const accts = antenna.users.map(x => {
				const { username, host } = Acct.parse(x);
				return this.utilityService.getFullApAccount(username, host).toLowerCase();
			});
			if (!accts.includes(this.utilityService.getFullApAccount(noteUser.username, noteUser.host).toLowerCase())) return false;
		}
	
		const keywords = antenna.keywords
			// Clean up
			.map(xs => xs.filter(x => x !== ''))
			.filter(xs => xs.length > 0);
	
		if (keywords.length > 0) {
			if (note.text == null) return false;
	
			const matched = keywords.some(and =>
				and.every(keyword =>
					antenna.caseSensitive
						? note.text!.includes(keyword)
						: note.text!.toLowerCase().includes(keyword.toLowerCase()),
				));
	
			if (!matched) return false;
		}
	
		const excludeKeywords = antenna.excludeKeywords
			// Clean up
			.map(xs => xs.filter(x => x !== ''))
			.filter(xs => xs.length > 0);
	
		if (excludeKeywords.length > 0) {
			if (note.text == null) return false;
	
			const matched = excludeKeywords.some(and =>
				and.every(keyword =>
					antenna.caseSensitive
						? note.text!.includes(keyword)
						: note.text!.toLowerCase().includes(keyword.toLowerCase()),
				));
	
			if (matched) return false;
		}
	
		if (antenna.withFile) {
			if (note.fileIds && note.fileIds.length === 0) return false;
		}
	
		// TODO: eval expression
	
		return true;
	}

	/** Return the subset of antenna IDs that still have at least one unread note. */
	public async findUnreadAntennaIds(antennaIds: Antenna['id'][]): Promise<Set<Antenna['id']>> {
		if (antennaIds.length === 0) return new Set();
		const rows = await this.antennaNotesRepository.createQueryBuilder('antenna_note')
			.select('DISTINCT antenna_note.antennaId', 'antennaId')
			.where('antenna_note.antennaId IN (:...antennaIds)', { antennaIds })
			.andWhere('antenna_note.read = false')
			.getRawMany<{ antennaId: Antenna['id'] }>();
		return new Set(rows.map(r => r.antennaId));
	}

	/** Whether any of the antennas has a note its owner has not read. */
	public async hasUnreadNote(antennaIds: Antenna['id'][]): Promise<boolean> {
		if (antennaIds.length === 0) return false;
		// The order makes the planner use the partial unread index; without it, LIMIT 1 tends to
		// scan the table from the start when the antennas have many rows, all of them read.
		const unread = await this.antennaNotesRepository.findOne({
			where: { antennaId: In(antennaIds), read: false },
			order: { antennaId: 'ASC', id: 'ASC' },
			select: { id: true },
		});
		return unread != null;
	}

	public async getAntennas() {
		if (!this.antennasFetched) {
			this.antennas = await this.antennasRepository.find();
			this.antennasFetched = true;
		}
	
		return this.antennas;
	}
}
