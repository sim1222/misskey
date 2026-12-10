import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { root } from '../regression/harness.mjs';
import { iconClasses, iconClassesIn } from '../regression/icon-classes.mjs';

test('icon classes are listed without their modifiers, wherever the modifiers stand', () => {
	assert.deepEqual(iconClassesIn(['<i class="fas fa-fw fa-arrow-circle-down"></i>']), { icons: ['fas fa-arrow-circle-down'], modifiers: ['fa-fw'] });
	assert.deepEqual(iconClassesIn(['<i class="fas fa-spinner fa-pulse fa-fw"></i>']), { icons: ['fas fa-spinner'], modifiers: ['fa-fw', 'fa-pulse'] });
	assert.deepEqual(iconClassesIn(['<i class="icon fa fa-ellipsis-h fa-fw"></i>']), { icons: ['fa fa-ellipsis-h'], modifiers: ['fa-fw'] });
	assert.deepEqual(iconClassesIn(["icon: 'fas fa-retweet fa-flip-horizontal fa-rotate-90 fa-2x'"]), { icons: ['fas fa-retweet'], modifiers: ['fa-2x', 'fa-flip-horizontal', 'fa-rotate-90'] });
});

test('Font Awesome 6 style prefixes and the regular and brands prefixes are kept', () => {
	assert.deepEqual(iconClassesIn([
		'<i class="fa-solid fa-arrow-rotate-right"></i>',
		'<i class="icon fa-brands fa-youtube" style="margin-right: 0.5em;"></i>',
		'<i class="far fa-clock fa-fw"></i>',
		'<i class="fab fa-twitter"></i>',
	]).icons, ['fa-brands fa-youtube', 'fa-solid fa-arrow-rotate-right', 'fab fa-twitter', 'far fa-clock']);
});

test('icons are listed once, sorted, across texts and repeated uses', () => {
	assert.deepEqual(iconClassesIn(['<i class="fas fa-plus"></i><i class="fas fa-check"></i>', "icon: 'fas fa-plus'", 'icon: "far fa-plus"']), { icons: ['far fa-plus', 'fas fa-check', 'fas fa-plus'], modifiers: [] });
});

test('CSS selectors, other class names and lone prefixes are not icons', () => {
	assert.deepEqual(iconClassesIn([
		'.fa-spin { animation: none; }',
		'.fas .fa-spin, .fas.fa-pulse { color: red; }',
		'.fa-solid fa-spin',
		'<div class="sofa fa-x my-fa fa-y"></div>',
		'<i class="fas" :class="icon"></i>',
		'<i class="fas fa-fw" :class="icon"></i>',
	]), { icons: [], modifiers: ['fa-fw'] });
});

test('the client source names icons, the known edge cases among them', async () => {
	const { icons, modifiers } = await iconClasses(resolve(root, 'packages/client/src'));
	assert.ok(icons.length > 100, `only ${icons.length} icons`);
	for (const icon of ['fas fa-arrow-circle-down', 'fa-solid fa-arrow-rotate-right', 'fa-brands fa-youtube', 'fa fa-ellipsis-h', 'far fa-clock', 'fab fa-github']) assert.ok(icons.includes(icon), icon);
	for (const icon of icons) assert.match(icon, /^(?:fa[srb]?|fa-(?:solid|regular|brands)) fa-[a-z0-9-]+$/);
	const leaked = icons.filter(icon => /^\S+ fa-(?:fw|spin|pulse|flip-[a-z]+|rotate-\d+|lg|xs|sm|\dx|border|inverse|pull-[a-z]+|beat|fade|shake|bounce|stack[-\w]*)$/.test(icon));
	assert.deepEqual(leaked, []);
	assert.ok(modifiers.includes('fa-fw'));
});
