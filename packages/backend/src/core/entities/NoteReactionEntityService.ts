import { Inject, Injectable } from '@nestjs/common';
import { In } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { NoteReactionsRepository } from '@/models/index.js';
import { awaitAll } from '@/misc/prelude/await-all.js';
import type { Packed } from '@/misc/schema.js';
import type { OnModuleInit } from '@nestjs/common';
import type { } from '@/models/entities/Blocking.js';
import type { Note } from '@/models/entities/Note.js';
import type { User } from '@/models/entities/User.js';
import type { NoteReaction } from '@/models/entities/NoteReaction.js';
import type { ReactionService } from '../ReactionService.js';
import type { UserEntityService } from './UserEntityService.js';
import type { NoteEntityService } from './NoteEntityService.js';
import { ModuleRef } from '@nestjs/core';

@Injectable()
export class NoteReactionEntityService implements OnModuleInit {
	private userEntityService: UserEntityService;
	private noteEntityService: NoteEntityService;
	private reactionService: ReactionService;
	
	constructor(
		private moduleRef: ModuleRef,

		@Inject(DI.noteReactionsRepository)
		private noteReactionsRepository: NoteReactionsRepository,

		//private userEntityService: UserEntityService,
		//private noteEntityService: NoteEntityService,
		//private reactionService: ReactionService,
	) {
	}

	onModuleInit() {
		this.userEntityService = this.moduleRef.get('UserEntityService');
		this.noteEntityService = this.moduleRef.get('NoteEntityService');
		this.reactionService = this.moduleRef.get('ReactionService');
	}

	public async pack(
		src: NoteReaction['id'] | NoteReaction,
		me?: { id: User['id'] } | null | undefined,
		options?: {
			withNote: boolean;
		},
	): Promise<Packed<'NoteReaction'>> {
		const opts = Object.assign({
			withNote: false,
		}, options);

		const reaction = typeof src === 'object' ? src : await this.noteReactionsRepository.findOneByOrFail({ id: src });

		return {
			id: reaction.id,
			createdAt: reaction.createdAt.toISOString(),
			user: await this.userEntityService.pack(reaction.user ?? reaction.userId, me),
			type: this.reactionService.convertLegacyReaction(reaction.reaction),
			...(opts.withNote ? {
				note: await this.noteEntityService.pack(reaction.note ?? reaction.noteId, me),
			} : {}),
		};
	}

	public async packMany(
		reactions: (NoteReaction['id'] | NoteReaction)[],
		me?: { id: User['id'] } | null | undefined,
		options?: {
			withNote?: boolean;
		},
	): Promise<Packed<'NoteReaction'>[]> {
		if (reactions.length === 0) return [];

		const opts = Object.assign({
			withNote: false,
		}, options);

		const missingIds = Array.from(new Set(
			reactions.filter((r): r is NoteReaction['id'] => typeof r === 'string'),
		));
		const fetchedById = new Map<NoteReaction['id'], NoteReaction>();
		if (missingIds.length > 0) {
			const fetched = await this.noteReactionsRepository.findBy({ id: In(missingIds) });
			for (const reaction of fetched) {
				fetchedById.set(reaction.id, reaction);
			}
		}

		const resolved: NoteReaction[] = [];
		for (const src of reactions) {
			if (typeof src === 'object' && src != null) {
				resolved.push(src);
			} else {
				const found = fetchedById.get(src);
				resolved.push(found ?? await this.noteReactionsRepository.findOneByOrFail({ id: src }));
			}
		}

		// Deduplicate users (e.g., users/reactions repeats the same user across every row)
		// and notes before batch-packing.
		const userInputsById = new Map<User['id'], User | User['id']>();
		const noteInputsById = new Map<Note['id'], Note | Note['id']>();

		for (const reaction of resolved) {
			const existingUser = userInputsById.get(reaction.userId);
			if (existingUser == null) {
				userInputsById.set(reaction.userId, reaction.user ?? reaction.userId);
			} else if (reaction.user != null && (typeof existingUser === 'string' || (existingUser.avatar === undefined && reaction.user.avatar !== undefined))) {
				userInputsById.set(reaction.userId, reaction.user);
			}

			if (opts.withNote) {
				const existingNote = noteInputsById.get(reaction.noteId);
				if (existingNote == null || (typeof existingNote === 'string' && reaction.note != null)) {
					noteInputsById.set(reaction.noteId, reaction.note ?? reaction.noteId);
				}
			}
		}

		const userInputs = Array.from(userInputsById.values());
		const noteInputs = Array.from(noteInputsById.values());

		const [packedUsers, packedNotes] = await Promise.all([
			userInputs.length > 0
				? this.userEntityService.packMany(userInputs, me, { detail: false })
				: Promise.resolve([] as Packed<'UserLite'>[]),
			opts.withNote && noteInputs.length > 0
				? this.noteEntityService.packMany(noteInputs, me)
				: Promise.resolve([] as Packed<'Note'>[]),
		]);

		const packedUsersById = new Map(packedUsers.map(u => [u.id, u] as const));
		const packedNotesById = new Map(packedNotes.map(n => [n.id, n] as const));

		return resolved.map((reaction): Packed<'NoteReaction'> => ({
			id: reaction.id,
			createdAt: reaction.createdAt.toISOString(),
			user: { ...packedUsersById.get(reaction.userId)! },
			type: this.reactionService.convertLegacyReaction(reaction.reaction),
			...(opts.withNote ? {
				note: { ...packedNotesById.get(reaction.noteId)! },
			} : {}),
		}));
	}
}
