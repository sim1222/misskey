import crypto from 'node:crypto';
import { jest } from '@jest/globals';
import bcrypt from 'bcryptjs';
import { SignupApiService } from '@/server/api/SignupApiService.js';
import UpdateEmail from '@/server/api/endpoints/i/update-email.js';
import RequestResetPassword from '@/server/api/endpoints/request-reset-password.js';
import Invite from '@/server/api/endpoints/admin/invite.js';
import ResetPassword from '@/server/api/endpoints/admin/reset-password.js';
import type { CacheableLocalUser } from '@/models/entities/User.js';

const config = { url: 'https://example.invalid' } as never;
const idService = { genId: () => 'row' } as never;
const user = { id: 'user' } as CacheableLocalUser;
const users = { findOneBy: async () => user } as never;
const email = 'user@example.invalid';

function mailbox() {
	const sendEmail = jest.fn();
	const service = { validateEmailForAccount: async () => true, sendEmail } as never;
	return { service, sendEmail };
}

describe('Account codes', () => {
	it('mails the code saved for pending signup', async () => {
		const insert = jest.fn<(pending: { code: string }) => Promise<void>>();
		const mail = mailbox();
		const signup = new SignupApiService(
			config, users, {} as never, { insert } as never, {} as never, {} as never, idService,
			{ fetch: async () => ({ emailRequiredForSignup: true }) } as never,
			{} as never, {} as never, {} as never, mail.service,
		);
		const ctx = { request: { body: { username: 'user', password: 'test', emailAddress: email } }, status: 0 };
		await signup.signup(ctx as never);
		expect(ctx.status).toBe(204);
		const { code } = insert.mock.calls[0][0];
		expect(code).toMatch(/^[a-z0-9]{16}$/);
		expect(mail.sendEmail).toHaveBeenCalledWith(email, 'Signup', expect.any(String), expect.stringContaining(`/signup-complete/${code}`));
	});

	it('mails the verification code stored on the profile', async () => {
		const mail = mailbox();
		const update = jest.fn<(id: string, profile: { emailVerifyCode: string | null }) => Promise<void>>();
		const profiles = { findOneByOrFail: async () => ({ password: bcrypt.hashSync('test', 4) }), update };
		const endpoint = new UpdateEmail(
			config, users, profiles as never, { pack: async () => user } as never,
			mail.service, { publishMainStream: jest.fn() } as never,
		);
		expect(await endpoint.exec({ password: 'test', email }, user, null)).toEqual(user);
		const { emailVerifyCode } = update.mock.calls[1][1];
		expect(emailVerifyCode).toMatch(/^[a-z0-9]{16}$/);
		expect(mail.sendEmail).toHaveBeenCalledWith(email, 'Email verification', expect.any(String), expect.stringContaining(`/verify-email/${emailVerifyCode}`));
	});

	it('mails the stored reset token for a verified address', async () => {
		const insert = jest.fn<(request: { token: string }) => Promise<void>>();
		const mail = mailbox();
		const profiles = { findOneByOrFail: async () => ({ userId: user.id, email, emailVerified: true }) };
		const endpoint = new RequestResetPassword(config, users, profiles as never, { insert } as never, idService, mail.service);
		expect(await endpoint.exec({ username: 'user', email }, null, null)).toBeUndefined();
		const { token } = insert.mock.calls[0][0];
		expect(token).toMatch(/^[a-z0-9]{64}$/);
		expect(mail.sendEmail).toHaveBeenCalledWith(email, 'Password reset requested', expect.any(String), expect.stringContaining(`/reset-password/${token}`));
	});

	it('returns the stored invitation code without ambiguous characters', async () => {
		const insert = jest.fn();
		const endpoint = new Invite({ insert } as never, idService);
		const { code } = await endpoint.exec({}, user, null);
		expect(code).toMatch(/^[2-9A-HJ-NP-Z]{8}$/);
		expect(insert).toHaveBeenCalledWith(expect.objectContaining({ code }));
	});

	it('maps the 32 possible invitation indices to the original alphabet', async () => {
		const source: { randomInt(max: number): number } = crypto;
		let index = 0;
		const draw = jest.spyOn(source, 'randomInt').mockImplementation(() => index++);
		try {
			const endpoint = new Invite({ insert: jest.fn() } as never, idService);
			const codes = [];
			for (let i = 0; i < 4; i++) {
				codes.push((await endpoint.exec({}, user, null)).code);
			}
			expect(codes.join('')).toBe('23456789ABCDEFGHJKLMNPQRSTUVWXYZ');
			expect(draw.mock.calls).toEqual(Array(32).fill([32]));
		} finally {
			draw.mockRestore();
		}
	});

	it('stores a hash of the temporary password returned to the admin', async () => {
		const update = jest.fn<(where: { userId: string }, profile: { password: string }) => Promise<void>>();
		const endpoint = new ResetPassword(users, { update } as never);
		const { password } = await endpoint.exec({ userId: user.id }, user, null);
		expect(password).toMatch(/^[a-zA-Z0-9]{8}$/);
		expect(bcrypt.compareSync(password, update.mock.calls[0][1].password)).toBe(true);
	});
});
