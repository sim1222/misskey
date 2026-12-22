import { setTimeout as sleep } from 'node:timers/promises';
import { LdWorkLimit, LdWorkLimitError, type LdWorkLimits } from '@/core/remote/activitypub/LdWorkLimit.js';

const limits = { values: 10, contextString: 20, derivedCharacters: 5, appliedTerms: 100, copiedTerms: 1000, idCharacters: 1000, pathSegments: 5, fetchedCharacters: 50, quadCharacters: 100, canonicalizationSteps: 5, totalMs: 60_000 };
const limitOf = (overrides: Partial<LdWorkLimits> = {}, stop = new AbortController().signal) => new LdWorkLimit({ ...limits, ...overrides }, stop);

describe('The work limit of a JSON-LD document', () => {
	it('counts every value of the document', () => {
		const limit = limitOf();
		limit.addDocument({ type: 'Note', to: ['a', 'b'], object: { content: null, sensitive: false, tag: [] } });
		expect(limit.exceeded).toBeNull();
		expect(() => limit.addDocument({ type: 'Note', to: ['a', 'b'], object: { content: null, sensitive: false, tag: [1, 2] } })).toThrow(new LdWorkLimitError('more than 10 values'));
		expect(limit.exceeded).toEqual(new LdWorkLimitError('more than 10 values'));
	});
	it('weighs the longest string that can be an id by the number of values', () => {
		expect(() => limitOf().addDocument({ id: 'x'.repeat(333), type: 'Note' })).not.toThrow();
		expect(() => limitOf().addDocument({ id: 'x'.repeat(334), type: 'Note' })).toThrow(new LdWorkLimitError('too many values for the length of its ids'));
		expect(() => limitOf().addDocument({ content: 'two words '.repeat(100), type: 'Note' })).not.toThrow();
		expect(() => limitOf().addDocument({ id: `https://a.example/<${'x'.repeat(400)}`, type: 'Note' })).toThrow(new LdWorkLimitError('too many values for the length of its ids'));
	});
	it('limits the length of a key, whatever it contains', () => {
		expect(() => limitOf().addDocument({ ['x'.repeat(20)]: 'Note' })).not.toThrow();
		for (const key of ['x'.repeat(21), 'two words '.repeat(3)]) expect(() => limitOf().addDocument({ object: [{ [key]: 'Note' }] })).toThrow(new LdWorkLimitError('a key longer than 20'));
	});
	it('limits the segments of a path', () => {
		expect(() => limitOf().addDocument({ id: 'one/two/three/four/five', content: 'x'.repeat(100) })).not.toThrow();
		for (const document of [{ id: 'one/two/three/four/five/six' }, { '../../../../../': 1 }]) expect(() => limitOf().addDocument(document)).toThrow(new LdWorkLimitError('more than 5 path segments'));
	});
	it('counts the characters of all fetched contexts together', () => {
		const limit = limitOf();
		limit.addFetched({ '@context': { term: 'https://a.example/' } });
		expect(() => limit.addFetched({ '@context': {} })).not.toThrow();
		expect(limit.exceeded).toBeNull();
		expect(() => limit.addFetched({ '@context': {} })).toThrow(new LdWorkLimitError('more than 50 characters of fetched contexts'));
	});
	it('counts a context each time it is applied, with the terms of all contexts until then', () => {
		const context = { one: 'a', two: { '@id': 'b' } };
		const limit = limitOf();
		limit.addContexts([context, null]);
		limit.addContexts(Array.from({ length: 15 }, () => context));
		limit.addContexts([]);
		expect(limit.exceeded).toBeNull();
		expect(() => limit.addContexts([context])).toThrow(new LdWorkLimitError('more than 100 terms of applied contexts'));
	});
	it('counts the context of a term with every context applied after it', () => {
		const terms = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`t${index}`, 'a']));
		const limit = limitOf();
		limit.addContexts([{ term: { '@id': 'b', '@context': terms } }]);
		expect(() => limit.addContexts([{}])).not.toThrow();
		expect(() => limit.addContexts([{}])).toThrow(new LdWorkLimitError('more than 100 terms of applied contexts'));
	});
	it('counts the terms that a term in the form of an IRI is checked against', () => {
		const terms = (name: string) => Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`${name}${index}`, 'a']));
		expect(() => limitOf().addContexts([terms('a')])).not.toThrow();
		expect(() => limitOf().addContexts([terms('a/')])).toThrow(new LdWorkLimitError('more than 100 terms of applied contexts'));
	});
	it('weighs the terms of all contexts by the number of objects', () => {
		const terms = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`t${index}`, 'a']));
		const limitWith = (objects: number) => { const limit = limitOf({ appliedTerms: 10_000 }); limit.addDocument(Array.from({ length: objects }, () => ({}))); return limit; };
		const limit = limitWith(5);
		expect(() => limit.addContexts([terms(150), terms(50)])).not.toThrow();
		expect(() => limit.addContexts([terms(1)])).toThrow(new LdWorkLimitError('too many objects for the terms of its contexts'));
		expect(() => limitWith(4).addContexts([terms(201)])).not.toThrow();
	});
	it('limits the length of a string in a context', () => {
		expect(() => limitOf().addContexts([{ ['x'.repeat(20)]: 'x'.repeat(20) }])).not.toThrow();
		for (const context of [{ term: { '@id': 'x'.repeat(21) } }, { ['x'.repeat(21)]: 'term' }]) expect(() => limitOf().addContexts([context])).toThrow(new LdWorkLimitError('a context string longer than 20'));
	});
	it('takes contexts whose vocabulary and prefixes are absolute', () => {
		const context = { '@version': 1.1, '@vocab': '_:', '@base': 'https://a.example/', '@language': 'und', id: '@id', ns: 'https://b.example/ns#', term: 'ns:term', typed: { '@id': 'ns:typed', '@type': '@id' }, short: { '@id': 'https://c.example', '@prefix': true }, none: null };
		expect(() => limitOf({ contextString: 30, derivedCharacters: 0 }).addContexts([context])).not.toThrow();
	});
	it.each<[string, object]>([
		['vocabulary', { '@vocab': 'abcdef' }],
		['base', { '@base': 'abcdef' }],
		['prefix', { ns: 'as:ns/' }],
		['prefix with other properties', { ns: { '@id': 'as:ns/' } }],
		['declared prefix', { ns: { '@id': 'as:ns', '@prefix': true } }],
		['term with a prefix in its name', { 'as:ns1': { '@type': '@id' } }],
	])('counts the characters of a relative %s', (_, context) => {
		expect(() => limitOf({ derivedCharacters: 20 }).addContexts([context])).not.toThrow();
		expect(() => limitOf({ derivedCharacters: 5 }).addContexts([context])).toThrow(new LdWorkLimitError('more than 5 characters of derived IRIs'));
	});
	it('counts the characters of quads', () => {
		const quad = { subject: { value: 'a'.repeat(20) }, predicate: { value: 'b'.repeat(10) }, object: { value: 'c'.repeat(5), language: 'd'.repeat(3), datatype: { value: 'e'.repeat(2) } }, graph: { value: 'f'.repeat(10) } };
		expect(() => limitOf().addQuads([quad, quad])).not.toThrow();
		expect(() => limitOf().addQuads([quad, quad, quad])).toThrow(new LdWorkLimitError('more than 100 characters of quads'));
	});
	it('aborts requests and stops the work when the total time is over, without a limit being exceeded', async () => {
		const limit = limitOf({ totalMs: 200 });
		const ids = limit.canonicalIds();
		expect(() => limit.check()).not.toThrow();
		await sleep(300);
		expect(limit.signal.aborted).toBe(true);
		expect(() => limit.check()).toThrow(expect.objectContaining({ name: 'TimeoutError' }));
		expect(() => ids.has('_:b0')).toThrow(expect.objectContaining({ name: 'TimeoutError' }));
		expect(limit.exceeded).toBeNull();
	});
	it('counts the steps of all canonicalizations of a document together', () => {
		const limit = limitOf();
		const first = limit.canonicalIds();
		first.set('_:b0', '_:c14n0');
		expect(first.has('_:b0')).toBe(true);
		expect(first.get('_:b0')).toBe('_:c14n0');
		expect(first.get('_:b1')).toBeUndefined();
		const second = limit.canonicalIds();
		expect(second.has('_:b0')).toBe(false);
		expect(second.get('_:b0')).toBeUndefined();
		for (const ids of [first, second]) {
			expect(() => ids.has('_:b0')).toThrow(new LdWorkLimitError('more than 5 steps of canonicalization'));
			expect(() => ids.get('_:b0')).toThrow(new LdWorkLimitError('more than 5 steps of canonicalization'));
		}
	});
	it('stops the work and aborts requests as soon as it is told to', () => {
		const stop = new AbortController();
		const limit = limitOf({}, stop.signal);
		const ids = limit.canonicalIds();
		expect(ids.has('_:b0')).toBe(false);
		stop.abort(new Error('stopped'));
		expect(limit.signal.aborted).toBe(true);
		expect(() => limit.check()).toThrow('stopped');
		expect(() => limit.addContexts([])).toThrow('stopped');
		expect(() => ids.has('_:b0')).toThrow('stopped');
		expect(limit.exceeded).toBeNull();
	});
});
