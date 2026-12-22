import { jest } from '@jest/globals';
import { ApResolverInaccessibleError, Resolver } from '@/core/remote/activitypub/ApResolverService.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import ApGetEndpoint, { meta as apGetMeta } from '@/server/api/endpoints/ap/get.js';
import type { Config } from '@/config.js';
import type { Note } from '@/models/entities/Note.js';
import type { NoteReaction } from '@/models/entities/NoteReaction.js';
import type { Poll } from '@/models/entities/Poll.js';
import type { CacheableLocalUser } from '@/models/entities/User.js';

const author = 'author';
const follower = 'follower';
const recipient = 'recipient';
const stranger = 'stranger';

function makeNote(id: string, overrides: Partial<Note> = {}): Note {
	return {
		id,
		userId: author,
		visibility: 'public',
		visibleUserIds: [],
		replyId: null,
		reply: null,
		mentions: [],
		userHost: null,
		localOnly: false,
		text: id,
		...overrides,
	} as unknown as Note;
}

function makeReaction(id: string, noteId: string): NoteReaction {
	return { id, noteId, userId: 'reactor', reaction: '👍' } as unknown as NoteReaction;
}

function makePoll(noteId: string): Poll {
	return {
		noteId,
		choices: ['a', 'b'],
		votes: [1, 0],
		multiple: false,
		expiresAt: null,
	} as unknown as Poll;
}

function makeNoteEntityService(followings: Set<string>): NoteEntityService {
	const followingsRepository = {
		count: jest.fn(async ({ where }: { where: { followerId: string; followeeId: string } }) =>
			followings.has(`${where.followerId}>${where.followeeId}`) ? 1 : 0),
	};
	const usersRepository = {
		findOneByOrFail: jest.fn(async ({ id }: { id: string }) => ({ id, host: null })),
	};
	return new NoteEntityService(
		null as never,
		null as never,
		usersRepository as never,
		null as never,
		followingsRepository as never,
		null as never,
		null as never,
		null as never,
		null as never,
		null as never,
	);
}

type HarnessOptions = {
	notes?: Record<string, Note>;
	reactions?: Record<string, NoteReaction>;
	followings?: string[];
	viewer?: { id: string };
	signToActivityPubGet?: boolean;
};

const config = { url: 'https://local.test', signToActivityPubGet: false } as Config;

function createHarness(options: HarnessOptions = {}) {
	const notes = options.notes ?? {};
	const reactions = options.reactions ?? {};
	const followings = new Set(options.followings ?? []);
	const instanceActor = { id: 'instance-actor', host: null };

	const notesRepository = {
		findOneByOrFail: jest.fn(async ({ id }: { id: string }) => {
			const note = notes[id];
			if (note == null) throw new Error(`missing note ${id}`);
			return note;
		}),
	};
	const pollsRepository = {
		findOneByOrFail: jest.fn(async ({ noteId }: { noteId: string }) => makePoll(noteId)),
	};
	const noteReactionsRepository = {
		findOneByOrFail: jest.fn(async ({ id }: { id: string }) => {
			const reaction = reactions[id];
			if (reaction == null) throw new Error(`missing reaction ${id}`);
			return reaction;
		}),
	};
	const usersRepository = {
		findOneByOrFail: jest.fn(async ({ id }: { id: string }) => ({ id, host: null })),
	};
	const utilityService = {
		extractDbHost: (url: string) => new URL(url).host,
		isSelfHost: (host: string) => host === 'local.test',
	};
	const instanceActorService = {
		getInstanceActor: jest.fn(async () => instanceActor),
	};
	const metaService = {
		fetch: jest.fn(async () => ({ blockedHosts: [] })),
	};
	const remoteObject = { type: 'Note', id: 'https://remote.test/notes/1', '@context': 'https://www.w3.org/ns/activitystreams' };
	const apRequestService = {
		signedGet: jest.fn(async () => remoteObject),
	};
	const httpRequestService = {
		getJson: jest.fn(async () => remoteObject),
		getResponse: jest.fn(async (args: { url: string }) => ({
			url: args.url,
			headers: { get: (_name: string) => 'application/activity+json' },
			json: async () => remoteObject,
		})),
	};
	const apRendererService = {
		renderNote: jest.fn(async (note: Note) => ({ type: 'Note', id: `${config.url}/notes/${note.id}` })),
		renderCreate: jest.fn((rendered: unknown, note: Note) => ({ type: 'Create', id: `${config.url}/notes/${note.id}/activity`, object: rendered })),
		renderActivity: jest.fn((activity: Record<string, unknown>) => ({ '@context': ['https://www.w3.org/ns/activitystreams'], ...activity })),
		renderQuestion: jest.fn((user: { id: string }, note: Note) => ({ type: 'Question', id: `${config.url}/questions/${note.id}`, actor: `${config.url}/users/${user.id}` })),
		renderLike: jest.fn(async (reaction: NoteReaction) => ({ type: 'Like', id: `${config.url}/likes/${reaction.id}`, object: `${config.url}/notes/${reaction.noteId}` })),
		renderPerson: jest.fn((user: { id: string }) => ({ type: 'Person', id: `${config.url}/users/${user.id}` })),
		renderFollow: jest.fn((from: { id: string }, to: { id: string }) => ({ type: 'Follow', actor: from.id, object: to.id })),
	};
	const apDbResolverService = {
		parseUri: jest.fn((url: string) => {
			const parsed = new URL(url);
			if (parsed.host !== 'local.test') return { local: false as const, uri: url };
			const [type, id, ...rest] = parsed.pathname.split('/').filter(Boolean);
			return { local: true as const, type, id, rest: rest.length > 0 ? rest.join('/') : undefined };
		}),
	};

	const resolver = new Resolver(
		{ ...config, signToActivityPubGet: options.signToActivityPubGet ?? false },
		usersRepository as never,
		notesRepository as never,
		pollsRepository as never,
		noteReactionsRepository as never,
		utilityService as never,
		instanceActorService as never,
		metaService as never,
		apRequestService as never,
		httpRequestService as never,
		apRendererService as never,
		apDbResolverService as never,
		makeNoteEntityService(followings),
		options.viewer as never,
	);

	return {
		resolver,
		notesRepository,
		noteReactionsRepository,
		instanceActor,
		remoteObject,
		apRequestService,
		httpRequestService,
		apRendererService,
	};
}

const localUrl = (type: string, id: string, rest?: string) => `${config.url}/${type}/${id}${rest == null ? '' : `/${rest}`}`;

describe('local ActivityPub resolution visibility', () => {
	it('resolves a public note for any viewer', async () => {
		const { resolver } = createHarness({ notes: { pub: makeNote('pub') }, viewer: { id: stranger } });
		await expect(resolver.resolve(localUrl('notes', 'pub'))).resolves.toMatchObject({ type: 'Note', id: `${config.url}/notes/pub` });
	});

	it('resolves a followers-only note for its author and followers but not for strangers', async () => {
		const note = makeNote('followers', { visibility: 'followers' });
		const asAuthor = createHarness({ notes: { followers: note }, viewer: { id: author } });
		await expect(asAuthor.resolver.resolve(localUrl('notes', 'followers'))).resolves.toMatchObject({ type: 'Note' });

		const asFollower = createHarness({ notes: { followers: note }, followings: [`${follower}>${author}`], viewer: { id: follower } });
		await expect(asFollower.resolver.resolve(localUrl('notes', 'followers'))).resolves.toMatchObject({ type: 'Note' });

		const asStranger = createHarness({ notes: { followers: note }, viewer: { id: stranger } });
		await expect(asStranger.resolver.resolve(localUrl('notes', 'followers'))).rejects.toBeInstanceOf(ApResolverInaccessibleError);
	});

	it('resolves a specified note for its author and recipients but not for others', async () => {
		const note = makeNote('specified', { visibility: 'specified', visibleUserIds: [recipient] });
		const asAuthor = createHarness({ notes: { specified: note }, viewer: { id: author } });
		await expect(asAuthor.resolver.resolve(localUrl('notes', 'specified'))).resolves.toMatchObject({ type: 'Note' });

		const asRecipient = createHarness({ notes: { specified: note }, viewer: { id: recipient } });
		await expect(asRecipient.resolver.resolve(localUrl('notes', 'specified'))).resolves.toMatchObject({ type: 'Note' });

		const asStranger = createHarness({ notes: { specified: note }, viewer: { id: stranger } });
		await expect(asStranger.resolver.resolve(localUrl('notes', 'specified'))).rejects.toBeInstanceOf(ApResolverInaccessibleError);
	});

	it('applies the visibility rules of a resolver to its forks', async () => {
		const note = makeNote('followers', { visibility: 'followers' });
		const { resolver } = createHarness({ notes: { followers: note }, viewer: { id: stranger } });
		await expect(resolver.fork().resolve(localUrl('notes', 'followers'))).rejects.toBeInstanceOf(ApResolverInaccessibleError);
		await expect(resolver.forkOptional().resolve(localUrl('notes', 'followers'))).rejects.toBeInstanceOf(ApResolverInaccessibleError);
	});

	it('applies the visibility rules to local-only notes without a separate bypass', async () => {
		const pub = makeNote('local-public', { localOnly: true });
		const asStranger = createHarness({ notes: { 'local-public': pub }, viewer: { id: stranger } });
		await expect(asStranger.resolver.resolve(localUrl('notes', 'local-public'))).resolves.toMatchObject({ type: 'Note' });

		const followers = makeNote('local-followers', { localOnly: true, visibility: 'followers' });
		const asNonFollower = createHarness({ notes: { 'local-followers': followers }, viewer: { id: stranger } });
		await expect(asNonFollower.resolver.resolve(localUrl('notes', 'local-followers'))).rejects.toBeInstanceOf(ApResolverInaccessibleError);
	});

	it('checks visibility for the Create activity of a local note', async () => {
		const note = makeNote('activity', { visibility: 'followers' });
		const asFollower = createHarness({ notes: { activity: note }, followings: [`${follower}>${author}`], viewer: { id: follower } });
		await expect(asFollower.resolver.resolve(localUrl('notes', 'activity', 'activity'))).resolves.toMatchObject({ type: 'Create' });

		const asStranger = createHarness({ notes: { activity: note }, viewer: { id: stranger } });
		await expect(asStranger.resolver.resolve(localUrl('notes', 'activity', 'activity'))).rejects.toBeInstanceOf(ApResolverInaccessibleError);
	});

	it('checks visibility for local questions', async () => {
		const note = makeNote('poll', { visibility: 'followers' });
		const asFollower = createHarness({ notes: { poll: note }, followings: [`${follower}>${author}`], viewer: { id: follower } });
		await expect(asFollower.resolver.resolve(localUrl('questions', 'poll'))).resolves.toMatchObject({ type: 'Question' });

		const asStranger = createHarness({ notes: { poll: note }, viewer: { id: stranger } });
		await expect(asStranger.resolver.resolve(localUrl('questions', 'poll'))).rejects.toBeInstanceOf(ApResolverInaccessibleError);
	});

	it('keeps non-public notes resolvable when no viewer is given', async () => {
		const notes = {
			followers: makeNote('followers', { visibility: 'followers' }),
			specified: makeNote('specified', { visibility: 'specified', visibleUserIds: [recipient] }),
		};
		const { resolver } = createHarness({ notes });
		await expect(resolver.resolve(localUrl('notes', 'followers'))).resolves.toMatchObject({ type: 'Note' });
		await expect(resolver.resolve(localUrl('notes', 'specified'))).resolves.toMatchObject({ type: 'Note' });
	});
});

describe('local ActivityPub resolution visibility for likes', () => {
	it('resolves a like of a public note for any viewer', async () => {
		const { resolver } = createHarness({
			notes: { pub: makeNote('pub') },
			reactions: { like: makeReaction('like', 'pub') },
			viewer: { id: stranger },
		});
		await expect(resolver.resolve(localUrl('likes', 'like'))).resolves.toMatchObject({ type: 'Like' });
	});

	it('resolves a like of a followers-only note for followers but not for strangers', async () => {
		const notes = { followers: makeNote('followers', { visibility: 'followers' }) };
		const reactions = { like: makeReaction('like', 'followers') };

		const asFollower = createHarness({ notes, reactions, followings: [`${follower}>${author}`], viewer: { id: follower } });
		await expect(asFollower.resolver.resolve(localUrl('likes', 'like'))).resolves.toMatchObject({ type: 'Like' });

		const asStranger = createHarness({ notes, reactions, viewer: { id: stranger } });
		await expect(asStranger.resolver.resolve(localUrl('likes', 'like'))).rejects.toBeInstanceOf(ApResolverInaccessibleError);
	});

	it('resolves a like of a specified note for recipients but not for others', async () => {
		const notes = { specified: makeNote('specified', { visibility: 'specified', visibleUserIds: [recipient] }) };
		const reactions = { like: makeReaction('like', 'specified') };

		const asRecipient = createHarness({ notes, reactions, viewer: { id: recipient } });
		await expect(asRecipient.resolver.resolve(localUrl('likes', 'like'))).resolves.toMatchObject({ type: 'Like' });

		const asStranger = createHarness({ notes, reactions, viewer: { id: stranger } });
		await expect(asStranger.resolver.resolve(localUrl('likes', 'like'))).rejects.toBeInstanceOf(ApResolverInaccessibleError);
	});

	it('resolves likes without reading their note when no viewer is given', async () => {
		const { resolver, notesRepository } = createHarness({
			notes: { followers: makeNote('followers', { visibility: 'followers' }) },
			reactions: { like: makeReaction('like', 'followers') },
		});
		await expect(resolver.resolve(localUrl('likes', 'like'))).resolves.toMatchObject({ type: 'Like' });
		expect(notesRepository.findOneByOrFail).not.toHaveBeenCalled();
	});
});

describe('remote ActivityPub resolution', () => {
	it('does not let the local viewer change signed remote fetching', async () => {
		const { resolver, instanceActor, apRequestService, httpRequestService, remoteObject } = createHarness({
			viewer: { id: stranger },
			signToActivityPubGet: true,
		});
		await expect(resolver.resolve(remoteObject.id)).resolves.toBe(remoteObject);
		expect(apRequestService.signedGet).toHaveBeenCalledWith(remoteObject.id, instanceActor);
		expect(httpRequestService.getJson).not.toHaveBeenCalled();
	});

	it('keeps unsigned remote fetching unsigned for a viewer', async () => {
		const { resolver, apRequestService, httpRequestService, remoteObject } = createHarness({ viewer: { id: stranger } });
		await expect(resolver.resolve(remoteObject.id)).resolves.toBe(remoteObject);
		expect(httpRequestService.getResponse).toHaveBeenCalledTimes(1);
		expect(httpRequestService.getJson).not.toHaveBeenCalled();
		expect(apRequestService.signedGet).not.toHaveBeenCalled();
	});
});

describe('ap/get endpoint', () => {
	it('gives the requesting user to the resolver', async () => {
		const resolve = jest.fn(async () => ({ type: 'Note' }));
		const createResolver = jest.fn(() => ({ resolve }));
		const endpoint = new ApGetEndpoint({ createResolver } as never);
		const me = { id: stranger } as CacheableLocalUser;

		await expect(endpoint.exec({ uri: localUrl('notes', 'pub') }, me, null)).resolves.toEqual({ type: 'Note' });
		expect(createResolver).toHaveBeenCalledWith(me);
	});

	it('maps an inaccessible local object to ACCESS_DENIED', async () => {
		const resolve = jest.fn(async () => { throw new ApResolverInaccessibleError(); });
		const endpoint = new ApGetEndpoint({ createResolver: jest.fn(() => ({ resolve })) } as never);

		await expect(endpoint.exec({ uri: localUrl('notes', 'hidden') }, { id: stranger } as CacheableLocalUser, null))
			.rejects.toMatchObject({ code: 'ACCESS_DENIED', id: apGetMeta.errors.inaccessible.id });
	});

	it('passes through other resolver errors', async () => {
		const error = new Error('resolution failed');
		const resolve = jest.fn(async () => { throw error; });
		const endpoint = new ApGetEndpoint({ createResolver: jest.fn(() => ({ resolve })) } as never);

		await expect(endpoint.exec({ uri: 'https://remote.test/notes/1' }, { id: stranger } as CacheableLocalUser, null)).rejects.toBe(error);
	});
});
