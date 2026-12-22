import { Test } from '@nestjs/testing';
import { DI } from '@/di-symbols.js';
import { CustomEmojiService } from '@/core/CustomEmojiService.js';
import { UtilityService } from '@/core/UtilityService.js';
import { ApLoggerService } from '@/core/remote/activitypub/ApLoggerService.js';
import { ApNoteService } from '@/core/remote/activitypub/models/ApNoteService.js';
import type { Emoji } from '@/models/entities/Emoji.js';
import type { IObject } from '@/core/remote/activitypub/type.js';

const image = 'https://remote.test/files/wave.png';
const malformed = ['', 'wave.png', '//remote.test/wave.png', 'https://', 'http://[', '{"type":"Link"}'];

describe('Custom emojis of remote servers without a usable URL', () => {
	const rows = new Map<string, Partial<Emoji>>();
	const module = Test.createTestingModule({ providers: [
		CustomEmojiService, ApNoteService, UtilityService,
		{ provide: DI.config, useValue: { url: 'https://local.test', host: 'local.test' } },
		{ provide: DI.emojisRepository, useValue: {
			find: async () => [...rows.values()],
			findOneBy: async ({ name }: { name: string }) => rows.get(name) ?? null,
			findOneByOrFail: async ({ id }: { id: string }) => [...rows.values()].find(row => row.id === id),
			insert: async (row: Emoji) => { rows.set(row.name, row); return { identifiers: [{ id: row.id }] }; },
			update: async ({ name }: { name: string }, values: Partial<Emoji>) => { Object.assign(rows.get(name)!, values); },
		} },
		{ provide: ApLoggerService, useValue: { logger: { info() {} } } },
	] }).useMocker(() => ({ genId: () => `new${rows.size}` })).compile();
	const store = (name: string, url: string) => { rows.set(name, { id: name, name, host: 'remote.test', uri: `https://remote.test/emojis/${name}`, originalUrl: url, publicUrl: url }); };
	const receive = async (...urls: unknown[]) => (await module).get(ApNoteService).extractEmojis(urls.map((url, index) => ({ type: 'Emoji', name: `:wave${index}:`, icon: { type: 'Image', url } })) as unknown as IObject[], 'remote.test');
	beforeEach(() => rows.clear());

	it.each(malformed)('leaves out a stored emoji with the URL %j', async url => {
		const emojis = (await module).get(CustomEmojiService);
		const [broken, good] = ['broken', 'good'].map(name => `${name}${malformed.indexOf(url)}`);
		store(broken, url);
		store(good, image);
		const names = [broken, good];
		expect((await emojis.populateEmojis(names, 'remote.test')).map(({ name }) => name)).toEqual([good]);
		// Now from the cache, which an earlier read or prefetchEmojis filled.
		await emojis.prefetchEmojis(names.map(name => ({ name, host: 'remote.test' })));
		expect((await emojis.populateEmojis(names, 'remote.test')).map(({ name }) => name)).toEqual([good]);
	});
	it('does not register an emoji without an http(s) URL', async () => {
		expect((await receive(...malformed, 'data:image/png;base64,AA==', 'ftp://remote.test/wave.png', 1, true, {}, ['https://remote.test/a.png'], image)).map(({ publicUrl }) => publicUrl)).toEqual([image]);
		expect([...rows.values()].map(({ publicUrl }) => publicUrl)).toEqual([image]);
	});
	it('keeps the image of a registered emoji', async () => {
		store('wave0', image);
		expect((await receive('wave.png')).map(({ name, publicUrl }) => ({ name, publicUrl }))).toEqual([{ name: 'wave0', publicUrl: image }]);
		expect(rows.get('wave0')).toMatchObject({ originalUrl: image, publicUrl: image });
	});
});
