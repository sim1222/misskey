#!/usr/bin/env node
/**
 * Updates the root package.json version for a release.
 *
 * Usage:
 *   node scripts/bump-version.mjs <new-version>
 *   node scripts/bump-version.mjs --date [YYYY-MM-DD]
 *
 * Regression observations normalize the package.json version to `<app-version>`
 * while asserting that /api/meta, /api/admin/meta and NodeInfo report it, so
 * bumping the version requires no baseline re-recording.
 */
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const semverPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;

function localDate(now = new Date()) {
	const pad = n => String(n).padStart(2, '0');
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function computeNextVersion(current, args, today = localDate()) {
	assert.ok(typeof current === 'string' && current.length > 0, 'package.json has no version');
	let next;
	if (args[0] === '--date') {
		assert.ok(args.length <= 2, 'Pass --date [YYYY-MM-DD]');
		const date = args[1] ?? today;
		assert.match(date, datePattern, `Expected YYYY-MM-DD, got ${date}`);
		const match = current.match(/^(\d+\.\d+\.\d+-[0-9A-Za-z]+-)\d{4}-\d{2}-\d{2}(?:\.(\d+))?$/);
		assert.ok(match, `Cannot derive dated version from ${current}; pass an explicit version`);
		const base = `${match[1]}${date}`;
		if (current === base) next = `${base}.1`;
		else if (current.startsWith(`${base}.`)) next = `${base}.${Number(match[2]) + 1}`;
		else next = base;
	} else {
		assert.equal(args.length, 1, 'Pass a single version string or --date [YYYY-MM-DD]');
		next = args[0];
	}
	assert.match(next, semverPattern, `Invalid version string: ${next}`);
	assert.notEqual(next, current, `Version is already ${current}`);
	return next;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
		console.log('Usage: node scripts/bump-version.mjs <new-version> | --date [YYYY-MM-DD]');
		process.exit(args.length === 0 ? 1 : 0);
	}
	const root = fileURLToPath(new URL('../', import.meta.url));
	const manifestPath = resolve(root, 'package.json');
	const raw = await readFile(manifestPath, 'utf8');
	const current = JSON.parse(raw).version;
	const next = computeNextVersion(current, args);
	const updated = raw.replace(
		`"version": ${JSON.stringify(current)}`,
		`"version": ${JSON.stringify(next)}`,
	);
	assert.notEqual(updated, raw, 'Failed to replace version line in package.json');
	assert.equal(JSON.parse(updated).version, next, 'Updated package.json did not parse to the requested version');
	await writeFile(manifestPath, updated);
	console.log(`${current} -> ${next}`);
}
