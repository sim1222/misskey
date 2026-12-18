import * as mfm from '@/misc/mfm.js';
import { normalizeForSearch } from '@/misc/normalize-for-search.js';
import { extractHashtags } from '@/misc/extract-hashtags.js';
import { extractMentions } from '@/misc/extract-mentions.js';
import { checkWordMute } from '@/misc/check-word-mute.js';

describe('normalizeForSearch', () => {
	it.each([
		['Misskey', 'misskey'],
		['ＭＩＳＳＫＥＹ', 'misskey'],
		['ﾐｽｷｰ', 'ミスキー'],
		['ｶﾞｷﾞ', 'ガギ'],
		['\u0130stanbul', 'i\u0307stanbul'],
		['Stra\u00DFe', 'stra\u00DFe'],
		['\u1E9E', '\u00DF'],
		['\uFB01', 'fi'],
		['\u2460', '1'],
		['\u212B', '\u00E5'],
		['e\u0301', '\u00E9'],
	])('normalizes %j to %j', (input, expected) => {
		expect(normalizeForSearch(input)).toBe(expected);
	});
});

describe('extractHashtags', () => {
	it('removes exact duplicates but keeps different letter cases', () => {
		expect(extractHashtags(mfm.parse('#a #a #A'))).toEqual(['a', 'A']);
	});

	it('keeps tags without normalizing their width', () => {
		expect(extractHashtags(mfm.parse('#ミスキー #ミスキー #ﾐｽｷｰ'))).toEqual(['ミスキー', 'ﾐｽｷｰ']);
	});

	it('ends tags at punctuation and skips embedded or numeric tags', () => {
		expect(extractHashtags(mfm.parse('#tag. #tag! #tag2, a#notag #123'))).toEqual(['tag', 'tag2']);
	});
});

describe('extractMentions', () => {
	it('keeps duplicate mentions in order', () => {
		expect(extractMentions(mfm.parse('@a @a @b@h.example'))).toEqual([
			{ username: 'a', host: null, acct: '@a' },
			{ username: 'a', host: null, acct: '@a' },
			{ username: 'b', host: 'h.example', acct: '@b@h.example' },
		]);
	});

	it('ends a local mention at a dot that cannot appear in a v12 username', () => {
		expect(extractMentions(mfm.parse('@alice...sorry'))).toEqual([
			{ username: 'alice', host: null, acct: '@alice' },
		]);
		expect(mfm.parse('@alice...sorry').map(node => node.type)).toEqual(['mention', 'text']);
	});

	it('keeps dotted account names for explicitly remote mentions', () => {
		expect(extractMentions(mfm.parse('@bsky.brid.gy@bsky.brid.gy'))).toEqual([
			{ username: 'bsky.brid.gy', host: 'bsky.brid.gy', acct: '@bsky.brid.gy@bsky.brid.gy' },
		]);
	});
});

describe('checkWordMute', () => {
	const author = { id: 'author' };
	const viewer = { id: 'viewer' };
	const note = (text: string | null, cw: string | null = null) => ({ userId: author.id, text, cw });

	it('never mutes the viewer\'s own note', async () => {
		expect(await checkWordMute(note('secret'), viewer, [['secret']])).toBe(true);
		expect(await checkWordMute(note('secret'), author, [['secret']])).toBe(false);
	});

	it('does not mute a note without text or content warning', async () => {
		expect(await checkWordMute(note('x'), viewer, [[]])).toBe(true);
		expect(await checkWordMute(note(null, null), viewer, [[]])).toBe(false);
		expect(await checkWordMute(note('', ''), viewer, [[]])).toBe(false);
	});

	it('does not mute without muted words', async () => {
		expect(await checkWordMute(note('secret'), viewer, [])).toBe(false);
		expect(await checkWordMute(note('secret'), null, [])).toBe(false);
	});

	it('matches keywords across the content warning and the text', async () => {
		expect(await checkWordMute(note('body', 'warning'), viewer, [['warning', 'body']])).toBe(true);
		expect(await checkWordMute(note(null, 'warning'), viewer, [['warning']])).toBe(true);
	});

	it('requires every keyword of a group and any group', async () => {
		expect(await checkWordMute(note('alpha only'), viewer, [['alpha', 'beta']])).toBe(false);
		expect(await checkWordMute(note('alpha and beta'), viewer, [['alpha', 'beta']])).toBe(true);
		expect(await checkWordMute(note('gamma'), viewer, [['alpha', 'beta'], ['gamma']])).toBe(true);
	});

	it('matches regular expressions with flags', async () => {
		expect(await checkWordMute(note('ミススキー'), viewer, ['/ミス+キー/i'])).toBe(true);
		expect(await checkWordMute(note('ミキー'), viewer, ['/ミス+キー/i'])).toBe(false);
	});

	it('does not mute when the expression is not supported', async () => {
		expect(await checkWordMute(note('a'), viewer, ['/(?=a)a/'])).toBe(false);
	});

	it('ignores unknown regular expression flags', async () => {
		expect(await checkWordMute(note('a'), viewer, ['/a/x'])).toBe(true);
		expect(await checkWordMute(note('b'), viewer, ['/a/x'])).toBe(false);
	});

	it('ignores a string that is not slash-delimited', async () => {
		expect(await checkWordMute(note('notaregex'), viewer, ['notaregex'])).toBe(false);
	});
});
