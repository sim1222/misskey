import { UtilityService } from '@/core/UtilityService.js';
import type { Config } from '@/config.js';

const service = new UtilityService({ url: 'https://日本語.test', host: '日本語.test' } as Config);
const selfHost = 'xn--wgv71a119e.test';

describe('The ASCII form of a host', () => {
	it.each([
		['Remote.Example', 'remote.example'],
		['BÜCHER.example', 'xn--bcher-kva.example'],
		['日本語.jp', 'xn--wgv71a119e.jp'],
		['日本語。jp', 'xn--wgv71a119e.jp'],
		['xn--wgv71a119e.jp', 'xn--wgv71a119e.jp'],
		['remote.example:3000', 'remote.example:3000'],
	])('of %s is %s', (host, ascii) => {
		expect(service.toPuny(host)).toBe(ascii);
		expect(service.toPunyNullable(host)).toBe(ascii);
	});

	it('of no host is null', () => {
		expect(service.toPunyNullable(null)).toBeNull();
		expect(service.toPunyNullable(undefined)).toBeNull();
	});

	it('of a host of 253 characters is converted', () => {
		const label = 'é'.repeat(63);
		const host = [label, label, label, 'é'.repeat(61)].join('.');
		expect(host).toHaveLength(253);
		const labels = service.toPuny(host).split('.');
		expect(labels).toHaveLength(4);
		for (const converted of labels) expect(converted).toMatch(/^xn--[a-z0-9]+$/);
	});

	it('of a longer host is too long for the columns of hosts', () => {
		for (const host of ['a'.repeat(254), 'É'.repeat(254), '\u{1F600}'.repeat(127), `${'日.'.repeat(127)}jp`]) {
			expect(service.toPuny(host).length).toBeGreaterThan(128);
			expect(service.toPuny(host)).toBe(service.toPunyNullable(host));
		}
	});
});

describe('The account and the own host', () => {
	it('are compared and written in the ASCII form', () => {
		expect(service.isSelfHost(null)).toBe(true);
		expect(service.isSelfHost('日本語.TEST')).toBe(true);
		expect(service.isSelfHost(selfHost)).toBe(true);
		expect(service.isSelfHost('remote.example')).toBe(false);
		expect(service.isSelfHost(`${'a.'.repeat(127)}日本語.test`)).toBe(false);
		expect(service.getFullApAccount('alice', null)).toBe(`alice@${selfHost}`);
		expect(service.getFullApAccount('alice', '日本語.jp')).toBe('alice@xn--wgv71a119e.jp');
		expect(service.extractDbHost('https://日本語.jp:8443/users/alice')).toBe('xn--wgv71a119e.jp');
	});
});
