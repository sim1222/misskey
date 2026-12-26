import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { fixture, root } from './harness.mjs';
import { Observations, appVersion, verifyBaseline } from './observations.mjs';
import { coverage } from './coverage.mjs';
import { iconClasses } from './icon-classes.mjs';
import { seedReadFixture } from './read-seed.mjs';
import { anchorSides, chartDerivedSelector, clockWidgets, clockWidgetSelector, datePattern, deckProfile, fixedChartValues, iconStyleForDigest, liveCases, liveSelectors, maskDates, maskUuids, matrixPageCase, matrixPlugin, mfmInlineProperties, mfmNoteText, mfmRoots, miauthPath, overlayCases, overlaySelector, pluginOverlayCases, pseudoProperties, quadrantColor, rawSeedPaths, reactionBarSelector, reactionCases, routerRoutes, routeSkips, routeVisits, screenEmojiName, sentFrameShapes, sparkleParticles, styleProperties, themeSelects, widgetSvgs } from './screen-cases.mjs';

/**
 * Screen matrix: renders the main client screens for several viewers, locales
 * and time zones and compares each rendered element's structure, own text and
 * computed style (without metrics that follow the machine's fonts) with
 * screen-matrix-baseline.json. Screenshots are kept as evidence and for
 * same-machine comparisons.
 */
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

const f = await fixture({ output: 'screen-matrix' });
const o = new Observations(f.base);
let completed = false;
let browser;
try {
	const seed = await seedReadFixture(f, o);
	const { users, notes, channels, lists, antennas } = seed;
	await delay(2500);
	await f.idle();
	const screenshots = resolve(f.output, 'screenshots');
	await mkdir(screenshots, { recursive: true });
	const elementsDirectory = resolve(f.output, 'elements');
	await mkdir(elementsDirectory, { recursive: true });
	const framesDirectory = resolve(f.output, 'ws-frames');
	await mkdir(framesDirectory, { recursive: true });
	browser = await chromium.launch({
		...(process.env.REGRESSION_CHROMIUM ? { executablePath: process.env.REGRESSION_CHROMIUM } : {}),
		headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'],
	});
	const me = async user => {
		const response = await fetch(`${f.base}/api/i`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ i: user.token }) });
		assert.equal(response.status, 200);
		return { ...await response.json(), token: user.token };
	};
	const serverInfo = { machine: 'matrix', os: 'linux', node: 'v0.0.0', psql: '0.0', redis: '0.0.0', cpu: { model: 'matrix', cores: 2 }, mem: { total: 1073741824 }, fs: { total: 1073741824, used: 536870912 }, net: { interface: 'eth0' } };
	const views = [
		{ name: 'viewer desktop en', user: users.viewer, locale: 'en-US', timezoneId: 'Asia/Tokyo', viewport: { width: 1280, height: 900 } },
		{ name: 'viewer desktop ja utc', user: users.viewer, locale: 'ja-JP', timezoneId: 'UTC', viewport: { width: 1280, height: 900 } },
		{ name: 'viewer mobile en', user: users.viewer, locale: 'en-US', timezoneId: 'Asia/Tokyo', viewport: { width: 390, height: 844 } },
		{ name: 'anonymous desktop en', user: null, locale: 'en-US', timezoneId: 'Asia/Tokyo', viewport: { width: 1280, height: 900 } },
		{ name: 'admin desktop en', user: users.admin, locale: 'en-US', timezoneId: 'Asia/Tokyo', viewport: { width: 1280, height: 900 } },
		// The client follows the device's color scheme by default.
		{ name: 'viewer desktop en dark', user: users.viewer, locale: 'en-US', timezoneId: 'Asia/Tokyo', viewport: { width: 1280, height: 900 }, colorScheme: 'dark' },
		{ name: 'viewer deck en', user: users.viewer, locale: 'en-US', timezoneId: 'Asia/Tokyo', viewport: { width: 1280, height: 900 }, ui: 'deck' },
	];
	const viewerScreens = [
		['home', '/'],
		['note public', `/notes/${notes['followee/public'].id}`],
		['note poll', `/notes/${notes['mutual/poll'].id}`],
		['note cw', `/notes/${notes['mutual/cw'].id}`],
		['note files', `/notes/${notes['followee/image'].id}`],
		['note quote', `/notes/${notes['mutual/quote-viewer'].id}`],
		['user', '/@mxfollowee'],
		['user following', '/@mxfollowee/following'],
		['explore', '/explore'],
		['notifications', '/my/notifications'],
		['lists', '/my/lists'],
		['list', `/my/lists/${lists.viewer.id}`],
		['antennas', '/my/antennas'],
		['drive', '/my/drive'],
		['channel', `/channels/${channels.followed.id}`],
		['tag', '/tags/matrix'],
		['settings', '/settings'],
		['settings profile', '/settings/profile'],
		['share', '/share?text=matrix%20share'],
		['not found', '/no-such-page'],
	];
	const screensFor = {
		'viewer desktop en': viewerScreens,
		'viewer desktop ja utc': viewerScreens.filter(([name]) => ['home', 'note poll', 'user', 'notifications', 'settings'].includes(name)),
		'viewer mobile en': viewerScreens.filter(([name]) => ['home', 'note public', 'user', 'notifications'].includes(name)),
		'anonymous desktop en': [['top', '/'], ['explore', '/explore'], ['about', '/about'], ['note public', `/notes/${notes['followee/public'].id}`], ['user', '/@mxfollowee']],
		'admin desktop en': [['admin', '/admin'], ['admin users', '/admin/users'], ['admin settings', '/admin/settings']],
		'viewer desktop en dark': viewerScreens.filter(([name]) => ['home', 'note poll', 'user', 'settings'].includes(name)),
		'viewer deck en': [['home', '/']],
	};
	// Other layouts and device classes, a fixed clock for the widgets and charts, and the built-in
	// themes. These views run after every other view (see the end), so no key recorded before them
	// moves. MFM animations are off in them: the stranger's MFM note, created late, reaches the
	// viewer's list and antenna, and its sparkle particles are placed at random. Lists load only
	// their first page: in the deck's short stacked columns, whether the "more" button scrolls into
	// view (and loads the next page) would follow the machine's font metrics.
	const deckProfileName = 'matrix';
	const deck = deckProfile(seed, clockWidgets);
	const viewerEn = { user: users.viewer, locale: 'en-US', timezoneId: 'Asia/Tokyo', viewport: { width: 1280, height: 900 }, store: { animatedMfm: false, enableInfiniteScroll: false } };
	// On a fixed clock (Date frozen, timers running) the widgets render the same on every run, so they are
	// shown; chart responses get fixed values (fixedChartValues), so the charts stay in the screenshots.
	const fixedClock = { clock: '2026-01-15T12:34:56.000Z', showWidgets: true, fixedCharts: true, accountStores: { base: { widgets: clockWidgets } } };
	const widgetsShown = { [clockWidgetSelector]: clockWidgets.length };
	const deckShown = { '.dnpfarvg': deck.columns.length, 'section.folder': deck.layout.filter(ids => ids.length > 1).length, ...widgetsShown };
	const deckView = ui => ({
		...viewerEn, ...fixedClock, name: `viewer ${ui} 1920 en`, ui, viewport: { width: 1920, height: 1080 },
		accountStores: { deck: { profile: deckProfileName } },
		screens: [['home', '/', { svg: widgetSvgs, expect: deckShown, charts: true }]],
	});
	// The client takes a smartphone from a mobile user agent; Pixel 5's screen is 393×851.
	const pixel5 = { userAgent: 'Mozilla/5.0 (Linux; Android 11; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36', isMobile: true, hasTouch: true };
	const notePublic = ['note public', `/notes/${notes['followee/public'].id}`];
	// The user page shows the user's activity chart at every width.
	const userCharted = ['user', '/@mxfollowee', { charts: true }];
	// The universal layout's root; the classic and zen layouts replace it.
	const universalRoot = '.dkgtipfy';
	const deviceViews = [
		deckView('deck'),
		// The old deck UI, selectable from the navigation, has its own components and reads the same profile.
		deckView('deckold'),
		// Between the mobile (500) and desktop (1100) widths: icon-only navigation, widgets in a drawer.
		{ ...viewerEn, ...fixedClock, name: 'viewer desktop 1024 en', viewport: { width: 1024, height: 900 }, screens: [['home', '/'], notePublic, userCharted] },
		{ ...viewerEn, ...fixedClock, name: 'viewer classic en', ui: 'classic', screens: [['home', '/', { svg: widgetSvgs, expect: { ...widgetsShown, '.gbhvwtnk': 1, [universalRoot]: 0 }, charts: true }], notePublic, userCharted] },
		// Zen mode applies when the query string is exactly `?zen`.
		{ ...viewerEn, name: 'viewer zen en', screens: [['home', '/?zen'], [notePublic[0], `${notePublic[1]}?zen`], ['user', '/@mxfollowee?zen']].map(([screen, path]) => [screen, path, { expect: { [universalRoot]: 0 } }]) },
		{ ...viewerEn, ...fixedClock, name: 'viewer pixel 5 en', viewport: { width: 393, height: 851 }, device: pixel5, screens: [['home', '/'], notePublic, userCharted, ['notifications', '/my/notifications']] },
		{ ...viewerEn, ...fixedClock, name: 'viewer desktop en fixed clock', screens: [['home', '/', { svg: widgetSvgs, expect: widgetsShown, charts: true }], userCharted, ['settings drive', '/settings/drive', { charts: true }]] },
		{ ...viewerEn, name: 'viewer desktop en themes', screens: [['settings theme', '/settings/theme', { themes: true }]] },
	];
	const icons = await iconClasses(resolve(root, 'packages/client/src'));
	// Screen comparison also runs this harness against the previous checkout.
	const fontPackage = JSON.parse(await readFile(resolve(root, 'packages/client/node_modules/@fortawesome/fontawesome-free/package.json'), 'utf8'));
	const iconMajor = Number(fontPackage.version.split('.')[0]);
	const iconFaces = [`900 16px "Font Awesome ${iconMajor} Free"`, `400 16px "Font Awesome ${iconMajor} Free"`, `400 16px "Font Awesome ${iconMajor} Brands"`];
	// Records the glyph, font family, weight and advance at 64px of every icon class the client source names, so an
	// icon that the bundled Font Awesome renames or drops shows even where no recorded screen uses it.
	// The icons are rendered in a hidden container outside #misskey_app, which is removed afterwards.
	const recordIconGlyphs = async page => {
		const { glyphs, loaded } = await page.evaluate(async ({ icons, faces }) => {
			const container = document.createElement('div');
			container.style.cssText = 'visibility:hidden;position:absolute;left:-9999px';
			for (const icon of icons) {
				const element = document.createElement('i');
				element.className = icon;
				element.style.fontSize = '64px';
				container.append(element);
			}
			document.body.append(container);
			try {
				// Lay the icons out so that their fonts start loading before waiting for them.
				void container.offsetWidth;
				await document.fonts.ready;
				const fonts = await Promise.all(faces.map(face => document.fonts.load(face)));
				// A computed content is "none", "normal" or a quoted CSS string that may carry escapes.
				const codePoints = content => {
					if (['none', 'normal'].includes(content)) return 'none';
					const string = /^"(.*)"$/su.exec(content)?.[1];
					if (string === undefined) return content;
					const text = string.replace(/\\([0-9a-fA-F]{1,6})\s?|\\(.)/gsu, (_, hex, character) => hex ? String.fromCodePoint(parseInt(hex, 16)) : character);
					return [...text].map(character => `U+${character.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`).join(' ');
				};
				return {
					glyphs: Object.fromEntries([...container.children].map(element => {
						const style = getComputedStyle(element, '::before');
						return [element.className, [codePoints(style.content), style.fontFamily, style.fontWeight, element.getBoundingClientRect().width]];
					})),
					loaded: Object.fromEntries(faces.map((face, index) => [face, fonts[index].length > 0 && document.fonts.check(face)])),
				};
			} finally {
				container.remove();
			}
		}, { icons: icons.icons, faces: iconFaces });
		o.record('screen icon glyphs', glyphs);
		o.record('screen icon fonts', { loaded, modifiers: icons.modifiers });
	};
	// Waits until the client has rendered the current route and its element count has settled.
	// Elements inside `ignore` (which keep coming and going) are not counted.
	const waitStable = async (page, ignore) => {
		await page.waitForFunction(() => (document.querySelector('#misskey_app')?.textContent?.trim().length ?? 0) > 10);
		await page.waitForLoadState('networkidle');
		await page.evaluate(() => document.fonts.ready);
		// A screen is ready when no loading spinner shows and the element count stops changing;
		// network idleness alone let the mobile timeline be recorded before it loaded.
		await page.waitForFunction(ignore => {
			const count = ignore ? [...document.querySelectorAll('#misskey_app *')].filter(element => !element.closest(ignore)).length : document.querySelectorAll('#misskey_app *').length;
			const loading = [...document.querySelectorAll('#misskey_app [class*="_spinner_"]')].some(element => element.getClientRects().length > 0);
			const transitioning = document.querySelector('#misskey_app [class*="-enter-active"], #misskey_app [class*="-leave-active"]') !== null;
			const state = window.__screenMatrixReady ??= { count: -1, stable: 0 };
			state.stable = !loading && !transitioning && count === state.count ? state.stable + 1 : 0;
			state.count = count;
			return state.stable >= 3;
		}, ignore ?? null, { polling: 250, timeout: 15000 });
		await page.evaluate(() => { delete window.__screenMatrixReady; });
	};
	// Records one rendered screen state: its element digests as an observation, and its readable
	// elements and a screenshot as evidence. With `rows: 'overlay'` the observation keeps only the
	// overlays opened since markOverlaysBefore (paths relative to each overlay root) and the focused
	// element; the screen below is already fixed by its own key. Evidence still covers the whole page.
	// With `canvas` the chart canvases stay in the screenshot (for views whose chart values are fixed).
	const captureState = async (page, name, { rows: mode, canvas = false } = {}) => {
		await page.evaluate(selector => {
			for (const element of document.querySelectorAll(selector)) {
				for (const node of element.childNodes) if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) node.textContent = 'CHART';
				element.classList.remove('isZero', 'isPlus', 'isMinus');
			}
		}, chartDerivedSelector);
		const { page: elements, overlay, activeElement } = await page.evaluate(({ properties, pseudoProperties, overlaySelector }) => {
			const walk = (element, path, rows) => {
				const style = getComputedStyle(element);
				if (style.display === 'none') return;
				const own = [...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent.trim()).filter(Boolean).join(' ');
				const pseudo = Object.fromEntries(['::before', '::after'].map(name => [name, getComputedStyle(element, name)])
					.filter(([, value]) => !['none', 'normal'].includes(value.content))
					.map(([name, value]) => [name, Object.fromEntries(pseudoProperties.map(property => [property, value.getPropertyValue(property)]))]));
				const state = {
					...('value' in element && ['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName) ? { value: element.value } : {}),
					...(element.tagName === 'INPUT' && ['checkbox', 'radio'].includes(element.type) ? { checked: element.checked } : {}),
					...(element.tagName === 'OPTION' ? { selected: element.selected } : {}),
					...(element.tagName === 'IMG' ? { loaded: element.complete && element.naturalWidth > 0 } : {}),
				};
				// Placeholders are left out: the post form picks a random one per render.
				rows.push({
					path, tag: element.tagName.toLowerCase(),
					classes: [...element.classList].sort().join(' '),
					text: element.closest('time') ? '<time>' : own,
					attributes: Object.fromEntries(['href', 'src', 'role', 'type', 'aria-label', 'disabled', 'title', 'alt'].filter(name => element.hasAttribute(name)).map(name => [name, element.closest('time') && name === 'title' ? '<time>' : element.getAttribute(name)])),
					state, pseudo,
					// Inputs size their padding from the measured width of a prefix or suffix (font dependent).
					style: Object.fromEntries(properties.map(name => [name, name.startsWith('padding-') && element.style.getPropertyValue(name) ? '<measured>' : style.getPropertyValue(name)])),
				});
				[...element.children].forEach((child, index) => walk(child, `${path}.${index}`, rows));
			};
			const rows = [];
			const app = document.querySelector('#misskey_app');
			if (app) walk(app, '0', rows);
			if (!overlaySelector) return { page: rows };
			const opened = [...document.querySelectorAll(overlaySelector)].filter(element => element.getClientRects().length > 0 && !element.hasAttribute('data-overlay-before'));
			const overlay = [];
			opened.filter(element => !opened.some(other => other !== element && other.contains(element))).forEach((root, index) => walk(root, `o${index}`, overlay));
			const active = document.activeElement;
			return { page: rows, overlay, activeElement: active ? { tag: active.tagName.toLowerCase(), classes: [...active.classList].sort().join(' ') } : null };
		}, { properties: styleProperties, pseudoProperties, overlaySelector: mode === 'overlay' ? overlaySelector : null });
		// Style values can carry URLs with the fixture's random port; titles and values can carry dates.
		// Sparkline gradients are referenced by ids generated per render.
		const volatile = text => maskUuids(maskDates(text));
		const masked = value => Object.fromEntries(Object.entries(o.normalize(value)).map(([key, item]) => [key, typeof item === 'string' ? volatile(item) : item]));
		const normalize = rows => rows.map(element => ({ ...element, text: maskDates(o.normalize(element.text)), attributes: masked(element.attributes), state: masked(element.state), pseudo: Object.fromEntries(Object.entries(element.pseudo).map(([name, value]) => [name, iconStyleForDigest(masked(value), iconMajor)])), style: iconStyleForDigest(masked(element.style), iconMajor) }));
		const normalized = normalize(elements);
		const recorded = overlay ? normalize(overlay) : normalized;
		let shownVue = null;
		if (name === 'admin desktop en admin') {
			const vue = JSON.parse(await readFile(resolve(root, 'packages/client/node_modules/vue/package.json'), 'utf8'));
			const label = recorded.findIndex(row => row.classes === 'label' && row.text === 'Vue');
			assert.notEqual(label, -1, 'Admin overview must show the Vue version');
			const version = recorded[label + 1];
			assert.equal(version?.text, vue.version, 'Admin overview must show the installed Vue version');
			// The original row digest includes the release number. Check the live version above before comparing the rest.
			version.text = '3.5.44';
			shownVue = vue.version;
		}
		if (overlay) assert.ok(recorded.length > 0, `${name}: no overlay opened`);
		const leaked = rawSeedPaths(recorded.flatMap(element => Object.values(element.attributes)));
		assert.deepEqual(leaked, [], `${name}: links with ids outside the seed`);
		const digests = recorded.map(element => [element.path, element.tag, element.classes, digest({ text: element.text, attributes: element.attributes, state: element.state, pseudo: element.pseudo, style: element.style })]);
		o.record(`screen ${name}`, overlay ? { activeElement, elements: digests } : digests);
		// Screenshots compare two builds in one job. Times and plain-text dates are replaced by fixed
		// text so they keep a stable width, and so is the Vue version on the admin overview, which is
		// checked above; identicons (keyed by user ids that differ between runs,
		// also behind /avatar/ redirects) and the activity charts are hidden from the picture only.
		// The page header measures its tab underline once at mount, so its width depends on whether
		// the icon font had loaded by then (v12 behavior); it is hidden too and its box is not compared.
		await page.addStyleTag({ content: `${canvas ? '' : 'canvas,'}img[src*="/identicon/"],img[src*="/avatar/"],.tabs>.highlight{visibility:hidden!important}` });
		// The post form picks a random placeholder per render.
		if (overlay) await page.addStyleTag({ content: '[data-cy-post-form-text]::placeholder{color:transparent!important}' });
		const aliasedIds = [...o.aliases.keys()].filter(key => /^[0-9a-z]{10}$/.test(key));
		const boxes = await page.evaluate(({ source, ids, version, vue }) => {
			const date = new RegExp(source, 'g');
			const idPattern = ids.length ? new RegExp(`\\b(?:${ids.join('|')})\\b`, 'g') : null;
			for (const time of document.querySelectorAll('#misskey_app time')) { time.textContent = 'TIME'; time.removeAttribute('title'); }
			const walker = document.createTreeWalker(document.querySelector('#misskey_app') ?? document.body, NodeFilter.SHOW_TEXT);
			for (let node = walker.nextNode(); node; node = walker.nextNode()) {
				// The version contains a date, so it goes first.
				let replaced = node.textContent.replaceAll(version, 'VERSION').replace(date, 'DATE');
				if (idPattern) replaced = replaced.replace(idPattern, '0000000000');
				if (vue && node.textContent === vue && node.parentElement.previousElementSibling?.textContent === 'Vue') replaced = '3.5.44';
				if (replaced !== node.textContent) node.textContent = replaced;
			}
			const rows = {};
			const walk = (element, path) => {
				if (getComputedStyle(element).display === 'none') return;
				const rect = element.getBoundingClientRect();
				rows[path] = [rect.x + scrollX, rect.y + scrollY, rect.width, rect.height].map(Math.round);
				[...element.children].forEach((child, index) => walk(child, `${path}.${index}`));
			};
			const app = document.querySelector('#misskey_app');
			if (app) walk(app, '0');
			return rows;
		}, { source: datePattern.source, ids: aliasedIds, version: appVersion, vue: shownVue });
		// The readable elements behind the digests, with their boxes for same-machine comparisons.
		await writeFile(resolve(elementsDirectory, `${name.replaceAll(' ', '_')}.json`), JSON.stringify(normalized.map(element => ({ ...element, rect: boxes[element.path] ?? null })), null, 1) + '\n');
		await page.screenshot({ path: resolve(screenshots, `${name.replaceAll(' ', '_')}.png`), fullPage: true });
	};
	// The frames that the page's streaming sockets (`buckets()`, one array per socket) have sent so far.
	// Frames queue until a socket opens, and a signed-in client always connects to its main channel,
	// so for a signed-in view this first waits for that connect.
	const sentFrames = async (buckets, signedIn) => {
		const isMainConnect = payload => {
			try {
				const { type, body } = JSON.parse(payload);
				return type === 'connect' && body?.channel === 'main';
			} catch { return false; }
		};
		for (const deadline = Date.now() + 5000; signedIn && !buckets().flat().some(isMainConnect) && Date.now() < deadline;) await delay(100);
		return buckets().flat();
	};
	// Records the shapes of the streaming frames one screen sent (sentFrameShapes), and the frames as
	// evidence. A notification marked read is named by its type, notifier and note.
	const recordSentFrames = async (name, payloads) => {
		const read = payloads.flatMap(payload => {
			try {
				const { type, body } = JSON.parse(payload);
				return type === 'readNotification' && typeof body?.id === 'string' ? [body.id] : [];
			} catch { return []; }
		});
		const { rows } = read.length ? await f.db.query('SELECT id, type, "notifierId", "noteId" FROM notification WHERE id = ANY($1)', [read]) : { rows: [] };
		const known = id => id == null ? '-' : o.aliases.get(id) ?? '<unknown>';
		const notifications = new Map(rows.map(row => [row.id, `${row.type} ${known(row.notifierId)} ${known(row.noteId)}`]));
		const { shapes, other } = sentFrameShapes(payloads, (kind, id) => kind === 'notification' ? notifications.get(id) : o.aliases.get(id));
		o.record(`screen ${name} ws sent`, shapes);
		await writeFile(resolve(framesDirectory, `${name.replaceAll(' ', '_')}.json`), JSON.stringify({ shapes, other, payloads }, null, 1) + '\n');
	};
	// MFM as rendered under each root matching `selector`: per element its path, tag, classes, own text,
	// link, image and input values, and the inline properties of mfmInlineProperties that are set.
	const mfmTree = async (page, selector) => {
		const { roots, rows } = await page.evaluate(({ selector, inline, skip }) => {
			const rows = [];
			const walk = (element, path) => {
				rows.push([
					path, element.localName, [...element.classList].sort().join(' '),
					[...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join(''),
					{
						...Object.fromEntries(['href', 'src', 'alt', 'title', 'target'].filter(name => element.hasAttribute(name)).map(name => [name, element.getAttribute(name)])),
						...(element.localName === 'input' ? { value: element.value } : {}),
					},
					Object.fromEntries(inline.map(name => [name, element.style?.getPropertyValue(name) ?? '']).filter(([, value]) => value)),
				]);
				[...element.children].forEach((child, index) => { if (!child.matches(skip)) walk(child, `${path}.${index}`); });
			};
			const roots = [...document.querySelectorAll(selector)];
			roots.forEach((root, index) => walk(root, String(index)));
			return { roots: roots.length, rows };
		}, { selector, inline: mfmInlineProperties, skip: sparkleParticles });
		assert.ok(roots > 0, `${selector}: no MFM rendered`);
		return rows;
	};
	// The reaction bar (by default the one of a note's detailed view): per reaction its button
	// classes, its icon (tag, classes, text, image and whether the image loaded) and its count.
	const reactionBar = async (page, selector = reactionBarSelector) => {
		const bars = await page.evaluate(selector => [...document.querySelectorAll(selector)].map(bar => [...bar.children].map(button => {
			const icon = button.querySelector('.icon');
			return {
				classes: [...button.classList].sort().join(' '),
				icon: icon && {
					tag: icon.localName, classes: [...icon.classList].sort().join(' '), text: icon.textContent,
					...Object.fromEntries(['src', 'alt', 'title'].filter(name => icon.hasAttribute(name)).map(name => [name, icon.getAttribute(name)])),
					...(icon.localName === 'img' ? { loaded: icon.complete && icon.naturalWidth > 0 } : {}),
				},
				count: button.querySelector('.count')?.textContent ?? null,
			};
		})), selector);
		assert.equal(bars.length, 1, `${selector}: reaction bars`);
		return bars[0];
	};
	// SVG drawings under each root matching `selector`: per element its path, tag, attributes and own
	// text. The computed-style digest cannot show their geometry (a clock hand's end, a chart's points).
	// Vue's scope attributes are left out; they follow the component's source.
	const svgTree = async (page, selector) => {
		const rows = await page.evaluate(selector => {
			const rows = [];
			const walk = (element, path) => {
				rows.push([
					path, element.localName,
					[...element.attributes].filter(({ name }) => !name.startsWith('data-v-')).map(({ name, value }) => [name, value]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
					[...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join('').trim(),
				]);
				[...element.children].forEach((child, index) => walk(child, `${path}.${index}`));
			};
			[...document.querySelectorAll(selector)].forEach((root, index) => walk(root, String(index)));
			return rows;
		}, selector);
		assert.ok(rows.length > 0, `${selector}: no SVG rendered`);
		return rows.map(([path, tag, attributes, text]) => [path, tag, attributes.map(([name, value]) => [name, maskUuids(value)]), text]);
	};
	// The chart requests of one screen (endpoint, method and parameters without the credential), as
	// sorted unique shapes.
	const chartShapes = requests => [...new Set(requests.map(request => JSON.stringify(o.normalize(request))))].sort().map(shape => JSON.parse(shape));
	// The ids of the built-in theme files. The files whose names start with `_` are the light and dark
	// bases that every theme extends; the client never applies them alone.
	const builtinThemeIds = async () => {
		const directory = resolve(root, 'packages/client/src/themes');
		const files = (await readdir(directory)).filter(file => file.endsWith('.json5') && !file.startsWith('_'));
		return Promise.all(files.map(async file => {
			const id = /^\s*id:\s*'([^']+)'/m.exec(await readFile(resolve(directory, file), 'utf8'))?.[1];
			assert.ok(id, `${file}: no theme id`);
			return id;
		}));
	};
	// Applies every built-in theme through the theme settings (light themes in light mode, then dark
	// themes in dark mode) and returns, per theme, the custom properties the client sets on the root
	// element. The client compiles and applies a theme when the selected theme changes, so the
	// selected one is chosen last, and each step waits for the compiled theme the client stores.
	const builtinThemes = async page => {
		const recorded = {};
		for (const [index, mode] of ['light', 'dark'].entries()) {
			if (mode === 'dark') {
				await page.evaluate(() => localStorage.removeItem('theme'));
				await page.emulateMedia({ colorScheme: 'dark' });
				await page.waitForFunction(() => localStorage.getItem('theme') !== null);
			}
			const { offered, selected } = await page.evaluate(({ selector, index }) => {
				const select = document.querySelectorAll(selector)[index];
				return { offered: [...select.options].map(option => [option.value, option.textContent.trim()]), selected: select.value };
			}, { selector: themeSelects, index });
			assert.ok(offered.some(([id]) => id === selected), `${mode}: selected theme ${selected} is not offered`);
			const themes = {};
			for (const [id] of [...offered.filter(([id]) => id !== selected), ...offered.filter(([id]) => id === selected)]) {
				await page.evaluate(({ selector, index, id }) => {
					localStorage.removeItem('theme');
					const select = document.querySelectorAll(selector)[index];
					select.value = id;
					select.dispatchEvent(new Event('change'));
				}, { selector: themeSelects, index, id });
				await page.waitForFunction(() => localStorage.getItem('theme') !== null);
				themes[id] = await page.evaluate(() => {
					const compiled = JSON.parse(localStorage.getItem('theme'));
					const style = getComputedStyle(document.documentElement);
					return { colorSchema: localStorage.getItem('colorSchema'), props: Object.fromEntries(Object.keys(compiled).sort().map(key => [key, style.getPropertyValue(`--${key}`).trim()])) };
				});
			}
			recorded[mode] = { offered, themes };
		}
		assert.deepEqual([...recorded.light.offered, ...recorded.dark.offered].map(([id]) => id).sort(), (await builtinThemeIds()).sort(), 'built-in themes offered by the theme settings');
		return recorded;
	};
	const overlays = overlayCases(seed);
	for (const overlay of overlays) assert.ok([...views, ...deviceViews].some(view => view.name === overlay.view), `${overlay.name}: unknown view ${overlay.view}`);
	// Performs one overlay case action through synthetic events only (see overlayCases); a target
	// must match exactly one visible element.
	const act = async (page, step) => {
		if (step.do === 'key') {
			if (step.blur) await page.evaluate(() => document.activeElement?.blur());
		} else {
			const matched = await page.evaluate(({ action, target, hit }) => {
				const visible = [...document.querySelectorAll(target)].filter(element => element.getClientRects().length > 0);
				if (visible.length !== 1) return visible.length;
				const [element] = visible;
				window.__overlayTarget = element;
				if (action === 'focusKey') {
					element.focus();
					return 1;
				}
				const rect = element.getBoundingClientRect();
				if (hit && document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) !== element) return 'another element at its center';
				element.dispatchEvent(new MouseEvent(action, { bubbles: true, cancelable: true, composed: true, view: window, button: action === 'contextmenu' ? 2 : 0, clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 }));
				return 1;
			}, { action: step.do, target: step.target, hit: step.hit ?? false });
			assert.equal(matched, 1, `${step.target}: visible matches`);
		}
		if (step.key) await page.keyboard.press(step.key);
	};
	// Marks the overlays already visible and counts the modals. The reaction picker stays mounted but
	// hidden once it has been mounted, so a hidden emoji picker is not counted: when the client mounts
	// it is not part of what an overlay case observes.
	const markOverlaysBefore = page => page.evaluate(selector => {
		for (const element of document.querySelectorAll(selector)) if (element.getClientRects().length > 0) element.setAttribute('data-overlay-before', '');
		const visible = element => element.getClientRects().length > 0;
		const modals = [...document.querySelectorAll('.qzhlnise')].filter(element => visible(element) || !element.querySelector('.omfetrab'));
		return { total: modals.length, visible: modals.filter(visible).length };
	}, overlaySelector);
	// MkModal sets `pointer-events: none` on its anchor (`src`) while it is open, the only trace of
	// the anchor in the document. Style changes are collected from here on with each element's
	// style before its first change, so elements that already had that style are not taken for anchors.
	const watchAnchors = page => page.evaluate(() => {
		const styled = new Map();
		const observer = new MutationObserver(records => { for (const record of records) if (!styled.has(record.target)) styled.set(record.target, record.oldValue ?? ''); });
		observer.observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['style'], attributeOldValue: true });
		window.__overlayAnchors = { styled, observer };
	});
	// Taken once the overlay has opened and before captureState rewrites texts: the anchors (tag,
	// classes, and how each relates to the element of the last action) and, per newly opened MkModal,
	// its type and transform origin (MkModal derives it from the sides of the anchor it opened on),
	// and for the only new popup of an overlay with one anchor, the sides that it opened on.
	const anchorState = async page => {
		const { anchors, modals } = await page.evaluate(() => {
			const { styled, observer } = window.__overlayAnchors;
			observer.disconnect();
			const target = window.__overlayTarget ?? null;
			const rect = element => { const { left, top, right, bottom } = element.getBoundingClientRect(); return { left, top, right, bottom }; };
			const relation = element => target === null ? 'no target' : element === target ? 'target' : element.contains(target) ? 'contains target' : target.contains(element) ? 'inside target' : 'other';
			const probe = document.createElement('div');
			const hadNone = style => { probe.setAttribute('style', style); return probe.style.pointerEvents === 'none'; };
			const anchors = [...styled]
				.filter(([element, before]) => element.isConnected && element.style.pointerEvents === 'none' && !hadNone(before) && !element.classList.contains('qzhlnise'))
				.map(([element]) => ({ tag: element.tagName.toLowerCase(), classes: [...element.classList].sort().join(' '), relation: relation(element), rect: rect(element) }));
			const modals = [...document.querySelectorAll('.qzhlnise')]
				.filter(element => element.getClientRects().length > 0 && !element.hasAttribute('data-overlay-before'))
				.map(root => {
					const content = root.querySelector(':scope > .content');
					const type = ['popup', 'drawer', 'dialog'].find(name => root.classList.contains(name)) ?? null;
					return { type: type === 'dialog' && content?.classList.contains('top') ? 'dialog:top' : type, transformOrigin: root.style.getPropertyValue('--transformOrigin'), rect: content ? rect(content) : null };
				});
			return { anchors, modals };
		});
		const popups = modals.filter(modal => modal.type === 'popup');
		const anchor = anchors.length === 1 && popups.length === 1 ? anchors[0].rect : null;
		return {
			anchors: anchors.map(({ rect, ...rest }) => rest),
			modals: modals.map(({ rect, ...rest }) => ({ ...rest, sides: anchor && rest.type === 'popup' && rect ? anchorSides(rect, anchor) : null })),
		};
	};
	// Modals close after a leave transition, so the closed state is polled: the modal counts are back
	// to `before` and no newly opened overlay remains visible.
	const overlayState = (page, before) => page.evaluate(({ selector, before }) => {
		const visible = element => element.getClientRects().length > 0;
		const modals = [...document.querySelectorAll('.qzhlnise')].filter(element => visible(element) || !element.querySelector('.omfetrab'));
		const qzhlnise = { total: modals.length, visible: modals.filter(visible).length };
		const leftovers = [...document.querySelectorAll(selector)].filter(element => visible(element) && !element.hasAttribute('data-overlay-before')).map(element => [...element.classList].sort().join(' '));
		return { qzhlnise, leftovers, closed: qzhlnise.total === before.total && qzhlnise.visible === before.visible && leftovers.length === 0 };
	}, { selector: overlaySelector, before });
	const waitClosed = async (page, before, timeout) => {
		for (const deadline = Date.now() + timeout; ; await delay(250)) {
			const state = await overlayState(page, before);
			if (state.closed || Date.now() > deadline) return state;
		}
	};
	const runOverlay = async (page, view, overlay) => {
		const name = `${view.name} overlay ${overlay.name}`;
		// A fresh page per case also restarts the client's z-index counter.
		await page.goto(f.base + overlay.path);
		await waitStable(page);
		await f.idle();
		const before = await markOverlaysBefore(page);
		await watchAnchors(page);
		for (const step of overlay.steps) {
			await act(page, step);
			await page.waitForFunction(({ ready, gone, images }) => {
				const visible = element => element.getClientRects().length > 0;
				const shown = [...document.querySelectorAll(ready)].filter(visible);
				if (shown.length === 0) return false;
				if (gone && [...document.querySelectorAll(gone)].some(visible)) return false;
				return !images || shown.every(element => [...element.querySelectorAll('img')].every(image => image.complete));
			}, { ready: step.ready, gone: step.gone ?? null, images: step.images ?? false }, { polling: 100, timeout: 15000 });
			await waitStable(page);
			await f.idle();
		}
		o.record(`screen ${name} anchor`, await anchorState(page));
		await captureState(page, name, { rows: 'overlay', canvas: view.fixedCharts ?? false });
		for (const step of overlay.close) {
			await act(page, step);
			if (step.gone) await page.waitForFunction(gone => ![...document.querySelectorAll(gone)].some(element => element.getClientRects().length > 0), step.gone, { polling: 100, timeout: 15000 });
		}
		let state = await waitClosed(page, before, overlay.fallback ? 2000 : 15000);
		let closedBy = state.closed ? 'close' : null;
		if (!state.closed && overlay.fallback) {
			await act(page, overlay.fallback);
			state = await waitClosed(page, before, 15000);
			closedBy = state.closed ? 'fallback' : null;
		}
		const { qzhlnise, leftovers } = state;
		o.record(`screen ${name} closed`, { closedBy, before, qzhlnise, leftovers });
		if (overlay.survives) {
			await f.idle();
			const response = await fetch(`${f.base}/api/notes/show`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ i: view.user.token, noteId: overlay.survives }) });
			assert.equal(response.status, 200, `${name}: the note must survive a cancelled confirmation`);
		}
	};
	// The keys of runLive's partial states (all but its final screen), left out of the screen count.
	const liveStates = new Set();
	// Live updates on the open home timeline of `view` (liveCases): other accounts, and the viewer
	// through the API as from another device, write while the page stays open, and each state is
	// recorded once the page shows it. Waits are on DOM conditions, sent frames or rows, never on
	// time, and a note is updated only after the page has sent its subscription (`s` or `sr`).
	// captureState runs once, on the final state: it rewrites times and adds styles, and its
	// full-page screenshot would bring the scrolled-down timeline back to its top.
	const runLive = async (page, view, sockets) => {
		const { tools } = seed;
		const step = name => `${view.name} ${name}`;
		// Every id in a live state must have an alias (tools.post gives the notes theirs).
		const record = (name, value) => {
			const key = `screen ${step(name)}`;
			o.record(key, value);
			liveStates.add(key);
			const recorded = JSON.stringify(o.values[key]);
			assert.ok(!recorded.includes('<id-'), `${key}: ids without an alias`);
			assert.deepEqual(rawSeedPaths([recorded]), [], `${key}: links with ids outside the seed`);
		};
		const until = (name, predicate, arg) => page.waitForFunction(predicate, arg, { polling: 100, timeout: 15000 }).catch(error => { throw new Error(`${step(name)}: ${error.message}`); });
		const parsed = payload => { try { return JSON.parse(payload) ?? {}; } catch { return {}; } };
		const waitSent = async (name, match) => {
			for (const deadline = Date.now() + 15000; !sockets.flat().some(payload => match(parsed(payload))); await delay(100)) assert.ok(Date.now() < deadline, `${step(name)}: frame not sent`);
		};
		const subscribed = note => waitSent(`subscription to ${o.aliases.get(note.id)}`, ({ type, body }) => ['s', 'sr'].includes(type) && body?.id === note.id);
		const offsets = sockets.map(frames => frames.length);
		const header = ':scope > .article > .main > .kkwtjztg > .info > .created-at';
		// Per item of the timeline's list, in order: the note its header links to, whether it shows and its text.
		const timeline = () => page.evaluate(({ items, header }) => [...document.querySelectorAll(items)].map(item => ({
			note: item.querySelector(header)?.getAttribute('href') ?? null,
			shown: item.getClientRects().length > 0,
			text: (item.querySelector(':scope > .article > .main > .body > .content > .text') ?? item).textContent.replace(/\s+/g, ' ').trim(),
		})), { items: liveSelectors.items, header });
		const arrived = (name, note) => until(name, ({ items, header, href }) => document.querySelector(items)?.querySelector(header)?.getAttribute('href') === href, { items: liveSelectors.items, header, href: `/notes/${note.id}` });
		const footer = note => `${liveSelectors.note(note.id)} > .article > .main > .footer`;
		// A note's reaction bar, whether the bar shows (it hides when empty) and the footer's react button (classes, icon).
		const reactions = async note => ({
			bar: await reactionBar(page, `${footer(note)} > .tdflqwzn`),
			...await page.evaluate(selector => {
				const element = document.querySelector(selector);
				const button = element.querySelector(':scope > button.button:has(> i.fa-plus, > i.fa-minus)');
				return {
					shown: element.querySelector(':scope > .tdflqwzn').getClientRects().length > 0,
					reactButton: [[...button.classList].sort().join(' '), [...button.querySelector(':scope > i').classList].sort().join(' ')],
				};
			}, footer(note)),
		});
		// Until the bar has one button per reaction of `present` (their images settled) and the react
		// button shows whether the viewer's own reaction is among them.
		const reactionsShown = (name, note, present) => until(name, ({ selector, count, mine }) => {
			const element = document.querySelector(selector);
			if (element === null) return false;
			const buttons = [...element.querySelectorAll(':scope > .tdflqwzn > .hkzvhatu')];
			return buttons.length === count && buttons.every(button => [...button.querySelectorAll('img')].every(image => image.complete)) && (element.querySelector(':scope > button.reacted') !== null) === mine;
		}, { selector: footer(note), count: present.length, mine: present.some(([user]) => users[user].id === view.user.id) });
		// The "new notes" button and its wrapper: classes, text and a digest of their computed styles.
		const banner = async () => {
			const state = await page.evaluate(({ selector, properties }) => {
				const button = document.querySelector(selector);
				const describe = element => ({ classes: [...element.classList].sort().join(' '), style: Object.fromEntries(properties.map(name => [name, getComputedStyle(element).getPropertyValue(name)])) });
				return button && { wrapper: describe(button.parentElement), button: { ...describe(button), text: button.textContent.trim() } };
			}, { selector: liveSelectors.banner, properties: styleProperties });
			return state && { wrapper: { ...state.wrapper, style: digest(state.wrapper.style) }, button: { ...state.button, style: digest(state.button.style) } };
		};
		// Scrolls the list's scroll container (as the client finds it: the nearest ancestor of the list's
		// root that scrolls, else the window) to `top`, by default 200px past the root's offsetTop. The
		// client shows an arriving note only while that position is at most the root's offsetTop
		// (isTopVisible) and queues it otherwise.
		const scrollList = top => page.evaluate(({ list, top }) => {
			const root = document.querySelector(list).parentElement;
			let container = root;
			while (container !== null && container.tagName !== 'HTML' && !['scroll', 'auto'].includes(getComputedStyle(container).overflowY)) container = container.parentElement;
			if (container?.tagName === 'HTML') container = null;
			(container ?? window).scrollTo({ top: top ?? root.offsetTop + 200, behavior: 'instant' });
			return { container: container ? [container.localName, ...[...container.classList].sort()].join('.') : 'window', topVisible: (container ? container.scrollTop : window.scrollY) <= root.offsetTop };
		}, { list: liveSelectors.list, top });

		await waitSent('home timeline connection', ({ type, body }) => type === 'connect' && body?.channel === 'homeTimeline');
		record('timeline', await timeline());

		const note = await tools.post('screen:live/note', users.followee, { text: liveCases.note });
		await arrived('note arrived', note);
		record('note arrived', await timeline());
		await subscribed(note);
		const present = [];
		for (const [user, reaction] of liveCases.reactions) {
			await tools.call('notes/reactions/create', { noteId: note.id, reaction }, users[user]);
			present.push([user, reaction]);
			await reactionsShown(`reacted by ${user}`, note, present);
			record(`reacted by ${user}`, await reactions(note));
		}
		while (present.length > 0) {
			const [user] = present.pop();
			await tools.call('notes/reactions/delete', { noteId: note.id }, users[user]);
			await reactionsShown(`unreacted by ${user}`, note, present);
			record(`unreacted by ${user}`, await reactions(note));
		}

		const pollNote = await tools.post('screen:live/poll', users.followee, { text: liveCases.poll.text, poll: { choices: liveCases.poll.choices } });
		await arrived('poll arrived', pollNote);
		await subscribed(pollNote);
		const poll = `${liveSelectors.note(pollNote.id)} > .article > .main > .body > .content > .tivcixzd`;
		for (const [user, choice] of liveCases.poll.votes) {
			const before = await page.evaluate(selector => document.querySelector(`${selector} > p > span`)?.textContent ?? null, poll);
			assert.ok(before, `${step('poll')}: no vote total`);
			await tools.call('notes/polls/vote', { noteId: pollNote.id, choice }, users[user]);
			// The results stay hidden until the viewer votes on this page, so the total is what always changes.
			await until(`poll voted by ${user}`, ({ selector, before }) => {
				const total = document.querySelector(`${selector} > p > span`)?.textContent;
				return total != null && total !== before;
			}, { selector: poll, before });
			// The poll's classes and, per choice, its classes, text (with the count once results show) and result bar width.
			record(`poll voted by ${user}`, await page.evaluate(selector => {
				const text = element => element ? element.textContent.replace(/\s+/g, ' ').trim() : null;
				const root = document.querySelector(selector);
				return {
					classes: [...root.classList].sort().join(' '),
					choices: [...root.querySelectorAll(':scope > ul > li')].map(choice => ({ classes: [...choice.classList].sort().join(' '), text: text(choice.querySelector(':scope > span')), result: choice.querySelector(':scope > .backdrop')?.style.width ?? null })),
					footer: text(root.querySelector(':scope > p')),
				};
			}, poll));
		}

		await tools.call('notes/delete', { noteId: note.id }, users.followee);
		// A deleted note stays in the list, hidden.
		await until('note deleted', selector => {
			const element = document.querySelector(selector);
			return element !== null && element.getClientRects().length === 0;
		}, liveSelectors.note(note.id));
		record('note deleted', await timeline());

		// The toast leaves on a timer, so the wait itself takes its rows (once two polls in a row read
		// the same), and it starts before the post.
		const toast = until('mention toast', selector => {
			const root = document.querySelector(selector);
			if (!root?.querySelector('.qglefbjs > .tail > .text') || root.querySelector('[class*="-enter-"]')) return null;
			const rows = [];
			const walk = (element, path) => {
				if (getComputedStyle(element).display === 'none') return;
				rows.push([
					path, element.localName, [...element.classList].sort().join(' '),
					[...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent.trim()).filter(Boolean).join(' '),
					Object.fromEntries(['href', 'src', 'alt', 'title'].filter(name => element.hasAttribute(name)).map(name => [name, element.getAttribute(name)])),
				]);
				[...element.children].forEach((child, index) => walk(child, `${path}.${index}`));
			};
			walk(root, '0');
			const read = JSON.stringify(rows);
			const settled = window.__screenMatrixToast === read;
			window.__screenMatrixToast = read;
			return settled ? rows : null;
		}, liveSelectors.toast);
		toast.catch(() => {});
		const mention = await tools.post('screen:live/mention', users.followee, { text: liveCases.mention });
		const toastRows = await (await toast).jsonValue();
		await page.evaluate(() => { delete window.__screenMatrixToast; });
		await arrived('mention arrived', mention);
		// The page marks the notification it shows as a toast read.
		const { rows: [notification] } = await f.db.query('SELECT id, type, "notifierId", "noteId" FROM notification WHERE "notifieeId" = $1 AND "noteId" = $2', [view.user.id, mention.id]);
		assert.ok(notification, `${step('mention')}: no notification`);
		let isRead = false;
		for (const deadline = Date.now() + 15000; !isRead && Date.now() < deadline; await delay(100)) ({ rows: [{ isRead }] } = await f.db.query('SELECT "isRead" FROM notification WHERE id = $1', [notification.id]));
		record('mention', { toast: toastRows, notification: { type: notification.type, notifierId: notification.notifierId, noteId: notification.noteId, isRead } });

		const scroll = await scrollList();
		assert.equal(scroll.topVisible, false, `${step('queued')}: the list's top is still in view`);
		const queued = await tools.post('screen:live/queued', users.followee, { text: liveCases.queued });
		await until('queued', ({ banner, note }) => document.querySelector(banner) !== null || document.querySelector(note) !== null, { banner: liveSelectors.banner, note: liveSelectors.note(queued.id) });
		record('queued', { scroll, banner: await banner(), timeline: await timeline() });
		await act(page, { do: 'click', target: liveSelectors.banner });
		await until('queue shown', ({ banner, items, header, href }) => document.querySelector(banner) === null && document.querySelector(items)?.querySelector(header)?.getAttribute('href') === href, { banner: liveSelectors.banner, items: liveSelectors.items, header, href: `/notes/${queued.id}` });
		record('queue shown', { banner: await banner(), timeline: await timeline() });

		await until('toast closed', selector => document.querySelector(selector) === null, liveSelectors.toast);
		await scrollList(0);
		await waitStable(page);
		await f.idle();
		// Read before captureState, as for every screen.
		const updates = sockets.flatMap((frames, index) => frames.slice(offsets[index] ?? 0));
		await captureState(page, step('final'));
		await recordSentFrames(step('updates'), updates);
	};
	// Renders one view: each screen (`[name, path, observe]`, see below), then the view's overlays.
	// `observe` may add `mfm` (a selector of MFM roots whose mfmTree is recorded), `reactions` (records
	// the reaction bar), `svg` (a selector of SVG roots whose svgTree is recorded), `themes` (records
	// builtinThemes after the screen), `expect` (selector → number of elements that must exist once the
	// screen is stable), `charts` (with `fixedCharts`: the screen must request at least one chart),
	// `digest: false` (no element digests or screenshot) and `unstable` (elements that waitStable does
	// not count).
	// Besides the context's locale, time zone, viewport and color scheme, a view may set `device`
	// (more context options), `ui`, `store` and `accountStores` (client settings), `clock` (a time
	// that Date keeps), `showWidgets` (the widget column and drawer are not hidden) and `fixedCharts`
	// (chart responses get fixedChartValues, chart requests are recorded, canvases stay in screenshots).
	// `deviceStorage` sets client settings kept per device outside the store (ColdDeviceStorage,
	// `miux:<key>`), and `live` runs runLive on the last screen's page before the view's error keys.
	// `interact(page)` runs after `live`, on the same page and also before the error keys, and
	// `overlays` adds overlay cases of the view's own (overlayCases' shape without `view`).
	const runView = async (view, screens) => {
		const context = await browser.newContext({ ...view.device, locale: view.locale, timezoneId: view.timezoneId, viewport: view.viewport, deviceScaleFactor: 1, reducedMotion: 'reduce', colorScheme: view.colorScheme ?? 'light' });
		// setFixedTime freezes Date and keeps timers running: with install alone the fake clock would keep
		// ticking from its start, and pausing it would also stop the timers the client needs.
		if (view.clock) await context.clock.setFixedTime(view.clock);
		const account = view.user ? await me(view.user) : null;
		const lang = view.locale === 'ja-JP' ? 'ja-JP' : 'en-US';
		await context.addInitScript(({ account, lang, ui, store, accountStores, deviceStorage, showWidgets }) => {
			if (account) localStorage.setItem('account', JSON.stringify(account));
			localStorage.setItem('lang', lang);
			if (ui) localStorage.setItem('ui', ui);
			if (deviceStorage) for (const [key, value] of Object.entries(deviceStorage)) localStorage.setItem(`miux:${key}`, JSON.stringify(value));
			// Device settings of the client store (pizzax `base`), over what the client has saved.
			if (store) localStorage.setItem('pizzax::base', JSON.stringify({ ...JSON.parse(localStorage.getItem('pizzax::base') ?? '{}'), ...store }));
			// Device settings per account of client stores (pizzax `<key>::<account id>`: widgets, the deck profile).
			if (account && accountStores) {
				for (const [key, settings] of Object.entries(accountStores)) {
					const item = `pizzax::${key}::${account.id}`;
					localStorage.setItem(item, JSON.stringify({ ...JSON.parse(localStorage.getItem(item) ?? '{}'), ...settings }));
				}
			}
			document.addEventListener('DOMContentLoaded', () => {
				const style = document.createElement('style');
				// The widget column shows today's date, the day's progress and hourly trends, which follow the clock.
				style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}' + (showWidgets ? '' : '#misskey_app .widgets,#misskey_app .widgetsDrawer{display:none!important}');
				document.head.append(style);
			});
		}, { account, lang, ui: view.ui, store: view.store, accountStores: view.accountStores, deviceStorage: view.deviceStorage, showWidgets: view.showWidgets ?? false });
		const chartRequests = [];
		const fixedChart = async (route, url) => {
			const request = route.request();
			const params = request.method() === 'GET' ? Object.fromEntries(url.searchParams) : { ...request.postDataJSON() };
			delete params.i;
			chartRequests.push({ method: request.method(), endpoint: url.pathname.slice('/api/'.length), params });
			const response = await route.fetch();
			if (response.status() !== 200) return route.fulfill({ response });
			// The body changes length, so the server's length (and any encoding) must not be passed on.
			const headers = response.headers();
			delete headers['content-length'];
			delete headers['content-encoding'];
			return route.fulfill({ status: 200, headers, json: fixedChartValues(await response.json()) });
		};
		await context.route('**/*', route => {
			const url = new URL(route.request().url());
			// The admin overview shows the machine's host name, memory, disks and versions.
			if (url.origin === f.base && url.pathname === '/api/admin/server-info') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverInfo) });
			if (view.fixedCharts && url.origin === f.base && url.pathname.startsWith('/api/charts/')) return fixedChart(route, url);
			return url.origin === f.base || ['data:', 'blob:'].includes(url.protocol) ? route.continue() : route.abort();
		});
		const page = await context.newPage();
		page.setDefaultTimeout(20000);
		const errors = [];
		const failures = [];
		page.on('pageerror', error => errors.push(error.message));
		page.on('console', message => { if (message.type() === 'error') errors.push(`console: ${message.text().replaceAll(f.base, '<instance>')}`); });
		page.on('response', response => { if (response.url().startsWith(f.base) && response.status() >= 400) failures.push(`${response.status()} ${o.normalize(new URL(response.url()).pathname)}`); });
		page.on('requestfailed', request => { if (request.url().startsWith(f.base)) failures.push(`failed ${o.normalize(new URL(request.url()).pathname)}`); });
		// Streaming frames are kept per socket, so a frame from a page that is already gone never
		// counts for the next screen.
		const sockets = [];
		page.on('websocket', socket => {
			if (new URL(socket.url()).pathname !== '/streaming') return;
			const frames = [];
			sockets.push(frames);
			socket.on('framesent', ({ payload }) => frames.push(typeof payload === 'string' ? payload : payload.toString('utf8')));
		});
		for (const [screen, path, observe = {}] of screens) {
			const name = `${view.name} ${screen}`;
			const opened = sockets.length;
			const charted = chartRequests.length;
			await page.goto(f.base + path);
			await waitStable(page, observe.unstable);
			await f.idle();
			if (view.clock) assert.equal(await page.evaluate(() => Date.now()), Date.parse(view.clock), `${name}: the clock is not fixed`);
			for (const [selector, count] of Object.entries(observe.expect ?? {})) assert.equal(await page.locator(selector).count(), count, `${name}: ${selector}`);
			// Read before captureState, whose full-page screenshot brings content below the fold into view.
			const sent = await sentFrames(() => sockets.slice(opened), Boolean(view.user));
			const mfm = observe.mfm ? await mfmTree(page, observe.mfm) : null;
			const bar = observe.reactions ? await reactionBar(page) : null;
			const svg = observe.svg ? await svgTree(page, observe.svg) : null;
			if (observe.digest !== false) await captureState(page, name, { canvas: view.fixedCharts ?? false });
			if (mfm) o.record(`screen ${name} mfm tree`, mfm);
			if (bar) o.record(`screen ${name} reaction bar`, bar);
			if (svg) o.record(`screen ${name} svg`, svg);
			if (view.fixedCharts) {
				const requests = chartRequests.slice(charted);
				// Without a request the screen's charts would show the server's own, time-dependent values.
				if (observe.charts) assert.ok(requests.length > 0, `${name}: no chart request got fixed values`);
				o.record(`screen ${name} chart requests`, chartShapes(requests));
			}
			if (observe.themes) o.record(`screen ${name} themes`, await builtinThemes(page));
			await recordSentFrames(name, sent);
		}
		if (view.live) await runLive(page, view, sockets);
		if (view.interact) await view.interact(page);
		// Chart canvases raise the same error a timing-dependent number of times, so only distinct messages count.
		o.record(`screen ${view.name} page errors`, [...new Set(errors)].sort());
		o.record(`screen ${view.name} failed requests`, [...new Set(failures)].sort());
		// The glyph probe runs on the last screen's document, before any overlay opens.
		if (view.name === 'viewer desktop en') await recordIconGlyphs(page);
		// Overlays run after the view's screens and keep their own error keys, so the keys above stay as they were.
		const viewOverlays = [...overlays.filter(overlay => overlay.view === view.name), ...(view.overlays ?? [])];
		if (viewOverlays.length > 0) {
			errors.length = 0;
			failures.length = 0;
			for (const overlay of viewOverlays) await runOverlay(page, view, overlay);
			o.record(`screen ${view.name} overlay page errors`, [...new Set(errors)].sort());
			o.record(`screen ${view.name} overlay failed requests`, [...new Set(failures)].sort());
		}
		await context.close();
	};
	for (const view of views) await runView(view, screensFor[view.name]);

	// Screen-only data, created after every view above has been recorded so that none of their keys
	// moves: a local custom emoji (named after its file), a note with the MFM inputs of mfmNoteText and
	// a note with the reactions of reactionCases. Both notes are home notes, off the public timelines.
	const { call, post, upload } = seed.tools;
	const emojiFile = await upload('admin/emoji', users.admin, await readFile(resolve(root, 'packages/backend/test/resources/with-alpha.png')), 'image/png', `${screenEmojiName}.png`);
	await call('admin/emoji/add', { fileId: emojiFile.id }, users.admin);
	const mfmNote = await post('stranger/mfm', users.stranger, { text: mfmNoteText, visibility: 'home' });
	const reactionNote = await post('followee/reactions', users.followee, { text: 'reactions', visibility: 'home' });
	for (const [user, reaction] of reactionCases) await call('notes/reactions/create', { noteId: reactionNote.id, reaction }, users[user]);
	const reacted = await call('notes/show', { noteId: reactionNote.id }, users.viewer);
	// The reactions as stored: variation selectors removed outside ZWJ sequences, unknown custom emoji replaced.
	o.record('screen seed reaction note', { reactions: reacted.reactions, myReaction: reacted.myReaction, emojis: reacted.emojis });
	const desktop = { user: users.viewer, locale: 'en-US', timezoneId: 'Asia/Tokyo', viewport: { width: 1280, height: 900 } };
	// The cheat sheet previews the instance's first custom emoji, read once when the page opens. The
	// client mounts before its instance metadata arrives on a context's first load, so the cheat sheet
	// comes second and reads the metadata the first load cached.
	const lateViews = [
		// MFM without animations (the client store's animatedMfm off): sparkle renders its content only.
		{
			...desktop, name: 'viewer desktop en static mfm', store: { animatedMfm: false },
			screens: [['note mfm', `/notes/${mfmNote.id}`, { mfm: mfmRoots.note }], ['cheat sheet', '/mfm-cheat-sheet', { mfm: mfmRoots.cheatSheet }]],
		},
		// Default settings. MFM animations are written inline (the matrix's stylesheet stops them), and
		// sparkle particles are placed at random, so these screens keep only their MFM trees.
		{
			...desktop, name: 'viewer desktop en late',
			screens: [
				['note mfm', `/notes/${mfmNote.id}`, { mfm: mfmRoots.note, digest: false, unstable: sparkleParticles }],
				['cheat sheet', '/mfm-cheat-sheet', { mfm: mfmRoots.cheatSheet, digest: false, unstable: sparkleParticles }],
				['note reactions', `/notes/${reactionNote.id}`, { reactions: true }],
			],
		},
	];
	for (const view of lateViews) await runView(view, view.screens);

	// The views of deviceViews (defined at the top), last. The deck profile is written to the viewer's
	// registry only now and under its own name; the deck view above loads (and saves) the default one.
	await call('i/registry/set', { scope: ['client', 'deck', 'profiles'], key: deckProfileName, value: deck }, users.viewer);
	for (const view of deviceViews) await runView(view, view.screens);
	// Live updates over the streaming connection (runLive), after every other view: they write notes,
	// reactions and votes that the screens above would show. The timeline loads only its first page,
	// the viewport is short so that the list can scroll past its top, and sounds are off: the timeline
	// and the toast play one per arrival, and whether a page may start audio without a user gesture
	// depends on the browser.
	const liveView = {
		...viewerEn, name: 'viewer desktop en live', viewport: { width: 1280, height: 600 }, deviceStorage: { sound_masterVolume: 0 }, live: true,
		screens: [['home', '/', { digest: false, expect: { [liveSelectors.list]: 1 } }]],
	};
	await runView(liveView, liveView.screens);

	// The derivative orientation (H2-3) and the route sweep, key screens, Pages, plugin and media
	// UI (C4) run after every view above and record keys of their own only. Every entity they
	// create gets an alias, so no key above moves and no id label shows; recordFact checks that.
	const factKeys = new Set();
	const recordFact = (name, value) => {
		const key = `screen ${name}`;
		o.record(key, value);
		factKeys.add(key);
		const recorded = JSON.stringify(o.values[key]);
		assert.ok(!recorded.includes('<id-'), `${key}: ids without an alias`);
		assert.deepEqual(rawSeedPaths([recorded]), [], `${key}: links with ids outside the seed`);
	};
	const waitFor = (page, label, predicate, arg) => page.waitForFunction(predicate, arg, { polling: 100, timeout: 15000 }).catch(error => { throw new Error(`${label}: ${error.message}`); });
	const imageFixture = name => resolve(root, 'scripts/regression/fixtures/images', name);
	// Decodes the image at `url` in Chromium (createImageBitmap with `imageOrientation`, drawn on an
	// OffscreenCanvas) and names the quadrant color (quadrantColor) at each corner, 10% inside the
	// edges, in the order top left, top right, bottom left, bottom right. A decoder that rejects the
	// option is recorded by the error's name; a missing derivative (no URL) is null.
	const decoder = await browser.newPage();
	const corners = async (url, imageOrientation = 'from-image') => {
		if (url == null) return null;
		const response = await fetch(url);
		assert.equal(response.status, 200, `${o.normalize(url)}: status`);
		const data = Buffer.from(await response.arrayBuffer()).toString('base64');
		const decoded = await decoder.evaluate(async ({ data, type, imageOrientation }) => {
			const blob = new Blob([Uint8Array.from(atob(data), character => character.charCodeAt(0))], { type });
			let bitmap;
			try {
				bitmap = await createImageBitmap(blob, { imageOrientation });
			} catch (error) {
				return { error: error.name };
			}
			const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
			const context = canvas.getContext('2d');
			context.drawImage(bitmap, 0, 0);
			const [left, top] = [bitmap.width, bitmap.height].map(size => Math.floor(size * 0.1));
			const [right, bottom] = [bitmap.width - 1 - left, bitmap.height - 1 - top];
			return { samples: [[left, top], [right, top], [left, bottom], [right, bottom]].map(([x, y]) => [...context.getImageData(x, y, 1, 1).data.slice(0, 3)]) };
		}, { data, type: response.headers.get('content-type') ?? '', imageOrientation });
		return decoded.error ? decoded : decoded.samples.map(sample => quadrantColor(sample));
	};

	// H2-3: how Chromium shows the original and the derivatives (thumbnail, web-public) of a JPEG
	// whose Exif orientation turns its stored pixels, against the same pixels as a PNG without
	// metadata (`reference`). The original is decoded with and without applying the orientation.
	const orientJpg = await upload('screen:orient-jpg', users.admin, await readFile(imageFixture('quadrants-orient6-gps.jpg')), 'image/jpeg', 'quadrants-orient6-gps.jpg');
	const orientPng = await upload('screen:orient-png', users.admin, await readFile(imageFixture('quadrants.png')), 'image/png', 'quadrants.png');
	const storedUrls = async file => (await f.db.query('SELECT url, "thumbnailUrl", "webpublicUrl" FROM drive_file WHERE id = $1', [file.id])).rows[0];
	const jpgUrls = await storedUrls(orientJpg);
	const pngUrls = await storedUrls(orientPng);
	recordFact('derivative orientation', {
		reference: await corners(pngUrls.url),
		originalNone: await corners(jpgUrls.url, 'none'),
		originalFromImage: await corners(jpgUrls.url),
		thumbnail: await corners(jpgUrls.thumbnailUrl),
		webpublic: await corners(jpgUrls.webpublicUrl),
	});

	// C4: screen-only data for the route sweep and the key screens. The reset token, the signup
	// code and the MiAuth session (miauthPath) do not exist; their screens render without them.
	const made = { resetToken: 'matrix-reset-token', signupCode: 'matrix-signup-code', registry: { scope: ['client', 'deck', 'profiles'], key: deckProfileName } };
	made.clip = await call('clips/create', { name: 'matrix clip', isPublic: true, description: 'matrix clip description' }, users.followee);
	o.alias(made.clip.id, 'clip:screen/followee');
	await call('clips/add-note', { clipId: made.clip.id, noteId: notes['followee/public'].id }, users.followee);
	made.page = await call('pages/create', matrixPageCase(seed.files['followee/image'].id), users.followee);
	o.alias(made.page.id, 'page:screen/followee');
	made.gallery = await call('gallery/posts/create', { title: 'matrix gallery post', description: 'matrix gallery description', fileIds: [seed.files['viewer/image'].id] }, users.viewer);
	o.alias(made.gallery.id, 'gallery:screen/viewer');
	// The webhook subscribes to no event, so it never sends.
	made.webhook = await call('i/webhooks/create', { name: 'matrix webhook', url: 'https://webhook.example.invalid/matrix', secret: 'matrix-webhook-secret', on: [] }, users.viewer);
	o.alias(made.webhook.id, 'webhook:screen/viewer');
	made.group = await call('users/groups/create', { name: 'matrix group' }, users.viewer);
	o.alias(made.group.id, 'group:screen/viewer');
	made.folder = await call('drive/folders/create', { name: 'matrix folder' }, users.viewer);
	o.alias(made.folder.id, 'folder:screen/viewer');
	// A legacy authentication session (/auth/:token) of an app, never accepted.
	const legacyApp = await call('app/create', { name: 'matrix legacy app', description: 'matrix legacy app description', permission: ['read:account'], callbackUrl: null }, users.viewer);
	o.alias(legacyApp.id, 'app:screen/legacy');
	made.authToken = (await call('auth/session/generate', { appSecret: legacyApp.secret })).token;
	o.alias(made.authToken, 'auth:screen/legacy');

	// C4 tier 1: every route of the client's router (routerRoutes, routeVisits), opened once per role
	// in a context of its own: all by the viewer, and the admin routes again by the admin (the viewer
	// gets the not-found page there). A route is read once its requests have finished, no spinner
	// shows, its `ready` selector (if any) exists and the element count has stayed the same for four
	// polls 100 ms apart (longer than the client's 300 ms timers). Per route: where it ended up,
	// whether it rendered a page, an error or the not-found page, its page headers' titles, the
	// number and a digest of the component classes it rendered (the lists are kept as evidence),
	// whether it shows text, how many dialogs it opened, and its page errors and failed requests
	// besides those that every route of the role shares (recorded once per role). MFM animations
	// and infinite scroll are off, so no route keeps changing or loads more on its own.
	const router = routerRoutes(await readFile(resolve(root, 'packages/client/src/router.ts'), 'utf8'));
	const routes = routeVisits(router.leaves, seed, made);
	const sweepRoutes = async (user, visits) => {
		const context = await browser.newContext({ locale: 'en-US', timezoneId: 'Asia/Tokyo', viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1, reducedMotion: 'reduce', colorScheme: 'light' });
		await context.addInitScript(account => {
			localStorage.setItem('account', JSON.stringify(account));
			localStorage.setItem('lang', 'en-US');
			localStorage.setItem('miux:sound_masterVolume', '0');
			localStorage.setItem('pizzax::base', JSON.stringify({ ...JSON.parse(localStorage.getItem('pizzax::base') ?? '{}'), animatedMfm: false, enableInfiniteScroll: false }));
			document.addEventListener('DOMContentLoaded', () => {
				const style = document.createElement('style');
				style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}#misskey_app .widgets,#misskey_app .widgetsDrawer{display:none!important}';
				document.head.append(style);
			});
		}, await me(user));
		await context.route('**/*', route => {
			const url = new URL(route.request().url());
			if (url.origin === f.base && url.pathname === '/api/admin/server-info') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverInfo) });
			return url.origin === f.base || ['data:', 'blob:'].includes(url.protocol) ? route.continue() : route.abort();
		});
		const page = await context.newPage();
		page.setDefaultTimeout(20000);
		const pending = new Set();
		const errors = [];
		const failures = [];
		page.on('request', request => pending.add(request));
		page.on('requestfinished', request => pending.delete(request));
		page.on('requestfailed', request => {
			pending.delete(request);
			if (request.url().startsWith(f.base)) failures.push(`failed ${o.normalize(new URL(request.url()).pathname)}`);
		});
		page.on('pageerror', error => errors.push(error.message));
		page.on('console', message => { if (message.type() === 'error') errors.push(`console: ${message.text().replaceAll(f.base, '<instance>')}`); });
		page.on('response', response => {
			// A redirected request is done once its redirect arrives (avatars redirect to their files).
			if (response.status() >= 300 && response.status() < 400) pending.delete(response.request());
			if (response.url().startsWith(f.base) && response.status() >= 400) failures.push(`${response.status()} ${o.normalize(new URL(response.url()).pathname)}`);
		});
		const settled = async ({ pattern, ready }) => {
			let count = -1;
			for (let stable = 0, deadline = Date.now() + 20000; stable < 4; await delay(100)) {
				assert.ok(Date.now() < deadline, `route sweep ${pattern}: the route did not settle`);
				// A route may replace the document while it is read; that read counts as busy.
				const state = await page.evaluate(ready => {
					const app = document.querySelector('#misskey_app');
					const loading = [...document.querySelectorAll('#misskey_app [class*="_spinner_"]')].some(element => element.getClientRects().length > 0);
					return { count: app ? app.querySelectorAll('*').length : -1, busy: loading || (app?.textContent?.trim().length ?? 0) <= 10 || (ready !== null && document.querySelector(ready) === null) };
				}, ready ?? null).catch(() => ({ count: -1, busy: true }));
				stable = !state.busy && pending.size === 0 && state.count === count ? stable + 1 : 0;
				count = state.count;
			}
		};
		const visited = {};
		const evidence = {};
		for (const visit of visits) {
			// Unload the previous document before clearing errors and failures so late errors or
			// aborted requests from the outgoing page are not attributed to the next route.
			await page.goto('about:blank');
			pending.clear();
			errors.length = 0;
			failures.length = 0;
			await page.goto(f.base + visit.path);
			await settled(visit);
			const { components, ...facts } = await page.evaluate(() => {
				const main = document.querySelector('#misskey_app main') ?? document.querySelector('#misskey_app');
				const has = selector => main.querySelector(selector) !== null;
				const visible = element => element.getClientRects().length > 0;
				return {
					url: location.pathname + location.search,
					state: has('.ipledcug') ? 'not-found' : has('.mjndxjch, .mjndxjcg') ? 'error' : 'page',
					titles: [...main.querySelectorAll('.fdidabkb .titleContainer, .fdidabkc .titleContainer')].filter(visible).map(element => element.innerText.replace(/\s+/g, ' ').trim()),
					components: [...new Set([...main.querySelectorAll('*')].flatMap(element => [...element.classList].filter(name => /^[a-z]{8}$/.test(name))))].sort(),
					text: main.textContent.trim().length > 0,
					dialogs: [...document.querySelectorAll('.mk-dialog')].filter(visible).length,
				};
			});
			visited[visit.pattern] = { path: visit.path, ...facts, titles: facts.titles.map(maskDates), components: { count: components.length, digest: digest(components) }, pageErrors: [...new Set(errors)].sort(), failedRequests: [...new Set(failures)].sort() };
			evidence[visit.pattern] = { path: visit.path, components };
		}
		await context.close();
		await f.idle();
		const shared = key => Object.values(visited).map(visit => visit[key]).reduce((common, list) => common.filter(item => list.includes(item)));
		const common = { pageErrors: shared('pageErrors'), failedRequests: shared('failedRequests') };
		for (const visit of Object.values(visited)) for (const key of Object.keys(common)) visit[key] = visit[key].filter(item => !common[key].includes(item));
		return { common, visited, evidence };
	};
	const viewerSweep = await sweepRoutes(users.viewer, routes);
	const adminSweep = await sweepRoutes(users.admin, routes.filter(({ pattern }) => pattern === '/admin' || pattern.startsWith('/admin/')));
	await writeFile(resolve(f.output, 'route-sweep.json'), JSON.stringify(o.normalize({ viewer: viewerSweep.evidence, admin: adminSweep.evidence }), null, 1) + '\n');
	recordFact('c4 route sweep', {
		router: { leaves: router.leaves.length, parents: router.parents },
		skipped: routeSkips,
		common: { viewer: viewerSweep.common, admin: adminSweep.common },
		visits: { viewer: viewerSweep.visited, admin: adminSweep.visited },
	});

	// C4 tier 2. A plugin (matrixPlugin, an AST frozen in the device storage) installed for the
	// viewer: its settings, and its note action in the note menu and the dialog the action opens.
	// The plugin loads at start; if it did not, the menu would have no plugin item and its case fails.
	const pluginView = {
		...viewerEn, name: 'viewer desktop en plugin', deviceStorage: { plugins: [matrixPlugin] },
		screens: [['settings plugin', '/settings/plugin']], overlays: pluginOverlayCases(seed),
	};
	await runView(pluginView, pluginView.screens);
	// Admin screens that no view above records (the overview and the users are recorded already).
	const adminKeyView = {
		...viewerEn, user: users.admin, name: 'admin desktop en c4',
		screens: [
			['admin emojis', '/admin/emojis'], ['admin files', '/admin/files'], ['admin file', `/admin/file/${seed.files['followee/image'].id}`],
			['admin announcements', '/admin/announcements'], ['admin abuses', '/admin/abuses'], ['admin instance block', '/admin/instance-block'],
			['admin relays', '/admin/relays'], ['admin security', '/admin/security'], ['admin proxy account', '/admin/proxy-account'],
			['admin other settings', '/admin/other-settings'],
		],
	};
	await runView(adminKeyView, adminKeyView.screens);
	// Viewer screens that no view above records: settings, the user's tabs, a clip, a gallery post,
	// the MiAuth and legacy authorization screens (rendered only), a page (Pages) and a note with a
	// sensitive image. Then, on the same page: the page's button, the sensitive image and its
	// lightbox, and last client-side resizing, which uploads files (no screen is recorded after it).
	const pagePath = `/@mxfollowee/pages/${made.page.name}`;
	const sensitivePath = `/notes/${notes['followee/sensitive'].id}`;
	const viewerKeyView = {
		...viewerEn, name: 'viewer desktop en c4',
		screens: [
			['settings general', '/settings/general'], ['settings privacy', '/settings/privacy'], ['settings notifications', '/settings/notifications'],
			['settings mute block', '/settings/mute-block'], ['settings word mute', '/settings/word-mute'], ['settings webhook', '/settings/webhook'],
			['settings webhook edit', `/settings/webhook/edit/${made.webhook.id}`],
			['user followers', '/@mxfollowee/followers'], ['user clips', '/@mxfollowee/clips'], ['user pages', '/@mxfollowee/pages'],
			['clip', `/clips/${made.clip.id}`], ['gallery post', `/gallery/${made.gallery.id}`],
			['miauth', miauthPath], ['auth', `/auth/${made.authToken}`],
			['page', pagePath], ['note sensitive', sensitivePath],
		],
		interact: async page => {
			const name = 'viewer desktop en c4';
			// The page's script runs after the page mounts; its button calls the script's function,
			// whose assignment re-evaluates the variables that the blocks show.
			const pageRoot = '.iroscrza';
			await page.goto(f.base + pagePath);
			await waitStable(page);
			await waitFor(page, 'page script', root => {
				const element = document.querySelector(root);
				return element !== null && element.textContent.includes('clicks 0') && element.querySelector('canvas') === null && [...element.querySelectorAll('img')].every(image => image.complete && image.naturalWidth > 0);
			}, pageRoot);
			await f.idle();
			const before = await mfmTree(page, pageRoot);
			await act(page, { do: 'click', target: `${pageRoot} .kudkigyw` });
			await waitFor(page, 'page button', root => document.querySelector(root)?.textContent.includes('clicks 1') ?? false, pageRoot);
			recordFact(`${name} page blocks`, { before, after: await mfmTree(page, pageRoot) });

			// The sensitive image, revealed, hidden, revealed again and opened in the lightbox, then
			// the lightbox closed with its close button. These are real clicks: the media list's lightbox
			// listens on the list, and a real click lets the client re-render between the image's
			// handler and the list's, so revealing or hiding does not open the lightbox (a
			// synthetic click would). `lightbox` tells whether the lightbox is open.
			const mediaList = '.lxwezrsl > .article > .main > .body > .content > .files > .hoawjimk';
			const mediaState = async () => ({ tree: await mfmTree(page, mediaList), lightbox: await page.evaluate(() => document.querySelector('.pswp') !== null) });
			const revealed = label => waitFor(page, label, list => {
				const image = document.querySelector(`${list} .gqnyydlz img`);
				return image !== null && image.complete && image.naturalWidth > 0 && document.querySelector(`${list} .gqnyydlz canvas`) === null;
			}, mediaList);
			await page.goto(f.base + sensitivePath);
			await waitStable(page);
			await f.idle();
			const media = { hidden: await mediaState() };
			await page.locator(`${mediaList} .qjewsnkg`).click();
			await revealed('sensitive image revealed');
			media.revealed = await mediaState();
			await page.locator(`${mediaList} .gqnyydlz > button.hide`).click();
			await waitFor(page, 'sensitive image hidden', list => document.querySelector(`${list} .qjewsnkg`) !== null && document.querySelector(`${list} .gqnyydlz`) === null, mediaList);
			media.hiddenAgain = await mediaState();
			await page.locator(`${mediaList} .qjewsnkg`).click();
			await revealed('sensitive image revealed again');
			await page.locator(`${mediaList} .gqnyydlz > a`).click();
			await waitFor(page, 'lightbox open', () => {
				const image = document.querySelector('.pswp img.pswp__img:not(.pswp__img--placeholder)');
				return window.pswp?.opener?.isOpen === true && image !== null && image.complete && image.naturalWidth > 0;
			});
			// The thumbnail placeholder leaves on a timer once the image has loaded, so it is left out.
			media.lightbox = await page.evaluate(() => {
				const root = document.querySelector('.pswp');
				const shown = element => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden';
				return {
					classes: [...root.classList].sort().join(' '),
					images: [...root.querySelectorAll('img.pswp__img:not(.pswp__img--placeholder)')].map(image => ({ classes: [...image.classList].sort().join(' '), src: image.getAttribute('src'), alt: image.getAttribute('alt'), loaded: image.complete && image.naturalWidth > 0 })),
					buttons: [...root.querySelectorAll('button')].map(button => ({ classes: [...button.classList].sort().join(' '), title: button.getAttribute('title'), shown: shown(button) })),
					counter: root.querySelector('.pswp__counter')?.textContent ?? null,
				};
			});
			await page.locator('.pswp .pswp__button--close').click();
			await waitFor(page, 'lightbox closed', () => document.querySelector('.pswp') === null && window.pswp === undefined);
			media.closed = await mediaState();
			recordFact(`${name} sensitive media`, media);

			// Client-side resizing of drive uploads (scripts/upload.ts): a lossless WebP and the JPEG
			// with an Exif orientation, chosen through the drive's file input. Per stored file: its
			// name and type, its stored dimensions and orientation, and the quadrant colors of the
			// file and its derivatives as Chromium shows them. Encoded sizes follow the browser's
			// encoder and are not recorded.
			await page.goto(f.base + '/my/drive');
			await waitStable(page);
			await f.idle();
			const { rows: owned } = await f.db.query('SELECT id FROM drive_file WHERE "userId" = $1', [users.viewer.id]);
			const listed = await page.locator('.yfudmmck .ncvczrfv').count();
			await page.locator('.yfudmmck input[type="file"]').setInputFiles([imageFixture('static.webp'), imageFixture('quadrants-orient6-gps.jpg')]);
			await waitFor(page, 'client uploads listed', count => document.querySelectorAll('.yfudmmck .ncvczrfv').length >= count, listed + 2);
			await f.idle();
			const { rows: uploaded } = await f.db.query('SELECT id, name, type, properties, url, "thumbnailUrl", "webpublicUrl" FROM drive_file WHERE "userId" = $1 AND NOT (id = ANY($2)) ORDER BY name', [users.viewer.id, owned.map(row => row.id)]);
			assert.deepEqual(uploaded.map(row => row.name.startsWith('static') ? 'webp' : 'jpg').sort(), ['jpg', 'webp'], 'client uploads stored');
			const resized = {};
			for (const row of uploaded) {
				const label = `f:screen:client-${row.name.startsWith('static') ? 'webp' : 'jpg'}`;
				o.alias(row.id, label);
				for (const key of ['url', 'thumbnailUrl', 'webpublicUrl']) if (row[key] && !o.aliases.has(row[key])) o.alias(row[key], `${label}:${key}`);
				resized[label] = {
					name: row.name, type: row.type, width: row.properties.width ?? null, height: row.properties.height ?? null, orientation: row.properties.orientation ?? null,
					corners: { file: await corners(row.url), thumbnail: await corners(row.thumbnailUrl), webpublic: await corners(row.webpublicUrl) },
				};
			}
			recordFact(`${name} client resize`, resized);
		},
	};
	await runView(viewerKeyView, viewerKeyView.screens);
	// The desktop widget column follows the window's scroll: once the column mounts, the universal
	// layout attaches StickySidebar (scripts/sticky-sidebar.ts), which prepends a spacer to the
	// column, makes the column's content sticky and, on each window scroll, sets the content's inline
	// top (scrolling down) or bottom (scrolling up). Per child of the column: its tag, classes, number
	// of children, inline position, and whether an inline top or bottom is set (their lengths follow
	// the font metrics), once mounted, after scrolling down and after scrolling up. Each state after a
	// scroll is read in the scroll event that reaches the target, after the listeners added at mount.
	// This view runs after every other view.
	const stickyScroll = { down: 300, up: 100 };
	const stickyView = {
		...viewerEn, ...fixedClock, name: 'viewer desktop en sticky widgets', viewport: { width: 1280, height: 600 },
		screens: [['home', '/', { digest: false, expect: widgetsShown }]],
		interact: async page => {
			const states = await page.evaluate(async ({ down, up }) => {
				const column = () => [...document.querySelector('#misskey_app .widgets').children].map(child => ({
					tag: child.localName, classes: [...child.classList].sort().join(' '), children: child.children.length,
					position: child.style.position, top: child.style.top !== '', bottom: child.style.bottom !== '',
				}));
				const scrolled = top => new Promise((resolve, reject) => {
					const controller = new AbortController();
					const timer = setTimeout(() => {
						controller.abort();
						reject(new Error(`sticky widgets: no scroll event at ${top} (scrollY ${window.scrollY})`));
					}, 5000);
					window.addEventListener('scroll', () => {
						if (window.scrollY !== top) return;
						clearTimeout(timer);
						controller.abort();
						resolve(column());
					}, { signal: controller.signal });
					window.scrollTo({ top, behavior: 'instant' });
				});
				const room = document.documentElement.scrollHeight - window.innerHeight;
				if (window.scrollY !== 0 || room < down) throw new Error(`sticky widgets: scrollY ${window.scrollY}, room ${room}`);
				return { mounted: column(), down: await scrolled(down), up: await scrolled(up) };
			}, stickyScroll);
			recordFact('viewer desktop en sticky widgets column', states);
		},
	};
	await runView(stickyView, stickyView.screens);
	await decoder.close();
	const runtime = await f.runtimeErrors();
	o.record('unhandled runtime errors', runtime.errors);
	await verifyBaseline(o.values, f.output, resolve(root, 'scripts/regression/screen-matrix-baseline.json'));
	completed = true;
	console.log(JSON.stringify({ screens: Object.keys(o.values).filter(key => key.startsWith('screen ') && !liveStates.has(key) && !factKeys.has(key) && !/ (page errors|failed requests|closed|anchor|ws sent|mfm tree|reaction bar|svg|chart requests|themes)$|^screen icon (glyphs|fonts)$|^screen seed /.test(key)).length }));
} finally {
	await browser?.close();
	await writeFile(resolve(f.output, 'observations.json'), JSON.stringify(o.values, null, 2) + '\n');
	await f.stop();
	await coverage(f.output, f.directory, false);
}
assert.ok(completed);
