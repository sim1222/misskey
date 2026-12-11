import { generateKeyPairSync } from 'node:crypto';
import { Response } from 'node-fetch';
import { Test } from '@nestjs/testing';
import { jest } from '@jest/globals';
import { DI } from '@/di-symbols.js';
import { ApRequestService } from '@/core/remote/activitypub/ApRequestService.js';
import { isActivityStreamsContentType, validateActivityPubFetch } from '@/core/remote/activitypub/ApFetchValidation.js';
import { UserKeypairStoreService } from '@/core/UserKeypairStoreService.js';
import { HttpRequestService } from '@/core/HttpRequestService.js';

const AS = 'https://www.w3.org/ns/activitystreams';
const requestedUrl = 'https://peer.example/users/alice';
const person = { '@context': AS, id: requestedUrl, type: 'Person' };

const reply = (url: string, body: unknown = person, contentType: string | null = 'application/activity+json') => {
	const response = new Response(JSON.stringify(body), { headers: contentType == null ? {} : { 'content-type': contentType } });
	Object.defineProperty(response, 'url', { value: url });
	return response;
};

const fetchArgs = (overrides: Partial<{ requestedUrl: string; responseUrl: string; contentType: string | null; object: unknown }> = {}) => ({
	requestedUrl,
	responseUrl: requestedUrl,
	contentType: 'application/activity+json',
	object: person,
	...overrides,
});

describe('ActivityPub fetch validation', () => {
	it.each([
		'application/activity+json',
		'application/activity+json; charset=utf-8',
		'APPLICATION/ACTIVITY+JSON',
		'application/ld+json',
		'application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
	])('accepts the Activity Streams media type %s', contentType => {
		expect(isActivityStreamsContentType(contentType)).toBe(true);
	});

	it.each(['text/plain', 'application/json', 'application/ld+jsonx', '', null])('rejects the media type %s', contentType => {
		expect(isActivityStreamsContentType(contentType)).toBe(false);
	});

	it('accepts a response from the requested origin with a matching object id', () => {
		expect(() => validateActivityPubFetch(fetchArgs())).not.toThrow();
	});

	it('accepts an object without an id', () => {
		expect(() => validateActivityPubFetch(fetchArgs({ object: { type: 'Person' } }))).not.toThrow();
	});

	it('accepts a non-object body without an id', () => {
		expect(() => validateActivityPubFetch(fetchArgs({ object: null }))).not.toThrow();
	});

	it('rejects a final URL on another origin', () => {
		expect(() => validateActivityPubFetch(fetchArgs({ responseUrl: 'https://attacker.example/users/alice' })))
			.toThrow('ActivityPub response was not fetched from the requested origin');
	});

	it('rejects a missing final URL', () => {
		expect(() => validateActivityPubFetch(fetchArgs({ responseUrl: '' })))
			.toThrow('ActivityPub response was not fetched from the requested origin');
	});

	it('rejects a non Activity Streams media type', () => {
		expect(() => validateActivityPubFetch(fetchArgs({ contentType: 'text/plain' })))
			.toThrow('ActivityPub response is not an Activity Streams document');
	});

	it('rejects an object id on another origin', () => {
		expect(() => validateActivityPubFetch(fetchArgs({ object: { ...person, id: 'https://attacker.example/users/alice' } })))
			.toThrow('ActivityPub object id is not on the requested origin');
	});

	it('rejects a non-string object id', () => {
		expect(() => validateActivityPubFetch(fetchArgs({ object: { ...person, id: 1 } })))
			.toThrow('ActivityPub object id is not on the requested origin');
	});

	it('rejects an object id that is not an absolute URL', () => {
		expect(() => validateActivityPubFetch(fetchArgs({ object: { ...person, id: '/users/alice' } }))).toThrow();
	});
});

describe('signedGet validates the fetched document', () => {
	const keys = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
	const send = jest.fn<HttpRequestService['getResponse']>();
	const module = Test.createTestingModule({ providers: [ApRequestService,
		{ provide: DI.config, useValue: { url: 'https://local.example', userAgent: 'Misskey fixture' } },
		{ provide: HttpRequestService, useValue: { getResponse: send } },
		{ provide: UserKeypairStoreService, useValue: { getUserKeypair: async () => ({ privateKey: keys.privateKey, publicKey: keys.publicKey }) } },
	] }).compile();
	afterAll(async () => { await (await module).close(); });
	beforeEach(() => send.mockReset());

	it('returns a valid Activity Streams response', async () => {
		send.mockResolvedValueOnce(reply(requestedUrl));
		await expect((await module).get(ApRequestService).signedGet(requestedUrl, { id: 'local' })).resolves.toEqual(person);
	});

	it('rejects a redirect to another origin', async () => {
		send.mockResolvedValueOnce(reply('https://attacker.example/users/alice'));
		await expect((await module).get(ApRequestService).signedGet(requestedUrl, { id: 'local' }))
			.rejects.toThrow('ActivityPub response was not fetched from the requested origin');
	});

	it('rejects a non Activity Streams media type', async () => {
		send.mockResolvedValueOnce(reply(requestedUrl, person, 'text/plain'));
		await expect((await module).get(ApRequestService).signedGet(requestedUrl, { id: 'local' }))
			.rejects.toThrow('ActivityPub response is not an Activity Streams document');
	});

	it('rejects a document whose id is on another origin', async () => {
		send.mockResolvedValueOnce(reply(requestedUrl, { ...person, id: 'https://attacker.example/users/alice' }));
		await expect((await module).get(ApRequestService).signedGet(requestedUrl, { id: 'local' }))
			.rejects.toThrow('ActivityPub object id is not on the requested origin');
	});
});
