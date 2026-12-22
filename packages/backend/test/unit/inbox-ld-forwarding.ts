import { generateKeyPairSync } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { jest } from '@jest/globals';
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
import type { IObject } from '@/core/remote/activitypub/type.js';

describe('Forwarded LD-signed activities use only the verified meaning', () => {
	const keys = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
	const actor = 'https://signer.example/users/alice';
	const user = { id: 'remote-user', uri: actor, host: 'signer.example' };
	const perform = jest.fn().mockImplementation(async () => {});
	const logger = { debug: jest.fn(), createSubLogger: () => logger };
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
		{ provide: HttpRequestService, useValue: { getResponse: async () => { throw new Error('Context unavailable'); } } },
		{ provide: QueueLoggerService, useValue: { logger } }, { provide: ApRequestService, useValue: {} },
		{ provide: InstanceChart, useValue: { requestReceived: () => {} } }, { provide: ApRequestChart, useValue: { inbox: () => {} } }, { provide: FederationChart, useValue: { inbox: () => {} } },
	] }).compile();
	afterAll(async () => { await (await module).close(); });
	beforeEach(() => perform.mockClear());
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
		const read = async ({ to, cc }: IObject) => {
			const { visibility, visibleUsers } = await audience.parseAudience(user as unknown as CacheableRemoteUser, to, cc);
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
		it.each(['attachment', 'oneOf', 'anyOf'])('keeps %s with no or several elements', async property => {
			for (const count of [0, 2]) {
				perform.mockClear();
				expect((await forwarded({ type: 'Create', object: { ...note, [property]: items(count) } })).object[property]).toEqual(items(count));
			}
		});
		it('rejects a note with one attachment', async () => {
			expect(await process(await sign({ type: 'Create', object: { ...note, attachment: items(1) } }))).toBe('skip: invalid compacted LD-signature activity');
		});
		it.each(['oneOf', 'anyOf'])('replaces %s with one element by the element', async property => {
			expect((await forwarded({ type: 'Create', object: { ...note, [property]: items(1) } })).object[property]).toEqual(items(1)[0]);
		});
	});
});
