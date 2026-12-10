import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { root } from '../harness.mjs';
import { imageFacts } from '../image-facts.mjs';
import { corpus, corpusDir } from '../media-corpus.mjs';
import { alphaCoverage, decodePng } from '../png-pixels.mjs';
import { remoteActor } from '../remote-actor.mjs';

/**
 * The local media proxy (/proxy) with the URLs the client and the server build
 * for it (remote custom emojis, the static, preview and badge variants, the
 * crop dialog), and drive/files/create with every file of the media corpus
 * (media-corpus.mjs).
 *
 * Every user, remote actor, host and loopback path is prefixed with "wmmedia"
 * or "wm-media" so it cannot meet another domain's fixtures. The remote actor
 * is never followed and its note has no attachment, so no
 * following row and no remote file is stored; /proxy itself writes nothing to
 * the database, and no job is captured. Images the application converts are
 * recorded by their format, dimensions and alpha, and badges by their alpha
 * coverage, because their bytes depend on the image library version; bytes are
 * compared only where a route returns its input unchanged, and the
 * comparison is recorded as a boolean. Video thumbnails need ffmpeg.
 */
const AS = 'https://www.w3.org/ns/activitystreams';
const PUBLIC = `${AS}#Public`;
const mediaPath = '/wm-media';
const remoteHost = 'wm-media.example.invalid';
const emojiName = 'wmmediaemoji';
// The origin of a page on another site that embeds an image through /proxy.
const pageOrigin = 'https://origin.example.invalid';
// An address outside the private networks the fixture allows.
const outsideAllowedNetworks = 'http://10.255.255.1/x.png';
const resources = resolve(root, 'packages/backend/test/resources');

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const maskVersion = agent => agent?.replace(/^Misskey\/\S+/, 'Misskey/<version>') ?? null;
const query = params => new URLSearchParams(params).toString();

/** Format, dimensions and alpha of an image body; null for a body imageFacts does not read (other formats, error pages, empty bodies). */
function imageView(bytes) {
	try {
		const { format, width, height, alpha } = imageFacts(bytes);
		return { format, width, height, alpha };
	} catch {
		return null;
	}
}

/** The share of visible pixels of a badge PNG, rounded down to tenths, or why the PNG is not decoded. */
function badgeCoverage(bytes) {
	try {
		return alphaCoverage(decodePng(bytes));
	} catch (error) {
		return { undecoded: error.message };
	}
}

/** Which stored URL of a drive file row a packed URL is. */
const storedUrlKind = (url, row) => url == null ? null
	: url === row.thumbnailUrl ? 'thumbnail'
	: url === row.webpublicUrl ? 'webpublic'
	: url === row.url ? 'original'
	: 'other';

/**
 * Serves the corpus, three test resources (also as emoji.png), an HTML page
 * and a redirect under /wm-media/ on the loopback server, and aliases the
 * URL-encoded loopback origin, which /proxy URLs carry in their query.
 * Resolves to the served bytes by file name. Unrouted paths answer 404.
 */
async function prepare(ctx) {
	ctx.alias(encodeURIComponent(ctx.loopback.origin), 'loopback-encoded');
	const sources = new Map();
	for (const { file, declaredType } of corpus) sources.set(file, { type: declaredType, body: await readFile(resolve(corpusDir, file)) });
	for (const [file, type] of [['with-alpha.png', 'image/png'], ['Lenna.png', 'image/png'], ['image.svg', 'image/svg+xml']]) {
		sources.set(file, { type, body: await readFile(resolve(resources, file)) });
	}
	sources.set('emoji.png', sources.get('with-alpha.png'));
	sources.set('page.html', { type: 'text/html; charset=utf-8', body: Buffer.from('<!doctype html><title>wm media</title><p>not an image</p>') });
	for (const [file, { type, body }] of sources) ctx.loopback.route('GET', `${mediaPath}/${file}`, { type, body });
	ctx.loopback.route('GET', `${mediaPath}/redirect.png`, { status: 302, headers: { location: outsideAllowedNetworks } });
	return new Map([...sources].map(([file, { body }]) => [file, body]));
}

/**
 * GETs `path` of the application as an image request from a page on another
 * origin. Returns the recorded part (status, content type, normalized headers,
 * the image facts of the body and, with `source`, whether the body is exactly
 * those bytes) and the body.
 */
async function proxy(ctx, path, { source } = {}) {
	const response = await fetch(`${ctx.f.base}${path}`, { headers: { origin: pageOrigin }, redirect: 'manual', signal: AbortSignal.timeout(45000) });
	const body = Buffer.from(await response.arrayBuffer());
	await ctx.f.idle();
	const observed = {
		status: response.status,
		contentType: response.headers.get('content-type'),
		headers: ctx.o.responseHeaders(response.headers),
		facts: imageView(body),
	};
	if (source) observed.sameBytes = sha256(body) === sha256(source);
	return { observed, body };
}

/** The image format of the body at an application URL; null when it is not read as an image or the URL is not the application's. */
async function formatAt(ctx, url) {
	if (!url.startsWith(`${ctx.f.base}/`)) return null;
	const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
	const body = Buffer.from(await response.arrayBuffer());
	await ctx.f.idle();
	return response.ok ? imageView(body)?.format ?? null : null;
}

/** drive/files/create with one file; resolves to the call's { status, body }. */
function upload(ctx, user, bytes, name, type) {
	const form = new FormData();
	form.set('file', new Blob([bytes], { type }), name);
	return ctx.call('drive/files/create', form, user);
}

/** Upload with a bounded timeout so an unsettled handler (e.g. corrupt PNG blurhash callback) is recorded instead of aborting the suite. */
async function uploadBounded(ctx, user, bytes, name, type, timeoutMs) {
	const form = new FormData();
	form.set('file', new Blob([bytes], { type }), name);
	form.set('i', user.token);
	try {
		const response = await fetch(`${ctx.f.base}/api/drive/files/create`, {
			method: 'POST',
			body: form,
			signal: AbortSignal.timeout(timeoutMs),
		});
		const text = await response.text();
		await ctx.f.idle();
		let body;
		try { body = text ? JSON.parse(text) : null; } catch { body = text; }
		return { timedOut: false, status: response.status, body };
	} catch (error) {
		if (error?.name !== 'TimeoutError') throw error;
		await ctx.f.idle();
		return { timedOut: true };
	}
}

export default {
	name: 'media',
	scenarios(ctx) {
		let prepared;
		const ready = () => prepared ??= prepare(ctx);
		const mediaUrl = file => `${ctx.loopback.origin}${mediaPath}/${file}`;
		return [
			{
				name: 'remote emoji URLs point at the local proxy',
				phase: 'normal',
				run: async () => {
					const sources = await ready();
					const actor = await remoteActor(ctx.f, {
						id: ctx.alias('wmmediaremote01', 'u:wm:media-remote'), instanceId: 'wmmediainst01', username: 'wmmediaremote', host: remoteHost,
						template: ctx.seed.users.stranger.id, inbox: ctx.queues.inbox,
					});
					const noteUri = `https://${remoteHost}/notes/wm-media-emoji`;
					const published = new Date().toISOString();
					await actor.post({
						'@context': AS, id: `${noteUri}/activity`, type: 'Create', actor: actor.uri, published, to: [PUBLIC], cc: [],
						object: {
							id: noteUri, type: 'Note', attributedTo: actor.uri, to: [PUBLIC], cc: [], published, attachment: [],
							content: `<p>:${emojiName}:</p>`,
							tag: [{ type: 'Emoji', name: `:${emojiName}:`, icon: { type: 'Image', mediaType: 'image/png', url: mediaUrl('emoji.png') } }],
						},
					});
					// The inbox worker can finish before the note row is visible.
					const noteId = await ctx.eventually(async () => {
						const [row] = await ctx.sql('SELECT id FROM note WHERE uri = $1', [noteUri]);
						assert.ok(row, 'remote note stored');
						return row.id;
					}, 'remote note stored');
					ctx.alias(noteId, 'n:wm:media-emoji');
					const emoji = await ctx.sql('SELECT name, host, uri, "originalUrl", "publicUrl" FROM emoji WHERE host = $1 ORDER BY name', [remoteHost]);
					const shown = await ctx.call('notes/show', { noteId });
					const emojis = shown.body?.emojis ?? null;
					const url = emojis?.[0]?.url;
					const local = typeof url === 'string' && url.startsWith(`${ctx.f.base}/`);
					return {
						emoji,
						shown: { status: shown.status, emojis },
						proxied: local ? (await proxy(ctx, url.slice(ctx.f.base.length), { source: sources.get('emoji.png') })).observed : null,
					};
				},
			},
			{
				// URL shapes of the client's static image URLs, the server's URL previews and the crop dialog.
				name: 'proxy variants used by the client',
				phase: 'normal',
				run: async () => {
					const sources = await ready();
					const variant = async (dummy, params, source) => (await proxy(ctx, `/proxy/${dummy}?${query(params)}`, { source })).observed;
					const badge = async file => {
						const { observed, body } = await proxy(ctx, `/proxy/badge.png?${query({ url: mediaUrl(file), badge: '1' })}`);
						return { ...observed, coverage: observed.status === 200 ? badgeCoverage(body) : null };
					};
					const result = {};
					result.static = {
						lenna: await variant('static.webp', { url: mediaUrl('Lenna.png'), static: '1' }),
						withAlpha: await variant('static.webp', { url: mediaUrl('with-alpha.png'), static: '1' }),
					};
					result.preview = { lenna: await variant('preview.webp', { url: mediaUrl('Lenna.png'), preview: '1' }) };
					result.unchanged = {
						lenna: await variant('image.png', { url: mediaUrl('Lenna.png') }, sources.get('Lenna.png')),
						withAlpha: await variant('image.png', { url: mediaUrl('with-alpha.png') }, sources.get('with-alpha.png')),
					};
					result.badge = { lenna: await badge('Lenna.png'), flat: await badge('flat.png'), html: await badge('page.html') };
					result.svg = await variant('image.webp', { url: mediaUrl('image.svg') });
					result.html = await variant('image.png', { url: mediaUrl('page.html') });
					result.upstreamMissing = await variant('image.png', { url: mediaUrl('missing.png') });
					result.redirectOutsideAllowedNetworks = await variant('image.png', { url: mediaUrl('redirect.png') });
					result.repeatedUrl = await variant('image.png', [['url', mediaUrl('Lenna.png')], ['url', mediaUrl('with-alpha.png')]]);
					result.corpusStatic = {};
					for (const file of ['static.webp', 'animated.webp', 'image.avif', 'image.bmp', 'image.tiff']) {
						result.corpusStatic[file] = await variant('static.webp', { url: mediaUrl(file), static: '1' });
					}
					// The crop dialog proxies a drive file of the instance itself.
					const cropper = await ctx.signup('mediacrop');
					const cropBytes = ctx.uniquePng('wm media crop');
					const uploaded = await upload(ctx, cropper, cropBytes, 'crop.png', 'image/png');
					assert.equal(uploaded.status, 200, `drive/files/create crop.png: ${JSON.stringify(uploaded.body).slice(0, 300)}`);
					ctx.alias(uploaded.body.id, 'f:wm:media-crop');
					result.crop = await variant('image.webp', { url: uploaded.body.url }, cropBytes);
					return result;
				},
			},
			{
				// The User-Agent /proxy sends upstream.
				name: 'proxy sends its User-Agent upstream',
				phase: 'normal',
				run: async () => {
					await ready();
					const before = ctx.loopback.requests.length;
					const { observed } = await proxy(ctx, `/proxy/image.png?${query({ url: mediaUrl('Lenna.png') })}`);
					const fromMedia = entry => entry.path.startsWith(`${mediaPath}/`);
					const upstream = ctx.loopback.requests.slice(before).filter(fromMedia);
					assert.ok(upstream.length > 0, '/proxy did not request the loopback source');
					return {
						status: observed.status,
						upstream: upstream.map(entry => ({ method: entry.method, path: entry.path, userAgent: maskVersion(entry.headers['user-agent']) })),
						// Every request to the media sources in this run, including the earlier scenarios'.
						userAgents: [...new Set(ctx.loopback.requests.filter(fromMedia).map(entry => maskVersion(entry.headers['user-agent'])))].sort(),
					};
				},
			},
			{
				name: 'drive/files/create accepts the media corpus',
				phase: 'normal',
				run: async () => {
					// Without ffmpeg and ffprobe, video uploads have no thumbnail; that must not become the baseline.
					for (const tool of ['ffmpeg', 'ffprobe']) {
						const check = spawnSync(tool, ['-version'], { stdio: 'ignore' });
						assert.equal(check.status, 0, `${tool} -version did not succeed (${check.error?.message ?? `status ${check.status}`}); video thumbnails need ${tool}`);
					}
					const user = await ctx.signup('media');
					const uploads = {};
					const ids = [];
					for (const { file, name, declaredType } of corpus) {
						const bytes = await readFile(resolve(corpusDir, file));
						const mark = await ctx.runtimeErrors.snapshot();
						const response = file === 'broken-ihdr.png'
							? await uploadBounded(ctx, user, bytes, name, declaredType, 2500)
							: await upload(ctx, user, bytes, name, declaredType);
						if (response.timedOut) {
							const runtimeErrors = await ctx.eventually(async () => {
								const found = await ctx.runtimeErrors.since(mark);
								assert.ok(found.length > 0, 'broken-ihdr.png runtime error');
								return found;
							}, 'broken-ihdr.png runtime error');
							const [{ n }] = await ctx.sql('SELECT count(*)::int AS n FROM drive_file WHERE "userId" = $1 AND name = $2', [user.id, name]);
							uploads[file] = { timedOut: true, storedRows: n, runtimeErrors };
							continue;
						}
						const runtimeErrors = await ctx.runtimeErrors.since(mark);
						if (response.status !== 200) {
							uploads[file] = { status: response.status, body: ctx.errorBody(response.body), runtimeErrors };
							continue;
						}
						const packed = response.body;
						ids.push(ctx.alias(packed.id, `f:wm:media-${file}`));
						const [row] = await ctx.sql('SELECT url, "thumbnailUrl", "webpublicUrl" FROM drive_file WHERE id = $1', [packed.id]);
						uploads[file] = {
							status: response.status,
							type: packed.type,
							name: packed.name,
							size: packed.size,
							md5: packed.md5,
							properties: packed.properties,
							hasBlurhash: packed.blurhash != null,
							// Generated alternatives; the packed thumbnailUrl falls back to the original for some image types.
							hasThumbnail: row.thumbnailUrl != null,
							hasWebpublic: row.webpublicUrl != null,
							packedThumbnail: storedUrlKind(packed.thumbnailUrl, row),
							// Only the format: thumbnail bytes and video frame sizes depend on the image library and ffmpeg.
							thumbnailFormat: packed.thumbnailUrl ? await formatAt(ctx, packed.thumbnailUrl) : null,
							runtimeErrors,
						};
					}
					assert.equal(new Set(ids).size, ids.length, 'two corpus uploads returned the same drive file');
					return uploads;
				},
			},
		];
	},
};
