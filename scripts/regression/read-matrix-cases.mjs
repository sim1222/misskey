import { createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

const reducedPaging = new Set(['default', 'limit=1', 'untilId', 'sinceId', 'sinceId limit=1']);

/**
 * Paging parameters derived from an endpoint's full default list (newest
 * first). Cursors sit inside the list, and each cursor is also paired with a
 * limit smaller than its window so the kept end of the window is observed.
 * `reduced` keeps one cursor per direction for non-default flag combinations;
 * `cursors` adds untilId/sinceId cases from ids outside the list.
 */
export function pagingVariants(items, { dates, reduced = false, cursors = [] }) {
	if (reduced) return pagingVariants(items, { dates }).filter(v => reducedPaging.has(v.label));
	const variants = [
		{ label: 'default', params: {} },
		{ label: 'limit=1', params: { limit: 1 } },
		{ label: 'limit=3', params: { limit: 3 } },
		{ label: 'limit=100', params: { limit: 100 } },
	];
	// Cursors that are not rows of this list: a deleted note, or one hidden from this viewer.
	for (const { label, id } of cursors) {
		variants.push({ label: `untilId=${label}`, params: { untilId: id, limit: 100 } }, { label: `sinceId=${label}`, params: { sinceId: id, limit: 100 } });
	}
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

/**
 * Boolean flag combinations for a timeline: the defaults, each flag flipped
 * alone, all true and all false, then any extra variants (e.g. `fileType`).
 * Combinations with the same effective parameters appear once.
 */
export function flagVariants(defaults, extra = []) {
	const flags = Object.keys(defaults);
	const candidates = [
		{ label: 'flags default', params: {} },
		...flags.map(flag => ({ label: `${flag}=${!defaults[flag]}`, params: { [flag]: !defaults[flag] } })),
		...(flags.length ? [true, false].map(value => ({ label: `all ${value}`, params: Object.fromEntries(flags.map(flag => [flag, value])) })) : []),
		...extra,
	];
	const seen = new Set();
	return candidates.filter(({ params }) => {
		const effective = JSON.stringify(Object.entries({ ...defaults, ...params }).sort());
		if (seen.has(effective)) return false;
		seen.add(effective);
		return true;
	});
}

const byContent = (a, b) => {
	const [x, y] = [a?.id ?? JSON.stringify(a), b?.id ?? JSON.stringify(b)];
	return x < y ? -1 : x > y ? 1 : 0;
};

/**
 * For endpoints whose sort key is not unique: rows with equal keys in a row
 * may come back in any order, so only those runs are put in alias order. The
 * order between runs, the direction and the count are still compared.
 */
export function orderTies(rows, keyOf) {
	const result = [];
	for (let start = 0; start < rows.length;) {
		const key = JSON.stringify(keyOf(rows[start]));
		let end = start + 1;
		while (end < rows.length && JSON.stringify(keyOf(rows[end])) === key) end++;
		result.push(...rows.slice(start, end).sort(byContent));
		start = end;
	}
	return result;
}

/** For endpoints without ORDER BY: the rows compared as a set. */
export function unordered(rows) {
	return [...rows].sort(byContent);
}

const reducedOffsets = new Set(['default', 'limit=1', 'offset=1']);

/** Paging for endpoints that page by offset instead of id cursors. */
export function offsetVariants(items, { reduced = false } = {}) {
	const variants = [
		{ label: 'default', params: {} },
		{ label: 'limit=1', params: { limit: 1 } },
		{ label: 'limit=3', params: { limit: 3 } },
		{ label: 'limit=100', params: { limit: 100 } },
		{ label: 'offset=1', params: { offset: 1, limit: 100 } },
		{ label: 'offset=3 limit=2', params: { offset: 3, limit: 2 } },
		{ label: 'offset=end', params: { offset: items.length, limit: 100 } },
	];
	return reduced ? variants.filter(v => reducedOffsets.has(v.label)) : variants;
}

/**
 * Keys and value types of a response whose values depend on the wall clock or
 * the environment (charts, statistics, server info). Each distinct element
 * shape of an array is kept once, in order of first appearance.
 */
export function shapeOf(value) {
	if (value === null) return 'null';
	if (Array.isArray(value)) {
		const seen = new Map();
		for (const item of value) {
			const shape = shapeOf(item);
			seen.set(JSON.stringify(shape), shape);
		}
		return [...seen.values()];
	}
	if (typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, shapeOf(value[key])]));
	return typeof value;
}

/**
 * Storage URLs with random keys that no alias replaced. They differ on every
 * run, so a seed must alias every URL of every file it creates.
 */
export function unaliasedStorageUrls(body) {
	return [...JSON.stringify(body).matchAll(/<instance>\/files\/(?:webpublic-|thumbnail-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[^"]*/g)].map(match => match[0]);
}
