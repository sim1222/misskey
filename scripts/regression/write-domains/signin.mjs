import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { totp } from '../totp.mjs';
import { assertion, attestationKey, credential, registration } from '../webauthn.mjs';

/**
 * Signin and its second factors: unknown and suspended users, parameter types
 * against the rate limit, password and TOTP code combinations, the TOTP steps
 * signin and i/2fa/done take, security keys registered with packed and
 * fido-u2f attestations (with each refusal on the way) and used to sign in,
 * the keys signin takes for a user, and the rate limits of
 * request-reset-password (per IPv4 address and per IPv6 /64) and
 * notes/reactions/delete (per user, three seconds apart).
 *
 * TOTP codes come from totp.mjs, not from the library the application checks
 * them with; each set of codes is sent within one 30-second step and gets a
 * user of its own. Every user is prefixed with "si". No remote actor, drive
 * file or queue job is created, and the suspended user is unsuspended again.
 */

// Unauthenticated limits key on the client address (an IPv4 address or an IPv6 /64) and koa
// trusts X-Forwarded-For, so each call gets its own address in 198.18.42.0/24 unless a scenario
// shares one on purpose (account uses 198.18.41.0/24, signup 198.18.43.0/24).
let lastAddress = 0;
const freshAddress = () => {
	assert.ok(lastAddress < 254, 'signin domain ran out of forwarded addresses');
	return `198.18.42.${++lastAddress}`;
};
const forwardedFor = address => ({ 'x-forwarded-for': address });

const outcome = ({ status, body }, ctx) => ({ status, body: ctx.errorBody(body) });
const count = async (ctx, text, params) => (await ctx.sql(`SELECT count(*)::int AS n FROM ${text}`, params))[0].n;

const stepMs = 30000;
const offsets = [-3, -2, -1, 0, 1, 2, 3];

/** Waits for the next 30-second TOTP step when less than 5 seconds are left in this one; returns the step. */
async function stepWithMargin() {
	const remaining = stepMs - Date.now() % stepMs;
	if (remaining < 5000) await delay(remaining + 100);
	return Math.floor(Date.now() / stepMs);
}

/** Codes are computed for `step`; a run that reached the next step would record shifted offsets. */
const assertStep = (step, what) => assert.equal(Math.floor(Date.now() / stepMs), step, `${what} ran into the next TOTP step`);

/** The TOTP code of `secret` for `offset` steps away from `step`. */
const codeAt = (secret, step, offset) => totp(secret, { now: (step + offset) * stepMs });

/** Turns TOTP on for `user` through i/2fa/register and i/2fa/done; returns the secret. */
async function enableTotp(ctx, user) {
	const { secret } = await ctx.tools.call('i/2fa/register', { password: user.password }, user);
	const step = await stepWithMargin();
	await ctx.tools.call('i/2fa/done', { token: codeAt(secret, step, 0) }, user);
	return secret;
}

/**
 * POST /api/signin from `address` (a fresh one by default): the status, the
 * body (a success holds only the user id and its token) and the signin
 * history rows the call added for `user`.
 */
async function signin(ctx, user, params, address = freshAddress()) {
	const rows = () => ctx.sql('SELECT success FROM signin WHERE "userId" = $1 ORDER BY id', [user.id]);
	const before = user ? (await rows()).length : 0;
	const response = await ctx.call('signin', params, null, { headers: forwardedFor(address) });
	const added = user ? (await rows()).slice(before) : [];
	return { ...outcome(response, ctx), history: added.map(row => ({ success: row.success })) };
}

/**
 * A signin with a number as the username, then a valid signin from the same
 * address. The second one shows whether the first used up the one-second
 * window only when it is refused or answered within a second of the first
 * being sent; a slower pair that signs in is tried again from a new address.
 */
async function signinAfterInvalidType(ctx, user) {
	for (let attempt = 0; attempt < 3; attempt++) {
		const headers = forwardedFor(freshAddress());
		const sent = Date.now();
		const invalid = await ctx.call('signin', { username: 1, password: user.password }, null, { headers });
		const valid = await ctx.call('signin', { username: user.username, password: user.password }, null, { headers });
		if (valid.status === 429 || Date.now() - sent < 1000) return { invalidType: outcome(invalid, ctx), thenValid: outcome(valid, ctx) };
	}
	assert.fail('three signin pairs were each too slow to fall within one second');
}

export default {
	name: 'signin',
	scenarios(ctx) {
		const rpId = new URL(ctx.f.base).hostname;
		const keys = {};

		return [{
			name: 'signin refuses unknown and suspended users before checking the password',
			run: async () => {
				const user = await ctx.signup('siuser');
				const suspended = await ctx.signup('sisuspended');
				// admin/suspend-user would also queue a Delete to every known shared inbox; only the flag matters here.
				await ctx.sql('UPDATE "user" SET "isSuspended" = true WHERE id = $1', [suspended.id]);
				try {
					return {
						unknownUser: await signin(ctx, null, { username: 'wmsinobody', password: ctx.password }),
						suspendedRightPassword: await signin(ctx, suspended, { username: suspended.username, password: suspended.password }),
						suspendedWrongPassword: await signin(ctx, suspended, { username: suspended.username, password: 'wrong' }),
						wrongPassword: await signin(ctx, user, { username: user.username, password: 'wrong' }),
						upperCaseUsername: await signin(ctx, user, { username: user.username.toUpperCase(), password: user.password }),
					};
				} finally {
					await ctx.sql('UPDATE "user" SET "isSuspended" = false WHERE id = $1', [suspended.id]);
				}
			},
		}, {
			name: 'signin takes the rate limit before it checks the parameter types',
			run: async () => {
				const user = await ctx.signup('sitypes');
				const { username, password } = user;
				const types = {};
				for (const [label, params] of Object.entries({
					usernameNumber: { username: 1, password },
					usernameMissing: { password },
					passwordNumber: { username, password: 1 },
					passwordMissing: { username },
					tokenNumber: { username, password, token: 123456 },
					tokenNull: { username, password, token: null },
				})) types[label] = await signin(ctx, user, params);
				return { types, sameAddressAfterInvalidType: await signinAfterInvalidType(ctx, user) };
			},
		}, {
			name: 'signin with TOTP on: password and code combinations',
			run: async () => {
				const user = await ctx.signup('sitotp');
				const secret = await enableTotp(ctx, user);
				const step = await stepWithMargin();
				const code = offset => codeAt(secret, step, offset);
				const inWindow = new Set([-2, -1, 0, 1, 2].map(code));
				const wrongCode = [10, 11, 12, 13].map(code).find(candidate => !inWindow.has(candidate));
				assert.ok(wrongCode, 'a code outside the window');
				const spaced = `${code(-1).slice(0, 3)} ${code(-1).slice(3)}`;
				const attempt = (password, token) => signin(ctx, user, { username: user.username, password, ...(token === undefined ? {} : { token }) });
				const result = {
					wrongPasswordCurrentCode: await attempt('wrong', code(0)),
					wrongPasswordWrongCode: await attempt('wrong', wrongCode),
					wrongPasswordNoCode: await attempt('wrong'),
					wrongCode: await attempt(user.password, wrongCode),
					previousCodeWithSpace: await attempt(user.password, spaced),
					emptyCode: await attempt(user.password, ''),
					noCode: await attempt(user.password),
					currentCode: await attempt(user.password, code(0)),
				};
				assertStep(step, 'the code combinations');
				return result;
			},
		}, {
			name: 'signin with TOTP codes from three steps before to three steps after the current one',
			run: async () => {
				const user = await ctx.signup('sitotpsteps');
				const secret = await enableTotp(ctx, user);
				const step = await stepWithMargin();
				const steps = [];
				for (const offset of offsets) {
					steps.push({ offset, ...await signin(ctx, user, { username: user.username, password: user.password, token: codeAt(secret, step, offset) }) });
				}
				assertStep(step, 'the signin steps');
				return { steps };
			},
		}, {
			name: 'i/2fa/done with TOTP codes from three steps before to three steps after the current one',
			run: async () => {
				const unstarted = await ctx.signup('sidoneunstarted');
				const user = await ctx.signup('sidonesteps');
				const spacedUser = await ctx.signup('sidonespaced');
				const notStarted = outcome(await ctx.call('i/2fa/done', { token: '000000' }, unstarted), ctx);
				const { secret } = await ctx.tools.call('i/2fa/register', { password: user.password }, user);
				const { secret: spacedSecret } = await ctx.tools.call('i/2fa/register', { password: spacedUser.password }, spacedUser);
				const step = await stepWithMargin();
				const steps = [];
				for (const offset of offsets) {
					steps.push({ offset, ...outcome(await ctx.call('i/2fa/done', { token: codeAt(secret, step, offset) }, user), ctx) });
				}
				const current = codeAt(spacedSecret, step, 0);
				const withSpaces = outcome(await ctx.call('i/2fa/done', { token: ` ${current.slice(0, 3)} ${current.slice(3)} ` }, spacedUser), ctx);
				assertStep(step, 'the i/2fa/done steps');
				const profile = async (target, registered) => (await ctx.sql(`SELECT "twoFactorEnabled",
					"twoFactorSecret" IS NOT DISTINCT FROM $2 AS "secretIsTheRegisteredOne",
					"twoFactorTempSecret" IS NOT DISTINCT FROM $2 AS "registeredSecretKept"
					FROM user_profile WHERE "userId" = $1`, [target.id, registered]))[0];
				return { notStarted, steps, withSpaces, profileAfterSteps: await profile(user, secret), profileAfterSpaces: await profile(spacedUser, spacedSecret) };
			},
		}, {
			name: 'i/2fa/key-done with packed and fido-u2f attestations',
			run: async () => {
				const user = keys.user = await ctx.signup('sikeys');
				const without2fa = await ctx.signup('sikeysno2fa');
				await enableTotp(ctx, user);
				const attester = await attestationKey('wm-signin');
				// The attestation certificate with a signature by a key it does not hold.
				const mismatchedSigner = { ...attester, privateKey: credential('wm-signin-mismatched-signer').privateKey };
				const packed = keys.packed = credential('wm-signin-packed');
				const u2f = keys.u2f = credential('wm-signin-u2f');
				const late = credential('wm-signin-late');
				const byId = new Map(Object.entries({ packed, u2f, late }).map(([label, key]) => [ctx.alias(key.id.toString('hex'), `si:key/${label}`), key]));

				const challenge = async label => {
					const { challengeId, challenge: value } = await ctx.tools.call('i/2fa/register-key', { password: user.password }, user);
					ctx.alias(challengeId, `si:key-challenge/${label}`);
					ctx.alias(value, `si:key-challenge/${label}:value`);
					return { challengeId, value };
				};
				const keyDone = async ({ challengeId, value }, options, { caller = user, password = caller.password, name = 'wm si key' } = {}) => outcome(await ctx.call('i/2fa/key-done', {
					password, name, challengeId, ...registration({ rpId, origin: ctx.f.base, challenge: value, ...options }),
				}, caller), ctx);
				const challengesLeft = () => count(ctx, 'attestation_challenge WHERE "userId" = $1 AND "registrationChallenge"', [user.id]);

				// key-done checks the attestation before it looks the challenge up, so refusals share one.
				const forPacked = await challenge('packed');
				const asPacked = { credential: packed, format: 'packed', attester };
				const packedRefusals = {
					wrongPassword: await keyDone(forPacked, asPacked, { password: 'wrong' }),
					twoFactorOff: await keyDone(forPacked, asPacked, { caller: without2fa }),
					getType: await keyDone(forPacked, { ...asPacked, type: 'webauthn.get' }),
					otherRpId: await keyDone(forPacked, { ...asPacked, rpId: 'other.example.invalid' }),
					userNotPresent: await keyDone(forPacked, { ...asPacked, flags: 0x40 }),
					rs256Key: await keyDone(forPacked, { ...asPacked, algorithm: -257 }),
					unknownFormat: await keyDone(forPacked, { credential: packed, format: 'tpm' }),
					selfAttestation: await keyDone(forPacked, { credential: packed, format: 'packed' }),
					selfAttestationRs256: await keyDone(forPacked, { credential: packed, format: 'packed', statement: { alg: -257 } }),
					ecdaa: await keyDone(forPacked, { credential: packed, format: 'packed', statement: { ecdaaKeyId: Buffer.alloc(32, 1) } }),
					signedByAnotherKey: await keyDone(forPacked, { ...asPacked, attester: mismatchedSigner }),
				};
				const challengesAfterPackedRefusals = await challengesLeft();
				const packedResponse = await keyDone(forPacked, asPacked, { name: 'wm si packed' });

				const forU2f = await challenge('fido-u2f');
				const asU2f = { credential: u2f, format: 'fido-u2f', attester };
				const u2fRefusals = {
					twoCertificates: await keyDone(forU2f, { ...asU2f, statement: { x5c: [attester.certificate, attester.certificate] } }),
					signedByAnotherKey: await keyDone(forU2f, { ...asU2f, attester: mismatchedSigner }),
				};
				const u2fResponse = await keyDone(forU2f, asU2f, { name: 'wm si fido-u2f' });

				// No API ages a challenge, so the row is backdated past the five minutes key-done allows.
				const expired = await challenge('expired');
				await ctx.sql('UPDATE attestation_challenge SET "createdAt" = now() - interval \'6 minutes\' WHERE id = $1', [expired.challengeId]);
				const expiredChallenge = await keyDone(expired, { credential: late, format: 'fido-u2f', attester }, { name: 'wm si late' });

				const stored = await ctx.sql('SELECT id, name, "publicKey" FROM user_security_key WHERE "userId" = $1 ORDER BY name', [user.id]);
				const me = await ctx.call('i', {}, user);
				return {
					packed: { refusals: packedRefusals, challengesLeftAfterRefusals: challengesAfterPackedRefusals, response: packedResponse },
					fidoU2f: { refusals: u2fRefusals, response: u2fResponse },
					expiredChallenge,
					challengesLeft: await challengesLeft(),
					keys: stored.map(({ publicKey, ...row }) => ({ ...row, publicKeyIsTheCredentialPoint: publicKey === byId.get(row.id)?.publicKey.toString('hex') })),
					me: me.status === 200
						? { twoFactorEnabled: me.body.twoFactorEnabled, securityKeys: me.body.securityKeys, securityKeysList: [...me.body.securityKeysList ?? []].sort((a, b) => a.name.localeCompare(b.name)) }
						: outcome(me, ctx),
				};
			},
		}, {
			name: 'signin with security keys registered by packed and fido-u2f attestations',
			run: async () => {
				const { user, packed, u2f } = keys;
				assert.ok(user, 'the key-done scenario creates the user');
				const unregistered = credential('wm-signin-unregistered');
				ctx.alias(unregistered.id.toString('hex'), 'si:key/unregistered');
				const { username, password } = user;
				let challenges = 0;
				/** A signin with the password and no code, from a fresh address; the challenge it returns is aliased. */
				const challenged = async () => {
					const response = await ctx.call('signin', { username, password }, null, { headers: forwardedFor(freshAddress()) });
					if (response.status === 200) {
						const label = `si:signin-challenge/${++challenges}`;
						ctx.alias(response.body.challengeId, label);
						ctx.alias(response.body.challenge, `${label}:value`);
					}
					return response;
				};
				// Signin removes a challenge before it checks the assertion, so each attempt asks for a new one.
				const withKey = async (options, { prepare, password: sent = password } = {}) => {
					const response = await challenged();
					if (response.status !== 200) return { challenge: outcome(response, ctx) };
					const { challenge, challengeId } = response.body;
					await prepare?.(challengeId);
					return signin(ctx, user, { username, password: sent, challengeId, ...assertion({ rpId, origin: ctx.f.base, challenge, ...options }) });
				};
				const backdate = challengeId => ctx.sql('UPDATE attestation_challenge SET "createdAt" = now() - interval \'6 minutes\' WHERE id = $1', [challengeId]);

				const first = await challenged();
				const challenge = first.status === 200
					? { status: first.status, securityKeys: first.body.securityKeys.map(key => key.id).sort((a, b) => (ctx.o.aliases.get(a) ?? a).localeCompare(ctx.o.aliases.get(b) ?? b)) }
					: outcome(first, ctx);
				return {
					challenge,
					packed: await withKey({ credential: packed }),
					fidoU2f: await withKey({ credential: u2f }),
					refusals: {
						wrongPasswordWithKey: await withKey({ credential: u2f }, { password: 'wrong' }),
						unknownChallenge: await signin(ctx, user, { username, password, challengeId: 'wmsinochallenge', ...assertion({ rpId, origin: ctx.f.base, challenge: 'wm-si-unknown-challenge', credential: u2f }) }),
						expiredChallenge: await withKey({ credential: u2f }, { prepare: backdate }),
						unregisteredKey: await withKey({ credential: unregistered }),
						signedByAnotherKey: await withKey({ credential: { ...u2f, privateKey: unregistered.privateKey } }),
						otherOrigin: await withKey({ credential: u2f, origin: 'http://127.0.0.1:1' }),
						createType: await withKey({ credential: u2f, type: 'webauthn.create' }),
					},
					challengesLeft: await count(ctx, 'attestation_challenge WHERE "userId" = $1 AND NOT "registrationChallenge"', [user.id]),
				};
			},
		}, {
			name: 'signin takes a security key registered by the same user',
			run: async () => {
				const register = async (name, seed) => {
					const owner = await ctx.signup(name);
					await enableTotp(ctx, owner);
					const { challengeId, challenge } = await ctx.tools.call('i/2fa/register-key', { password: owner.password }, owner);
					ctx.alias(challengeId, `si:key-challenge/${name}`);
					ctx.alias(challenge, `si:key-challenge/${name}:value`);
					const key = credential(seed);
					ctx.alias(key.id.toString('hex'), `si:key/${name}`);
					await ctx.tools.call('i/2fa/key-done', { password: owner.password, name: 'wm si owner', challengeId, ...registration({ rpId, origin: ctx.f.base, challenge, credential: key }) }, owner);
					return { user: owner, key };
				};
				const first = await register('sikeyfirst', 'wm-signin-first');
				const second = await register('sikeysecond', 'wm-signin-second');
				const { username, password } = first.user;
				let challenges = 0;
				const withKey = async (key, sent) => {
					const response = await ctx.call('signin', { username, password: sent }, null, { headers: forwardedFor(freshAddress()) });
					if (response.status !== 200) return { challenge: outcome(response, ctx) };
					const { challenge, challengeId } = response.body;
					const label = `si:owner-challenge/${++challenges}`;
					ctx.alias(challengeId, label);
					ctx.alias(challenge, `${label}:value`);
					return signin(ctx, first.user, { username, password: sent, challengeId, ...assertion({ rpId, origin: ctx.f.base, challenge, credential: key }) });
				};
				const attempts = async sent => ({
					ownKey: await withKey(first.key, sent),
					otherKey: await withKey(second.key, sent),
					unregisteredKey: await withKey(credential('wm-signin-owner-unregistered'), sent),
				});
				const secondFactor = await attempts(password);
				await ctx.tools.call('i/2fa/password-less', { value: true }, first.user);
				const passwordLess = await attempts('wrong');
				for (const { otherKey, unregisteredKey } of [secondFactor, passwordLess]) assert.deepEqual(otherKey, unregisteredKey);
				return { secondFactor, passwordLess };
			},
		}, {
			name: 'request-reset-password rate limit per IPv4 address and per IPv6 /64',
			run: async () => {
				// An unknown username: the request is answered without a mail or a database write.
				const request = address => ctx.call('request-reset-password', { username: 'wmsinobody', email: 'wm-signin-nobody@example.invalid' }, null, { headers: forwardedFor(address) });
				const sequence = async calls => {
					const results = [];
					for (const [from, address] of calls) results.push({ from, ...outcome(await request(address), ctx) });
					return results;
				};
				// The other address (or /64) is used once, before the first one has made its third request.
				const address = ['one address', freshAddress()];
				const neighbour = ['the next address', freshAddress()];
				const ipv6 = ['2001:db8:42:1::1', '2001:db8:42:2::1', '2001:db8:42:1::2', '2001:db8:42:1:ffff:ffff:ffff:ffff', '2001:db8:42:1::3'];
				return {
					ipv4: await sequence([address, neighbour, address, address, address]),
					ipv6: await sequence(ipv6.map(value => [value, value])),
				};
			},
		}, {
			name: 'notes/reactions/delete rate limit per user within three seconds',
			run: async () => {
				const author = await ctx.signup('sireactauthor');
				const reactor = await ctx.signup('sireactor');
				const note = await ctx.tools.post('wm:si:react/note', author, { text: 'signin domain reaction target', visibility: 'home', localOnly: true });
				const react = () => ctx.tools.call('notes/reactions/create', { noteId: note.id, reaction: '👍' }, reactor);
				const unreact = async () => outcome(await ctx.call('notes/reactions/delete', { noteId: note.id }, reactor), ctx);
				const reactions = () => count(ctx, 'note_reaction WHERE "noteId" = $1', [note.id]);
				await react();
				const firstSent = Date.now();
				const first = await unreact();
				await react();
				const second = await unreact();
				const secondAnswered = Date.now();
				assert.ok(second.status === 429 || secondAnswered - firstSent < 3000, 'the second notes/reactions/delete came too late to show the three-second window');
				const reactionsAfterSecond = await reactions();
				// Three seconds after the second call too, whether or not a refused call counts in the window.
				await delay(Math.max(0, secondAnswered + 3200 - Date.now()));
				const third = await unreact();
				return { first, second, reactionsAfterSecond, third, reactionsAfterThird: await reactions() };
			},
		}];
	},
};
