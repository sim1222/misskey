import { jest } from '@jest/globals';
import { OAuth2 } from 'oauth';
import { GithubServerService } from '@/server/api/integration/GithubServerService.js';

it.each(['', 'igi=test'])('forwards the OAuth token during GitHub callback (cookie=%s)', async cookie => {
	const exchange = jest.spyOn(OAuth2.prototype, 'getOAuthAccessToken').mockImplementation((_code, _options, callback) => {
		callback(null, 'fixture', '', {});
	});
	const getJson = jest.fn(async () => ({}));
	const service = Object.assign(Object.create(GithubServerService.prototype), {
		metaService: { fetch: async () => ({ enableGithubIntegration: true, githubClientId: 'test', githubClientSecret: 'test' }) },
		redisClient: { get: (_key: string, cb: Function) => cb(null, '{"state":"test","redirect_uri":"https://example.test"}') },
		httpRequestService: { getJson },
	});
	const ctx = {
		request: {},
		path: '/gh/cb', method: 'GET', headers: { cookie }, cookies: { get: () => 'session' },
		query: { code: 'fixture', state: 'test' }, throw: jest.fn(),
	};
	try {
		await service.create().routes()(ctx, async () => {});
		expect(getJson).toHaveBeenCalledWith('https://api.github.com/user', expect.any(String), 10000, { Authorization: 'bearer fixture' });
		expect(ctx.throw).toHaveBeenCalledWith(400, 'invalid session');
	} finally {
		exchange.mockRestore();
	}
});
