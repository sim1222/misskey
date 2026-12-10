import { Inject, Injectable } from '@nestjs/common';
import { In } from 'typeorm';
import { DI } from '@/di-symbols.js';
import type { NoteFavoritesRepository } from '@/models/index.js';
import { awaitAll } from '@/misc/prelude/await-all.js';
import type { Packed } from '@/misc/schema.js';
import type { } from '@/models/entities/Blocking.js';
import type { Note } from '@/models/entities/Note.js';
import type { User } from '@/models/entities/User.js';
import type { NoteFavorite } from '@/models/entities/NoteFavorite.js';
import { UserEntityService } from './UserEntityService.js';
import { NoteEntityService } from './NoteEntityService.js';

@Injectable()
export class NoteFavoriteEntityService {
	constructor(
		@Inject(DI.noteFavoritesRepository)
		private noteFavoritesRepository: NoteFavoritesRepository,

		private noteEntityService: NoteEntityService,
	) {
	}

	public async pack(
		src: NoteFavorite['id'] | NoteFavorite,
		me?: { id: User['id'] } | null | undefined,
	) {
		const favorite = typeof src === 'object' ? src : await this.noteFavoritesRepository.findOneByOrFail({ id: src });

		return {
			id: favorite.id,
			createdAt: favorite.createdAt.toISOString(),
			noteId: favorite.noteId,
			note: await this.noteEntityService.pack(favorite.note ?? favorite.noteId, me),
		};
	}

	public async packMany(
		favorites: (NoteFavorite['id'] | NoteFavorite)[],
		me?: { id: User['id'] } | null | undefined,
	) {
		if (favorites.length === 0) return [];

		const missingIds = Array.from(new Set(
			favorites.filter((f): f is NoteFavorite['id'] => typeof f === 'string'),
		));
		const fetchedById = new Map<NoteFavorite['id'], NoteFavorite>();
		if (missingIds.length > 0) {
			const fetched = await this.noteFavoritesRepository.find({
				where: { id: In(missingIds) },
				relations: { note: true },
			});
			for (const fav of fetched) {
				fetchedById.set(fav.id, fav);
			}
		}

		const resolved: NoteFavorite[] = [];
		for (const src of favorites) {
			if (typeof src === 'object' && src != null) {
				resolved.push(src);
			} else {
				const found = fetchedById.get(src);
				resolved.push(found ?? await this.noteFavoritesRepository.findOneByOrFail({ id: src }));
			}
		}

		const noteInputsById = new Map<Note['id'], Note | Note['id']>();
		for (const favorite of resolved) {
			const existing = noteInputsById.get(favorite.noteId);
			if (existing == null || (typeof existing === 'string' && favorite.note != null)) {
				noteInputsById.set(favorite.noteId, favorite.note ?? favorite.noteId);
			}
		}

		const packedNotes = await this.noteEntityService.packMany(Array.from(noteInputsById.values()), me);
		const packedNotesById = new Map(packedNotes.map(n => [n.id, n] as const));

		return resolved.map(favorite => ({
			id: favorite.id,
			createdAt: favorite.createdAt.toISOString(),
			noteId: favorite.noteId,
			note: { ...packedNotesById.get(favorite.noteId)! },
		}));
	}
}
