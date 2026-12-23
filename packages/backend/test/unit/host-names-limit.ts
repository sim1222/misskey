import { UtilityService } from '@/core/UtilityService.js';
import type { Config } from '@/config.js';

const service = new UtilityService({ url: 'https://local.test', host: 'local.test' } as Config);

describe('A host that is longer than a host can be', () => {
	it('is not converted to its ASCII form', () => {
		const host = Array.from({ length: 100000 }, (_, i) => String.fromCharCode(0x4e00 + i % 20000)).join('');
		for (const long of ['É'.repeat(254), host]) {
			const start = performance.now();
			expect(service.toPuny(long)).toBe(long.toLowerCase());
			expect(service.toPunyNullable(long)).toBe(long.toLowerCase());
			expect(service.isSelfHost(long)).toBe(false);
			expect(performance.now() - start).toBeLessThan(500);
		}
	});
});
