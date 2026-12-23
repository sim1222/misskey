import * as mfm from 'mfm-js';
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

// The client reads the same text with its own build of the parser. When the two disagree, a note notifies,
// links and shows custom emojis differently from what its author saw, so these readings must not drift.
describe('note text syntax', () => {
	type Reading = string | [type: string, value: string | null];
	const read = (text: string): Reading[] => mfm.parse(text).map((node): Reading => {
		switch (node.type) {
			case 'text': return node.props.text;
			case 'emojiCode': return ['emojiCode', node.props.name];
			case 'unicodeEmoji': return ['unicodeEmoji', node.props.emoji];
			case 'mention': return ['mention', node.props.acct];
			case 'hashtag': return ['hashtag', node.props.hashtag];
			case 'url': return ['url', node.props.url];
			case 'search': return ['search', node.props.query];
			default: return [node.type, null];
		}
	});

	it.each<[string, Reading[]]>([
		[':cat:', [['emojiCode', 'cat']]],
		[':cat: hello', [['emojiCode', 'cat'], ' hello']],
		[':cat:hello', [['emojiCode', 'cat'], 'hello']],
		[':cat:123', [['emojiCode', 'cat'], '123']],
		['hello:cat:', ['hello', ['emojiCode', 'cat']]],
		['v:arrow:v', ['v', ['emojiCode', 'arrow'], 'v']],
		['猫:cat:です', ['猫', ['emojiCode', 'cat'], 'です']],
		[':cat::dog:', [['emojiCode', 'cat'], ['emojiCode', 'dog']]],
		[':cat:cat:', [['emojiCode', 'cat'], 'cat:']],
		['12:30:45', ['12', ['emojiCode', '30'], '45']],
	])('reads the colon codes of %j', (text, expected) => {
		expect(read(text)).toEqual(expected);
	});

	it.each<[string, Reading[]]>([
		['@alice.', [['mention', '@alice'], '.']],
		['@alice.@bob', [['mention', '@alice'], '.', ['mention', '@bob']]],
		['@alice.b', [['mention', '@alice'], '.b']],
		['@a.b@example.com', [['mention', '@a'], '.b@example.com']],
		['@alice@example.com.', [['mention', '@alice@example.com'], '.']],
		['@alice.https://example.com', [['mention', '@alice'], '.', ['url', 'https://example.com']]],
		['a@example.com', ['a@example.com']],
	])('reads the mentions of %j', (text, expected) => {
		expect(read(text)).toEqual(expected);
	});

	it.each<[string, Reading[]]>([
		['\u{1F36E}', [['unicodeEmoji', '\u{1F36E}']]],
		['\u{1F468}\u200D\u{1F469}\u200D\u{1F467}', [['unicodeEmoji', '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}']]],
		['\u2764\uFE0F', [['unicodeEmoji', '\u2764\uFE0F']]],
		['\u{1FAE8}', ['\u{1FAE8}']],
	])('reads the unicode emojis of %j', (text, expected) => {
		expect(read(text)).toEqual(expected);
	});

	it.each([
		':cat:hello', '@a.b@example.com', '@alice.@bob', '猫:cat:です **b** $[x2 a] `c`', '<center>\na\n</center>', '> q\na',
	])('writes %j back unchanged', text => {
		expect(mfm.toString(mfm.parse(text))).toBe(text);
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
