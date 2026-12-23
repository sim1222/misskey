import FetchRss from '@/server/api/endpoints/fetch-rss.js';
import type { HttpRequestService } from '@/core/HttpRequestService.js';
import type { Config } from '@/config.js';

/** The response of fetch-rss for a document served at the requested URL. */
async function fetchRss(document: string): Promise<any> {
	const httpRequestService = { getResponse: async () => ({ text: async () => document }) } as unknown as HttpRequestService;
	return new FetchRss({ userAgent: 'test' } as Config, httpRequestService).exec({ url: 'https://feed.test/' }, null as never, null);
}

const cdata = (html: string) => `<![CDATA[${html}]]>`;
const rss = (...descriptions: string[]) => `<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Feed</title><link>https://feed.test/</link>${
	descriptions.map(description => `<item><title>Item</title><description>${description}</description></item>`).join('')
}</channel></rss>`;
const snippetOf = async (html: string): Promise<unknown> => (await fetchRss(rss(cdata(html)))).items[0].contentSnippet;

describe('The snippets of feed items', () => {
	it.each([
		['plain text', 'plain text'],
		['<p>One paragraph.</p>', 'One paragraph.'],
		['<p>First paragraph.</p><p>Second paragraph.</p>', 'First paragraph.\nSecond paragraph.'],
		['<p>First paragraph.</p>\n<p>Second paragraph.</p>\n', 'First paragraph.\nSecond paragraph.'],
		['one<br>two<br/>three<br />four', 'one\ntwo\nthree\nfour'],
		['text with <b>bold</b>, <a href="https://feed.test/a?b=1&amp;c=2" title="t">a link</a> and <code>code</code>', 'text with bold, a link and code'],
		['<h2>Heading</h2><div class="body">Body</div>', 'Heading\nBody'],
		['<ul><li>first</li><li>second</li></ul>', 'first\nsecond'],
		['<table><tr><td>cell</td></tr></table>after', 'cell\nafter'],
		['before<img\n  src="https://feed.test/image.png"\n  alt="">after', 'beforeafter'],
		['before<!-- a comment -->after', 'beforeafter'],
		['Tom &amp; Jerry &lt;3 &#x1F600; &eacute;', 'Tom & Jerry <3 \u{1F600} é'],
		['1 < 2 and 3 > 2', '1  2'],
		['a < b', 'a < b'],
		['ends in a tag <b', 'ends in a tag <b'],
		['a > b', 'a > b'],
		['', ''],
	])('of %j is %j', async (html, snippet) => {
		expect(await snippetOf(html)).toBe(snippet);
	});

	// The dot of the patterns of rss-parser stops at these line breaks.
	it.each([
		['<p\r\nclass="a">text</p>', '<p\r\nclass="a">text'],
		['one<br\u2028>two', 'one<br\u2028>two'],
		['one<br>\r\ntwo', 'one\n\r\ntwo'],
	])('keep a tag with a line break other than a line feed: %j', async (html, snippet) => {
		expect(await snippetOf(html)).toBe(snippet);
	});

	// A block element ends at the first > that is not at the end of a line, and the character after it cannot start another one.
	it.each([
		['one<br>\ntwo<b>three</b>', 'one\nthree'],
		['a<br>b<br>c', 'a\nbc'],
	])('keep what rss-parser makes of blocks: %j', async (html, snippet) => {
		expect(await snippetOf(html)).toBe(snippet);
	});
});

describe('The feeds of fetch-rss', () => {
	it('keep the fields of an RSS 2.0 feed', async () => {
		expect(await fetchRss(`<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel>
			<title>Feed</title><link>https://feed.test/</link><description>About &lt;b&gt;it&lt;/b&gt;</description>
			<item><title>&lt;b&gt;Title&lt;/b&gt;</title><link>https://feed.test/1</link><guid>https://feed.test/1</guid><pubDate>Wed, 23 Dec 2026 00:00:00 GMT</pubDate>
			<description>${cdata('<p>Summary</p>')}</description><content:encoded>${cdata('<p>Whole</p><p>text</p>')}</content:encoded></item>
		</channel></rss>`)).toEqual({
			title: 'Feed', link: 'https://feed.test/', description: 'About <b>it</b>',
			items: [{
				title: '<b>Title</b>', link: 'https://feed.test/1', guid: 'https://feed.test/1', pubDate: 'Wed, 23 Dec 2026 00:00:00 GMT', isoDate: '2026-12-23T00:00:00.000Z',
				content: '<p>Summary</p>', contentSnippet: 'Summary', 'content:encoded': '<p>Whole</p><p>text</p>', 'content:encodedSnippet': 'Whole\ntext',
			}],
		});
	});

	it('keep the fields of an Atom feed', async () => {
		expect(await fetchRss(`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Feed</title><link href="https://feed.test/"/><updated>2026-12-23T00:00:00Z</updated>
			<entry><title>Entry</title><id>tag:feed.test,2026:1</id><link href="https://feed.test/1"/><updated>2026-12-23T00:00:00Z</updated>
			<content type="html">&lt;p&gt;One&lt;/p&gt;&lt;p&gt;Two&lt;/p&gt;</content><summary type="html">&lt;p&gt;Summary&lt;/p&gt;</summary></entry></feed>`)).toEqual({
			title: 'Feed', link: 'https://feed.test/', lastBuildDate: '2026-12-23T00:00:00Z',
			items: [{
				title: 'Entry', id: 'tag:feed.test,2026:1', link: 'https://feed.test/1', pubDate: '2026-12-23T00:00:00.000Z', isoDate: '2026-12-23T00:00:00.000Z',
				content: '<p>One</p><p>Two</p>', contentSnippet: 'One\nTwo', summary: '<p>Summary</p>',
			}],
		});
	});

	it('keep the text of a description with markup of its own', async () => {
		const { items: [item] } = await fetchRss(rss('<p>One</p><p>Two</p>'));
		expect(item).toEqual({ title: 'Item', content: '<div><p>One</p><p>Two</p></div>', contentSnippet: 'One\nTwo' });
	});

	it('refuse a document that is no feed', async () => {
		await expect(fetchRss('<html></html>')).rejects.toThrow('Feed not recognized');
	});
});
