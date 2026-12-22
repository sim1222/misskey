import { setTimeout as sleep } from 'node:timers/promises';
import { LongTaskLimit, LongTaskLimitError } from '@/queue/LongTaskLimit.js';

describe('A limit of long tasks', () => {
	const untilStopped = (signal: AbortSignal) => new Promise<never>((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
	const take = async (signal: AbortSignal, ms: number) => { await sleep(ms); signal.throwIfAborted(); return ms; };

	it('stops a task that becomes long while the allowed number of long ones is running', async () => {
		const limit = new LongTaskLimit(2, 20);
		const end = Promise.withResolvers<string>();
		const long = [limit.run(() => end.promise), limit.run(() => end.promise)];
		await expect(limit.run(untilStopped)).rejects.toThrow(new LongTaskLimitError(2));
		end.resolve('done');
		expect(await Promise.all(long)).toEqual(['done', 'done']);
		expect(await limit.run(signal => take(signal, 50))).toBe(50);
	});
	it('does not count short tasks', async () => {
		const limit = new LongTaskLimit(1, 1000);
		expect(await Promise.all(Array.from({ length: 5 }, () => limit.run(signal => take(signal, 5))))).toEqual([5, 5, 5, 5, 5]);
	});
	it('makes room when a long task fails', async () => {
		const limit = new LongTaskLimit(1, 10);
		await expect(limit.run(async () => { await sleep(50); throw new Error('failed'); })).rejects.toThrow('failed');
		expect(await limit.run(signal => take(signal, 50))).toBe(50);
	});
});
