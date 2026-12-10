import assert from 'node:assert/strict';

/**
 * The bull-board dashboard under /queue: what each identity (sent as the
 * `token` cookie) gets for the board's page, its API, its static files and
 * other spellings of the path, and what job actions sent by identities
 * without a staff role do to a job. Only the kind of each response is
 * recorded: the page and the API carry asset names, versions, job counts and
 * times. Every user is prefixed with "qb"; the probe job is removed.
 */
const hour = 60 * 60 * 1000;
// Token-shaped, but no account has it.
const unknownToken = 'qbUnknownToken00';
const clientPage = /<meta name="application-name" content="Misskey"/;

function bodyKind(contentType, text) {
	if (!text.length) return 'empty';
	const type = (contentType ?? '').split(';')[0].trim().toLowerCase();
	if (type === 'text/html') return clientPage.test(text) ? 'client-html' : 'html';
	if (type === 'application/json') return 'json';
	if (type === 'text/plain') return 'text';
	if (type.includes('javascript')) return 'javascript';
	if (type === 'text/css') return 'css';
	if (type.startsWith('image/')) return 'image';
	return 'other';
}

/** One request with the identity's cookie: status, content type, location and body kind (plus sorted queue names of a queue list). */
async function request(ctx, method, path, token) {
	const response = await fetch(`${ctx.f.base}${path}`, {
		method,
		redirect: 'manual',
		headers: token == null ? {} : { cookie: `token=${token}` },
		signal: AbortSignal.timeout(15000),
	});
	const text = await response.text();
	await ctx.f.idle();
	const contentType = response.headers.get('content-type');
	const observed = { status: response.status, contentType, location: response.headers.get('location'), bodyKind: bodyKind(contentType, text) };
	if (observed.bodyKind === 'json') {
		let body = null;
		try { body = JSON.parse(text); } catch { observed.bodyKind = 'invalid-json'; }
		if (Array.isArray(body?.queues)) observed.queueNames = body.queues.map(queue => queue.name).sort();
	}
	return observed;
}

async function moderator(ctx, name) {
	const user = await ctx.signup(name);
	const response = await ctx.call('admin/moderators/add', { userId: user.id }, ctx.seed.users.admin);
	assert.equal(response.status, 204, `admin/moderators/add ${name}: ${JSON.stringify(response.body).slice(0, 300)}`);
	return user;
}

/** Runs every request for each [identity, token] pair; the result is keyed by path label, then identity. */
async function matrix(ctx, method, paths, identities) {
	const responses = {};
	for (const [label, path] of paths) {
		responses[label] = {};
		for (const [identity, token] of identities) responses[label][identity] = await request(ctx, method, path, token);
	}
	return responses;
}

export default {
	name: 'queue-board',
	scenarios(ctx) {
		return [{
			name: 'bull-board responds per identity and path',
			run: async () => {
				const admin = ctx.seed.users.admin;
				const user = await ctx.signup('qbuser');
				const staff = await moderator(ctx, 'qbmod');
				const suspendedStaff = await moderator(ctx, 'qbsuspmod');
				// admin/suspend-user refuses moderators, so the flag is set on the row directly.
				await ctx.sql('UPDATE "user" SET "isSuspended" = true WHERE id = $1', [suspendedStaff.id]);
				const [flags] = await ctx.sql('SELECT "isModerator", "isSuspended" FROM "user" WHERE id = $1', [suspendedStaff.id]);
				assert.deepEqual(flags, { isModerator: true, isSuspended: true }, 'suspended moderator row');
				const identities = [
					['none', null],
					['unknownToken', unknownToken],
					['user', user.token],
					['moderator', staff.token],
					['admin', admin.token],
					['suspendedModerator', suspendedStaff.token],
				];

				// The board's script, as its page names it (relative to <base href>): asset names carry a build hash.
				const page = await fetch(`${ctx.f.base}/queue`, { headers: { cookie: `token=${admin.token}` }, signal: AbortSignal.timeout(15000) });
				const html = await page.text();
				await ctx.f.idle();
				const baseHref = /<base href="([^"]*)"/.exec(html)?.[1] ?? '/queue/';
				const script = /<script[^>]*\ssrc="([^"]+\.js)"/.exec(html)?.[1];
				assert.ok(page.status === 200 && script, `no script found on the board page (status ${page.status})`);
				const scriptPath = new URL(script, new URL(baseHref, ctx.f.base)).pathname;

				const paths = [
					['/queue', '/queue'],
					['/queue/', '/queue/'],
					['/queue/api/queues', '/queue/api/queues'],
					['<board script>', scriptPath],
					['/queue/static/qb-missing.js', '/queue/static/qb-missing.js'],
					['/QUEUE', '/QUEUE'],
					['/Queue/api/queues', '/Queue/api/queues'],
					['/%71ueue', '/%71ueue'],
					['/queue%2Fapi%2Fqueues', '/queue%2Fapi%2Fqueues'],
					['//queue', '//queue'],
					['/queue//api/queues', '/queue//api/queues'],
					['/queue/api/queues/', '/queue/api/queues/'],
				];
				return { responses: await matrix(ctx, 'GET', paths, identities) };
			},
		}, {
			name: 'bull-board job retry and clean from identities without a staff role',
			run: async () => {
				const user = await ctx.signup('qbactor');
				const identities = [['none', null], ['unknownToken', unknownToken], ['user', user.token]];
				const { db } = ctx.queues;
				// Delayed for an hour, so only a cleaned or retried job would change state during the scenario.
				const job = await db.add('deleteDriveFiles', { user: { id: 'qbnosuchuser' } }, { delay: hour, removeOnComplete: true, removeOnFail: true });
				try {
					const state = async () => {
						const found = await db.getJob(job.id);
						return found ? found.getState() : null;
					};
					const before = { state: await state(), delayed: await db.getDelayedCount() };
					const actions = await matrix(ctx, 'PUT', [
						['/queue/api/queues/db/<job>/retry', `/queue/api/queues/db/${job.id}/retry`],
						['/queue/api/queues/db/clean/delayed', '/queue/api/queues/db/clean/delayed'],
					], identities);
					const after = { state: await state(), delayed: await db.getDelayedCount() };
					return {
						jobBefore: before.state,
						actions,
						jobAfter: after.state,
						delayedCountUnchanged: after.delayed === before.delayed,
					};
				} finally {
					await ctx.jobs.remove([{ queue: db, id: job.id }]);
				}
			},
		}];
	},
};
