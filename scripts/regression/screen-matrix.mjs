import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { fixture, root } from './harness.mjs';
import { Observations, verifyBaseline } from './observations.mjs';
import { coverage } from './coverage.mjs';
import { iconClasses } from './icon-classes.mjs';
import { seedReadFixture } from './read-seed.mjs';
import { chartDerivedSelector, datePattern, maskDates, maskUuids, overlayCases, overlaySelector, pseudoProperties, rawSeedPaths, styleProperties } from './screen-cases.mjs';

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
	const icons = await iconClasses(resolve(root, 'packages/client/src'));
	const iconFaces = ['900 16px "Font Awesome 6 Free"', '400 16px "Font Awesome 6 Free"', '400 16px "Font Awesome 6 Brands"'];
	// Records the glyph, font family and weight of every icon class the client source names, so an
	// icon that the bundled Font Awesome renames or drops shows even where no recorded screen uses it.
	// The icons are rendered in a hidden container outside #misskey_app, which is removed afterwards.
	const recordIconGlyphs = async page => {
		const { glyphs, loaded } = await page.evaluate(async ({ icons, faces }) => {
			const container = document.createElement('div');
			container.style.cssText = 'visibility:hidden;position:absolute;left:-9999px';
			for (const icon of icons) {
				const element = document.createElement('i');
				element.className = icon;
				container.append(element);
			}
			document.body.append(container);
			try {
				// Lay the icons out so that their fonts start loading before waiting for them.
				void container.offsetWidth;
				await document.fonts.ready;
				await Promise.all(faces.map(face => document.fonts.load(face)));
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
						return [element.className, [codePoints(style.content), style.fontFamily, style.fontWeight]];
					})),
					loaded: Object.fromEntries(faces.map(face => [face, document.fonts.check(face)])),
				};
			} finally {
				container.remove();
			}
		}, { icons: icons.icons, faces: iconFaces });
		o.record('screen icon glyphs', glyphs);
		o.record('screen icon fonts', { loaded, modifiers: icons.modifiers });
	};
	// Waits until the client has rendered the current route and its element count has settled.
	const waitStable = async page => {
		await page.waitForFunction(() => (document.querySelector('#misskey_app')?.textContent?.trim().length ?? 0) > 10);
		await page.waitForLoadState('networkidle');
		await page.evaluate(() => document.fonts.ready);
		// A screen is ready when no loading spinner shows and the element count stops changing;
		// network idleness alone let the mobile timeline be recorded before it loaded.
		await page.waitForFunction(() => {
			const count = document.querySelectorAll('#misskey_app *').length;
			const loading = [...document.querySelectorAll('#misskey_app [class*="_spinner_"]')].some(element => element.getClientRects().length > 0);
			const state = window.__screenMatrixReady ??= { count: -1, stable: 0 };
			state.stable = !loading && count === state.count ? state.stable + 1 : 0;
			state.count = count;
			return state.stable >= 3;
		}, null, { polling: 250, timeout: 15000 });
		await page.evaluate(() => { delete window.__screenMatrixReady; });
	};
	// Records one rendered screen state: its element digests as an observation, and its readable
	// elements and a screenshot as evidence. With `rows: 'overlay'` the observation keeps only the
	// overlays opened since markOverlaysBefore (paths relative to each overlay root) and the focused
	// element; the screen below is already fixed by its own key. Evidence still covers the whole page.
	const captureState = async (page, name, { rows: mode } = {}) => {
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
		const normalize = rows => rows.map(element => ({ ...element, text: maskDates(o.normalize(element.text)), attributes: masked(element.attributes), state: masked(element.state), pseudo: Object.fromEntries(Object.entries(element.pseudo).map(([name, value]) => [name, masked(value)])), style: masked(element.style) }));
		const normalized = normalize(elements);
		const recorded = overlay ? normalize(overlay) : normalized;
		if (overlay) assert.ok(recorded.length > 0, `${name}: no overlay opened`);
		const leaked = rawSeedPaths(recorded.flatMap(element => Object.values(element.attributes)));
		assert.deepEqual(leaked, [], `${name}: links with ids outside the seed`);
		const digests = recorded.map(element => [element.path, element.tag, element.classes, digest({ text: element.text, attributes: element.attributes, state: element.state, pseudo: element.pseudo, style: element.style })]);
		o.record(`screen ${name}`, overlay ? { activeElement, elements: digests } : digests);
		// Screenshots compare two builds in one job. Times and plain-text dates are replaced by fixed
		// text so they keep a stable width; identicons (keyed by user ids that differ between runs,
		// also behind /avatar/ redirects) and the activity charts are hidden from the picture only.
		// The page header measures its tab underline once at mount, so its width depends on whether
		// the icon font had loaded by then (v12 behavior); it is hidden too and its box is not compared.
		await page.addStyleTag({ content: 'canvas,img[src*="/identicon/"],img[src*="/avatar/"],.tabs>.highlight{visibility:hidden!important}' });
		// The post form picks a random placeholder per render.
		if (overlay) await page.addStyleTag({ content: '[data-cy-post-form-text]::placeholder{color:transparent!important}' });
		const boxes = await page.evaluate(source => {
			const date = new RegExp(source, 'g');
			for (const time of document.querySelectorAll('#misskey_app time')) { time.textContent = 'TIME'; time.removeAttribute('title'); }
			const walker = document.createTreeWalker(document.querySelector('#misskey_app') ?? document.body, NodeFilter.SHOW_TEXT);
			for (let node = walker.nextNode(); node; node = walker.nextNode()) {
				const replaced = node.textContent.replace(date, 'DATE');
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
		}, datePattern.source);
		// The readable elements behind the digests, with their boxes for same-machine comparisons.
		await writeFile(resolve(elementsDirectory, `${name.replaceAll(' ', '_')}.json`), JSON.stringify(normalized.map(element => ({ ...element, rect: boxes[element.path] ?? null })), null, 1) + '\n');
		await page.screenshot({ path: resolve(screenshots, `${name.replaceAll(' ', '_')}.png`), fullPage: true });
	};
	const overlays = overlayCases(seed);
	for (const overlay of overlays) assert.ok(views.some(view => view.name === overlay.view), `${overlay.name}: unknown view ${overlay.view}`);
	// Performs one overlay case action through synthetic events only (see overlayCases); a target
	// must match exactly one visible element.
	const act = async (page, step) => {
		if (step.do === 'key') {
			if (step.blur) await page.evaluate(() => document.activeElement?.blur());
		} else {
			const matched = await page.evaluate(({ action, target }) => {
				const visible = [...document.querySelectorAll(target)].filter(element => element.getClientRects().length > 0);
				if (visible.length !== 1) return visible.length;
				const [element] = visible;
				if (action === 'focusKey') {
					element.focus();
					return 1;
				}
				const rect = element.getBoundingClientRect();
				element.dispatchEvent(new MouseEvent(action, { bubbles: true, cancelable: true, composed: true, view: window, button: action === 'contextmenu' ? 2 : 0, clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 }));
				return 1;
			}, { action: step.do, target: step.target });
			assert.equal(matched, 1, `${step.target}: visible matches`);
		}
		if (step.key) await page.keyboard.press(step.key);
	};
	// Marks the overlays already visible (the reaction picker stays mounted but hidden) and counts the modals.
	const markOverlaysBefore = page => page.evaluate(selector => {
		for (const element of document.querySelectorAll(selector)) if (element.getClientRects().length > 0) element.setAttribute('data-overlay-before', '');
		const modals = [...document.querySelectorAll('.qzhlnise')];
		return { total: modals.length, visible: modals.filter(element => element.getClientRects().length > 0).length };
	}, overlaySelector);
	// Modals close after a leave transition, so the closed state is polled: the modal counts are back
	// to `before` and no newly opened overlay remains visible.
	const overlayState = (page, before) => page.evaluate(({ selector, before }) => {
		const visible = element => element.getClientRects().length > 0;
		const modals = [...document.querySelectorAll('.qzhlnise')];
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
		await captureState(page, name, { rows: 'overlay' });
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
	for (const view of views) {
		const context = await browser.newContext({ locale: view.locale, timezoneId: view.timezoneId, viewport: view.viewport, deviceScaleFactor: 1, reducedMotion: 'reduce', colorScheme: view.colorScheme ?? 'light' });
		const account = view.user ? await me(view.user) : null;
		const lang = view.locale === 'ja-JP' ? 'ja-JP' : 'en-US';
		await context.addInitScript(({ account, lang, ui }) => {
			if (account) localStorage.setItem('account', JSON.stringify(account));
			localStorage.setItem('lang', lang);
			if (ui) localStorage.setItem('ui', ui);
			document.addEventListener('DOMContentLoaded', () => {
				const style = document.createElement('style');
				// The widget column shows today's date, the day's progress and hourly trends, which follow the clock.
				style.textContent = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}#misskey_app .widgets,#misskey_app .widgetsDrawer{display:none!important}';
				document.head.append(style);
			});
		}, { account, lang, ui: view.ui });
		await context.route('**/*', route => {
			const url = new URL(route.request().url());
			// The admin overview shows the machine's host name, memory, disks and versions.
			if (url.origin === f.base && url.pathname === '/api/admin/server-info') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(serverInfo) });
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
		for (const [screen, path] of screensFor[view.name]) {
			await page.goto(f.base + path);
			await waitStable(page);
			await f.idle();
			await captureState(page, `${view.name} ${screen}`);
		}
		// Chart canvases raise the same error a timing-dependent number of times, so only distinct messages count.
		o.record(`screen ${view.name} page errors`, [...new Set(errors)].sort());
		o.record(`screen ${view.name} failed requests`, [...new Set(failures)].sort());
		// The glyph probe runs on the last screen's document, before any overlay opens.
		if (view.name === 'viewer desktop en') await recordIconGlyphs(page);
		// Overlays run after the view's screens and keep their own error keys, so the keys above stay as they were.
		const viewOverlays = overlays.filter(overlay => overlay.view === view.name);
		if (viewOverlays.length > 0) {
			errors.length = 0;
			failures.length = 0;
			for (const overlay of viewOverlays) await runOverlay(page, view, overlay);
			o.record(`screen ${view.name} overlay page errors`, [...new Set(errors)].sort());
			o.record(`screen ${view.name} overlay failed requests`, [...new Set(failures)].sort());
		}
		await context.close();
	}
	const runtime = await f.runtimeErrors();
	o.record('unhandled runtime errors', runtime.errors);
	await verifyBaseline(o.values, f.output, resolve(root, 'scripts/regression/screen-matrix-baseline.json'));
	completed = true;
	console.log(JSON.stringify({ screens: Object.keys(o.values).filter(key => key.startsWith('screen ') && !/ (page errors|failed requests|closed)$|^screen icon (glyphs|fonts)$/.test(key)).length }));
} finally {
	await browser?.close();
	await writeFile(resolve(f.output, 'observations.json'), JSON.stringify(o.values, null, 2) + '\n');
	await f.stop();
	await coverage(f.output, f.directory, false);
}
assert.ok(completed);
