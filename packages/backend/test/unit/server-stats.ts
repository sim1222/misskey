import os from 'node:os';
import { jest } from '@jest/globals';

const emit = jest.fn();
const networkStats = jest.fn();
const networkInterfaceDefault = jest.fn(async () => 'eth0');
jest.unstable_mockModule('xev', () => ({ default: class { on() {} emit = emit; } }));
jest.unstable_mockModule('systeminformation', () => ({ default: {
	mem: async () => ({ used: 100, buffers: 3, cached: 7, active: 9 }),
	networkInterfaceDefault, networkStats,
	disksIO: async () => ({ rIO_sec: 1, wIO_sec: 2 }),
} }));
const { ServerStatsService } = await import('@/daemons/ServerStatsService.js');

it('samples all CPU time deltas over one second, caches default network interface, and clamps unavailable network counters', async () => {
	jest.useFakeTimers();
	const cpu = (user: number, idle: number, extra = 0) => ({ times: { user, idle, nice: extra, sys: extra, irq: extra }, model: 'fixture', speed: 1 });
	jest.spyOn(os, 'cpus').mockReturnValueOnce([cpu(20, 30), cpu(10, 5)]).mockReturnValue([cpu(21, 31, 1), cpu(12, 6)]);
	networkStats.mockResolvedValueOnce([{ rx_sec: null, tx_sec: null }]).mockResolvedValue([{ rx_sec: 7.21, tx_sec: -1 }]);
	const service = new ServerStatsService();
	try {
		service.start();
		await jest.advanceTimersByTimeAsync(999);
		expect(emit).not.toHaveBeenCalled();
		await jest.advanceTimersByTimeAsync(1);
		expect(emit).toHaveBeenCalledWith('serverStats', expect.objectContaining({ cpu: 0.75, net: { rx: 0, tx: 0 } }));
		await jest.advanceTimersByTimeAsync(2000);
		expect(emit).toHaveBeenLastCalledWith('serverStats', expect.objectContaining({ net: { rx: 7.2, tx: 0 } }));
		expect(networkInterfaceDefault).toHaveBeenCalledTimes(1);

		// Refresh after the 60s TTL; empty result is not cached so the next tick retries.
		networkInterfaceDefault.mockResolvedValueOnce('').mockResolvedValueOnce('ens3');
		await jest.advanceTimersByTimeAsync(58_000);
		expect(networkInterfaceDefault).toHaveBeenCalledTimes(2);
		await jest.advanceTimersByTimeAsync(2000);
		expect(networkInterfaceDefault).toHaveBeenCalledTimes(3);
		expect(networkStats).toHaveBeenLastCalledWith('ens3');
	} finally {
		service.onApplicationShutdown();
		jest.restoreAllMocks();
		jest.useRealTimers();
	}
});
