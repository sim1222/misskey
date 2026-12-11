// Checks the client build in built/_client_dist_ for CSS that the minifier broke.
//   node scripts/regression/check-build-output.mjs   (after yarn build)
import { readFile } from 'node:fs/promises';
import { manifestStylesheets, prefixedOnlyBackdropFilters } from './build-output.mjs';

const dist = new URL('../../built/_client_dist_/', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('manifest.json', dist), 'utf8'));
const stylesheets = manifestStylesheets(manifest);
if (stylesheets.length === 0) throw new Error('The client build manifest references no stylesheets');

const problems = [];
for (const file of stylesheets) {
	for (const rule of prefixedOnlyBackdropFilters(await readFile(new URL(file, dist), 'utf8'))) {
		problems.push(`${file}:${rule.line}:${rule.column} ${rule.selector}`);
	}
}
if (problems.length > 0) {
	console.error('Error: these CSS rules declare -webkit-backdrop-filter without backdrop-filter in the same rule, so Chromium draws no blur.');
	for (const problem of problems) console.error(`  ${problem}`);
	console.error('Write -webkit-backdrop-filter before backdrop-filter in the source so that the minifier keeps both.');
	process.exit(1);
}
console.log(`Build output checks passed (${stylesheets.length} stylesheets)`);
