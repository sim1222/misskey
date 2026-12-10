import assert from 'node:assert/strict';

/**
 * Signup when an email address is required: the pending user, the mail with
 * its link and signup-pending; the same with closed registration (invitation
 * codes); and email-address/available with and without active validation.
 * Every user is prefixed with "su" and every address with "wm-signup".
 * Addresses are .invalid, dotless or on a listed disposable domain. The
 * fixture has no DNS, so the MX lookup of active validation is not observed:
 * with it on, only addresses rejected before that lookup (format, disposable)
 * are checked. Each scenario waits for the mails it causes and deletes its
 * pending rows and invitation at the end.
 */

// Unauthenticated calls each get their own X-Forwarded-For address in 198.18.43.0/24
// (koa trusts the header; the account domain uses 198.18.41.0/24).
let lastAddress = 0;
const freshAddress = () => {
	assert.ok(lastAddress < 254, 'signup domain ran out of forwarded addresses');
	return { 'x-forwarded-for': `198.18.43.${++lastAddress}` };
};

const outcome = ({ status, body }, ctx) => ({ status, body: ctx.errorBody(body) });
const count = async (ctx, text, params) => (await ctx.sql(`SELECT count(*)::int AS n FROM ${text}`, params))[0].n;
const bcryptHash = '^\\$2[aby]\\$';

/** The mail sent to `address` (signup does not await the send), without its HTML part. */
async function mailTo(ctx, address, link) {
	const message = await ctx.eventually(() => {
		const found = ctx.smtp.messages.find(message => message.envelope.to.includes(address));
		assert.ok(found, `no mail to ${address} yet`);
		return found;
	}, `mail to ${address}`);
	const { envelope, subject, from, to, text, html } = message.normalized;
	return { envelope, subject, from, to, text, htmlContainsLink: html?.includes(link) ?? false };
}

/**
 * POST /api/signup with an address: the response, the pending row it left (if
 * any; its id and code are aliased) and, after a 204, the mail with the link.
 * Returns the code for signup-pending and the observation.
 */
async function signupWithAddress(ctx, username, emailAddress, extra = {}) {
	const response = await ctx.call('signup', { username, password: ctx.password, emailAddress, ...extra }, null, { headers: freshAddress() });
	const rows = await ctx.sql('SELECT id, username, email, code, password ~ $2 AS "passwordIsBcrypt" FROM user_pending WHERE username = $1 ORDER BY id', [username, bcryptHash]);
	for (const row of rows) {
		ctx.alias(row.id, `su:pending:${username}`);
		ctx.alias(row.code, `su:pending:${username}:code`);
	}
	const code = rows[0]?.code ?? null;
	const mail = response.status === 204 ? await mailTo(ctx, emailAddress, `${ctx.f.base}/signup-complete/${code}`) : null;
	return {
		code,
		observed: {
			response: outcome(response, ctx),
			pending: rows.map(({ code: value, ...row }) => ({ ...row, codeShape: /^[a-z0-9]{16}$/.test(value) })),
			mail,
		},
	};
}

const signupWithoutAddress = (ctx, params) => ctx.call('signup', { password: ctx.password, ...params }, null, { headers: freshAddress() });
const pendingUsers = async (ctx, names) => (await ctx.sql('SELECT username FROM user_pending WHERE username = ANY($1) ORDER BY username', [names])).map(row => row.username);

export default {
	name: 'signup',
	scenarios(ctx) {
		return [{
			name: 'signup with a required email address leaves a pending user until signup-pending',
			run: async () => {
				const usedAddress = 'wm-signup-used@example.invalid';
				const okAddress = 'wm-signup-ok@example.invalid';
				const names = ['wmsumissing', 'wmsunull', 'wmsunumber', 'wmsuok', 'wmsuformat', 'wmsuused', 'wmsuformatact'];
				// Created before signups require an address. The address is set directly; account covers verification through the API.
				const holder = await ctx.signup('suholder');
				await ctx.sql('UPDATE user_profile SET email = $1, "emailVerified" = true WHERE "userId" = $2', [usedAddress, holder.id]);
				const complete = code => ctx.call('signup-pending', { code }, null, { headers: freshAddress() });
				try {
					return await ctx.withMeta({ ...ctx.smtpMeta, emailRequiredForSignup: true }, async () => {
						const withoutAddress = {
							missing: outcome(await signupWithoutAddress(ctx, { username: 'wmsumissing' }), ctx),
							explicitNull: outcome(await signupWithoutAddress(ctx, { username: 'wmsunull', emailAddress: null }), ctx),
							number: outcome(await signupWithoutAddress(ctx, { username: 'wmsunumber', emailAddress: 123 }), ctx),
						};
						const ok = await signupWithAddress(ctx, 'wmsuok', okAddress);
						// smtpMeta turns active validation off; the dotless domain is tried again with it on.
						const dotless = await signupWithAddress(ctx, 'wmsuformat', 'wm-signup-format@nodot');
						const used = await signupWithAddress(ctx, 'wmsuused', usedAddress);
						const dotlessValidated = await ctx.withMeta({ enableActiveEmailValidation: true },
							() => signupWithAddress(ctx, 'wmsuformatact', 'wm-signup-format-active@nodot'));
						const accountsBeforeSignupPending = await count(ctx, '"user" WHERE "usernameLower" = ANY($1)', [names]);

						const wrongCode = outcome(await complete('wmsuwrongcode'), ctx);
						const completed = await complete(ok.code);
						if (completed.status === 200) ctx.alias(completed.body.id, 'u:wm:suok');
						const reusedCode = outcome(await complete(ok.code), ctx);
						const completedUsed = await complete(used.code);
						if (completedUsed.status === 200) ctx.alias(completedUsed.body.id, 'u:wm:suused');
						const accounts = await ctx.sql(`SELECT u.id, u.username, p.email, p."emailVerified", p."emailVerifyCode", p.password ~ $2 AS "passwordIsBcrypt"
							FROM "user" u JOIN user_profile p ON p."userId" = u.id WHERE p.email = ANY($1) ORDER BY u.username`, [[okAddress, usedAddress], bcryptHash]);
						const signin = await ctx.call('signin', { username: 'wmsuok', password: ctx.password }, null, { headers: freshAddress() });
						return {
							withoutAddress,
							pending: { ok: ok.observed, dotlessDomain: dotless.observed, verifiedElsewhere: used.observed, dotlessDomainWithActiveValidation: dotlessValidated.observed },
							accountsBeforeSignupPending,
							signupPending: { wrongCode, completed: outcome(completed, ctx), reusedCode, verifiedElsewhere: outcome(completedUsed, ctx) },
							accounts,
							pendingLeft: await pendingUsers(ctx, names),
							signinWithThePendingPassword: outcome(signin, ctx),
						};
					});
				} finally {
					await ctx.sql('DELETE FROM user_pending WHERE username = ANY($1)', [names]);
				}
			},
		}, {
			name: 'signup with a required email address and closed registration',
			run: async () => {
				const names = ['wmsuinvnocode', 'wmsuinvwrong', 'wmsuinvnomail', 'wmsuinvited', 'wmsuinvited2'];
				let code = null;
				try {
					return await ctx.withMeta({ ...ctx.smtpMeta, emailRequiredForSignup: true, disableRegistration: true }, async () => {
						const invite = await ctx.call('admin/invite', {}, ctx.seed.users.admin);
						assert.equal(invite.status, 200, `admin/invite: ${JSON.stringify(invite.body).slice(0, 300)}`);
						code = ctx.alias(invite.body.code, 'su:invite-code');
						const tickets = () => count(ctx, 'registration_ticket WHERE code = $1', [code]);
						const rejected = {
							addressWithoutCode: (await signupWithAddress(ctx, 'wmsuinvnocode', 'wm-signup-inv-nocode@example.invalid')).observed,
							// Issued codes never contain an O.
							addressWithUnknownCode: (await signupWithAddress(ctx, 'wmsuinvwrong', 'wm-signup-inv-wrong@example.invalid', { invitationCode: 'WMSUNONE' })).observed,
							codeWithoutAddress: outcome(await signupWithoutAddress(ctx, { username: 'wmsuinvnomail', invitationCode: code }), ctx),
						};
						const ticketsAfterRejected = await tickets();
						const invited = await signupWithAddress(ctx, 'wmsuinvited', 'wm-signup-invited@example.invalid', { invitationCode: code });
						const ticketsAfterInvited = await tickets();
						const reusedCode = await signupWithAddress(ctx, 'wmsuinvited2', 'wm-signup-invited2@example.invalid', { invitationCode: code });
						return {
							rejected,
							ticketsAfterRejected,
							invited: invited.observed,
							ticketsAfterInvited,
							reusedCode: reusedCode.observed,
							pendingUsers: await pendingUsers(ctx, names),
						};
					});
				} finally {
					await ctx.sql('DELETE FROM user_pending WHERE username = ANY($1)', [names]);
					if (code) await ctx.sql('DELETE FROM registration_ticket WHERE code = $1', [code]);
				}
			},
		}, {
			name: 'email-address/available reports a reason per address and validation setting',
			run: async () => {
				const holders = [
					[await ctx.signup('suavailused'), 'wm-signup-avail-used@nodot', true],
					[await ctx.signup('suavailusedmx'), 'wm-signup-avail-used@example.invalid', true],
					[await ctx.signup('suavailunv'), 'wm-signup-avail-unverified@nodot', false],
				];
				// Addresses held by other accounts, set directly (the first scenario verifies one through signup-pending).
				for (const [user, email, verified] of holders) await ctx.sql('UPDATE user_profile SET email = $1, "emailVerified" = $2 WHERE "userId" = $3', [email, verified, user.id]);
				const addresses = {
					empty: '',
					noAt: 'wm-signup-avail',
					dotlessDomain: 'wm-signup-avail@nodot',
					disposableDomain: 'wm-signup-avail@mailinator.com',
					domainNeedingMx: 'wm-signup-avail@example.invalid',
					verifiedElsewhereDotless: 'wm-signup-avail-used@nodot',
					verifiedElsewhereDotlessOtherCase: 'WM-Signup-Avail-Used@nodot',
					verifiedElsewhereNeedingMx: 'wm-signup-avail-used@example.invalid',
					unverifiedElsewhere: 'wm-signup-avail-unverified@nodot',
				};
				// With active validation these two reach the MX lookup, which an offline fixture cannot answer.
				const needingMx = ['domainNeedingMx', 'verifiedElsewhereNeedingMx'];
				const check = async emailAddress => outcome(await ctx.call('email-address/available', { emailAddress }, null, { headers: freshAddress() }), ctx);
				const checkAll = async labels => {
					const results = {};
					for (const label of labels) results[label] = await check(addresses[label]);
					return results;
				};
				return {
					addresses,
					withActiveValidation: await ctx.withMeta({ enableActiveEmailValidation: true },
						() => checkAll(Object.keys(addresses).filter(label => !needingMx.includes(label)))),
					withoutActiveValidation: await ctx.withMeta({ enableActiveEmailValidation: false }, () => checkAll(Object.keys(addresses))),
					notAString: await check(1),
				};
			},
		}];
	},
};
