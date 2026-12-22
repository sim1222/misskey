import { URL } from 'node:url';
import punycode from 'punycode/punycode.js';
import { Inject, Injectable } from '@nestjs/common';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';

/** The length of the longest host name. */
const maxHostLength = 253;

@Injectable()
export class UtilityService {
	constructor(
		@Inject(DI.config)
		private config: Config,
	) {
	}

	public getFullApAccount(username: string, host: string | null): string {
		return host ? `${username}@${this.toPuny(host)}` : `${username}@${this.toPuny(this.config.host)}`;
	}

	public isSelfHost(host: string | null): boolean {
		if (host == null) return true;
		return this.toPuny(this.config.host) === this.toPuny(host);
	}

	public extractDbHost(uri: string): string {
		const url = new URL(uri);
		return this.toPuny(url.hostname);
	}

	public toPuny(host: string): string {
		const lowercased = host.toLowerCase();
		// No user or instance is stored under a longer host, in either form.
		return host.length > maxHostLength ? lowercased : punycode.toASCII(lowercased);
	}

	public toPunyNullable(host: string | null | undefined): string | null {
		return host == null ? null : this.toPuny(host);
	}
}
