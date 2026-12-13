import { gzipSync } from 'node:zlib';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { once } from 'node:events';
import Koa from 'koa';
import { Test } from '@nestjs/testing';
import { jest } from '@jest/globals';
import { DI } from '@/di-symbols.js';
import { loadConfig } from '@/config.js';
import { MetaService } from '@/core/MetaService.js';
import { HttpRequestService } from '@/core/HttpRequestService.js';
import { LoggerService } from '@/core/LoggerService.js';
import { UrlPreviewService } from '@/server/web/UrlPreviewService.js';

// Node can decode but not encode these charsets, so the Japanese runs of encodedPage are stored as bytes.
const legacyBytes: Record<string, Record<'Shift_JIS' | 'EUC-JP', string>> = {
	'文字コードの試験ページ': { 'Shift_JIS': '95b68e9a8352815b836882cc8e8e8cb18379815b8357', 'EUC-JP': 'cab8bbfaa5b3a1bca5c9a4cebbeeb8b3a5daa1bca5b8' },
	'試験サイト': { 'Shift_JIS': '8e8e8cb1835483438367', 'EUC-JP': 'bbeeb8b3a5b5a5a4a5c8' },
	'これはにほんごのぶんしょうです': { 'Shift_JIS': '82b182ea82cd82c982d982f182b282cc82d482f182b582e582a482c582b7', 'EUC-JP': 'a4b3a4eca4cfa4cba4dba4f3a4b4a4cea4d6a4f3a4b7a4e7a4a6a4c7a4b9' },
};
// The kana-only description is the first non-ASCII text so that summaly's content sniffing (jschardet, which stops
// weighing EUC-JP kana pairs after the first multibyte-to-ASCII boundary) agrees with the declared charset.
const encodedPage = (declaration: string, charset: 'UTF-8' | 'Shift_JIS' | 'EUC-JP') => {
	const html = `<html><head>${declaration}<meta name="description" content="これはにほんごのぶんしょうです"><title>文字コードの試験ページ</title><meta property="og:site_name" content="試験サイト"></head><body></body></html>`;
	if (charset === 'UTF-8') return Buffer.from(html);
	return Buffer.concat(html.split(/([^ -~]+)/).map((part, index) => index % 2 ? Buffer.from(legacyBytes[part][charset], 'hex') : Buffer.from(part)));
};
const pages: Record<string, { type: string; body: string | Buffer; status?: number }> = {
	'/encoding/utf-8': { type: 'text/html; charset=utf-8', body: encodedPage('<meta charset="utf-8">', 'UTF-8') },
	'/encoding/shift_jis': { type: 'text/html; charset=Shift_JIS', body: encodedPage('<meta charset="Shift_JIS">', 'Shift_JIS') },
	'/encoding/shift_jis-http-equiv': { type: 'text/html', body: encodedPage('<meta http-equiv="Content-Type" content="text/html; charset=Shift_JIS">', 'Shift_JIS') },
	'/encoding/euc-jp': { type: 'text/html; charset=EUC-JP', body: encodedPage('<meta charset="EUC-JP">', 'EUC-JP') },
	'/meta/og': { type: 'text/html', body: '<html><head><title>Element title</title><meta name="description" content="Named description"><meta property="twitter:title" content="Twitter title"><meta property="twitter:description" content="Twitter description"><meta property="twitter:image" content="/twitter.png"><link rel="image_src" href="/image-src.png"><meta name="application-name" content="Application name"><link rel="icon" href="/icon-link.png"><meta property="og:title" content="First OG title"><meta property="og:title" content="Second OG title"><meta property="og:description" content="OG description"><meta property="og:image" content="/og.png"><meta property="og:site_name" content="OG site"><link rel="shortcut icon" href="/shortcut.png"></head></html>' },
	'/meta/twitter': { type: 'text/html', body: '<html><head><title>Element title</title><meta name="description" content="Named description"><meta property="twitter:title" content="Twitter title"><meta property="twitter:description" content="Twitter description"><meta property="twitter:image" content="/twitter.png"><link rel="image_src" href="/image-src.png"><meta name="application-name" content="Application name"><link rel="icon" href="/icon-link.png"></head></html>' },
	'/meta/twitter-name': { type: 'text/html', body: '<html><head><title>Element title</title><meta property="og:title" content=""><meta name="twitter:title" content="Named twitter title"><meta name="twitter:description" content="Named twitter description"><meta name="twitter:image" content="/named-twitter.png"><meta name="description" content="Named description"><link rel="apple-touch-icon" href="/apple-touch.png"></head></html>' },
	'/meta/player-card': { type: 'text/html', body: '<html><head><title>Player card</title><meta property="twitter:card" content="summary_large_image"><meta property="twitter:player" content="https://player.example/property"><meta name="twitter:player" content="https://player.example/name"><meta property="og:video" content="https://player.example/og"><meta property="twitter:player:width" content="640"><meta property="og:video:width" content="1280"><meta property="og:video:height" content="720"></head></html>' },
	'/meta/player-name': { type: 'text/html', body: '<html><head><title>Player name</title><meta name="twitter:player" content="https://player.example/name"><meta name="twitter:player:width" content="320"><meta name="twitter:player:height" content="180"><meta property="og:video" content="https://player.example/og"><meta property="og:video:width" content="1280"></head></html>' },
	'/meta/long': { type: 'text/html', body: `<html><head><title>${'A'.repeat(120)}</title><meta name="description" content="${'B'.repeat(310)}"></head></html>` },
	'/meta/empty': { type: 'text/html', body: '<html><body><p>No metadata</p></body></html>' },
	'/deep/messy.html': { type: 'text/html', body: '<!DOCTYPE html><HTML><HEAD><script>var fake = \'<meta property="og:title" content="From script">\';</script><!-- <meta property="og:description" content="From comment"> --><META PROPERTY="og:title" CONTENT="Fish &amp;amp; Chips &#x2014; &lt;b&gt;menu&lt;/b&gt;"><meta property=og:description content=Unquoted><meta property="og:site_name" content="Caf&eacute; &quot;Messy&quot;"><meta property="og:image" content="../img/photo.png"><LINK REL="icon" HREF="assets/fav.ico"><BODY><div><p>Unclosed<p>tags' },
	'/deep/assets/fav.ico': { type: 'text/plain', body: 'missing', status: 404 },
	'/deep/fallback.html': { type: 'text/html', body: '<html><head><title>\n  Tom &amp;amp; Jerry &#9731; | 127.0.0.1\n</title><meta name="description" content="Tom &amp;amp; Jerry &#9731; | 127.0.0.1"><link rel="image_src" href="//images.example/photo.png"><body><p>No closing tags' },
	'/gone': { type: 'text/html', body: '<html><head><title>Gone</title></head></html>', status: 404 },
};

describe('URL preview preserves metadata and rejects unsafe network/content', () => {
	let target: Server;
	let server: Server;
	let base: string;
	let targetBase: string;
	const paths: string[] = [];
	const metadata = { summalyProxy: null as string | null };
	const getJson = jest.fn<HttpRequestService['getJson']>();
	const network = new HttpRequestService({ ...loadConfig(), allowedPrivateNetworks: ['127.0.0.1/32'] });
	const logger = { info: jest.fn(), succ: jest.fn(), warn: jest.fn() };
	const module = Test.createTestingModule({ providers: [UrlPreviewService,
		{ provide: DI.config, useValue: { url: 'https://local.example' } }, { provide: DI.usersRepository, useValue: {} },
		{ provide: MetaService, useValue: { fetch: async () => metadata } },
		{ provide: HttpRequestService, useValue: { httpAgent: network.httpAgent, httpsAgent: network.httpsAgent, getJson } },
		{ provide: LoggerService, useValue: { getLogger: () => logger } },
	] }).compile();
	beforeAll(async () => {
		target = createServer((req, res) => {
			paths.push(req.url ?? '');
			if (req.url === '/gzip-length' || req.url === '/gzip-expanded') {
				const limit = 10 * 1024 * 1024;
				res.setHeader('Content-Type', 'text/html');
				res.setHeader('Content-Encoding', 'gzip');
				if (req.url === '/gzip-length') {
					res.setHeader('Content-Length', limit + 1);
					res.flushHeaders();
					// Send no body. A client waiting for data must fail the warning assertion.
					res.setTimeout(1500, () => res.destroy());
				} else {
					const body = gzipSync(Buffer.alloc(limit + 1, 32));
					res.setHeader('Content-Length', body.length);
					res.end(body);
				}
				return;
			}
			if (req.url === '/redirect-private') {
				res.writeHead(302, { location: 'http://127.0.0.2/private' }).end();
				return;
			}
			if (req.url === '/large' || req.url === '/chunked') {
				res.setHeader('content-type', 'text/html');
				if (req.url === '/large') {
					res.setHeader('content-length', 10 * 1024 * 1024 + 1);
					res.flushHeaders();
					return;
				}
				res.write('<title>oversize</title>');
				res.end(Buffer.alloc(10 * 1024 * 1024, 32));
				return;
			}
			const page = pages[req.url ?? ''];
			if (page) { res.writeHead(page.status ?? 200, { 'content-type': page.type }).end(page.body); return; }
			res.setHeader('content-type', req.url === '/article' ? 'text/html; charset=utf-8' : 'image/png');
			res.end(req.url === '/article' ? '<html><title>Article 日本語</title><meta property="og:description" content="Some &amp; text"><meta property="og:site_name" content="Site"><meta property="og:image" content="/image.png"><meta property="twitter:player" content="https://player.example/embed?keep=1"><meta property="twitter:player:width" content="640"><meta property="twitter:player:height" content="360"><link rel="icon" href="/icon.png"></html>' : 'image');
		});
		target.listen(0, '127.0.0.1'); await once(target, 'listening');
		const targetAddress = target.address(); if (!targetAddress || typeof targetAddress === 'string') throw new Error('TCP fixture required');
		targetBase = `http://127.0.0.1:${targetAddress.port}`;
		const app = new Koa(); app.use(ctx => (module.then(m => m.get(UrlPreviewService).handle(ctx))));
		await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
		const address = server.address(); if (!address || typeof address === 'string') throw new Error('TCP fixture required'); base = `http://127.0.0.1:${address.port}`;
	});
	afterAll(async () => {
		network.httpAgent.destroy(); network.httpsAgent.destroy();
		await Promise.all([target, server].map(value => new Promise<void>((resolve, reject) => value.close(error => error ? reject(error) : resolve()))));
		await (await module).close();
	});
	beforeEach(() => { paths.splice(0); metadata.summalyProxy = null; getJson.mockReset(); logger.warn.mockClear(); });
	const fetchPreview = (url = `${targetBase}/article`) => fetch(`${base}/url?url=${encodeURIComponent(url)}`).then(res => res.json());
	it('retains v12 scraping, Unicode, entities, dimensions and proxy image URLs', async () => {
		const summary = await fetchPreview();
		expect(logger.warn.mock.calls).toEqual([]);
		expect(summary).toEqual({ title: 'Article 日本語', description: 'Some & text', sitename: 'Site', sensitive: false,
			url: `${targetBase}/article`, icon: `https://local.example/proxy/preview.webp?url=${encodeURIComponent(targetBase + '/icon.png')}&preview=1`,
			thumbnail: `https://local.example/proxy/preview.webp?url=${encodeURIComponent(targetBase + '/image.png')}&preview=1`,
			player: { url: 'https://player.example/embed?keep=1', width: 640, height: 360 } });
		expect(paths).toContain('/article'); expect(paths).toContain('/icon.png');
	});
	it('applies the guarded agents to the scraper before any private request is made', async () => {
		expect(await fetchPreview('http://127.0.0.2/private')).toEqual({}); expect(paths).toEqual([]);
		expect(logger.warn.mock.calls.flat().join(' ')).toContain('Blocked outbound address: 127.0.0.2');
	});
	it.each(['javascript:alert(1)', 'data:text/html,script', 'ftp://example.com/x', 'file:///etc/passwd', 'not a URL'])('rejects unsafe preview media/player %s', async url => {
		metadata.summalyProxy = 'https://proxy.example'; getJson.mockResolvedValue({ title: 'Example', url: 'https://article.example/', icon: url, thumbnail: url, player: { url, width: 640, height: 360 } });
		expect(await fetchPreview()).toEqual({ title: 'Example', url: 'https://article.example/', icon: null, thumbnail: null, player: { url: null, width: 640, height: 360 } });
	});
	it.each([
		['/gzip-length', 'on response'],
		['/gzip-expanded', 'on download'],
	])('checks compressed and expanded size limits for %s', async (path, phase) => {
		expect(await fetchPreview(targetBase + path)).toEqual({});
		expect(paths).toEqual([path]);
		expect(logger.warn.mock.calls.flat().join(' ')).toContain('maxSize exceeded ' + phase);
	});

	it.each(['/large', '/chunked', '/redirect-private'])('rejects unsafe or oversized preview %s', async path => {
		expect(await fetchPreview(targetBase + path)).toEqual({});
		expect(paths).toEqual([path]);
		expect(logger.warn).toHaveBeenCalled();
		if (path === '/redirect-private') expect(logger.warn.mock.calls.flat().join(' ')).toContain('Blocked outbound address: 127.0.0.2');
	});

	it('retains safe proxy responses byte for byte apart from existing image wrapping', async () => {
		metadata.summalyProxy = 'https://proxy.example';
		const summary = { title: 'Example', url: 'https://article.example/', icon: null, thumbnail: null, player: { url: 'https://player.example/?keep=1#fragment', width: 0, height: null } };
		getJson.mockResolvedValue(summary); expect(await fetchPreview()).toEqual(summary);
	});

	const proxied = (url: string) => `https://local.example/proxy/preview.webp?url=${encodeURIComponent(url)}&preview=1`;
	const scraped = (path: string, fields: Record<string, unknown>) => ({ description: null, sitename: '127.0.0.1', sensitive: false, url: `${targetBase}${path}`,
		icon: proxied(`${targetBase}/favicon.ico`), thumbnail: null, player: { url: null, width: null, height: null }, ...fields });
	const requestPreview = (search: string) => fetch(`${base}/url${search}`);

	describe('character encodings', () => {
		it.each(['/encoding/utf-8', '/encoding/shift_jis', '/encoding/shift_jis-http-equiv', '/encoding/euc-jp'])('decodes %s into the same Unicode summary', async path => {
			expect(await fetchPreview(`${targetBase}${path}`)).toEqual(scraped(path, { title: '文字コードの試験ページ', description: 'これはにほんごのぶんしょうです', sitename: '試験サイト' }));
			expect(logger.warn.mock.calls).toEqual([]);
		});
	});

	describe('metadata precedence', () => {
		it('prefers the first og:* value, og:site_name and a shortcut icon over Twitter, <title>, named metas and image links', async () => {
			expect(await fetchPreview(`${targetBase}/meta/og`)).toEqual(scraped('/meta/og', { title: 'First OG title', description: 'OG description', sitename: 'OG site',
				thumbnail: proxied(`${targetBase}/og.png`), icon: proxied(`${targetBase}/shortcut.png`) }));
			expect(paths).toEqual(['/meta/og', '/shortcut.png']);
		});
		it('falls back to property="twitter:*", application-name and rel="icon" without og:*', async () => {
			expect(await fetchPreview(`${targetBase}/meta/twitter`)).toEqual(scraped('/meta/twitter', { title: 'Twitter title', description: 'Twitter description', sitename: 'Application name',
				thumbnail: proxied(`${targetBase}/twitter.png`), icon: proxied(`${targetBase}/icon-link.png`) }));
		});
		it('ignores an empty og:title and name="twitter:*" text and images, falling back to <title>, the description meta and apple-touch-icon', async () => {
			expect(await fetchPreview(`${targetBase}/meta/twitter-name`)).toEqual(scraped('/meta/twitter-name', { title: 'Element title', description: 'Named description',
				thumbnail: proxied(`${targetBase}/apple-touch.png`) }));
		});
		it('skips twitter:player for summary_large_image cards but keeps the Twitter width over og:video:*', async () => {
			expect(await fetchPreview(`${targetBase}/meta/player-card`)).toEqual(scraped('/meta/player-card', { title: 'Player card',
				player: { url: 'https://player.example/og', width: 640, height: 720 } }));
		});
		it('accepts name="twitter:player" and its dimensions ahead of og:video', async () => {
			expect(await fetchPreview(`${targetBase}/meta/player-name`)).toEqual(scraped('/meta/player-name', { title: 'Player name',
				player: { url: 'https://player.example/name', width: 320, height: 180 } }));
		});
	});

	describe('messy HTML', () => {
		it('reads uppercase, unquoted and doubly encoded metadata, ignores script/comment markup and retries a relative icon from the root', async () => {
			expect(await fetchPreview(`${targetBase}/deep/messy.html`)).toEqual(scraped('/deep/messy.html', { title: 'Fish & Chips — <b>menu</b>', description: 'Unquoted',
				sitename: 'Café "Messy"', thumbnail: proxied(`${targetBase}/img/photo.png`), icon: proxied(`${targetBase}/assets/fav.ico`) }));
			expect(paths).toEqual(['/deep/messy.html', '/deep/assets/fav.ico', '/assets/fav.ico']);
		});
		it('trims and doubly decodes <title>, drops a description equal to it, strips the host suffix and resolves protocol-relative images', async () => {
			expect(await fetchPreview(`${targetBase}/deep/fallback.html`)).toEqual(scraped('/deep/fallback.html', { title: 'Tom & Jerry ☃',
				thumbnail: proxied('http://images.example/photo.png') }));
		});
		it('clips titles at 100 and descriptions at 300 characters', async () => {
			expect(await fetchPreview(`${targetBase}/meta/long`)).toEqual(scraped('/meta/long', { title: `${'A'.repeat(100)}...`, description: `${'B'.repeat(300)}...` }));
		});
		it('titles a page without metadata with its host name', async () => {
			expect(await fetchPreview(`${targetBase}/meta/empty`)).toEqual(scraped('/meta/empty', { title: '127.0.0.1' }));
		});
	});

	describe('response caching', () => {
		it('caches a scraped summary for 7 days as JSON', async () => {
			const res = await requestPreview(`?url=${encodeURIComponent(`${targetBase}/article`)}`);
			expect([res.status, res.headers.get('cache-control'), res.headers.get('content-type')]).toEqual([200, 'max-age=604800, immutable', 'application/json; charset=utf-8']);
			expect(await res.json()).toMatchObject({ title: 'Article 日本語' });
		});
		it('caches a proxied summary for 7 days and requests it in the default language', async () => {
			metadata.summalyProxy = 'https://proxy.example'; getJson.mockResolvedValue({ title: 'Example', url: 'https://article.example/' });
			const res = await requestPreview(`?url=${encodeURIComponent(`${targetBase}/article`)}`);
			expect([res.status, res.headers.get('cache-control'), res.headers.get('content-type')]).toEqual([200, 'max-age=604800, immutable', 'application/json; charset=utf-8']);
			expect(await res.json()).toEqual({ title: 'Example', url: 'https://article.example/', icon: null, thumbnail: null });
			expect(getJson.mock.calls).toEqual([[`https://proxy.example?url=${encodeURIComponent(`${targetBase}/article`)}&lang=ja-JP`]]);
		});
		it.each<[string, () => string]>([
			['an HTTP error status', () => `${targetBase}/gone`],
			['a non-HTML content type', () => `${targetBase}/icon.png`],
			['a blocked address', () => 'http://127.0.0.2/private'],
			['an invalid proxy summary', () => { metadata.summalyProxy = 'https://proxy.example'; getJson.mockResolvedValue({ title: 1 }); return `${targetBase}/article`; }],
			['a proxy failure', () => { metadata.summalyProxy = 'https://proxy.example'; getJson.mockRejectedValue(new Error('proxy down')); return `${targetBase}/article`; }],
		])('answers %s with an empty object cached for 1 day', async (_case, prepare) => {
			const res = await requestPreview(`?url=${encodeURIComponent(prepare())}`);
			expect([res.status, res.headers.get('cache-control'), res.headers.get('content-type'), await res.text()]).toEqual([200, 'max-age=86400, immutable', 'text/plain; charset=utf-8', '{}']);
			expect(logger.warn.mock.calls.flat().join(' ')).toContain('Failed to get preview of');
		});
		it.each(['', '?url=a&url=b', '?url=x&lang=a&lang=b'])('rejects the query %p with an uncached 400', async search => {
			const res = await requestPreview(search);
			expect([res.status, res.headers.get('cache-control')]).toEqual([400, null]);
			expect(getJson).not.toHaveBeenCalled(); expect(paths).toEqual([]);
		});
	});
});
