import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import locales from '../../locales/index.js';

test('merged locale JSON and language order match the js-yaml 4 baseline', () => {
	// Gulp adds the release version separately when writing each client file.
	const digest = createHash('sha256').update(JSON.stringify(locales)).digest('hex');
	assert.equal(digest, '627162f6fc0e5e9bf97c4a880f47dd99d39fa34a8fa36b91c1ee8bc763cf3829');
});

test('every merged locale already holds each top-level ja-JP entry, so the boot loader needs no separate ja-JP fallback', () => {
	for (const [lang, locale] of Object.entries(locales)) {
		assert.deepEqual({ ...locales['ja-JP'], ...locale }, locale, lang);
	}
});
