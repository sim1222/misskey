import { jest } from '@jest/globals';
import { ApQuestionService } from '@/core/remote/activitypub/models/ApQuestionService.js';
import type { NotesRepository } from '@/models/index.js';

describe('ApQuestionService.isOwnedBy', () => {
	const findBy = jest.fn<NotesRepository['findOneBy']>();
	const service = new ApQuestionService(
		{} as any,
		{ findOneBy: findBy } as unknown as NotesRepository,
		{} as any,
		{} as any,
		{ logger: { debug() {} } } as any,
	);
	const note = { id: 'note1', uri: 'https://peer.example/notes/poll', userId: 'owner' };

	beforeEach(() => findBy.mockReset());

	it('accepts a stored Question owned by the sender', async () => {
		findBy.mockResolvedValueOnce(note as any);
		await expect(service.isOwnedBy({ id: note.uri }, 'owner')).resolves.toBe(true);
		expect(findBy).toHaveBeenCalledWith({ uri: note.uri });
	});

	it('accepts a URI instead of an object', async () => {
		findBy.mockResolvedValueOnce(note as any);
		await expect(service.isOwnedBy(note.uri, 'owner')).resolves.toBe(true);
	});

	it('rejects a Question stored for another user', async () => {
		findBy.mockResolvedValueOnce(note as any);
		await expect(service.isOwnedBy({ id: note.uri }, 'other')).resolves.toBe(false);
	});

	it('rejects an unknown Question', async () => {
		findBy.mockResolvedValueOnce(null);
		await expect(service.isOwnedBy({ id: note.uri }, 'owner')).resolves.toBe(false);
	});

	it('rejects an object without a string id', async () => {
		await expect(service.isOwnedBy({ type: 'Question' }, 'owner')).resolves.toBe(false);
		await expect(service.isOwnedBy({ id: 1 }, 'owner')).resolves.toBe(false);
		expect(findBy).not.toHaveBeenCalled();
	});
});
