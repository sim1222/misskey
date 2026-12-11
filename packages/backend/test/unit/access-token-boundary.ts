import { jest } from '@jest/globals';
import endpoints from '@/server/api/endpoints.js';
import { ApiCallService } from '@/server/api/ApiCallService.js';
import type { IEndpoint } from '@/server/api/endpoints.js';
import type { AccessToken } from '@/models/entities/AccessToken.js';

const admin = { id: 'admin', isAdmin: true, isModerator: true, isSuspended: false };

const endpointNamed = (name: string): IEndpoint => {
	const endpoint = endpoints.find(ep => ep.name === name);
	if (endpoint == null) throw new Error(`Endpoint ${name} is not registered`);
	return endpoint;
};

/** Invokes one endpoint the way the API server does, with the given token kind as the caller. */
async function call(endpoint: IEndpoint, token: AccessToken | null) {
	const exec = jest.fn(async () => ({ invoked: true }));
	const service = new ApiCallService(
		{ createQueryBuilder: () => ({}) } as never,
		{ fetch: async () => ({ enableIpLogging: false }) } as never,
		{ authenticate: async () => [admin, token] } as never,
		{} as never,
		{ logger: { error: () => {}, warn: () => {} } } as never,
	);
	const ctx = {
		method: 'POST',
		ip: '127.0.0.1',
		request: { body: { i: 'token' } },
		is: () => false,
		set: () => {},
		status: undefined as number | undefined,
		body: undefined as unknown,
	};
	try {
		await service.handleRequest(endpoint, exec, ctx as never);
	} finally {
		service.onApplicationShutdown();
	}
	return { status: ctx.status, body: ctx.body as any, exec };
}

/**
 * Access tokens come in two kinds: a native token speaks for its owner, while an
 * application token speaks only within what the application was granted. Instance
 * and moderation data therefore stay out of reach of application tokens.
 */
describe('Access token kinds and permissions', () => {
	it('keeps every admin and moderator endpoint out of reach of application tokens', () => {
		const privileged = endpoints.filter(ep => ep.meta.requireAdmin || ep.meta.requireModerator);
		expect(privileged.length).toBeGreaterThan(0);
		expect(privileged.filter(ep => ep.meta.secure !== true).map(ep => ep.name)).toEqual([]);
	});

	it('refuses an application token without permissions', async () => {
		const result = await call(endpointNamed('admin/meta'), { id: 'app', permission: [] } as AccessToken);
		expect(result.status).toBe(400);
		expect(result.body.error.code).toBe('ACCESS_DENIED');
		expect(result.exec).not.toHaveBeenCalled();
	});

	it('serves the same endpoint to a native token', async () => {
		const result = await call(endpointNamed('admin/meta'), null);
		expect(result.status).toBeUndefined();
		expect(result.body).toEqual({ invoked: true });
		expect(result.exec).toHaveBeenCalledWith({ i: 'token' }, admin, null, undefined, '127.0.0.1', undefined);
	});
});
