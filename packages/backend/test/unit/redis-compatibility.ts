import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { loadConfig } from '@/config.js';
import { createRedisConnection } from '@/redis.js';
import Limiter from 'ratelimiter';

it('retains RESP2 and the application prefix across callbacks, transactions, pub/sub and rate limits', async () => {
	const config = loadConfig();
	const prefix = randomUUID();
	const client = createRedisConnection({ ...config, redis: { ...config.redis, prefix } });
	const subscriber = client.duplicate();
	const raw = client.duplicate({ keyPrefix: '' });
	try {
		expect(await client.call('CLIENT', 'INFO')).toContain('resp=2');
		expect(await client.set('state', 'oauth', 'PX', 30000)).toBe('OK');
		expect(await raw.get(prefix + ':state')).toBe('oauth');
		expect(await new Promise((resolve, reject) => client.get('state', (err, value) => err ? reject(err) : resolve(value)))).toBe('oauth');
		expect(await client.multi().get('state').del('state').exec()).toEqual([[null, 'oauth'], [null, 1]]);
		await subscriber.subscribe(prefix);
		const received = once(subscriber, 'message');
		await client.publish(prefix, 'event');
		expect(await received).toEqual([prefix, 'event']);
		const limiter = new Limiter({ id: prefix, duration: 30000, max: 1, db: client });
		const remaining = () => new Promise((resolve, reject) => limiter.get((err, info) => err ? reject(err) : resolve(info.remaining)));
		expect(await remaining()).toBe(1);
		expect(await remaining()).toBe(0);
		expect(await client.pttl('limit:' + prefix)).toBeGreaterThan(0);
	} finally {
		try {
			await client.del('state', 'limit:' + prefix);
		} finally {
			await Promise.all([client.quit(), subscriber.quit(), raw.quit()]);
		}
	}
});
