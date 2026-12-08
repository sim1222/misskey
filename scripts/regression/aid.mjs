const time2000 = Date.UTC(2000, 0, 1);
const candidate = /(?<![0-9a-z])[0-9a-z]{10}(?![0-9a-z])/g;

/**
 * AIDs (the fixture's id format: 8 base36 characters of milliseconds since
 * 2000-01-01, then 2 noise characters) generated between `from` and `to`
 * that appear anywhere inside the strings (and object keys) of `value`, sorted
 * and unique.
 * The time window keeps ordinary ten-letter words out.
 */
export function embeddedAids(value, from, to) {
	const found = new Set();
	const visit = item => {
		if (typeof item === 'string') {
			for (const [match] of item.matchAll(candidate)) {
				const time = parseInt(match.slice(0, 8), 36) + time2000;
				if (time >= from && time <= to) found.add(match);
			}
		} else if (Array.isArray(item)) item.forEach(visit);
		else if (item && typeof item === 'object') Object.entries(item).forEach(entry => entry.forEach(visit));
	};
	visit(value);
	return [...found].sort();
}
