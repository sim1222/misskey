import { jest } from '@jest/globals';

const setVapidDetails = jest.fn();
const sendNotification = jest.fn<(subscription: unknown, payload: string, options: unknown) => Promise<void>>();
jest.unstable_mockModule('web-push', () => ({ default: { setVapidDetails, sendNotification }, setVapidDetails, sendNotification }));
const { PushNotificationService } = await import('@/core/PushNotificationService.js');

it('sends compact notifications through the configured proxy and expires only gone subscriptions', async () => {
	const config = { url: 'https://example.test', proxy: 'http://proxy.test' };
	const meta = { enableServiceWorker: true, swPublicKey: 'public', swPrivateKey: 'private' };
	const subscription = { endpoint: 'https://push.test', auth: 'auth', publickey: 'key' };
	const repo = { findBy: async () => [subscription], delete: jest.fn() };
	const service = new PushNotificationService(config as any, repo as any, { fetch: async () => meta } as any);
	sendNotification.mockRejectedValueOnce({ statusCode: 404 }).mockRejectedValueOnce({ statusCode: 410 });
	await service.pushNotification('1', 'notification', { type: 'mention', note: { cw: 'warning', text: 'hidden' } } as any);
	expect(setVapidDetails).toHaveBeenCalledWith(config.url, 'public', 'private');
	expect(sendNotification).toHaveBeenCalledWith({ endpoint: subscription.endpoint, keys: { auth: 'auth', p256dh: 'key' } }, expect.any(String), { proxy: config.proxy });
	expect(JSON.parse(sendNotification.mock.calls[0][1])).toEqual({
		type: 'notification', userId: '1', dateTime: expect.any(Number), body: { type: 'mention', note: { text: 'warning' } },
	});
	expect(repo.delete).not.toHaveBeenCalled();
	await service.pushNotification('1', 'readAllNotifications', undefined);
	expect(repo.delete).toHaveBeenCalledWith({ ...subscription, userId: '1' });
});
