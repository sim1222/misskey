import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import http from 'node:http';
import { signRequest } from '../http-signer.mjs';
import { remoteActor } from '../remote-actor.mjs';

/**
 * What received activities change: a remote Block of local users with pending
 * follow requests in both directions and its Undo; Undo of an Announce; Delete
 * with a string object for a note and for the actor itself; remote messaging
 * (Create, Delete, and Read of a local URI that carries the fixture's port);
 * quotes that resolve, are missing, are not URLs or cannot be fetched; a note
 * whose thread, quote, participants and their pinned notes are unknown; content
 * warnings and the text source precedence; custom emoji updates; attachments
 * stored as links (cacheRemoteFiles off); notes and actor documents that name
 * another actor or host; notes without an audience, and notes and renotes
 * with the followers collection in cc.
 * Then how the inbox reads HTTP signatures: algorithms, signed header sets,
 * (created)/(expires), key formats and sizes, Date skew and x-date.
 *
 * The inbox worker's result does not tell what a handler did, so the rows the
 * handler writes are recorded. Every user, remote actor, host and loopback
 * path is prefixed with "fedin". Remote inboxes are a loopback path that
 * accepts, so deliveries complete; no follow is left accepted or pending, no
 * remote file is left stored, and every captured or delayed job is released
 * or removed. Signature values and keys are never recorded, only header names.
 */
const AS = 'https://www.w3.org/ns/activitystreams';
const PUBLIC = `${AS}#Public`;
const marker = 'wm-fedin';
const acceptPath = '/wm-fedin/inbox/accept';
const noDelayedJobs = { inbox: 0, deliver: 0 };
const defaultSigned = ['(request-target)', 'host', 'date', 'digest'];

const hostOf = actor => new URL(actor.uri).host;
const recently = () => new Date(Date.now() - 5).toISOString();
const rsaKeys = modulusLength => generateKeyPairSync('rsa', { modulusLength, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const withoutContext = ({ '@context': _context, ...activity }) => activity;
/** A released job's outcome without its id and data. */
const settledView = settled => settled ? {
	status: settled.status,
	...(Object.hasOwn(settled, 'result') ? { result: settled.result ?? null } : {}),
	...(Object.hasOwn(settled, 'reason') ? { reason: settled.reason ?? null } : {}),
	...(Object.hasOwn(settled, 'attemptsMade') ? { attemptsMade: settled.attemptsMade } : {}),
} : null;
const deliveryView = content => ({ type: content?.type ?? null, object: content?.object?.type ?? null });

/** Thrown from a capture action when the inbox refused the request, so no job is waited for. */
class Refused extends Error {}

/** Operations shared by the scenarios, bound to the run's ctx. */
function federationKit(ctx) {
	const remoteIds = [];
	let acceptRouted = false;
	const count = async (text, params) => (await ctx.sql(`SELECT count(*)::int AS n FROM ${text}`, params))[0].n;
	const acceptRoute = () => {
		if (!acceptRouted) {
			ctx.loopback.route('POST', acceptPath, { status: 202, type: 'text/plain', body: '' });
			acceptRouted = true;
		}
		return `${ctx.loopback.origin}${acceptPath}`;
	};
	const kit = {
		count,
		outcome: ({ status, body }) => ({ status, ...(status >= 400 ? { body: ctx.errorBody(body) } : {}) }),
		/** Polls until done(value); on timeout the last value is returned so a changed behavior is recorded, not fatal. */
		async until(read, done, timeout = 10000) {
			let value;
			try {
				await ctx.eventually(async () => { value = await read(); assert.ok(done(value)); }, 'federation-in condition', timeout);
			} catch { /* recorded as is */ }
			return value;
		},
		async must(endpoint, params, user) {
			const response = await ctx.call(endpoint, params, user);
			assert.ok([200, 204].includes(response.status), `${endpoint}: ${response.status} ${JSON.stringify(response.body).slice(0, 300)}`);
			return response.body;
		},
		/** notes/create as `user`; returns the note id, aliased as `n:wm:fedin-<key>`. */
		async postNote(user, params, key) {
			const body = await kit.must('notes/create', params, user);
			return ctx.alias(body.createdNote.id, `n:wm:fedin-${key}`);
		},
		/** A registered remote actor on wm-fedin-<key>.example.invalid whose inbox is a loopback path that accepts. */
		async remote(key) {
			const id = ctx.alias(`wmfedinremote${key}`, `u:wm:fedin-remote-${key}`);
			remoteIds.push(id);
			return remoteActor(ctx.f, {
				id, instanceId: `wmfedininst${key}`, username: `wmfedin${key}`, host: `wm-fedin-${key}.example.invalid`,
				template: ctx.seed.users.stranger.id, inbox: ctx.queues.inbox, inboxUrl: acceptRoute(),
			});
		},
		/**
		 * Serves the actor document of an unknown actor at /wm-fedin/users/<name>
		 * on the loopback server; `id` and `publicKeyId` replace the document's
		 * own and `featured` adds its featured collection. Returns the actor's
		 * URI, keyId and private key.
		 */
		servedActor(name, { id, publicKeyId, featured } = {}) {
			const path = `/wm-fedin/users/${name}`;
			const uri = `${ctx.loopback.origin}${path}`;
			const { publicKey, privateKey } = rsaKeys(2048);
			const inbox = acceptRoute();
			ctx.loopback.route('GET', path, {
				type: 'application/activity+json',
				body: {
					'@context': [AS, 'https://w3id.org/security/v1'], id: id ?? uri, type: 'Person', preferredUsername: name, name: `wm fedin ${name}`,
					inbox, endpoints: { sharedInbox: inbox },
					publicKey: { id: publicKeyId ?? `${uri}#main-key`, owner: uri, publicKeyPem: publicKey },
					...(featured ? { featured } : {}),
				},
			});
			return { uri, keyId: `${uri}#main-key`, privateKey };
		},
		/** A Create of a public Note at https://<actor host>/notes/wm-fedin-<key>; `fields` extend or replace the Note's. */
		noteActivity(actor, key, fields = {}) {
			const uri = `https://${hostOf(actor)}/notes/wm-fedin-${key}`;
			const published = recently();
			return {
				'@context': AS, id: `${uri}/activity`, type: 'Create', actor: actor.uri, published, to: [PUBLIC], cc: [],
				object: { id: uri, type: 'Note', attributedTo: actor.uri, to: [PUBLIC], cc: [], content: `<p>wm fedin ${key}</p>`, published, attachment: [], tag: [], ...fields },
			};
		},
		/** The note stored for `uri`, aliased as `n:wm:fedin-remote-<label>` when a label is given. */
		async noteAt(uri, label) {
			const [row] = await ctx.sql('SELECT id, "userId", "renoteId", cw, text, visibility, "visibleUserIds", "fileIds" FROM note WHERE uri = $1', [uri]);
			if (row && label) ctx.alias(row.id, `n:wm:fedin-remote-${label}`);
			return row ?? null;
		},
		/** Waits for the note of a received Create: Create does not wait for the note to be stored. */
		created: (uri, label, timeout) => kit.until(() => kit.noteAt(uri, label), Boolean, timeout),
		/** POSTs an activity to the shared inbox signed with `signRequest(options)`; resolves to the HTTP status. */
		sendSigned(activity, options, headers = {}) {
			const body = JSON.stringify(activity);
			const url = `${ctx.f.base}/inbox`;
			const signed = signRequest({ method: 'POST', url, headers: { 'content-type': 'application/activity+json', ...headers }, body }, options).headers;
			return new Promise((done, reject) => {
				const request = http.request(url, { method: 'POST', headers: signed }, response => {
					response.resume();
					response.on('end', () => done(response.statusCode));
				});
				request.on('error', reject);
				request.setTimeout(10000, () => request.destroy(new Error('Signed inbox request timed out')));
				request.end(body);
			});
		},
		/**
		 * Sends one activity while the inbox queue is paused and returns the HTTP
		 * status with the worker's outcome. A refused request queues nothing
		 * (`worker: null`); a job waiting for a retry is removed.
		 */
		async received(send, activityId) {
			const queue = ctx.queues.inbox;
			let status;
			let jobs;
			try {
				jobs = await ctx.jobs.capture(queue, async () => {
					status = await send();
					if (status !== 202) throw new Refused();
				}, { match: job => job.data?.activity?.id === activityId });
			} catch (error) {
				if (error instanceof Refused) return { status, worker: null };
				throw error;
			}
			let settled;
			try {
				[settled] = await ctx.jobs.release(queue, jobs, { timeout: 30000 });
			} finally {
				// Completed jobs are already gone; anything else waits for a retry and is removed.
				await ctx.jobs.remove(jobs);
				await ctx.jobs.release(queue, []);
			}
			return { status, worker: settledView(settled) };
		},
		/** Posts an activity as a registered remote actor (an HTTP status other than 202 fails the scenario). */
		inbox: (actor, activity) => kit.received(() => actor.post(activity, { wait: false }).then(result => result.status), activity.id),
		/**
		 * Runs `action`, capturing the deliveries it queues for the local user, and
		 * releases them to their (accepting) inboxes. Returns the action's value,
		 * `view(content)` of each delivery and their outcomes.
		 */
		async delivered(userId, action, { view = deliveryView } = {}) {
			const queue = ctx.queues.deliver;
			let value;
			let jobs = [];
			try {
				jobs = await ctx.jobs.capture(queue, async () => { value = await action(); }, { match: job => job.data?.user?.id === userId, timeout: 10000 });
			} catch (error) {
				// capture resumed the queue; the missing delivery is the observation.
				if (!/Timed out capturing/.test(error.message)) throw error;
			}
			let settled = [];
			try {
				settled = await ctx.jobs.release(queue, jobs, { timeout: 30000 });
			} finally {
				await ctx.jobs.remove(jobs);
				await ctx.jobs.release(queue, []);
			}
			return { value, deliveries: jobs.map(job => view(job.data.content)), outcomes: settled.map(settledView) };
		},
		/** State a scenario of this domain must not leave behind. */
		async leftovers() {
			const delayedJobs = {};
			for (const name of Object.keys(noDelayedJobs)) {
				delayedJobs[name] = (await ctx.queues[name].getDelayed()).filter(job => job && JSON.stringify(job.data).includes(marker)).length;
			}
			return {
				followings: await count('following WHERE "followerId" = ANY($1) OR "followeeId" = ANY($1)', [remoteIds]),
				followRequests: await count('follow_request WHERE "followerId" = ANY($1) OR "followeeId" = ANY($1)', [remoteIds]),
				cachedRemoteFiles: await count('drive_file WHERE "userId" = ANY($1) AND NOT "isLink"', [remoteIds]),
				delayedJobs,
			};
		},
	};
	return kit;
}

async function remoteBlocks(ctx, kit) {
	const requester = await ctx.signup('fedinrequester');
	const locked = await ctx.signup('fedinlocked');
	await kit.must('i/update', { isLocked: true }, locked);
	const blocker = await kit.remote('blocker');
	const host = hostOf(blocker);
	const userUri = user => `${ctx.f.base}/users/${user.id}`;
	const rows = async user => ({
		requests: await kit.count('follow_request WHERE ("followerId" = $1 AND "followeeId" = $2) OR ("followerId" = $2 AND "followeeId" = $1)', [user.id, blocker.id]),
		blocking: await kit.count('blocking WHERE "blockerId" = $1 AND "blockeeId" = $2', [blocker.id, user.id]),
	});
	const state = async () => ({ requester: await rows(requester), locked: await rows(locked) });

	// A local user's follow of a remote user waits for its Accept; the locked user has not answered the remote Follow.
	const follow = await kit.delivered(requester.id, async () => kit.outcome(await ctx.call('following/create', { userId: blocker.id }, requester)));
	const followId = `https://${host}/follows/wm-fedin-locked`;
	const incomingFollow = await kit.inbox(blocker, { '@context': AS, id: followId, type: 'Follow', actor: blocker.uri, object: userUri(locked) });
	const pending = await state();

	const block = (user, key) => ({ '@context': AS, id: `https://${host}/blocks/wm-fedin-${key}`, type: 'Block', actor: blocker.uri, object: userUri(user) });
	const blocks = { requester: block(requester, 'requester'), locked: block(locked, 'locked') };
	const blockRequester = await kit.delivered(requester.id, () => kit.inbox(blocker, blocks.requester));
	const blockLocked = await kit.delivered(locked.id, () => kit.inbox(blocker, blocks.locked),
		{ view: content => ({ ...deliveryView(content), answersTheFollow: content?.object?.id === followId }) });
	const blocked = await state();

	const undo = key => kit.inbox(blocker, { '@context': AS, id: `${blocks[key].id}/undo`, type: 'Undo', actor: blocker.uri, object: withoutContext(blocks[key]) });
	const undone = { requester: await undo('requester'), locked: await undo('locked') };
	return {
		follow: { response: follow.value, deliveries: follow.deliveries, outcomes: follow.outcomes },
		incomingFollow,
		pending,
		blockRequester: { inbox: blockRequester.value, deliveries: blockRequester.deliveries, outcomes: blockRequester.outcomes },
		blockLocked: { inbox: blockLocked.value, deliveries: blockLocked.deliveries, outcomes: blockLocked.outcomes },
		blocked,
		undone,
		afterUndo: await state(),
	};
}

async function undoAnnounce(ctx, kit) {
	const author = await ctx.signup('fedinannounced');
	const noteId = await kit.postNote(author, { text: 'wm fedin announced' }, 'announced');
	const announcer = await kit.remote('announcer');
	const host = hostOf(announcer);
	const announce = {
		'@context': AS, id: `https://${host}/notes/wm-fedin-renote/activity`, type: 'Announce', actor: announcer.uri,
		published: recently(), to: [PUBLIC], cc: [], object: `${ctx.f.base}/notes/${noteId}`,
	};
	const state = async () => {
		const [renote] = await ctx.sql('SELECT id, "renoteId" FROM note WHERE uri = $1', [announce.id]);
		if (renote) ctx.alias(renote.id, 'n:wm:fedin-remote-renote');
		const [{ renoteCount }] = await ctx.sql('SELECT "renoteCount" FROM note WHERE id = $1', [noteId]);
		return {
			renote: renote ? { ofTheNote: renote.renoteId === noteId } : null,
			renoteCount,
			notifications: await kit.count('notification WHERE "notifieeId" = $1 AND "notifierId" = $2 AND type = $3', [author.id, announcer.id, 'renote']),
		};
	};
	// Announce does not wait for the renote to be stored.
	const announced = await kit.inbox(announcer, announce);
	const afterAnnounce = await kit.until(state, value => value.renote != null && value.notifications > 0);
	const undo = { '@context': AS, id: `https://${host}/notes/wm-fedin-renote/undo`, type: 'Undo', actor: announcer.uri, object: withoutContext(announce) };
	const undone = await kit.inbox(announcer, undo);
	const afterUndo = await kit.until(state, value => value.renote == null);
	const undoneAgain = await kit.inbox(announcer, { ...undo, id: `${undo.id}-again` });
	return { announced, afterAnnounce, undone, afterUndo, undoneAgain, afterUndoAgain: await state() };
}

async function stringDeletes(ctx, kit) {
	const doomed = await kit.remote('doomed');
	const host = hostOf(doomed);
	const create = kit.noteActivity(doomed, 'deleted');
	const createdInbox = await kit.inbox(doomed, create);
	const stored = await kit.created(create.object.id, 'deleted');
	const deleteNote = { '@context': AS, id: `https://${host}/activities/wm-fedin-delete-note`, type: 'Delete', actor: doomed.uri, object: create.object.id };
	const noteDeleted = await kit.inbox(doomed, deleteNote);
	const afterNote = await kit.until(() => kit.noteAt(create.object.id), row => row == null);

	// A string object equal to the actor deletes the actor: the account is marked deleted and a db job removes it.
	const deleteActor = { '@context': AS, id: `https://${host}/activities/wm-fedin-delete-actor`, type: 'Delete', actor: doomed.uri, object: doomed.uri };
	const db = ctx.queues.db;
	let inbox;
	let jobs = [];
	try {
		jobs = await ctx.jobs.capture(db, async () => { inbox = await kit.inbox(doomed, deleteActor); }, { match: job => job.name === 'deleteAccount' && job.data?.user?.id === doomed.id });
	} catch (error) {
		if (!/Timed out capturing/.test(error.message)) throw error;
	}
	const [user] = await ctx.sql('SELECT "isDeleted" FROM "user" WHERE id = $1', [doomed.id]);
	let settled = [];
	try {
		settled = await ctx.jobs.release(db, jobs, { timeout: 30000 });
	} finally {
		await ctx.jobs.remove(jobs);
		await ctx.jobs.release(db, []);
	}
	// The worker's result names the db job by id, which counts the db jobs queued earlier in the run.
	const withoutJobId = received => typeof received?.worker?.result !== 'string' ? received
		: { ...received, worker: { ...received.worker, result: received.worker.result.replace(/deleteAccount \d+/, 'deleteAccount <job>') } };
	return {
		note: { inbox: createdInbox, stored: stored != null },
		noteDeleted: { inbox: noteDeleted, stored: afterNote != null },
		actorDeleted: {
			inbox: withoutJobId(inbox),
			isDeletedBeforeJob: user?.isDeleted ?? null,
			jobs: jobs.map(job => ({ name: job.name, soft: job.data.soft ?? null })),
			outcomes: settled.map(settledView),
			users: await kit.count('"user" WHERE id = $1', [doomed.id]),
		},
	};
}

async function remoteMessaging(ctx, kit) {
	const talker = await ctx.signup('fedintalker');
	const peer = await kit.remote('talk');
	const host = hostOf(peer);
	const talkerUri = `${ctx.f.base}/users/${talker.id}`;
	const sent = await kit.delivered(talker.id, () => kit.must('messaging/messages/create', { userId: peer.id, text: 'wm fedin talk out' }, talker),
		{ view: content => ({ ...deliveryView(content), talk: content?.object?._misskey_talk ?? null }) });
	const outgoing = ctx.alias(sent.value.id, 'mm:wm:fedin-out');
	const outgoingUri = `${ctx.f.base}/notes/${outgoing}`;
	const localMessage = async () => (await ctx.sql('SELECT "isRead" FROM messaging_message WHERE id = $1', [outgoing]))[0] ?? null;

	const incomingUri = `https://${host}/notes/wm-fedin-talk`;
	const published = recently();
	const incoming = {
		'@context': AS, id: `${incomingUri}/activity`, type: 'Create', actor: peer.uri, published, to: [talkerUri], cc: [],
		object: { id: incomingUri, type: 'Note', attributedTo: peer.uri, to: [talkerUri], cc: [], content: '<p>wm fedin talk in</p>', _misskey_talk: true, published, attachment: [], tag: [] },
	};
	const incomingMessage = async () => {
		const [row] = await ctx.sql('SELECT id, "userId", "recipientId", text, "isRead" FROM messaging_message WHERE uri = $1', [incomingUri]);
		if (row) ctx.alias(row.id, 'mm:wm:fedin-in');
		return row ?? null;
	};
	const receivedInbox = await kit.inbox(peer, incoming);
	const stored = await kit.until(incomingMessage, Boolean);
	const notes = await kit.count('note WHERE uri = $1', [incomingUri]);

	// The fixture URL has a non-default port: config.host keeps it and extractDbHost drops it, so isSelfHost
	// treats this local message URI as another host's and Read takes the foreign-host skip. The path that
	// marks the message read is not reached here; what is recorded is that skip and the unchanged isRead.
	const read = await kit.inbox(peer, { '@context': AS, id: `https://${host}/reads/wm-fedin-talk`, type: 'Read', actor: peer.uri, object: outgoingUri });
	const afterRead = await localMessage();
	const deleteLocal = await kit.inbox(peer, { '@context': AS, id: `https://${host}/activities/wm-fedin-delete-local-message`, type: 'Delete', actor: peer.uri, object: outgoingUri });
	const afterDeleteLocal = await localMessage();
	const deleteOwn = await kit.inbox(peer, { '@context': AS, id: `https://${host}/activities/wm-fedin-delete-own-message`, type: 'Delete', actor: peer.uri, object: incomingUri });
	const afterDeleteOwn = await kit.until(incomingMessage, row => row == null);
	return {
		sent: { deliveries: sent.deliveries, outcomes: sent.outcomes },
		received: {
			inbox: receivedInbox,
			notes,
			message: stored ? { fromPeer: stored.userId === peer.id, toTalker: stored.recipientId === talker.id, text: stored.text, isRead: stored.isRead } : null,
		},
		readOfLocalUriWithPort: { inbox: read, localMessage: afterRead },
		deleteLocalMessage: { inbox: deleteLocal, localMessage: afterDeleteLocal },
		deleteOwnMessage: { inbox: deleteOwn, stored: afterDeleteOwn != null },
	};
}

async function quotes(ctx, kit) {
	const author = await ctx.signup('fedinquoted');
	const localId = await kit.postNote(author, { text: 'wm fedin quoted' }, 'quoted');
	const localUri = `${ctx.f.base}/notes/${localId}`;
	const quoter = await kit.remote('quoter');
	const origin = ctx.loopback.origin;
	const peer = kit.servedActor('wmfedinquotepeer');
	const fetchedUri = `${origin}/wm-fedin/notes/quoted`;
	ctx.loopback.route('GET', '/wm-fedin/notes/quoted', {
		type: 'application/activity+json',
		body: { '@context': AS, id: fetchedUri, type: 'Note', attributedTo: peer.uri, to: [PUBLIC], cc: [], content: '<p>wm fedin quoted elsewhere</p>', published: recently(), attachment: [], tag: [] },
	});
	ctx.loopback.route('GET', '/wm-fedin/notes/unavailable', { status: 503, type: 'text/plain', body: 'wm fedin unavailable' });
	// Not routed: the loopback server answers 404.
	const missingUri = `${origin}/wm-fedin/notes/missing`;
	const cases = {
		misskeyQuote: { _misskey_quote: localUri },
		quoteUrlOnly: { quoteUrl: localUri },
		notFetchedYet: { _misskey_quote: fetchedUri },
		notFound: { _misskey_quote: missingUri },
		notAnHttpUri: { _misskey_quote: 'tag:wm-fedin.example.invalid,2024:quote' },
		notFoundAndQuoteUrl: { _misskey_quote: missingUri, quoteUrl: localUri },
		unavailable: { _misskey_quote: `${origin}/wm-fedin/notes/unavailable` },
	};
	const mark = ctx.loopback.requests.length;
	const results = {};
	for (const [key, fields] of Object.entries(cases)) {
		const errorMark = await ctx.runtimeErrors.snapshot();
		const activity = kit.noteActivity(quoter, `quote-${key}`, fields);
		const inbox = await kit.inbox(quoter, activity);
		// Create does not wait for the note: it is stored later, or its rejection is unhandled.
		const settled = await kit.until(async () => ({
			note: await kit.noteAt(activity.object.id, `quote-${key}`),
			runtimeErrors: (await ctx.runtimeErrors.since(errorMark)).length,
		}), value => value.note != null || value.runtimeErrors > 0, 15000);
		const fetched = await kit.noteAt(fetchedUri, 'quote-fetched');
		const renoteId = settled?.note?.renoteId ?? null;
		results[key] = {
			inbox,
			stored: settled?.note != null,
			quote: renoteId == null ? null : renoteId === localId ? 'local note' : renoteId === fetched?.id ? 'fetched note' : 'another note',
			runtimeErrors: settled?.runtimeErrors ?? null,
		};
	}
	const [peerUser] = await ctx.sql('SELECT id, username, host FROM "user" WHERE uri = $1', [peer.uri]);
	if (peerUser) ctx.alias(peerUser.id, 'u:wm:fedin-quotepeer');
	return {
		...results,
		fetchedAuthor: peerUser ?? null,
		requests: ctx.loopback.requests.slice(mark).filter(entry => entry.path.startsWith('/wm-fedin/') && entry.method === 'GET')
			.map(entry => ({ path: entry.path, status: entry.status })),
	};
}

async function referencedObjects(ctx, kit) {
	const sender = await kit.remote('refs');
	const origin = ctx.loopback.origin;
	const serve = (path, body) => {
		ctx.loopback.route('GET', path, { type: 'application/activity+json', body: { '@context': AS, id: `${origin}${path}`, ...body } });
		return `${origin}${path}`;
	};
	const note = (key, author, fields = {}) => serve(`/wm-fedin/notes/refs-${key}`, {
		type: 'Note', attributedTo: author.uri, to: [PUBLIC], cc: [], content: `<p>wm fedin refs ${key}</p>`, published: recently(), attachment: [], tag: [], ...fields,
	});
	const mention = actor => ({ type: 'Mention', href: actor.uri, name: `@${actor.uri.split('/').pop()}` });
	const friend = kit.servedActor('wmfedinreffriend');
	const root = note('root', kit.servedActor('wmfedinrefauthor'));
	const parent = note('parent', friend, { inReplyTo: root });
	const quoted = note('quoted', kit.servedActor('wmfedinrefquotee'));
	const featured = `${origin}/wm-fedin/users/wmfedinrefpinner/featured`;
	const pinner = kit.servedActor('wmfedinrefpinner', { featured });
	const pinned = note('pinned', pinner, { tag: [mention(kit.servedActor('wmfedinrefacquaintance'))] });
	serve(new URL(featured).pathname, { type: 'OrderedCollection', totalItems: 1, orderedItems: [{ id: pinned, type: 'Note', attributedTo: pinner.uri }] });

	const mark = ctx.loopback.requests.length;
	const errorMark = await ctx.runtimeErrors.snapshot();
	const activity = kit.noteActivity(sender, 'refs', { cc: [friend.uri, pinner.uri], tag: [mention(friend), mention(pinner)], inReplyTo: parent, quoteUrl: quoted });
	const inbox = await kit.inbox(sender, activity);
	await kit.created(activity.object.id, undefined, 15000);
	const uris = { note: activity.object.id, parent, root, quoted, pinned };
	const stored = {};
	for (const [key, uri] of Object.entries(uris)) {
		const [row] = await ctx.sql(`SELECT n.visibility, a.username AS author, p.uri AS "replyTo", q.uri AS "quoteOf",
			ARRAY(SELECT m.username FROM "user" m WHERE m.id = ANY(n.mentions) ORDER BY m.username) AS mentions
			FROM note n JOIN "user" a ON a.id = n."userId" LEFT JOIN note p ON p.id = n."replyId" LEFT JOIN note q ON q.id = n."renoteId" WHERE n.uri = $1`, [uri]);
		stored[key] = row ?? null;
	}
	return {
		inbox,
		stored,
		pins: (await ctx.sql('SELECT n.uri FROM user_note_pining p JOIN note n ON n.id = p."noteId" JOIN "user" u ON u.id = p."userId" WHERE u.uri = $1', [pinner.uri])).map(row => row.uri),
		// Participants are resolved two at a time, so only the set of requests is fixed.
		requests: ctx.loopback.requests.slice(mark).filter(entry => entry.path.startsWith('/wm-fedin/') && entry.method === 'GET').map(entry => entry.path).sort(),
		runtimeErrors: (await ctx.runtimeErrors.since(errorMark)).length,
	};
}

async function contentVariants(ctx, kit) {
	const writer = await kit.remote('writer');
	const html = '<p>wm fedin <b>html</b><br>second line</p>';
	const variants = {
		emptySummary: { summary: '' },
		summary: { summary: 'wm fedin cw' },
		nullSummary: { summary: null },
		sourceFirst: { source: { mediaType: 'text/x.misskeymarkdown', content: 'wm fedin **source**' }, _misskey_content: 'wm fedin misskey content', content: html },
		sourceOfAnotherType: { source: { mediaType: 'text/markdown', content: 'wm fedin markdown' }, _misskey_content: 'wm fedin misskey content', content: html },
		sourceWithoutContent: { source: { mediaType: 'text/x.misskeymarkdown' }, content: html },
		misskeyContent: { _misskey_content: 'wm fedin misskey content', content: html },
		nullMisskeyContent: { _misskey_content: null, content: html },
		htmlOnly: { content: html },
	};
	const results = {};
	for (const [key, fields] of Object.entries(variants)) {
		const activity = kit.noteActivity(writer, `content-${key}`, fields);
		const inbox = await kit.inbox(writer, activity);
		const note = await kit.created(activity.object.id);
		results[key] = { inbox, stored: note ? { cw: note.cw, text: note.text } : null };
	}
	return results;
}

async function emojiUpdates(ctx, kit) {
	const owner = await kit.remote('emoji');
	const host = hostOf(owner);
	const name = 'wm_fedin_emoji';
	const emojiId = `https://${host}/emojis/${name}`;
	const icon = n => ({ type: 'Image', mediaType: 'image/png', url: `https://${host}/files/wm-fedin-emoji-${n}.png` });
	// Applied in order to the same emoji; only the tag changes.
	const steps = {
		first: { icon: icon(1) },
		same: { icon: icon(1) },
		withId: { id: emojiId, icon: icon(1) },
		newIcon: { id: emojiId, icon: icon(2) },
		olderUpdated: { id: emojiId, updated: '2000-01-01T00:00:00.000Z', icon: icon(2) },
		newerUpdated: { id: emojiId, updated: '2099-01-01T00:00:00.000Z', icon: icon(2) },
		newIconWithoutId: { icon: icon(3) },
	};
	const row = async () => (await ctx.sql('SELECT uri, "originalUrl", "publicUrl", "updatedAt" FROM emoji WHERE host = $1 AND name = $2', [host, name]))[0] ?? null;
	const results = {};
	for (const [key, tag] of Object.entries(steps)) {
		const before = await row();
		const activity = kit.noteActivity(owner, `emoji-${key}`, { content: `<p>:${name}: ${key}</p>`, tag: [{ type: 'Emoji', name: `:${name}:`, ...tag }] });
		const inbox = await kit.inbox(owner, activity);
		const note = await kit.created(activity.object.id);
		const after = await row();
		results[key] = {
			inbox,
			stored: note != null,
			emoji: after ? {
				uri: after.uri,
				originalUrl: after.originalUrl,
				publicUrl: after.publicUrl,
				updated: before == null ? 'inserted' : before.updatedAt?.getTime() !== after.updatedAt?.getTime(),
			} : null,
		};
	}
	return results;
}

async function linkedAttachments(ctx, kit) {
	const owner = await kit.remote('linker');
	const same = ctx.uniquePng('wm fedin link');
	const other = ctx.uniquePng('wm fedin link other');
	for (const [name, body] of [['first', same], ['second', same], ['other', other]]) {
		ctx.loopback.route('GET', `/wm-fedin/files/${name}.png`, { type: 'image/png', body });
	}
	try {
		const notes = await ctx.withMeta({ cacheRemoteFiles: false }, async () => {
			const stored = {};
			for (const name of ['first', 'second', 'other']) {
				const activity = kit.noteActivity(owner, `link-${name}`, {
					attachment: [{ type: 'Document', mediaType: 'image/png', url: `${ctx.loopback.origin}/wm-fedin/files/${name}.png`, name: null }],
				});
				const inbox = await kit.inbox(owner, activity);
				// The attachment is downloaded before the note is stored, so the note marks the end of it.
				const note = await kit.created(activity.object.id, undefined, 15000);
				stored[name] = { inbox, fileIds: note?.fileIds ?? null };
			}
			return stored;
		});
		const files = await ctx.sql('SELECT id, "isLink", url, uri, md5 FROM drive_file WHERE "userId" = $1 ORDER BY id', [owner.id]);
		files.forEach((file, index) => ctx.alias(file.id, `f:wm:fedin-link-${index}`));
		const fileOf = name => notes[name].fileIds?.[0] ?? null;
		const md5Of = id => files.find(file => file.id === id)?.md5 ?? null;
		return {
			notes: Object.fromEntries(Object.entries(notes).map(([name, note]) => [name, { inbox: note.inbox, files: note.fileIds?.length ?? null }])),
			files: files.map(file => ({ isLink: file.isLink, url: file.url, uriIsUrl: file.uri === file.url })),
			sameBytesShareFile: fileOf('first') != null && fileOf('first') === fileOf('second'),
			sameBytesSameMd5: md5Of(fileOf('first')) != null && md5Of(fileOf('first')) === md5Of(fileOf('second')),
			otherBytesOtherFile: fileOf('other') != null && fileOf('other') !== fileOf('first'),
		};
	} finally {
		// Stored copies, if the setting stopped applying, would change the remote file counts of later scenarios.
		await kit.must('admin/delete-all-files-of-a-user', { userId: owner.id }, ctx.seed.users.admin);
	}
}

async function foreignIdentities(ctx, kit) {
	const author = await kit.remote('author');
	const host = hostOf(author);
	const elsewhere = 'wm-fedin-elsewhere.example.invalid';
	// The valid note goes last: once it is stored, the notes before it have been handled.
	const notes = {
		attributedToAnotherActor: kit.noteActivity(author, 'another-actor', { attributedTo: `https://${host}/users/wmfedinsomeoneelse` }),
		idOnAnotherHost: kit.noteActivity(author, 'another-host', { id: `https://${elsewhere}/notes/wm-fedin-another-host` }),
		ownNote: kit.noteActivity(author, 'own'),
	};
	const noteResults = {};
	for (const [key, activity] of Object.entries(notes)) noteResults[key] = { inbox: await kit.inbox(author, activity) };
	await kit.created(notes.ownNote.object.id);
	for (const [key, activity] of Object.entries(notes)) noteResults[key].stored = (await kit.noteAt(activity.object.id)) != null;

	// Unknown actors whose documents are fetched while their signed requests are handled.
	const documents = {
		idOnAnotherHost: name => ({ id: `https://${elsewhere}/users/${name}` }),
		publicKeyOnAnotherHost: name => ({ publicKeyId: `https://${elsewhere}/users/${name}#main-key` }),
		ownDocument: () => ({}),
	};
	const names = { idOnAnotherHost: 'wmfedinidhost', publicKeyOnAnotherHost: 'wmfedinkeyhost', ownDocument: 'wmfedinowndoc' };
	const actorResults = {};
	for (const [key, overrides] of Object.entries(documents)) {
		const name = names[key];
		const actor = kit.servedActor(name, overrides(name));
		const activity = {
			'@context': AS, id: `${ctx.loopback.origin}/wm-fedin/activities/${name}`, type: 'Delete', actor: actor.uri,
			object: { type: 'Tombstone', id: `${ctx.loopback.origin}/wm-fedin/notes/none` },
		};
		const inbox = await kit.received(() => kit.sendSigned(activity, { keyId: actor.keyId, privateKey: actor.privateKey, algorithm: 'rsa-sha256' }), activity.id);
		const users = await ctx.sql('SELECT id FROM "user" WHERE uri = $1 OR uri = $2', [actor.uri, `https://${elsewhere}/users/${name}`]);
		for (const user of users) ctx.alias(user.id, `u:wm:fedin-${name}`);
		actorResults[key] = { inbox, users: users.length, publicKeys: await kit.count('user_publickey WHERE "userId" = ANY($1)', [users.map(user => user.id)]) };
	}
	return { notes: noteResults, actors: actorResults };
}

/** A Create of a Note at https://<actor host>/notes/wm-fedin-<key> in which only `audience` names recipients. */
const addressedNote = (actor, key, audience) => {
	const uri = `https://${hostOf(actor)}/notes/wm-fedin-${key}`;
	const published = recently();
	return {
		'@context': AS, id: `${uri}/activity`, type: 'Create', actor: actor.uri, published, ...audience,
		object: { id: uri, type: 'Note', attributedTo: actor.uri, content: `<p>wm fedin ${key}</p>`, published, attachment: [], tag: [], ...audience },
	};
};

async function emptyAudience(ctx, kit) {
	const author = await kit.remote('audience');
	const view = note => note ? { visibility: note.visibility, visibleUsers: note.visibleUserIds.length } : null;
	const received = {};
	for (const [key, audience] of Object.entries({ withoutAudience: {}, emptyAudience: { to: [], cc: [] } })) {
		const activity = addressedNote(author, `audience-${key}`, audience);
		const inbox = await kit.inbox(author, activity);
		received[key] = { inbox, stored: view(await kit.created(activity.object.id)) };
	}

	// The same note fetched by URI instead of received.
	const peer = kit.servedActor('wmfedinaudiencepeer');
	const fetchedUri = `${ctx.loopback.origin}/wm-fedin/notes/audience`;
	ctx.loopback.route('GET', '/wm-fedin/notes/audience', {
		type: 'application/activity+json',
		body: { '@context': AS, id: fetchedUri, type: 'Note', attributedTo: peer.uri, content: '<p>wm fedin fetched without audience</p>', published: recently(), attachment: [], tag: [] },
	});
	const viewer = await ctx.signup('fedinviewer');
	const shown = await ctx.call('ap/show', { uri: fetchedUri }, viewer);
	const fetched = await kit.noteAt(fetchedUri, 'audience-fetched');
	const [peerUser] = await ctx.sql('SELECT id FROM "user" WHERE uri = $1', [peer.uri]);
	if (peerUser) ctx.alias(peerUser.id, 'u:wm:fedin-audiencepeer');
	return {
		...received,
		fetched: {
			response: shown.status === 200 ? { status: 200, type: shown.body.type, visibility: shown.body.object?.visibility ?? null } : kit.outcome(shown),
			stored: view(fetched),
		},
	};
}

/** The actor's followers collection in cc: received notes and renotes, and notes fetched by URI. */
async function followersInCc(ctx, kit) {
	const viewer = await ctx.signup('fedinccviewer');
	const user = `${ctx.f.base}/users/${viewer.id}`;
	const renoted = await kit.postNote(viewer, { text: 'wm fedin cc renoted' }, 'cc-renoted');
	const author = await kit.remote('ccaudience');
	const peer = kit.servedActor('wmfedinccpeer');
	const view = note => note ? { visibility: note.visibility, visibleUserIds: note.visibleUserIds } : null;
	const audiences = {
		followers: followers => ({ to: [], cc: [followers] }),
		followersToUser: followers => ({ to: [user], cc: [followers] }),
		publicWithFollowers: followers => ({ to: [PUBLIC], cc: [followers] }),
		homeWithFollowers: followers => ({ to: [user], cc: [PUBLIC, followers] }),
		// Not the sender's own collection.
		followersOfAnotherActor: () => ({ to: [user], cc: [`${ctx.loopback.origin}/wm-fedin/users/another/followers`] }),
		userOnly: () => ({ to: [user], cc: [] }),
		userInCc: () => ({ to: [], cc: [user] }),
	};
	const results = { received: {}, renotes: {}, fetched: {} };
	for (const [key, audience] of Object.entries(audiences)) {
		const create = addressedNote(author, `cc-${key}`, audience(`${author.uri}/followers`));
		await kit.inbox(author, create);
		results.received[key] = view(await kit.created(create.object.id));

		const announce = {
			'@context': AS, id: `https://${hostOf(author)}/renotes/wm-fedin-cc-${key}`, type: 'Announce', actor: author.uri, published: recently(),
			...audience(`${author.uri}/followers`), object: `${ctx.f.base}/notes/${renoted}`,
		};
		await kit.inbox(author, announce);
		results.renotes[key] = view(await kit.created(announce.id));

		const path = `/wm-fedin/notes/cc-${key}`;
		const uri = `${ctx.loopback.origin}${path}`;
		ctx.loopback.route('GET', path, {
			type: 'application/activity+json',
			body: { '@context': AS, id: uri, type: 'Note', attributedTo: peer.uri, content: `<p>wm fedin fetched ${key}</p>`, published: recently(), attachment: [], tag: [], ...audience(`${peer.uri}/followers`) },
		});
		const { status } = await ctx.call('ap/show', { uri }, viewer);
		results.fetched[key] = { status, stored: view(await kit.noteAt(uri)) };
	}
	return results;
}

/** Sends a Delete of a note that was never stored, signed as `options` say; records header names, never values. */
function signatureProbe(kit) {
	return async (actor, key, options = {}, unsigned = {}) => {
		const host = hostOf(actor);
		const activity = {
			'@context': AS, id: `https://${host}/activities/wm-fedin-sig-${key}`, type: 'Delete', actor: actor.uri,
			object: { type: 'Tombstone', id: `https://${host}/notes/wm-fedin-sig-none` },
		};
		const signOptions = { keyId: actor.keyId, privateKey: actor.privateKey, algorithm: 'rsa-sha256', ...options };
		const result = await kit.received(() => kit.sendSigned(activity, signOptions, unsigned), activity.id);
		return {
			...result,
			algorithm: signOptions.algorithm ?? null,
			signed: (signOptions.headers ?? defaultSigned).join(' '),
			...(Object.keys(unsigned).length ? { unsigned: Object.keys(unsigned) } : {}),
		};
	};
}

async function signatureParameters(ctx, kit) {
	const signer = await kit.remote('sig');
	const send = signatureProbe(kit);
	const seconds = () => Math.floor(Date.now() / 1000);
	const withCreated = ['(request-target)', '(created)', '(expires)', 'host', 'date', 'digest'];
	return {
		rsaSha256: await send(signer, 'rsa-sha256'),
		algorithmOmitted: await send(signer, 'no-algorithm', { algorithm: undefined }),
		hs2019: await send(signer, 'hs2019', { algorithm: 'hs2019' }),
		mastodonHeaderSet: await send(signer, 'mastodon', { headers: ['(request-target)', 'host', 'date', 'digest', 'content-type'] }),
		createdAndExpires: await send(signer, 'created-expires', { algorithm: 'hs2019', headers: withCreated, expires: seconds() + 300 }),
		createdAndExpiresWithRsaSha256: await send(signer, 'created-expires-rsa', { headers: withCreated, expires: seconds() + 300 }),
		createdWithoutDate: await send(signer, 'created-no-date', { algorithm: 'hs2019', headers: ['(request-target)', '(created)', 'host', 'digest'] }),
		expired: await send(signer, 'expired', { algorithm: 'hs2019', headers: withCreated, created: seconds() - 700, expires: seconds() - 400 }),
		// The signer generates only the headers it signs, so no Digest header is sent.
		digestMissing: await send(signer, 'no-digest', { headers: ['(request-target)', 'host', 'date'] }),
	};
}

async function signatureKeys(ctx, kit) {
	const send = signatureProbe(kit);
	// The stored keys are replaced before the first request: verified keys are cached by keyId.
	const pkcs1 = await kit.remote('pkcs1');
	await ctx.sql('UPDATE user_publickey SET "keyPem" = $2 WHERE "userId" = $1', [pkcs1.id, createPublicKey(pkcs1.privateKey).export({ type: 'pkcs1', format: 'pem' })]);
	const large = await kit.remote('rsa4096');
	const largeKeys = rsaKeys(4096);
	await ctx.sql('UPDATE user_publickey SET "keyPem" = $2 WHERE "userId" = $1', [large.id, largeKeys.publicKey]);
	const mismatched = await kit.remote('otherkey');
	return {
		pkcs1PublicKey: await send(pkcs1, 'pkcs1'),
		rsa4096: await send({ ...large, privateKey: largeKeys.privateKey }, 'rsa4096'),
		signedWithAnotherKey: await send({ ...mismatched, privateKey: rsaKeys(2048).privateKey }, 'other-key'),
	};
}

async function pollUpdates(ctx, kit) {
	const owner = await kit.remote('pollowner');
	const attacker = await kit.remote('pollattacker');
	const host = hostOf(owner);
	const questionUri = `https://${host}/notes/wm-fedin-poll`;
	const question = (votes, attributedTo) => ({
		'@context': AS, id: questionUri, type: 'Question', attributedTo,
		to: [PUBLIC], cc: [], content: '<p>wm fedin poll</p>', published: recently(), attachment: [], tag: [],
		oneOf: ['wm fedin yes', 'wm fedin no'].map((name, index) => ({ type: 'Note', name, replies: { type: 'Collection', totalItems: votes[index] } })),
	});
	const create = {
		'@context': AS, id: `${questionUri}/activity`, type: 'Create', actor: owner.uri,
		published: recently(), to: [PUBLIC], cc: [], object: question([0, 0], owner.uri),
	};
	const created = await kit.inbox(owner, create);
	const note = await kit.created(questionUri, 'poll');
	const votes = async () => (await ctx.sql('SELECT votes FROM poll WHERE "noteId" = $1', [note?.id]))[0]?.votes ?? null;
	const initial = await votes();
	const update = (actor, values) => ({
		'@context': AS, id: `https://${hostOf(actor)}/activities/wm-fedin-poll-update-${values.join('-')}`,
		type: 'Update', actor: actor.uri, object: question(values, actor.uri),
	});
	// The spoofed object names the attacker as its author but the owner's stored Question as its id.
	const spoofed = await kit.inbox(attacker, update(attacker, [9, 9]));
	const afterSpoofed = await votes();
	const owned = await kit.inbox(owner, update(owner, [4, 6]));
	const afterOwned = await votes();
	return { created: { inbox: created, stored: note != null }, initial, spoofed, afterSpoofed, owned, afterOwned };
}

async function signatureDates(ctx, kit) {
	const signer = await kit.remote('sigdate');
	const send = signatureProbe(kit);
	const xDate = ['(request-target)', 'host', 'x-date', 'digest'];
	const date = offsetSec => new Date(Date.now() + offsetSec * 1000).toUTCString();
	// The allowed clock skew lies between 240 and 400 seconds in both directions.
	return {
		dateAhead240: await send(signer, 'date-ahead-240', { dateOffsetSec: 240 }),
		dateBehind240: await send(signer, 'date-behind-240', { dateOffsetSec: -240 }),
		dateAhead400: await send(signer, 'date-ahead-400', { dateOffsetSec: 400 }),
		dateBehind400: await send(signer, 'date-behind-400', { dateOffsetSec: -400 }),
		xDateSigned: await send(signer, 'x-date', { headers: xDate }),
		xDateUnsignedDateSigned: await send(signer, 'x-date-unsigned', {}, { 'x-date': date(0) }),
		xDateBehind400: await send(signer, 'x-date-behind-400', { headers: xDate, dateOffsetSec: -400 }),
		xDateSignedDateBehind400: await send(signer, 'x-date-old-date', { headers: xDate }, { date: date(-400) }),
	};
}

export default {
	name: 'federation-in',
	scenarios(ctx) {
		const kit = federationKit(ctx);
		const scenario = (name, run) => ({
			name,
			run: async () => {
				const observation = await run(ctx, kit);
				assert.deepEqual(await kit.leftovers(), { followings: 0, followRequests: 0, cachedRemoteFiles: 0, delayedJobs: noDelayedJobs }, `${name}: leftovers would change later scenarios`);
				return observation;
			},
		});
		return [
			scenario('remote Block cancels pending follow requests both ways and Undo Block removes it', remoteBlocks),
			scenario('Undo Announce removes the remote renote', undoAnnounce),
			scenario('Delete with a string object removes a note or the actor', stringDeletes),
			scenario('remote messaging: Create, Delete and Read of a local URI with a port', remoteMessaging),
			scenario('quotes that resolve, are missing, are not URLs or are unavailable', quotes),
			scenario('a note brings in its unknown thread, quote, participants and their pinned notes', referencedObjects),
			scenario('content warnings and the text source of received notes', contentVariants),
			scenario('custom emoji tags update the stored emoji', emojiUpdates),
			scenario('attachments are stored as links when remote files are not cached', linkedAttachments),
			scenario('notes and actor documents naming another actor or host', foreignIdentities),
			scenario('notes without an audience', emptyAudience),
			scenario('notes and renotes with the followers collection in cc', followersInCc),
			scenario('Update applies only to a Question owned by the sending actor', pollUpdates),
			scenario('HTTP signature algorithms and signed header sets', signatureParameters),
			scenario('HTTP signature key formats and sizes', signatureKeys),
			scenario('HTTP signature Date skew and x-date', signatureDates),
		];
	},
};
