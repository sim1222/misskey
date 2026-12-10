import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { root } from './harness.mjs';
import { embeddedAids } from './aid.mjs';
import { appVersion } from './observations.mjs';
import { fixtureQueues } from './remote-actor.mjs';
import { capture, remove } from './queue-tools.mjs';
import { alphaCoverage, decodePng, sampleGrid } from './png-pixels.mjs';
import { headElements } from './html-head.mjs';

// gen-identicon.ts draws 5×5 cells of 12.8 px on a 128 px canvas inside a 32 px margin. Sampling the
// 5×5 cell centers inside that margin stays at least 5 px away from every anti-aliased cell edge.
const identiconCells = 5;
const identiconMargin = 32;

const acceptHeaders = [
	['activity', 'application/activity+json', 'activity'],
	['activity or any', 'application/activity+json, */*', 'activity'],
	['html or any', 'text/html, */*', 'html'],
	['any', '*/*', 'html'],
	['activitystreams profile', 'application/ld+json; profile="https://www.w3.org/ns/activitystreams"', 'activity'],
];

/** Connection-level headers that `o.http` leaves out of `observe.headerNames`. */
const transportHeaders = ['date', 'connection', 'keep-alive', 'transfer-encoding'];

/** What a negotiated response carries, without the content that other observations record. */
function bodyKind(bytes, response) {
	if (bytes.length === 0) return 'empty';
	const type = response.headers.get('content-type') ?? '';
	if (/^application\/(activity|ld)\+json/.test(type)) return `activity ${JSON.parse(bytes.toString()).type}`;
	if (type.startsWith('text/html')) return 'html';
	if (type.startsWith('text/plain')) return 'text';
	return `other ${type}`;
}

/** The palette and the cell grid of an identicon PNG, not its bytes, which depend on the PNG encoder. */
function identiconBody(bytes) {
	const image = decodePng(bytes);
	const { palette, grid } = sampleGrid(image, identiconCells, { margin: identiconMargin });
	return { width: image.width, height: image.height, palette, grid };
}

/** The size and the share of non-transparent pixels of a badge PNG, not its bytes, which depend on the SVG renderer and the PNG encoder. */
function badgeBody(bytes) {
	const image = decodePng(bytes);
	return { width: image.width, height: image.height, alphaCoverage: alphaCoverage(image) };
}

/** The client's `char2fileName` (packages/client/src/scripts/twemoji-base.ts), unchanged. */
function char2fileName(char) {
	let codes = Array.from(char).map(x => x.codePointAt(0)?.toString(16));
	if (!codes.includes('200d')) codes = codes.filter(x => x !== 'fe0f');
	codes = codes.filter(x => x && x.length);
	return codes.join('-');
}

/**
 * The SVG file names that the client derives with `char2fileName` from the
 * emoji of its picker list (packages/client/src/emojilist.json) and that are
 * missing from the directory the backend serves `/twemoji/*.svg` and renders
 * `/twemoji-badge/*.png` from, sorted.
 */
async function twemojiMissingFromBackend() {
	const emojis = JSON.parse(await readFile(resolve(root, 'packages/client/src/emojilist.json'), 'utf8'));
	// ClientServerService resolves it from packages/backend/built/server/web.
	const served = new Set(await readdir(resolve(root, 'packages/backend/node_modules/@discordapp/twemoji/dist/svg')));
	assert.ok(served.has('2764.svg'), 'The backend twemoji directory must hold the heart that the other observations request');
	const names = new Set(emojis.map(emoji => `${char2fileName(emoji.char)}.svg`));
	return { emoji: emojis.length, missing: [...names].filter(name => !served.has(name)).sort() };
}

/** The `content` of the first `<meta>` in `headElements` output whose `attribute` is `value`. */
function metaContent(elements, attribute, value) {
	return elements.find(element => element.tag === 'meta' && element.attributes?.[attribute] === value)?.attributes.content;
}

/**
 * Observes the web layer outside `/api`: the `<head>` of server-rendered
 * pages, redirects, static routes (twemoji and its badges among them),
 * identicons, the Accept negotiation between ActivityPub and HTML, and the
 * ActivityPub rendering and deliveries of local notes addressed to the remote
 * peer (`notesAddressedToPeer`). Every key starts with `web `.
 *
 * The writes it needs (a remote note, a gallery post, carol's noCrawle
 * setting and those local notes) are undone again, and the aliases it adds are forgotten, so
 * observations recorded after it keep their `id-N` labels. `started` (default
 * `o.started`) bounds the ids that must not appear without an alias.
 */
export async function webPages(f, o, { alice, bob, carol, peer }, { started } = {}) {
	const since = started ?? o.started;
	assert.equal(typeof since, 'number', 'webPages needs the time the fixture started');
	const savedAliases = new Map(o.aliases);
	const [inbox, deliver] = fixtureQueues(f, ['inbox', 'deliver']);

	const verify = key => assert.deepEqual(embeddedAids(o.values[key], since, Date.now()), [], `${key}: ids without an alias were recorded`);
	const observe = async (name, path, expected, { body, ...init } = {}) => {
		const key = `web ${name}`;
		const parsed = await o.http(key, path, expected, { ...init, observe: { headers: true, headerNames: true, body } });
		verify(key);
		return parsed;
	};
	const call = async (endpoint, params, user, expected = 200) => {
		const response = await fetch(`${f.base}/api/${endpoint}`, {
			method: 'POST', headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ ...params, ...(user ? { i: user.token } : {}) }), signal: AbortSignal.timeout(15000),
		});
		const text = await response.text();
		await f.idle();
		assert.equal(response.status, expected, `${endpoint}: ${text.slice(0, 500)}`);
		return text ? JSON.parse(text) : null;
	};
	const one = async (sql, params) => {
		const { rows } = await f.db.query(sql, params);
		assert.equal(rows.length, 1, `Expected one row: ${sql}`);
		return rows[0];
	};
	// Replaces the numbered aliases that recording gave these ids upstream; the aliases are restored at the end.
	const label = (value, name) => {
		const existing = o.aliases.get(value);
		if (value != null && (existing === undefined || /^<id-\d+>$/.test(existing))) o.alias(value, name);
		return value;
	};

	try {
		const { version } = await call('meta', {});
		assert.equal(version, appVersion, 'meta.version must match package.json');
		/** Records the `<head>` of a server-rendered page and returns its elements and the response, unnormalized. */
		const head = async (name, path) => {
			let captured;
			await observe(name, path, 200, {
				body: (bytes, response) => {
					captured = { elements: headElements(new TextDecoder().decode(bytes), { version }), response };
					return captured.elements;
				},
			});
			return captured;
		};

		const notes = {};
		for (const visibility of ['public', 'home', 'followers', 'specified']) {
			notes[visibility] = (await one('SELECT id FROM note WHERE "userId"=$1 AND visibility=$2 AND text LIKE $3', [alice.id, visibility, `contract ${visibility} %`])).id;
			label(notes[visibility], `web-${visibility}-note`);
		}
		const cwNote = await one(`SELECT id, cw, text FROM note WHERE "userId"=$1 AND cw='content warning' AND "fileIds" <> '{}'`, [alice.id]);
		label(cwNote.id, 'web-cw-note');
		const renote = await one('SELECT id FROM note WHERE "userId"=$1 AND "renoteId"=$2 AND text IS NULL', [bob.id, notes.public]);
		label(renote.id, 'web-pure-renote');
		const reply = await one('SELECT id FROM note WHERE "userId"=$1 AND "replyId"=$2', [bob.id, notes.public]);
		label(reply.id, 'web-reply');
		const clip = await one('SELECT id FROM clip WHERE "userId"=$1 AND name=$2', [alice.id, 'updated clip']);
		label(clip.id, 'web-clip');
		const page = await one('SELECT id FROM page WHERE "userId"=$1 AND name=$2', [alice.id, 'contract']);
		label(page.id, 'web-page');
		const channel = await one('SELECT id FROM channel WHERE "userId"=$1 AND name=$2', [alice.id, 'updated channel']);
		label(channel.id, 'web-channel');
		const file = await one('SELECT id FROM drive_file WHERE "userId"=$1 AND name=$2', [alice.id, '日本語.png']);
		const gallery = await call('gallery/posts/create', { title: 'web gallery', description: 'web gallery description', fileIds: [file.id] }, alice);
		label(gallery.id, 'web-gallery');
		const remoteNote = await postRemoteNote(f, peer, inbox);
		label(remoteNote.id, 'web-remote-note');
		await call('i/update', { noCrawle: true }, carol);

		await head('ssr root', '/');
		for (const visibility of ['public', 'home', 'followers', 'specified']) await head(`ssr ${visibility} note`, `/notes/${notes[visibility]}`);
		const cw = await head('ssr note with attachment and cw', `/notes/${cwNote.id}`);
		for (const [attribute, value] of [['name', 'description'], ['property', 'og:description']]) {
			const summary = metaContent(cw.elements, attribute, value);
			assert.ok(summary?.includes(cwNote.cw), `${value} of a CW note shows the CW`);
			assert.ok(!summary.includes(cwNote.text), `${value} of a CW note hides the text`);
		}
		const renotePage = await head('ssr pure renote', `/notes/${renote.id}`);
		assert.equal(metaContent(renotePage.elements, 'name', 'robots'), 'noindex', 'A pure renote page is not indexed');
		await head('ssr reply', `/notes/${reply.id}`);
		const remoteNotePage = await head('ssr remote note', `/notes/${remoteNote.id}`);
		assert.equal(metaContent(remoteNotePage.elements, 'name', 'robots'), 'noindex', 'A remote note page is not indexed');
		await head('ssr user', '/@regalice');
		const noCrawle = await head('ssr user who asked not to be crawled', '/@regcarol');
		assert.equal(metaContent(noCrawle.elements, 'name', 'robots'), 'noindex', 'A noCrawle user page is not indexed');
		await head('ssr user sub page', '/@regalice/notes');
		const remoteUser = await head('ssr remote user', '/@regremote@peer.example.invalid');
		assert.equal(metaContent(remoteUser.elements, 'name', 'robots'), 'noindex', 'A remote user page is not indexed');
		await head('ssr unknown user', '/@nobody');
		await head('ssr page', '/@regalice/pages/contract');
		await head('ssr clip', `/clips/${clip.id}`);
		await head('ssr gallery post', `/gallery/${gallery.id}`);
		await head('ssr channel', `/channels/${channel.id}`);
		const infoCard = await head('info card', '/_info_card_');
		assert.ok(!infoCard.response.headers.has('x-frame-options'), 'The info card can be framed');

		const manual = { redirect: 'manual', body: 'none' };
		await observe('redirect user id', `/users/${alice.id}`, 302, manual);
		await observe('redirect avatar', '/avatar/@regalice', 302, manual);
		await observe('redirect unknown avatar', '/avatar/@nobody', 302, manual);

		await observe('manifest', '/manifest.json', 200);
		await observe('robots.txt', '/robots.txt', 200, { body: 'sha256' });
		// Rebuilt with the client; only its headers are compared.
		await observe('service worker', '/sw.js', 200, { body: 'none' });
		await observe('favicon', '/favicon.ico', 200, { body: 'sha256' });
		await observe('apple touch icon', '/apple-touch-icon.png', 200, { body: 'sha256' });
		await observe('twemoji', '/twemoji/2764.svg', 200, { body: 'sha256' });
		await observe('twemoji sequence', '/twemoji/2764-fe0f-200d-1f525.svg', 200, { body: 'sha256' });
		// fetch would resolve the dot segment before sending; node:http sends the path as it is.
		await rawGet(o, 'web twemoji parent path refused', '/twemoji/../x', 404);
		verify('web twemoji parent path refused');
		await observe('twemoji other than svg refused', '/twemoji/zz.png', 404);
		await observe('twemoji badge', '/twemoji-badge/2764.png', 200, { body: badgeBody });
		await observe('twemoji badge sequence', '/twemoji-badge/2764-fe0f-200d-1f525.png', 200, { body: badgeBody });
		await observe('twemoji badge other than png refused', '/twemoji-badge/2764.svg', 404);
		// v12 behavior pinned as it is: the name passes the route's pattern, so the missing SVG
		// reaches the renderer, whose error the route does not catch.
		await observe('twemoji badge unknown emoji', '/twemoji-badge/fffff.png', 500);
		o.record('web twemoji missing from backend', await twemojiMissingFromBackend());
		verify('web twemoji missing from backend');
		await observe('streaming without upgrade', '/streaming', 503);

		await observe('identicon a', '/identicon/regression-identicon-a', 200, { body: identiconBody });
		await observe('identicon b', '/identicon/regression-identicon-b', 200, { body: identiconBody });

		const negotiated = [
			['user page', '/@regalice', { activity: 200, html: 200 }],
			['user id', `/users/${alice.id}`, { activity: 200, html: 302 }],
			['public note', `/notes/${notes.public}`, { activity: 200, html: 200 }],
			['followers note', `/notes/${notes.followers}`, { activity: 404, html: 200 }],
			['remote note', `/notes/${remoteNote.id}`, { activity: 302, html: 200 }],
		];
		for (const [pathName, path, expected] of negotiated) {
			for (const [acceptName, accept, served] of acceptHeaders) {
				await observe(`accept ${pathName} ${acceptName}`, path, expected[served], { headers: { accept }, redirect: 'manual', body: bodyKind });
			}
		}

		// After the observations of the remote note, so that its reply and renote counts do not reach them.
		await notesAddressedToPeer(f, o, { alice, remoteNote, deliver, call, observe, label, verify });

		await call('i/update', { noCrawle: false }, carol);
		await call('gallery/posts/delete', { postId: gallery.id }, alice, 204);
		await deleteRemoteNote(f, peer, inbox, remoteNote.uri);
	} finally {
		o.aliases.clear();
		for (const [value, alias] of savedAliases) o.aliases.set(value, alias);
		await Promise.all([inbox.close(), deliver.close()]);
	}
}

/**
 * Records the ActivityPub rendering of three public notes of alice addressed
 * to the remote peer (one mentions it, one replies to `remoteNote`, one quotes
 * it), then deletes them before `remoteNote` goes, so no cascade deletes them.
 * Each create and each delete enqueues one delivery to the peer's inbox, which
 * is never reachable: the deliver queue stays paused, and those jobs are
 * recorded (`to` and the activity without `@context`) and removed. `call`,
 * `observe`, `label` and `verify` are those of `webPages`.
 */
async function notesAddressedToPeer(f, o, { alice, remoteNote, deliver, call, observe, label, verify }) {
	const cases = [
		['note mentioning a remote user', 'web-remote-mention', { text: '@regremote@peer.example.invalid remote mention contract' }],
		['reply to a remote note', 'web-remote-reply', { text: 'remote reply contract', replyId: remoteNote.id }],
		['quote of a remote note', 'web-remote-quote', { text: 'remote quote contract', renoteId: remoteNote.id }],
	];
	const captured = [];
	/** Captures the deliveries of `type` about the local note `id()` that `action` enqueues, and records them. */
	const deliveries = async (name, type, id, action) => {
		const jobs = await capture(deliver, action, { match: ({ data }) => data.content?.type === type && data.content.object?.id === `${f.base}/notes/${id()}`, settle: f.idle });
		captured.push(...jobs);
		const key = `web delivery ${name}`;
		o.record(key, jobs.map(({ data: { to, content: { '@context': _context, ...content } } }) => ({ to, content })));
		verify(key);
	};
	try {
		const created = [];
		for (const [name, alias, params] of cases) {
			let note;
			await deliveries(`of ${name}`, 'Create', () => note.id, async () => {
				note = (await call('notes/create', params, alice)).createdNote;
				label(note.id, alias);
			});
			await observe(`activitypub ${name}`, `/notes/${note.id}`, 200, { headers: { accept: 'application/activity+json' } });
			created.push([name, note]);
		}
		for (const [name, note] of created) {
			// notes/delete allows one call per second and user.
			await delay(1100);
			await deliveries(`of deleting ${name}`, 'Delete', () => note.id, () => call('notes/delete', { noteId: note.id }, alice, 204));
		}
	} finally {
		try { await remove(captured); } finally { await deliver.resume(); }
	}
}

/**
 * GETs `path` with node:http, which sends it without resolving dot segments,
 * and records it like `o.http` with `observe.headers`, `observe.headerNames`
 * and `observe.body: 'none'`.
 */
async function rawGet(o, name, path, expected) {
	const { hostname, port } = new URL(o.base);
	const response = await new Promise((done, reject) => {
		const request = http.request({ hostname, port, path, method: 'GET' }, response => {
			response.resume();
			response.on('end', () => done(response));
			response.on('error', reject);
		});
		request.on('error', reject);
		request.setTimeout(15000, () => request.destroy(new Error(`${name}: timed out`)));
		request.end();
	});
	const unsettled = await o.settle().then(() => null, error => error);
	assert.equal(response.statusCode, expected, name);
	const headerNames = Object.keys(response.headers).filter(header => !transportHeaders.includes(header)).sort();
	o.record(name, { status: response.statusCode, contentType: response.headers['content-type'] ?? null, headers: o.responseHeaders(Object.entries(response.headers)), headerNames });
	if (unsettled) throw unsettled;
}

/** A public remote Note received from `peer`; returns its local id and its uri. */
async function postRemoteNote(f, peer, queue) {
	const uri = 'https://peer.example.invalid/notes/web-pages';
	const note = { id: uri, type: 'Note', attributedTo: peer.uri, to: ['https://www.w3.org/ns/activitystreams#Public'], cc: [], content: '<p>Remote web page contract</p>', published: '2024-01-02T03:04:07.000Z', attachment: [], tag: [] };
	await peer.post({ '@context': 'https://www.w3.org/ns/activitystreams', id: 'https://peer.example.invalid/activities/create-web-pages', type: 'Create', actor: peer.uri, object: note }, { name: 'web remote create', queue });
	const { rows } = await f.db.query('SELECT id FROM note WHERE uri=$1', [uri]);
	assert.equal(rows.length, 1, 'Remote web page note persisted');
	return { id: rows[0].id, uri };
}

async function deleteRemoteNote(f, peer, queue, uri) {
	await peer.post({ '@context': 'https://www.w3.org/ns/activitystreams', id: 'https://peer.example.invalid/activities/delete-web-pages', type: 'Delete', actor: peer.uri, object: { type: 'Tombstone', id: uri, formerType: 'Note' } }, { name: 'web remote delete', queue });
	assert.equal((await f.db.query('SELECT count(*)::integer AS n FROM note WHERE uri=$1', [uri])).rows[0].n, 0, 'Remote web page note deleted');
}
