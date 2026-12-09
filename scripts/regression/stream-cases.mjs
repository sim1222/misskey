// Main-stream events that v12 sends from 2-second timers after the write
// (CreateNotificationService, NoteReadService, MessagingService, AntennaService).
// Their arrival can fall into a later action, so they are compared as a set.
const delayed = new Set(['unreadNotification', 'unreadMention', 'unreadSpecifiedNote', 'unreadChannel', 'unreadMessagingMessage', 'unreadAntenna']);

/** Whether an event type comes from a delayed timer rather than from the action itself. */
export function delayedEvent(type) {
	return delayed.has(type);
}

/**
 * Received events per subscription, grouped by the action that caused them in
 * action order. Events of one action may arrive in any order (they come from
 * independent publishes), so each group is sorted.
 */
export function groupDeliveries(received, actions) {
	const groups = {};
	for (const { action, subscription, type, key } of received) {
		((groups[subscription] ??= new Map()).get(action) ?? groups[subscription].set(action, []).get(action)).push([type, key]);
	}
	const byKey = (a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1;
	return Object.fromEntries(Object.entries(groups).map(([subscription, map]) => [subscription,
		actions.filter(action => map.has(action)).map(action => [action, map.get(action).sort(byKey)])]));
}

// Sent by interval timers (channel typers every few seconds), so their number depends on the run time.
const periodic = new Set(['typers']);

/** Whether an event type is sent on an interval rather than because of an action. */
export function periodicEvent(type) {
	return periodic.has(type);
}

/**
 * v12 increments a parent's repliesCount and renoteCount without awaiting it
 * while it packs the new note for delivery, so the parent's counter in a
 * delivered reply or renote may or may not include the new note. Likewise
 * unfollow packs the followee while its followersCount decrement is in flight.
 */
export function maskRacyCounters(value, type) {
	if (Array.isArray(value)) return value.map(item => maskRacyCounters(item));
	if (!value || typeof value !== 'object') return value;
	const result = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, maskRacyCounters(item)]));
	if (type === 'unfollow' && 'followersCount' in result) result.followersCount = '<racy-in-v12>';
	if (result.reply && typeof result.reply === 'object' && 'repliesCount' in result.reply) result.reply = { ...result.reply, repliesCount: '<racy-in-v12>' };
	if (result.renote && typeof result.renote === 'object' && 'renoteCount' in result.renote) result.renote = { ...result.renote, renoteCount: '<racy-in-v12>' };
	return result;
}
