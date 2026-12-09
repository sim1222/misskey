// Computed style properties that do not depend on layout. Widths, heights and
// offsets follow the fonts of the machine, and margins resolve `auto` to the
// laid-out pixel value (which also moves while images load), and grid tracks resolve to
// laid-out sizes, so they are left out.
export const styleProperties = [
	'display', 'position', 'visibility', 'opacity', 'z-index', 'overflow-x', 'overflow-y', 'box-sizing', 'pointer-events', 'user-select',
	'color', 'background-color', 'background-image', 'border-top-color', 'border-top-style', 'border-top-width',
	'border-right-width', 'border-bottom-width', 'border-left-width', 'border-radius', 'box-shadow', 'outline-style',
	'font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing', 'text-align', 'text-decoration-line',
	'text-transform', 'text-overflow', 'vertical-align', 'white-space', 'word-break', 'list-style-type',
	'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
	'flex-direction', 'flex-wrap', 'flex-grow', 'flex-shrink', 'order', 'align-self', 'justify-content', 'align-items', 'gap', 'row-gap',
	'column-gap', 'cursor', 'filter', 'backdrop-filter', 'mix-blend-mode', 'transform',
	'object-fit', 'fill', 'stroke',
];

// Pseudo-elements draw icon glyphs (Font Awesome codepoints), separators and decorations.
export const pseudoProperties = ['content', 'display', 'position', 'color', 'background-color', 'background-image', 'border-top-width', 'border-top-color', 'border-radius', 'transform', 'font-family', 'font-weight'];

/** Absolute dates and clock times as rendered by the client in any of the tested locales. */
export const datePattern = /\b\d{4}[/-]\d{1,2}[/-]\d{1,2}\b|\b\d{1,2}\/\d{1,2}\/\d{4}\b|\b\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AP]M)?(?![\w:])|\d{4}年\d{1,2}月\d{1,2}日/;
const date = new RegExp(datePattern.source, 'g');
const seedId = /\/(notes|users|clips|channels|my\/lists|my\/antennas|gallery\/posts|@[\w.-]+\/pages)\/[0-9a-z]{10,24}(?=[/?#"]|$)/;

/** Absolute dates and clock times in rendered text depend on the day of the run. */
/**
 * Admin overview values computed from the day charts (federation pub/sub counts and every
 * day-over-day difference). Chart rows are written by the hourly tickCharts job (minute 55)
 * and the periodic chart save, so these values depend on the wall clock and are replaced
 * before a screen is recorded.
 */
export const chartDerivedSelector = '#misskey_app .number .value > .diff, #misskey_app .federationStats .number .value';

export function maskDates(text) {
	return text.replace(date, '<date>');
}

/** Paths that still carry a raw seed id after aliasing; their screens would differ on every run. */
export function rawSeedPaths(values) {
	return values.filter(value => typeof value === 'string' && seedId.test(value));
}

/**
 * Whether two same-sized RGBA buffers differ visibly: pixels whose largest channel
 * difference exceeds `threshold` are counted per `tile`×`tile` block, and a block
 * with more than `perTile` such pixels is a change. Anti-aliasing jitter stays
 * below the threshold or spread thinly; a changed glyph or border does not.
 */
export function changedTiles(a, b, width, height, { threshold = 24, tile = 32, perTile = 8 } = {}) {
	const counts = new Map();
	for (let index = 0; index < a.length; index += 4) {
		const delta = Math.max(Math.abs(a[index] - b[index]), Math.abs(a[index + 1] - b[index + 1]), Math.abs(a[index + 2] - b[index + 2]), Math.abs(a[index + 3] - b[index + 3]));
		if (delta <= threshold) continue;
		const pixel = index / 4;
		const key = `${Math.floor((pixel % width) / tile)},${Math.floor(Math.floor(pixel / width) / tile)}`;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return [...counts].filter(([, count]) => count > perTile).map(([key]) => key.split(',').map(Number)).sort((x, y) => x[1] - y[1] || x[0] - y[0]);
}

/** Random ids that the client generates per render (SVG gradient references in sparklines). */
export function maskUuids(text) {
	return text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>');
}
