import { generateKeyPairSync } from 'node:crypto';
import { Response } from 'node-fetch';
import { LdSignatureService } from '@/core/remote/activitypub/LdSignatureService.js';
import { LdWorkLimit } from '@/core/remote/activitypub/LdWorkLimit.js';
import type { HttpRequestService } from '@/core/HttpRequestService.js';

const activitystreams = 'https://www.w3.org/ns/activitystreams';
const range = (length: number) => Array.from({ length }, (_, index) => index);
/** `size` blank nodes that differ only in how they are linked to each other. */
const ring = (size: number, name: string) => [
	{ type: 'Object', tag: { '@id': `_:${name}` }, attachment: range(size).map(index => ({ '@id': `_:${name}${index}` })) },
	{ '@id': `_:${name}`, type: 'Object', next: { '@id': `_:${name}0` } },
	...range(size).map(index => ({ '@id': `_:${name}${index}`, type: 'Object', next: { '@id': `_:${name}${(index + 1) % size}` } })),
];
const nested = (depth: number) => range(depth).reduce<object>(tag => ({ tag }), { type: 'Object' });
const part = 'x'.repeat(200);

describe('The work on a received document', () => {
	const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
	const contexts: Record<string, unknown> = {
		'https://contexts.example/vocabulary': [{ '@vocab': 'https://contexts.example/' }, ...range(900).map(() => ({ '@vocab': part }))],
		'https://contexts.example/prefixes': Object.fromEntries(range(900).map(index => [`p${index}`, index ? `p${index - 1}:${part}/` : 'https://contexts.example/'])),
		'https://contexts.example/names': Object.fromEntries(range(400).flatMap(index => [[`n${index}`, index ? `n${index - 1}:${part}` : 'https://contexts.example/n'], [`n${index}:${part}`, { '@type': '@id' }]])),
		...Object.fromEntries(range(4).map(index => [`https://contexts.example/nested${index}`, range(9).map(() => `https://contexts.example/nested${index + 1}`)])),
		'https://contexts.example/paths': { '@vocab': 'https://contexts.example/', ...Object.fromEntries(range(20_000).map(index => [`a/${index}`, `https://contexts.example/a/${index}`])) },
		'https://contexts.example/typed': { Typed: { '@id': 'https://contexts.example/Typed', '@context': { inner: 'https://contexts.example/inner' } }, ...Object.fromEntries(range(20_000).map(index => [`t${index}`, 'https://contexts.example/t'])) },
		'https://contexts.example/large': { Typed: { '@id': 'https://contexts.example/Typed', '@context': Object.fromEntries(range(20_000).map(index => [`t${index}`, 'https://contexts.example/t'])) } },
		'https://contexts.example/nested4': Object.fromEntries(range(400).map(index => [`t${index}`, 'https://contexts.example/t'])),
	};
	const service = new LdSignatureService({ getResponse: async ({ url }: { url: string }) => new Response(JSON.stringify(url.includes('/filled') ? { '@context': {}, filling: range(100_000) } : { '@context': contexts[url] })) } as unknown as HttpRequestService);
	const actor = 'https://signer.example/users/alice';
	const verify = async (context: unknown, fields: object, signed: object = {}) => {
		const activity = {
			'@context': context, type: 'Create', id: 'https://signer.example/activities/1', actor,
			object: { type: 'Note', id: 'https://signer.example/notes/1', attributedTo: actor, ...fields },
			signature: { type: 'RsaSignature2017', creator: `${actor}#key`, created: '2026-01-01T00:00:00Z', signatureValue: 'AAAA', ...signed },
		};
		const limit = new LdWorkLimit({ values: 5000, contextString: 256, derivedCharacters: 256, appliedTerms: 500_000, copiedTerms: 4_000_000, idCharacters: 128 * 1024 * 1024, pathSegments: 15_000, fetchedCharacters: 2 * 1024 * 1024, quadCharacters: 8 * 1024 * 1024, canonicalizationSteps: 12_000, totalMs: 5000 }, new AbortController().signal);
		const start = performance.now();
		const result = await (async () => {
			limit.addDocument(activity);
			const { signature, ...unsigned } = activity;
			const ld = service.use(limit);
			return ld.verifyRsaSignature2017({ ...await ld.compact(unsigned as Parameters<typeof ld.compact>[0]), signature }, publicKey);
		})().catch(() => 'stopped');
		return { result, reason: limit.exceeded?.message, inTime: performance.now() - start < 3000 };
	};
	const properties = (name: (index: number) => string) => ({ attachment: range(1000).map(index => ({ [name(index)]: 1 })) });
	const terms = (count: number, context: unknown) => Object.fromEntries(range(count).map(index => [`q${index}`, { '@id': `https://contexts.example/q${index}`, '@context': context }]));
	/** Every node has another path of properties, so jsonld applies the contexts of its terms anew. */
	const tree = (size: number, width: number) => {
		const top = {};
		const nodes: Record<string, object>[] = [top];
		for (let index = 0; index < size; index++) nodes.push(nodes[Math.floor(index / width)][`q${index % width}`] = {});
		return top;
	};

	it.each<[string, unknown, object, string]>([
		['many interchangeable blank nodes', activitystreams, { attachment: [...ring(16, 'a'), ...ring(16, 'b')] }, 'more than 12000 steps of canonicalization'],
		['deeply nested blank nodes', activitystreams, { attachment: [nested(600)] }, 'more than 12000 steps of canonicalization'],
		['a long list of equal values', [activitystreams, { list: { '@id': 'https://contexts.example/list', '@container': '@list' } }], { list: range(4900).map(() => 'a') }, 'more than 12000 steps of canonicalization'],
		['a vocabulary made of many parts', [activitystreams, 'https://contexts.example/vocabulary'], properties(index => `k${index}`), 'more than 256 characters of derived IRIs'],
		['prefixes made of each other', [activitystreams, 'https://contexts.example/prefixes'], properties(index => `p899:${index}`), 'more than 256 characters of derived IRIs'],
		['terms named after each other', [activitystreams, 'https://contexts.example/names'], properties(() => 'n399'), 'more than 256 characters of derived IRIs'],
		['contexts that name each other many times', [activitystreams, 'https://contexts.example/nested0'], {}, 'more than 500000 terms of applied contexts'],
		['a built-in context at every node', [activitystreams, terms(4, activitystreams)], tree(4000, 4), 'more than 500000 terms of applied contexts'],
		['a long id with many properties', [activitystreams, { x: 'https://contexts.example/' }], { attachment: [{ '@id': `https://contexts.example/${'x'.repeat(300_000)}`, ...Object.fromEntries(range(1000).map(index => [`x:${index}`, index])) }] }, 'too many values for the length of its ids'],
		['a relative id of many segments', activitystreams, { url: 'a/'.repeat(100_000) }, 'more than 15000 path segments'],
		['contexts with much around them', activitystreams, { attachment: range(100).map(index => ({ '@context': `https://contexts.example/filled${index}`, type: 'Object' })) }, 'more than 2097152 characters of fetched contexts'],
		['many terms in the form of a path', [activitystreams, 'https://contexts.example/paths'], {}, 'more than 500000 terms of applied contexts'],
		['many objects below a type with a context', [activitystreams, 'https://contexts.example/typed'], { type: 'Typed', attachment: range(2000).map(() => ({ name: 'a' })) }, 'too many objects for the terms of its contexts'],
		['small contexts beside a term with a large one', [activitystreams, 'https://contexts.example/large'], { attachment: range(1000).map(index => ({ '@context': { [`k${index}`]: 'https://contexts.example/k' }, name: 'a' })) }, 'too many objects for the terms of its contexts'],
		['the same for few objects', [activitystreams, 'https://contexts.example/large'], { attachment: range(30).map(index => ({ '@context': { [`k${index}`]: 'https://contexts.example/k' }, name: 'a' })) }, 'more than 500000 terms of applied contexts'],
		['a long key of a language map', activitystreams, { contentMap: { [`A ${'B'.repeat(100_000)}`]: range(2000).map(() => 'a') } }, 'a key longer than 256'],
		['a long key of an id map', [activitystreams, { map: { '@id': 'https://contexts.example/map', '@container': '@id' } }], { map: { [`//a b/${'c'.repeat(200_000)}`]: range(2000).map(() => ({})) } }, 'a key longer than 256'],
		['a long id that looks like text', activitystreams, { id: `https://signer.example/<${'x'.repeat(500_000)}`, attachment: range(2000) }, 'too many values for the length of its ids'],
	])('ends in time with %s', async (_, context, fields, reason) => {
		expect(await verify(context, fields)).toEqual({ result: 'stopped', reason: `JSON-LD document with ${reason}`, inTime: true });
	});
	it('ends in time with a long graph name in the signature', async () => {
		const graph = { '@id': `https://signer.example/${'x'.repeat(20_000)}`, '@graph': [{ 'https://contexts.example/value': range(1500) }] };
		expect(await verify(activitystreams, {}, { 'https://contexts.example/graph': graph })).toEqual({ result: 'stopped', reason: 'JSON-LD document with more than 8388608 characters of quads', inTime: true });
	});
});
