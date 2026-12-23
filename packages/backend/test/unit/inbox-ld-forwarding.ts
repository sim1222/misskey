import { generateKeyPairSync } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { jest } from '@jest/globals';
import { Response } from 'node-fetch';
import { DI } from '@/di-symbols.js';
import { InboxProcessorService } from '@/queue/processors/InboxProcessorService.js';
import { QueueLoggerService } from '@/queue/QueueLoggerService.js';
import { UtilityService } from '@/core/UtilityService.js';
import { MetaService } from '@/core/MetaService.js';
import { HttpRequestService } from '@/core/HttpRequestService.js';
import { FederatedInstanceService } from '@/core/FederatedInstanceService.js';
import { FetchInstanceMetadataService } from '@/core/FetchInstanceMetadataService.js';
import { ApRequestService } from '@/core/remote/activitypub/ApRequestService.js';
import { ApPersonService } from '@/core/remote/activitypub/models/ApPersonService.js';
import { ApDbResolverService } from '@/core/remote/activitypub/ApDbResolverService.js';
import { LdSignatureService } from '@/core/remote/activitypub/LdSignatureService.js';
import { ApInboxService } from '@/core/remote/activitypub/ApInboxService.js';
import { ApAudienceService } from '@/core/remote/activitypub/ApAudienceService.js';
import InstanceChart from '@/core/chart/charts/instance.js';
import ApRequestChart from '@/core/chart/charts/ap-request.js';
import FederationChart from '@/core/chart/charts/federation.js';
import { validateActivity } from '@/core/remote/activitypub/validate-activity.js';
import type { CacheableRemoteUser } from '@/models/entities/User.js';
import type { Resolver } from '@/core/remote/activitypub/ApResolverService.js';
import type { IObject } from '@/core/remote/activitypub/type.js';

describe('Forwarded LD-signed activities use only the verified meaning', () => {
	const keys = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
	const actor = 'https://signer.example/users/alice';
	const user = { id: 'remote-user', uri: actor, host: 'signer.example' };
	const perform = jest.fn().mockImplementation(async () => {});
	/** What the contexts wait for before they arrive. */
	let loading = Promise.resolve();
	const contexts: Record<string, object> = { 'https://signer.example/context': { signer: 'https://signer.example/ns#', mood: 'signer:mood' } };
	const logger = { debug: jest.fn(), warn: jest.fn(), createSubLogger: () => logger };
	const module = Test.createTestingModule({ providers: [InboxProcessorService, LdSignatureService,
		{ provide: DI.config, useValue: { url: 'https://local.example' } },
		{ provide: DI.instancesRepository, useValue: { update: async () => {} } }, { provide: DI.driveFilesRepository, useValue: {} },
		{ provide: UtilityService, useValue: { toPuny: (value: string) => value, extractDbHost: (value: string) => new URL(value).hostname } },
		{ provide: MetaService, useValue: { fetch: async () => ({ blockedHosts: [] }) } },
		{ provide: ApInboxService, useValue: { performActivity: perform } },
		{ provide: FederatedInstanceService, useValue: { registerOrFetchInstanceDoc: async () => ({ id: 'instance' }) } },
		{ provide: FetchInstanceMetadataService, useValue: { fetchInstanceMetadata: async () => {} } },
		{ provide: ApDbResolverService, useValue: { getAuthUserFromKeyId: async () => ({ user, key: { keyPem: keys.publicKey } }) } },
		{ provide: ApPersonService, useValue: { resolvePerson: async () => user } },
		{ provide: HttpRequestService, useValue: { getResponse: async ({ url, signal }: { url: string; signal?: AbortSignal }) => {
			await Promise.race([loading, new Promise((_, reject) => { signal?.addEventListener('abort', () => reject(signal.reason)); })]);
			if (!(url in contexts)) throw new Error('Context unavailable');
			return new Response(JSON.stringify({ '@context': contexts[url] }));
		} } },
		{ provide: QueueLoggerService, useValue: { logger } }, { provide: ApRequestService, useValue: {} },
		{ provide: InstanceChart, useValue: { requestReceived: () => {} } }, { provide: ApRequestChart, useValue: { inbox: () => {} } }, { provide: FederationChart, useValue: { inbox: () => {} } },
	] }).compile();
	afterAll(async () => { await (await module).close(); });
	beforeEach(() => { perform.mockClear(); logger.warn.mockClear(); loading = Promise.resolve(); });
	const sign = async (activity: object) => (await module).get(LdSignatureService).use().signRsaSignature2017({
		'@context': 'https://www.w3.org/ns/activitystreams', id: 'https://signer.example/activities/1', actor, ...activity,
	}, keys.privateKey, `${actor}#key`);
	const note = { type: 'Note', id: 'https://signer.example/notes/1', attributedTo: actor, content: 'original' };
	const signed = () => sign({ type: 'Create', object: note });
	async function process(activity: unknown) {
		if (!validateActivity(activity)) throw new Error('Test activity must pass the inbox wire schema');
		return (await module).get(InboxProcessorService).process({ data: { activity, signature: {
			keyId: `${actor}#key`, algorithm: 'RSA-SHA256', signingString: 'a different HTTP transport',
			params: { keyId: `${actor}#key`, algorithm: 'rsa-sha256', headers: ['date'], signature: Buffer.alloc(256).toString('base64') },
		} } });
	}
	const forwarded = async (activity: object) => {
		expect(await process(await sign(activity))).toBe('ok');
		return perform.mock.calls[0][1] as IObject & { object: IObject & Record<string, unknown> };
	};
	it('preserves valid forwarded activities', async () => {
		expect(await process(await signed())).toBe('ok');
		expect(perform).toHaveBeenCalledWith(user, expect.objectContaining({ actor, object: expect.objectContaining({ content: 'original' }) }));
	});
	it('never passes unsigned shadow fields to the activity handlers', async () => {
		const activity = await signed();
		activity['@context'] = ['https://www.w3.org/ns/activitystreams', { content: null, signedContent: 'https://www.w3.org/ns/activitystreams#content' }];
		activity.object = { ...activity.object, content: 'forged', signedContent: 'original' };
		expect(await process(activity)).toBe('ok');
		expect(JSON.stringify(perform.mock.calls)).not.toContain('forged');
		expect(perform).toHaveBeenCalledWith(user, expect.objectContaining({ object: expect.objectContaining({ content: 'original' }) }));
	});
	it('rejects a modified signature timestamp', async () => {
		const activity = await signed(); activity.signature.created = '2000-01-01T00:00:00Z';
		expect(await process(activity)).toContain('LD-Signatureの検証に失敗'); expect(perform).not.toHaveBeenCalled();
	});
	it('rejects context fetching errors without processing the original unnormalized input', async () => {
		const activity = await signed(); activity['@context'] = 'https://unavailable.example/context';
		expect(await process(activity)).toBe('skip: failed to compact LD-signature activity'); expect(perform).not.toHaveBeenCalled();
	});
	it('rejects a compacted object which has lost its ActivityPub type', async () => {
		const activity = await signed(); activity['@context'] = ['https://www.w3.org/ns/activitystreams', { type: 'https://untrusted.example/type' }];
		expect(await process(activity)).toBe('skip: invalid compacted LD-signature activity'); expect(perform).not.toHaveBeenCalled();
	});

	describe('audience', () => {
		const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
		const followers = `${actor}/followers`;
		const bob = 'https://local.example/users/bob';
		const carol = 'https://local.example/users/carol';
		const audience = new ApAudienceService({
			resolvePerson: async (uri: string) => {
				if (uri !== bob && uri !== carol) throw new Error(`Unknown person ${uri}`);
				return { uri };
			},
		} as unknown as ApPersonService);
		const resolver = { fork: () => resolver } as unknown as Resolver;
		const read = async ({ to, cc }: IObject) => {
			const { visibility, visibleUsers } = await audience.parseAudience(user as unknown as CacheableRemoteUser, to, cc, resolver);
			return { visibility, visibleUsers: visibleUsers.map(({ uri }) => uri) };
		};
		const cases: { name: string; to: string[]; cc: string[]; expected: object }[] = [
			{ name: 'public', to: [PUBLIC], cc: [], expected: { visibility: 'public', visibleUsers: [] } },
			{ name: 'public, mentioning a user', to: [PUBLIC], cc: [followers, bob], expected: { visibility: 'public', visibleUsers: [] } },
			{ name: 'public, addressed to a user as well', to: [bob, PUBLIC], cc: [followers], expected: { visibility: 'public', visibleUsers: [] } },
			{ name: 'home', to: [followers], cc: [PUBLIC], expected: { visibility: 'home', visibleUsers: [] } },
			{ name: 'home, mentioning a user', to: [followers], cc: [PUBLIC, bob], expected: { visibility: 'home', visibleUsers: [] } },
			{ name: 'home, addressed to a user only', to: [bob], cc: [PUBLIC], expected: { visibility: 'home', visibleUsers: [] } },
			{ name: 'followers', to: [followers], cc: [], expected: { visibility: 'followers', visibleUsers: [] } },
			{ name: 'followers, mentioning a user', to: [followers], cc: [bob], expected: { visibility: 'followers', visibleUsers: [] } },
			{ name: 'followers in cc', to: [], cc: [followers], expected: { visibility: 'followers', visibleUsers: [] } },
			{ name: 'followers in cc, addressed to a user', to: [bob], cc: [followers], expected: { visibility: 'followers', visibleUsers: [] } },
			{ name: 'followers and public in cc, addressed to a user', to: [bob], cc: [followers, PUBLIC], expected: { visibility: 'home', visibleUsers: [] } },
			{ name: 'followers of another actor in cc', to: [bob], cc: ['https://signer.example/users/dave/followers'], expected: { visibility: 'specified', visibleUsers: [bob] } },
			{ name: 'one user', to: [bob], cc: [], expected: { visibility: 'specified', visibleUsers: [bob] } },
			{ name: 'two users', to: [bob, carol], cc: [], expected: { visibility: 'specified', visibleUsers: [bob, carol] } },
			{ name: 'nobody', to: [], cc: [], expected: { visibility: 'specified', visibleUsers: [] } },
		];
		it.each(cases)('of a forwarded note: $name', async ({ to, cc, expected }) => {
			expect(await read({ type: 'Note', to, cc })).toEqual(expected);
			const activity = await forwarded({ type: 'Create', to, cc, object: { ...note, to, cc } });
			expect(await read(activity)).toEqual(expected);
			expect(await read(activity.object)).toEqual(expected);
		});
		it.each(cases)('of a forwarded renote: $name', async ({ to, cc, expected }) => {
			expect(await read(await forwarded({ type: 'Announce', to, cc, object: 'https://local.example/notes/1' }))).toEqual(expected);
		});
		it('names the public collection by its compact IRI', async () => {
			expect(await forwarded({ type: 'Create', to: [PUBLIC], cc: [PUBLIC, bob], object: note })).toMatchObject({ to: 'as:Public', cc: ['as:Public', bob] });
		});
		it.each([
			[PUBLIC, 'public'], ['as#Public', 'public'], ['Public', 'public'], ['as:Public', 'public'],
			['https://other.example/ns#Public', 'specified'], ['as:Followers', 'specified'], ['as:public', 'specified'],
		])('reads the recipient %s as %s', async (recipient, visibility) => {
			expect(await read({ type: 'Note', to: [recipient] })).toEqual({ visibility, visibleUsers: [] });
		});
	});

	describe('arrays', () => {
		const items = (count: number) => Array.from({ length: count }, (_, index) => ({ type: 'Note', name: `item ${index}` }));
		it.each(['attachment', 'oneOf', 'anyOf'].flatMap(property => [0, 1, 2].map(count => ({ property, count }))))('keeps $property with $count elements', async ({ property, count }) => {
			expect((await forwarded({ type: 'Create', object: { ...note, [property]: items(count) } })).object[property]).toEqual(items(count));
		});
	});

	describe('an ordinary post', () => {
		const range = (length: number) => Array.from({ length }, (_, index) => index + 1);
		const mentioned = (count: number) => range(count).map(index => `https://peer${index}.example/users/member`);
		const mentions = (count: number) => ({
			cc: mentioned(count),
			tag: mentioned(count).map((href, index) => ({ type: 'Mention', href, name: `@member@peer${index + 1}.example` })),
		});
		const image = { type: 'Document', mediaType: 'image/png', url: 'https://signer.example/files/1.png', name: 'image' };
		const emoji = { type: 'Emoji', id: 'https://signer.example/emojis/wave', name: ':wave:', icon: { type: 'Image', mediaType: 'image/png', url: 'https://signer.example/files/wave.png' } };
		const mastodon = ['https://www.w3.org/ns/activitystreams', { toot: 'http://joinmastodon.org/ns#', Emoji: 'toot:Emoji' }];
		it.each<[string, object]>([
			['mentioning 20 users', mentions(20)],
			['mentioning 100 users', mentions(100)],
			['mentioning 500 users', mentions(500)],
			['with a poll of 20 choices', { type: 'Question', endTime: '2030-01-01T00:00:00Z', oneOf: range(20).map(index => ({ type: 'Note', name: `choice ${index}`, replies: { type: 'Collection', totalItems: index } })) }],
			['with 16 equal attachments', { attachment: range(16).map(() => image) }],
			['with 30 custom emojis', { tag: range(30).map(index => ({ ...emoji, id: `${emoji.id}${index}`, name: `:wave${index}:` })) }],
		])('%s is accepted as it was signed', async (_, fields) => {
			const { object } = await forwarded({ '@context': mastodon, type: 'Create', object: { ...note, ...fields } });
			expect(object).toMatchObject({ content: 'original', ...fields });
		});
		it('whose context has to be fetched is accepted', async () => {
			const context = ['https://www.w3.org/ns/activitystreams', 'https://signer.example/context'];
			const { object } = await forwarded({ '@context': context, type: 'Create', object: { ...note, mood: 'fine' } });
			expect(object).toMatchObject({ content: 'original', 'https://signer.example/ns#mood': 'fine' });
		});
		it('mentioning 800 users is accepted when a term of its context has a context of its own', async () => {
			const context = ['https://www.w3.org/ns/activitystreams', { Proof: { '@id': 'https://signer.example/ns#Proof', '@context': { value: 'https://signer.example/ns#value' } } }];
			const { object } = await forwarded({ '@context': context, type: 'Create', object: { ...note, ...mentions(800) } });
			expect(object).toMatchObject(mentions(800));
		});
	});

	describe('the work on a post', () => {
		const fetched = { '@context': ['https://www.w3.org/ns/activitystreams', 'https://signer.example/context'], type: 'Create', object: note };

		it('is limited to 5,000 values', async () => {
			const to = Array.from({ length: 5000 }, (_, index) => `https://peer.example/users/${index}`);
			expect(await process({ ...await signed(), object: { ...note, to } })).toBe('skip: failed to compact LD-signature activity');
			expect(perform).not.toHaveBeenCalled();
			expect(logger.warn).toHaveBeenCalledWith('JSON-LD document with more than 5000 values activity=https://signer.example/activities/1');
		});
		it('is left for a retry when a context takes too long', async () => {
			const activity = await sign(fetched);
			loading = new Promise(() => {});
			await expect(process(activity)).rejects.toMatchObject({ name: 'TimeoutError' });
			loading = Promise.resolve();
			expect(await process(activity)).toBe('ok');
		}, 20_000);
		it('is not limited in number while it is short', async () => {
			const activity = await signed();
			expect(await Promise.all(Array.from({ length: 40 }, () => process(activity)))).toEqual(Array.from({ length: 40 }, () => 'ok'));
		});
		it('takes long for eight posts at a time, and another one is left for a retry', async () => {
			const activity = await sign(fetched);
			let arrive = () => {};
			loading = new Promise(resolve => { arrive = resolve; });
			const running = Array.from({ length: 8 }, () => process(activity));
			await expect(process(activity)).rejects.toThrow('8 long tasks are already running');
			expect(await process(await signed())).toBe('ok');
			arrive();
			expect(await Promise.all(running)).toEqual(Array.from({ length: 8 }, () => 'ok'));
			expect(await process(activity)).toBe('ok');
			expect(logger.warn).not.toHaveBeenCalled();
		});
	});
});
