import assert from 'node:assert/strict';
import { fixtureQueues, remoteActor } from '../remote-actor.mjs';

/**
 * Texts with a link whose URL has no host, on an application of its own so
 * that no other domain counts these notes: where a local user can write one
 * (note, content warning, poll choice, profile, chat), and the lists that hold
 * notes of a local and of a remote cat with one.
 * Every user is prefixed with "wmlt".
 */
const AS = 'https://www.w3.org/ns/activitystreams';
const label = 'link-text';
const password = 'write-pass-24';
const link = '[なa](https://.)';

function kitOf(ctx, g) {
	const kit = {
		async call(endpoint, params, user) {
			const response = await fetch(`${g.base}/api/${endpoint}`, {
				method: 'POST', headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ ...params, ...(user ? { i: user.token } : {}) }), signal: AbortSignal.timeout(15000),
			});
			const text = await response.text();
			await g.idle();
			return { status: response.status, body: text ? JSON.parse(text) : null };
		},
		async must(endpoint, params, user) {
			const { status, body } = await kit.call(endpoint, params, user);
			assert.ok(status < 300, `${label} ${endpoint}: ${status} ${JSON.stringify(body).slice(0, 300)}`);
			return body;
		},
		async signup(name) {
			const user = await kit.must('signup', { username: `wmlt${name}`, password });
			ctx.alias(user.id, `u:wm:lt-${name}`);
			return user;
		},
		/** The status and `view(body)` of a request, or its error. */
		async seen(endpoint, params, user, view) {
			const { status, body } = await kit.call(endpoint, params, user);
			return status < 300 ? { status, seen: view(body) } : { status, body: ctx.errorBody(body) };
		},
	};
	return kit;
}

const noteView = note => ({ text: note.text, ...(note.cw != null ? { cw: note.cw } : {}), ...(note.poll ? { choices: note.poll.choices.map(choice => choice.text) } : {}), ...(note.renote ? { renote: note.renote.text } : {}) });
const notesView = notes => notes.map(noteView);

async function write(ctx, { kit, users: { reader, writer } }) {
	const created = body => noteView(body.createdNote);
	return {
		text: await kit.seen('notes/create', { text: link }, writer, created),
		cw: await kit.seen('notes/create', { text: 'x', cw: link }, writer, created),
		choice: await kit.seen('notes/create', { text: 'x', poll: { choices: [link, 'b'] } }, writer, created),
		description: await kit.seen('i/update', { description: link }, writer, body => body.description),
		message: await kit.seen('messaging/messages/create', { userId: reader.id, text: link }, writer, body => body.text),
		messages: await kit.seen('messaging/messages', { userId: writer.id }, reader, messages => messages.map(message => message.text)),
	};
}

async function read(ctx, { g, kit, inbox, users: { reader, writer, cat } }) {
	const remote = await remoteActor(g, { id: ctx.alias('wmltremote', 'u:wm:lt-remote'), instanceId: 'wmltinst', username: 'wmltremote', host: 'wm-lt.example.invalid', template: writer.id, inbox });
	await g.db.query('UPDATE "user" SET "isCat" = true WHERE id = $1', [remote.id]);
	await g.db.query('INSERT INTO following (id, "createdAt", "followeeId", "followerId", "followeeHost") VALUES ($1, now(), $2, $3, $4)', ['wmltfollow', remote.id, reader.id, 'wm-lt.example.invalid']);

	const own = await kit.seen('notes/create', { text: `@wmltreader ${link}` }, cat, body => noteView(body.createdNote));
	const uri = 'https://wm-lt.example.invalid/notes/1';
	const readerUri = `${g.base}/users/${reader.id}`;
	await remote.post({
		'@context': AS, id: `${uri}/activity`, type: 'Create', actor: remote.uri, published: new Date().toISOString(), to: [`${AS}#Public`], cc: [readerUri],
		object: { id: uri, type: 'Note', attributedTo: remote.uri, to: [`${AS}#Public`], cc: [readerUri], content: `<p>${link}</p>`, published: new Date().toISOString(), attachment: [], tag: [{ type: 'Mention', href: readerUri, name: '@wmltreader' }] },
	});
	// Create does not wait for the note and its notification.
	const received = await ctx.eventually(async () => {
		const { rows: [row] } = await g.db.query('SELECT n.id, n.text FROM note n JOIN notification ON "noteId" = n.id WHERE n.uri = $1', [uri]);
		assert.ok(row);
		return row;
	}, 'the note of the remote cat and its notification').catch(() => null);
	const noteId = received?.id ?? (await g.db.query('SELECT id FROM note WHERE uri = $1', [uri])).rows[0]?.id;
	return {
		own,
		received: received && { text: received.text },
		renote: await kit.seen('notes/create', { renoteId: noteId }, writer, body => noteView(body.createdNote)),
		show: await kit.seen('notes/show', { noteId }, reader, noteView),
		home: await kit.seen('notes/timeline', {}, reader, notesView),
		local: await kit.seen('notes/local-timeline', {}, reader, notesView),
		social: await kit.seen('notes/hybrid-timeline', {}, reader, notesView),
		global: await kit.seen('notes/global-timeline', {}, reader, notesView),
		mentions: await kit.seen('notes/mentions', {}, reader, notesView),
		user: await kit.seen('users/notes', { userId: remote.id }, reader, notesView),
		notifications: await kit.seen('i/notifications', {}, reader, list => list.map(({ type, note }) => ({ type, ...(note ? noteView(note) : {}) }))),
		runtimeErrors: (await g.runtimeErrors()).errors.length,
	};
}

export default {
	name: label,
	async setup(ctx) {
		const g = await ctx.dedicatedFixture(label);
		const kit = kitOf(ctx, g);
		const admin = await kit.must('admin/accounts/create', { username: 'wmltadmin', password });
		await kit.must('admin/update-meta', { disableRegistration: false }, admin);
		const users = { reader: await kit.signup('reader'), writer: await kit.signup('writer'), cat: await kit.signup('cat') };
		await kit.must('i/update', { isCat: true }, users.cat);
		for (const followee of [users.writer, users.cat]) await kit.must('following/create', { userId: followee.id }, users.reader);
		return { g, kit, users };
	},
	scenarios(ctx, state) {
		return [
			{ name: 'write a link without a host', run: () => write(ctx, state) },
			{
				name: 'lists with a link without a host in the notes of cats',
				async run() {
					const [inbox] = fixtureQueues(state.g, ['inbox']);
					try { return await read(ctx, { ...state, inbox }); } finally { await inbox.close(); }
				},
			},
		];
	},
};
