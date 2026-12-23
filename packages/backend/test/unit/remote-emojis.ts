import { Test } from '@nestjs/testing';
import { DI } from '@/di-symbols.js';
import { CustomEmojiService } from '@/core/CustomEmojiService.js';
import { UtilityService } from '@/core/UtilityService.js';
import { ApLoggerService } from '@/core/remote/activitypub/ApLoggerService.js';
import { ApNoteService } from '@/core/remote/activitypub/models/ApNoteService.js';
import type { Emoji } from '@/models/entities/Emoji.js';
import type { IObject } from '@/core/remote/activitypub/type.js';

const image = 'https://remote.test/files/wave.png';

/** The emoji services over an in-memory emoji table. */
async function createWorld(stored: Partial<Emoji>[] = []) {
	const emojis = stored.map((emoji, index) => ({ id: `stored${index}`, host: 'remote.test', updatedAt: null, uri: null, ...emoji })) as Emoji[];
	const find = (where: { id?: string; name?: string; host?: unknown }) => emojis.find(emoji =>
		where.id != null ? emoji.id === where.id : emoji.name === where.name && emoji.host === (typeof where.host === 'string' ? where.host : null)) ?? null;
	const module = await Test.createTestingModule({ providers: [
		CustomEmojiService, ApNoteService, UtilityService,
		{ provide: DI.config, useValue: { url: 'https://local.test', host: 'local.test' } },
		{ provide: DI.emojisRepository, useValue: {
			findOneBy: async (where: object) => structuredClone(find(where)),
			findOneByOrFail: async (where: object) => structuredClone(find(where)!),
			insert: async (values: Emoji) => { emojis.push(values); return { identifiers: [{ id: values.id }] }; },
			update: async (where: object, values: Partial<Emoji>) => { Object.assign(find(where)!, values); },
		} },
		{ provide: ApLoggerService, useValue: { logger: { info() {} } } },
	] }).useMocker(() => ({ genId: () => `new${emojis.length}` })).compile();
	return {
		populate: (name: string, host: string | null) => module.get(CustomEmojiService).populateEmoji(name, host),
		populateAll: (names: string[], host: string | null) => module.get(CustomEmojiService).populateEmojis(names, host),
		receive: async (...tags: object[]) => (await module.get(ApNoteService).extractEmojis(tags as IObject[], 'remote.test')).map(({ name, publicUrl }) => ({ name, publicUrl })),
		stored: () => emojis.map(({ name, host, uri, originalUrl, publicUrl }) => ({ name, host, uri, originalUrl, publicUrl })),
	};
}

const tag = (name: string, url: unknown, fields: object = {}) => ({ type: 'Emoji', id: `https://remote.test/emojis/${name}`, name: `:${name}:`, icon: { type: 'Image', url }, ...fields });

describe('Custom emojis', () => {
	describe('shown with a note or a user', () => {
		it.each([
			['a remote emoji through the proxy', { publicUrl: image }, 'https://local.test/proxy/%2Ffiles%2Fwave.png?url=https%3A%2F%2Fremote.test%2Ffiles%2Fwave.png'],
			['a remote emoji whose URL has a query', { publicUrl: 'http://remote.test/e?id=1' }, 'https://local.test/proxy/%2Fe?url=http%3A%2F%2Fremote.test%2Fe%3Fid%3D1'],
			['a remote emoji without a public URL from its original one', { publicUrl: '', originalUrl: image }, 'https://local.test/proxy/%2Ffiles%2Fwave.png?url=https%3A%2F%2Fremote.test%2Ffiles%2Fwave.png'],
		])('%s', async (_, urls, url) => {
			const world = await createWorld([{ name: 'wave', ...urls }]);
			expect(await world.populate('wave', 'remote.test')).toEqual({ name: 'wave', url });
			expect(await world.populate('wave@remote.test', null)).toEqual({ name: 'wave@remote.test', url });
		});
		it('a local emoji has its own URL', async () => {
			const world = await createWorld([{ name: 'wave', host: null, publicUrl: '/files/wave' }]);
			expect(await world.populate('wave', null)).toEqual({ name: 'wave', url: '/files/wave' });
		});
		it('an unknown emoji and one without a URL are left out', async () => {
			const world = await createWorld([{ name: 'wave', publicUrl: image }, { name: 'empty', publicUrl: '', originalUrl: '' }]);
			expect((await world.populateAll(['unknown', 'wave', 'not a name', 'empty'], 'remote.test')).map(({ name }) => name)).toEqual(['wave']);
		});
	});

	describe('received from a remote server', () => {
		it('are registered', async () => {
			const world = await createWorld();
			expect(await world.receive(tag('wave', image), tag('smile', 'http://remote.test/smile.png'), { type: 'Hashtag', name: '#tag' })).toEqual([
				{ name: 'wave', publicUrl: image }, { name: 'smile', publicUrl: 'http://remote.test/smile.png' },
			]);
			expect(world.stored()).toEqual([
				{ name: 'wave', host: 'remote.test', uri: 'https://remote.test/emojis/wave', originalUrl: image, publicUrl: image },
				{ name: 'smile', host: 'remote.test', uri: 'https://remote.test/emojis/smile', originalUrl: 'http://remote.test/smile.png', publicUrl: 'http://remote.test/smile.png' },
			]);
		});
		it('are kept when nothing changed', async () => {
			const known = { name: 'wave', uri: 'https://remote.test/emojis/wave', originalUrl: image, publicUrl: 'https://remote.test/files/public.png' };
			const world = await createWorld([known]);
			expect(await world.receive(tag('wave', image))).toEqual([{ name: 'wave', publicUrl: known.publicUrl }]);
			expect(world.stored()).toEqual([{ host: 'remote.test', ...known }]);
		});
		it.each([
			['its image moved', {}, {}, 'https://remote.test/files/new.png'],
			['it was updated since', { updatedAt: new Date('2020-01-01') }, { updated: '2021-01-01T00:00:00Z' }, image],
			['it was updated for the first time', {}, { updated: '2021-01-01T00:00:00Z' }, image],
			['its id was not known', { uri: null }, {}, image],
		])('are updated when %s', async (_, stored, fields, url) => {
			const world = await createWorld([{ name: 'wave', uri: 'https://remote.test/emojis/wave', originalUrl: image, publicUrl: 'https://remote.test/files/public.png', ...stored }]);
			expect(await world.receive(tag('wave', url, fields))).toEqual([{ name: 'wave', publicUrl: url }]);
			expect(world.stored()).toEqual([{ name: 'wave', host: 'remote.test', uri: 'https://remote.test/emojis/wave', originalUrl: url, publicUrl: url }]);
		});
		it('are left out without an image on the web', async () => {
			const world = await createWorld([{ name: 'wave', uri: 'https://remote.test/emojis/wave', originalUrl: image, publicUrl: image }]);
			expect(await world.receive(tag('new', 'data:image/png;base64,AA=='), tag('wave', 'data:image/png;base64,AA=='))).toEqual([{ name: 'wave', publicUrl: image }]);
			expect(world.stored()).toEqual([{ name: 'wave', host: 'remote.test', uri: 'https://remote.test/emojis/wave', originalUrl: image, publicUrl: image }]);
		});
	});
});
