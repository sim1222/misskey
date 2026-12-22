import { EventEmitter } from 'node:events';
import { jest } from '@jest/globals';
import { normalizeForSearch } from '@/misc/normalize-for-search.js';
import { HashtagChannelService } from '@/server/api/stream/channels/hashtag.js';

/** Marks that normalization has to reorder. */
const marks = (length: number) => 'a' + '\u0316\u0301'.repeat((length - 1) / 2);

describe('The work of normalizing tags', () => {
	let normalized: number[];

	beforeEach(() => {
		normalized = [];
		const { normalize } = String.prototype;
		jest.spyOn(String.prototype, 'normalize').mockImplementation(function (this: string, form?: string) {
			normalized.push(this.length);
			return normalize.call(this, form);
		});
	});

	afterEach(() => { jest.restoreAllMocks(); });

	it('is spent on text of at most 1024 UTF-16 units', () => {
		normalizeForSearch(marks(1023));
		normalizeForSearch(`${marks(1023)}b`);
		expect(normalized).toEqual([1023, 1024]);
		for (const length of [1025, 64001]) expect(normalizeForSearch(marks(length))).toHaveLength(length);
		expect(normalized).toEqual([1023, 1024]);
	});

	it('is spent on the conditions of a hashtag channel once, not for every note', async () => {
		const subscriber = new EventEmitter();
		const channel = new HashtagChannelService({} as never).create('subscription', { subscriber } as never);
		await channel.init({ q: [[marks(1023)], [marks(64001)], ['b', 'c']] });
		expect(normalized).toEqual([1023, 1, 1]);
		for (let i = 0; i < 5; i++) subscriber.emit('notesStream', { id: String(i), tags: ['b'], userId: 'author', renoteId: null });
		expect(normalized).toHaveLength(3);
	});
});
