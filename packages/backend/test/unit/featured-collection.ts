import type { Server } from 'node:http';
import Koa from 'koa';
import { Test } from '@nestjs/testing';
import { DI } from '@/di-symbols.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import { ApMfmService } from '@/core/remote/activitypub/ApMfmService.js';
import { ApRendererService } from '@/core/remote/activitypub/ApRendererService.js';
import { ActivityPubServerService } from '@/server/ActivityPubServerService.js';
import type { Note } from '@/models/entities/Note.js';

const noteUrl = (id: string) => `https://local.test/notes/${id}`;

describe('The featured collection', () => {
	const notes = new Map<string, Note>();
	const users = [{ id: 'alice', host: null }, { id: 'bob', host: null }, { id: 'remote', host: 'remote.test' }];
	let pinned: string[] = [];
	let server: Server;
	let base: string;

	const module = Test.createTestingModule({ providers: [
		ActivityPubServerService, ApRendererService,
		{ provide: DI.config, useValue: { url: 'https://local.test' } },
		{ provide: DI.usersRepository, useValue: { findOneBy: async ({ id }: { id: string }) => users.find(user => user.id === id) ?? null } },
		{ provide: DI.notesRepository, useValue: {
			findOneBy: async ({ id }: { id: string }) => notes.get(id) ?? null,
			findOneByOrFail: async ({ id }: { id: string }) => notes.get(id)!,
		} },
		{ provide: DI.userNotePiningsRepository, useValue: { find: async () => pinned.map(noteId => ({ noteId })) } },
		{ provide: UserEntityService, useValue: {} },
		{ provide: ApMfmService, useValue: { getNoteHtml: ({ text }: Note) => text } },
	] }).useMocker(() => ({})).compile();

	beforeAll(async () => {
		const app = new Koa();
		app.use((await module).get(ActivityPubServerService).createRouter().routes());
		await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
		const address = server.address();
		if (!address || typeof address === 'string') throw new Error('Expected a TCP fixture');
		base = `http://127.0.0.1:${address.port}`;
	});
	afterAll(async () => { await new Promise(resolve => server.close(resolve)); await (await module).close(); });
	beforeEach(() => { notes.clear(); pinned = []; });

	const addNote = (id: string, fields: Partial<Note> = {}) => {
		notes.set(id, {
			id, userId: 'alice', userHost: null, uri: null, text: `text of ${id}`, cw: null, visibility: 'public', localOnly: false, hasPoll: false,
			replyId: null, renoteId: null, createdAt: new Date(0), mentions: [], mentionedRemoteUsers: '[]', emojis: [], tags: [], fileIds: [], ...fields,
		} as unknown as Note);
		return id;
	};
	const featured = async () => {
		const response = await fetch(`${base}/users/alice/collections/featured`);
		expect(response.status).toBe(200);
		const { totalItems, orderedItems } = await response.json() as { totalItems: number; orderedItems: { id: string; content: string; inReplyTo: unknown }[] };
		expect(totalItems).toBe(orderedItems.length);
		return orderedItems;
	};

	it('is empty without pinned notes', async () => {
		expect(await featured()).toEqual([]);
	});
	it('lists the pinned public and home notes in the order of the pins', async () => {
		pinned = [addNote('home', { visibility: 'home' }), addNote('public')];
		expect((await featured()).map(({ id, content }) => ({ id, content }))).toEqual([
			{ id: noteUrl('home'), content: 'text of home' }, { id: noteUrl('public'), content: 'text of public' },
		]);
	});
	it.each(['public', 'home'] as const)('embeds the local %s note that a pinned note replies to', async visibility => {
		addNote('grandparent');
		pinned = [addNote('reply', { replyId: addNote('parent', { userId: 'bob', visibility, replyId: 'grandparent' }) })];
		expect((await featured())[0].inReplyTo).toMatchObject({ id: noteUrl('parent'), content: 'text of parent', inReplyTo: noteUrl('grandparent') });
	});
	it('names the remote note that a pinned note replies to', async () => {
		pinned = [addNote('reply', { replyId: addNote('parent', { userId: 'remote', uri: 'https://remote.test/notes/1' }) })];
		expect((await featured())[0].inReplyTo).toBe('https://remote.test/notes/1');
	});
	it('does not name a parent that is gone', async () => {
		pinned = [addNote('reply', { replyId: 'deleted' })];
		expect((await featured())[0]).not.toHaveProperty('inReplyTo');
	});
});
