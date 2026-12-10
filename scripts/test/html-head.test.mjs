import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { headElements } from '../regression/html-head.mjs';

const sha256 = text => createHash('sha256').update(text).digest('hex');

// The shape `base.pug` renders: double-quoted attributes, no whitespace between elements, inline style and scripts.
function basePage({ version = '99.1.0-test', entry = 'app-CHywW0Bd.js', css = 'app-Dx1_ab-9.css', boot = '(function () { /* boot */ })();' } = {}) {
	return '<!DOCTYPE html>\n<!--\n  Thank you for using Misskey! <head><meta name="in-comment">\n-->\n<html><head>'
		+ '<meta charset="utf-8"><meta name="application-name" content="Misskey"><meta name="theme-color" content="#86b300">'
		+ '<meta name="viewport" content="width=device-width, initial-scale=1">'
		+ '<link rel="icon" href="/favicon.ico"><link rel="manifest" href="/manifest.json">'
		+ `<link rel="modulepreload" href="/assets/${entry}"><link rel="stylesheet" href="/assets/${css}">`
		+ '<title>Misskey</title>'
		+ '<meta name="description" content="✨🌎✨ A interplanetary communication platform ✨🚀✨">'
		+ '<meta property="og:title" content="Misskey"><meta property="og:image">'
		+ '<style>html { background: #fff; }</style>'
		+ `<script>var VERSION = "${version}";\nvar CLIENT_ENTRY = "${entry}";</script>`
		+ `<script>${boot}</script>`
		+ '</head><body><noscript><p>Please turn on your JavaScript</p></noscript><div id="splash"></div></body></html>';
}

test('headElements reads a base.pug-shaped head in document order', () => {
	assert.deepEqual(headElements(basePage()), [
		{ tag: 'meta', attributes: { charset: 'utf-8' } },
		{ tag: 'meta', attributes: { content: 'Misskey', name: 'application-name' } },
		{ tag: 'meta', attributes: { content: '#86b300', name: 'theme-color' } },
		{ tag: 'meta', attributes: { content: 'width=device-width, initial-scale=1', name: 'viewport' } },
		{ tag: 'link', attributes: { href: '/favicon.ico', rel: 'icon' } },
		{ tag: 'link', attributes: { href: '/manifest.json', rel: 'manifest' } },
		{ tag: 'link', attributes: { href: '/assets/<asset:app.js>', rel: 'modulepreload' } },
		{ tag: 'link', attributes: { href: '/assets/<asset:app.css>', rel: 'stylesheet' } },
		{ tag: 'title', text: 'Misskey' },
		{ tag: 'meta', attributes: { content: '✨🌎✨ A interplanetary communication platform ✨🚀✨', name: 'description' } },
		{ tag: 'meta', attributes: { content: 'Misskey', property: 'og:title' } },
		{ tag: 'meta', attributes: { property: 'og:image' } },
		{ tag: 'style', sha256: sha256('html { background: #fff; }') },
		{ tag: 'script', sha256: sha256('var VERSION = "<version>";\nvar CLIENT_ENTRY = "<asset:app.js>";') },
		{ tag: 'script', sha256: sha256('(function () { /* boot */ })();') },
	]);
});

test('headElements masks the version and the hashed client entry', () => {
	const masked = headElements(basePage());
	assert.deepEqual(headElements(basePage({ version: '98.0.0', entry: 'app-Zz9_-0aB.js', css: 'app-QQQQQQQQ.css' })), masked);
	// A changed script body still changes its hash.
	assert.notDeepEqual(headElements(basePage({ boot: '(function () { /* other */ })();' })), masked);

	const boot = 'console.log("99.1.0-test", "1x2", import("/assets/app-CHywW0Bd.js"));';
	const [script] = headElements(basePage({ boot }), { version: '99.1.0-test' }).slice(-1);
	assert.deepEqual(script, { tag: 'script', sha256: sha256('console.log("<version>", "1x2", import("/assets/<asset:app.js>"));') });
	// `version` is replaced literally, not as a pattern.
	const [dotted] = headElements(basePage({ version: '1.2', boot }), { version: '1.2' }).slice(-1);
	assert.deepEqual(dotted, { tag: 'script', sha256: sha256('console.log("99.1.0-test", "1x2", import("/assets/<asset:app.js>"));') });
	assert.deepEqual(headElements('<head><title>Misskey 99.1.0-test</title><meta name="generator" content="Misskey 99.1.0-test"></head>', { version: '99.1.0-test' }), [
		{ tag: 'title', text: 'Misskey <version>' },
		{ tag: 'meta', attributes: { content: 'Misskey <version>', name: 'generator' } },
	]);
});

test('headElements decodes character references in attribute values and the title, once', () => {
	const html = '<head><title>Tom &amp; Jerry &#39;s&#39;</title>'
		+ '<meta name="d" content="a &amp;lt; b &quot;q&quot; &#39;s&#39; &#x27;t&#x27; &lt;i&gt; &#x1F680; &copy;"></head>';
	assert.deepEqual(headElements(html), [
		{ tag: 'title', text: 'Tom & Jerry \'s\'' },
		{ tag: 'meta', attributes: { content: 'a &lt; b "q" \'s\' \'t\' <i> 🚀 &copy;', name: 'd' } },
	]);
});

test('headElements does not depend on attribute order, quoting or case', () => {
	const expected = [
		{ tag: 'meta', attributes: { content: 'summary', property: 'twitter:card' } },
		{ tag: 'link', attributes: { as: 'style', crossorigin: '', href: '/a.css', rel: 'preload' } },
		{ tag: 'script', attributes: { src: '/assets/<asset:app.js>', type: 'module' } },
	];
	assert.deepEqual(headElements('<head><meta property="twitter:card" content="summary"><link rel="preload" href="/a.css" as="style" crossorigin><script type="module" src="/assets/app-CHywW0Bd.js"></script></head>'), expected);
	assert.deepEqual(headElements('<HEAD><META content=\'summary\' PROPERTY=twitter:card /><link crossorigin as=style href=\'/a.css\' rel=preload><SCRIPT src=/assets/app-CHywW0Bd.js type="module"></SCRIPT></HEAD>'), expected);
	const [{ attributes }] = headElements('<head><meta name="z" content="1" charset="x"></head>');
	assert.deepEqual(Object.keys(attributes), ['charset', 'content', 'name']);
	assert.deepEqual(headElements('<head><style media="print">p {}</style></head>'), [{ tag: 'style', attributes: { media: 'print' }, sha256: sha256('p {}') }]);
});

test('headElements reads only the head', () => {
	assert.deepEqual(headElements(basePage()).filter(element => element.attributes?.name === 'in-comment'), []);
	const html = '<html><header><meta name="before"></header><head><meta charset="utf-8">'
		+ '<!-- <link rel="commented"> -->'
		+ '<script>document.write(\'<meta name="written"></head><link rel="x">\');</script>'
		+ '</head><body><meta name="robots" content="noindex"><link rel="canonical" href="/x"><script src="/x.js"></script><title>Body</title></body></html>';
	assert.deepEqual(headElements(html), [
		{ tag: 'meta', attributes: { charset: 'utf-8' } },
		{ tag: 'script', sha256: sha256('document.write(\'<meta name="written"></head><link rel="x">\');') },
	]);
	// Without `</head>`, `<body>` still ends the head.
	assert.deepEqual(headElements('<head><meta charset="utf-8"><body><meta name="robots" content="noindex"></body>'), [{ tag: 'meta', attributes: { charset: 'utf-8' } }]);
});

test('headElements refuses HTML it cannot read reliably', () => {
	assert.throws(() => headElements('<html><body><meta charset="utf-8"></body></html>'), /No <head> element/);
	assert.throws(() => headElements('<!-- <head> --><html><body></body></html>'), /No <head> element/);
	assert.throws(() => headElements('<head><script>var a = 1;</head><body></body>'), /Unterminated <script element in <head>/);
	assert.throws(() => headElements('<head><!-- <meta charset="utf-8"></head>'), /Unterminated comment in <head>/);
});
