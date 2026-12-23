import { EventEmitter } from 'node:events';
import { Test } from '@nestjs/testing';
import { DI } from '@/di-symbols.js';
import { normalizeForSearch } from '@/misc/normalize-for-search.js';
import type { User } from '@/models/entities/User.js';
import { UtilityService } from '@/core/UtilityService.js';
import { ApPersonService } from '@/core/remote/activitypub/models/ApPersonService.js';
import type { Resolver } from '@/core/remote/activitypub/ApResolverService.js';
import type { IObject } from '@/core/remote/activitypub/type.js';
import { HashtagChannelService } from '@/server/api/stream/channels/hashtag.js';

/** The number of characters the columns of tags hold. */
const storedLength = 128;

describe('The form in which tags are stored and looked up', () => {
	it.each([
		['Misskey', 'misskey'],
		['ＭｉｓｓＫｅｙ', 'misskey'],
		['ﾐｽｷｰ', 'ミスキー'],
		['か\u3099', 'が'],
		['㍿', '株式会社'],
		['İ', 'i\u0307'],
	])('folds the width, compatibility and case of %s', (tag, form) => {
		expect(normalizeForSearch(tag)).toBe(form);
	});

	// Each of these takes more characters, or more UTF-16 units, than any other spelling of one stored character.
	it.each([['ᾂ', 4], ['\u{16126}', 6]])('is the stored form for the longest spelling of 128 times %s', (character, units) => {
		const spelling = character.normalize('NFD').repeat(storedLength);
		expect(spelling).toHaveLength(units * storedLength);
		expect(normalizeForSearch(spelling)).toBe(character.repeat(storedLength));
	});

	it('keeps every character of a plain tag of any length', () => {
		for (const length of [storedLength + 1, 1024, 1025, 4096]) expect(normalizeForSearch('A'.repeat(length))).toBe('a'.repeat(length));
	});
});

describe('The hashtag channel', () => {
	function subscribe(q: unknown) {
		const subscriber = new EventEmitter();
		const delivered: string[] = [];
		const connection = {
			subscriber,
			muting: new Set(),
			blocking: new Set(),
			cacheNote() {},
			sendMessageToWs: (_: string, { body }: { body: { id: string } }) => { delivered.push(body.id); },
		};
		const channel = new HashtagChannelService({} as never).create('subscription', connection as never);
		void channel.init({ q });
		return {
			channel,
			delivered,
			async publish(id: string, tags: string[] | undefined) {
				subscriber.emit('notesStream', { id, tags, userId: 'author', renoteId: null });
				await new Promise(resolve => setImmediate(resolve));
			},
		};
	}

	it('delivers the notes that have every tag of one of the conditions, in any spelling', async () => {
		const { channel, delivered, publish } = subscribe([['ＭｉｓｓＫｅｙ'], ['か\u3099', 'B']]);
		await publish('misskey', ['misskey', 'other']);
		await publish('both', ['b', 'が']);
		await publish('only one of two', ['b']);
		await publish('other', ['other']);
		await publish('none', undefined);
		channel.dispose();
		await publish('after leaving', ['misskey']);
		expect(delivered).toEqual(['misskey', 'both']);
	});

	it('delivers no note for a condition longer than a stored tag', async () => {
		const { delivered, publish } = subscribe([['A'.repeat(1025)], ['b']]);
		await publish('a', ['a']);
		await publish('b', ['b']);
		expect(delivered).toEqual(['b']);
	});

	it('delivers nothing without conditions', async () => {
		const { delivered, publish } = subscribe(undefined);
		await publish('a', ['a']);
		expect(delivered).toEqual([]);
	});
});

describe('The tags of a remote person', () => {
	const uri = 'https://remote.test/users/alice';
	const tags = Array.from({ length: 40 }, (_, index) => ({ type: 'Hashtag', name: `#Ｔａｇ${index}` }));
	const firstTags = Array.from({ length: 32 }, (_, index) => `tag${index}`);
	const person = {
		id: uri, type: 'Person', preferredUsername: 'alice', inbox: `${uri}/inbox`,
		tag: [{ type: 'Mention', name: '@bob', href: 'https://remote.test/users/bob' }, { type: 'Hashtag', name: 'no number sign' }, ...tags],
	} as unknown as IObject;

	async function services(stored: Partial<User> | null) {
		const saved: Partial<User>[] = [];
		const updated: Partial<User>[] = [];
		const attached: string[][] = [];
		const noop = async () => {};
		const byName = {
			IdService: { genId: () => 'id' },
			FederatedInstanceService: { registerOrFetchInstanceDoc: async () => ({ id: 'instance', host: 'remote.test' }) },
			ApNoteService: { extractEmojis: async () => [] },
			ApLoggerService: { logger: { info() {}, error() {} } },
			HashtagService: { updateUsertags: (_: unknown, names: string[]) => { attached.push(names); } },
			UserEntityService: { isRemoteUser: () => true },
			...Object.fromEntries(['GlobalEventService', 'FetchInstanceMetadataService', 'UserCacheService', 'ApResolverService', 'ApImageService', 'ApMfmService', 'MfmService', 'UsersChart', 'InstanceChart']
				.map(name => [name, { publishInternalEvent() {}, fetchInstanceMetadata() {}, update() {}, newUser() {} }])),
		};
		const module = await Test.createTestingModule({ providers: [
			ApPersonService, UtilityService,
			{ provide: UtilityService.name, useExisting: UtilityService },
			{ provide: DI.config, useValue: { url: 'https://local.test', host: 'local.test' } },
			{ provide: DI.db, useValue: { transaction: (run: (manager: unknown) => Promise<void>) => run({ save: async (entity: Partial<User>) => { saved.push(entity); return entity; } }) } },
			{ provide: DI.usersRepository, useValue: {
				findOneBy: async () => stored,
				findOneByOrFail: async () => ({ id: 'id', featured: null }),
				update: async (_: string, values: Partial<User>) => { updated.push(values); },
			} },
			...[DI.userProfilesRepository, DI.userPublickeysRepository, DI.instancesRepository, DI.followingsRepository].map(provide => ({ provide, useValue: { update: noop, increment: noop } })),
			...Object.entries(byName).map(([provide, useValue]) => ({ provide, useValue })),
		] }).compile();
		await module.init();
		return { personService: module.get(ApPersonService), saved, updated, attached };
	}

	it('are the first 32, normalized, when the person is created', async () => {
		const { personService, saved, attached } = await services(null);
		const resolver = { createUserOnce: (_: string, create: (object: IObject) => Promise<User>) => create(person), forkOptional: () => resolver } as unknown as Resolver;
		await personService.createPerson(uri, resolver);
		expect(saved[0].tags).toEqual(firstTags);
		expect(attached).toEqual([firstTags]);
	});

	it('are the first 32, normalized, when the person is updated', async () => {
		const { personService, updated, attached } = await services({ id: 'id', uri, host: 'remote.test' });
		await personService.updatePerson(uri, {} as Resolver, person);
		expect(updated.find(values => 'tags' in values)?.tags).toEqual(firstTags);
		expect(attached).toEqual([firstTags]);
	});
});
