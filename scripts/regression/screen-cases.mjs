/** Preserve the original style digest format. The icon catalogue checks the actual loaded faces separately. */
export function iconStyleForDigest(style, major) {
	const family = style['font-family'];
	const match = /^"Font Awesome (\d+) (Free|Brands)"$/.exec(family);
	if (!match) return style;
	if (Number(match[1]) !== major) throw new Error(`Unexpected font family: ${family}`);
	return { ...style, 'font-family': family.replace('Awesome 7', 'Awesome 6') };
}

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
 * (MkContextMenu), the mobile navigation drawer and the widget drawer, each with its backdrop.
 * The widget drawer only renders once its button is pressed, so views that never press it
 * are not affected by its selectors.
 */
export const overlaySelector = '.qzhlnise, .nvlagfpb, .menuDrawer, .menuDrawer-back, .widgetsDrawer, .widgetsDrawer-back';

/**
 * Which side of its anchor an anchored popup (an MkModal of type popup) opened on, per axis:
 * `after` (right of or below the anchor), `before` (left of or above it) or `over` (they overlap).
 * MkModal derives its transform origin from the same sides. Finer positions (centered on the
 * anchor, or moved back inside the viewport) follow the popup's text width, which differs between
 * machines. Rects are { left, top, right, bottom } in viewport coordinates.
 */
export function anchorSides(content, anchor) {
	const side = (start, end, anchorStart, anchorEnd) => start >= anchorEnd - 1 ? 'after' : end <= anchorStart + 1 ? 'before' : 'over';
	return { x: side(content.left, content.right, anchor.left, anchor.right), y: side(content.top, content.bottom, anchor.top, anchor.bottom) };
}

/**
 * Streaming message types whose shapes are recorded. The others are left out: a shared
 * connection's `disconnect` follows a 3 s timer after its last user leaves, channel messages
 * (`ch`) carry random request ids, and typing follows input.
 */
const recordedFrameTypes = new Set(['connect', 's', 'sr', 'un', 'readNotification']);

/**
 * The streaming frames one page sent, as sorted unique shapes that do not depend on the run.
 * The client numbers its connections in the order its components connect, so `connect` keeps
 * the channel and its params but not the connection id. `s` and `sr` make one shape: a note
 * sends `s` when it mounts and `sr` again when the socket opens later, so which ones a note
 * sends depends on whether the socket opened first. Notes, notifications and ids in params are
 * named through `label(kind, id)` (`kind` is `note`, `notification` or `id`), which returns
 * undefined for an unknown one. `other` lists the types of the frames left out.
 */
export function sentFrameShapes(payloads, label) {
	const named = (kind, id) => typeof id === 'string' ? label(kind, id) ?? `<unknown ${kind}>` : id ?? null;
	const params = (value, key = '') => {
		if (key === 'id' || key.endsWith('Id')) return named('id', value);
		if (Array.isArray(value)) return value.map(item => params(item, key.endsWith('Ids') ? key.slice(0, -1) : ''));
		if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(name => [name, params(value[name], name)]));
		return value;
	};
	const shapes = new Set();
	const other = new Set();
	for (const payload of payloads) {
		let frame;
		try { frame = JSON.parse(payload); } catch { other.add('<not json>'); continue; }
		const { type, body } = frame ?? {};
		if (!recordedFrameTypes.has(type)) {
			other.add(String(type));
			continue;
		}
		const shape = type === 'connect' ? { type, channel: body?.channel ?? null, ...(body && 'params' in body ? { params: params(body.params) } : {}) }
			: type === 'readNotification' ? { type, notification: named('notification', body?.id) }
			: { type: type === 'un' ? 'un' : 's|sr', note: named('note', body?.id) };
		shapes.add(JSON.stringify(shape));
	}
	return { shapes: [...shapes].sort().map(shape => JSON.parse(shape)), other: [...other].sort() };
}

/** Name (and file name) of the local custom emoji that the screen-only notes use. */
export const screenEmojiName = 'mxreact';

/**
 * A note's text with the MFM inputs the cheat sheet does not show: color arguments (valid,
 * four and five hex digits, a name, seven digits), position and scale (the upper limit of 5,
 * an argument that is not a number), rotation with and without an angle, an unknown function,
 * animations with valid and invalid speeds, custom emoji (present and missing), plain, ZWJ,
 * flag and skin tone emoji, DLsite product ids, search, and code blocks in the default, a
 * second bundled and an unknown language. Function arguments may not contain `-`. It has no
 * URL, mention or hashtag: the note page fetches a preview for a URL.
 */
export const mfmNoteText = [
	'$[fg.color=f80 orange] $[fg.color=abcd four digits] $[fg.color=abcde five digits] $[fg.color=red named] $[bg.color=0af cyan] $[bg.color=1234567 seven digits]',
	'$[position.x=1.5,y=0.5 moved] $[position.x=abc not a number] $[scale.x=10,y=10 clamped] $[scale.x=0.5 halved]',
	'$[rotate.deg=45 rotated] $[rotate unrotated] $[flip.h,v flipped] $[font.monospace mono] $[x2 doubled] $[blur blurred] $[unknownfn unknown function]',
	'$[tada.speed=2s tada] $[jelly.speed=fast jelly] $[spin.y,alternate,speed=0.25s spin] $[jump jump] $[bounce bounce] $[shake shake] $[twitch twitch] $[rainbow.speed=3s rainbow] $[sparkle sparkle]',
	`<plain>**not bold** $[x2 not doubled] :${screenEmojiName}:</plain>`,
	`:${screenEmojiName}: :mxnosuchemoji: 👨‍👩‍👧‍👦 🏳️‍🌈 ❤️ 👍🏽`,
	'RJ123456 VE12345',
	'mfm matrix search',
	'```js',
	'const answer = 42;',
	'```',
	'```css',
	'.answer { color: red; }',
	'```',
	'```nosuchlanguage',
	'plain block',
	'```',
	'`inline code`',
].join('\n');

/**
 * Reactions on the screen-only reaction note, one per user: the local custom emoji (the
 * viewer's own, shown as reacted), plain Unicode, a heart with and without a variation
 * selector (stored without it, so they merge), ZWJ sequences with and without a variation
 * selector, a skin tone, and a custom emoji that does not exist (stored as the fallback).
 */
export const reactionCases = [
	['viewer', `:${screenEmojiName}:`],
	['viewer2', '👍'],
	['mutual', '❤️'],
	['follower', '❤'],
	['stranger', '👨‍👩‍👧'],
	['lonely', '🏳️‍🌈'],
	['blocked', '👍🏽'],
	['admin', ':mxnosuchemoji:'],
];

/** Roots of rendered MFM (the Mfm component's outer span) on the cheat sheet and in a note's detailed view. */
export const mfmRoots = {
	cheatSheet: '.mwysmxbg > .section > .content > .preview > span',
	note: '.lxwezrsl > .article > .main > .body > .content > .text > span',
};

/**
 * Inline style properties that mfm.ts writes and the computed-style digest cannot show: the
 * matrix stops every animation with a stylesheet, and transform-origin is not compared.
 */
export const mfmInlineProperties = [
	'animation-name', 'animation-duration', 'animation-timing-function', 'animation-delay', 'animation-iteration-count',
	'animation-direction', 'animation-fill-mode', 'animation-play-state', 'transform-origin',
];

/** Sparkle particles: placed at random and added and removed on timers while MFM animations are on. */
export const sparkleParticles = '.mk-sparkle > svg';

/** The reaction bar of a note's detailed view. */
export const reactionBarSelector = '.lxwezrsl > .article > .main > .footer > .tdflqwzn';

/**
 * Widgets that follow the clock and the account's note chart: an analog clock with the time and
 * time zone, a digital clock, a UNIX clock, a calendar with the day's, month's and year's progress,
 * and the activity widget (its calendar and its line chart are both rendered, one of them hidden).
 * Widgets that read the server's live state or external sites are left out.
 */
export const clockWidgets = [
	{ name: 'clock', id: 'matrix-clock', place: null, data: { label: 'timeAndTz' } },
	{ name: 'digitalClock', id: 'matrix-digital-clock', place: null, data: {} },
	{ name: 'unixClock', id: 'matrix-unix-clock', place: null, data: {} },
	{ name: 'calendar', id: 'matrix-calendar', place: null, data: {} },
	{ name: 'activity', id: 'matrix-activity', place: null, data: {} },
];

/** The rendered widgets of clockWidgets, one element each. */
export const clockWidgetSelector = '.mkw-clock, .mkw-digitalClock, .mkw-unixClock, .mkw-calendar, .mkw-activity';

/** Outermost SVG drawings inside a widget list (MkWidgets): the clock face and the activity charts. */
export const widgetSvgs = '.vjoppmmu svg:not(svg svg)';

/**
 * A deck profile with every column type of the deck (`columnTypes` in the client's types/deck.ts):
 * a flexible main column, two timelines, notifications, mentions, direct notes, a list, an antenna
 * and widgets. A layout row with more than one column is a folder of stacked columns; the stacked
 * direct column is collapsed. Timelines, lists and antennas are given, or the client would ask
 * for them in a dialog.
 */
export function deckProfile({ lists, antennas }, widgets) {
	const column = (id, type, options = {}) => ({ id, type, name: `matrix ${id}`, width: 300, ...options });
	return {
		columns: [
			column('main', 'main', { flexible: true }),
			column('home', 'tl', { tl: 'home' }),
			column('local', 'tl', { tl: 'local' }),
			column('notifications', 'notifications', { includingTypes: null }),
			column('mentions', 'mentions'),
			column('direct', 'direct', { active: false }),
			column('list', 'list', { listId: lists.viewer.id }),
			column('antenna', 'antenna', { antennaId: antennas.viewer.id }),
			column('widgets', 'widgets', { widgets }),
		],
		layout: [['main'], ['home', 'local'], ['notifications', 'mentions', 'direct'], ['list', 'antenna'], ['widgets']],
	};
}

/**
 * A chart endpoint's response with every number replaced by one that depends only on its path in
 * the response and its position in its series. The shape stays the server's; the values no longer
 * follow the time of the run or when the server last saved its chart rows.
 */
export function fixedChartValues(value, path = '') {
	const fixed = index => ([...path].reduce((sum, character) => sum + character.charCodeAt(0), 0) + index * 7) % 23;
	if (Array.isArray(value)) return value.map((item, index) => typeof item === 'number' ? fixed(index) : fixedChartValues(item, `${path}.${index}`));
	if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fixedChartValues(item, `${path}.${key}`)]));
	return typeof value === 'number' ? fixed(0) : value;
}

/** The theme settings' two selects: the theme for light mode, then the one for dark mode. */
export const themeSelects = '.rsljpzjq > .selects select';

/**
 * Overlays opened and closed on top of a recorded screen. Every action is a synthetic event
 * (`click`, `contextmenu` and `mousedown` are dispatched on the element, `focusKey` focuses it
 * before pressing a key), so no pointer moves and no hover tooltip opens. A `target` must match
 * exactly one visible element. After a step, `ready` must show, `gone` must not, and with
 * `images` every image inside `ready` must have finished loading. `close` runs in order;
 * `fallback` runs when the overlay is still open after `close`. `survives` names a note that
 * must still exist afterwards. Each case also records the opened overlay's anchor and the type
 * of its modals and the sides of the anchor that a popup opened on (see anchorSides). With `hit`,
 * the target must also be the element that a real pointer reaches at its center.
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
		// Between the mobile and the desktop widths, the widgets move into a drawer opened from a side button.
		{
			view: 'viewer desktop 1024 en', name: 'widgets drawer', path: '/',
			steps: [{ do: 'click', target: '.dkgtipfy > button.widgetButton', ready: '.widgetsDrawer' }],
			close: [{ do: 'click', target: '.widgetsDrawer-back' }],
		},
		{
			view: 'viewer pixel 5 en', name: 'navigation drawer', path: '/',
			steps: [{ do: 'click', target: '.dkgtipfy > .buttons > button.nav', ready: '.kmwsukvl.menuDrawer' }],
			close: [{ do: 'click', target: '.menuDrawer-back' }],
		},
		{
			view: 'viewer pixel 5 en', name: 'widgets drawer', path: '/',
			steps: [{ do: 'click', target: '.dkgtipfy > .buttons > button.widget', ready: '.widgetsDrawer' }],
			close: [{ do: 'click', target: '.widgetsDrawer-back' }],
		},
		// The account menu (account.ts openAccountMenu) from the desktop sidebar, the mobile navigation
		// drawer, the classic sidebar, the old deck sidebar and the post form's account switch. A real
		// click lands on the button itself (`._button` children take no pointer events), so the button
		// is the event's target.
		{ view: desktop, name: 'account menu', path: '/', steps: [{ do: 'click', target: '.mvcprjjd button.account', hit: true, ...menu }], close: [closeMenu] },
		{
			view: desktop, name: 'post form account menu', path: '/',
			steps: [openPostForm, { do: 'click', target: '.qzhlnise .gafaadew > header > button.account', hit: true, ...menu }],
			close: [{ ...closeMenu, gone: '.rrevdjwt' }, closePostForm],
		},
		{
			view: 'viewer mobile en', name: 'navigation drawer account menu', path: '/',
			steps: [{ do: 'click', target: '.dkgtipfy > .buttons > button.nav', ready: '.kmwsukvl.menuDrawer' }, { do: 'click', target: '.menuDrawer button.account', hit: true, ...menu }],
			close: [{ ...closeMenu, gone: '.rrevdjwt' }, { do: 'click', target: '.menuDrawer-back' }],
		},
		{ view: 'viewer classic en', name: 'account menu', path: '/', steps: [{ do: 'click', target: '.npcljfve > button.account', hit: true, ...menu }], close: [closeMenu] },
		{ view: 'viewer deckold 1920 en', name: 'account menu', path: '/', steps: [{ do: 'click', target: '.mvcprjjd button.account', hit: true, ...menu }], close: [closeMenu] },
	];
}

/**
 * The home timeline page (pages/timeline.vue) as the live updates see it: the items of its note list
 * (MkNote roots, or the placeholder of a muted note; date separators and ad slots are siblings and
 * left out), one of its notes by id (MkNote has no id attribute; the link of its header's time names
 * the note it shows, the renoted note for a renote), the "new notes" button shown while notes wait
 * in the list's queue, and the notification toast (MkNotificationToast). `note` also matches a note
 * that a deletion has hidden.
 */
export const liveSelectors = {
	list: '.cmuxhskf .giivymft',
	items: '.cmuxhskf .giivymft > .notes > .qtqtichx',
	note: id => `.cmuxhskf .giivymft > .notes > .tkcbzcuz:has(> .article > .main > .kkwtjztg > .info > .created-at[href="/notes/${id}"])`,
	banner: '.cmuxhskf > .new > button',
	toast: '.mk-notification-toast',
};

/**
 * What the other accounts do while the viewer's home timeline stays open: followee's notes (a
 * note, a poll without an end, a mention of the viewer and a note that arrives while the timeline
 * is scrolled down), the reactions on the first note in order (viewer2's local custom emoji, then
 * the viewer's own heart) and the votes on the poll in order (viewer2's, then the viewer's). The
 * viewer's own reaction and vote are made through the API, as from another device. The texts
 * avoid the viewer's muted words and the keyword of the viewer's antenna.
 */
export const liveCases = {
	note: 'live note',
	poll: { text: 'live poll', choices: ['live first', 'live second'], votes: [['viewer2', 0], ['viewer', 1]] },
	mention: '@mxviewer live mention',
	queued: 'live queued',
	reactions: [['viewer2', `:${screenEmojiName}:`], ['viewer', '❤️']],
};

/**
 * The client's routes as packages/client/src/router.ts declares them: `leaves` are the full paths
 * that render a page (a child's path appended to its parent's, the child `/` naming the parent
 * itself), in declaration order, and `parents` the routes whose children render inside them.
 * Every `path:` of the source must be read, so a declaration this reader does not understand
 * fails instead of being left out of the sweep.
 */
export function routerRoutes(source) {
	const leaves = [];
	const parents = [];
	let parent = null;
	let children = false;
	let declared = 0;
	for (const line of source.split(/\r?\n/)) {
		const path = /^(\t+)path: '([^']+)',$/.exec(line);
		if (path) {
			declared++;
			const [, { length: depth }, value] = path;
			if (depth === 1 && !children) {
				parent = value;
				leaves.push(value);
			} else if (depth === 2 && children) {
				leaves.push(value === '/' ? parent : `${parent}${value}`);
			} else {
				throw new Error(`router: unexpected path declaration ${line.trim()}`);
			}
		} else if (line === '\tchildren: [{') {
			if (children || leaves.at(-1) !== parent) throw new Error(`router: children without a parent path after ${parent}`);
			leaves.pop();
			parents.push(parent);
			children = true;
		} else if (line === '\t}],') {
			children = false;
		}
	}
	const total = source.match(/\bpath:/g)?.length ?? 0;
	if (declared !== total) throw new Error(`router: read ${declared} of ${total} path declarations`);
	if (new Set(leaves).size !== leaves.length) throw new Error('router: duplicate route paths');
	return { leaves, parents };
}

/** The MiAuth consent screen of an app that is never accepted (rendered only). */
export const miauthPath = '/miauth/matrix-miauth-session?name=TestApp&permission=read:account';

/**
 * Routes of routerRoutes that the route sweep does not open, each with the reason. None at
 * present: every route renders from existing seed or screen-only data, and none writes on open
 * beyond the read markers that any visit of the same screen sets.
 */
export const routeSkips = {};

/**
 * The route sweep's visits: per route of `leaves` that routeSkips does not list, the path that
 * opens it and optionally `ready`, a selector that the page shows once it has finished rendering
 * (the messaging room shows its form on a timer). A parameter takes an entity of the seed or of
 * the screen-only data (`made`); a route without parameters opens as it is declared. A route
 * with a parameter and no path, or a path for a route the router no longer declares, fails.
 */
export function routeVisits(leaves, { users, notes, lists, antennas, channels, files }, made) {
	const user = '@mxfollowee';
	const room = { ready: '.pemppnzi' };
	const explicit = {
		'/@:initUser/pages/:initPageName/view-source': `/${user}/pages/${made.page.name}/view-source`,
		'/@:username/pages/:pageName': `/${user}/pages/${made.page.name}`,
		'/@:acct/following': `/${user}/following`,
		'/@:acct/followers': `/${user}/followers`,
		'/@:acct/:page?': `/${user}`,
		'/notes/:noteId': `/notes/${notes['followee/public'].id}`,
		'/clips/:clipId': `/clips/${made.clip.id}`,
		'/user-info/:userId': `/user-info/${users.followee.id}`,
		'/instance-info/:host': '/instance-info/remote-a.example.invalid',
		'/settings/webhook/edit/:webhookId': `/settings/webhook/edit/${made.webhook.id}`,
		'/reset-password/:token?': `/reset-password/${made.resetToken}`,
		'/signup-complete/:code': `/signup-complete/${made.signupCode}`,
		'/explore/tags/:tag': '/explore/tags/matrix',
		'/search': '/search?q=matrix',
		'/authorize-follow': `/authorize-follow?acct=${user}`,
		'/share': '/share?text=matrix%20share',
		'/auth/:token': `/auth/${made.authToken}`,
		'/miauth/:session': miauthPath,
		'/tags/:tag': '/tags/matrix',
		'/pages/edit/:initPageId': `/pages/edit/${made.page.id}`,
		'/gallery/:postId/edit': `/gallery/${made.gallery.id}/edit`,
		'/gallery/:postId': `/gallery/${made.gallery.id}`,
		'/channels/:channelId/edit': `/channels/${channels.followed.id}/edit`,
		'/channels/:channelId': `/channels/${channels.followed.id}`,
		'/registry/keys/system/:path(*)?': `/registry/keys/system/${made.registry.scope.join('/')}`,
		'/registry/value/system/:path(*)?': `/registry/value/system/${[...made.registry.scope, made.registry.key].join('/')}`,
		'/admin/file/:fileId': `/admin/file/${files['followee/image'].id}`,
		'/my/messaging/:userAcct': ['/my/messaging/mxmutual', room],
		'/my/messaging/group/:groupId': [`/my/messaging/group/${made.group.id}`, room],
		'/my/drive/folder/:folder': `/my/drive/folder/${made.folder.id}`,
		'/my/lists/:listId': `/my/lists/${lists.viewer.id}`,
		'/my/antennas/:antennaId': `/my/antennas/${antennas.viewer.id}`,
		'/timeline/list/:listId': `/timeline/list/${lists.viewer.id}`,
		'/timeline/antenna/:antennaId': `/timeline/antenna/${antennas.viewer.id}`,
		'/:(*)': '/no-such-page',
	};
	const stale = [...Object.keys(explicit), ...Object.keys(routeSkips)].filter(pattern => !leaves.includes(pattern));
	if (stale.length > 0) throw new Error(`route sweep: no such routes ${stale.join(', ')}`);
	return leaves.filter(pattern => !Object.hasOwn(routeSkips, pattern)).map(pattern => {
		const [path, options = {}] = [explicit[pattern] ?? pattern].flat();
		if (path.split('?')[0].includes(':')) throw new Error(`route sweep: no path for ${pattern}`);
		return { pattern, path, ...options };
	});
}

/** The colors of the quadrant image fixtures (fixtures/images/README.md). */
const quadrantColors = { red: [255, 0, 0], green: [0, 255, 0], blue: [0, 0, 255], yellow: [255, 255, 0] };

/**
 * The quadrant color nearest to an RGB sample of a decoded quadrant image. A sample farther than
 * `tolerance` (Euclidean distance) from every quadrant color fails: the decoder then produced
 * something other than the fixture's pixels, which a nearest-color name would hide.
 */
export function quadrantColor([red, green, blue], tolerance = 96) {
	const [nearest] = Object.entries(quadrantColors)
		.map(([name, [r, g, b]]) => ({ name, distance: Math.hypot(red - r, green - g, blue - b) }))
		.sort((x, y) => x.distance - y.distance);
	if (nearest.distance > tolerance) throw new Error(`no quadrant color near rgb(${red}, ${green}, ${blue})`);
	return nearest.name;
}

/**
 * A plugin as the client keeps it once installed (ColdDeviceStorage `plugins`), with its source
 * frozen as the serialized AiScript 0.11 AST that the install page saves. It defines a pure
 * function and registers a note action that shows the function's result in a dialog; it calls
 * no API. Its source:
 *
 *   ### {
 *   	name: "matrix plugin"
 *   	version: "1.0.0"
 *   	author: "matrix"
 *   	description: "matrix plugin description"
 *   }
 *   @describe(note) {
 *   	#sum = (1 + 2)
 *   	`sum {sum} by {note.user.username}`
 *   }
 *   Plugin:register_note_action("matrix note action", @(note) {
 *   	Mk:dialog("matrix plugin", describe(note), "info")
 *   })
 */
export const matrixPlugin = {
	id: 'matrix-plugin', name: 'matrix plugin', version: '1.0.0', author: 'matrix', description: 'matrix plugin description',
	permissions: [], active: true, configData: {}, token: null,
	ast: [
		[22, null, [14, [['name', [11, 'matrix plugin']], ['version', [11, '1.0.0']], ['author', [11, 'matrix']], ['description', [11, 'matrix plugin description']]]]],
		[0, 'describe', null, [13, ['note'], [
			[0, 'sum', false, [2, 'Core:add', [[10, 1], [10, 2]]]],
			[19, ['sum ', [7, 'sum'], ' by ', [15, 'note', ['user', 'username']]]],
		]]],
		[2, 'Plugin:register_note_action', [[11, 'matrix note action'], [13, ['note'], [
			[2, 'Mk:dialog', [[11, 'matrix plugin'], [2, 'describe', [[7, 'note']]], [11, 'info']]],
		]]]],
	],
};

/**
 * Overlays of a viewer with matrixPlugin installed, on a note's detailed view: the note menu,
 * which lists the plugin's note action, and the dialog that the action opens.
 */
export function pluginOverlayCases({ notes }) {
	const path = `/notes/${notes['followee/public'].id}`;
	const noteMenu = { do: 'click', target: '.lxwezrsl > .article > .main > .footer > button.button:has(> i.fa-ellipsis-h)', ready: '.rrevdjwt', gone: '.rrevdjwt .pending' };
	return [
		{ name: 'plugin note menu', path, steps: [noteMenu], close: [{ do: 'click', target: '.qzhlnise:has(.rrevdjwt) > .bg' }] },
		{
			name: 'plugin note action', path,
			steps: [noteMenu, { do: 'click', target: '.rrevdjwt > button.item:has(> i.fa-plug)', ready: '.mk-dialog', gone: '.rrevdjwt' }],
			close: [{ do: 'click', target: '.mk-dialog > .buttons > button.primary' }],
		},
	];
}

/**
 * A page (Pages) whose script is pure AiScript without any API call: a sum, and a click counter
 * that the function of its button increases. A text block and the button show them through
 * variables that read the script's values, a text variable greets the visitor by user name, and
 * an image block shows `fileId`, a file of the page's author. The page's name has no id shape.
 */
export function matrixPageCase(fileId) {
	return {
		title: 'matrix page', name: 'matrix-page', summary: 'matrix page summary', font: 'sans-serif', alignCenter: false, hideTitleWhenPinned: false,
		variables: [
			{ id: 'matrix-var-sum', name: 'sum', type: 'aiScriptVar', value: 'sum' },
			{ id: 'matrix-var-clicks', name: 'clicks', type: 'aiScriptVar', value: 'clicks' },
			{ id: 'matrix-var-greeting', name: 'greeting', type: 'text', value: 'hello {USERNAME}' },
		],
		content: [
			{ id: 'matrix-text', type: 'text', text: 'sum {sum}, clicks {clicks}, {greeting}' },
			{
				id: 'matrix-section', type: 'section', title: 'matrix section', children: [
					{ id: 'matrix-button', type: 'button', text: 'bump {clicks}', primary: true, action: 'callAiScript', fn: 'bump' },
					{ id: 'matrix-image', type: 'image', fileId },
				],
			},
		],
		script: '#sum = (1 + 2)\n$clicks <- 0\n@bump() {\n\tclicks <- (clicks + 1)\n}\n',
	};
}
