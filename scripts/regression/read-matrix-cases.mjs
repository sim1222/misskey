import { createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

/**
 * Paging parameters derived from an endpoint's full default list (newest
 * first). Cursors sit inside the list, and each cursor is also paired with a
 * limit smaller than its window so the kept end of the window is observed.
 */
export function pagingVariants(items, { dates }) {
	const variants = [
		{ label: 'default', params: {} },
		{ label: 'limit=1', params: { limit: 1 } },
		{ label: 'limit=3', params: { limit: 3 } },
		{ label: 'limit=100', params: { limit: 100 } },
	];
	if (items.length < 4) return variants;
	const newer = items[1];
	const older = items[items.length - 2];
	variants.push(
		{ label: 'untilId', params: { untilId: newer.id, limit: 100 } },
		{ label: 'sinceId', params: { sinceId: older.id, limit: 100 } },
		{ label: 'sinceId limit=1', params: { sinceId: older.id, limit: 1 } },
		{ label: 'sinceId+untilId', params: { sinceId: older.id, untilId: newer.id, limit: 100 } },
		{ label: 'untilId limit=3', params: { untilId: newer.id, limit: 3 } },
		{ label: 'sinceId+untilId limit=1', params: { sinceId: older.id, untilId: newer.id, limit: 1 } },
	);
	if (dates) {
		const until = Date.parse(newer.createdAt);
		const since = Date.parse(older.createdAt);
		variants.push(
			{ label: 'untilDate', params: { untilDate: until, limit: 100 } },
			{ label: 'sinceDate', params: { sinceDate: since, limit: 100 } },
			{ label: 'sinceDate+untilDate', params: { sinceDate: since, untilDate: until, limit: 100 } },
			{ label: 'id wins over date', params: { untilId: newer.id, sinceDate: since, limit: 100 } },
			{ label: 'sinceDate=0', params: { sinceDate: 0, limit: 100 } },
			{ label: 'untilDate limit=3', params: { untilDate: until, limit: 3 } },
			{ label: 'sinceDate limit=1', params: { sinceDate: since, limit: 1 } },
			{ label: 'sinceDate+untilDate limit=1', params: { sinceDate: since, untilDate: until, limit: 1 } },
			{ label: 'id wins over date limit=1', params: { untilId: newer.id, sinceDate: since, limit: 1 } },
		);
	}
	return variants;
}

/** `[id, digest]` per row of a normalized list body, or one digest for any other body. */
export function rowDigests(body) {
	return Array.isArray(body) ? body.map(row => [row?.id ?? null, digest(row)]) : digest(body);
}
