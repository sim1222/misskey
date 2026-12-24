import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { root } from '../regression/harness.mjs';

test('summaly security fork retains the exact upstream parsers, plugins and encoding behavior', async () => {
	const directory = resolve(root, 'packages/backend/vendor/summaly');
	const pkg = JSON.parse(await readFile(resolve(directory, 'package.json'), 'utf8'));
	assert.equal(pkg.version, '2.7.0-misskey-maintain.8');
	assert.equal(pkg.dependencies.got, '16.3.2');
	const manifest = JSON.parse(await readFile(resolve(directory, 'upstream-sha256.json'), 'utf8'));
	assert.equal(manifest.package, 'summaly@2.7.0');
	assert.deepEqual(manifest.modified, ['package.json', 'built/index.js', 'built/index.d.ts', 'built/utils/got.js']);
	let compared = 0;
	for (const [path, expected] of Object.entries(manifest.files)) {
		if (manifest.modified.includes(path)) continue;
		assert.equal(createHash('sha256').update(await readFile(resolve(directory, path))).digest('hex'), expected, `Unrelated vendored code changed: ${path}`);
		compared++;
	}
	assert.ok(compared > 25, 'Missing upstream compatibility records');
});

for (const [workspace, upstream] of [['backend', 'mfm-js@0.23.0'], ['client', 'sim1222/mfm.js#adba7ad3bfbd1779b46314f3eef52f301fd0d6c9']]) {
	test(`the ${workspace} copy of mfm-js changes only the files it lists`, async () => {
		const directory = resolve(root, `packages/${workspace}/vendor/mfm-js`);
		const manifest = JSON.parse(await readFile(resolve(directory, 'upstream-sha256.json'), 'utf8'));
		assert.equal(manifest.package, upstream);
		const changed = [];
		for (const [path, expected] of Object.entries(manifest.files)) {
			if (createHash('sha256').update(await readFile(resolve(directory, path))).digest('hex') !== expected) changed.push(path);
		}
		assert.deepEqual(changed, manifest.modified);
		// Yarn copies the directory into node_modules, and keeps an older copy when the version stays the same.
		for (const path of Object.keys(manifest.files)) {
			assert.ok((await readFile(resolve(root, `packages/${workspace}/node_modules/mfm-js`, path))).equals(await readFile(resolve(directory, path))), `The installed ${path} is not the vendored one`);
		}
	});
}
