import bcrypt from 'bcryptjs';
import { jest } from '@jest/globals';
import { SigninApiService } from '@/server/api/SigninApiService.js';

const user = { id: 'alice', username: 'alice' };
const keys = [
	{ id: 'aa01', userId: 'alice', publicKey: '01' },
	{ id: 'bb02', userId: 'bob', publicKey: '02' },
];

/** Signs in as alice with the key `credentialId` (hex) and an assertion that verifies. */
async function signinWithKey(credentialId: string, { password, usePasswordLessLogin }: { password: string; usePasswordLessLogin: boolean }) {
	const signin = jest.fn();
	const service = Object.assign(Object.create(SigninApiService.prototype), {
		config: { url: 'https://example.test' },
		usersRepository: { findOneBy: async () => user },
		userProfilesRepository: { findOneByOrFail: async () => ({ password: await bcrypt.hash('fixture', 4), twoFactorEnabled: true, usePasswordLessLogin }) },
		attestationChallengesRepository: { findOneBy: async () => ({ createdAt: new Date(), challenge: 'hash' }), delete: async () => {} },
		userSecurityKeysRepository: {
			findOneBy: async (where: Record<string, string>) => keys.find(key => Object.entries(where).every(([name, value]) => key[name as keyof typeof key] === value)) ?? null,
		},
		twoFactorAuthenticationService: { hash: () => Buffer.from('hash'), verifySignin: () => true },
		rateLimiterService: { limit: async () => {} },
		idService: { genId: () => '2' },
		signinsRepository: { insert: async () => {} },
		signinService: { signin },
	});
	const ctx = {
		set() {}, ip: '127.0.0.1', headers: {}, status: 200, body: undefined as unknown,
		request: {
			body: {
				username: 'alice', password, challengeId: '1', credentialId: Buffer.from(credentialId, 'hex').toString('base64url'),
				clientDataJSON: Buffer.from('{"challenge":"value"}').toString('hex'), authenticatorData: '', signature: '',
			},
		},
	};
	await service.signin(ctx);
	return { signedInAs: signin.mock.calls.map(([, account]) => account), status: ctx.status, body: ctx.body };
}

describe.each([
	['second factor', { password: 'fixture', usePasswordLessLogin: false }],
	['password-less', { password: 'wrong', usePasswordLessLogin: true }],
])('sign-in with a security key (%s)', (_label, options) => {
	it('takes a key of the user', async () => {
		expect((await signinWithKey('aa01', options)).signedInAs).toEqual([user]);
	});

	it('refuses other keys', async () => {
		const other = await signinWithKey('bb02', options);
		expect(other.signedInAs).toEqual([]);
		expect(other.status).toBe(403);
		expect(other).toEqual(await signinWithKey('cc03', options));
	});
});
