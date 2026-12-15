import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { jest } from '@jest/globals';
import Bull from 'bull';
import { ClientServerService } from '@/server/web/ClientServerService.js';

const blocked = [
	'POST queues/db/add', 'PATCH queues/db/42/update-data', 'PATCH queues/db/42/delay',
	'PATCH queues/db/42/priority', 'PUT queues/db/42/remove-unprocessed-children',
	'PUT queues/db/obliterate', 'PUT queues/db/empty', 'PUT queues/db/promote',
	'PUT queues/db/concurrency', 'PUT queues/db/rate-limit', 'PUT queues/db/rate-limit/release',
	'PUT queues/pause', 'PUT queues/resume', 'PUT queues/db/retry/completed',
	'POST queues/db/job-schedulers', 'PATCH queues/db/job-schedulers/id',
	'PUT queues/db/job-schedulers/id/remove', 'PUT queues/db/job-schedulers/id/run',
	'GET queues/db/42', 'GET queues/db/42/flow', 'GET queues/db/workers',
	'GET queues/db/default-job-options', 'GET queues/db/job-data-schema', 'GET queues/db/metrics',
	'GET queues/db/rate-limit', 'GET queues/has-workers', 'GET job-schedulers',
];

it.each(['admin', 'moderator'])('limits the %s dashboard to Bull Board 4 operations', async role => {
	const job = {
		getState: async () => 'failed', toJSON: () => ({ id: '42' }),
		retry: jest.fn(), remove: jest.fn(), promote: jest.fn(),
	};
	const queue = Object.assign(Object.create(Bull.prototype), {
		name: 'db', isPaused: async () => false, getRepeatableCount: async () => 0, getRepeatableJobs: async () => [],
		getJob: jest.fn(async () => job), getJobLogs: async () => ({ logs: ['log'] }),
		getJobCounts: async () => ({ failed: 1 }), getJobs: jest.fn(async (_states: string[]) => [job]),
		pause: jest.fn(), resume: jest.fn(), clean: jest.fn(), add: jest.fn(), obliterate: jest.fn(),
	});
	Object.defineProperty(queue, 'client', { value: { info: async () => 'redis_version:7.4.12\r\n' } });
	const service = Object.assign(Object.create(ClientServerService.prototype), {
		config: { version: 'fixture' },
		usersRepository: { findOneBy: async ({ token }: { token: string }) => ({ isAdmin: token === 'admin', isModerator: token === 'moderator' }) },
		systemQueue: queue, endedPollNotificationQueue: queue, deliverQueue: queue, inboxQueue: queue,
		dbQueue: queue, objectStorageQueue: queue, webhookDeliverQueue: queue,
	});
	const server = service.createApp().listen(0, '127.0.0.1');
	try {
		await once(server, 'listening');
		const { port } = server.address() as AddressInfo;
		const request = async (operation: string, expected: number, token = role) => {
			const [method, path] = operation.split(' ');
			const response = await fetch('http://127.0.0.1:' + port + '/queue/api/' + path, {
				method, headers: token ? { cookie: 'token=' + token } : {},
			});
			const body = await response.text();
			expect([operation, response.status]).toEqual([operation, expected]);
			return body;
		};
		await request('POST queues/db/add', 401, '');
		await request('POST queues/db/add', 403, 'user');
		await request('PUT queues/db/pause', 401, '');
		await request('PUT queues/db/pause', 403, 'user');
		for (const operation of blocked) await request(operation, 403);
		for (const fn of [queue.add, queue.obliterate, queue.pause, queue.resume, queue.getJob, queue.getJobs]) expect(fn).not.toHaveBeenCalled();

		await request('GET redis/stats', 200);
		await request('GET queues', 200);
		await request('HEAD queues', 200);
		expect(await request('GET queues/db/42/logs', 200)).toBe('["log"]');
		await request('PUT queues/db/pause', 200);
		await request('PUT queues/db/resume', 200);
		await request('PUT queues/db/clean/failed', 200);
		expect(queue.pause).toHaveBeenCalledTimes(1);
		expect(queue.resume).toHaveBeenCalledTimes(1);
		expect(queue.clean).toHaveBeenCalledWith(5000, 'failed');
		for (const action of ['retry', 'clean', 'promote']) await request('PUT queues/db/42/' + action, 204);
		expect(job.remove).toHaveBeenCalledTimes(1);
		expect(job.promote).toHaveBeenCalledTimes(1);
		expect(job.retry).toHaveBeenCalledTimes(1);
		queue.getJobs.mockClear();
		expect(await request('PUT queues/db/retry', 200)).toBe('{}');
		await request('PUT queues/db/retry/failed', 200);
		await request('PUT queues/unknown/retry', 404);
		expect(queue.getJobs.mock.calls.map(([states]) => states)).toEqual([['failed'], ['failed']]);
		expect(job.retry).toHaveBeenCalledTimes(3);
	} finally {
		server.close();
	}
});
