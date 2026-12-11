/**
 * Drive reads: usage, file and folder listings, lookups by name, hash, id and
 * url, attached notes, and the moderator file views.
 *
 * Not in the matrix (they write): drive/files/create, update, delete,
 * upload-from-url, drive/folders/create, update, delete,
 * admin/drive/cleanup, admin/drive/clean-remote-files,
 * admin/delete-all-files-of-a-user.
 *
 * The domain owns folders d:drive:*, the files f:drive:*, a moderator with a
 * 1 MB capacity override, and one remote actor on each remote host (four files
 * on remote-a, one on remote-b).
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { eventually, root } from '../harness.mjs';
import { fixtureQueues, remoteActor } from '../remote-actor.mjs';

const MB = 1024 * 1024;
const resource = name => readFile(resolve(root, 'packages/backend/test/resources', name));
const storedColumns = ['url', 'thumbnailUrl', 'webpublicUrl', 'accessKey', 'thumbnailAccessKey', 'webpublicAccessKey', 'src'];
const loggedRequest = { ip: '192.0.2.40', headers: { 'user-agent': 'matrix-drive', 'x-forwarded-for': '192.0.2.40' } };

async function seed(f, o, base) {
	const { users, tools: { call, post } } = base;
	const { admin, followee, viewer } = users;

	// The token cache never expires and the override publishes no event, so both
	// changes precede the moderator's first authenticated call.
	const moderator = await call('signup', { username: 'mxdrivemod', password: 'matrix-pass-24' });
	o.alias(moderator.id, 'u:drive:moderator');
	await call('admin/drive-capacity-override', { userId: moderator.id, overrideMb: 1 }, admin);
	await call('admin/moderators/add', { userId: moderator.id }, admin);
	const { rows: [log] } = await f.db.query(`SELECT id FROM moderation_log WHERE type = 'change-drive-capacity-override' AND info->>'targetId' = $1`, [moderator.id]);
	o.alias(log.id, 'drive:moderation-log/capacity-override');
	// The runner resolves viewers through seed.users only.
	users['drive:moderator'] = moderator;

	const folders = {};
	const folder = async (label, owner, name, parent) => {
		folders[label] = await call('drive/folders/create', { name, ...(parent ? { parentId: folders[parent].id } : {}) }, owner);
		o.alias(folders[label].id, `d:drive:${label}`);
	};
	await folder('followee/a', followee, 'matrix a');
	await folder('followee/b', followee, 'matrix b');
	await folder('followee/c', followee, 'matrix dup');
	await folder('followee/d', followee, 'matrix dup');
	await folder('followee/a/sub', followee, 'matrix dup', 'followee/a');
	await folder('followee/a/sub/deep', followee, 'matrix deep', 'followee/a/sub');
	// Beside sub: names that differ from a queried name by case or suffix, and a
	// namesake of the root folder a. Four subfolders let parentId page by cursor.
	await folder('followee/a/upper', followee, 'Matrix dup', 'followee/a');
	await folder('followee/a/dupe', followee, 'matrix dupe', 'followee/a');
	await folder('followee/a/named-a', followee, 'matrix a', 'followee/a');
	await folder('followee/deleted', followee, 'matrix deleted');
	await call('drive/folders/delete', { folderId: folders['followee/deleted'].id }, followee);
	await folder('viewer/dup', viewer, 'matrix dup');
	// Followee listing the children of viewer's folder must not see this one.
	await folder('viewer/dup/child', viewer, 'matrix child', 'viewer/dup');

	// Storage keys are random: every stored URL and access key gets the file's role name.
	const files = {};
	const stored = async (label, column, value) => {
		const { rows: [row] } = await f.db.query(`SELECT id, md5, size, ${storedColumns.map(name => `"${name}"`).join(', ')} FROM drive_file WHERE "${column}" = $1`, [value]);
		assert.ok(row, `drive file ${label} stored`);
		assert.ok(!o.aliases.has(row.id), `drive file ${label} must be new, not an earlier file with the same bytes`);
		o.alias(row.id, `f:drive:${label}`);
		for (const name of storedColumns) if (row[name]) o.alias(row[name], `f:drive:${label}:${name}`);
		files[label] = row;
	};
	const upload = async (label, owner, bytes, name, { folderId, force = false } = {}) => {
		const form = new FormData();
		form.set('i', owner.token);
		if (folderId) form.set('folderId', folders[folderId].id);
		if (force) form.set('force', 'true');
		form.set('file', new Blob([bytes]), name);
		const response = await fetch(`${f.base}/api/drive/files/create`, { method: 'POST', body: form, signal: AbortSignal.timeout(15000) });
		const file = await response.json();
		assert.equal(response.status, 200, `seed upload ${label}: ${JSON.stringify(file).slice(0, 500)}`);
		await f.idle();
		await stored(label, 'id', file.id);
	};
	await upload('followee/gif', followee, await resource('anime.gif'), 'anime.gif', { folderId: 'followee/a' });
	await upload('followee/svg', followee, await resource('image.svg'), 'image.svg', { folderId: 'followee/a/sub' });
	await upload('followee/in-deep', followee, await resource('Lenna.jpg'), 'lenna.jpg', { folderId: 'followee/a/sub/deep' });
	await upload('followee/in-c', followee, await resource('with-xml-def.svg'), 'defs.svg', { folderId: 'followee/c' });
	// EXIF orientation 8: a webpublic JPEG is generated, and public packs swap width and height.
	await upload('followee/rotated', followee, await resource('rotate.jpg'), 'rotate.jpg');
	// Typed image/apng, so it is an image/* but not an image/png.
	await upload('followee/anime', followee, await resource('anime.png'), 'anime.png');
	await upload('viewer/in-folder', viewer, await resource('anime.png'), 'viewer-folder.png', { folderId: 'viewer/dup' });
	await upload('followee/deleted', followee, Buffer.from('matrix deleted drive file\n'), 'deleted.txt');
	await call('drive/files/delete', { fileId: files['followee/deleted'].id }, followee);
	// Forced copies of f:followee/image: same md5 and name, other folders.
	const png = await resource('with-alpha.png');
	await upload('followee/image-in-a', followee, png, 'image.png', { folderId: 'followee/a', force: true });
	await upload('followee/image-copy', followee, png, 'image.png', { force: true });
	// Near misses of image.png beside image-in-a (text bytes, typed application/octet-stream); folder a then holds four files.
	await upload('followee/upper-in-a', followee, Buffer.from('matrix near miss by case\n'), 'Image.png', { folderId: 'followee/a' });
	await upload('followee/suffix-in-a', followee, Buffer.from('matrix near miss by suffix\n'), 'image.png.bak', { folderId: 'followee/a' });
	// Uploads store these only while IP logging is on, and the admin call closing
	// such a window would log an address the admin domain checks; set them directly.
	await f.db.query('UPDATE drive_file SET "requestIp" = $2, "requestHeaders" = $3 WHERE id = $1', [files['followee/rotated'].id, loggedRequest.ip, loggedRequest.headers]);
	// Specified to nobody, so no timeline, antenna or mention read sees it.
	await post('drive:followee/carrier', followee, { text: 'drive carrier', visibility: 'specified', visibleUserIds: [], fileIds: ['followee/rotated', 'followee/gif', 'followee/svg'].map(label => files[label].id) });

	// Remote files: a new actor on each remote host posts notes (specified to
	// nobody) whose attachments the application downloads from a loopback server.
	const remote = {};
	const images = new Map();
	const server = http.createServer((request, response) => {
		const body = images.get(request.url);
		response.writeHead(body ? 200 : 404, { 'content-type': 'image/png' });
		response.end(body);
	});
	await new Promise(done => server.listen(0, '127.0.0.1', done));
	const [inbox] = fixtureQueues(f, ['inbox']);
	try {
		// Four files on remote-a let the host and remote-user filters page by cursor. Each
		// has its own bytes (one owner's equal bytes share a file) and its own note: one
		// note's attachments download two at a time, so their ids would race.
		for (const [role, host, id, sensitive, attachments] of [
			['remote-a', 'remote-a.example.invalid', 'mxdriveremote1', false, { image: png, lenna: await resource('Lenna.png'), gif: await resource('anime.gif'), jpeg: await resource('Lenna.jpg') }],
			['remote-b', 'remote-b.example.invalid', 'mxdriveremote2', true, { image: await resource('anime.png') }],
		]) {
			const actor = await remoteActor(f, { id, instanceId: `${id}i`, username: `mxdrive${role.replace('-', '')}`, host, template: users.stranger.id, inbox });
			o.alias(id, `u:drive:${role}`);
			remote[role] = { id, host };
			for (const [name, bytes] of Object.entries(attachments)) {
				const suffix = name === 'image' ? '' : `-${name}`;
				images.set(`/${role}${suffix}.png`, bytes);
				const src = `http://127.0.0.1:${server.address().port}/${role}${suffix}.png`;
				const object = {
					id: `https://${host}/notes/drive-carrier${suffix}`, type: 'Note', attributedTo: actor.uri, to: [], cc: [], sensitive,
					content: '<p>drive carrier</p>', published: new Date().toISOString(), tag: [],
					attachment: [{ type: 'Document', mediaType: 'image/png', url: src, name: `${role} ${name}` }],
				};
				await actor.post({ '@context': 'https://www.w3.org/ns/activitystreams', id: `https://${host}/activities/create-drive-carrier${suffix}`, type: 'Create', actor: actor.uri, object });
				// The inbox job does not await note creation, and idle does not track the download.
				const note = await eventually(async () => {
					const { rows: [row] } = await f.db.query('SELECT id FROM note WHERE uri = $1', [object.id]);
					assert.ok(row);
					return row;
				}, `drive ${role} carrier${suffix} note stored`);
				await f.idle();
				o.alias(note.id, `n:drive:${role}/carrier${suffix}`);
				await stored(`${role}/${name}`, 'uri', src);
			}
		}
	} finally {
		await inbox.close();
		server.close();
		server.closeAllConnections();
	}

	const sizeOf = labels => labels.reduce((sum, label) => sum + (files[label] ?? base.files[label]).size, 0);
	const followeeFiles = ['followee/image', 'followee/text', 'followee/sensitive', ...Object.keys(files).filter(label => label.startsWith('followee/') && label !== 'followee/deleted')];
	return {
		drive: {
			folders, files, remote,
			// The i domain later adds viewer's second gallery image (rotate.jpg, 12624 bytes).
			usage: { followee: sizeOf(followeeFiles), viewer: sizeOf(['viewer/image', 'viewer/in-folder']) + 12624 },
			missingUrl: `${f.base}/files/matrix-missing`,
		},
	};
}

const single = { paging: 'none', fullLimit: null };
const unorderedList = { paging: 'none', fullLimit: null, order: 'unordered' };
const facts = (...pairs) => pairs.filter(([, actual, expected]) => !isDeepStrictEqual(actual, expected))
	.map(([what, actual, expected]) => `${what} is ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
const fails = (status, code) => ({ ...single, status, verify: body => facts(['error code', body?.error?.code, code]) });

const specs = ({ users, files: baseFiles, notes, drive }) => {
	const file = label => drive.files[label] ?? baseFiles[label];
	const folderLabels = { a: 'followee/a', sub: 'followee/a/sub', deep: 'followee/a/sub/deep', b: 'followee/b', c: 'followee/c', deleted: 'followee/deleted', 'viewer-dup': 'viewer/dup' };
	const folderId = name => drive.folders[folderLabels[name]].id;
	const byFolder = (key, names) => names.map(name => ({ label: `${key}=${name}`, params: { [key]: folderId(name) } }));
	const types = list => list.map(type => ({ label: `type=${type}`, params: { type } }));
	const md5 = { 'with-alpha': baseFiles['followee/image'].md5, 'lenna-png': baseFiles['followee/sensitive'].md5, apng: file('followee/anime').md5, deleted: file('followee/deleted').md5 };
	const remoteA = drive.remote['remote-a'];
	const isFile = label => body => facts(['id', body.id, file(label).id]);
	// The detail pack walks the parent chain: deep (1 file), sub (1 folder, 1 file), a (4 folders, 4 files).
	const deepChain = folder => facts(
		['folder', [folder?.id, folder?.foldersCount, folder?.filesCount], [folderId('deep'), 0, 1]],
		['parent', [folder?.parent?.id, folder?.parent?.foldersCount, folder?.parent?.filesCount], [folderId('sub'), 1, 1]],
		['grandparent', [folder?.parent?.parent?.id, folder?.parent?.parent?.foldersCount, folder?.parent?.parent?.filesCount], [folderId('a'), 4, 4]],
		['grandparent has a parent key', Object.hasOwn(folder?.parent?.parent ?? {}, 'parent'), false],
	);
	// Cases shared by drive/files/show and admin/drive/show-file; staff[0] reads the single-viewer cases.
	// An endpoint that application tokens cannot call also refuses anonymous callers before the credential check.
	const fileShow = (endpoint, staff, verifyImage, anonymous = fails(401, 'CREDENTIAL_REQUIRED')) => [
		{ endpoint, label: 'fileId=followee/image', params: { fileId: file('followee/image').id }, viewers: staff, ...single, verify: verifyImage },
		{ endpoint, label: 'fileId=followee/image', params: { fileId: file('followee/image').id }, viewers: ['viewer'], ...fails(400, 'ACCESS_DENIED') },
		{ endpoint, label: 'fileId=followee/image', params: { fileId: file('followee/image').id }, viewers: [null], ...anonymous },
		{ endpoint, label: 'fileId=followee/deleted', params: { fileId: file('followee/deleted').id }, viewers: staff.slice(0, 1), ...fails(400, 'NO_SUCH_FILE') },
		{ endpoint, label: 'url=url of followee/image', params: { url: file('followee/image').url }, viewers: staff, ...single, verify: isFile('followee/image') },
		{ endpoint, label: 'url=thumbnailUrl of followee/image', params: { url: file('followee/image').thumbnailUrl }, viewers: staff.slice(0, 1), ...single, verify: isFile('followee/image') },
		{ endpoint, label: 'url=webpublicUrl of followee/rotated', params: { url: file('followee/rotated').webpublicUrl }, viewers: staff.slice(0, 1), ...single, verify: isFile('followee/rotated') },
		{ endpoint, label: 'url=unknown', params: { url: drive.missingUrl }, viewers: staff.slice(0, 1), ...fails(400, 'NO_SUCH_FILE') },
	];
	return [
		{
			endpoint: 'drive', viewers: ['followee', 'viewer', 'lonely', 'drive:moderator'], ...single,
			// v12: SUM over no rows gives parseInt(null) = NaN, which serializes as null.
			verify: (body, { viewer }) => facts(['body', body, {
				followee: { capacity: 1024 * MB, usage: drive.usage.followee },
				viewer: { capacity: 1024 * MB, usage: drive.usage.viewer },
				lonely: { capacity: 1024 * MB, usage: null },
				'drive:moderator': { capacity: 1 * MB, usage: null },
			}[viewer]]),
		},
		{ endpoint: 'drive', viewers: ['suspended'], ...fails(403, 'YOUR_ACCOUNT_SUSPENDED') },
		{ endpoint: 'drive', viewers: [null], ...fails(401, 'CREDENTIAL_REQUIRED') },

		{
			endpoint: 'drive/files', viewers: ['followee'], paging: 'id',
			extra: [...byFolder('folderId', ['a', 'sub', 'deep', 'b', 'viewer-dup']), ...types(['image/png', 'image/*', 'image/jpeg', 'application/octet-stream']), { label: 'folderId=a type=image/png', params: { folderId: folderId('a'), type: 'image/png' } }],
		},
		{ endpoint: 'drive/files', viewers: ['viewer'], paging: 'id', extra: byFolder('folderId', ['viewer-dup']) },
		// The type pattern rejects '+', so v12 cannot filter SVG files.
		{ endpoint: 'drive/files', label: 'type=image/svg+xml', params: { type: 'image/svg+xml' }, viewers: ['followee'], ...fails(400, 'INVALID_PARAM') },
		{ endpoint: 'drive/stream', viewers: ['followee'], paging: 'id', extra: types(['image/png', 'image/*', 'image/gif', 'application/octet-stream']) },
		{ endpoint: 'drive/stream', viewers: ['viewer'], paging: 'id' },
		{ endpoint: 'drive/stream', label: 'type=image/svg+xml', params: { type: 'image/svg+xml' }, viewers: ['followee'], ...fails(400, 'INVALID_PARAM') },
		{ endpoint: 'drive/folders', viewers: ['followee'], paging: 'id', extra: byFolder('folderId', ['a', 'sub', 'b', 'viewer-dup']) },
		{ endpoint: 'drive/folders', viewers: ['viewer'], paging: 'id', extra: byFolder('folderId', ['viewer-dup', 'a']) },

		// Owner only, no ORDER BY, no visibility filter; attached files use the public pack.
		...[['followee/image', 'followee'], ['followee/rotated', 'followee'], ['followee/text', 'followee'], ['followee/sensitive', 'followee'], ['followee/anime', 'followee'], ['viewer/image', 'viewer']].map(([label, owner]) => ({
			endpoint: 'drive/files/attached-notes', label: `of ${label}`, params: { fileId: file(label).id }, viewers: [owner], ...unorderedList,
			...(label === 'followee/rotated' ? {
				verify: body => {
					const attached = body.find(note => note.id === notes['drive:followee/carrier'].id)?.files.find(item => item.id === file(label).id);
					return facts(['public properties', attached?.properties, { width: 256, height: 512 }], ['public url', attached?.url, file(label).webpublicUrl]);
				},
			} : {}),
		})),
		{ endpoint: 'drive/files/attached-notes', label: 'of followee/image', params: { fileId: file('followee/image').id }, viewers: ['viewer', 'admin'], ...fails(400, 'NO_SUCH_FILE') },
		{ endpoint: 'drive/files/attached-notes', label: 'of followee/deleted', params: { fileId: file('followee/deleted').id }, viewers: ['followee'], ...fails(400, 'NO_SUCH_FILE') },

		{ endpoint: 'drive/files/check-existence', label: 'md5 of with-alpha', params: { md5: md5['with-alpha'] }, viewers: ['followee', 'viewer', 'lonely'], ...single, verify: (body, { viewer }) => facts(['exists', body, viewer !== 'lonely']) },
		{ endpoint: 'drive/files/check-existence', label: 'md5 of lenna-png', params: { md5: md5['lenna-png'] }, viewers: ['followee', 'viewer'], ...single, verify: (body, { viewer }) => facts(['exists', body, viewer === 'followee']) },
		{ endpoint: 'drive/files/check-existence', label: 'md5 of deleted', params: { md5: md5.deleted }, viewers: ['followee'], ...single, verify: body => facts(['exists', body, false]) },

		{ endpoint: 'drive/files/find', label: 'name=image.png', params: { name: 'image.png' }, viewers: ['followee', 'viewer'], ...unorderedList, extra: byFolder('folderId', ['a', 'viewer-dup']) },
		{ endpoint: 'drive/files/find', label: 'name=viewer.png', params: { name: 'viewer.png' }, viewers: ['viewer'], ...unorderedList },
		{ endpoint: 'drive/files/find', label: 'name=deleted.txt', params: { name: 'deleted.txt' }, viewers: ['followee'], ...unorderedList },
		{ endpoint: 'drive/files/find-by-hash', label: 'md5 of with-alpha', params: { md5: md5['with-alpha'] }, viewers: ['followee', 'viewer', 'stranger', 'lonely'], ...unorderedList },
		{ endpoint: 'drive/files/find-by-hash', label: 'md5 of apng', params: { md5: md5.apng }, viewers: ['followee', 'viewer'], ...unorderedList },
		{ endpoint: 'drive/files/find-by-hash', label: 'md5 of deleted', params: { md5: md5.deleted }, viewers: ['followee'], ...unorderedList },

		// Staff may read any file here; the folder chain and owner are packed.
		...fileShow('drive/files/show', ['followee', 'admin', 'drive:moderator'], body => facts(['id', body.id, file('followee/image').id], ['owner', [body.userId, body.user?.id], [users.followee.id, users.followee.id]])),
		{ endpoint: 'drive/files/show', label: 'fileId=followee/in-deep', params: { fileId: file('followee/in-deep').id }, viewers: ['followee'], ...single, verify: body => deepChain(body.folder) },
		{ endpoint: 'drive/files/show', label: 'fileId=followee/rotated', params: { fileId: file('followee/rotated').id }, viewers: ['followee'], ...single, verify: body => facts(['self properties', body.properties, { width: 512, height: 256, orientation: 8 }]) },
		{ endpoint: 'drive/files/show', label: 'fileId=remote-a/image', params: { fileId: file('remote-a/image').id }, viewers: ['admin'], ...single, verify: body => facts(['owner', [body.userId, body.user?.host], [remoteA.id, remoteA.host]]) },

		{ endpoint: 'drive/folders/find', label: 'name=matrix dup', params: { name: 'matrix dup' }, viewers: ['followee', 'viewer'], ...unorderedList, extra: byFolder('parentId', ['a', 'sub']) },
		{ endpoint: 'drive/folders/find', label: 'name=matrix a', params: { name: 'matrix a' }, viewers: ['followee'], ...unorderedList },
		{ endpoint: 'drive/folders/find', label: 'name=matrix deleted', params: { name: 'matrix deleted' }, viewers: ['followee'], ...unorderedList },
		...[['a', [4, 4]], ['b', [0, 0]], ['c', [0, 1]]].map(([name, counts]) => ({
			endpoint: 'drive/folders/show', label: `folderId=${name}`, params: { folderId: folderId(name) }, viewers: ['followee'], ...single,
			verify: body => facts(['counts', [body.foldersCount, body.filesCount], counts], ['parent', [body.parentId, Object.hasOwn(body, 'parent')], [null, false]]),
		})),
		{ endpoint: 'drive/folders/show', label: 'folderId=deep', params: { folderId: folderId('deep') }, viewers: ['followee'], ...single, verify: deepChain },
		// Owner only: no staff bypass, unlike drive/files/show.
		{ endpoint: 'drive/folders/show', label: 'folderId=deep', params: { folderId: folderId('deep') }, viewers: ['viewer', 'admin'], ...fails(400, 'NO_SUCH_FOLDER') },
		{ endpoint: 'drive/folders/show', label: 'folderId=deleted', params: { folderId: drive.folders['followee/deleted'].id }, viewers: ['followee'], ...fails(400, 'NO_SUCH_FOLDER') },

		{
			endpoint: 'admin/drive/files', viewers: ['admin', 'drive:moderator'], paging: 'id',
			extra: [
				{ label: 'origin=combined', params: { origin: 'combined' } },
				{ label: 'origin=remote', params: { origin: 'remote' } },
				// v12 keeps the default origin=local, so this finds nothing.
				{ label: 'hostname=remote-a', params: { hostname: remoteA.host } },
				{ label: 'origin=combined hostname=remote-a', params: { origin: 'combined', hostname: remoteA.host } },
				{ label: 'origin=remote hostname=remote-b', params: { origin: 'remote', hostname: drive.remote['remote-b'].host } },
				{ label: 'userId=followee', params: { userId: users.followee.id } },
				// A userId makes origin and hostname ignored.
				{ label: 'userId=remote-a', params: { userId: remoteA.id } },
				{ label: 'userId=remote-a hostname=remote-b', params: { userId: remoteA.id, hostname: drive.remote['remote-b'].host } },
				{ label: 'userId=lonely', params: { userId: users.lonely.id } },
				...types(['image/png', 'image/*']),
				{ label: 'origin=remote type=image/png', params: { origin: 'remote', type: 'image/png' } },
			],
		},
		// requireCredential is false here, so anonymous gets the moderator check's 400.
		{ endpoint: 'admin/drive/files', viewers: ['viewer', null], ...fails(400, 'ACCESS_DENIED') },
		{ endpoint: 'admin/drive/files', label: 'type=image/svg+xml', params: { type: 'image/svg+xml' }, viewers: ['admin'], ...fails(400, 'INVALID_PARAM') },

		// Raw columns. followee/image has no logged request; followee/rotated has one, shown to admins only.
		...fileShow('admin/drive/show-file', ['admin', 'drive:moderator'], body => facts(
			['id', body.id, file('followee/image').id], ['flags', [body.isSensitive, body.isLink, body.storedInternal], [false, false, true]],
			['remote columns', [body.userHost, body.src, body.uri], [null, null, null]], ['request', [body.requestIp, body.requestHeaders], [null, null]],
		), fails(400, 'ACCESS_DENIED')),
		{ endpoint: 'admin/drive/show-file', label: 'fileId=followee/rotated', params: { fileId: file('followee/rotated').id }, viewers: ['admin', 'drive:moderator'], ...single, verify: (body, { viewer }) => facts(['webpublic', [body.webpublicUrl, body.webpublicType], [file('followee/rotated').webpublicUrl, 'image/jpeg']], ['properties', body.properties, { width: 512, height: 256, orientation: 8 }], ['request', [body.requestIp, body.requestHeaders], viewer === 'admin' ? [loggedRequest.ip, loggedRequest.headers] : [null, null]]) },
		{ endpoint: 'admin/drive/show-file', label: 'fileId=followee/in-deep', params: { fileId: file('followee/in-deep').id }, viewers: ['admin'], ...single, verify: body => facts(['folderId', body.folderId, folderId('deep')]) },
		{ endpoint: 'admin/drive/show-file', label: 'fileId=remote-a/image', params: { fileId: file('remote-a/image').id }, viewers: ['admin', 'drive:moderator'], ...single, verify: body => facts(['owner', [body.userId, body.userHost], [remoteA.id, remoteA.host]], ['source', [body.src, body.uri], [file('remote-a/image').src, file('remote-a/image').src]], ['storage', [body.storedInternal, body.isLink, body.webpublicUrl, body.isSensitive], [true, false, null, false]]) },
		{ endpoint: 'admin/drive/show-file', label: 'fileId=remote-b/image', params: { fileId: file('remote-b/image').id }, viewers: ['admin'], ...single, verify: body => facts(['sensitive apng', [body.isSensitive, body.type, body.userHost], [true, 'image/apng', drive.remote['remote-b'].host]]) },
	];
};

// Paged lists shorter than four rows on purpose (unpaged lists are not checked).
const expectedShort = [
	// Folder a pages; the other subfolders hold one file; type filters match one file; another owner's folder is empty.
	// anime.png is image/apng, so three static PNGs remain in the root.
	...['folderId=sub', 'folderId=deep', 'folderId=b', 'folderId=viewer-dup', 'type=image/png', 'type=image/jpeg', 'type=application/octet-stream', 'folderId=a type=image/png'].map(flags => `drive/files as followee ${flags}`),
	// One gif; the octet-stream files are the root text file and the two near misses in folder a.
	'drive/stream as followee type=image/gif', 'drive/stream as followee type=application/octet-stream',
	// Folder a pages; sub holds one folder, b none, and another owner's folder none of followee's.
	...['folderId=sub', 'folderId=b', 'folderId=viewer-dup'].map(flags => `drive/folders as followee ${flags}`),
	// The viewer owns two files and two folders, and is the owner-filter contrast; it owns nothing in followee's folder a.
	'drive/files as viewer flags default', 'drive/files as viewer folderId=viewer-dup', 'drive/stream as viewer flags default',
	'drive/folders as viewer flags default', 'drive/folders as viewer folderId=viewer-dup', 'drive/folders as viewer folderId=a',
	// remote-b holds one file, lonely none, hostname with the default origin=local finds nothing,
	// and remote-a holds two static PNGs (anime.png on remote-b is image/apng).
	...['admin', 'drive:moderator'].flatMap(viewer => ['hostname=remote-a', 'origin=remote hostname=remote-b', 'userId=lonely', 'origin=remote type=image/png'].map(flags => `admin/drive/files as ${viewer} ${flags}`)),
];

const expectedInert = [];

const expectations = [
	// Root only, owner only; deleted files are gone.
	['drive/files as followee flags default', { includes: ['f:followee/image', 'f:drive:followee/image-copy', 'f:followee/text', 'f:followee/sensitive', 'f:drive:followee/rotated', 'f:drive:followee/anime'], excludes: ['f:drive:followee/gif', 'f:drive:followee/svg', 'f:drive:followee/deleted', 'f:viewer/image'] }],
	['drive/files as viewer flags default', { includes: ['f:viewer/image'], excludes: ['f:drive:viewer/in-folder', 'f:followee/image'] }],
	// One folder level, no recursion.
	['drive/files as followee folderId=a', { includes: ['f:drive:followee/gif', 'f:drive:followee/image-in-a', 'f:drive:followee/upper-in-a', 'f:drive:followee/suffix-in-a'], excludes: ['f:followee/image', 'f:drive:followee/svg'] }],
	['drive/files as followee folderId=sub', { includes: ['f:drive:followee/svg'], excludes: ['f:drive:followee/in-deep'] }],
	['drive/files as followee folderId=deep', { includes: ['f:drive:followee/in-deep'], excludes: ['f:drive:followee/svg'] }],
	['drive/files as viewer folderId=viewer-dup', { includes: ['f:drive:viewer/in-folder'], excludes: ['f:viewer/image'] }],
	['drive/files as followee folderId=viewer-dup', { excludes: ['f:followee/image', 'f:drive:viewer/in-folder'] }],
	// Exact type, prefix type and their combination with a folder.
	['drive/files as followee type=image/png', { includes: ['f:followee/image', 'f:followee/sensitive', 'f:drive:followee/image-copy'], excludes: ['f:drive:followee/anime', 'f:drive:followee/rotated', 'f:followee/text'] }],
	['drive/files as followee type=image/*', { includes: ['f:drive:followee/rotated', 'f:drive:followee/anime', 'f:followee/image'], excludes: ['f:followee/text'] }],
	['drive/files as followee type=image/jpeg', { includes: ['f:drive:followee/rotated'], excludes: ['f:followee/image'] }],
	['drive/files as followee type=application/octet-stream', { includes: ['f:followee/text'], excludes: ['f:followee/image'] }],
	['drive/files as followee folderId=a type=image/png', { includes: ['f:drive:followee/image-in-a'], excludes: ['f:drive:followee/gif', 'f:followee/image'] }],
	// The stream crosses folders.
	['drive/stream as followee flags default', { includes: ['f:drive:followee/gif', 'f:drive:followee/svg', 'f:drive:followee/in-deep', 'f:drive:followee/in-c', 'f:followee/image'], excludes: ['f:drive:followee/deleted', 'f:viewer/image'] }],
	['drive/stream as viewer flags default', { includes: ['f:viewer/image', 'f:drive:viewer/in-folder'], excludes: ['f:followee/image'] }],
	['drive/stream as followee type=image/png', { includes: ['f:drive:followee/image-in-a', 'f:followee/image'], excludes: ['f:drive:followee/gif', 'f:drive:followee/anime', 'f:drive:followee/rotated'] }],
	['drive/stream as followee type=image/*', { includes: ['f:drive:followee/gif', 'f:drive:followee/svg', 'f:drive:followee/rotated', 'f:drive:followee/anime'], excludes: ['f:followee/text'] }],
	['drive/stream as followee type=image/gif', { includes: ['f:drive:followee/gif'], excludes: ['f:drive:followee/anime'] }],
	['drive/stream as followee type=application/octet-stream', { includes: ['f:followee/text'], excludes: ['f:followee/image'] }],
	// Folders: one level under the parent, owner only, deleted gone.
	['drive/folders as followee flags default', { includes: ['d:drive:followee/a', 'd:drive:followee/b', 'd:drive:followee/c', 'd:drive:followee/d'], excludes: ['d:drive:followee/a/sub', 'd:drive:followee/deleted', 'd:drive:viewer/dup'] }],
	['drive/folders as viewer flags default', { includes: ['d:drive:viewer/dup'], excludes: ['d:drive:followee/a', 'd:drive:viewer/dup/child'] }],
	['drive/folders as followee folderId=a', { includes: ['d:drive:followee/a/sub', 'd:drive:followee/a/upper', 'd:drive:followee/a/dupe', 'd:drive:followee/a/named-a'], excludes: ['d:drive:followee/a/sub/deep', 'd:drive:followee/a'] }],
	['drive/folders as followee folderId=sub', { includes: ['d:drive:followee/a/sub/deep'], excludes: ['d:drive:followee/a/sub'] }],
	['drive/folders as followee folderId=b', { excludes: ['d:drive:followee/a'] }],
	['drive/folders as viewer folderId=viewer-dup', { includes: ['d:drive:viewer/dup/child'] }],
	// The parent never implies the owner, in either direction.
	['drive/folders as followee folderId=viewer-dup', { excludes: ['d:drive:viewer/dup/child'] }],
	['drive/folders as viewer folderId=a', { excludes: ['d:drive:followee/a/sub', 'd:drive:followee/a/upper'] }],
	// Attached notes: every note holding the file, whatever its visibility.
	['drive/files/attached-notes of followee/image as followee flags default', { includes: ['n:followee/image', 'n:followee/image-2', 'n:followee/image-3', 'n:followee/cw-image', 'n:followee/quote-file-only'], excludes: ['n:followee/text-file', 'n:drive:followee/carrier'] }],
	['drive/files/attached-notes of followee/rotated as followee flags default', { includes: ['n:drive:followee/carrier'], excludes: ['n:followee/image'] }],
	['drive/files/attached-notes of followee/text as followee flags default', { includes: ['n:followee/text-file'], excludes: ['n:followee/image'] }],
	['drive/files/attached-notes of followee/sensitive as followee flags default', { includes: ['n:followee/sensitive'], excludes: ['n:followee/image'] }],
	['drive/files/attached-notes of followee/anime as followee flags default', { excludes: ['n:drive:followee/carrier', 'n:followee/image'] }],
	['drive/files/attached-notes of viewer/image as viewer flags default', { includes: ['n:viewer/quote-file-only'], excludes: ['n:followee/quote-file-only'] }],
	// Name lookups: exact, case-sensitive name, one folder, owner only.
	['drive/files/find name=image.png as followee flags default', { includes: ['f:followee/image', 'f:drive:followee/image-copy'], excludes: ['f:drive:followee/image-in-a'] }],
	['drive/files/find name=image.png as followee folderId=a', { includes: ['f:drive:followee/image-in-a'], excludes: ['f:followee/image', 'f:drive:followee/upper-in-a', 'f:drive:followee/suffix-in-a'] }],
	['drive/files/find name=image.png as followee folderId=viewer-dup', { excludes: ['f:followee/image', 'f:drive:viewer/in-folder'] }],
	['drive/files/find name=image.png as viewer flags default', { excludes: ['f:viewer/image', 'f:followee/image'] }],
	['drive/files/find name=viewer.png as viewer flags default', { includes: ['f:viewer/image'] }],
	['drive/files/find name=deleted.txt as followee flags default', { excludes: ['f:drive:followee/deleted'] }],
	// Hash lookups cross folders but not owners.
	['drive/files/find-by-hash md5 of with-alpha as followee flags default', { includes: ['f:followee/image', 'f:drive:followee/image-copy', 'f:drive:followee/image-in-a'], excludes: ['f:viewer/image'] }],
	['drive/files/find-by-hash md5 of with-alpha as stranger flags default', { includes: ['f:stranger/image'], excludes: ['f:followee/image'] }],
	['drive/files/find-by-hash md5 of with-alpha as viewer flags default', { includes: ['f:viewer/image'], excludes: ['f:stranger/image'] }],
	['drive/files/find-by-hash md5 of with-alpha as lonely flags default', { excludes: ['f:followee/image', 'f:viewer/image'] }],
	['drive/files/find-by-hash md5 of apng as viewer flags default', { includes: ['f:drive:viewer/in-folder'], excludes: ['f:drive:followee/anime'] }],
	['drive/files/find-by-hash md5 of apng as followee flags default', { includes: ['f:drive:followee/anime'], excludes: ['f:drive:viewer/in-folder'] }],
	['drive/files/find-by-hash md5 of deleted as followee flags default', { excludes: ['f:drive:followee/deleted'] }],
	['drive/folders/find name=matrix dup as followee flags default', { includes: ['d:drive:followee/c', 'd:drive:followee/d'], excludes: ['d:drive:followee/a/sub', 'd:drive:viewer/dup'] }],
	['drive/folders/find name=matrix dup as followee parentId=a', { includes: ['d:drive:followee/a/sub'], excludes: ['d:drive:followee/c', 'd:drive:followee/a/upper', 'd:drive:followee/a/dupe'] }],
	['drive/folders/find name=matrix dup as followee parentId=sub', { excludes: ['d:drive:followee/a/sub', 'd:drive:followee/c'] }],
	['drive/folders/find name=matrix dup as viewer flags default', { includes: ['d:drive:viewer/dup'], excludes: ['d:drive:followee/c'] }],
	['drive/folders/find name=matrix a as followee flags default', { includes: ['d:drive:followee/a'], excludes: ['d:drive:followee/a/named-a'] }],
	['drive/folders/find name=matrix deleted as followee flags default', { excludes: ['d:drive:followee/deleted'] }],
	// Moderator listing: origin, hostname, userId and type filters.
	['admin/drive/files as admin flags default', { includes: ['f:followee/image', 'f:drive:viewer/in-folder'], excludes: ['f:drive:remote-a/image', 'f:drive:followee/deleted'] }],
	['admin/drive/files as drive:moderator flags default', { includes: ['f:followee/image'], excludes: ['f:drive:remote-a/image'] }],
	['admin/drive/files as admin origin=remote', { includes: ['f:drive:remote-a/image', 'f:drive:remote-a/lenna', 'f:drive:remote-a/gif', 'f:drive:remote-a/jpeg', 'f:drive:remote-b/image'], excludes: ['f:followee/image'] }],
	['admin/drive/files as admin origin=combined', { includes: ['f:drive:remote-a/image', 'f:followee/image'] }],
	['admin/drive/files as admin hostname=remote-a', { excludes: ['f:drive:remote-a/image', 'f:followee/image'] }],
	['admin/drive/files as admin origin=combined hostname=remote-a', { includes: ['f:drive:remote-a/image', 'f:drive:remote-a/lenna', 'f:drive:remote-a/gif', 'f:drive:remote-a/jpeg'], excludes: ['f:drive:remote-b/image', 'f:followee/image'] }],
	['admin/drive/files as admin origin=remote hostname=remote-b', { includes: ['f:drive:remote-b/image'], excludes: ['f:drive:remote-a/image'] }],
	['admin/drive/files as admin userId=remote-a', { includes: ['f:drive:remote-a/image', 'f:drive:remote-a/lenna', 'f:drive:remote-a/gif', 'f:drive:remote-a/jpeg'], excludes: ['f:drive:remote-b/image', 'f:followee/image'] }],
	['admin/drive/files as admin userId=remote-a hostname=remote-b', { includes: ['f:drive:remote-a/image', 'f:drive:remote-a/lenna', 'f:drive:remote-a/gif', 'f:drive:remote-a/jpeg'], excludes: ['f:drive:remote-b/image'] }],
	['admin/drive/files as admin userId=followee', { includes: ['f:drive:followee/in-deep', 'f:followee/image'], excludes: ['f:viewer/image'] }],
	['admin/drive/files as admin userId=lonely', { excludes: ['f:followee/image'] }],
	['admin/drive/files as admin type=image/png', { includes: ['f:followee/image', 'f:viewer/image'], excludes: ['f:drive:followee/rotated', 'f:followee/text', 'f:drive:followee/anime', 'f:drive:remote-a/image'] }],
	['admin/drive/files as admin type=image/*', { includes: ['f:drive:followee/rotated', 'f:drive:followee/anime'], excludes: ['f:followee/text'] }],
	['admin/drive/files as admin origin=remote type=image/png', { includes: ['f:drive:remote-a/image', 'f:drive:remote-a/lenna'], excludes: ['f:drive:remote-a/gif', 'f:drive:remote-a/jpeg', 'f:drive:remote-b/image'] }],
];

export default { name: 'drive', seed, specs, expectations, expectedShort, expectedInert };
