import { jest } from '@jest/globals';
import { RelayService } from '@/core/RelayService.js';
import type { RelaysRepository } from '@/models/index.js';
import type { Relay } from '@/models/entities/Relay.js';

describe('RelayService relay transitions are bound to the relay origin', () => {
	const findOneBy = jest.fn<RelaysRepository['findOneBy']>();
	const update = jest.fn<RelaysRepository['update']>();
	const service = new RelayService(
		{} as any,
		{ findOneBy, update } as unknown as RelaysRepository,
		{} as any,
		{} as any,
		{} as any,
		{} as any,
	);
	const relay = { id: 'relay1', inbox: 'https://relay.example/inbox', status: 'requesting' } as Relay;

	beforeEach(() => {
		findOneBy.mockReset();
		update.mockReset();
	});

	it('accepts a relay when the actor is on the inbox origin', async () => {
		findOneBy.mockResolvedValueOnce(relay);
		update.mockResolvedValueOnce({ affected: 1 } as any);
		await expect(service.relayAccepted(relay.id, 'https://relay.example/users/relay')).resolves.toBe(JSON.stringify({ affected: 1 }));
		expect(update).toHaveBeenCalledWith(relay.id, { status: 'accepted' });
	});

	it('rejects a relay when the actor is on the inbox origin', async () => {
		findOneBy.mockResolvedValueOnce(relay);
		update.mockResolvedValueOnce({ affected: 1 } as any);
		await expect(service.relayRejected(relay.id, 'https://relay.example/users/relay')).resolves.toBe(JSON.stringify({ affected: 1 }));
		expect(update).toHaveBeenCalledWith(relay.id, { status: 'rejected' });
	});

	it('ignores an Accept from another origin', async () => {
		findOneBy.mockResolvedValueOnce(relay);
		await expect(service.relayAccepted(relay.id, 'https://attacker.example/users/relay')).resolves.toBe('skip: relay actor origin mismatch');
		expect(update).not.toHaveBeenCalled();
	});

	it('ignores a Reject from another origin', async () => {
		findOneBy.mockResolvedValueOnce(relay);
		await expect(service.relayRejected(relay.id, 'https://attacker.example/users/relay')).resolves.toBe('skip: relay actor origin mismatch');
		expect(update).not.toHaveBeenCalled();
	});

	it('ignores a transition for an unknown relay or an actor without a URI', async () => {
		findOneBy.mockResolvedValueOnce(null);
		await expect(service.relayAccepted(relay.id, 'https://relay.example/users/relay')).resolves.toBe('skip: relay actor origin mismatch');
		await expect(service.relayAccepted(relay.id, null)).resolves.toBe('skip: relay actor origin mismatch');
		expect(update).not.toHaveBeenCalled();
	});
});
