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

/**
 * Roots of the client's overlays: modals and popups (MkModal), the drive's context menu
 * (MkContextMenu) and the mobile navigation drawer with its backdrop.
 */
export const overlaySelector = '.qzhlnise, .nvlagfpb, .menuDrawer, .menuDrawer-back';

/**
 * Overlays opened and closed on top of a recorded screen. Every action is a synthetic event
 * (`click`, `contextmenu` and `mousedown` are dispatched on the element, `focusKey` focuses it
 * before pressing a key), so no pointer moves and no hover tooltip opens. A `target` must match
 * exactly one visible element. After a step, `ready` must show, `gone` must not, and with
 * `images` every image inside `ready` must have finished loading. `close` runs in order;
 * `fallback` runs when the overlay is still open after `close`. `survives` names a note that
 * must still exist afterwards.
 */
export function overlayCases({ notes }) {
	const desktop = 'viewer desktop en';
	const notePath = label => `/notes/${notes[label].id}`;
	const footer = '.lxwezrsl > .article > .main > .footer';
	const menu = { ready: '.rrevdjwt', gone: '.rrevdjwt .pending' };
	const openPostForm = { do: 'click', target: '[data-cy-open-post-form]', ready: '.qzhlnise textarea[data-cy-post-form-text]' };
	const closePostForm = { do: 'click', target: '.qzhlnise:has(.gafaadew) > .bg' };
	const closeMenu = { do: 'click', target: '.qzhlnise:has(.rrevdjwt) > .bg' };
	const noteMenu = { do: 'click', target: `${footer} > button.button:has(> i.fa-ellipsis-h)`, ...menu };
	return [
		{ view: desktop, name: 'post form', path: '/', steps: [openPostForm], close: [closePostForm] },
		{
			view: desktop, name: 'post form visibility', path: '/',
			steps: [openPostForm, { do: 'click', target: '.qzhlnise .gafaadew button.visibility', ready: '.gqyayizv' }],
			close: [{ do: 'click', target: '.qzhlnise:has(.gqyayizv) > .bg', gone: '.gqyayizv' }, closePostForm],
		},
		{ view: desktop, name: 'note menu', path: notePath('followee/public'), steps: [noteMenu], close: [closeMenu] },
		{ view: desktop, name: 'own note menu', path: notePath('viewer/public'), steps: [noteMenu], close: [closeMenu] },
		{
			// Cancel only: confirming would delete a seed note that later screens show.
			view: desktop, name: 'delete confirmation', path: notePath('viewer/public'),
			steps: [noteMenu, { do: 'click', target: '.rrevdjwt > button.item:has(> i.fa-trash-alt)', ready: '.mk-dialog', gone: '.rrevdjwt' }],
			close: [{ do: 'click', target: '.mk-dialog > .buttons > :last-child:not(.primary)' }],
			survives: notes['viewer/public'].id,
		},
		{
			view: desktop, name: 'reaction picker', path: notePath('followee/public'),
			steps: [{ do: 'click', target: `${footer} > button.button:has(> i.fa-plus)`, ready: '.omfetrab', images: true }],
			close: [{ do: 'click', target: '.qzhlnise:has(.omfetrab) > .bg' }],
		},
		{
			view: desktop, name: 'renote menu', path: notePath('followee/public'),
			steps: [{ do: 'click', target: `${footer} > .eddddedb.canRenote`, ...menu }],
			close: [closeMenu],
		},
		{
			// The own renote is older than the first page of the home timeline, so it is opened on its note page.
			view: desktop, name: 'own renote menu', path: notePath('viewer/renote-followee'),
			steps: [{ do: 'click', target: '.lxwezrsl > .renote > .info > button.time:has(> i.dropdownIcon)', ...menu }],
			close: [closeMenu],
		},
		{
			view: desktop, name: 'drive file context menu', path: '/my/drive',
			steps: [{ do: 'contextmenu', target: '.ncvczrfv[title^="viewer.png"]', ready: '.nvlagfpb .rrevdjwt' }],
			close: [{ do: 'mousedown', target: '.yfudmmck > nav' }],
		},
		{
			view: 'viewer mobile en', name: 'navigation drawer', path: '/',
			steps: [{ do: 'click', target: '.dkgtipfy > .buttons > button.nav', ready: '.kmwsukvl.menuDrawer' }],
			close: [{ do: 'click', target: '.menuDrawer-back' }],
		},
		{
			view: desktop, name: 'post form hotkey', path: '/',
			steps: [{ do: 'key', key: 'p', blur: true, ready: openPostForm.ready }],
			close: [closePostForm],
		},
		{
			view: desktop, name: 'note menu hotkey', path: notePath('followee/public'),
			steps: [{ do: 'focusKey', target: '.lxwezrsl', key: 'm', ...menu }],
			close: [{ do: 'key', key: 'Escape' }],
			fallback: closeMenu,
		},
	];
}
