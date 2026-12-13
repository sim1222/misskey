import { Inject, Injectable } from '@nestjs/common';
import Redis from 'ioredis';
import { DI } from '@/di-symbols.js';

/**
 * Retry delay (ms) for lock acquisition
 */
const retryDelay = 100;

@Injectable()
export class AppLockService {
	constructor(
		@Inject(DI.redis)
		private redisClient: Redis.Redis,
	) {}

	private async lock(name: string, timeout: number): Promise<() => Promise<number | undefined>> {
		const key = `lock.${name}`;
		const ttl = timeout || 5000;
		for (;;) {
			const expires = Date.now() + ttl + 1;
			const acquired = await this.redisClient.set(key, expires, 'PX', ttl, 'NX').catch(() => null);
			if (acquired) {
				return async () => {
					if (expires > Date.now()) return this.redisClient.del(key);
					return undefined;
				};
			}
			await new Promise<void>(resolve => setTimeout(resolve, retryDelay));
		}
	}

	/**
	 * Get AP Object lock
	 * @param uri AP object ID
	 * @param timeout Lock timeout (ms), The timeout releases previous lock.
	 * @returns Unlock function
	 */
	public getApLock(uri: string, timeout = 30 * 1000): Promise<() => Promise<number | undefined>> {
		return this.lock(`ap-object:${uri}`, timeout);
	}

	public getFetchInstanceMetadataLock(host: string, timeout = 30 * 1000): Promise<() => Promise<number | undefined>> {
		return this.lock(`instance:${host}`, timeout);
	}

	public getChartInsertLock(lockKey: string, timeout = 30 * 1000): Promise<() => Promise<number | undefined>> {
		return this.lock(`chart-insert:${lockKey}`, timeout);
	}
}
