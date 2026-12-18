import { forwardRef, Inject, Injectable } from '@nestjs/common';
import { DataSource, In } from 'typeorm';
import * as mfm from '@/misc/mfm.js';
import { ModuleRef } from '@nestjs/core';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import type { Packed } from '@/misc/schema.js';
import { nyaize } from '@/misc/nyaize.js';
import { awaitAll } from '@/misc/prelude/await-all.js';
import type { User } from '@/models/entities/User.js';
import type { Note } from '@/models/entities/Note.js';
import type { NoteReaction } from '@/models/entities/NoteReaction.js';
import type { DriveFile } from '@/models/entities/DriveFile.js';
import type { Poll } from '@/models/entities/Poll.js';
import type { PollVote } from '@/models/entities/PollVote.js';
import type { Channel } from '@/models/entities/Channel.js';
import type { UsersRepository, NotesRepository, FollowingsRepository, PollsRepository, PollVotesRepository, NoteReactionsRepository, ChannelsRepository, DriveFilesRepository } from '@/models/index.js';
import type { OnModuleInit } from '@nestjs/common';
import type { CustomEmojiService } from '../CustomEmojiService.js';
import type { ReactionService } from '../ReactionService.js';
import type { UserEntityService } from './UserEntityService.js';
import type { DriveFileEntityService } from './DriveFileEntityService.js';

export type NotePackHint = {
	myReactions?: Map<Note['id'], NoteReaction | null>;
	notes?: Map<Note['id'], Note>;
	users?: Map<User['id'], Packed<'UserLite'>>;
	driveFiles?: Map<DriveFile['id'], DriveFile | null>;
	polls?: Map<Note['id'], Poll>;
	pollVotes?: Map<Note['id'], PollVote[]>;
	channels?: Map<Channel['id'], Channel | null>;
	followingAuthors?: Map<User['id'], boolean>;
};

@Injectable()
export class NoteEntityService implements OnModuleInit {
	private userEntityService: UserEntityService;
	private driveFileEntityService: DriveFileEntityService;
	private customEmojiService: CustomEmojiService;
	private reactionService: ReactionService;
	
	constructor(
		private moduleRef: ModuleRef,

		@Inject(DI.db)
		private db: DataSource,

		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,

		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

		@Inject(DI.followingsRepository)
		private followingsRepository: FollowingsRepository,

		@Inject(DI.pollsRepository)
		private pollsRepository: PollsRepository,

		@Inject(DI.pollVotesRepository)
		private pollVotesRepository: PollVotesRepository,

		@Inject(DI.noteReactionsRepository)
		private noteReactionsRepository: NoteReactionsRepository,

		@Inject(DI.channelsRepository)
		private channelsRepository: ChannelsRepository,

		@Inject(DI.driveFilesRepository)
		private driveFilesRepository: DriveFilesRepository,

		//private userEntityService: UserEntityService,
		//private driveFileEntityService: DriveFileEntityService,
		//private customEmojiService: CustomEmojiService,
		//private reactionService: ReactionService,
	) {
	}

	onModuleInit() {
		this.userEntityService = this.moduleRef.get('UserEntityService');
		this.driveFileEntityService = this.moduleRef.get('DriveFileEntityService');
		this.customEmojiService = this.moduleRef.get('CustomEmojiService');
		this.reactionService = this.moduleRef.get('ReactionService');
	}
	
	private async hideNote(packedNote: Packed<'Note'>, meId: User['id'] | null, _hint_?: NotePackHint) {
	// TODO: isVisibleForMe を使うようにしても良さそう(型違うけど)
		let hide = false;

		// visibility が specified かつ自分が指定されていなかったら非表示
		if (packedNote.visibility === 'specified') {
			if (meId == null) {
				hide = true;
			} else if (meId === packedNote.userId) {
				hide = false;
			} else {
			// 指定されているかどうか
				const specified = packedNote.visibleUserIds!.some((id: any) => meId === id);

				if (specified) {
					hide = false;
				} else {
					hide = true;
				}
			}
		}

		// visibility が followers かつ自分が投稿者のフォロワーでなかったら非表示
		if (packedNote.visibility === 'followers') {
			if (meId == null) {
				hide = true;
			} else if (meId === packedNote.userId) {
				hide = false;
			} else if (packedNote.reply && (meId === packedNote.reply.userId)) {
			// 自分の投稿に対するリプライ
				hide = false;
			} else if (packedNote.mentions && packedNote.mentions.some(id => meId === id)) {
			// 自分へのメンション
				hide = false;
			} else if (_hint_?.followingAuthors?.has(packedNote.userId)) {
				hide = !_hint_.followingAuthors.get(packedNote.userId)!;
			} else {
			// フォロワーかどうか
				const following = await this.followingsRepository.findOneBy({
					followeeId: packedNote.userId,
					followerId: meId,
				});

				if (following == null) {
					hide = true;
				} else {
					hide = false;
				}
			}
		}

		if (hide) {
			packedNote.visibleUserIds = undefined;
			packedNote.fileIds = [];
			packedNote.files = [];
			packedNote.text = null;
			packedNote.poll = undefined;
			packedNote.cw = null;
			packedNote.isHidden = true;
		}
	}

	private async populatePoll(note: Note, meId: User['id'] | null, _hint_?: NotePackHint) {
		const poll = _hint_?.polls?.get(note.id) ?? await this.pollsRepository.findOneByOrFail({ noteId: note.id });
		const choices = poll.choices.map(c => ({
			text: c,
			votes: poll.votes[poll.choices.indexOf(c)],
			isVoted: false,
		}));

		if (meId) {
			const votes = _hint_?.pollVotes?.get(note.id)
				?? await this.pollVotesRepository.findBy({
					userId: meId,
					noteId: note.id,
				});
			const applied = poll.multiple ? votes : votes.slice(0, 1);
			for (const vote of applied) {
				choices[vote.choice].isVoted = true;
			}
		}

		return {
			multiple: poll.multiple,
			expiresAt: poll.expiresAt,
			choices,
		};
	}

	private async populateMyReaction(note: Note, meId: User['id'], _hint_?: NotePackHint) {
		if (_hint_?.myReactions) {
			const reaction = _hint_.myReactions.get(note.id);
			if (reaction) {
				return this.reactionService.convertLegacyReaction(reaction.reaction);
			} else if (reaction === null) {
				return undefined;
			}
		// 実装上抜けがあるだけかもしれないので、「ヒントに含まれてなかったら(=undefinedなら)return」のようにはしない
		}

		const reaction = await this.noteReactionsRepository.findOneBy({
			userId: meId,
			noteId: note.id,
		});

		if (reaction) {
			return this.reactionService.convertLegacyReaction(reaction.reaction);
		}

		return undefined;
	}

	private packFiles(
		fileIds: DriveFile['id'][],
		hintDriveFiles?: Map<DriveFile['id'], DriveFile | null>,
	): Promise<Packed<'DriveFile'>[]> {
		if (fileIds.length === 0) return Promise.resolve([]);
		const srcs = hintDriveFiles
			? fileIds.flatMap(id => {
				const file = hintDriveFiles.get(id);
				return file === null ? [] : [file ?? id];
			})
			: fileIds;
		return this.driveFileEntityService.packMany(srcs);
	}

	public async isVisibleForMe(note: Note, meId: User['id'] | null): Promise<boolean> {
		// This code must always be synchronized with the checks in generateVisibilityQuery.
		// visibility が specified かつ自分が指定されていなかったら非表示
		if (note.visibility === 'specified') {
			if (meId == null) {
				return false;
			} else if (meId === note.userId) {
				return true;
			} else {
				// 指定されているかどうか
				return note.visibleUserIds.some((id: any) => meId === id);
			}
		}

		// visibility が followers かつ自分が投稿者のフォロワーでなかったら非表示
		if (note.visibility === 'followers') {
			if (meId == null) {
				return false;
			} else if (meId === note.userId) {
				return true;
			} else if (note.reply && (meId === note.reply.userId)) {
				// 自分の投稿に対するリプライ
				return true;
			} else if (note.mentions && note.mentions.some(id => meId === id)) {
				// 自分へのメンション
				return true;
			} else {
				// フォロワーかどうか
				const [following, user] = await Promise.all([
					this.followingsRepository.count({
						where: {
							followeeId: note.userId,
							followerId: meId,
						},
						take: 1,
					}),
					this.usersRepository.findOneByOrFail({ id: meId }),
				]);

				/* If we know the following, everyhting is fine.

				But if we do not know the following, it might be that both the
				author of the note and the author of the like are remote users,
				in which case we can never know the following. Instead we have
				to assume that the users are following each other.
				*/
				return following > 0 || (note.userHost != null && user.host != null);
			}
		}

		return true;
	}

	public async pack(
		src: Note['id'] | Note,
		me?: { id: User['id'] } | null | undefined,
		options?: {
			detail?: boolean;
			skipHide?: boolean;
			_hint_?: NotePackHint;
		},
	): Promise<Packed<'Note'>> {
		const opts = Object.assign({
			detail: true,
			skipHide: false,
		}, options);

		const meId = me ? me.id : null;
		const note = typeof src === 'object'
			? src
			: (options?._hint_?.notes?.get(src) ?? await this.notesRepository.findOneByOrFail({ id: src }));
		const host = note.userHost;

		let text = note.text;

		if (note.name && (note.url ?? note.uri)) {
			text = `【${note.name}】\n${(note.text ?? '').trim()}\n\n${note.url ?? note.uri}`;
		}

		const channel = note.channelId
			? note.channel
				? note.channel
				: (options?._hint_?.channels?.has(note.channelId)
					? options._hint_.channels.get(note.channelId)!
					: await this.channelsRepository.findOneBy({ id: note.channelId }))
			: null;

		const reactionEmojiNames = Object.keys(note.reactions).filter(x => x.startsWith(':')).map(x => this.reactionService.decodeReaction(x).reaction).map(x => x.replace(/:/g, ''));

		const packed: Packed<'Note'> = await awaitAll({
			id: note.id,
			createdAt: note.createdAt.toISOString(),
			userId: note.userId,
			user: options?._hint_?.users?.has(note.userId)
				? Promise.resolve({ ...options._hint_.users.get(note.userId)! })
				: this.userEntityService.pack(note.user ?? note.userId, me, {
					detail: false,
				}),
			text: text,
			cw: note.cw,
			visibility: note.visibility,
			localOnly: note.localOnly ?? undefined,
			visibleUserIds: note.visibility === 'specified' ? note.visibleUserIds : undefined,
			renoteCount: note.renoteCount,
			repliesCount: note.repliesCount,
			reactions: this.reactionService.convertLegacyReactions(note.reactions),
			tags: note.tags.length > 0 ? note.tags : undefined,
			emojis: this.customEmojiService.populateEmojis(note.emojis.concat(reactionEmojiNames), host),
			fileIds: note.fileIds,
			files: this.packFiles(note.fileIds, options?._hint_?.driveFiles),
			replyId: note.replyId,
			renoteId: note.renoteId,
			channelId: note.channelId ?? undefined,
			channel: channel ? {
				id: channel.id,
				name: channel.name,
			} : undefined,
			mentions: note.mentions.length > 0 ? note.mentions : undefined,
			uri: note.uri ?? undefined,
			url: note.url ?? undefined,

			...(opts.detail ? {
				reply: note.replyId ? this.pack(note.reply ?? note.replyId, me, {
					detail: false,
					_hint_: options?._hint_,
				}) : undefined,

				renote: note.renoteId ? this.pack(note.renote ?? note.renoteId, me, {
					detail: true,
					_hint_: options?._hint_,
				}) : undefined,

				poll: note.hasPoll ? this.populatePoll(note, meId, options?._hint_) : undefined,

				...(meId ? {
					myReaction: this.populateMyReaction(note, meId, options?._hint_),
				} : {}),
			} : {}),
		});

		if (packed.user.isCat && packed.text) {
			const tokens = packed.text ? mfm.parse(packed.text) : [];
			mfm.inspect(tokens, node => {
				if (node.type === 'text') {
					// TODO: quoteなtextはskip
					node.props.text = nyaize(node.props.text);
				}
			});
			packed.text = mfm.toString(tokens);
		}

		if (!opts.skipHide) {
			await this.hideNote(packed, meId, options?._hint_);
		}

		return packed;
	}

	public async preparePackHints(
		srcs: (Note['id'] | Note)[],
		me?: { id: User['id'] } | null | undefined,
		options?: {
			detail?: boolean;
			skipHide?: boolean;
		},
	): Promise<NotePackHint> {
		const opts = Object.assign({
			detail: true,
			skipHide: false,
		}, options);

		const meId = me ? me.id : null;
		const meObj = meId != null ? { id: meId } : null;

		const fetchedTopById = new Map<Note['id'], Note>();

		// Stage 0: Batch-fetch any top-level string-ID notes.
		const topStringIds = Array.from(new Set(
			srcs.filter((n): n is Note['id'] => typeof n === 'string'),
		));
		if (topStringIds.length > 0) {
			const fetchedTop = await this.notesRepository.findBy({ id: In(topStringIds) });
			for (const note of fetchedTop) {
				fetchedTopById.set(note.id, note);
			}
		}

		const allNotesById = new Map<Note['id'], Note>();
		const userInputsById = new Map<User['id'], User | User['id']>();
		const loadedChannelsById = new Map<Channel['id'], Channel>();
		const detailNoteIds = new Set<Note['id']>();
		const hideCheckedNoteIds = new Set<Note['id']>();
		const nonDetailHideCheckedNoteIds = new Set<Note['id']>();

		const registerNote = (note: Note) => {
			if (!allNotesById.has(note.id)) {
				allNotesById.set(note.id, note);
			}

			const existingUser = userInputsById.get(note.userId);
			if (existingUser == null || (typeof existingUser === 'string' && note.user != null)) {
				userInputsById.set(note.userId, note.user ?? note.userId);
			}

			if (note.channel != null && !loadedChannelsById.has(note.channel.id)) {
				loadedChannelsById.set(note.channel.id, note.channel);
			}
		};

		let detailQueueIds: Note['id'][] = [];
		for (const src of srcs) {
			const note = typeof src === 'object' ? src : fetchedTopById.get(src);
			if (note == null) continue;
			registerNote(note);
			if (!opts.skipHide) {
				hideCheckedNoteIds.add(note.id);
			}
			if (opts.detail && !detailNoteIds.has(note.id)) {
				detailNoteIds.add(note.id);
				detailQueueIds.push(note.id);
			}
		}

		// Stage 1: Batch-resolve unloaded reply (detail: false) and renote (detail: true) notes
		// across hops (covering renote-of-renote and renote.reply).
		const MAX_HOPS = 4;
		for (let hop = 0; hop < MAX_HOPS && detailQueueIds.length > 0; hop++) {
			const candidateIds = new Set<Note['id']>();
			const candidateRenoteIds = new Set<Note['id']>();
			const nextDetailQueueIds: Note['id'][] = [];

			for (const noteId of detailQueueIds) {
				const note = allNotesById.get(noteId)!;
				if (note.replyId != null) {
					hideCheckedNoteIds.add(note.replyId);
					nonDetailHideCheckedNoteIds.add(note.replyId);
					if (note.reply != null) {
						registerNote(note.reply);
					} else {
						candidateIds.add(note.replyId);
					}
				}
				if (note.renoteId != null) {
					hideCheckedNoteIds.add(note.renoteId);
					if (note.renote != null) {
						registerNote(note.renote);
					} else {
						candidateIds.add(note.renoteId);
					}
					candidateRenoteIds.add(note.renoteId);
				}
			}

			// Re-check allNotesById after scanning the full hop so a reply/renote
			// already joined on a later note in the batch is not re-fetched.
			const missingIds = Array.from(candidateIds).filter(id => !allNotesById.has(id));
			if (missingIds.length > 0) {
				const fetched = await this.notesRepository.findBy({ id: In(missingIds) });
				for (const fetchedNote of fetched) {
					registerNote(fetchedNote);
				}
			}

			for (const renoteId of candidateRenoteIds) {
				if (allNotesById.has(renoteId) && !detailNoteIds.has(renoteId)) {
					detailNoteIds.add(renoteId);
					nextDetailQueueIds.push(renoteId);
				}
			}

			detailQueueIds = nextDetailQueueIds;
		}

		const allNotes = Array.from(allNotesById.values());
		if (allNotes.length === 0) return {};

		// Collect all Stage 2 relation IDs across every note in the batch.
		const fileIdSet = new Set<DriveFile['id']>();
		const pollNoteIds: Note['id'][] = [];
		const missingChannelIdSet = new Set<Channel['id']>();
		const followersAuthorIdSet = new Set<User['id']>();

		for (const note of allNotes) {
			for (const fileId of note.fileIds) {
				fileIdSet.add(fileId);
			}
			if (detailNoteIds.has(note.id) && note.hasPoll) {
				pollNoteIds.push(note.id);
			}
			if (note.channelId != null && note.channel == null && !loadedChannelsById.has(note.channelId)) {
				missingChannelIdSet.add(note.channelId);
			}
			if (meId != null && hideCheckedNoteIds.has(note.id) && note.visibility === 'followers' && note.userId !== meId) {
				// Only apply the reply-to-me exemption if this note is never packed with detail: false
				// (where packedNote.reply is undefined and hideNote still checks following).
				const isReplyToMe = !nonDetailHideCheckedNoteIds.has(note.id)
					&& detailNoteIds.has(note.id)
					&& note.replyId != null
					&& allNotesById.get(note.replyId)?.userId === meId;
				if (!note.mentions.includes(meId) && !isReplyToMe) {
					followersAuthorIdSet.add(note.userId);
				}
			}
		}

		const userInputs = Array.from(userInputsById.values());
		const fileIds = Array.from(fileIdSet);
		const missingChannelIds = Array.from(missingChannelIdSet);
		const followersAuthorIds = Array.from(followersAuthorIdSet);
		const reactionNoteIds = meId != null ? Array.from(detailNoteIds) : [];
		const noteEmojis = this.customEmojiService.aggregateNoteEmojis(allNotes, { includeUserEmojis: false });

		// Stage 2: Fetch every non-empty relation category in parallel (0 queries when empty).
		const [
			packedUsers,
			driveFiles,
			polls,
			pollVotes,
			fetchedChannels,
			followingRows,
			myReactions,
		] = await Promise.all([
			this.userEntityService.packMany(userInputs, meObj, { detail: false }),
			fileIds.length > 0
				? this.driveFilesRepository.findBy({ id: In(fileIds) })
				: Promise.resolve([] as DriveFile[]),
			pollNoteIds.length > 0
				? this.pollsRepository.findBy({ noteId: In(pollNoteIds) })
				: Promise.resolve([] as Poll[]),
			meId != null && pollNoteIds.length > 0
				? this.pollVotesRepository.findBy({ userId: meId, noteId: In(pollNoteIds) })
				: Promise.resolve([] as PollVote[]),
			missingChannelIds.length > 0
				? this.channelsRepository.findBy({ id: In(missingChannelIds) })
				: Promise.resolve([] as Channel[]),
			meId != null && followersAuthorIds.length > 0
				? this.followingsRepository.createQueryBuilder('following')
					.select('following.followeeId', 'id')
					.where('following.followerId = :meId', { meId })
					.andWhere('following.followeeId IN (:...authorIds)', { authorIds: followersAuthorIds })
					.getRawMany<{ id: User['id'] }>()
				: Promise.resolve([] as { id: User['id'] }[]),
			meId != null && reactionNoteIds.length > 0
				? this.noteReactionsRepository.findBy({
					userId: meId,
					noteId: In(reactionNoteIds),
				})
				: Promise.resolve([] as NoteReaction[]),
			this.customEmojiService.prefetchEmojis(noteEmojis),
		]);

		const hint: NotePackHint = {
			notes: allNotesById,
			users: new Map(packedUsers.map(u => [u.id, u] as const)),
		};

		if (fileIds.length > 0) {
			const driveFilesMap = new Map<DriveFile['id'], DriveFile | null>();
			for (const id of fileIds) {
				driveFilesMap.set(id, null);
			}
			for (const file of driveFiles) {
				driveFilesMap.set(file.id, file);
			}
			hint.driveFiles = driveFilesMap;
		}

		if (pollNoteIds.length > 0) {
			hint.polls = new Map(polls.map(p => [p.noteId, p] as const));
			if (meId != null) {
				const pollVotesMap = new Map<Note['id'], PollVote[]>();
				for (const noteId of pollNoteIds) {
					pollVotesMap.set(noteId, []);
				}
				for (const vote of pollVotes) {
					pollVotesMap.get(vote.noteId)?.push(vote);
				}
				hint.pollVotes = pollVotesMap;
			}
		}

		if (loadedChannelsById.size > 0 || missingChannelIds.length > 0) {
			const channelsMap = new Map<Channel['id'], Channel | null>();
			for (const [id, ch] of loadedChannelsById) {
				channelsMap.set(id, ch);
			}
			for (const id of missingChannelIds) {
				channelsMap.set(id, null);
			}
			for (const ch of fetchedChannels) {
				channelsMap.set(ch.id, ch);
			}
			hint.channels = channelsMap;
		}

		if (followersAuthorIds.length > 0) {
			const followingAuthors = new Map<User['id'], boolean>();
			for (const authorId of followersAuthorIds) {
				followingAuthors.set(authorId, false);
			}
			for (const row of followingRows) {
				followingAuthors.set(row.id, true);
			}
			hint.followingAuthors = followingAuthors;
		}

		if (reactionNoteIds.length > 0) {
			const myReactionsMap = new Map<Note['id'], NoteReaction | null>();
			const byNoteId = new Map(myReactions.map(r => [r.noteId, r] as const));
			for (const target of reactionNoteIds) {
				myReactionsMap.set(target, byNoteId.get(target) ?? null);
			}
			hint.myReactions = myReactionsMap;
		}

		return hint;
	}

	public async packMany(
		notes: (Note['id'] | Note)[],
		me?: { id: User['id'] } | null | undefined,
		options?: {
			detail?: boolean;
			skipHide?: boolean;
		},
	): Promise<Packed<'Note'>[]> {
		if (notes.length === 0) return [];

		const hint = await this.preparePackHints(notes, me, options);

		return await Promise.all(notes.map(n => this.pack(n, me, {
			...options,
			_hint_: hint,
		})));
	}

	public async countSameRenotes(userId: string, renoteId: string, excludeNoteId: string | undefined): Promise<number> {
		// 指定したユーザーの指定したノートのリノートがいくつあるか数える
		const query = this.notesRepository.createQueryBuilder('note')
			.where('note.userId = :userId', { userId })
			.andWhere('note.renoteId = :renoteId', { renoteId });
	
		// 指定した投稿を除く
		if (excludeNoteId) {
			query.andWhere('note.id != :excludeNoteId', { excludeNoteId });
		}
	
		return await query.getCount();
	}	
}
