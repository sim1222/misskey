import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { imageFacts } from '../image-facts.mjs';
import { remoteActor } from '../remote-actor.mjs';
import { verifyHttpSignature } from '../loopback-server.mjs';
import { zip } from '../zip-writer.mjs';

/**
 * Admin endpoints that change state, plus the queue processors that only cron
 * or dead code reach. Every user, remote actor, host, loopback path and name
 * is prefixed with "adm" so it cannot meet another domain's fixtures.
 *
 * Not covered: admin/server-info (host machine values), the delivery of the
 * relay Follow and Undo to an https inbox and refresh-remote-instance-metadata
 * (the app would need a trusted test CA before it starts). The objectStorage
 * deleteFile processor is covered by config-variants (object-storage) and the
 * chart processors are covered by the charts domain.
 */
const AS = 'https://www.w3.org/ns/activitystreams';
const PUBLIC = `${AS}#Public`;
const missing = 'aaaaaaaaaa';
const hour = 60 * 60 * 1000;

const md5 = bytes => createHash('md5').update(bytes).digest('hex');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const onDisk = path => access(path).then(() => true, () => false);
const inOrder = (rows, ids, key = 'id') => [...rows].sort((a, b) => ids.indexOf(a[key]) - ids.indexOf(b[key]));
const count = async (ctx, text, params) => (await ctx.sql(`SELECT count(*)::int AS n FROM ${text}`, params))[0].n;
/** An activity without its fixed JSON-LD context. */
const activity = content => {
	if (!content || typeof content !== 'object') return content;
	const { '@context': context, ...rest } = content;
	return { ...rest, hasContext: context != null };
};
const delivery = job => ({ to: job.data.to, userId: job.data.user?.id, content: activity(job.data.content) });
const settled = ({ status, result, reason }) => ({ status, ...(result !== undefined ? { result } : {}), ...(reason !== undefined ? { reason } : {}) });
const accountJob = job => ({
	name: job.name, soft: job.data.soft, userId: job.data.user?.id,
	tokenInPayload: typeof job.data.user?.token === 'string', userKeys: Object.keys(job.data.user ?? {}).sort(),
});
const request = (entry, publicKey) => {
	const { keyId, valid, digestValid } = verifyHttpSignature(entry, publicKey);
	return { method: entry.method, path: entry.path, status: entry.status, body: activity(entry.body), signature: { keyId, valid, digestValid } };
};

/** Internal storage objects of drive files, in the order of `ids`. */
async function storedObjects(ctx, ids) {
	const rows = await ctx.sql('SELECT id, "accessKey", "thumbnailAccessKey", "webpublicAccessKey", "thumbnailUrl", "webpublicUrl" FROM drive_file WHERE id = ANY($1) AND "storedInternal"', [ids]);
	return inOrder(rows, ids).flatMap(row => [['original', row.accessKey], ['thumbnail', row.thumbnailUrl && row.thumbnailAccessKey], ['webpublic', row.webpublicUrl && row.webpublicAccessKey]]
		.filter(([, key]) => key).map(([role, key]) => ({ fileId: row.id, role, path: resolve(ctx.f.directory, 'files', key) })));
}
const diskState = objects => Promise.all(objects.map(async ({ fileId, role, path }) => ({ fileId, role, exists: await onDisk(path) })));
// fs.unlink runs in a callback the idle check does not track.
const removedFromDisk = (ctx, objects, what) => ctx.eventually(async () => {
	for (const { path } of objects) assert.equal(await onDisk(path), false, path);
}, what).then(() => true, () => false);

/** Response headers that only describe the connection; left out of `headerNames`. */
const transportHeaders = ['date', 'connection', 'keep-alive', 'transfer-encoding'];
/** Container facts that do not depend on the encoder, or that the bytes are not a readable image. */
function derivativeFacts(bytes) {
	try {
		const { format, width, height, alpha, exif } = imageFacts(bytes);
		return { format, width, height, alpha, exif };
	} catch {
		return { parseError: true, length: bytes.length };
	}
}
/** GET /files/<key>: status, headers and `describe(bytes)` of a 2xx body, or the text of an error body. */
async function servedFile(ctx, key, describe) {
	const response = await fetch(`${ctx.f.base}/files/${key}`, { signal: AbortSignal.timeout(30000) });
	const bytes = Buffer.from(await response.arrayBuffer());
	await ctx.f.idle();
	return {
		status: response.status,
		headers: ctx.o.responseHeaders(response.headers),
		headerNames: [...new Set(response.headers.keys())].filter(header => !transportHeaders.includes(header)).sort(),
		body: response.ok ? describe(bytes) : bytes.toString('utf8'),
	};
}

function aliasFile(ctx, row, label) {
	ctx.alias(row.id, `f:${label}`);
	for (const key of ['url', 'thumbnailUrl', 'webpublicUrl']) if (row[key]) ctx.alias(row[key], `f:${label}:${key}`);
	return row.id;
}

const sharedInboxes = async ctx => (await ctx.sql('SELECT DISTINCT COALESCE("followerSharedInbox", "followeeSharedInbox") AS inbox FROM following WHERE "followerSharedInbox" IS NOT NULL OR "followeeSharedInbox" IS NOT NULL')).map(row => row.inbox);

/** A remote actor on wm-adm-<key>.example.invalid; `inboxPath` routes its inbox to the loopback server. */
async function remote(ctx, key, inboxPath) {
	const id = ctx.alias(`wmadmremote${key}`, `u:wm:adm-remote-${key}`);
	let inboxUrl;
	if (inboxPath) {
		ctx.loopback.route('POST', inboxPath, { status: 202 });
		inboxUrl = `${ctx.loopback.origin}${inboxPath}`;
	}
	return remoteActor(ctx.f, {
		id, instanceId: `wmadminst${key}`, username: `wmadm${key}`, host: `wm-adm-${key}.example.invalid`,
		template: ctx.seed.users.stranger.id, inbox: ctx.queues.inbox, inboxUrl,
	});
}

/** Serves fixed PNG bytes from the loopback server and returns the URL. */
function serve(ctx, path, bytes) {
	ctx.loopback.route('GET', path, { status: 200, type: 'image/png', body: bytes });
	return `${ctx.loopback.origin}${path}`;
}

/** Posts a signed Create of a public note (with image attachments) and returns the aliased note id. */
async function remoteNote(ctx, actor, slug, attachments = []) {
	const host = new URL(actor.uri).host;
	const object = {
		id: `https://${host}/notes/${slug}`, type: 'Note', attributedTo: actor.uri, to: [PUBLIC], cc: [], content: `<p>${slug}</p>`,
		published: new Date(Date.now() - 5).toISOString(), attachment: attachments.map(url => ({ type: 'Document', mediaType: 'image/png', url })), tag: [],
	};
	await actor.post({ '@context': AS, id: `https://${host}/activities/create-${slug}`, type: 'Create', actor: actor.uri, object });
	// ApInboxService.create does not await createNote, so the row may commit just after inbox completion.
	const row = await ctx.eventually(async () => {
		const [found] = await ctx.sql('SELECT id FROM note WHERE uri = $1', [object.id]);
		assert.ok(found, `remote note ${slug} was not stored`);
		return found;
	}, `remote note ${slug} stored`);
	return ctx.alias(row.id, `n:wm:${slug}`);
}

async function remoteFiles(ctx, userId, label) {
	const rows = await ctx.sql('SELECT id, url, "thumbnailUrl", "webpublicUrl" FROM drive_file WHERE "userId" = $1 ORDER BY uri', [userId]);
	return rows.map((row, index) => aliasFile(ctx, row, `${label}-${index + 1}`));
}

async function createNote(ctx, user, params, label) {
	const response = await ctx.call('notes/create', params, user);
	assert.equal(response.status, 200, `notes/create ${label}: ${JSON.stringify(response.body).slice(0, 300)}`);
	return ctx.alias(response.body.createdNote.id, `n:wm:${label}`);
}

async function moderator(ctx, name) {
	// Promoted before the first authenticated call, so the token cache starts with the new role.
	const user = await ctx.signup(name);
	const response = await ctx.call('admin/moderators/add', { userId: user.id }, ctx.seed.users.admin);
	assert.equal(response.status, 204, `admin/moderators/add ${name}`);
	return user;
}

export default {
	name: 'admin',
	async setup(ctx) {
		ctx.alias(missing, 'missing-id');
		return { uploader: await ctx.signup('admuploader'), emoji: {}, ownerless: [], ad: missing, softRemote: null, fedKeep: [] };
	},
	scenarios(ctx, state) {
		const admin = ctx.seed.users.admin;
		const outcome = ({ status, body }) => ({ status, body: status >= 400 ? ctx.errorBody(body) : body });
		const call = async (endpoint, params, user = admin, options) => outcome(await ctx.call(endpoint, params, user, options));

		const adRows = async () => (await ctx.sql('SELECT id, url, "imageUrl", memo, place, priority, ratio, "expiresAt", "createdAt" IS NOT NULL AS "createdAtSet" FROM ad WHERE memo = $1 OR id = $2', ['wm adm ad', state.ad]))
			.map(row => ({ ...row, expiresAt: row.expiresAt.getTime() }));
		const metaAds = async () => ((await ctx.call('meta', {})).body?.ads ?? []).filter(ad => ad.id === state.ad);

		const emojiIds = () => Object.values(state.emoji);
		const emojiRows = async ids => inOrder(await ctx.sql('SELECT id, name, host, category, aliases, type, "originalUrl", "publicUrl", "updatedAt" FROM emoji WHERE id = ANY($1)', [ids]), ids)
			.map(row => ({ ...row, updatedAt: row.updatedAt?.getTime() ?? null }));
		/** Emoji rows without updatedAt; `before` (earlier rows) adds whether each row was touched since. */
		const emojiView = (rows, before) => rows.map(({ updatedAt, ...row }) => ({
			...row, ...(before ? { touched: before.find(old => old.id === row.id)?.updatedAt !== updatedAt } : {}),
		}));
		const metaEmojis = async () => {
			const ids = emojiIds();
			return inOrder(((await ctx.call('meta', {})).body?.emojis ?? []).filter(emoji => ids.includes(emoji.id)), ids);
		};
		const emojiLogs = async (type, path, ids) => inOrder(
			await ctx.sql(`SELECT "userId", type, info, info #>> $3 AS "emojiId" FROM moderation_log WHERE type = $1 AND info #>> $3 = ANY($2)`, [type, ids, path]),
			ids, 'emojiId').map(({ emojiId, ...row }) => row);
		const ownerlessCount = () => count(ctx, 'drive_file WHERE "userId" IS NULL');

		return [
			// --- ads ---
			{
				name: 'admin/ad/create stores an ad',
				run: async () => {
					const response = await call('admin/ad/create', { url: 'https://example.invalid/wm-adm-ad', memo: 'wm adm ad', place: 'square', priority: 'high', ratio: 2, expiresAt: Date.UTC(2100, 0, 1), imageUrl: 'https://example.invalid/wm-adm-ad.png' });
					const rows = await adRows();
					if (rows[0]) state.ad = ctx.alias(rows[0].id, 'ad:wm:adm');
					return { response, rows, metaAds: await metaAds() };
				},
			},
			{
				// v12 injects the users repository as adsRepository, so a real ad id is never found.
				name: 'admin/ad/update looks the ad up in the user table',
				run: async () => {
					const response = await call('admin/ad/update', { id: state.ad, memo: 'wm adm ad updated', url: 'https://example.invalid/wm-adm-ad-2', imageUrl: 'https://example.invalid/wm-adm-ad-2.png', place: 'horizontal', priority: 'low', ratio: 3, expiresAt: Date.UTC(2101, 0, 1) });
					return { response, rows: await adRows() };
				},
			},
			{
				name: 'admin/ad/delete removes the ad once',
				run: async () => {
					const deleted = await call('admin/ad/delete', { id: state.ad });
					const again = await call('admin/ad/delete', { id: state.ad });
					return { deleted, again, rows: await count(ctx, 'ad WHERE id = $1', [state.ad]), metaAds: await metaAds() };
				},
			},

			// --- custom emojis ---
			{
				name: 'admin/emoji/add creates local emojis from drive files',
				run: async () => {
					const files = {};
					for (const [key, name] of [['a', 'wmadm_e1.png'], ['b', 'wmadm_e2.png'], ['c', 'wmadm_e3.png'], ['r', 'WM Adm.png']]) {
						files[key] = await ctx.tools.upload(`wm:adm:emoji-${key}`, state.uploader, ctx.uniquePng(`wm adm emoji ${key}`), 'image/png', name);
					}
					const responses = {};
					// The unique (name, host) index does not hold for host NULL, so a second add of the same file is accepted.
					for (const [key, file] of [['a', files.a], ['b', files.b], ['c', files.c], ['r', files.r], ['dup', files.a]]) {
						const response = await ctx.call('admin/emoji/add', { fileId: file.id }, admin);
						if (response.body?.id) state.emoji[key] = ctx.alias(response.body.id, `emoji:wm:adm-${key}`);
						responses[key] = outcome(response);
					}
					const missingFile = await call('admin/emoji/add', { fileId: missing });
					const [random] = await ctx.sql('SELECT name FROM emoji WHERE id = $1', [state.emoji.r ?? missing]);
					const randomName = { matchesPattern: /^_[a-z0-9]{8}_$/.test(random?.name ?? '') };
					if (random) ctx.alias(random.name, 'emoji:wm:adm-random-name');
					return {
						responses, missingFile, randomName,
						rows: emojiView(await emojiRows(emojiIds())),
						logs: await emojiLogs('addEmoji', '{emojiId}', emojiIds()),
						meta: await metaEmojis(),
					};
				},
			},
			{
				name: 'admin/emoji/update renames, recategorizes and accepts a duplicate local name',
				run: async () => {
					const ids = [state.emoji.a, state.emoji.b, state.emoji.dup].map(id => id ?? missing);
					const before = await emojiRows(ids);
					const renamed = await call('admin/emoji/update', { id: ids[0], name: 'wmadm_ea', category: 'wm-adm-cat', aliases: ['wma', 'wmb'] });
					const duplicateName = await call('admin/emoji/update', { id: ids[2], name: 'wmadm_e2', category: null, aliases: [] });
					const unknown = await call('admin/emoji/update', { id: missing, name: 'wmadm_none', aliases: [] });
					return { renamed, duplicateName, unknown, rows: emojiView(await emojiRows(ids), before), meta: await metaEmojis() };
				},
			},
			...[
				['admin/emoji/set-aliases-bulk replaces aliases', 'admin/emoji/set-aliases-bulk', ['x', 'y']],
				['admin/emoji/add-aliases-bulk merges aliases in order', 'admin/emoji/add-aliases-bulk', ['y', 'z']],
				['admin/emoji/remove-aliases-bulk drops listed aliases', 'admin/emoji/remove-aliases-bulk', ['x', 'nope']],
			].map(([name, endpoint, aliases]) => ({
				name,
				run: async () => {
					const ids = [state.emoji.a ?? missing, state.emoji.b ?? missing];
					const before = await emojiRows(ids);
					const response = await call(endpoint, { ids: [...ids, missing], aliases });
					return { response, rows: emojiView(await emojiRows(ids), before), meta: await metaEmojis() };
				},
			})),
			{
				name: 'admin/emoji/set-category-bulk sets and resets categories',
				run: async () => {
					const ids = [state.emoji.a ?? missing, state.emoji.b ?? missing];
					const set = await call('admin/emoji/set-category-bulk', { ids, category: 'wm-adm-cat-2' });
					const afterSet = emojiView(await emojiRows(ids));
					const reset = await call('admin/emoji/set-category-bulk', { ids: [ids[1]], category: null });
					return { set, afterSet, reset, afterReset: emojiView(await emojiRows(ids)), meta: await metaEmojis() };
				},
			},
			{
				name: 'admin/emoji/delete removes one emoji and logs it',
				run: async () => {
					const id = state.emoji.c ?? missing;
					const deleted = await call('admin/emoji/delete', { id });
					const again = await call('admin/emoji/delete', { id });
					return { deleted, again, rows: await count(ctx, 'emoji WHERE id = $1', [id]), logs: await emojiLogs('deleteEmoji', '{emoji,id}', [id]), meta: await metaEmojis() };
				},
			},
			{
				name: 'admin/emoji/copy downloads a remote emoji into an ownerless local copy',
				run: async () => {
					const host = 'wm-adm-emoji.example.invalid';
					const bytes = { remote: ctx.uniquePng('wm adm remote emoji'), same: ctx.uniquePng('wm adm remote emoji same name') };
					const sources = [
						['remote-1', 'wmadm_remote', serve(ctx, '/wm-adm/emoji/remote-1.png', bytes.remote)],
						['remote-2', 'wmadm_ea', serve(ctx, '/wm-adm/emoji/remote-2.png', bytes.same)],
						['remote-3', 'wmadm_broken', `https://${host}/wm-adm/broken.png`],
					];
					const remoteIds = {};
					for (const [key, name, url] of sources) {
						remoteIds[key] = ctx.alias(`wmadmemoji${key.replace('-', '')}`, `emoji:wm:adm-${key}`);
						await ctx.sql('INSERT INTO emoji (id, "updatedAt", name, host, "originalUrl", "publicUrl", uri, type, aliases, category) VALUES ($1, now(), $2, $3, $4, $4, $5, $6, $7, $8)',
							[remoteIds[key], name, host, url, `https://${host}/emojis/${name}`, 'image/png', ['wm-adm-remote-alias'], 'wm-adm-remote-cat']);
					}
					const copy = async (key, label) => {
						const response = await ctx.call('admin/emoji/copy', { emojiId: remoteIds[key] }, admin);
						if (response.body?.id) state.emoji[label] = ctx.alias(response.body.id, `emoji:wm:adm-${label}`);
						return outcome(response);
					};
					const copied = await copy('remote-1', 'copied');
					// A local emoji named wmadm_ea already exists; host NULL is not unique.
					const sameName = await copy('remote-2', 'copiedSameName');
					const ownerlessBefore = await ownerlessCount();
					const unreachable = await copy('remote-3', 'copiedBroken');
					const ownerlessAfter = await ownerlessCount();
					const missingEmoji = await call('admin/emoji/copy', { emojiId: missing });

					const copiedIds = [state.emoji.copied, state.emoji.copiedSameName].filter(Boolean);
					const files = [];
					for (const [label, id, served] of [['copy-1', state.emoji.copied, bytes.remote], ['copy-2', state.emoji.copiedSameName, bytes.same]]) {
						if (!id) continue;
						const [file] = await ctx.sql('SELECT f.id, f.url, f."thumbnailUrl", f."webpublicUrl", f.name, f.type, f.size, f.md5, f."isLink", f."storedInternal", f.src, f.uri, f."userId", f."userHost" FROM drive_file f JOIN emoji e ON e."originalUrl" = f.url WHERE e.id = $1', [id]);
						if (!file) continue;
						state.ownerless.push(aliasFile(ctx, file, `wm:adm:${label}`));
						const { md5: hash, ...rest } = file;
						files.push({ ...rest, md5MatchesServed: hash === md5(served), disk: await diskState(await storedObjects(ctx, [file.id])) });
					}
					const paths = ['/wm-adm/emoji/remote-1.png', '/wm-adm/emoji/remote-2.png'];
					return {
						copied, sameName, unreachable, missingEmoji,
						ownerlessUnchangedByUnreachable: ownerlessBefore === ownerlessAfter,
						rows: emojiView(await emojiRows(copiedIds)), files,
						fetched: ctx.loopback.requests.filter(entry => paths.includes(entry.path)).map(({ method, path, status }) => ({ method, path, status })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
						addEmojiLogs: (await emojiLogs('addEmoji', '{emojiId}', copiedIds)).length,
						meta: await metaEmojis(),
					};
				},
			},
			{
				name: 'admin/emoji/import-zip imports emojis through the db queue',
				run: async () => {
					const png = { a: ctx.uniquePng('wm adm import a'), b: ctx.uniquePng('wm adm import b') };
					const meta = {
						metaVersion: 2, host: 'wm-adm.example.invalid', exportedAt: '2000-01-01T00:00:00.000Z',
						emojis: [
							{ fileName: 'wmadm_import_a.png', downloaded: true, emoji: { name: 'wmadm_import_a', category: 'wm-adm-import', aliases: ['wia'] } },
							// Same name as the remote emoji and its local copy: the importer deletes that name on every host.
							{ fileName: 'wmadm_import_b.png', downloaded: true, emoji: { name: 'wmadm_remote', category: null, aliases: [] } },
							{ fileName: 'wmadm_skip.png', downloaded: false, emoji: { name: 'wmadm_skip', category: null, aliases: [] } },
						],
					};
					const archive = zip([{ name: 'meta.json', data: JSON.stringify(meta) }, { name: 'wmadm_import_a.png', data: png.a }, { name: 'wmadm_import_b.png', data: png.b }]);
					const file = await ctx.tools.upload('wm:adm:emoji-zip', state.uploader, archive, 'application/zip', 'wmadm-emojis.zip');
					const db = ctx.queues.db;
					const runImport = async fileId => {
						let response;
						const [job] = await ctx.jobs.capture(db, async () => { response = await ctx.call('admin/emoji/import-zip', { fileId }, admin); },
							{ match: job => job.name === 'importCustomEmojis' && job.data.fileId === fileId });
						const [done] = await ctx.jobs.release(db, [job], { timeout: 30000 });
						return { response: outcome(response), job: { name: job.name, fileId: job.data.fileId, userId: job.data.user?.id, tokenInPayload: typeof job.data.user?.token === 'string' }, outcome: settled(done) };
					};
					const imported = await runImport(file.id);
					const names = ['wmadm_import_a', 'wmadm_remote', 'wmadm_skip'];
					const files = await ctx.sql('SELECT id, url, "thumbnailUrl", "webpublicUrl", name, type, size, md5, "storedInternal" FROM drive_file WHERE "userId" IS NULL AND name = ANY($1) ORDER BY name', [['wmadm_import_a.png', 'wmadm_import_b.png']]);
					for (const row of files) state.ownerless.push(aliasFile(ctx, row, `wm:adm:${row.name.replace('.png', '')}`));
					for (const row of await ctx.sql('SELECT id, name FROM emoji WHERE host IS NULL AND name = ANY($1) AND NOT id = ANY($2) ORDER BY name', [names, emojiIds()])) {
						state.emoji[row.name === 'wmadm_import_a' ? 'importA' : 'importRemote'] = ctx.alias(row.id, `emoji:wm:${row.name.replace('_', '-')}`);
					}
					const rows = await ctx.sql('SELECT id, name, host, category, aliases, type, "originalUrl", "publicUrl" FROM emoji WHERE name = ANY($1) ORDER BY name, host NULLS FIRST', [names]);
					const unknown = await runImport(missing);
					return {
						imported, unknown,
						rows,
						copiedLocalRemaining: await count(ctx, 'emoji WHERE id = $1', [state.emoji.copied ?? missing]),
						remoteRemaining: await count(ctx, 'emoji WHERE id = $1', ['wmadmemojiremote1']),
						files: files.map(({ md5: hash, url, thumbnailUrl, webpublicUrl, ...row }) => ({ ...row, md5MatchesArchive: hash === md5(row.name.endsWith('_a.png') ? png.a : png.b) })),
						addEmojiLogs: (await emojiLogs('addEmoji', '{emojiId}', [state.emoji.importA, state.emoji.importRemote].filter(Boolean))).length,
						meta: await metaEmojis(),
					};
				},
			},
			{
				name: 'admin/emoji/delete-bulk deletes the found emojis and logs each',
				run: async () => {
					const ids = [state.emoji.b, state.emoji.dup, state.emoji.r, state.emoji.copiedSameName].filter(Boolean);
					const response = await call('admin/emoji/delete-bulk', { ids: [...ids, missing] });
					return { response, remaining: await count(ctx, 'emoji WHERE id = ANY($1)', [ids]), logs: await emojiLogs('deleteEmoji', '{emoji,id}', ids), meta: await metaEmojis() };
				},
			},

			// --- drive and federation ---
			{
				name: 'admin/delete-all-files-of-a-user deletes rows and storage of one user',
				run: async () => {
					const owner = await ctx.signup('admfiles');
					const other = await ctx.signup('admfilesother');
					const png = await ctx.tools.upload('wm:adm:files-png', owner, ctx.uniquePng('wm adm files png'), 'image/png', 'wmadm-files.png');
					const text = await ctx.tools.upload('wm:adm:files-text', owner, Buffer.from('wm adm files text\n'), 'text/plain', 'wmadm-files.txt');
					const kept = await ctx.tools.upload('wm:adm:files-other', other, ctx.uniquePng('wm adm files other'), 'image/png', 'wmadm-files-other.png');
					const noteId = await createNote(ctx, owner, { text: 'wm adm files', fileIds: [png.id] }, 'adm-files');
					const objects = await storedObjects(ctx, [png.id, text.id, kept.id]);
					const owned = objects.filter(object => object.fileId !== kept.id);
					const before = await diskState(objects);
					const response = await call('admin/delete-all-files-of-a-user', { userId: owner.id });
					const rowsGone = await ctx.eventually(async () => assert.equal(await count(ctx, 'drive_file WHERE "userId" = $1', [owner.id]), 0), 'owner files deleted').then(() => true, () => false);
					await removedFromDisk(ctx, owned, 'owner storage removed');
					const [note] = await ctx.sql('SELECT "fileIds", "attachedFileTypes" FROM note WHERE id = $1', [noteId]);
					const shown = await ctx.call('notes/show', { noteId }, owner);
					const drive = await ctx.call('drive/files', {}, owner);
					return {
						response, rowsGone, before, after: await diskState(objects),
						otherFileRows: await count(ctx, 'drive_file WHERE id = $1', [kept.id]),
						note, shown: { status: shown.status, fileIds: shown.body?.fileIds, files: shown.body?.files },
						drive: { status: drive.status, count: drive.body?.length },
					};
				},
			},
			{
				name: 'admin/federation/delete-all-files deletes cached files of the exact host',
				run: async () => {
					const fed = await remote(ctx, 'fed');
					const keep = await remote(ctx, 'keep');
					const notes = [];
					for (const n of [1, 2]) notes.push(await remoteNote(ctx, fed, `wm-adm-fed-${n}`, [serve(ctx, `/wm-adm/fed-${n}.png`, ctx.uniquePng(`wm adm fed ${n}`))]));
					await remoteNote(ctx, keep, 'wm-adm-keep', [serve(ctx, '/wm-adm/keep.png', ctx.uniquePng('wm adm keep'))]);
					const fedFiles = await remoteFiles(ctx, fed.id, 'wm:adm:fed');
					state.fedKeep = await remoteFiles(ctx, keep.id, 'wm:adm:keep');
					const objects = await storedObjects(ctx, [...fedFiles, ...state.fedKeep]);
					const host = 'wm-adm-fed.example.invalid';
					// The host is matched as given, without lowercasing.
					const uppercase = await call('admin/federation/delete-all-files', { host: 'WM-ADM-FED.example.invalid' });
					const afterUppercase = await count(ctx, 'drive_file WHERE "userHost" = $1', [host]);
					const response = await call('admin/federation/delete-all-files', { host });
					const rowsGone = await ctx.eventually(async () => assert.equal(await count(ctx, 'drive_file WHERE "userHost" = $1', [host]), 0), 'fed files deleted').then(() => true, () => false);
					await removedFromDisk(ctx, objects.filter(object => fedFiles.includes(object.fileId)), 'fed storage removed');
					const shown = [];
					for (const noteId of notes) {
						const { status, body } = await ctx.call('notes/show', { noteId }, admin);
						shown.push({ status, fileIds: body?.fileIds, files: body?.files });
					}
					return {
						uppercase, afterUppercase, response, rowsGone, disk: await diskState(objects),
						keptRows: await count(ctx, 'drive_file WHERE id = ANY($1)', [state.fedKeep]),
						notes: inOrder(await ctx.sql('SELECT id, "fileIds" FROM note WHERE id = ANY($1)', [notes]), notes), shown,
					};
				},
			},
			{
				// The update is not awaited by the endpoint; the row is polled.
				name: 'admin/federation/update-instance suspends the normalized host',
				run: async () => {
					const host = 'wm-adm-suspend.example.invalid';
					await ctx.sql('INSERT INTO instance (id, host, "caughtAt", "lastCommunicatedAt", "infoUpdatedAt") VALUES ($1, $2, now(), now(), now())', ['wmadminstsuspend', host]);
					const observe = async expected => {
						const reached = await ctx.eventually(async () => assert.equal((await ctx.sql('SELECT "isSuspended" FROM instance WHERE host = $1', [host]))[0].isSuspended, expected), `isSuspended ${expected}`).then(() => true, () => false);
						const shown = await ctx.call('federation/show-instance', { host }, admin);
						return { reached, shown: { status: shown.status, host: shown.body?.host, isSuspended: shown.body?.isSuspended } };
					};
					const suspend = await call('admin/federation/update-instance', { host: 'WM-Adm-Suspend.Example.Invalid', isSuspended: true });
					const suspended = await observe(true);
					const resume = await call('admin/federation/update-instance', { host, isSuspended: false });
					const resumed = await observe(false);
					const unknown = await call('admin/federation/update-instance', { host: 'wm-adm-unknown.example.invalid', isSuspended: true });
					return { suspend, suspended, resume, resumed, unknown };
				},
			},
			{
				// Only the unreachable branch: the metadata fetches are https and blocked for .invalid hosts.
				name: 'admin/federation/refresh-remote-instance-metadata refetches an unreachable host',
				run: async () => {
					const host = 'wm-adm-meta.example.invalid';
					const pinned = new Date(Date.UTC(2003, 0, 1));
					await ctx.sql('INSERT INTO instance (id, host, "caughtAt", "lastCommunicatedAt", "infoUpdatedAt") VALUES ($1, $2, now(), now(), $3)', ['wmadminstmeta', host, pinned]);
					const response = await call('admin/federation/refresh-remote-instance-metadata', { host: 'WM-ADM-META.example.invalid' });
					const moved = await ctx.eventually(async () => assert.notEqual((await ctx.sql('SELECT "infoUpdatedAt" FROM instance WHERE host = $1', [host]))[0].infoUpdatedAt.getTime(), pinned.getTime()), 'infoUpdatedAt moved').then(() => true, () => false);
					await ctx.f.idle();
					const [row] = await ctx.sql('SELECT "softwareName", "softwareVersion", "openRegistrations", "maintainerName", "maintainerEmail", name, description, "iconUrl", "faviconUrl", "themeColor" FROM instance WHERE host = $1', [host]);
					const unknown = await call('admin/federation/refresh-remote-instance-metadata', { host: 'wm-adm-unknown.example.invalid' });
					return { pinnedInfoUpdatedAt: pinned.getTime(), response, moved, row, unknown };
				},
			},
			{
				// v12 injects the notes repository as followingsRepository.
				name: 'admin/federation/remove-all-following queries the note table',
				run: async () => {
					const host = 'wm-adm-rf.example.invalid';
					const before = await count(ctx, 'following WHERE "followerHost" = $1 OR "followeeHost" = $1', [host]);
					const response = await call('admin/federation/remove-all-following', { host });
					return { before, response, after: await count(ctx, 'following WHERE "followerHost" = $1 OR "followeeHost" = $1', [host]) };
				},
			},

			// --- registration, promotion, relays ---
			{
				name: 'admin/invite issues a single-use code for closed registration',
				run: async () => ctx.withMeta({ disableRegistration: true }, async () => {
					const response = await ctx.call('admin/invite', {}, admin);
					const code = response.body?.code ?? '';
					const codeShape = /^[2-9A-HJ-NP-Z]{8}$/.test(code);
					if (code) ctx.alias(code, 'admin:invite-code');
					const ticketBefore = await count(ctx, 'registration_ticket WHERE code = $1', [code]);
					const signup = async (username, invitationCode) => {
						const { status, body } = await ctx.call('signup', { username, password: ctx.password, ...(invitationCode ? { invitationCode } : {}) });
						if (status === 200) ctx.alias(body.id, `u:wm:${username.slice(2)}`);
						return { status, username: body?.username ?? null, body: status === 200 ? undefined : body };
					};
					const first = await signup('wmadminvited', code);
					const ticketGone = await ctx.eventually(async () => assert.equal(await count(ctx, 'registration_ticket WHERE code = $1', [code]), 0), 'ticket deleted').then(() => true, () => false);
					const reused = await signup('wmadminvited2', code);
					const withoutCode = await signup('wmadminvited3');
					return { response: { status: response.status, body: response.body }, codeShape, ticketBefore, first, ticketGone, reused, withoutCode };
				}),
			},
			{
				name: 'admin/promo/create promotes a note once',
				run: async () => {
					const author = await ctx.signup('admpromo');
					const noteId = await createNote(ctx, author, { text: 'wm adm promo' }, 'adm-promo');
					const created = await call('admin/promo/create', { noteId, expiresAt: Date.UTC(2100, 0, 1) });
					const again = await call('admin/promo/create', { noteId, expiresAt: Date.UTC(2100, 0, 1) });
					const unknown = await call('admin/promo/create', { noteId: missing, expiresAt: Date.UTC(2100, 0, 1) });
					const rows = (await ctx.sql('SELECT "noteId", "userId", "expiresAt" FROM promo_note WHERE "noteId" = $1', [noteId])).map(row => ({ ...row, expiresAt: row.expiresAt.getTime() }));
					return { created, again, unknown, rows };
				},
			},
			{
				// Without a trusted https peer the Follow goes to an .invalid inbox; it is captured and removed.
				name: 'admin/relays/add stores a relay and queues a Follow from relay.actor',
				run: async () => {
					const inbox = 'https://wm-adm-relay.example.invalid/inbox';
					let response;
					const jobs = await ctx.jobs.capture(ctx.queues.deliver, async () => { response = await ctx.call('admin/relays/add', { inbox }, admin); },
						{ match: job => job.data.to === inbox && job.data.content?.type === 'Follow' });
					await ctx.jobs.remove(jobs);
					await ctx.jobs.release(ctx.queues.deliver, []);
					if (response.body?.id) ctx.alias(response.body.id, 'relay:wm:adm');
					const [actor] = await ctx.sql('SELECT id FROM "user" WHERE username = $1 AND host IS NULL', ['relay.actor']);
					if (actor) ctx.alias(actor.id, 'u:relay.actor');
					const duplicate = await call('admin/relays/add', { inbox });
					const plainHttp = await call('admin/relays/add', { inbox: 'http://127.0.0.1/wm-adm-relay' });
					const list = await ctx.call('admin/relays/list', {}, admin);
					return {
						response: outcome(response), jobs: jobs.map(delivery), duplicate, plainHttp,
						rows: await ctx.sql('SELECT id, inbox, status FROM relay WHERE inbox = $1', [inbox]),
						listed: (list.body ?? []).filter(relay => relay.inbox === inbox),
					};
				},
			},
			{
				name: 'admin/relays/remove queues an Undo and deletes the relay',
				run: async () => {
					const inbox = 'https://wm-adm-relay.example.invalid/inbox';
					let response;
					const jobs = await ctx.jobs.capture(ctx.queues.deliver, async () => { response = await ctx.call('admin/relays/remove', { inbox }, admin); },
						{ match: job => job.data.to === inbox && job.data.content?.type === 'Undo' });
					await ctx.jobs.remove(jobs);
					await ctx.jobs.release(ctx.queues.deliver, []);
					const unknown = await call('admin/relays/remove', { inbox });
					const list = await ctx.call('admin/relays/list', {}, admin);
					return {
						response: outcome(response), jobs: jobs.map(delivery), unknown,
						rows: await count(ctx, 'relay WHERE inbox = $1', [inbox]),
						listed: (list.body ?? []).filter(relay => relay.inbox === inbox),
					};
				},
			},
			{
				// The relay inbox must be https, so its Follow and Undo deliveries are captured and
				// removed. No note is created while a relay is accepted: deliverToRelays caches the
				// accepted relays, and a cached one would receive later scenarios' notes.
				name: 'admin/relays add, Accept, Reject and remove transitions',
				run: async () => {
					const { deliver } = ctx.queues;
					const peers = { accept: await remote(ctx, 'relaya'), reject: await remote(ctx, 'relayb') };
					// A registered relay's inbox is on the peers' hosts. This actor speaks for a different host.
					const spoof = await remote(ctx, 'relayx');
					const inboxes = Object.fromEntries(Object.entries(peers).map(([key, peer]) => [key, `https://${new URL(peer.uri).host}/inbox`]));
					/** Runs `action` and captures, then drops, the one `type` delivery it queues to `inbox`. */
					const captured = async (inbox, type, action) => {
						let response;
						const jobs = await ctx.jobs.capture(deliver, async () => { response = await action(); }, { match: job => job.data.to === inbox && job.data.content?.type === type });
						await ctx.jobs.remove(jobs);
						await ctx.jobs.release(deliver, []);
						return { response: outcome(response), jobs };
					};
					const listed = async () => {
						const { status, body } = await ctx.call('admin/relays/list', {}, admin);
						return { status, relays: Object.values(inboxes).map(inbox => (body ?? []).find(relay => relay.inbox === inbox) ?? null) };
					};
					/** The relay's signed answer to the Follow it received, which it embeds. */
					const answer = async (key, type, follow) => {
						const peer = peers[key];
						const { workerResult } = await peer.post({ '@context': AS, id: `https://${new URL(peer.uri).host}/activities/${type.toLowerCase()}-follow`, type, actor: peer.uri, object: follow }, { name: `${type} relay ${key}` });
						return workerResult;
					};
					/** An answer from another host that names a registered relay's Follow. */
					const spoofed = async (type, follow) => {
						const { workerResult } = await spoof.post({ '@context': AS, id: `https://${new URL(spoof.uri).host}/activities/${type.toLowerCase()}-follow-spoofed`, type, actor: spoof.uri, object: follow }, { name: `${type} relay spoofed` });
						return workerResult;
					};
					try {
						const added = {};
						const follows = {};
						for (const [key, inbox] of Object.entries(inboxes)) {
							const { response, jobs } = await captured(inbox, 'Follow', () => ctx.call('admin/relays/add', { inbox }, admin));
							assert.equal(jobs.length, 1, `relay ${key} Follow deliveries`);
							ctx.alias(response.body?.id, `relay:wm:adm-${key}`);
							const { '@context': _context, ...follow } = jobs[0].data.content;
							follows[key] = follow;
							added[key] = { response, jobs: jobs.map(delivery) };
						}
						const afterAdd = await listed();
						const spoofedAccept = await spoofed('Accept', follows.accept);
						const afterSpoofedAccept = await listed();
						const accept = await answer('accept', 'Accept', follows.accept);
						const afterAccept = await listed();
						const spoofedReject = await spoofed('Reject', follows.reject);
						const afterSpoofedReject = await listed();
						const reject = await answer('reject', 'Reject', follows.reject);
						const afterReject = await listed();
						const removed = {};
						for (const [key, inbox] of Object.entries(inboxes)) {
							const { response, jobs } = await captured(inbox, 'Undo', () => ctx.call('admin/relays/remove', { inbox }, admin));
							removed[key] = { response, jobs: jobs.map(delivery) };
						}
						const afterRemove = await listed();
						const relaysLeft = await count(ctx, 'relay');
						assert.equal(relaysLeft, 0, 'relays left after the transitions');
						return { added, afterAdd, spoofedAccept, afterSpoofedAccept, accept, afterAccept, spoofedReject, afterSpoofedReject, reject, afterReject, removed, afterRemove, relaysLeft };
					} finally {
						await ctx.sql('DELETE FROM relay WHERE inbox = ANY($1)', [Object.values(inboxes)]);
					}
				},
			},

			// --- users and reports ---
			{
				name: 'admin/reset-password replaces the password of non-admin users',
				run: async () => {
					const target = await ctx.signup('admreset');
					const cached = await ctx.call('i', {}, target);
					const hash = async userId => (await ctx.sql('SELECT password FROM user_profile WHERE "userId" = $1', [userId]))[0]?.password ?? null;
					const before = await hash(target.id);
					const reset = await ctx.call('admin/reset-password', { userId: target.id }, admin);
					const after = await hash(target.id);
					const signin = async (password, ip) => {
						const { status, body } = await ctx.call('signin', { username: 'wmadmreset', password }, undefined, { headers: { 'x-forwarded-for': ip } });
						return { status, error: body?.error ?? null };
					};
					const oldPassword = await signin(target.password, '198.51.100.71');
					const newPassword = reset.body?.password ? await signin(reset.body.password, '198.51.100.72') : null;
					const oldToken = await ctx.call('i', {}, target);

					// Only admins are protected: a moderator can reset another moderator.
					const actor = await moderator(ctx, 'admresetmod1');
					const peer = await moderator(ctx, 'admresetmod2');
					const peerBefore = await hash(peer.id);
					const byModerator = await call('admin/reset-password', { userId: peer.id }, actor);

					const remoteUser = await remote(ctx, 'reset');
					const remoteHash = await hash(remoteUser.id);
					const ofRemote = await call('admin/reset-password', { userId: remoteUser.id });
					const ofAdmin = await call('admin/reset-password', { userId: admin.id });
					const ofUnknown = await call('admin/reset-password', { userId: missing });
					return {
						cachedTokenStatus: cached.status,
						reset: { status: reset.status, passwordShape: /^[a-zA-Z0-9]{8}$/.test(reset.body?.password ?? '') },
						hash: { changed: before !== after, bcrypt: /^\$2[aby]\$/.test(after ?? '') },
						oldPassword, newPassword, oldTokenStatus: oldToken.status,
						byModerator: { status: byModerator.status, passwordShape: /^[a-zA-Z0-9]{8}$/.test(byModerator.body?.password ?? ''), changed: peerBefore !== await hash(peer.id) },
						ofRemote: { status: ofRemote.status, hashBefore: remoteHash, hashSet: (await hash(remoteUser.id)) != null },
						ofAdmin, ofUnknown,
					};
				},
			},
			{
				name: 'admin/resolve-abuse-user-report resolves reports and forwards a Flag to the remote inbox',
				run: async () => {
					const inboxPath = '/wm-adm/reported/inbox';
					const reported = await remote(ctx, 'reported', inboxPath);
					const reporter = await ctx.signup('admreporter');
					const local = await ctx.signup('admreportedlocal');
					for (const [userId, comment] of [[reported.id, 'wm adm report remote 1'], [reported.id, 'wm adm report remote 2'], [local.id, 'wm adm report local']]) {
						const response = await ctx.call('users/report-abuse', { userId, comment }, reporter);
						assert.equal(response.status, 204, `users/report-abuse ${comment}`);
					}
					const reports = Object.fromEntries((await ctx.sql('SELECT id, comment FROM abuse_user_report WHERE "reporterId" = $1', [reporter.id]))
						.map(row => [row.comment.replace('wm adm report ', ''), ctx.alias(row.id, `report:wm:adm-${row.comment.replace('wm adm report ', '').replace(' ', '-')}`)]));
					const responses = {};
					const jobs = await ctx.jobs.capture(ctx.queues.deliver, async () => {
						// The local target's forward flag is ignored; only the first remote report is forwarded.
						responses.local = await call('admin/resolve-abuse-user-report', { reportId: reports.local, forward: true });
						responses.remote2 = await call('admin/resolve-abuse-user-report', { reportId: reports['remote 2'], forward: false });
						responses.remote1 = await call('admin/resolve-abuse-user-report', { reportId: reports['remote 1'], forward: true });
					}, { match: job => job.data.content?.type === 'Flag' && job.data.to === `${ctx.loopback.origin}${inboxPath}` });
					const [instanceActor] = await ctx.sql('SELECT id FROM "user" WHERE username = $1 AND host IS NULL', ['instance.actor']);
					if (instanceActor) ctx.alias(instanceActor.id, 'u:instance.actor');
					const delivered = await ctx.jobs.release(ctx.queues.deliver, jobs);
					const entry = await ctx.loopback.waitFor(entry => entry.path === inboxPath && entry.body?.type === 'Flag');
					const [{ publicKey }] = await ctx.sql('SELECT "publicKey" FROM user_keypair WHERE "userId" = $1', [instanceActor.id]);
					const unknown = await call('admin/resolve-abuse-user-report', { reportId: missing, forward: false });
					return {
						responses, unknown,
						jobs: jobs.map(delivery), delivered: delivered.map(settled), request: request(entry, publicKey),
						rows: await ctx.sql('SELECT id, comment, resolved, "assigneeId", forwarded FROM abuse_user_report WHERE "reporterId" = $1 ORDER BY comment', [reporter.id]),
					};
				},
			},
			{
				name: 'admin/update-user-note sets and clears the moderation note',
				run: async () => {
					const user = await ctx.signup('admnoted');
					const read = async () => ({
						row: (await ctx.sql('SELECT "moderationNote" FROM user_profile WHERE "userId" = $1', [user.id]))[0]?.moderationNote,
						shown: (await ctx.call('admin/show-user', { userId: user.id }, admin)).body?.moderationNote,
					});
					const set = await call('admin/update-user-note', { userId: user.id, text: 'wm adm moderation note' });
					const afterSet = await read();
					const clear = await call('admin/update-user-note', { userId: user.id, text: '' });
					const afterClear = await read();
					const unknown = await call('admin/update-user-note', { userId: missing, text: 'x' });
					return { set, afterSet, clear, afterClear, unknown };
				},
			},
			{
				name: 'admin/send-email sends the unescaped subject and text',
				run: async () => ctx.withMeta(ctx.smtpMeta, async () => {
					const to = 'wm-adm-to@example.invalid';
					const before = ctx.smtp.messages.length;
					const response = await call('admin/send-email', { to, subject: 'wm adm subject <b>', text: 'wm adm body <i>x</i>' });
					if (response.status !== 204) return { response, message: null };
					await ctx.smtp.waitFor(before + 1);
					return { response, message: ctx.smtp.messages.slice(before).find(message => message.envelope.to.includes(to))?.normalized ?? null };
				}),
			},
			{
				name: 'admin/accounts/delete refuses admins, moderators and unknown users',
				run: async () => {
					const staff = await moderator(ctx, 'admdelmod');
					return {
						ofAdmin: await call('admin/accounts/delete', { userId: admin.id }),
						ofModerator: await call('admin/accounts/delete', { userId: staff.id }),
						ofUnknown: await call('admin/accounts/delete', { userId: missing }),
						flags: await ctx.sql('SELECT id, "isDeleted" FROM "user" WHERE id = ANY($1) ORDER BY username', [[admin.id, staff.id]]),
					};
				},
			},

			// --- processors reached only by cron or dead code ---
			{
				// QueueService.createDeleteDriveFilesJob has no caller in v12.
				name: 'db deleteDriveFiles deletes every file of the user',
				run: async () => {
					const owner = await ctx.signup('admdrivejob');
					const other = await ctx.signup('admdrivejobother');
					const files = [];
					for (const n of [1, 2]) files.push((await ctx.tools.upload(`wm:adm:drivejob-${n}`, owner, ctx.uniquePng(`wm adm drive job ${n}`), 'image/png', `wmadm-drivejob-${n}.png`)).id);
					const kept = (await ctx.tools.upload('wm:adm:drivejob-other', other, ctx.uniquePng('wm adm drive job other'), 'image/png', 'wmadm-drivejob-other.png')).id;
					const objects = await storedObjects(ctx, [...files, kept]);
					const job = await ctx.jobs.inject(ctx.queues.db, 'deleteDriveFiles', { user: { id: owner.id } });
					const rowsGone = await ctx.eventually(async () => assert.equal(await count(ctx, 'drive_file WHERE "userId" = $1', [owner.id]), 0), 'drive job files deleted').then(() => true, () => false);
					await removedFromDisk(ctx, objects.filter(object => object.fileId !== kept), 'drive job storage removed');
					const unknownUser = await ctx.jobs.inject(ctx.queues.db, 'deleteDriveFiles', { user: { id: missing } });
					return {
						job: { name: job.name, ...settled(job) }, rowsGone, disk: await diskState(objects),
						otherFileRows: await count(ctx, 'drive_file WHERE id = $1', [kept]),
						unknownUser: { name: unknownUser.name, ...settled(unknownUser) },
					};
				},
			},
			{
				name: 'system checkExpiredMutings deletes only expired mutes',
				run: async () => {
					const muter = await ctx.signup('admmuter');
					const expiring = await ctx.signup('admmutee');
					const permanent = await ctx.signup('admmutecontrol');
					const muted = await call('mute/create', { userId: expiring.id, expiresAt: Date.now() + hour }, muter);
					const control = await call('mute/create', { userId: permanent.id }, muter);
					// The cron job may run between this update and the injected job; both delete the same row.
					await ctx.sql('UPDATE muting SET "expiresAt" = $3 WHERE "muterId" = $1 AND "muteeId" = $2', [muter.id, expiring.id, new Date(Date.UTC(2000, 0, 1))]);
					const job = await ctx.jobs.inject(ctx.queues.system, 'checkExpiredMutings', {});
					const rows = (await ctx.sql('SELECT "muteeId", "expiresAt" FROM muting WHERE "muterId" = $1', [muter.id]))
						.map(row => ({ muteeId: row.muteeId, expiresAt: row.expiresAt?.getTime() ?? null }));
					return { muted, control, job: { name: job.name, ...settled(job) }, rows: inOrder(rows, [expiring.id, permanent.id], 'muteeId') };
				},
			},
			{
				name: 'system clean deletes IP records older than 90 days',
				run: async () => {
					const user = await ctx.signup('admcleanip');
					await ctx.sql('INSERT INTO user_ip ("createdAt", "userId", ip) VALUES ($2, $1, $3), (now(), $1, $4)', [user.id, new Date(Date.UTC(2000, 0, 1)), '198.51.100.81', '198.51.100.82']);
					const job = await ctx.jobs.inject(ctx.queues.system, 'clean', {});
					// The delete is not awaited inside the job.
					const oldGone = await ctx.eventually(async () => assert.equal(await count(ctx, 'user_ip WHERE "userId" = $1 AND ip = $2', [user.id, '198.51.100.81']), 0), 'old ip deleted').then(() => true, () => false);
					return { job: { name: job.name, ...settled(job) }, oldGone, remaining: (await ctx.sql('SELECT ip FROM user_ip WHERE "userId" = $1 ORDER BY ip', [user.id])).map(row => row.ip) };
				},
			},
			{
				name: 'endedPollNotification notifies the author and local voters',
				run: async () => {
					const author = await ctx.signup('admpoller');
					const voter = await ctx.signup('admpollvoter');
					const noteId = await createNote(ctx, author, { text: 'wm adm poll', poll: { choices: ['a', 'b'], expiredAfter: hour } }, 'adm-poll');
					const vote = await call('notes/polls/vote', { noteId, choice: 0 }, voter);
					const queue = ctx.queues.endedPollNotification;
					const scheduled = (await queue.getDelayed()).filter(job => job?.data?.noteId === noteId);
					const job = await ctx.jobs.inject(queue, null, { noteId });
					await ctx.jobs.remove(scheduled);
					const rows = () => ctx.sql('SELECT "notifieeId", type, "noteId" FROM notification WHERE "noteId" = $1 AND type = $2', [noteId, 'pollEnded']);
					await ctx.eventually(async () => assert.equal((await rows()).length, 2), 'pollEnded notifications').catch(() => {});
					return { vote, scheduled: scheduled.length, job: settled(job), notifications: inOrder(await rows(), [author.id, voter.id], 'notifieeId') };
				},
			},

			// --- account deletion (late: deletes users, notes and files) ---
			{
				name: 'admin/accounts/delete hard-deletes a local user after broadcasting Delete',
				phase: 'late',
				run: async () => {
					const victim = await ctx.signup('admdoomed');
					const witness = await ctx.signup('admwitness');
					const inboxPath = '/wm-adm/loop/inbox';
					const peer = await remote(ctx, 'loop', inboxPath);
					const publicNote = await createNote(ctx, victim, { text: 'wm adm doomed public' }, 'adm-doomed-public');
					const file = await ctx.tools.upload('wm:adm:doomed', victim, ctx.uniquePng('wm adm doomed'), 'image/png', 'wmadm-doomed.png');
					await createNote(ctx, victim, { text: 'wm adm doomed file', fileIds: [file.id] }, 'adm-doomed-file');
					await call('following/create', { userId: witness.id }, victim);
					const reply = await createNote(ctx, witness, { text: 'wm adm reply', replyId: publicNote }, 'adm-witness-reply');
					const renote = await createNote(ctx, witness, { renoteId: publicNote }, 'adm-witness-renote');
					await peer.post({ '@context': AS, id: `${peer.uri}/follows/wmadmdoomed`, type: 'Follow', actor: peer.uri, object: `${ctx.f.base}/users/${victim.id}` });
					await ctx.loopback.waitFor(entry => entry.path === inboxPath && entry.body?.type === 'Accept');
					await ctx.jobs.drained(ctx.queues.deliver);
					await ctx.f.idle();

					const [{ publicKey }] = await ctx.sql('SELECT "publicKey" FROM user_keypair WHERE "userId" = $1', [victim.id]);
					const objects = await storedObjects(ctx, [file.id]);
					const inboxes = await sharedInboxes(ctx);
					const { db, deliver } = ctx.queues;
					let response;
					let accountJobs;
					try {
						const deliveries = await ctx.jobs.capture(deliver, async () => {
							accountJobs = await ctx.jobs.capture(db, async () => { response = await ctx.call('admin/accounts/delete', { userId: victim.id }, admin); },
								{ match: job => job.name === 'deleteAccount' && job.data.user?.id === victim.id });
						}, { match: job => job.data.content?.type === 'Delete' && job.data.user?.id === victim.id, count: inboxes.length });
						const [flags] = await ctx.sql('SELECT "isDeleted", "isSuspended" FROM "user" WHERE id = $1', [victim.id]);
						const mine = deliveries.filter(job => job.data.to === `${ctx.loopback.origin}${inboxPath}`);
						// Deliveries to .invalid hosts would retry for hours.
						await ctx.jobs.remove(deliveries.filter(job => !mine.includes(job)));
						// Release the Delete before the deletion job, as the code comment intends: v12 does not order them.
						const delivered = await ctx.jobs.release(deliver, mine);
						const entry = await ctx.loopback.waitFor(entry => entry.path === inboxPath && entry.body?.type === 'Delete');
						const deleted = await ctx.jobs.release(db, accountJobs, { timeout: 30000 });
						await removedFromDisk(ctx, objects, 'victim storage removed');
						const shown = await call('users/show', { userId: victim.id }, witness);
						const oldToken = await call('i', {}, victim);
						return {
							response: outcome(response), flags,
							accountJob: accountJob(accountJobs[0]),
							deliveries: deliveries.map(delivery).sort((a, b) => (a.to < b.to ? -1 : a.to > b.to ? 1 : 0)),
							delivered: delivered.map(settled), request: request(entry, publicKey), deleted: deleted.map(settled),
							after: {
								users: await count(ctx, '"user" WHERE id = $1', [victim.id]),
								profiles: await count(ctx, 'user_profile WHERE "userId" = $1', [victim.id]),
								notes: await count(ctx, 'note WHERE "userId" = $1', [victim.id]),
								files: await count(ctx, 'drive_file WHERE "userId" = $1', [victim.id]),
								followings: await count(ctx, 'following WHERE "followerId" = $1 OR "followeeId" = $1', [victim.id]),
								// The note FK cascade removes other users' replies and renotes without updating counters.
								witnessNotes: await count(ctx, 'note WHERE id = ANY($1)', [[reply, renote]]),
								witness: (await ctx.sql('SELECT "notesCount", "followersCount" FROM "user" WHERE id = $1', [witness.id]))[0],
								disk: await diskState(objects),
							},
							shown, oldToken,
						};
					} finally {
						await db.resume();
						await deliver.resume();
					}
				},
			},
			{
				name: 'admin/accounts/delete soft-deletes a remote user',
				phase: 'late',
				run: async () => {
					const witness = await ctx.signup('admsoftwitness');
					// A loopback inbox receives the Create of the local reply instead of retrying against an .invalid host.
					const inboxPath = '/wm-adm/soft/inbox';
					const soft = await remote(ctx, 'soft', inboxPath);
					const noteId = await remoteNote(ctx, soft, 'wm-adm-soft', [serve(ctx, '/wm-adm/soft.png', ctx.uniquePng('wm adm soft'))]);
					const files = await remoteFiles(ctx, soft.id, 'wm:adm:soft');
					const reply = await createNote(ctx, witness, { text: 'wm adm soft reply', replyId: noteId }, 'adm-soft-reply');
					const replyDelivered = await ctx.loopback.waitFor(entry => entry.path === inboxPath && entry.body?.type === 'Create').then(entry => entry.status, () => null);
					await ctx.jobs.drained(ctx.queues.deliver);
					const objects = await storedObjects(ctx, files);
					let response;
					const jobs = await ctx.jobs.capture(ctx.queues.db, async () => { response = await ctx.call('admin/accounts/delete', { userId: soft.id }, admin); },
						{ match: job => job.name === 'deleteAccount' && job.data.user?.id === soft.id });
					const deleted = await ctx.jobs.release(ctx.queues.db, jobs, { timeout: 30000 });
					state.softRemote = soft.id;
					await removedFromDisk(ctx, objects, 'soft storage removed');
					return {
						replyDelivered, response: outcome(response), accountJob: accountJob(jobs[0]), deleted: deleted.map(settled),
						user: (await ctx.sql('SELECT "isDeleted", "isSuspended" FROM "user" WHERE id = $1', [soft.id]))[0] ?? null,
						notes: await count(ctx, 'note WHERE "userId" = $1', [soft.id]),
						files: await count(ctx, 'drive_file WHERE "userId" = $1', [soft.id]),
						reply: await count(ctx, 'note WHERE id = $1', [reply]),
						disk: await diskState(objects),
					};
				},
			},
			{
				// DeleteAccountService always passes soft: false and has no admin or moderator guard.
				name: 'admin/delete-account hard-deletes local and remote users',
				phase: 'late',
				run: async () => {
					const victim = await ctx.signup('admdoomed2');
					await createNote(ctx, victim, { text: 'wm adm doomed2' }, 'adm-doomed2');
					const file = await ctx.tools.upload('wm:adm:doomed2', victim, ctx.uniquePng('wm adm doomed2'), 'image/png', 'wmadm-doomed2.png');
					const objects = await storedObjects(ctx, [file.id]);
					const inboxes = await sharedInboxes(ctx);
					const { db, deliver } = ctx.queues;
					try {
						let localResponse;
						let localJobs;
						const deliveries = await ctx.jobs.capture(deliver, async () => {
							localJobs = await ctx.jobs.capture(db, async () => { localResponse = await ctx.call('admin/delete-account', { userId: victim.id }, admin); },
								{ match: job => job.name === 'deleteAccount' && job.data.user?.id === victim.id });
						}, { match: job => job.data.content?.type === 'Delete' && job.data.user?.id === victim.id, count: inboxes.length });
						await ctx.jobs.remove(deliveries);
						await ctx.jobs.release(deliver, []);
						const localDeleted = await ctx.jobs.release(db, localJobs, { timeout: 30000 });
						await removedFromDisk(ctx, objects, 'doomed2 storage removed');

						const hard = await remote(ctx, 'hard');
						await remoteNote(ctx, hard, 'wm-adm-hard');
						let remoteResponse;
						const remoteJobs = await ctx.jobs.capture(db, async () => { remoteResponse = await ctx.call('admin/delete-account', { userId: hard.id }, admin); },
							{ match: job => job.name === 'deleteAccount' && job.data.user?.id === hard.id });
						const remoteDeleted = await ctx.jobs.release(db, remoteJobs, { timeout: 30000 });

						// An already deleted user returns early: no job is queued.
						let again = null;
						if (state.softRemote) {
							await ctx.jobs.pause(db);
							const response = await call('admin/delete-account', { userId: state.softRemote });
							await ctx.call('meta', {});
							const queued = (await db.getJobs(['paused', 'waiting'], 0, -1, true)).filter(job => job?.data?.user?.id === state.softRemote).length;
							await db.resume();
							again = { response, queued, user: (await ctx.sql('SELECT "isDeleted" FROM "user" WHERE id = $1', [state.softRemote]))[0] ?? null };
						}
						return {
							local: {
								response: outcome(localResponse), accountJob: accountJob(localJobs[0]), deliveries: deliveries.map(job => job.data.to).sort(),
								deleted: localDeleted.map(settled),
								users: await count(ctx, '"user" WHERE id = $1', [victim.id]),
								notes: await count(ctx, 'note WHERE "userId" = $1', [victim.id]),
								files: await count(ctx, 'drive_file WHERE "userId" = $1', [victim.id]),
								disk: await diskState(objects),
							},
							remote: {
								response: outcome(remoteResponse), accountJob: accountJob(remoteJobs[0]), deleted: remoteDeleted.map(settled),
								users: await count(ctx, '"user" WHERE id = $1', [hard.id]),
								notes: await count(ctx, 'note WHERE "userId" = $1', [hard.id]),
							},
							again,
							unknown: await call('admin/delete-account', { userId: missing }),
						};
					} finally {
						await db.resume();
						await deliver.resume();
					}
				},
			},

			// --- last: global effects on every ownerless or cached remote file, and on delayed jobs ---
			{
				// Ownerless files back the copied and imported emojis, which break afterwards.
				name: 'admin/drive/cleanup deletes every ownerless file',
				phase: 'last',
				run: async () => {
					const ids = state.ownerless;
					const files = inOrder(await ctx.sql('SELECT id, name, "storedInternal" FROM drive_file WHERE id = ANY($1)', [ids]), ids);
					const others = await count(ctx, 'drive_file WHERE "userId" IS NULL AND NOT id = ANY($1)', [ids]);
					const objects = await storedObjects(ctx, ids);
					const emojis = [state.emoji.importA, state.emoji.importRemote].filter(Boolean);
					const fetchEmojis = async () => {
						const rows = inOrder(await ctx.sql('SELECT id, "originalUrl" FROM emoji WHERE id = ANY($1)', [emojis]), emojis);
						return Promise.all(rows.map(async ({ id, originalUrl }) => ({ id, originalUrl, status: (await fetch(originalUrl, { signal: AbortSignal.timeout(15000) })).status })));
					};
					const before = { files, others, disk: await diskState(objects), emojis: await fetchEmojis() };
					const response = await call('admin/drive/cleanup', {});
					const rowsGone = await ctx.eventually(async () => assert.equal(await ownerlessCount(), 0), 'ownerless files deleted').then(() => true, () => false);
					await removedFromDisk(ctx, objects, 'ownerless storage removed');
					return { before, response, rowsGone, after: { disk: await diskState(objects), emojis: await fetchEmojis() } };
				},
			},
			{
				name: 'admin/drive/clean-remote-files turns cached remote files into links',
				phase: 'last',
				run: async () => {
					// The cached file kept by the federation/delete-all-files scenario; a last-phase scenario creates no notes.
					const ids = state.fedKeep;
					const objects = await storedObjects(ctx, ids);
					const queue = ctx.queues.objectStorage;
					let response;
					const jobs = await ctx.jobs.capture(queue, async () => { response = await ctx.call('admin/drive/clean-remote-files', {}, admin); }, { match: job => job.name === 'cleanRemoteFiles' });
					const done = await ctx.jobs.release(queue, jobs, { timeout: 30000 });
					// deletePostProcess's update is not awaited inside the job.
					const linked = await ctx.eventually(async () => assert.equal(await count(ctx, 'drive_file WHERE id = ANY($1) AND NOT "isLink"', [ids]), 0), 'remote files linked').then(() => true, () => false);
					await removedFromDisk(ctx, objects, 'remote storage removed');
					const rows = inOrder(await ctx.sql(`SELECT id, uri, url = uri AS "urlIsUri", url, "isLink", "storedInternal", "thumbnailUrl", "webpublicUrl",
						"accessKey" ~ '^[0-9a-f-]{36}$' AS "accessKeyIsUuid", "thumbnailAccessKey" LIKE 'thumbnail-%' AS "thumbnailKeyPrefixed", "webpublicAccessKey" LIKE 'webpublic-%' AS "webpublicKeyPrefixed"
						FROM drive_file WHERE id = ANY($1)`, [ids]), ids);
					return {
						response: outcome(response), jobs: jobs.map(job => ({ name: job.name, data: job.data })), done: done.map(settled), linked, rows,
						cachedRemoteFilesLeft: await count(ctx, 'drive_file WHERE "userHost" IS NOT NULL AND NOT "isLink"'),
						disk: await diskState(objects),
					};
				},
			},
			{
				// The kept file is a link again (previous scenario): /files downloads its uri on every
				// request and converts the derivatives on the fly. A last-phase scenario creates no
				// notes, so the SVG link is a synthetic copy of that row.
				name: 'expired remote links are served through /files',
				phase: 'last',
				run: async () => {
					const [file] = await ctx.sql('SELECT id, uri, "isLink", "storedInternal", "accessKey", "thumbnailAccessKey", "webpublicAccessKey" FROM drive_file WHERE id = $1', [state.fedKeep[0]]);
					assert.ok(file?.isLink && !file.storedInternal, 'the kept remote file is a link');
					const upstreamPath = new URL(file.uri).pathname;
					const upstream = ctx.loopback.requests.length;
					const upstreamGets = () => ctx.loopback.requests.slice(upstream).filter(entry => entry.method === 'GET' && new URL(entry.path, 'http://loopback.invalid').pathname === upstreamPath).length;
					const upstreamBytes = ctx.uniquePng('wm adm keep');
					const original = await servedFile(ctx, file.accessKey, bytes => ({ sha256: sha256(bytes), sameAsUpstream: bytes.equals(upstreamBytes) }));
					const derivative = bytes => ({ ...derivativeFacts(bytes), sameAsUpstream: bytes.equals(upstreamBytes) });
					const served = {
						original,
						thumbnail: await servedFile(ctx, file.thumbnailAccessKey, derivative),
						webpublic: await servedFile(ctx, file.webpublicAccessKey, derivative),
					};
					// Upstream downloads made by the three requests above.
					const upstreamRequests = upstreamGets();

					// A later route wins; removing it restores the original upstream.
					const failing = {};
					for (const status of [404, 500]) {
						const restore = ctx.loopback.route('GET', upstreamPath, { status, type: 'text/plain', body: `wm adm upstream ${status}` });
						try {
							failing[status] = await servedFile(ctx, file.accessKey, bytes => ({ sha256: sha256(bytes) }));
						} finally {
							restore();
						}
					}
					const restored = await servedFile(ctx, file.accessKey, bytes => ({ sameAsUpstream: bytes.equals(upstreamBytes) }));

					// Synthetic link row: a copy of the kept file with an SVG upstream and fixed keys.
					// It has no stored object and is deleted below.
					const svgPath = '/wm-adm/link.svg';
					const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48" viewBox="0 0 64 48"><rect width="32" height="48" fill="#f00"/><rect x="32" width="32" height="48" fill="#00f"/></svg>';
					const removeSvgRoute = ctx.loopback.route('GET', svgPath, { status: 200, type: 'image/svg+xml', body: svg });
					const key = '00000000-0000-4000-8000-00000000ad51';
					const svgFile = {
						id: ctx.alias('wmadmsvglink', 'f:wm:adm:svg-link'), uri: `${ctx.loopback.origin}${svgPath}`, url: `${ctx.loopback.origin}${svgPath}`,
						type: 'image/svg+xml', name: 'link.svg', accessKey: key, thumbnailAccessKey: `thumbnail-${key}`, webpublicAccessKey: `webpublic-${key}`,
					};
					let svgLink;
					try {
						await ctx.sql(`INSERT INTO drive_file SELECT * FROM jsonb_populate_record(NULL::drive_file,
							(SELECT to_jsonb(d) FROM drive_file d WHERE id = $1) || $2::jsonb)`, [file.id, JSON.stringify(svgFile)]);
						svgLink = {
							original: await servedFile(ctx, svgFile.accessKey, bytes => ({ sha256: sha256(bytes), sameAsUpstream: bytes.equals(Buffer.from(svg)) })),
							thumbnail: await servedFile(ctx, svgFile.thumbnailAccessKey, derivativeFacts),
							webpublic: await servedFile(ctx, svgFile.webpublicAccessKey, derivativeFacts),
						};
					} finally {
						removeSvgRoute();
						await ctx.sql('DELETE FROM drive_file WHERE id = $1', [svgFile.id]);
					}
					const syntheticRowsLeft = await count(ctx, 'drive_file WHERE id = $1', [svgFile.id]);
					assert.equal(syntheticRowsLeft, 0, 'synthetic SVG link row left');
					return { served, upstreamRequests, failing, restored, svgLink, syntheticRowsLeft };
				},
			},
			{
				// Bull's clean() runs after the response; the injected jobs are polled.
				name: 'admin/queue/clear removes delayed deliver and inbox jobs',
				phase: 'last',
				run: async () => {
					const { deliver, inbox, db } = ctx.queues;
					const options = { delay: hour, removeOnComplete: true, removeOnFail: true };
					const deliverJob = await deliver.add({ user: { id: admin.id }, content: { type: 'Note' }, to: 'https://wm-adm-clear.example.invalid/inbox' }, options);
					const inboxJob = await inbox.add({ activity: { type: 'Note' }, signature: {} }, options);
					const control = await db.add('deleteDriveFiles', { user: { id: missing } }, options);
					try {
						await ctx.f.idle();
						const response = await call('admin/queue/clear', {});
						const removed = await ctx.eventually(async () => {
							assert.equal(await deliver.getJob(deliverJob.id), null);
							assert.equal(await inbox.getJob(inboxJob.id), null);
						}, 'delayed jobs cleaned').then(() => true, () => false);
						const controlJob = await db.getJob(control.id);
						return {
							response, removed,
							deliverJobLeft: (await deliver.getJob(deliverJob.id)) != null,
							inboxJobLeft: (await inbox.getJob(inboxJob.id)) != null,
							controlState: controlJob ? await controlJob.getState() : null,
							logs: await ctx.sql('SELECT "userId", type, info FROM moderation_log WHERE type = $1 ORDER BY "createdAt"', ['clearQueue']),
						};
					} finally {
						await ctx.jobs.remove([{ queue: db, id: control.id }, { queue: deliver, id: deliverJob.id }, { queue: inbox, id: inboxJob.id }]);
					}
				},
			},
		];
	},
};
