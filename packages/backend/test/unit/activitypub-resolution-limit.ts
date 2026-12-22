import { setImmediate as nextTurn } from 'node:timers/promises';
import { jest } from '@jest/globals';
import { Test } from '@nestjs/testing';
import { DI } from '@/di-symbols.js';
import { StatusError } from '@/misc/status-error.js';
import { Cache } from '@/misc/cache.js';
import { User } from '@/models/entities/User.js';
import type { CacheableRemoteUser, CacheableUser } from '@/models/entities/User.js';
import { AppLockService } from '@/core/AppLockService.js';
import { DriveService } from '@/core/DriveService.js';
import { HttpRequestService } from '@/core/HttpRequestService.js';
import { MetaService } from '@/core/MetaService.js';
import { NoteCreateService } from '@/core/NoteCreateService.js';
import { NotePiningService } from '@/core/NotePiningService.js';
import { UserCacheService } from '@/core/UserCacheService.js';
import { UtilityService } from '@/core/UtilityService.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { ApAudienceService } from '@/core/remote/activitypub/ApAudienceService.js';
import { ApDbResolverService } from '@/core/remote/activitypub/ApDbResolverService.js';
import { ApInboxService } from '@/core/remote/activitypub/ApInboxService.js';
import { ApLoggerService } from '@/core/remote/activitypub/ApLoggerService.js';
import { ApMfmService } from '@/core/remote/activitypub/ApMfmService.js';
import { ApResolverService } from '@/core/remote/activitypub/ApResolverService.js';
import { ApImageService } from '@/core/remote/activitypub/models/ApImageService.js';
import { ApMentionService } from '@/core/remote/activitypub/models/ApMentionService.js';
import { ApNoteService } from '@/core/remote/activitypub/models/ApNoteService.js';
import { ApPersonService } from '@/core/remote/activitypub/models/ApPersonService.js';
import { ApQuestionService } from '@/core/remote/activitypub/models/ApQuestionService.js';
import type { Resolver } from '@/core/remote/activitypub/ApResolverService.js';
import type { IObject } from '@/core/remote/activitypub/type.js';

const AS = 'https://www.w3.org/ns/activitystreams';
const PUBLIC = `${AS}#Public`;
const origin = 'https://remote.test';

type StoredNote = { id: string; uri: string; userId: string; visibility: string; visibleUserIds: string[]; mentions: string[]; replyId: string | null; renoteId: string | null };
type Fields = Record<string, unknown>;

const range = (length: number) => Array.from({ length }, (_, index) => index + 1);
const mention = (href: string) => ({ type: 'Mention', href });

/**
 * The ActivityPub services over an in-memory database and one remote server. `requests` lists the
 * URLs fetched from that server, in order, and `downloads` the files; it answers 404 for a document
 * nobody published. The host blocked.test is blocked.
 */
async function createWorld() {
	const documents = new Map<string, Fields>();
	const outages = new Map<string, { error: Error; times: number }>();
	const requests: string[] = [];
	const downloads: string[] = [];
	const users: CacheableUser[] = [];
	const notes: StoredNote[] = [];
	const pins: { userId: string; noteId: string }[] = [];
	let serial = 0;
	let pending = 0;

	const findUser = async (where: { id?: string; uri?: string }) => users.find(user => where.id != null ? user.id === where.id : user.uri === where.uri) ?? null;
	const usersRepository = {
		findOneBy: findUser,
		findOneByOrFail: async (where: { id: string }) => {
			const user = await findUser(where);
			if (user == null) throw new Error(`no user ${where.id}`);
			return user;
		},
		update: async (id: string, values: Partial<User>) => { Object.assign((await findUser({ id }))!, values); },
	};
	const entityManager = {
		save: async (entity: unknown) => {
			if (!(entity instanceof User)) return entity;
			if (users.some(user => user.usernameLower === entity.usernameLower && user.host === entity.host)) throw new Error('duplicate key value violates unique constraint');
			users.push(entity as CacheableUser);
			return entity;
		},
		delete: async (_: unknown, { userId }: { userId: string }) => { pins.splice(0, pins.length, ...pins.filter(pin => pin.userId !== userId)); },
		insert: async (_: unknown, pin: { userId: string; noteId: string }) => { pins.push(pin); },
	};
	const logger = { debug() {}, info() {}, warn() {}, error() {} };
	const noop = async () => {};
	const idService = { genId: () => `id${++serial}` };
	const instances = { registerOrFetchInstanceDoc: async () => ({ id: 'instance', host: 'remote.test' }) };

	const module = await Test.createTestingModule({ providers: [
		ApInboxService, ApNoteService, ApPersonService, ApAudienceService, ApMentionService, ApImageService, ApQuestionService, ApResolverService, ApDbResolverService, UtilityService,
		{ provide: DI.config, useValue: { url: 'https://local.test', host: 'local.test', userAgent: 'test', signToActivityPubGet: false } },
		{ provide: DI.db, useValue: { transaction: async (run: (manager: typeof entityManager) => Promise<void>) => { await run(entityManager); } } },
		{ provide: DI.usersRepository, useValue: usersRepository },
		{ provide: DI.notesRepository, useValue: { findOneBy: async ({ uri }: { uri: string }) => notes.find(note => note.uri === uri) ?? null } },
		{ provide: DI.instancesRepository, useValue: { increment: noop } },
		...[DI.userProfilesRepository, DI.userPublickeysRepository, DI.followingsRepository].map(provide => ({ provide, useValue: { update: noop } })),
		{ provide: AppLockService, useValue: { getApLock: async () => () => {} } },
		{ provide: MetaService, useValue: { fetch: async () => ({ blockedHosts: ['blocked.test'] }) } },
		{ provide: ApLoggerService, useValue: { logger } },
		{ provide: ApMfmService, useValue: { htmlToMfm: (html: string) => html } },
		{ provide: UserCacheService, useValue: { uriPersonCache: new Cache(Infinity), userByIdCache: new Cache(Infinity) } },
		{ provide: UserEntityService, useValue: { isRemoteUser: (user: User) => user.host != null, isLocalUser: (user: User) => user.host == null } },
		{ provide: NoteEntityService, useValue: { isVisibleForMe: async () => true } },
		{ provide: NotePiningService, useValue: { addPinned: noop, removePinned: noop } },
		{ provide: DriveService, useValue: { uploadFromUrl: async ({ url }: { url: string }) => { downloads.push(url); return { id: idService.genId(), url }; } } },
		{ provide: 'IdService', useValue: idService },
		{ provide: HttpRequestService, useValue: { getResponse: async ({ url }: { url: string }) => {
			requests.push(url);
			pending++;
			await nextTurn();
			pending--;
			const outage = outages.get(url);
			if (outage && outage.times-- > 0) throw outage.error;
			const document = documents.get(url);
			if (document == null) throw new StatusError('404 Not Found', 404, 'Not Found');
			return { url, headers: new Headers({ 'content-type': 'application/activity+json' }), json: async () => structuredClone(document) };
		} } },
		{ provide: NoteCreateService, useValue: { create: async (author: CacheableUser, data: Fields & { reply?: StoredNote | null; renote?: StoredNote | null; visibleUsers?: User[]; apMentions?: User[] }) => {
			const note = {
				id: idService.genId(), uri: data.uri as string, userId: author.id, visibility: data.visibility as string,
				visibleUserIds: (data.visibleUsers ?? []).map(user => user.id), mentions: (data.apMentions ?? []).map(user => user.id),
				replyId: data.reply?.id ?? null, renoteId: data.renote?.id ?? null,
			};
			notes.push(note);
			return note;
		} } },
		// ApPersonService looks its dependencies up by name.
		...[UtilityService, UserCacheService, UserEntityService, ApResolverService, ApNoteService, ApImageService, ApMfmService, ApLoggerService].map(useExisting => ({ provide: useExisting.name, useExisting })),
		{ provide: 'FederatedInstanceService', useValue: instances },
		...['GlobalEventService', 'FetchInstanceMetadataService', 'MfmService', 'HashtagService', 'UsersChart', 'InstanceChart'].map(provide => ({
			provide, useValue: { publishInternalEvent() {}, fetchInstanceMetadata() {}, updateUsertags() {}, update() {}, newUser() {} },
		})),
	] }).useMocker(() => ({})).compile();
	await module.init();

	const publish = (path: string, fields: Fields): string => {
		const id = `${origin}/${path}`;
		documents.set(id, { '@context': AS, id, ...fields });
		return id;
	};
	const userUri = (name: string) => `${origin}/users/${name}`;
	const person = (name: string, fields: Fields = {}) => publish(`users/${name}`, { type: 'Person', preferredUsername: name, inbox: `${origin}/inbox`, ...fields });
	const collection = (path: string, orderedItems: unknown[]) => publish(path, { type: 'OrderedCollection', orderedItems });
	const image = (name: string) => publish(`images/${name}`, { type: 'Image', url: `${origin}/files/${name}` });
	const note = (name: string, author: string, fields: Fields = {}) => publish(`notes/${name}`, { type: 'Note', attributedTo: author, to: [PUBLIC], content: name, ...fields });

	const sender = new User({ id: 'sender', username: 'sender', usernameLower: 'sender', host: 'remote.test', uri: userUri('sender'), featured: `${userUri('sender')}/pins`, lastFetchedAt: new Date() }) as CacheableRemoteUser;
	users.push(sender);

	return {
		documents, requests, downloads, person, image, note, collection, userUri, sender,
		service: module.get.bind(module) as typeof module.get,
		/** Makes the next requests for a URI fail, all of them by default. */
		interrupt(uri: string, error: Error, times = Infinity) { outages.set(uri, { error, times }); return uri; },
		/** Publishes a user whose featured collection embeds these notes, as Mastodon and Misskey serve it. */
		personWithPins(name: string, pinned: string[]) {
			const featured = collection(`users/${name}/pins`, pinned.map(uri => documents.get(uri) ?? { type: 'Note', id: uri }));
			return person(name, { featured });
		},
		/** A Create by the sender of a note that is not published, so only what it refers to is fetched. */
		create(name: string, fields: Fields = {}) {
			const object = { type: 'Note', id: `${origin}/notes/${name}`, attributedTo: sender.uri, to: [PUBLIC], content: name, ...fields };
			return { type: 'Create', id: `${object.id}/activity`, actor: sender.uri, object } as unknown as IObject;
		},
		/** Performs an activity and waits for the work that its handler does not wait for. */
		async receive(activity: IObject) {
			await module.get(ApInboxService).performActivity(sender, activity);
			do await nextTurn(); while (pending > 0);
		},
		user: (name: string) => users.find(user => user.username === name)!,
		stored: (uri: string) => notes.find(note => note.uri === uri) ?? null,
		noteCount: () => notes.length,
		/** The names of the stored users with these ids, or of all users this world discovered. */
		names: (ids = users.filter(user => user !== sender).map(user => user.id)) => ids.map(id => users.find(user => user.id === id)!.username),
		pinCount: (name: string) => pins.filter(pin => pin.userId === users.find(user => user.username === name)?.id).length,
	};
}
type World = Awaited<ReturnType<typeof createWorld>>;

const answer = (status: number) => new StatusError(`${status}`, status);

/** Publishes `length` notes, each a reply to (or a quote of) the one before, and returns the last. */
function publishChain(world: World, length: number, link: 'inReplyTo' | 'quoteUrl', author: (index: number) => string, fields: Fields = {}) {
	return range(length).reduce<string | undefined>((previous, index) => world.note(`chain${index}`, author(index), { ...fields, ...(previous ? { [link]: previous } : {}) }), undefined)!;
}

describe('Resolving what one activity refers to', () => {
	let world: World;
	beforeEach(async () => { world = await createWorld(); });
	const noteUri = (name: string) => `${origin}/notes/${name}`;
	/** Publishes a user and returns another URI of theirs, under which they are never stored. */
	const alias = (name: string) => {
		const uri = `${origin}/@${name}`;
		world.documents.set(uri, world.documents.get(world.person(name))!);
		return uri;
	};

	describe('an ordinary note', () => {
		it('brings in its participants, their pinned notes, its thread and its quote', async () => {
			const friend = world.person('friend');
			const root = world.note('root', world.person('author'));
			const parent = world.note('parent', friend, { inReplyTo: root });
			const quoted = world.note('quoted', world.person('quotee'));
			const pinned = world.note('pinned', world.userUri('pinner'), { tag: [mention(world.person('acquaintance'))] });
			const pinner = world.personWithPins('pinner', [pinned]);

			await world.receive(world.create('note', { cc: [friend, pinner], tag: [mention(friend), mention(pinner)], inReplyTo: parent, quoteUrl: quoted }));

			const note = world.stored(noteUri('note'))!;
			expect(world.names(note.mentions)).toEqual(['friend', 'pinner']);
			expect(note.replyId).toBe(world.stored(parent)!.id);
			expect(world.stored(parent)!.replyId).toBe(world.stored(root)!.id);
			expect(note.renoteId).toBe(world.stored(quoted)!.id);
			expect(world.names(world.stored(pinned)!.mentions)).toEqual(['acquaintance']);
			expect(world.pinCount('pinner')).toBe(1);
			expect(world.requests.map(url => url.slice(origin.length)).sort()).toEqual([
				'/notes/parent', '/notes/pinned', '/notes/quoted', '/notes/root', '/users/acquaintance',
				'/users/author', '/users/friend', '/users/pinner', '/users/pinner/pins', '/users/quotee',
			]);
		});

		it('keeps a participant whom both it and its parent name by an alias, in the audience and in a mention', async () => {
			const uri = alias('alias');
			const participants = { to: [uri], tag: [mention(uri)] };
			const parent = world.note('parent', world.sender.uri, participants);
			await world.receive(world.create('note', { ...participants, inReplyTo: parent }));
			for (const uri of [noteUri('note'), parent]) {
				expect(world.names(world.stored(uri)!.visibleUserIds)).toEqual(['alias']);
				expect(world.names(world.stored(uri)!.mentions)).toEqual(['alias']);
			}
		});

		it('keeps a recipient whom another recipient mentions in a pinned note at the same time', async () => {
			const slow = world.personWithPins('slow', [world.note('slow-pin', world.userUri('slow'))]);
			const shared = world.person('shared');
			const pinned = world.note('pinned', world.userUri('pinner'), { tag: [mention(shared)] });
			await world.receive(world.create('note', { to: [slow, world.personWithPins('pinner', [pinned]), shared] }));
			expect(world.names(world.stored(noteUri('note'))!.visibleUserIds)).toEqual(['slow', 'pinner', 'shared']);
			expect(world.names(world.stored(pinned)!.mentions)).toEqual(['shared']);
			// Both of them asked for the same user before either had stored it.
			expect(world.requests.filter(url => url === shared)).toHaveLength(2);
		});

		it('is stored without its quote when the quoted note is gone, even if its parent quotes it and a participant pins it', async () => {
			const gone = noteUri('gone');
			const parent = world.note('parent', world.sender.uri, { quoteUrl: gone });
			await world.receive(world.create('note', { cc: [world.personWithPins('pinner', [gone])], inReplyTo: parent, quoteUrl: gone }));
			expect(world.stored(parent)).toMatchObject({ renoteId: null });
			expect(world.stored(noteUri('note'))).toMatchObject({ renoteId: null });
			expect(world.requests.filter(url => url === gone)).toHaveLength(1);
		});

		it('keeps every mention of 60 users who have five pinned notes each', async () => {
			const members = range(60).map(member => world.personWithPins(`member${member}`, range(5).map(pin => world.note(`pin${member}-${pin}`, world.userUri(`member${member}`)))));
			await world.receive(world.create('note', { cc: members, tag: members.map(mention) }));
			expect(world.names(world.stored(noteUri('note'))!.mentions)).toEqual(range(60).map(member => `member${member}`));
		});

		it('keeps a thread of 150 notes by 50 users who have five pinned notes each', async () => {
			const authors = range(50).map(author => world.personWithPins(`author${author}`, range(5).map(pin => world.note(`pin${author}-${pin}`, world.userUri(`author${author}`)))));
			const parent = publishChain(world, 150, 'inReplyTo', index => authors[index % authors.length]);
			await world.receive(world.create('note', { inReplyTo: parent }));
			expect(world.stored(noteUri('note'))!.replyId).toBe(world.stored(parent)!.id);
			expect(range(150).filter(index => world.stored(noteUri(`chain${index}`)) == null)).toEqual([]);
		});

		it('is public when it was fetched and names no audience', async () => {
			const parent = world.note('parent', world.sender.uri, { to: undefined });
			await world.receive(world.create('note', { inReplyTo: parent }));
			expect(world.stored(parent)).toMatchObject({ visibility: 'public', visibleUserIds: [] });
		});

		it('brings in the icon and banner of a user, embedded or named by URI', async () => {
			const embedded = world.person('embedded', { icon: { type: 'Image', url: `${origin}/files/icon` }, image: { type: 'Image', url: `${origin}/files/banner` } });
			const named = world.person('named', { icon: world.image('icon'), image: world.image('banner') });
			const same = world.person('same', { icon: world.image('both'), image: world.image('both') });
			await world.receive(world.create('note', { cc: [embedded, named, same] }));
			for (const name of ['embedded', 'named', 'same']) {
				expect(world.user(name)).toMatchObject({ avatarId: expect.any(String), bannerId: expect.any(String) });
			}
			expect(world.downloads).toHaveLength(6);
		});

		it.each([503, 429, 408])('is stored with its parent when the author of the parent first answers %i', async status => {
			const author = world.interrupt(world.person('author'), answer(status), 1);
			const parent = world.note('parent', author);
			await world.receive(world.create('note', { cc: [author], tag: [mention(author)], inReplyTo: parent }));
			expect(world.stored(noteUri('note'))).toMatchObject({ replyId: world.stored(parent)!.id, mentions: [world.user('author').id] });
			expect(world.requests.filter(url => url === author)).toHaveLength(2);
		});

		it('has its audience resolved without a resolver too', async () => {
			const recipients = [world.person('first'), world.person('second')];
			const { visibility, visibleUsers } = await world.service(ApAudienceService).parseAudience(world.sender, recipients);
			expect(visibility).toBe('specified');
			expect(visibleUsers.map(user => user.username)).toEqual(['first', 'second']);
		});
	});

	describe('an activity that refers to many objects', () => {
		const strangers = (count: number) => range(count).map(index => world.person(`stranger${index}`));

		it.each([[255, 255], [256, 256], [257, 256], [300, 256]])('of %i unknown recipients fetches %i', async (count, fetched) => {
			await world.receive(world.create('note', { to: strangers(count) }));
			expect(world.names(world.stored(noteUri('note'))!.visibleUserIds)).toEqual(range(fetched).map(index => `stranger${index}`));
			expect(world.requests).toHaveLength(fetched);
		});

		it('still finds recipients it knows once the limit is used up', async () => {
			const known = world.person('known');
			await world.receive(world.create('first', { cc: [known] }));
			await world.receive(world.create('second', { to: [...strangers(300), known] }));
			expect(world.names(world.stored(noteUri('second'))!.visibleUserIds)).toEqual([...range(256).map(index => `stranger${index}`), 'known']);
		});

		it('does not make a direct note public when the limit leaves its only recipient unresolved', async () => {
			const direct = world.note('direct', world.sender.uri, { to: [world.person('confidant')] });
			await world.receive(world.create('note', { cc: strangers(255), inReplyTo: direct }));
			expect(world.stored(noteUri('note'))!.replyId).toBe(world.stored(direct)!.id);
			expect(world.stored(direct)!.visibility).toBe('specified');
			expect(world.stored(direct)!.visibleUserIds).toEqual([]);
		});

		it.each([
			['are gone', 1, (name: string) => `${origin}/users/${name}`],
			['answer 410', 1, (name: string) => world.interrupt(`${origin}/users/${name}`, answer(410))],
			['are unreachable', 3, (name: string) => world.interrupt(`${origin}/users/${name}`, new Error('connect ETIMEDOUT'))],
			['are on a blocked host', 0, (name: string) => `https://blocked.test/users/${name}`],
			['are named by an alias', 1, (name: string) => alias(name)],
			['have the name of a user stored under another URI', 1, (name: string) => world.person(name, { preferredUsername: 'sender' })],
			['are collections of followers', 1, (name: string) => world.collection(`users/${name}/followers`, [])],
		])('keeps a thread of 200 notes whose participants %s, with %i request(s) for each', async (_, requests, participant) => {
			for (const count of [1, 2, 5]) {
				world = await createWorld();
				const participants = range(count).map(index => participant(`absent${index}`));
				const fields = { cc: participants, tag: participants.map(mention) };
				const parent = publishChain(world, 200, 'inReplyTo', () => world.sender.uri, fields);
				await world.receive(world.create('note', { ...fields, inReplyTo: parent }));
				expect(world.stored(noteUri('note'))?.replyId).toBe(world.stored(parent)!.id);
				expect(world.noteCount()).toBe(201);
				expect(world.requests).toHaveLength(200 + count * requests);
			}
		});

		it('stores a user whose pinned note mentions them by the alias that led to them', async () => {
			const uri = alias('looped');
			const pinned = world.note('pinned', world.userUri('looped'), { tag: [mention(uri)] });
			world.personWithPins('looped', [pinned]);
			world.documents.set(uri, world.documents.get(world.userUri('looped'))!);
			await world.receive(world.create('note', { to: [uri] }));
			expect(world.names(world.stored(noteUri('note'))!.visibleUserIds)).toEqual(['looped']);
			expect(world.pinCount('looped')).toBe(1);
		});

		it.each([
			['names no audience', undefined],
			['names a user who is gone', [`${origin}/users/gone`]],
		])('does not change the visibility of a note that %s when it uses up the limit exactly', async (_, to) => {
			const others = 256 - 1 - (to?.length ?? 0);
			const parent = world.note('parent', world.sender.uri, { to });
			await world.receive(world.create('note', { cc: strangers(others), inReplyTo: parent }));
			expect(world.requests).toHaveLength(256);
			expect(world.stored(parent)).toMatchObject({ visibility: 'public' });

			// The same note where the limit plays no part.
			world = await createWorld();
			world.note('parent', world.sender.uri, { to });
			await world.receive(world.create('note', { inReplyTo: parent }));
			expect(world.stored(parent)).toMatchObject({ visibility: 'public' });
		});

		it('leaves the next activity unaffected', async () => {
			await world.receive(world.create('first', { cc: strangers(300) }));
			await world.receive(world.create('second', { tag: range(100).map(index => mention(world.person(`other${index}`))) }));
			expect(world.stored(noteUri('second'))!.mentions).toHaveLength(100);
		});

		it('counts the target of an Announce and its author together with the recipients', async () => {
			const target = world.note('target', world.person('author'));
			await world.receive({ type: 'Announce', id: noteUri('announce'), actor: world.sender.uri, object: target, to: [PUBLIC], cc: strangers(300) } as unknown as IObject);
			expect(world.stored(noteUri('announce'))).toMatchObject({ visibility: 'public', renoteId: world.stored(target)!.id });
			expect(world.requests).toHaveLength(256);
		});

		it('fetches 256 of 300 mentioned users', async () => {
			await world.receive(world.create('note', { tag: strangers(300).map(mention) }));
			expect(world.stored(noteUri('note'))!.mentions).toHaveLength(256);
			expect(world.requests).toHaveLength(256);
		});

		it.each(['inReplyTo', 'quoteUrl'] as const)('follows %s through 256 notes', async link => {
			const last = publishChain(world, 256, link, () => world.sender.uri);
			await expect(world.service(ApNoteService).resolveNote(last)).resolves.toMatchObject({ uri: last });
			expect(world.noteCount()).toBe(256);
		});

		it.each([
			['inReplyTo', 'too many objects to resolve for one activity'], ['quoteUrl', 'quote resolve failed'],
		] as const)('stores no part of a chain of 257 notes linked by %s', async (link, reason) => {
			const failure = await world.service(ApNoteService).resolveNote(publishChain(world, 257, link, () => world.sender.uri)).catch(error => error);
			expect(failure instanceof Error ? failure.message : failure).toBe(reason);
			expect(world.noteCount()).toBe(0);
			expect(world.requests).toHaveLength(256);
		});

		it('follows pinned notes from user to user up to a limit of their own', async () => {
			// Each user pins a note that mentions the next one, which costs three requests per user.
			for (const index of range(300)) {
				const pinned = world.note(`pin${index}`, world.userUri(`link${index}`), index < 300 ? { tag: [mention(world.userUri(`link${index + 1}`))] } : {});
				world.personWithPins(`link${index}`, [pinned]);
			}
			await world.receive(world.create('note', { cc: [world.userUri('link1'), ...strangers(300)] }));
			expect(world.stored(noteUri('note'))).not.toBeNull();
			// The note's own participants get all of theirs: 256 users, and 256 objects that the first one's pinned note leads to.
			expect(strangers(255).filter(uri => !world.requests.includes(uri))).toEqual([]);
			expect(world.requests).toHaveLength(512);
		});

		it('leaves out the pinned notes that exceed their limit, but no user', async () => {
			const members = range(60).map(member => `member${member}`);
			await world.receive(world.create('note', { cc: members.map(name => world.personWithPins(name, range(5).map(pin => world.note(`${name}-pin${pin}`, world.userUri(name))))) }));
			expect(world.names()).toEqual(expect.arrayContaining(members));
			// Six objects each, the featured collection and five notes.
			expect(members.filter(name => world.pinCount(name) === 5)).toEqual(members.slice(0, 42));
			expect(members.filter(name => world.pinCount(name) === 0)).toEqual(members.slice(42));
			expect(world.requests).toHaveLength(60 + 256);
		});

		it('stops at the limit within a featured collection of 300 URIs', async () => {
			world.person('collector', { featured: `${origin}/users/collector/pins` });
			world.documents.set(`${origin}/users/collector/pins`, { '@context': AS, type: 'OrderedCollection', orderedItems: range(300).map(index => world.note(`item${index}`, world.userUri('collector'))) });
			await world.receive(world.create('note', { cc: [world.userUri('collector')] }));
			expect(world.stored(noteUri('note'))).not.toBeNull();
			expect(world.requests).toHaveLength(1 + 256);
		});

		// 80 recipients, 80 mentioned users, a thread, the quoted note and its author.
		it.each([[94, 256, true], [95, 256, false]])('counts participants, a thread of %i notes and a quote together', async (length, fetched, stored) => {
			const [recipients, mentioned] = ['recipient', 'mentioned'].map(role => range(80).map(index => world.person(`${role}${index}`)));
			const inReplyTo = publishChain(world, length, 'inReplyTo', () => world.sender.uri);
			const quoteUrl = world.note('quoted', world.person('quotee'));
			const { object } = world.create('note', { cc: recipients, tag: mentioned.map(mention), inReplyTo, quoteUrl }) as unknown as { object: IObject };
			await world.service(ApNoteService).createNote(object).catch(() => null);
			expect(world.stored(noteUri('note')) != null).toBe(stored);
			expect(world.requests).toHaveLength(fetched);
		});

		it('counts the activities of a collection together', async () => {
			const items = range(4).map(index => world.create(`note${index}`, { cc: range(100).map(number => world.person(`stranger${index}-${number}`)) }));
			await world.receive({ type: 'Collection', items } as unknown as IObject);
			expect(world.noteCount()).toBe(4);
			expect(world.requests).toHaveLength(256);
		});

		it('counts the featured collection of every profile Update in a collection', async () => {
			world.personWithPins('sender', []);
			const object = world.documents.get(world.sender.uri);
			await world.receive({ type: 'Collection', items: range(300).map(index => ({ type: 'Update', id: `${origin}/activities/${index}`, actor: world.sender.uri, object })) } as unknown as IObject);
			expect(world.requests).toHaveLength(256);
			expect(new Set(world.requests)).toEqual(new Set([world.sender.featured]));
		});

		it('counts the icons and banners that profile Updates name by URI', async () => {
			world.sender.featured = null;
			const items = range(400).map(index => ({
				type: 'Update', id: `${origin}/activities/${index}`, actor: world.sender.uri,
				object: { type: 'Person', id: world.sender.uri, preferredUsername: 'sender', inbox: `${origin}/inbox`, icon: world.image(`icon${index}`), image: world.image(`banner${index}`) },
			}));
			const note = world.create('note', { cc: [world.person('friend')] });
			await world.receive({ type: 'Collection', items: [...items, note] } as unknown as IObject);
			expect(world.downloads).toHaveLength(256);
			// The note does not lose its participant to them.
			expect(world.requests).toHaveLength(256 + 1);
			expect(world.names()).toEqual(['friend']);
		});

		it('leaves out the icons and banners that exceed the limit of pinned notes, but no user', async () => {
			const members = range(200).map(member => `member${member}`);
			await world.receive(world.create('note', { cc: members.map(name => world.person(name, { icon: world.image(`${name}-icon`), image: world.image(`${name}-banner`) })) }));
			expect(world.names()).toEqual(expect.arrayContaining(members));
			expect(members.filter(name => world.user(name).avatarId != null)).toEqual(members.slice(0, 128));
			expect(world.requests).toHaveLength(200 + 256);
		});

		it('fetches nothing for attachments named by URI', async () => {
			const { object } = world.create('note', { attachment: range(300).map(index => world.image(`attachment${index}`)) }) as unknown as { object: IObject };
			await expect(world.service(ApNoteService).createNote(object)).rejects.toThrow(TypeError);
			expect(world.requests).toEqual([]);
			expect(world.downloads).toEqual([]);
		});

		it('fetches an object again for each activity of a collection that names it, unless it is gone', async () => {
			const activity = (type: string, object: string) => ({ type, id: `${origin}/activities/${type}`, actor: world.sender.uri, object, target: world.sender.featured });
			const profile = world.personWithPins('sender', []);
			await world.receive({ type: 'Collection', items: ['Update', 'Update'].map(type => activity(type, profile)) } as unknown as IObject);
			expect(world.requests.filter(url => url === profile)).toHaveLength(2);

			const gone = `${origin}/missing`;
			await world.receive({ type: 'Collection', items: ['Undo', 'Add', 'Remove'].map(type => activity(type, gone)) } as unknown as IObject);
			expect(world.requests.filter(url => url === gone)).toHaveLength(1);
		});

		it.each([
			'Accept', 'Reject', 'Undo', 'Update', 'Create', 'Announce', 'Add', 'Remove',
		])('counts the object of every %s in a collection', async type => {
			const activity = (index: number, activityType = 'Accept') => ({
				type: activityType, id: `${origin}/activities/${index}`, actor: world.sender.uri, object: `${origin}/missing/${index}`, target: world.sender.featured,
			});
			await world.receive({ type: 'Collection', items: [activity(0, type), ...range(300).map(index => activity(index))] } as unknown as IObject);
			expect(world.requests).toContain(`${origin}/missing/0`);
			expect(world.requests).toHaveLength(256);
		});
	});

	describe('a resolver and its forks', () => {
		const published = (count: number, prefix = 'object') => range(count).map(index => world.image(`${prefix}${index}`));
		const createResolver = () => world.service(ApResolverService).createResolver();
		const resolveAll = async (resolver: Resolver, uris: string[]) => { for (const uri of uris) await resolver.resolve(uri); };

		it.each([
			['the first', 'the second', (resolver: Resolver) => [resolver.fork(), resolver.forkOptional()]],
			['the second', 'the first', (resolver: Resolver) => [resolver.forkOptional(), resolver.fork()]],
		])('share the error of an object that is gone, found under %s limit and needed under %s', async (_, __, forks) => {
			const resolver = createResolver();
			const [first, second] = forks(resolver);
			const error = await first.resolve(`${origin}/gone`).catch(reason => reason);
			expect(error).toMatchObject({ statusCode: 404, isClientError: true });
			await expect(second.resolve(`${origin}/gone`)).rejects.toBe(error);
			expect(world.requests).toHaveLength(1);
			await resolveAll(second, published(256));
		});

		it('request an object again up to three times while its failure looks temporary', async () => {
			const resolver = createResolver();
			const errors = [answer(500), answer(429), new Error('connect ETIMEDOUT')];
			for (const error of errors) {
				world.interrupt(`${origin}/object`, error);
				await expect(resolver.fork().resolve(`${origin}/object`)).rejects.toBe(error);
			}
			await expect(resolver.fork().resolve(`${origin}/object`)).rejects.toBe(errors[2]);
			expect(world.requests).toHaveLength(3);
			await resolveAll(resolver, published(253));
			await expect(resolver.resolve(world.image('last'))).rejects.toThrow('too many objects');
		});

		it('count each of two simultaneous requests for an object that is gone', async () => {
			const resolver = createResolver();
			await Promise.allSettled([resolver.fork(), resolver.fork()].map(fork => fork.resolve(`${origin}/gone`)));
			await expect(resolver.fork().resolve(`${origin}/gone`)).rejects.toMatchObject({ statusCode: 404 });
			expect(world.requests).toHaveLength(2);
			await resolveAll(resolver, published(254));
			await expect(resolver.resolve(world.image('last'))).rejects.toThrow('too many objects');
		});

		it('do not share a refusal, which says nothing about the object', async () => {
			const resolver = createResolver();
			const [object, other] = [world.image('wanted'), world.image('other')];
			await resolveAll(resolver.forkOptional(), published(256));
			await expect(resolver.forkOptional().resolve(object)).rejects.toThrow('too many objects');
			await expect(resolver.resolve(object)).resolves.toMatchObject({ id: object });
			await resolver.resolve(other);
			await expect(resolver.resolve(other)).rejects.toThrow('already resolved');
			await expect(resolver.fork().resolve(other)).resolves.toMatchObject({ id: other });
		});

		it('share a user created from a URI, but refuse one they have seen themselves', async () => {
			const resolver = createResolver();
			const uri = world.person('someone');
			const user = new User({ id: 'someone' });
			await expect(resolver.createUserOnce(uri, async () => user)).resolves.toBe(user);
			const create = jest.fn<() => Promise<User>>();
			const fork = resolver.fork();
			await expect(fork.createUserOnce(uri, create)).resolves.toBe(user);
			for (const seen of [resolver, fork]) await expect(seen.createUserOnce(uri, create)).rejects.toThrow('already resolved');
			expect(create).not.toHaveBeenCalled();
			expect(world.requests).toEqual([uri]);
		});

		it('do not count objects on blocked hosts', async () => {
			const resolver = createResolver();
			for (const index of range(300)) await expect(resolver.resolve(`https://blocked.test/${index}`)).rejects.toThrow('blocked');
			await resolveAll(resolver, published(256));
		});
	});
});
