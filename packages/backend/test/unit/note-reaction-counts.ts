process.env.NODE_ENV = 'test';

import { setTimeout } from 'node:timers/promises';
import { Test } from '@nestjs/testing';
import { GlobalModule } from '@/GlobalModule.js';
import { DI } from '@/di-symbols.js';
import { GlobalEventService } from '@/core/GlobalEventService.js';
import { IdService } from '@/core/IdService.js';
import { MetaService } from '@/core/MetaService.js';
import { ReactionService } from '@/core/ReactionService.js';
import { UtilityService } from '@/core/UtilityService.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import type { EmojisRepository, NotesRepository, UsersRepository } from '@/models/index.js';
import type { TestingModule } from '@nestjs/testing';

const stubs = new Map<unknown, object>([
	[GlobalEventService, { publishNoteStream() {} }],
	[MetaService, { fetch: async () => ({ useStarForReactionFallback: false }) }],
	[NoteEntityService, { isVisibleForMe: async () => true }],
	[UserEntityService, { isLocalUser: () => false }],
]);

describe('The reaction counts of a note', () => {
	let app: TestingModule;
	let service: ReactionService;
	let users: UsersRepository;
	let notes: NotesRepository;
	let emojis: EmojisRepository;

	beforeAll(async () => {
		app = await Test.createTestingModule({
			imports: [GlobalModule],
			providers: [IdService, ReactionService, UtilityService],
		}).useMocker(token => stubs.get(token) ?? {}).compile();
		service = app.get(ReactionService);
		users = app.get(DI.usersRepository);
		notes = app.get(DI.notesRepository);
		emojis = app.get(DI.emojisRepository);
	});

	const clear = async () => {
		await users.delete(['author', 'first', 'second']);
		await emojis.delete('emoji');
	};

	beforeEach(clear);

	afterAll(async () => {
		await clear();
		await app.close();
	});

	const addUser = async (id: string, host: string | null) => {
		await users.insert({ id, createdAt: new Date(), username: id, usernameLower: id, host });
		return { id, host, followersCount: 0 };
	};

	/** A note that already has a 🎉, and two users of `host` with the custom emoji `emoji`. */
	const setup = async (host: string | null, emoji?: string) => {
		const author = await addUser('author', 'author.example');
		await notes.insert({ id: 'note', createdAt: new Date(), userId: author.id, userHost: author.host, visibility: 'public' });
		if (emoji) await emojis.insert({ id: 'emoji', name: emoji, host, originalUrl: 'https://media.example/emoji.png' });
		const note = await notes.findOneByOrFail({ id: 'note' });
		await service.create(author, note, '🎉');
		return { note, first: await addUser('first', host), second: await addUser('second', host) };
	};

	/** Checks the stored score and counts. A removal does not wait for the score, so it may come a little later. */
	const expectStored = async (score: number, reactions: Record<string, number>) => {
		const read = () => notes.findOneOrFail({ where: { id: 'note' }, select: { score: true, reactions: true } });
		let note = await read();
		for (let tries = 0; note.score !== score && tries < 100; tries++) {
			await setTimeout(10);
			note = await read();
		}
		expect(note).toMatchObject({ score });
		expect(note.reactions).toEqual(reactions);
	};

	const expectReaction = async (host: string | null, reaction: string, key: string) => {
		const { note, first, second } = await setup(host, reaction.match(/^:(.+):$/)?.[1]);
		await service.create(first, note, reaction);
		await expectStored(2, { '🎉': 1, [key]: 1 });
		await service.create(second, note, reaction);
		await expectStored(3, { '🎉': 1, [key]: 2 });
		await service.delete(first, note);
		await expectStored(2, { '🎉': 1, [key]: 1 });
		await service.delete(second, note);
		await expectStored(1, { '🎉': 1, [key]: 0 });
		await service.create(first, note, reaction);
		await expectStored(2, { '🎉': 1, [key]: 1 });
	};

	it.each([
		['👍', '👍'],
		['like', '👍'],
		['❤️', '❤'],
		['❤️‍🔥', '❤️‍🔥'],
		['1️⃣', '1⃣'],
		['#️⃣', '#⃣'],
		[':blob:', ':blob:'],
		[':blob_cat+1-a:', ':blob_cat+1-a:'],
		[':idea:', ':idea:'],
		[':null:', ':null:'],
		[':1:', ':1:'],
	])('count %s from a local user under %s', async (reaction, key) => {
		await expectReaction(null, reaction, key);
	});

	it.each([
		['remote.example', ':blob@remote.example:'],
		['xn--eckwd4c7c.example', ':blob@xn--eckwd4c7c.example:'],
		['remote.example:8443', ':blob@remote.example:8443:'],
		['id.example', ':blob@id.example:'],
	])('count :blob: from a user of %s under %s', async (host, key) => {
		await expectReaction(host, ':blob:', key);
	});

	it.each([
		[null, ':id:'],
		['remote.example', ':id@remote.example:'],
	])('count :id: from a user of %s under %s', async (host, key) => {
		await expectReaction(host, ':id:', key);
	});

	it.each(['a\'b', 'a"b', 'a\\b', 'a{b}', 'a,b'])('count :blob: from a user of %s under its own key', async host => {
		await expectReaction(host, ':blob:', `:blob@${host}:`);
	});

	it('stay when a user repeats a reaction, and move when the user changes it', async () => {
		const { note, first } = await setup(null, 'blob');
		await service.create(first, note, ':blob:');
		await expect(service.create(first, note, ':blob:')).rejects.toMatchObject({ id: '51c42bb4-931a-456b-bff7-e5a8a70dd298' });
		await expectStored(2, { '🎉': 1, ':blob:': 1 });
		await service.create(first, note, '🎉');
		await expectStored(2, { '🎉': 2, ':blob:': 0 });
	});
});
