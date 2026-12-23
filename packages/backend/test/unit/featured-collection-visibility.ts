import type { Server } from 'node:http';
import Koa from 'koa';
import { Test } from '@nestjs/testing';
import { DI } from '@/di-symbols.js';
import { ApMfmService } from '@/core/remote/activitypub/ApMfmService.js';
import { ApRendererService } from '@/core/remote/activitypub/ApRendererService.js';
import { ActivityPubServerService } from '@/server/ActivityPubServerService.js';
import type { Note } from '@/models/entities/Note.js';

const unpublished: [string, Partial<Note>][] = [
	['followers', { visibility: 'followers' }], ['specified', { visibility: 'specified' }],
	['local-only public', { localOnly: true }], ['local-only home', { visibility: 'home', localOnly: true }],
];

describe('Notes that are not published', () => {
	const notes = new Map<string, Note>();
	let pinned: string[] = [];
	let server: Server;
	const module = Test.createTestingModule({ providers: [
		ActivityPubServerService, ApRendererService,
		{ provide: DI.config, useValue: { url: 'https://local.test' } },
		{ provide: DI.usersRepository, useValue: { findOneBy: async ({ id }: { id: string }) => ({ id, host: null }) } },
		{ provide: DI.notesRepository, useValue: { findOneBy: async ({ id }: { id: string }) => notes.get(id), findOneByOrFail: async ({ id }: { id: string }) => notes.get(id) } },
		{ provide: DI.userNotePiningsRepository, useValue: { find: async () => pinned.map(noteId => ({ noteId })) } },
		{ provide: ApMfmService, useValue: { getNoteHtml: ({ text }: Note) => text } },
	] }).useMocker(() => ({})).compile();
	const addNote = (id: string, fields: Partial<Note> = {}) => {
		notes.set(id, { id, userId: 'alice', uri: null, text: `text of ${id}`, cw: null, visibility: 'public', localOnly: false, hasPoll: false, replyId: null, renoteId: null, createdAt: new Date(0), mentions: [], mentionedRemoteUsers: '[]', emojis: [], tags: [], fileIds: [], ...fields } as unknown as Note);
		return id;
	};
	const featured = async () => {
		const address = server.address();
		if (!address || typeof address === 'string') throw new Error('Expected a TCP fixture');
		return await (await fetch(`http://127.0.0.1:${address.port}/users/alice/collections/featured`)).json() as { totalItems: number; orderedItems: { id: string; inReplyTo: unknown }[] };
	};
	beforeAll(async () => {
		const app = new Koa();
		app.use((await module).get(ActivityPubServerService).createRouter().routes());
		await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
	});
	afterAll(async () => { await new Promise(resolve => server.close(resolve)); await (await module).close(); });
	beforeEach(() => notes.clear());

	it.each(unpublished)('%s: is not in the featured collection', async (_, fields) => {
		pinned = [addNote('hidden', fields), addNote('shown')];
		const collection = await featured();
		expect(collection).toMatchObject({ totalItems: 1, orderedItems: [{ id: 'https://local.test/notes/shown' }] });
		expect(JSON.stringify(collection)).not.toContain('hidden');
	});
	it.each(unpublished)('%s: is named by its URL as a parent', async (_, fields) => {
		pinned = [addNote('reply', { replyId: addNote('parent', fields) })];
		expect((await featured()).orderedItems[0].inReplyTo).toBe('https://local.test/notes/parent');
		expect(await (await module).get(ApRendererService).renderNote(notes.get('reply')!)).toMatchObject({ inReplyTo: 'https://local.test/notes/parent' });
	});
});
