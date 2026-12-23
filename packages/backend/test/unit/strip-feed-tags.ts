import rssParserUtils from 'rss-parser/lib/utils.js';
import { stripFeedTags } from '@/misc/strip-feed-tags.js';

// This file must not import parse-feed.ts, which replaces the function compared with here.
const stripHtml = rssParserUtils.stripHtml;

/** A fixed sequence of numbers from 0 up to the limit. */
function sequence(seed: number): (limit: number) => number {
	let state = seed;
	return limit => {
		state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
		return Math.floor(state / 0x80000000 * limit);
	};
}

describe('stripFeedTags', () => {
	it.each([
		['<p>First</p><p>Second</p>', 'First\nSecond'],
		['one<br>\ntwo<b>three</b>', 'one\nthree'],
		['a < b', 'a < b'],
		['a<p', 'a<p'],
		['a<p\r>b', 'a<p\r>b'],
		['a<p\u2028>b<p>c', 'a<p\u2028>b\nc'],
		['a<p\u2029>b<i>c', 'a<p\u2029>bc'],
		['a<p>\r', 'a\n\r'],
		['a<p>', 'a'],
		['$1<p>$&', '$1\n$&'],
	])('makes of %j what rss-parser does: %j', (html, text) => {
		expect(stripHtml(html)).toBe(text);
		expect(stripFeedTags(html)).toBe(text);
	});

	it('makes of any arrangement of tags and line breaks what rss-parser does', () => {
		const pieces = ['<', '>', '/', '<p', '<br>', '</p>', '<div class="a">', '<b>', '</b>', '\n', '\r', '\u2028', 'a', ' ', '&lt;'];
		const next = sequence(1);
		for (let i = 0; i < 20000; i++) {
			const html = Array.from({ length: next(24) }, () => pieces[next(pieces.length)]).join('');
			const text = stripFeedTags(html);
			if (text !== stripHtml(html)) expect({ html, text }).toEqual({ html, text: stripHtml(html) });
		}
	});
});
