import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import * as mfm from 'mfm-js';
import { MfmService } from '@/core/MfmService.js';
import type { Config } from '@/config.js';
import type { IMentionedRemoteUsers } from '@/models/entities/Note.js';

// Golden vectors for MfmService. Inputs live here; outputs are recorded from the
// real code into MfmService.golden.json:
//   MFM_GOLDEN_OUTPUT=<absolute path> writes the golden file instead of comparing.
//   MFM_GOLDEN_REFERENCE=<commit> overrides the recorded reference (default: git HEAD).

type ToHtmlCase = { name: string; mfm: string | null; mentionedRemoteUsers?: IMentionedRemoteUsers };
type FromHtmlCase = { name: string; html: string; hashtagNames?: string[] };
type FromHtmlResult = { text: string } | { error: string };
type Golden = {
	reference: string;
	dependencies: Record<string, string>;
	toHtml: Record<string, string | null>;
	fromHtml: Record<string, FromHtmlResult>;
};

const service = new MfmService({ url: 'https://misskey.example' } as Config);

const remoteUsers: IMentionedRemoteUsers = [
	{ username: 'bob', host: 'remote.example', uri: 'https://remote.example/users/bob', url: 'https://remote.example/@bob' },
	{ username: 'dave', host: 'remote.example', uri: 'https://remote.example/users/dave' },
];

const combinedLine = '**b** <small>s</small> ~~s~~ <i>i</i> $[x2 f] :e: \u{1F36E} #tag `c` \\(x\\) [l](https://example.com/l) https://example.com/u @alice @bob@remote.example <plain>**p**</plain>';
const blockLines = 'a\n> q\n```\ncode\n```\n<center>c</center>\n\\[x\\]\nmisskey 検索';

const toHtmlCases: ToHtmlCase[] = [
	// Inputs of the former test/tests/mfm.ts, which Jest never ran
	{ name: 'legacy: br', mfm: 'foo\nbar\nbaz' },
	{ name: 'legacy: br alt', mfm: 'foo\r\nbar\rbaz' },

	{ name: 'null', mfm: null },
	{ name: 'empty', mfm: '' },
	{ name: 'bold with asterisks', mfm: '**b**' },
	{ name: 'bold with underscores', mfm: '__b__' },
	{ name: 'bold with tag', mfm: '<b>b</b>' },
	{ name: 'small', mfm: '<small>s</small>' },
	{ name: 'strike with tildes', mfm: '~~s~~' },
	{ name: 'strike with tag', mfm: '<s>s</s>' },
	{ name: 'italic with tag', mfm: '<i>i</i>' },
	{ name: 'italic with asterisk', mfm: '*i*' },
	{ name: 'fn', mfm: '$[x2 big]' },
	{ name: 'fn with arguments', mfm: '$[spin.speed=2s spin]' },
	{ name: 'block code', mfm: '```js\nconst a = \'<b>\';\n```' },
	{ name: 'center', mfm: '<center>c</center>' },
	{ name: 'emoji code', mfm: ':wm_emoji:' },
	{ name: 'unicode emoji', mfm: '\u{1F36E}' },
	{ name: 'unicode emoji with zero width joiners', mfm: '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}' },
	{ name: 'hashtag', mfm: '#misskey' },
	{ name: 'hashtag with non-ASCII characters', mfm: '#ミスキー' },
	{ name: 'inline code', mfm: '`<i>`' },
	{ name: 'math inline', mfm: '\\(x^2\\)' },
	{ name: 'math block', mfm: '\\[x^2\\]' },
	{ name: 'link', mfm: '[label](https://example.com/a?b=c&d=e)' },
	{ name: 'silent link', mfm: '?[silent](https://example.com/)' },
	{ name: 'url with non-ASCII characters', mfm: 'https://example.com/\u00E4?q=1#f' },
	{ name: 'url with parentheses', mfm: 'https://example.com/(paren)' },
	{ name: 'url in angle brackets with parentheses', mfm: '<https://example.com/(paren)>' },
	{ name: 'mention of a local user', mfm: '@alice' },
	{ name: 'mention with the local host', mfm: '@alice@misskey.example' },
	{ name: 'mention of a remote user with url', mfm: '@bob@remote.example', mentionedRemoteUsers: remoteUsers },
	{ name: 'mention of a remote user with uri only', mfm: '@dave@remote.example', mentionedRemoteUsers: remoteUsers },
	{ name: 'mention of a remote user in different letter case', mfm: '@Bob@Remote.Example', mentionedRemoteUsers: remoteUsers },
	{ name: 'mention of an unlisted remote user', mfm: '@carol@other.example', mentionedRemoteUsers: remoteUsers },
	{ name: 'quote', mfm: '> q1\n> q2' },
	{ name: 'search', mfm: 'misskey 検索' },
	{ name: 'search with bracketed keyword', mfm: 'misskey [Search]' },
	{ name: 'search with reserved characters', mfm: 'a&b=c d%20 検索' },
	{ name: 'plain', mfm: '<plain>**x** #y</plain>' },
	{ name: 'html special characters', mfm: '<script>&"\'</script>' },
	{ name: 'nested formatting', mfm: '**~~<i>x</i>~~**' },
	{ name: 'quote suffix', mfm: 'text\n\nRE: https://misskey.example/notes/9abc' },
	{ name: 'combined line', mfm: combinedLine, mentionedRemoteUsers: remoteUsers },
	{ name: 'block lines', mfm: blockLines },
];

const fromHtmlCases: FromHtmlCase[] = [
	// Inputs of the former test/tests/mfm.ts, which Jest never ran
	{ name: 'legacy: p', html: '<p>a</p><p>b</p>' },
	{ name: 'legacy: block element', html: '<div>a</div><div>b</div>' },
	{ name: 'legacy: inline element', html: '<ul><li>a</li><li>b</li></ul>' },
	{ name: 'legacy: block code', html: '<pre><code>a\nb</code></pre>' },
	{ name: 'legacy: inline code', html: '<code>a</code>' },
	{ name: 'legacy: quote', html: '<blockquote>a\nb</blockquote>' },
	{ name: 'legacy: br', html: '<p>abc<br><br/>d</p>' },
	{ name: 'legacy: link with different text', html: '<p>a <a href="https://example.com/b">c</a> d</p>' },
	{ name: 'legacy: link with different text, but not encoded', html: '<p>a <a href="https://example.com/\u00E4">c</a> d</p>' },
	{ name: 'legacy: link with same text', html: '<p>a <a href="https://example.com/b">https://example.com/b</a> d</p>' },
	{ name: 'legacy: link with same text, but not encoded', html: '<p>a <a href="https://example.com/\u00E4">https://example.com/\u00E4</a> d</p>' },
	{ name: 'legacy: link with no url', html: '<p>a <a href="b">c</a> d</p>' },
	{ name: 'legacy: link without href', html: '<p>a <a>c</a> d</p>' },
	{ name: 'legacy: link without text', html: '<p>a <a href="https://example.com/b"></a> d</p>' },
	{ name: 'legacy: link without both', html: '<p>a <a></a> d</p>' },
	{ name: 'legacy: mention', html: '<p>a <a href="https://example.com/@user" class="u-url mention">@user</a> d</p>' },
	{ name: 'legacy: hashtag', html: '<p>a <a href="https://example.com/tags/a">#a</a> d</p>', hashtagNames: ['#a'] },

	{ name: 'br followed by lf', html: 'a<br>\nb' },
	{ name: 'self-closing br followed by crlf', html: 'a<br/>\r\nb' },
	{ name: 'uppercase br with a space followed by lf', html: 'a<BR >\nb' },
	{ name: 'br with a space and a slash followed by lf', html: 'a<br />\nb' },
	{ name: 'entities', html: '&amp;&lt;&gt;&quot;&#39;&nbsp;&#x1F36E;' },
	{ name: 'comment', html: 'a<!-- c -->b' },
	{ name: 'doctype', html: '<!DOCTYPE html>a' },

	{ name: 'hashtag in different letter case', html: '<a href="https://example.com/tags/tag">#tag</a>', hashtagNames: ['#Tag'] },
	{ name: 'hashtag name without href', html: '<a>#tag</a>', hashtagNames: ['#tag'] },
	{ name: 'hashtag not in the names', html: '<a href="https://example.com/tags/other">#other</a>', hashtagNames: ['#tag'] },
	{ name: 'mention with two parts and href', html: '<a href="https://remote.example/@bob">@bob</a>' },
	{ name: 'mention with two parts without href', html: 'a<a>@bob</a>b' },
	{ name: 'mention with three parts', html: '<a href="https://remote.example/@bob">@bob@remote.example</a>' },
	{ name: 'mention with three parts without href', html: '<a>@bob@remote.example</a>' },
	{ name: 'mention with four parts', html: 'a<a href="https://remote.example/@bob">@bob@remote.example@x</a>b' },
	{ name: 'mention with rel me', html: '<a href="https://remote.example/@bob" rel="me nofollow">@bob</a>' },
	{ name: 'mention with rel me only', html: '<a href="https://remote.example/@bob" rel="me">@bob</a>' },
	{ name: 'mention with relative href', html: '<a href="/@x">@x</a>' },
	{ name: 'link without text and with non-url href', html: '<a href="b"></a>' },
	{ name: 'link with empty href', html: '<a href="">c</a>' },
	{ name: 'link with markup in text', html: '<a href="https://example.com/"><b>x</b></a>' },

	{ name: 'h1', html: '<h1>t</h1>x' },
	{ name: 'b', html: '<b>x</b>' },
	{ name: 'strong', html: '<strong>x</strong>' },
	{ name: 'small', html: '<small>x</small>' },
	{ name: 's', html: '<s>x</s>' },
	{ name: 'del', html: '<del>x</del>' },
	{ name: 'i', html: '<i>x</i>' },
	{ name: 'em', html: '<em>x</em>' },
	{ name: 'pre with multiple children', html: '<pre><code>a</code><code>b</code></pre>' },
	{ name: 'pre with text', html: '<pre>a\nb</pre>' },
	{ name: 'code with markup', html: '<code><b>x</b></code>' },
	{ name: 'blockquote with paragraphs', html: '<blockquote><p>a</p><p>b</p></blockquote>' },
	{ name: 'empty blockquote', html: 'a<blockquote></blockquote>b' },
	{ name: 'blockquote with br', html: '<blockquote><p>a<br>b</p></blockquote>' },
	{ name: 'link with br and comment in text', html: '<a href="https://example.com/">x<br>y<!-- c --></a>' },
	{ name: 'h2', html: 'a<h2>x</h2>' },
	{ name: 'h3', html: 'a<h3>x</h3>' },
	{ name: 'h4', html: 'a<h4>x</h4>' },
	{ name: 'h5', html: 'a<h5>x</h5>' },
	{ name: 'h6', html: 'a<h6>x</h6>' },
	{ name: 'div', html: 'a<div>x</div>' },
	{ name: 'header', html: 'a<header>x</header>' },
	{ name: 'footer', html: 'a<footer>x</footer>' },
	{ name: 'article', html: 'a<article>x</article>' },
	{ name: 'li', html: 'a<li>x</li>' },
	{ name: 'dt', html: 'a<dt>x</dt>' },
	{ name: 'dd', html: 'a<dd>x</dd>' },
	{ name: 'span', html: 'a<span>x</span>b' },
	{ name: 'unknown element', html: 'a<marquee>x</marquee>b' },
	{ name: 'img', html: 'a<img src="https://example.com/i.png" alt="y">b' },

	{ name: 'Mastodon mention', html: '<span class="h-card"><a href="https://mastodon.example/@alice" class="u-url mention">@<span>alice</span></a></span>' },
	{ name: 'Mastodon hashtag', html: '<a href="https://mastodon.example/tags/Tag" class="mention hashtag" rel="tag">#<span>Tag</span></a>', hashtagNames: ['#Tag'] },
	{ name: 'Mastodon shortened url', html: '<a href="https://example.com/very/long/path"><span class="invisible">https://</span><span class="ellipsis">example.com/very</span><span class="invisible">/long/path</span></a>' },
	{ name: 'Mastodon post', html: '<p>Hello <span class="h-card"><a href="https://mastodon.example/@alice" class="u-url mention">@<span>alice</span></a></span> <a href="https://mastodon.example/tags/Tag" class="mention hashtag" rel="tag">#<span>Tag</span></a></p><p>second</p>', hashtagNames: ['#Tag'] },
	{ name: 'surrounding whitespace', html: ' \n <p> a </p> \n ' },
	{ name: 'Pixelfed br', html: '<p>a<br />\nb<br />\nc</p>' },

	{ name: 'round trip of the combined line', html: toHtmlOf(combinedLine, remoteUsers), hashtagNames: ['#tag'] },
	{ name: 'round trip of the block lines', html: toHtmlOf(blockLines, []) },
];

// Every MFM node type that MfmService.toHtml handles; the toHtml inputs must reach each one.
const mfmNodeTypes = [
	'bold', 'small', 'strike', 'italic', 'fn', 'blockCode', 'center', 'emojiCode', 'unicodeEmoji', 'hashtag',
	'inlineCode', 'mathInline', 'mathBlock', 'link', 'mention', 'quote', 'text', 'url', 'search', 'plain',
];

function toHtmlOf(text: string, mentionedRemoteUsers: IMentionedRemoteUsers): string {
	const html = service.toHtml(mfm.parse(text), mentionedRemoteUsers);
	if (html == null) throw new Error('toHtml returned null for a non-null input');
	return html;
}

function nodeTypesOf(nodes: mfm.MfmNode[]): string[] {
	return nodes.flatMap(node => [node.type, ...('children' in node && node.children ? nodeTypesOf(node.children) : [])]);
}

function fromHtmlResult(c: FromHtmlCase): FromHtmlResult {
	try {
		return { text: service.fromHtml(c.html, c.hashtagNames) };
	} catch (e) {
		return { error: (e as Error).constructor.name };
	}
}

function dependencyVersion(name: string): string {
	const packageJson = new URL(`../../node_modules/${name}/package.json`, import.meta.url);
	return JSON.parse(readFileSync(packageJson, 'utf8')).version;
}

function recordedReference(): string {
	if (process.env.MFM_GOLDEN_REFERENCE) return process.env.MFM_GOLDEN_REFERENCE;
	try {
		return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dirname(fileURLToPath(import.meta.url)), encoding: 'utf8' }).trim();
	} catch (e) {
		throw new Error('Cannot read git HEAD for the golden reference; set MFM_GOLDEN_REFERENCE', { cause: e });
	}
}

// Writes invisible characters as JSON escapes so they stay visible in diffs.
function serializeGolden(golden: Golden): string {
	const json = JSON.stringify(golden, null, '\t') + '\n';
	return json.replace(/[\u00A0\u200B-\u200D]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

describe('MfmService golden vectors', () => {
	const actual = {
		dependencies: {
			'mfm-js': dependencyVersion('mfm-js'),
			jsdom: dependencyVersion('jsdom'),
			parse5: dependencyVersion('parse5'),
		},
		toHtml: Object.fromEntries(toHtmlCases.map(c => [c.name, service.toHtml(c.mfm === null ? null : mfm.parse(c.mfm), c.mentionedRemoteUsers)])),
		fromHtml: Object.fromEntries(fromHtmlCases.map(c => [c.name, fromHtmlResult(c)])),
	};

	it('has unique case names', () => {
		expect(new Set(toHtmlCases.map(c => c.name)).size).toBe(toHtmlCases.length);
		expect(new Set(fromHtmlCases.map(c => c.name)).size).toBe(fromHtmlCases.length);
	});

	it('reaches every MFM node type in the toHtml inputs', () => {
		const reached = new Set(toHtmlCases.flatMap(c => c.mfm === null ? [] : nodeTypesOf(mfm.parse(c.mfm))));
		expect(mfmNodeTypes.filter(type => !reached.has(type))).toEqual([]);
	});

	it('matches the recorded golden file', () => {
		const output = process.env.MFM_GOLDEN_OUTPUT;
		if (output) {
			const golden: Golden = { reference: recordedReference(), ...actual };
			mkdirSync(dirname(output), { recursive: true });
			writeFileSync(output, serializeGolden(golden));
			return;
		}

		const golden: Golden = JSON.parse(readFileSync(new URL('./MfmService.golden.json', import.meta.url), 'utf8'));
		expect(Object.keys(golden.toHtml)).toEqual(toHtmlCases.map(c => c.name));
		expect(Object.keys(golden.fromHtml)).toEqual(fromHtmlCases.map(c => c.name));
		// The reference names the recording commit and is not compared.
		expect(actual).toEqual({ dependencies: golden.dependencies, toHtml: golden.toHtml, fromHtml: golden.fromHtml });
	});
});

describe('MfmService.toHtml escaping parity with JSDOM', () => {
	function jsdomEscapeText(text: string): string {
		const { window } = new JSDOM('');
		const el = window.document.createElement('span');
		el.textContent = text;
		return el.innerHTML;
	}

	function jsdomEscapeHref(href: string, text: string, attrs: Record<string, string> = {}): string {
		const { window } = new JSDOM('');
		const a = window.document.createElement('a');
		a.href = href;
		for (const [k, v] of Object.entries(attrs)) a.setAttribute(k, v);
		a.textContent = text;
		return a.outerHTML;
	}

	it('matches JSDOM text escaping for NBSP and HTML special characters', () => {
		const sample = 'a\u00A0b & <c> "d" \'e\'';
		const nodes: mfm.MfmNode[] = [
			{ type: 'text', props: { text: `line1\r\n${sample}\rline3\nline4` } },
			{ type: 'blockCode', props: { code: sample, lang: null } },
			{ type: 'inlineCode', props: { code: sample } },
			{ type: 'mathInline', props: { formula: sample } },
			{ type: 'mathBlock', props: { formula: sample } },
			{ type: 'emojiCode', props: { name: 'a\u00A0<&>"b' } },
			{ type: 'unicodeEmoji', props: { emoji: '\u00A0<&>' } },
		];
		const escaped = jsdomEscapeText(sample);
		const expected = [
			`<p><span>line1<br>${escaped}<br>line3<br>line4</span>`,
			`<pre><code>${escaped}</code></pre>`,
			`<code>${escaped}</code>`,
			`<code>${escaped}</code>`,
			`<code>${escaped}</code>`,
			`\u200B:${jsdomEscapeText('a\u00A0<&>"b')}:\u200B`,
			`${jsdomEscapeText('\u00A0<&>')}</p>`,
		].join('');
		expect(service.toHtml(nodes)).toBe(expected);
	});

	it('matches JSDOM attribute escaping for quotes, ampersands, and NBSP', () => {
		const special = 'https://example.com/a?x=1&y="2"&z=\u00A0<3>';
		const nodes: mfm.MfmNode[] = [
			{ type: 'hashtag', props: { hashtag: 'a&"\u00A0<>b' } },
			{ type: 'link', props: { silent: false, url: special }, children: [{ type: 'text', props: { text: 'l&\u00A0<>' } }] },
			{ type: 'url', props: { url: special } },
			{ type: 'mention', props: { username: 'eve', host: 'remote.example', acct: '@eve@remote.example' } },
			{ type: 'mention', props: { username: 'frank', host: 'remote.example', acct: '@frank@remote.example' } },
			{ type: 'search', props: { query: 'q&"\u00A0<>', content: 'c&"\u00A0<>' } },
		];
		const specialRemoteUsers: IMentionedRemoteUsers = [
			{ username: 'eve', host: 'remote.example', uri: 'https://remote.example/uri', url: special },
			{ username: 'frank', host: 'remote.example', uri: special },
		];
		const expected = [
			'<p>',
			jsdomEscapeHref('https://misskey.example/tags/a&"\u00A0<>b', '#a&"\u00A0<>b', { rel: 'tag' }),
			jsdomEscapeHref(special, '', {}).replace('</a>', `<span>${jsdomEscapeText('l&\u00A0<>')}</span></a>`),
			jsdomEscapeHref(special, special),
			jsdomEscapeHref(special, '@eve@remote.example', { class: 'u-url mention' }),
			jsdomEscapeHref(special, '@frank@remote.example', { class: 'u-url mention' }),
			jsdomEscapeHref('https://www.google.com/search?q=q&"\u00A0<>', 'c&"\u00A0<>'),
			'</p>',
		].join('');
		expect(service.toHtml(nodes, specialRemoteUsers)).toBe(expected);
	});

	it('handles null, empty, and nested formatting nodes', () => {
		expect(service.toHtml(null)).toBeNull();
		expect(service.toHtml([])).toBe('<p></p>');
		const nodes: mfm.MfmNode[] = [
			{ type: 'bold', children: [{ type: 'text', props: { text: 'a' } }] },
			{ type: 'small', children: [{ type: 'text', props: { text: 'b' } }] },
			{ type: 'strike', children: [{ type: 'text', props: { text: 'c' } }] },
			{ type: 'italic', children: [{ type: 'text', props: { text: 'd' } }] },
			{ type: 'fn', props: { name: 'x2', args: {} }, children: [{ type: 'text', props: { text: 'e' } }] },
			{ type: 'center', children: [{ type: 'text', props: { text: 'f' } }] },
			{ type: 'quote', children: [{ type: 'text', props: { text: 'g' } }] },
			{ type: 'plain', children: [{ type: 'text', props: { text: 'h' } }] },
		];
		expect(service.toHtml(nodes)).toBe(
			'<p><b><span>a</span></b><small><span>b</span></small><del><span>c</span></del><i><span>d</span></i><i><span>e</span></i><div><span>f</span></div><blockquote><span>g</span></blockquote><span><span>h</span></span></p>',
		);
	});
});
