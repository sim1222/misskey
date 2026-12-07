import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture, root } from './harness.mjs';
import { Observations, verifyBaseline } from './observations.mjs';
import { coverage } from './coverage.mjs';
import { flagVariants, pagingVariants, rowDigests } from './read-matrix-cases.mjs';
import { seedReadFixture } from './read-seed.mjs';

// Planner variant: force index paths so new indexes are exercised on a small seed.
const variants = {
	normal: {},
	planner: { enable_seqscan: 'off', enable_bitmapscan: 'off', jit: 'off' },
};
const variant = process.argv[process.argv.indexOf('--variant') + 1];
assert.ok(process.argv.includes('--variant') && Object.hasOwn(variants, variant), `Usage: read-matrix.mjs --variant ${Object.keys(variants).join('|')} [--record]`);

const timelineFlags = { includeMyRenotes: true, includeRenotedMyNotes: true, includeLocalRenotes: true, withFiles: false };
const fileTypes = [
	{ label: 'fileType=image/png', params: { fileType: ['image/png'] } },
	{ label: 'fileType=image/png excludeNsfw', params: { fileType: ['image/png'], excludeNsfw: true } },
	// Plain text cannot be sniffed, so the text attachment is typed application/octet-stream.
	{ label: 'fileType=image/png,application/octet-stream', params: { fileType: ['image/png', 'application/octet-stream'] } },
];
// reply, renote and poll default to null (no filter), so both values are extras.
const tagFilters = ['reply', 'renote', 'poll'].flatMap(flag => [true, false].map(value => ({ label: `${flag}=${value}`, params: { [flag]: value } })));

const endpoints = ({ users, channels, lists, antennas }) => [
	{ endpoint: 'notes/timeline', viewers: ['viewer', 'viewer2', 'stranger', 'lonely'], flags: timelineFlags },
	{ endpoint: 'notes/hybrid-timeline', viewers: ['viewer', 'viewer2', 'stranger', 'lonely'], flags: timelineFlags },
	...Object.entries(lists).map(([owner, list]) => ({ endpoint: 'notes/user-list-timeline', label: `of ${owner} list`, params: { listId: list.id }, viewers: [owner], flags: timelineFlags })),
	{ endpoint: 'notes/local-timeline', viewers: ['viewer', 'stranger', null], flags: { withFiles: false, excludeNsfw: false }, extra: fileTypes },
	{ endpoint: 'notes/global-timeline', viewers: ['viewer', 'stranger', null], flags: { withFiles: false } },
	{ endpoint: 'users/notes', label: 'of followee', params: { userId: users.followee.id }, viewers: ['viewer', 'stranger', null], flags: { includeReplies: true, includeMyRenotes: true, withFiles: false, excludeNsfw: false }, extra: fileTypes },
	...['stranger', 'muted', 'blocker', 'viewer', 'locked', 'suspended', 'remote'].map(target => ({ endpoint: 'users/notes', label: `of ${target}`, params: { userId: users[target].id }, viewers: ['viewer', 'stranger', null] })),
	...Object.entries(channels).map(([name, channel]) => ({ endpoint: 'channels/timeline', label: `of ${name} channel`, params: { channelId: channel.id }, viewers: ['viewer', 'stranger', null] })),
	{ endpoint: 'notes/search-by-tag', label: 'of matrix', params: { tag: 'matrix' }, viewers: ['viewer', null], dates: false, flags: { withFiles: false }, extra: tagFilters },
	// Reads that mark notes as read go last so they cannot affect earlier cases.
	...Object.entries(antennas).map(([name, antenna]) => ({ endpoint: 'antennas/notes', label: `of ${name} antenna`, params: { antennaId: antenna.id }, viewers: [name === 'viewer2' ? 'viewer2' : 'viewer'], settle: true })),
	{ endpoint: 'notes/mentions', viewers: ['viewer'], dates: false, flags: { following: false }, extra: ['specified', 'followers'].map(visibility => ({ label: `visibility=${visibility}`, params: { visibility } })), settle: true },
];

// Lists that are expected to be too short for cursor cases. Anything else
// shorter than four rows fails, so a seed shape cannot silently stop paging.
const expectedShort = new Set([
	// lonely follows nobody and has not posted; stranger follows nobody and posted one image.
	'notes/timeline as stranger withFiles=true',
	...['flags default', 'includeMyRenotes=false', 'includeRenotedMyNotes=false', 'includeLocalRenotes=false', 'withFiles=true', 'all false'].map(flags => `notes/timeline as lonely ${flags}`),
	// Blocking, locked, suspended and remote authors and the unfollowed channel show few notes.
	...['viewer', 'stranger', 'anonymous'].flatMap(viewer => [`users/notes of blocker as ${viewer} flags default`, `users/notes of suspended as ${viewer} flags default`, `users/notes of remote as ${viewer} flags default`, `channels/timeline of unfollowed channel as ${viewer} flags default`]),
	'users/notes of locked as stranger flags default', 'users/notes of locked as anonymous flags default',
	// Few tagged notes are replies, renotes or polls; few mentions come from followed users or are followers-only.
	'notes/search-by-tag of matrix as viewer reply=true',
	...['viewer', 'anonymous'].flatMap(viewer => ['renote=true', 'poll=true'].map(flags => `notes/search-by-tag of matrix as ${viewer} ${flags}`)),
	'notes/mentions as viewer following=true', 'notes/mentions as viewer visibility=followers',
]);

// Flag combinations that change no viewer's list, with the reason. Any other
// combination must change some viewer's list, or its filter is not exercised.
const expectedInert = new Set([
	// The list owners never renote, and only viewer's list holds someone who renotes the owner.
	'notes/user-list-timeline of viewer list includeMyRenotes=false',
	...['includeMyRenotes=false', 'includeRenotedMyNotes=false'].map(flags => `notes/user-list-timeline of viewer2 list ${flags}`),
	// v12 applies excludeNsfw only together with fileType.
	'notes/local-timeline excludeNsfw=true', 'users/notes of followee excludeNsfw=true',
]);

// Each seed shape must change what at least one viewer sees; otherwise the
// baseline would record an inert shape as coverage. Includes and excludes are
// paired on viewers that differ by the shape alone.
const expectations = [
	// Word mutes, plain and regular expression.
	['notes/timeline as viewer flags default', { excludes: ['n:followee/muted-word', 'n:followee/regex-muted'], includes: ['n:followee/public'] }],
	['notes/timeline as viewer2 flags default', { includes: ['n:followee/muted-word', 'n:followee/regex-muted'] }],
	// showTimelineReplies: replies to someone else show only for viewer2.
	['notes/timeline as viewer2 flags default', { includes: ['n:followee/reply-to-stranger', 'n:followee/self-reply'] }],
	['notes/timeline as viewer flags default', { excludes: ['n:followee/reply-to-stranger'], includes: ['n:followee/self-reply'] }],
	// Locked accounts: a pending request does not reveal followers-only notes.
	['notes/timeline as viewer2 flags default', { includes: ['n:locked/followers'] }],
	['notes/timeline as viewer flags default', { excludes: ['n:locked/followers'] }],
	['users/notes of locked as viewer flags default', { includes: ['n:locked/public'], excludes: ['n:locked/followers'] }],
	// Channels: viewer2 follows stranger but not the channel.
	['notes/timeline as viewer2 flags default', { includes: ['n:stranger/public'], excludes: ['n:stranger/channel-unfollowed', 'n:stranger/channel-followed-4'] }],
	['notes/timeline as viewer flags default', { includes: ['n:followee/channel-followed'], excludes: ['n:followee/channel-unfollowed'] }],
	// Mute, block and instance mute on the author, the replied author and the renoted author.
	['notes/timeline as viewer flags default', { excludes: ['n:followee/renote-muted', 'n:followee/renote-blocker', 'n:followee/renote-remote-b', 'n:remote-b/public'], includes: ['n:followee/renote-remote', 'n:remote/public'] }],
	['notes/timeline as viewer2 flags default', { includes: ['n:followee/renote-muted', 'n:followee/renote-remote-b', 'n:remote/public'] }],
	['users/notes of followee as viewer flags default', { excludes: ['n:followee/reply-to-muted', 'n:followee/renote-muted', 'n:followee/reply-to-remote-b'], includes: ['n:followee/self-reply'] }],
	['users/notes of followee as stranger flags default', { includes: ['n:followee/reply-to-muted', 'n:followee/renote-muted', 'n:followee/reply-to-remote-b'] }],
	['notes/global-timeline as viewer flags default', { excludes: ['n:remote-b/public'], includes: ['n:remote/public'] }],
	['notes/global-timeline as stranger flags default', { includes: ['n:remote-b/public'] }],
	['notes/hybrid-timeline as viewer flags default', { includes: ['n:remote/public'] }],
	// Renote flags drop pure renotes only.
	['notes/timeline as viewer includeMyRenotes=false', { excludes: ['n:viewer/renote-followee'], includes: ['n:viewer/quote-file-only'] }],
	['notes/timeline as viewer includeRenotedMyNotes=false', { excludes: ['n:followee/renote-viewer'], includes: ['n:followee/quote-viewer-poll-only'] }],
	['notes/timeline as viewer includeLocalRenotes=false', { excludes: ['n:followee/renote-stranger'], includes: ['n:followee/renote-remote'] }],
	// Attachments and the NSFW filter (sensitive file or content warning).
	['notes/local-timeline as stranger withFiles=true', { includes: ['n:followee/text-file', 'n:followee/sensitive', 'n:followee/image', 'n:followee/cw-image'] }],
	['notes/local-timeline as stranger fileType=image/png', { excludes: ['n:followee/text-file'], includes: ['n:followee/sensitive', 'n:followee/cw-image'] }],
	['notes/local-timeline as stranger fileType=image/png excludeNsfw', { excludes: ['n:followee/text-file', 'n:followee/sensitive', 'n:followee/cw-image'], includes: ['n:followee/image'] }],
	['notes/local-timeline as stranger fileType=image/png,application/octet-stream', { includes: ['n:followee/text-file', 'n:followee/image'] }],
	// Lists and antennas are told apart by their own id.
	['notes/user-list-timeline of viewer list as viewer flags default', { includes: ['n:followee/public', 'n:blocked/public', 'n:stranger/public'], excludes: ['n:mutual/public'] }],
	['notes/user-list-timeline of viewer2 list as viewer2 flags default', { includes: ['n:followee/public', 'n:mutual/public'], excludes: ['n:stranger/public'] }],
	// Antennas: keyword or author sources, filtered again for the reader on read.
	['antennas/notes of viewer antenna as viewer flags default', { includes: ['n:followee/public', 'n:stranger/public', 'n:remote/public', 'n:followee/muted-word', 'n:stranger/tagged-reply'], excludes: ['n:muted/public', 'n:blocker/public', 'n:remote-b/public', 'n:followee/reply-to-muted', 'n:followee/reply-to-blocker', 'n:followee/reply-to-remote-b', 'n:followee/specified-matrix'] }],
	['antennas/notes of retargeted antenna as viewer flags default', { includes: ['n:followee/image', 'n:stranger/image'], excludes: ['n:followee/public'] }],
	['antennas/notes of viewer2 antenna as viewer2 flags default', { includes: ['n:followee/public', 'n:followee/home', 'n:followee/followers', 'n:mutual/public'], excludes: ['n:stranger/public', 'n:followee/self-reply', 'n:mutual/followers'] }],
	// Thread mute hides the muted root and replies in muted threads from mentions; deleted notes are gone.
	['notes/mentions as viewer flags default', { includes: ['n:stranger/specified'], excludes: ['n:mutual/reply-in-muted-thread', 'n:mutual/muted-thread-root', 'n:stranger/deleted'] }],
	['notes/mentions as viewer visibility=specified', { includes: ['n:stranger/specified'], excludes: ['n:stranger/mention-viewer-followers'] }],
	// v12 keeps showing notes of accounts suspended after posting.
	['notes/timeline as viewer flags default', { includes: ['n:suspended/public'] }],
	['notes/local-timeline as anonymous flags default', { includes: ['n:suspended/public'] }],
	// Tag search filters.
	['notes/search-by-tag of matrix as viewer reply=true', { includes: ['n:stranger/tagged-reply'], excludes: ['n:followee/public'] }],
	['notes/search-by-tag of matrix as viewer renote=true', { includes: ['n:mutual/tagged-quote'], excludes: ['n:followee/public'] }],
	['notes/search-by-tag of matrix as viewer poll=true', { includes: ['n:mutual/poll'] }],
	['notes/search-by-tag of matrix as viewer reply=false', { includes: ['n:followee/public'], excludes: ['n:stranger/tagged-reply'] }],
];

const f = await fixture({ output: `read-matrix-${variant}`, databaseSettings: variants[variant] });
const o = new Observations(f.base);
let completed = false;
try {
	for (const [name, value] of Object.entries(variants[variant])) {
		const { rows: [row] } = await f.db.query(`SHOW ${name}`);
		assert.equal(row[name], value, `planner setting ${name} not applied`);
	}
	const seed = await seedReadFixture(f, o);
	// Notification, unread and antenna checks run on 2-second timers after writes.
	await delay(2500);
	await f.idle();
	const read = async (endpoint, params, viewer, tag) => {
		const response = await fetch(`${f.base}/api/${endpoint}`, {
			method: 'POST', headers: { 'content-type': 'application/json', ...(tag ? { 'x-regression-request': tag } : {}) },
			body: JSON.stringify({ ...params, ...(viewer ? { i: seed.users[viewer].token } : {}) }), signal: AbortSignal.timeout(15000),
		});
		const text = await response.text();
		return { status: response.status, body: text ? JSON.parse(text) : null };
	};
	let cases = 0;
	const full = new Map();
	const short = [];
	for (const spec of endpoints(seed)) {
		for (const viewer of spec.viewers) {
			for (const flags of flagVariants(spec.flags ?? {}, spec.extra ?? [])) {
				const base = `${spec.endpoint}${spec.label ? ` ${spec.label}` : ''} as ${viewer ?? 'anonymous'}`;
				const combination = `${base} ${flags.label}`;
				const params = { ...spec.params, ...flags.params };
				// Cursors come from the full list under the same flags.
				// Reads that mark notes as read do their writes only the first time, so
				// their first read is counted too; the fixed case order keeps it deterministic.
				const first = spec.settle ? `first ${full.size}` : undefined;
				const list = await read(spec.endpoint, { ...params, limit: 100 }, viewer, first);
				assert.equal(list.status, 200, `${combination}: ${JSON.stringify(list.body).slice(0, 300)}`);
				if (spec.settle) {
					await f.idle();
					o.record(`${combination} first queries`, await f.queries(first));
				}
				assert.deepEqual(o.unknownIdentities(list.body), [], `${combination}: ids outside the seed`);
				full.set(combination, o.normalize(list.body).map(row => row.id.replace(/^<|>$/g, '')));
				// Query count of the repeated full read: the first read warms caches,
				// and the largest page exposes queries that grow with the row count.
				const tag = `q${full.size}`;
				const again = await read(spec.endpoint, { ...params, limit: 100 }, viewer, tag);
				await f.idle();
				assert.deepEqual(again, list, `${combination}: a repeated read must return the same response`);
				const count = await f.queries(tag);
				assert.equal(typeof count, 'number', `${combination}: no query count`);
				o.record(`${combination} queries`, count);
				if (list.body.length < 4) short.push(combination);
				const isDefault = flags.label === 'flags default';
				const cursors = [{ label: 'deleted', id: seed.notes['stranger/deleted'].id }, { label: 'muted-word', id: seed.notes['followee/muted-word'].id }];
				for (const { label, params: paging } of pagingVariants(list.body, { dates: spec.dates ?? true, reduced: !isDefault, cursors })) {
					const { status, body } = await read(spec.endpoint, { ...params, ...paging }, viewer);
					if (spec.settle) await f.idle();
					// Default flags keep the stage-one case names.
					const name = isDefault ? `${base} ${label}` : `${base} {${flags.label}} ${label}`;
					// Every id must come from the seed; numbering by appearance would let one
					// misplaced row shift the aliases of all later cases.
					assert.deepEqual(o.unknownIdentities(body), [], `${name}: ids outside the seed`);
					o.record(name, { status, rows: rowDigests(o.normalize(body)) });
					cases++;
				}
			}
		}
	}
	// Seed-shape checks: report every problem at once.
	const problems = [];
	const inert = [];
	for (const spec of endpoints(seed)) {
		const base = `${spec.endpoint}${spec.label ? ` ${spec.label}` : ''}`;
		for (const flags of flagVariants(spec.flags ?? {}, spec.extra ?? []).slice(1)) {
			const changes = spec.viewers.some(viewer => {
				const as = `${base} as ${viewer ?? 'anonymous'}`;
				return JSON.stringify(full.get(`${as} ${flags.label}`)) !== JSON.stringify(full.get(`${as} flags default`));
			});
			if (!changes) inert.push(`${base} ${flags.label}`);
		}
	}
	for (const combination of inert) if (!expectedInert.has(combination)) problems.push(`flag combination changes no list: ${combination}`);
	for (const combination of expectedInert) if (!inert.includes(combination)) problems.push(`expected-inert flag combination now changes a list: ${combination}`);
	for (const combination of short) if (!expectedShort.has(combination)) problems.push(`list too short for cursor cases: ${combination}`);
	for (const combination of expectedShort) if (!short.includes(combination)) problems.push(`expected-short list now pages: ${combination}`);
	for (const [combination, { includes = [], excludes = [] }] of expectations) {
		const rows = full.get(combination);
		if (!rows) { problems.push(`no case ${combination}`); continue; }
		for (const alias of includes) if (!rows.includes(alias)) problems.push(`${combination} should include ${alias}`);
		for (const alias of excludes) if (rows.includes(alias)) problems.push(`${combination} should exclude ${alias}`);
	}
	await writeFile(resolve(f.output, 'summary.json'), JSON.stringify({ variant, cases, observations: Object.keys(o.values).length, short, inert, problems }, null, 2) + '\n');
	assert.deepEqual(problems, [], 'seed shapes that the matrix does not exercise');
	const runtime = await f.runtimeErrors();
	o.record('unhandled runtime errors', runtime.errors);
	await verifyBaseline(o.values, f.output, resolve(root, 'scripts/regression/read-matrix-baseline.json'));
	completed = true;
	console.log(JSON.stringify({ variant, cases }));
} finally {
	await writeFile(resolve(f.output, 'observations.json'), JSON.stringify(o.values, null, 2) + '\n');
	await f.stop();
	// Coverage floors belong to the full regression run; this run only adds coverage.
	await coverage(f.output, f.directory, false);
}
assert.ok(completed);
