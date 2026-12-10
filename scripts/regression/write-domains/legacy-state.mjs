import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { verifyHttpSignature } from '../loopback-server.mjs';
import { remoteActor } from '../remote-actor.mjs';
import { totp } from '../totp.mjs';

/**
 * State that earlier builds wrote, put in place with SQL on fresh local users:
 * a bcrypt password hash in the $2a$ form with cost 8 together with a base32
 * TOTP secret of 32 bytes, used to sign in; and a fixed RSA key pair stored as
 * PKCS#8 and SPKI PEM (what signup writes) or as PKCS#1 PEM (what signup wrote
 * before it switched to PKCS#8), which the actor document has to publish and
 * deliveries have to be signed with.
 *
 * Every user is prefixed with "ls". The remote actor is on a .invalid host with
 * its inbox on a loopback path; it is never followed, and each delivery is run
 * to completion, so later phases see no following row and no delayed job.
 */

// A published bcrypt test vector (jBCrypt's), in the $2a$ form with cost 8 that bcryptjs writes.
const password = '~!@#$%^&*()      ~!@#$%^&*()PNBFRD';
const passwordHash = '$2a$08$Eq2r4G/76Wv39MzSX262huzPz612MZiYHVUJe/OcOql2jo4.9UxTW';
// The 32 bytes 'wm legacy state fixed totp key!!' in unpadded base32, the form i/2fa/register stores.
const totpSecret = 'O5WSA3DFM5QWG6JAON2GC5DFEBTGS6DFMQQHI33UOAQGWZLZEEQQ';

// An RSA key generated only for tests, kept as a JWK so the source holds no PEM block
// (the backend's LD-signature vectors use the same key).
const keyJwk = {
	kty: 'RSA',
	n: 'jx__Em8FdaZT5q-0doXnG_qCi85AnjEMxg75g4O_k1eGi1_8USccn4DINHHtZkNTQ-T_6rERdxX1AmZWM-gsyrSIcECD9wNQYcsLrtSJXwXfaVjG4aZcu3RrmxU5x55regIf-hbPzX-Zg31TGdlCuiL9G78RuNFlbV_xpNptSCZmv13RUfwi-NM9Fth9w_Dec1LOdOCzN5m59DGz9sPfca8XcpqWc58sCTKvP1xvFKzB75Zk03P6UB202yMVJ-S9KBNY2FSXl_z3dvuQ6vXlzD8309-qJtB2wRq2PxIz_0GKCaHm846ostdpVJbJVDTS_ltbFIynspKU7uXibX_b1Q',
	e: 'AQAB',
	d: 'Ld3wpe0rYD059RtI55TY8Bfzfy9NeQS6FbzVzIZLvkHV7dOIbk9s9lbUki4SiOu5gvAf7YvqT3IbbzXxmTfmJt39PZAHWoFW4Mgryc716RxeMQoQzl68qBxSocQHHMhRpCuLKN_nn3EtdryShZ2hKzqsR5iPat28NfWB4LVZQT4GjDfAkQmHKaaUZJFZWFVmVjcnDKf6a5-ro3fm8BSALLdXNtWdle4_ec-qbr_W5lGdOOT_70PqTM-is6u8ZQqRJHPuBQAoD3qLy_gd5WSR0zCpycXba2rPQ-mTIpj6SYXTdCnUO2YBvM2j-uRM1LWrU1lFYeQpX-rG4BPBNKu53w',
	p: 'wclnFm3OAq6LM2m96jg36Hul2CnsYdE6I1ml2rja0ZtxHX_Aubu-rMXKa5kVzaE7-hTDXwoLHTTQh-iA85K7ISuG65uubFQ9M6JycRKda2YjuwtxsfrOfblXvBrk6F0vozpdcqSWZDFpeDBhFVmxfcStq19zGnZaglHSpOxTodc',
	q: 'vRLlmdsE25Wkp9O1qIuV32RaZYBu8dlQliUZMyRn1DkKQMoDhnZKMgVO_lHCjf7NuLQm5CqLuTgqdgkZNHjnGpAuXtSQmxp4OvWfsasbQY7ql2ePxfliRqplSRymGi6lAt__3jKm2v5cw6CSLCArx1nWiPmNhuucdTycEJCGkjM',
	dp: 'renSWo6xFDcRNlLv3gQWKM7PR_BX9HGRe6g48NJ1jyexnIfKruWPef8Iawg4SRMqgIWh0OlykAOWImLHV9GXn20w6MIPB6mSQ4TGsDPEk15XMsZSgyhTqQFte6OnS-JVnmgC9aBAWCsAPJ0ug7q7T-Py-Jnw8w7Eq7BDGz_8zoE',
	dq: 'e-Mr6pomHrN4xjbkauG7fDrHOIblKzcXpKn-TxJlrhsJ6tXzZWGQ0CHGVsG_10bECWiRqyNtlhmFSP5BM66czzz2BVEGx3qamRdkYggZveUlNbu36yKzEFaKM1PASpuRp8aaYz-RMSFGKzDFVoBl7yOgfPP3lhY_2Fm0cO4iHx0',
	qi: 'R8nT1YIy-BQlVYaVCmnuiUVUdBGsbb5eXfioFVD79PYHmcn-KJy01M_9uSJN_-j26oqnPfQuDCmi8De-5ONzhFsXZFrZQjsES_KExKIxJfkV78qxmd2SpObISID5ToxocFQnsd0LDfsACxmtG63AebtxSVYMYvBGYGSzv9eFiYs',
};
const fixedPrivateKey = createPrivateKey({ key: keyJwk, format: 'jwk' });
const fixedPublicKey = createPublicKey(fixedPrivateKey);
const fixedSpkiPem = fixedPublicKey.export({ type: 'spki', format: 'pem' });
const fixedSpkiDer = fixedPublicKey.export({ type: 'spki', format: 'der' });
/** The fixed key pair as user_keypair can hold it, with the name of the user it is stored for. */
const storedForms = {
	'pkcs8-spki': { name: 'lskeypkcs8', privateKey: fixedPrivateKey.export({ type: 'pkcs8', format: 'pem' }), publicKey: fixedSpkiPem },
	pkcs1: { name: 'lskeypkcs1', privateKey: fixedPrivateKey.export({ type: 'pkcs1', format: 'pem' }), publicKey: fixedPublicKey.export({ type: 'pkcs1', format: 'pem' }) },
};

const remoteHost = 'remote-ls.example.invalid';
const inboxPath = '/legacy-state/inbox';

// Signin is limited per client address and koa trusts X-Forwarded-For, so each signin gets its own
// address in 198.18.44.0/24 (account uses 198.18.41.0/24, signin 198.18.42.0/24, signup 198.18.43.0/24).
let lastAddress = 0;
const freshAddress = () => {
	assert.ok(lastAddress < 254, 'legacy-state domain ran out of forwarded addresses');
	return { 'x-forwarded-for': `198.18.44.${++lastAddress}` };
};

const outcome = ({ status, body }, ctx) => ({ status, body: ctx.errorBody(body) });
const count = async (ctx, text, params) => (await ctx.sql(`SELECT count(*)::int AS n FROM ${text}`, params))[0].n;

const stepMs = 30000;

/** Waits for the next 30-second TOTP step when less than 5 seconds are left in this one; returns the step. */
async function stepWithMargin() {
	const remaining = stepMs - Date.now() % stepMs;
	if (remaining < 5000) await delay(remaining + 100);
	return Math.floor(Date.now() / stepMs);
}

/** Whether `pem` is a public key with the fixed key's material, whatever its PEM form. */
function isFixedKey(pem) {
	try {
		return createPublicKey(pem).export({ type: 'spki', format: 'der' }).equals(fixedSpkiDer);
	} catch {
		return false;
	}
}

/** The key the actor document of `user` publishes: its id and owner, the PEM label and whether it is the fixed key. */
async function publishedKey(ctx, user) {
	const response = await fetch(`${ctx.f.base}/users/${user.id}`, { headers: { accept: 'application/activity+json' }, signal: AbortSignal.timeout(15000) });
	const text = await response.text();
	await ctx.f.idle();
	let key = null;
	try { key = JSON.parse(text).publicKey ?? null; } catch { /* recorded as no key */ }
	return {
		status: response.status,
		publicKey: key && {
			id: key.id ?? null,
			owner: key.owner ?? null,
			pemLabel: /^-----BEGIN ([A-Z0-9 ]+)-----/.exec(key.publicKeyPem ?? '')?.[1] ?? null,
			isTheFixedKey: isFixedKey(key.publicKeyPem),
		},
	};
}

/**
 * A specified note from `user` to `remote`: the deliveries it queues are run
 * against the loopback inbox, and the request's HTTP signature is checked
 * with the fixed public key (not with a key read back from the database).
 */
async function signedDelivery(ctx, user, remote, label) {
	let response;
	const jobs = await ctx.jobs.capture(ctx.queues.deliver, async () => {
		response = await ctx.call('notes/create', { text: 'legacy key pair delivery', visibility: 'specified', visibleUserIds: [remote.id] }, user);
	}, { match: job => job.data.user?.id === user.id });
	const done = await ctx.jobs.release(ctx.queues.deliver, jobs, { timeout: 30000 });
	// A failed attempt would wait hours for its retry, and later phases count delayed deliveries.
	await ctx.jobs.remove(done.filter(job => job.status === 'delayed'));
	assert.equal(response.status, 200, `notes/create: ${JSON.stringify(response.body).slice(0, 300)}`);
	ctx.alias(response.body.createdNote.id, `n:wm:ls/${label}`);
	const actor = `${ctx.f.base}/users/${user.id}`;
	const entry = await ctx.loopback.waitFor(request => request.path === inboxPath && request.body?.actor === actor, 5000).catch(() => null);
	return {
		jobs: done.map(job => ({ to: job.data.to, status: job.status, ...(job.result !== undefined ? { result: job.result } : {}), ...(job.reason !== undefined ? { reason: job.reason } : {}) })),
		request: entry && {
			method: entry.method,
			status: entry.status,
			contentType: entry.headers['content-type'] ?? null,
			activity: entry.body?.type ?? null,
			object: entry.body?.object?.type ?? null,
			signature: verifyHttpSignature(entry, fixedSpkiPem),
		},
	};
}

export default {
	name: 'legacy-state',
	scenarios(ctx) {
		return [{
			name: 'signin with a stored $2a$08$ password hash and a stored TOTP secret',
			run: async () => {
				const user = await ctx.signup('lsbcrypt');
				await ctx.sql('UPDATE user_profile SET password = $1, "twoFactorSecret" = $2, "twoFactorEnabled" = true WHERE "userId" = $3', [passwordHash, totpSecret, user.id]);
				const attempt = async params => outcome(await ctx.call('signin', { username: user.username, ...params }, null, { headers: freshAddress() }), ctx);
				const step = await stepWithMargin();
				const token = totp(totpSecret, { now: step * stepMs });
				const result = {
					signupPasswordAndCode: await attempt({ password: user.password, token }),
					storedPasswordWithoutCode: await attempt({ password }),
					storedPasswordAndCode: await attempt({ password, token }),
				};
				assert.equal(Math.floor(Date.now() / stepMs), step, 'the legacy signin ran into the next TOTP step');
				const [profile] = await ctx.sql(`SELECT password = $2 AS "hashUnchanged", "twoFactorSecret" = $3 AS "secretUnchanged", "twoFactorEnabled"
					FROM user_profile WHERE "userId" = $1`, [user.id, passwordHash, totpSecret]);
				return { ...result, profile };
			},
		}, {
			name: 'deliveries are signed with a stored PKCS#8 or PKCS#1 key pair',
			run: async () => {
				const unroute = ctx.loopback.route('POST', inboxPath, { status: 202, type: 'text/plain', body: '' });
				try {
					const remote = await remoteActor(ctx.f, {
						id: ctx.alias('lsremote01', 'u:wm:ls-remote'), instanceId: 'lsremote02', username: 'lsremote', host: remoteHost,
						template: ctx.seed.users.stranger.id, inbox: ctx.queues.inbox, inboxUrl: `${ctx.loopback.origin}${inboxPath}`,
					});
					const results = {};
					const userIds = [];
					for (const [form, { name, privateKey, publicKey }] of Object.entries(storedForms)) {
						const user = await ctx.signup(name);
						userIds.push(user.id);
						// Before anything reads the key pair: the application caches it per user for the life of the process.
						await ctx.sql('UPDATE user_keypair SET "publicKey" = $1, "privateKey" = $2 WHERE "userId" = $3', [publicKey, privateKey, user.id]);
						results[form] = { actorDocument: await publishedKey(ctx, user), delivery: await signedDelivery(ctx, user, remote, form) };
					}
					const relations = await count(ctx, 'following WHERE $1 IN ("followerId", "followeeId")', [remote.id])
						+ await count(ctx, 'follow_request WHERE $1 IN ("followerId", "followeeId")', [remote.id]);
					assert.equal(relations, 0, 'the remote actor took part in a follow');
					const queued = (await ctx.queues.deliver.getJobs(['waiting', 'paused', 'active', 'delayed'], 0, -1, true))
						.filter(job => job && userIds.includes(job.data?.user?.id));
					assert.equal(queued.length, 0, 'deliveries of this scenario are still queued');
					return results;
				} finally {
					unroute();
				}
			},
		}];
	},
};
