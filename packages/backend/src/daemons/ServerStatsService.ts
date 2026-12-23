import { Inject, Injectable } from '@nestjs/common';
import si from 'systeminformation';
import Xev from 'xev';
import os from 'node:os';
import { DI } from '@/di-symbols.js';
import type { OnApplicationShutdown } from '@nestjs/common';

const ev = new Xev();

const interval = 2000;
const ifaceCacheTtlMs = 60_000;

const roundCpu = (num: number) => Math.round(num * 1000) / 1000;
const round = (num: number) => Math.round(num * 10) / 10;

@Injectable()
export class ServerStatsService implements OnApplicationShutdown {
	private intervalId: ReturnType<typeof setInterval>;
	private cachedIface: string | null = null;
	private cachedIfaceAt = 0;

	constructor(
	) {
	}

	private async defaultNetworkInterface(): Promise<string> {
		const now = Date.now();
		if (this.cachedIface != null && now - this.cachedIfaceAt < ifaceCacheTtlMs) {
			return this.cachedIface;
		}
		const iface = await si.networkInterfaceDefault();
		if (iface) {
			this.cachedIface = iface;
			this.cachedIfaceAt = now;
		}
		return iface;
	}

	/**
	 * Report server stats regularly
	 */
	public start(): void {
		const log = [] as any[];

		ev.on('requestServerStatsLog', x => {
			ev.emit(`serverStatsLog:${x.id}`, log.slice(0, x.length ?? 50));
		});

		const tick = async () => {
			const cpu = await cpuUsage();
			const memStats = await mem();
			const netStats = await net(await this.defaultNetworkInterface());
			const fsStats = await fs();

			const stats = {
				cpu: roundCpu(cpu),
				mem: {
					used: round(memStats.used - memStats.buffers - memStats.cached),
					active: round(memStats.active),
				},
				net: {
					rx: round(Math.max(0, netStats.rx_sec ?? 0)),
					tx: round(Math.max(0, netStats.tx_sec ?? 0)),
				},
				fs: {
					r: round(Math.max(0, fsStats.rIO_sec ?? 0)),
					w: round(Math.max(0, fsStats.wIO_sec ?? 0)),
				},
			};
			ev.emit('serverStats', stats);
			log.unshift(stats);
			if (log.length > 200) log.pop();
		};

		tick();

		this.intervalId = setInterval(tick, interval);
	}

	public onApplicationShutdown(signal?: string | undefined) {
		clearInterval(this.intervalId);
	}
}

// CPU STAT
function cpuTimes() {
	let idle = 0;
	let total = 0;
	for (const { times } of os.cpus()) {
		idle += times.idle;
		total += times.user + times.nice + times.sys + times.idle + times.irq;
	}
	return { idle, total };
}

async function cpuUsage(): Promise<number> {
	const start = cpuTimes();
	await new Promise<void>(resolve => setTimeout(resolve, 1000));
	const end = cpuTimes();
	return 1 - (end.idle - start.idle) / (end.total - start.total);
}

// MEMORY STAT
async function mem() {
	const data = await si.mem();
	return data;
}

// NETWORK STAT
async function net(iface: string) {
	const data = await si.networkStats(iface);
	return data[0];
}

// FS STAT
async function fs() {
	const data = await si.disksIO().catch(() => ({ rIO_sec: 0, wIO_sec: 0 }));
	return data ?? { rIO_sec: 0, wIO_sec: 0 };
}
