import { Inject, Injectable } from '@nestjs/common';
import { In } from 'typeorm';
import type { Note } from '@/models/entities/Note.js';
import type { NotesRepository } from '@/models/index.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { DI } from '@/di-symbols.js';
import { ApiError } from '../../error.js';
import { GetterService } from '@/server/api/GetterService.js';

export const meta = {
	tags: ['notes'],

	requireCredential: false,

	res: {
		type: 'array',
		optional: false, nullable: false,
		items: {
			type: 'object',
			optional: false, nullable: false,
			ref: 'Note',
		},
	},

	errors: {
		noSuchNote: {
			message: 'No such note.',
			code: 'NO_SUCH_NOTE',
			id: 'e1035875-9551-45ec-afa8-1ded1fcb53c8',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		noteId: { type: 'string', format: 'misskey:id' },
		limit: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
		offset: { type: 'integer', default: 0 },
	},
	required: ['noteId'],
} as const;

// eslint-disable-next-line import/no-default-export
@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> {
	constructor(
		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

		private noteEntityService: NoteEntityService,
		private getterService: GetterService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const note = await this.getterService.getNote(ps.noteId).catch(err => {
				if (err.id === '9725d0ce-ba28-4dde-95a7-2cbb2c15de24') throw new ApiError(meta.errors.noSuchNote);
				throw err;
			});

			if (note.replyId == null) {
				return [];
			}

			// paramDef.offset has no minimum; the original loop treated negative offsets as 0.
			const offset = Math.max(0, ps.offset);
			const maxDepth = offset + ps.limit;

			const rows: { id: Note['id'] }[] = await this.notesRepository.query(
				`WITH RECURSIVE chain(id, "replyId", depth) AS (
					SELECT n.id, n."replyId", 1::bigint
					FROM note n
					WHERE n.id = $1
					UNION ALL
					SELECT parent.id, parent."replyId", c.depth + 1
					FROM note parent
					JOIN chain c ON parent.id = c."replyId"
					WHERE c.depth < $2::bigint
				)
				SELECT id
				FROM chain
				ORDER BY depth ASC
				OFFSET $3::bigint
				LIMIT $4`,
				[note.replyId, maxDepth, offset, ps.limit],
			);

			const ids = rows.map(r => r.id);
			if (ids.length === 0) {
				return [];
			}

			const notes = await this.notesRepository.findBy({
				id: In(ids),
			});
			const noteById = new Map(notes.map(n => [n.id, n] as const));
			const conversation = ids
				.map(id => noteById.get(id))
				.filter((n): n is Note => n != null);

			return await this.noteEntityService.packMany(conversation, me);
		});
	}
}
