import { UtilityService } from '@/core/UtilityService.js';
import { ResolveUserService } from '@/core/remote/ResolveUserService.js';
import { WebfingerService } from '@/core/remote/WebfingerService.js';
import type { Config } from '@/config.js';

const config = { url: 'https://local.test', host: 'local.test' } as Config;

describe('Resolving the account of a remote user', () => {
	async function hostsAskedFor(host: string): Promise<string[]> {
		const asked: string[] = [];
		const logger = { info() {}, error() {}, succ() {} };
		const service = new ResolveUserService(
			config,
			{ findOneBy: async () => null } as never,
			new UtilityService(config),
			new WebfingerService(config, { getJson: async (url: string) => { asked.push(new URL(url).hostname); throw new Error('no answer'); } } as never),
			{ logger: { createSubLogger: () => logger } } as never,
			{} as never,
		);
		await expect(service.resolveUser('alice', host)).rejects.toThrow();
		return asked;
	}

	it('asks its host', async () => {
		expect(await hostsAskedFor('Remote.Example')).toEqual(['remote.example']);
		expect(await hostsAskedFor('日本語.jp')).toEqual(['xn--wgv71a119e.jp']);
	});

	it.each([
		['254 ignorable characters', '\u00ad'.repeat(254) + 'remote.example'],
		['1000 ignorable characters', '\u200b'.repeat(1000) + 'remote.example'],
		['a line break', 'remote.example\n' + '日'.repeat(300)],
	])('does not ask another host for one that is too long: %s', async (_, host) => {
		expect(await hostsAskedFor(host)).not.toContain('remote.example');
	});
});
