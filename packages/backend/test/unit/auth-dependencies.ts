import { jest } from '@jest/globals';
import bcrypt from 'bcryptjs';
import Register from '@/server/api/endpoints/i/2fa/register.js';
import Done from '@/server/api/endpoints/i/2fa/done.js';
import { SigninApiService } from '@/server/api/SigninApiService.js';

const password = '$2a$04$eUVbRBueSe0y5Tn9hpeGAeHevvCxB4EHzac/1h6CO9FOTy/fLm1Zi';
const user = { id: '1', username: 'alice' } as any;
const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const profiles = {
	findOneByOrFail: async () => ({ password, twoFactorEnabled: true, twoFactorSecret: secret, twoFactorTempSecret: secret }),
	update: jest.fn(),
} as any;

it('verifies stored bcrypt hashes and round trips newly generated hashes', async () => {
	const generated = await bcrypt.hash('fixture', 4);
	expect(generated.startsWith('$2a$')).toBe(true);
	expect(password.startsWith('$2a$')).toBe(true);
	expect(await bcrypt.compare('猫🔑', '$2a$04$WweB9tnxMWK6roeCDYPQdORIbtfOKWo/ivSIz0igZY4/CNlVCc37K')).toBe(true);
	for (const hash of [password, generated]) {
		expect(await bcrypt.compare('fixture', hash)).toBe(true);
		expect(await bcrypt.compare('wrong', hash)).toBe(false);
	}
});

it('enrolls an unpadded 32-byte secret with the existing authenticator URI', async () => {
	const issuer = 'example.test:3000';
	const endpoint = new Register({ host: issuer } as any, profiles);
	const response = await endpoint.exec({ password: 'fixture' }, user, null) as any;
	expect(response.secret).toMatch(/^[A-Z2-7]{52}$/);
	expect(profiles.update).toHaveBeenCalledWith(user.id, { twoFactorTempSecret: response.secret });
	expect(response.url).toBe('otpauth://totp/alice?secret=' + response.secret + '&issuer=example.test%3A3000');
	expect(response).toMatchObject({ issuer, label: 'alice', qr: expect.stringMatching(/^data:image\/png;base64,/) });
});

describe('SHA-1 TOTP with the RFC 6238 test secret', () => {
	beforeEach(() => { jest.useFakeTimers({ now: 600000, doNotFake: ['nextTick', 'setImmediate', 'setTimeout'] }); });
	afterEach(() => { jest.useRealTimers(); });

	it('enrollment accepts only the current 30-second step, ignoring whitespace', async () => {
		const update = jest.fn();
		const done = new Done({ findOneByOrFail: async () => ({ twoFactorTempSecret: secret }), update } as any);
		await expect(done.exec({ token: '328 281' }, user, null)).resolves.toBeUndefined();
		for (const token of ['578337', '191635', '32828']) {
			await expect(done.exec({ token }, user, null)).rejects.toThrow('not verified');
		}
		expect(update).toHaveBeenCalledTimes(1);
		expect(update).toHaveBeenCalledWith(user.id, { twoFactorEnabled: true, twoFactorSecret: secret });
		jest.setSystemTime(599999);
		await expect(done.exec({ token: '578337' }, user, null)).resolves.toBeUndefined();
	});

	it.each([
		['447589', false], ['903435', true], ['578337', true], ['328281', true],
		['191635', true], ['184416', true], ['574561', false], ['invalid', false],
		['328281', false, null], ['328281', false, 'bad-key'],
	] as const)('sign-in permits two adjacent steps on either side (%s)', async (token, valid, stored = secret) => {
		const signin = jest.fn();
		const service = Object.assign(Object.create(SigninApiService.prototype), {
			config: { url: 'https://example.test' }, usersRepository: { findOneBy: async () => user },
			userProfilesRepository: { findOneByOrFail: async () => ({ password, twoFactorEnabled: true, twoFactorSecret: stored }) },
			rateLimiterService: { limit: async () => {} },
			idService: { genId: () => '2' }, signinsRepository: { insert: async () => {} }, signinService: { signin },
		});
		const ctx = { set() {}, ip: '127.0.0.1', request: { body: { username: 'alice', password: 'fixture', token } } };
		await service.signin(ctx);
		expect(signin).toHaveBeenCalledTimes(valid ? 1 : 0);
		if (!valid) expect(ctx).toMatchObject({ status: 403 });
	});
});
