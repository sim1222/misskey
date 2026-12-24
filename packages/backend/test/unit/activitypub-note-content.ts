import { ApMfmService } from '@/core/remote/activitypub/ApMfmService.js';
import { ApRendererService } from '@/core/remote/activitypub/ApRendererService.js';
import { MfmService } from '@/core/MfmService.js';
import { Note } from '@/models/entities/Note.js';
import { Poll } from '@/models/entities/Poll.js';
import type { Config } from '@/config.js';

const config = { url: 'https://local.example', host: 'local.example' } as Config;
const mfmService = new MfmService(config);
const quoted = new Note({ id: 'quoted', userId: 'u2', uri: null });
const poll = new Poll({ noteId: 'note', multiple: true, choices: ['**a**', 'b'], votes: [1, 0], expiresAt: null });

const renderer = new ApRendererService(
	config,
	{} as never,
	{} as never,
	{ findOneBy: async () => quoted } as never,
	{ findBy: async () => [] } as never,
	{ findBy: async () => [] } as never,
	{ findOneBy: async () => poll } as never,
	{} as never,
	{} as never,
	{} as never,
	{} as never,
	new ApMfmService(config, mfmService),
	mfmService,
);

function render(overrides: Partial<Note>) {
	return renderer.renderNote(new Note({
		id: 'note', createdAt: new Date('2025-01-01T00:00:00.000Z'), userId: 'u1', text: '**x** #tag\ny', cw: null, visibility: 'public',
		replyId: null, renoteId: null, fileIds: [], mentions: [], mentionedRemoteUsers: '[]', emojis: [], tags: [], hasPoll: false,
		...overrides,
	}));
}

describe('The content of a note sent with ActivityPub', () => {
	const html = '<p><b><span>x</span></b><span> </span><a href="https://local.example/tags/tag" rel="tag">#tag</a><span><br>y</span></p>';
	const quoteHtml = '<p><b><span>x</span></b><span> </span><a href="https://local.example/tags/tag" rel="tag">#tag</a><span><br>y<br><br>RE: </span><a href="https://local.example/notes/quoted">https://local.example/notes/quoted</a></p>';
	const keys = ['id', 'type', 'attributedTo', 'summary', 'content', '_misskey_content', 'source', '_misskey_quote', 'quoteUrl', 'published', 'to', 'cc', 'inReplyTo', 'attachment', 'sensitive', 'tag'];

	it('is the text', async () => {
		expect((await render({})).content).toBe(html);
		expect((await render({ text: null })).content).toBe('');
	});

	it('names the quoted note', async () => {
		const rendered = await render({ renoteId: 'quoted' });
		expect(rendered.content).toBe(quoteHtml);
		expect(Object.keys(rendered)).toEqual(keys);
	});

	it('does not name the quoted note in a poll', async () => {
		const rendered = await render({ renoteId: 'quoted', hasPoll: true });
		expect(rendered).toMatchObject({ type: 'Question', content: html, _misskey_content: '**x** #tag\ny', quoteUrl: 'https://local.example/notes/quoted' });
		expect(Object.keys(rendered)).toEqual([...keys, 'endTime', 'anyOf']);
		expect((await render({ text: null, renoteId: 'quoted', hasPoll: true })).content).toBe('');
	});
});
