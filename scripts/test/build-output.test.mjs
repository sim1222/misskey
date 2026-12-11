import assert from 'node:assert/strict';
import { test } from 'node:test';
import { manifestStylesheets, prefixedOnlyBackdropFilters } from '../regression/build-output.mjs';

test('prefixedOnlyBackdropFilters reports a rule whose unprefixed declaration was dropped', () => {
	const css = '.a{-webkit-backdrop-filter:var(--blur,blur(8px));position:absolute}';
	assert.deepEqual(prefixedOnlyBackdropFilters(css), [{ selector: '.a', line: 1, column: 1 }]);
});

test('prefixedOnlyBackdropFilters accepts both declarations in either order, or the unprefixed one alone', () => {
	const css = [
		'.both{-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px)}',
		'.reversed{backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px)}',
		'.standard{backdrop-filter:blur(8px)}',
	].join('\n');
	assert.deepEqual(prefixedOnlyBackdropFilters(css), []);
});

test('prefixedOnlyBackdropFilters only counts declarations of the same rule', () => {
	const css = '.a{-webkit-backdrop-filter:blur(8px)}\n.a{backdrop-filter:blur(8px)}';
	assert.deepEqual(prefixedOnlyBackdropFilters(css), [{ selector: '.a', line: 1, column: 1 }]);
});

test('prefixedOnlyBackdropFilters looks inside at-rules', () => {
	const css = '@media (max-width:500px){.a>.b{-webkit-backdrop-filter:none}}';
	assert.deepEqual(prefixedOnlyBackdropFilters(css), [{ selector: '.a>.b', line: 1, column: 26 }]);
});

test('prefixedOnlyBackdropFilters ignores other prefix-only properties', () => {
	const css = '.a{-webkit-appearance:none;-webkit-line-clamp:3;-webkit-touch-callout:none}';
	assert.deepEqual(prefixedOnlyBackdropFilters(css), []);
});

test('manifestStylesheets lists every stylesheet the manifest references, once', () => {
	const manifest = {
		'src/init.ts': { file: 'app-1.js', css: ['app-1.css'], imports: ['_os.js'] },
		'_os.js': { file: 'os-2.js', css: ['os-2.css', 'app-1.css'] },
		'src/pages/a.vue': { file: 'a-3.js' },
		'style.css': { file: 'style-4.css' },
	};
	assert.deepEqual(manifestStylesheets(manifest), ['app-1.css', 'os-2.css', 'style-4.css']);
});
