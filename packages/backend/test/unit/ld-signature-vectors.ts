import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LdSignatureService } from '@/core/remote/activitypub/LdSignatureService.js';
import { LdWorkLimit } from '@/core/remote/activitypub/LdWorkLimit.js';
import { ACTIVITY_CONTEXT } from '@/core/remote/activitypub/misc/contexts.js';
import type { HttpRequestService } from '@/core/HttpRequestService.js';

// Fixed LD-signature (RsaSignature2017) vectors. Signing and verification run the
// same canonicalizer, so a jsonld or rdf-canonize update that changes canonical
// N-Quads breaks both sides alike and a sign-then-verify test still passes. These
// vectors pin the canonical form, the verify data and a signature made with a fixed
// key, so such a change fails here and peers' signatures stay verifiable.
// Inputs live here; outputs are recorded from the real code into
// ld-signature-vectors.golden.json:
//   LD_VECTORS_OUTPUT=<absolute path> writes the golden file instead of comparing.
//   LD_VECTORS_REFERENCE=<commit> overrides the recorded reference (default: git HEAD).

type Document = Record<string, any>;
type Options = { type: string; creator: string; domain?: string; created: string; nonce: string };
type Canonical = { nquads: string } | { error: string };
type Vector = { verifyData: string; signatureValue: string };
type Golden = {
	reference: string;
	dependencies: Record<string, string>;
	normalize: Record<string, Canonical>;
	signatures: Record<string, Vector>;
};

// A key generated only for these vectors, kept as a JWK so the source holds no PEM block.
const privateKeyJwk = {
	kty: 'RSA',
	n: 'jx__Em8FdaZT5q-0doXnG_qCi85AnjEMxg75g4O_k1eGi1_8USccn4DINHHtZkNTQ-T_6rERdxX1AmZWM-gsyrSIcECD9wNQYcsLrtSJXwXfaVjG4aZcu3RrmxU5x55regIf-hbPzX-Zg31TGdlCuiL9G78RuNFlbV_xpNptSCZmv13RUfwi-NM9Fth9w_Dec1LOdOCzN5m59DGz9sPfca8XcpqWc58sCTKvP1xvFKzB75Zk03P6UB202yMVJ-S9KBNY2FSXl_z3dvuQ6vXlzD8309-qJtB2wRq2PxIz_0GKCaHm846ostdpVJbJVDTS_ltbFIynspKU7uXibX_b1Q',
	e: 'AQAB',
	d: 'Ld3wpe0rYD059RtI55TY8Bfzfy9NeQS6FbzVzIZLvkHV7dOIbk9s9lbUki4SiOu5gvAf7YvqT3IbbzXxmTfmJt39PZAHWoFW4Mgryc716RxeMQoQzl68qBxSocQHHMhRpCuLKN_nn3EtdryShZ2hKzqsR5iPat28NfWB4LVZQT4GjDfAkQmHKaaUZJFZWFVmVjcnDKf6a5-ro3fm8BSALLdXNtWdle4_ec-qbr_W5lGdOOT_70PqTM-is6u8ZQqRJHPuBQAoD3qLy_gd5WSR0zCpycXba2rPQ-mTIpj6SYXTdCnUO2YBvM2j-uRM1LWrU1lFYeQpX-rG4BPBNKu53w',
	p: 'wclnFm3OAq6LM2m96jg36Hul2CnsYdE6I1ml2rja0ZtxHX_Aubu-rMXKa5kVzaE7-hTDXwoLHTTQh-iA85K7ISuG65uubFQ9M6JycRKda2YjuwtxsfrOfblXvBrk6F0vozpdcqSWZDFpeDBhFVmxfcStq19zGnZaglHSpOxTodc',
	q: 'vRLlmdsE25Wkp9O1qIuV32RaZYBu8dlQliUZMyRn1DkKQMoDhnZKMgVO_lHCjf7NuLQm5CqLuTgqdgkZNHjnGpAuXtSQmxp4OvWfsasbQY7ql2ePxfliRqplSRymGi6lAt__3jKm2v5cw6CSLCArx1nWiPmNhuucdTycEJCGkjM',
	dp: 'renSWo6xFDcRNlLv3gQWKM7PR_BX9HGRe6g48NJ1jyexnIfKruWPef8Iawg4SRMqgIWh0OlykAOWImLHV9GXn20w6MIPB6mSQ4TGsDPEk15XMsZSgyhTqQFte6OnS-JVnmgC9aBAWCsAPJ0ug7q7T-Py-Jnw8w7Eq7BDGz_8zoE',
	dq: 'e-Mr6pomHrN4xjbkauG7fDrHOIblKzcXpKn-TxJlrhsJ6tXzZWGQ0CHGVsG_10bECWiRqyNtlhmFSP5BM66czzz2BVEGx3qamRdkYggZveUlNbu36yKzEFaKM1PASpuRp8aaYz-RMSFGKzDFVoBl7yOgfPP3lhY_2Fm0cO4iHx0',
	qi: 'R8nT1YIy-BQlVYaVCmnuiUVUdBGsbb5eXfioFVD79PYHmcn-KJy01M_9uSJN_-j26oqnPfQuDCmi8De-5ONzhFsXZFrZQjsES_KExKIxJfkV78qxmd2SpObISID5ToxocFQnsd0LDfsACxmtG63AebtxSVYMYvBGYGSzv9eFiYs',
};
const privateKeyPem = createPrivateKey({ key: privateKeyJwk, format: 'jwk' }).export({ type: 'pkcs8', format: 'pem' }) as string;
const publicKeyPem = createPublicKey(privateKeyPem).export({ type: 'spki', format: 'pem' }) as string;
const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });

const AS = 'https://www.w3.org/ns/activitystreams';
const PUBLIC = `${AS}#Public`;
const SECURITY = 'https://w3id.org/security/v1';
const origin = 'https://signer.example';
const actor = `${origin}/users/alice`;
const keyId = `${actor}#main-key`;
const published = '2026-01-02T03:04:05.000Z';
const created = '2026-01-02T03:04:06.000Z';

const note = (id: string, fields: Document): Document => ({
	id: `${origin}/notes/${id}`, type: 'Note', attributedTo: actor, published, to: [PUBLIC], cc: [`${actor}/followers`], ...fields,
});
const create = (id: string, object: Document, context: unknown = AS): Document => ({
	'@context': context, id: `${origin}/notes/${id}/activity`, type: 'Create', actor, published, to: [PUBLIC], cc: [`${actor}/followers`], object,
});

// Every term is defined by a preloaded context: canonicalization rejects
// undefined terms, and no context may be fetched.
const documents: Record<string, Document> = {
	'ascii create': create('ascii', note('ascii', { content: '<p>Hello, world.</p>' })),
	'unicode note': {
		'@context': AS,
		...note('unicode', {
			// Non-BMP emoji, a combining accent, a ZWJ sequence and the characters N-Quads escapes.
			content: '<p>日本語 😀 e\u0301 👨\u200D👩\u200D👧 "quote" \\backslash\\</p>\nline2\r\n\ttab',
			contentMap: { ja: '日本語', en: 'English' },
			summary: '注意: CW',
			url: `${origin}/@アリス/notes/unicode`,
		}),
	},
	'activity context note': create('extensions', note('extensions', {
		content: '<p>#タグ :wave:</p>',
		_misskey_content: '#タグ :wave:',
		_misskey_quote: `${origin}/notes/quoted`,
		quoteUrl: `${origin}/notes/quoted`,
		sensitive: true,
		tag: [
			{ type: 'Hashtag', href: `${origin}/tags/タグ`, name: '#タグ' },
			{ id: `${origin}/emojis/wave`, type: 'Emoji', name: ':wave:', icon: { type: 'Image', mediaType: 'image/png', url: `${origin}/files/wave.png` } },
		],
	}), ACTIVITY_CONTEXT),
	'activity context person': {
		'@context': ACTIVITY_CONTEXT,
		id: actor, type: 'Person', preferredUsername: 'alice', name: 'アリス :wave:', summary: '<p>bio</p>',
		inbox: `${actor}/inbox`, outbox: `${actor}/outbox`, followers: `${actor}/followers`, url: `${origin}/@alice`,
		manuallyApprovesFollowers: true, discoverable: false, isCat: true,
		publicKey: { id: keyId, owner: actor, publicKeyPem },
		attachment: [{ type: 'PropertyValue', name: 'Website', value: '<a href="https://example.com">example.com</a>' }],
	},
	'arrays': create('arrays', note('arrays', {
		content: '<p>@bob @carol</p>',
		inReplyTo: `${origin}/notes/parent`,
		// Duplicate values collapse in RDF; tags without an id become blank nodes.
		cc: [`${actor}/followers`, 'https://remote.example/users/bob', 'https://remote.example/users/bob'],
		tag: [
			{ type: 'Mention', href: 'https://remote.example/users/carol', name: '@carol@remote.example' },
			{ type: 'Mention', href: 'https://remote.example/users/bob', name: '@bob@remote.example' },
		],
		attachment: [
			{ type: 'Document', mediaType: 'image/png', url: `${origin}/files/a.png` },
			{ type: 'Document', mediaType: 'image/jpeg', url: `${origin}/files/b.jpg`, name: 'alt text' },
		],
	})),
	'ordered collection': {
		'@context': AS,
		id: `${actor}/collections/featured`, type: 'OrderedCollection', totalItems: 3,
		orderedItems: [`${origin}/notes/3`, `${origin}/notes/1`, `${origin}/notes/2`],
	},
	'with signature': {
		...create('signed', note('signed', { content: '<p>already signed</p>' }), [AS, SECURITY]),
		signature: { type: 'RsaSignature2017', creator: keyId, created: published, nonce: '00000000000000000000000000000000', signatureValue: 'AAAA' },
	},
};

const options: Record<string, Options> = {
	'without domain': { type: 'RsaSignature2017', creator: keyId, created, nonce: '0123456789abcdef0123456789abcdef' },
	'with domain': { type: 'RsaSignature2017', creator: keyId, domain: 'https://recipient.example', created, nonce: 'fedcba9876543210fedcba9876543210' },
};

const signCases: { name: string; document: string; options: string }[] = [
	{ name: 'ascii create', document: 'ascii create', options: 'without domain' },
	{ name: 'unicode note', document: 'unicode note', options: 'without domain' },
	{ name: 'activity context note with domain', document: 'activity context note', options: 'with domain' },
	{ name: 'activity context person', document: 'activity context person', options: 'without domain' },
	{ name: 'arrays with domain', document: 'arrays', options: 'with domain' },
	{ name: 'ordered collection', document: 'ordered collection', options: 'without domain' },
	{ name: 'with signature', document: 'with signature', options: 'without domain' },
];

/** The options document that createVerifyData canonicalizes. */
function optionsDocument(o: Options): Document {
	const { type: _type, ...rest } = o;
	return { ...rest, '@context': 'https://w3id.org/identity/v1' };
}
const normalizeCases: Record<string, Document> = {
	...documents,
	...Object.fromEntries(Object.entries(options).map(([name, o]) => [`options ${name}`, optionsDocument(o)])),
};

function withoutSignature(document: Document): Document {
	const { signature: _signature, ...rest } = document;
	return rest;
}
function signedVector(c: typeof signCases[number], signatureValue: string): Document {
	return { ...withoutSignature(documents[c.document]), signature: { ...options[c.options], signatureValue } };
}

let contextRequests = 0;
const httpRequestService = {
	getResponse: async () => {
		contextRequests++;
		throw new Error('Unexpected external context request');
	},
} as unknown as HttpRequestService;
const ld = (limit?: LdWorkLimit) => new LdSignatureService(httpRequestService).use(limit);

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

async function canonical(document: Document): Promise<Canonical> {
	try {
		return { nquads: await ld().normalize(document) };
	} catch (e) {
		return { error: e instanceof Error ? e.message : String(e) };
	}
}

function dependencyVersion(name: string): string {
	for (const path of [`../../node_modules/${name}/package.json`, `../../node_modules/jsonld/node_modules/${name}/package.json`]) {
		const url = new URL(path, import.meta.url);
		if (existsSync(url)) return JSON.parse(readFileSync(url, 'utf8')).version;
	}
	throw new Error(`Cannot find the installed version of ${name}`);
}

function recordedReference(): string {
	if (process.env.LD_VECTORS_REFERENCE) return process.env.LD_VECTORS_REFERENCE;
	try {
		return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dirname(fileURLToPath(import.meta.url)), encoding: 'utf8' }).trim();
	} catch (e) {
		throw new Error('Cannot read git HEAD for the golden reference; set LD_VECTORS_REFERENCE', { cause: e });
	}
}

// Writes invisible and combining characters as JSON escapes so they stay visible in diffs.
function serializeGolden(golden: Golden): string {
	const json = JSON.stringify(golden, null, '\t') + '\n';
	return json.replace(/[\u00A0\u0300-\u036F\u200B-\u200F\u2028\u2029\uFEFF]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

const goldenUrl = new URL('./ld-signature-vectors.golden.json', import.meta.url);
function readGolden(): Golden {
	if (!existsSync(goldenUrl)) throw new Error('ld-signature-vectors.golden.json is missing; record it with LD_VECTORS_OUTPUT');
	return JSON.parse(readFileSync(goldenUrl, 'utf8'));
}

describe('LD-signature fixed vectors', () => {
	let actual: { normalize: Record<string, Canonical>; signatures: Record<string, Vector> };
	// The signatures under test: the recorded ones, or the computed ones while recording.
	const vectors = (): Golden['signatures'] => process.env.LD_VECTORS_OUTPUT ? actual.signatures : readGolden().signatures;

	beforeAll(async () => {
		const normalize: Record<string, Canonical> = {};
		for (const [name, document] of Object.entries(normalizeCases)) normalize[name] = await canonical(document);
		const signatures: Record<string, Vector> = {};
		for (const c of signCases) {
			const verifyData = await ld().createVerifyData(documents[c.document], options[c.options]);
			signatures[c.name] = { verifyData, signatureValue: sign('sha256', Buffer.from(verifyData), privateKeyPem).toString('base64') };
		}
		actual = { normalize, signatures };
	});

	it('has unique case names that refer to defined inputs', () => {
		expect(new Set(signCases.map(c => c.name)).size).toBe(signCases.length);
		for (const c of signCases) {
			expect(documents).toHaveProperty([c.document]);
			expect(options).toHaveProperty([c.options]);
		}
	});

	it('resolves every context from the preloaded set', () => {
		expect(contextRequests).toBe(0);
	});

	it('canonicalizes every signed document and options document to sorted N-Quads', () => {
		const signed = [...new Set(signCases.map(c => c.document))].filter(name => name !== 'with signature');
		for (const name of [...signed, ...Object.keys(options).map(name => `options ${name}`)]) {
			const result = actual.normalize[name];
			expect({ name, result }).toEqual({ name, result: { nquads: expect.any(String) } });
			const lines = (result as { nquads: string }).nquads.split('\n');
			expect(lines.pop()).toBe('');
			expect(lines.length).toBeGreaterThan(0);
			expect(lines.every(line => line.endsWith(' .'))).toBe(true);
			expect([...lines].sort()).toEqual(lines);
		}
		expect((actual.normalize['unicode note'] as { nquads: string }).nquads).toContain('日本語 😀 e\u0301 👨\u200D👩\u200D👧');
	});

	it('derives the verify data from the hashes of the canonical options and document', async () => {
		for (const c of signCases) {
			const optionsNquads = await ld().normalize(optionsDocument(options[c.options]));
			const documentNquads = await ld().normalize(withoutSignature(documents[c.document]));
			expect({ name: c.name, verifyData: actual.signatures[c.name].verifyData }).toEqual({ name: c.name, verifyData: sha256(optionsNquads) + sha256(documentNquads) });
		}
	});

	it('ignores a signature already present in the document', async () => {
		const document = documents['with signature'];
		expect(await ld().createVerifyData(document, options['without domain'])).toBe(await ld().createVerifyData(withoutSignature(document), options['without domain']));
	});

	it('matches the recorded golden file', () => {
		const output = process.env.LD_VECTORS_OUTPUT;
		if (output) {
			const golden: Golden = {
				reference: recordedReference(),
				dependencies: { jsonld: dependencyVersion('jsonld'), 'rdf-canonize': dependencyVersion('rdf-canonize') },
				...actual,
			};
			mkdirSync(dirname(output), { recursive: true });
			writeFileSync(output, serializeGolden(golden));
			return;
		}

		const golden = readGolden();
		expect(Object.keys(golden.normalize)).toEqual(Object.keys(normalizeCases));
		expect(Object.keys(golden.signatures)).toEqual(signCases.map(c => c.name));
		// The reference and dependency versions name the recording and are not
		// compared: a dependency update must keep producing the same vectors.
		expect(actual).toEqual({ normalize: golden.normalize, signatures: golden.signatures });
	});

	it.each(signCases)('verifies the recorded signature of $name', async c => {
		const { verifyData, signatureValue } = vectors()[c.name];
		expect(verify('sha256', Buffer.from(verifyData), publicKeyPem, Buffer.from(signatureValue, 'base64'))).toBe(true);
		expect(await ld().verifyRsaSignature2017(signedVector(c, signatureValue), publicKeyPem)).toBe(true);
	});

	it.each(signCases)('derives the same verify data for $name under a work limit', async c => {
		const limit = new LdWorkLimit({ values: 5000, contextString: 256, derivedCharacters: 256, appliedTerms: 500_000, copiedTerms: 4_000_000, idCharacters: 128 * 1024 * 1024, pathSegments: 15_000, fetchedCharacters: 2 * 1024 * 1024, quadCharacters: 8 * 1024 * 1024, canonicalizationSteps: 12_000, totalMs: 60_000 }, new AbortController().signal);
		expect(await ld(limit).createVerifyData(documents[c.document], options[c.options])).toBe(vectors()[c.name].verifyData);
	});

	const tampered = signCases.find(c => c.name === 'unicode note')!;
	const other = signCases.find(c => c.name === 'ascii create')!;
	it.each<{ field: string; alter: (d: Document) => Document }>([
		{ field: 'content', alter: d => ({ ...d, content: `${d.content}!` }) },
		{ field: 'attributedTo', alter: d => ({ ...d, attributedTo: 'https://attacker.example/users/evil' }) },
		{ field: 'created', alter: d => ({ ...d, signature: { ...d.signature, created: '2026-01-02T03:04:07.000Z' } }) },
		{ field: 'nonce', alter: d => ({ ...d, signature: { ...d.signature, nonce: 'ffffffffffffffffffffffffffffffff' } }) },
		{ field: 'creator', alter: d => ({ ...d, signature: { ...d.signature, creator: 'https://attacker.example/users/evil#main-key' } }) },
		{ field: 'signatureValue of another vector', alter: d => ({ ...d, signature: { ...d.signature, signatureValue: vectors()[other.name].signatureValue } }) },
	])('rejects the recorded vector with altered $field', async ({ alter }) => {
		const signed = alter(signedVector(tampered, vectors()[tampered.name].signatureValue));
		expect(await ld().verifyRsaSignature2017(signed, publicKeyPem)).toBe(false);
	});

	it('rejects the recorded vector under another key', async () => {
		const signed = signedVector(tampered, vectors()[tampered.name].signatureValue);
		expect(await ld().verifyRsaSignature2017(signed, otherKey.publicKey)).toBe(false);
	});

	it('signs with the given created time and a random nonce over the recorded document hash', async () => {
		const service = ld();
		const document = documents[tampered.document];
		const signed = await service.signRsaSignature2017(document, privateKeyPem, keyId, undefined, new Date(created));
		const { signatureValue, ...signatureOptions } = signed.signature;
		expect(signatureOptions).toEqual({ type: 'RsaSignature2017', creator: keyId, created, nonce: expect.stringMatching(/^[0-9a-f]{32}$/) });
		expect(typeof signatureValue).toBe('string');
		expect(await ld().verifyRsaSignature2017(signed, publicKeyPem)).toBe(true);
		const verifyData = await service.createVerifyData(signed, signed.signature);
		expect(verifyData.slice(64)).toBe(vectors()[tampered.name].verifyData.slice(64));
	});

	it('fetched no context in any test', () => {
		expect(contextRequests).toBe(0);
	});
});
