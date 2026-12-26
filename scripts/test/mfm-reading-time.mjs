// Reads texts of growing length with the mfm-js of a workspace, and fails when the time grows faster than the length.
// mfm-reading-time.test.mjs runs it in another process, because a text cannot be given up while it is being read.
import assert from 'node:assert/strict';
import { writeSync } from 'node:fs';
import { createRequire } from 'node:module';

const [workspace, texts] = [process.argv[2], JSON.parse(process.argv[3])];
const mfm = createRequire(new URL(`../../packages/${workspace}/package.json`, import.meta.url))('mfm-js');

for (const { start = '', marks = '', middle = '', rest, end = '' } of texts) {
	const name = JSON.stringify([start, marks, middle, rest, end].filter(part => part !== ''));
	const timeOf = (length) => {
		const fill = text => text.repeat(Math.ceil((marks ? length / 2 : length) / text.length));
		const text = start + (marks && fill(marks)) + middle + fill(rest) + end;
		writeSync(1, `${name}, ${length} chars\n`);
		const before = performance.now();
		mfm.parse(text);
		return performance.now() - before;
	};
	// From short to long, so that a slow text fails soon.
	for (const length of [500, 1000, 2000, 4000, 8000, 16000]) {
		const elapsed = timeOf(length);
		assert.ok(elapsed < 3000, `${name}: ${length} chars took ${Math.round(elapsed)} ms`);
	}
	// The time per char settles only in longer texts, so 4 times the length may take up to 9 times the time.
	// If the time grew with the square of the length, it would be 16 times.
	let growth = Infinity;
	for (let i = 0; i < 5 && growth > 11; i++) {
		growth = Math.min(growth, timeOf(16000) / Math.max(timeOf(4000), 2));
	}
	assert.ok(growth <= 11, `${name}: 4 times the length took ${growth.toFixed(1)} times the time`);
}
