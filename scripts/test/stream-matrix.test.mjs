import assert from 'node:assert/strict';
import { test } from 'node:test';
import { delayedEvent, groupDeliveries } from '../regression/stream-cases.mjs';

test('deliveries keep the order of actions but not the order inside one action', () => {
	const received = [
		{ action: 'post a', subscription: 'home', type: 'note', key: '<n:a>' },
		{ action: 'react', subscription: 'main', type: 'notification', key: 'x2' },
		{ action: 'react', subscription: 'main', type: 'unreadNotification', key: 'x1' },
		{ action: 'post b', subscription: 'home', type: 'note', key: '<n:b>' },
		{ action: 'react', subscription: 'main', type: 'mention', key: 'x0' },
	];
	assert.deepEqual(groupDeliveries(received, ['post a', 'react', 'post b']), {
		home: [['post a', [['note', '<n:a>']]], ['post b', [['note', '<n:b>']]]],
		main: [['react', [['mention', 'x0'], ['notification', 'x2'], ['unreadNotification', 'x1']]]],
	});
});

test('unread events sent by delayed timers are compared as a set', () => {
	assert.equal(delayedEvent('unreadNotification'), true);
	assert.equal(delayedEvent('unreadMention'), true);
	assert.equal(delayedEvent('unreadSpecifiedNote'), true);
	assert.equal(delayedEvent('unreadAntenna'), true);
	assert.equal(delayedEvent('unreadMessagingMessage'), true);
	assert.equal(delayedEvent('note'), false);
	assert.equal(delayedEvent('notification'), false);
});

test('counters of parents packed while their increment is in flight are masked', async () => {
	const { maskRacyCounters } = await import('../regression/stream-cases.mjs');
	const event = { id: 'n1', repliesCount: 0, reply: { id: 'p', repliesCount: 3, renote: { id: 'q', renoteCount: 1 } }, note: { renote: { id: 'r', renoteCount: 2, repliesCount: 5 } } };
	assert.deepEqual(maskRacyCounters(event), { id: 'n1', repliesCount: 0, reply: { id: 'p', repliesCount: '<racy-in-v12>', renote: { id: 'q', renoteCount: '<racy-in-v12>' } }, note: { renote: { id: 'r', renoteCount: '<racy-in-v12>', repliesCount: 5 } } });
	assert.equal(event.reply.repliesCount, 3, 'the input is not mutated');
});

test('the followee packed for unfollow is masked while its decrement is in flight', async () => {
	const { maskRacyCounters } = await import('../regression/stream-cases.mjs');
	const user = { id: 'u1', followersCount: 3, followingCount: 2 };
	assert.deepEqual(maskRacyCounters(user, 'unfollow'), { id: 'u1', followersCount: '<racy-in-v12>', followingCount: 2 });
	assert.deepEqual(maskRacyCounters(user, 'follow'), user, 'follow awaits its increment');
	assert.deepEqual(maskRacyCounters(user), user);
	assert.equal(user.followersCount, 3, 'the input is not mutated');
});

test('periodic events are not part of any action', async () => {
	const { periodicEvent } = await import('../regression/stream-cases.mjs');
	assert.equal(periodicEvent('typers'), true);
	assert.equal(periodicEvent('note'), false);
});
