import type { Note } from '@/models/entities/Note.js';

/** Whether anyone may fetch the note over ActivityPub, as from `/notes/:note`. */
export function isPublishedNote(note: Pick<Note, 'visibility' | 'localOnly'>): boolean {
	return (note.visibility === 'public' || note.visibility === 'home') && !note.localOnly;
}
