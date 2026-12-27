import { QueryFailedError, type Brackets } from 'typeorm';
import type { NotesRepository } from '@/models/index.js';
import type { Note } from '@/models/entities/Note.js';
import { Cache } from '@/misc/cache.js';

/**
 * Collects the ids of all notes that match a condition an index answers, up to a limit, so that a page of notes can be
 * picked among them. It only affects how a page is read: without candidates, the page is picked among all notes.
 */
export class NoteCandidates {
	private limit: number;
	private maxRemembered: number;
	/** Keys whose condition matched more notes than the limit. */
	private overLimit: Cache<true>;

	/**
	 * @param options.limit up to this many ids are collected
	 * @param options.rememberFor for this many milliseconds, a condition found above the limit is not tried again
	 * @param options.maxRemembered how many such conditions are remembered; set it when the keys come from requests
	 */
	constructor(
		private notesRepository: NotesRepository,
		options: { limit: number; rememberFor: number; maxRemembered?: number; },
	) {
		this.limit = options.limit;
		this.maxRemembered = options.maxRemembered ?? Infinity;
		this.overLimit = new Cache<true>(options.rememberFor);
	}

	/**
	 * The ids of all notes that match the condition, or null when they are not known to be few enough.
	 * @param key identifies the condition
	 */
	public async find(key: string, condition: Brackets): Promise<Note['id'][] | null> {
		if (this.overLimit.get(key)) return null;

		const ids = await this.collect(condition);
		if (ids === null || ids.length <= this.limit) return ids;

		this.overLimit.set(key, true);
		// A Map keeps its keys in insertion order, so the first one was remembered first.
		if (this.overLimit.cache.size > this.maxRemembered) this.overLimit.delete(this.overLimit.cache.keys().next().value!);
		return null;
	}

	/** Up to one id more than the limit, or null when the database gave up on the statement. */
	private async collect(condition: Brackets): Promise<Note['id'][] | null> {
		try {
			// A materialized CTE is planned as if all of its rows were needed, so the outer LIMIT does not turn it into a
			// sequential scan, and it still stops fetching notes at that LIMIT.
			const candidates = await this.notesRepository.manager.createQueryBuilder()
				.addCommonTableExpression(this.notesRepository.createQueryBuilder('note').select('note.id', 'id').where(condition), 'candidate', { materialized: true })
				.select('candidate.id', 'id')
				.from('candidate', 'candidate')
				.limit(this.limit + 1)
				.getRawMany<{ id: Note['id'] }>();
			return candidates.map(candidate => candidate.id);
		} catch (e) {
			// The page may still be read in time without candidates.
			if (isCanceled(e)) return null;
			throw e;
		}
	}
}

/** Whether PostgreSQL canceled the statement (query_canceled), as statement_timeout does. */
function isCanceled(e: unknown): boolean {
	return e instanceof QueryFailedError && (e.driverError as { code?: string }).code === '57014';
}

/**
 * The condition that an array column contains a one-element array, for use with NoteCandidates. Takes SQL expressions.
 *
 * With one element <@ implies &&, so the second operator does not change the result. Both together lower the number of
 * rows the planner expects, and with it the chance of JIT compilation and parallel workers for this short read.
 */
export function containsSingleton(column: string, singleton: string): string {
	return `(${singleton} <@ ${column} AND ${singleton} && ${column})`;
}
