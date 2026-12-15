import { jest } from '@jest/globals';
import { AppLockService } from '@/core/AppLockService.js';

it('retries Redis errors and contention at 100ms, then releases only before expiry', async () => {
	jest.useFakeTimers({ now: 1000 });
	try {
		const attempts = [new Error('offline'), null];
		const set = jest.fn((key, value, px, ttl, nx, callback) => {
			const result = attempts.length ? attempts.shift() : 'OK';
			const error = result instanceof Error;
			if (callback) return callback(error ? result : null, result);
			return error ? Promise.reject(result) : Promise.resolve(result);
		});
		const del = jest.fn((key, callback) => callback ? callback(null, 1) : Promise.resolve(1));
		const service = new AppLockService({ setnx() {}, set, del } as any);
		const pending = service.getApLock('uri');
		for (const count of [2, 3]) {
			await jest.advanceTimersByTimeAsync(99);
			expect(set).toHaveBeenCalledTimes(count - 1);
			await jest.advanceTimersByTimeAsync(1);
			expect(set).toHaveBeenCalledTimes(count);
		}
		const expired = await pending;
		expect(set.mock.calls.map(call => call.slice(0, 5))).toEqual([31001, 31101, 31201].map(value =>
			['lock.ap-object:uri', value, 'PX', 30000, 'NX']));
		jest.setSystemTime(31201);
		await expect(expired()).resolves.toBeUndefined();
		expect(del).not.toHaveBeenCalled();
		const unlock = await service.getFetchInstanceMetadataLock('example.test', 45);
		expect(set.mock.calls[3].slice(0, 5)).toEqual(['lock.instance:example.test', 31247, 'PX', 45, 'NX']);
		jest.setSystemTime(31246);
		await expect(unlock()).resolves.toBe(1);
		expect(del.mock.calls[0][0]).toBe('lock.instance:example.test');
		jest.setSystemTime(31201);
		await service.getChartInsertLock('chart', 0);
		expect(set.mock.calls[4].slice(0, 5)).toEqual(['lock.chart-insert:chart', 36202, 'PX', 5000, 'NX']);
	} finally {
		jest.useRealTimers();
	}
});
