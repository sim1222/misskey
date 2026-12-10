import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fixture, root } from './harness.mjs';
import { Observations, verifyBaseline } from './observations.mjs';
import { scenarios, database, richMfmScenarios } from './scenarios.mjs';
import { mastodonHtmlScenarios } from './inbox.mjs';
import { inventory } from './inventory.mjs';
import { browserScenarios } from './browser.mjs';
import { coverage } from './coverage.mjs';
import { buildFingerprint } from './build-fingerprint.mjs';
import { canonicalUniques, uniqueIndexes, verifySchemaGuard } from './schema-guard.mjs';
import { apiTransport } from './api-transport.mjs';
import { webPages } from './web-pages.mjs';
import { apDiscovery } from './ap-discovery.mjs';

const started = Date.now();
const f = await fixture();
const o = new Observations(f.base, { settle: f.idle });
let completed = false;
try {
	console.log('Running real HTTP, database, streaming and federation contracts');
	const users = await scenarios(f, o);
	console.log('Running Chromium UI workflows');
	await browserScenarios(f, o);
	console.log('Probing every registered API authentication boundary');
	const counts = await inventory(f, o, users);
	await f.idle();
	await database(f, o);
	// Candidate for frozen-schema.json "uniques", written before the guard so a failing run still produces it.
	const uniques = await uniqueIndexes(f.db);
	await writeFile(resolve(f.output, 'unique-indexes.json'), JSON.stringify(canonicalUniques(uniques), null, 2) + '\n');
	await verifySchemaGuard(f.db, o.values, JSON.parse(await readFile(resolve(root, 'scripts/regression/frozen-schema.json'), 'utf8')), uniques);
	console.log('Observing the API transport layer');
	await apiTransport(f, o, users);
	// Last, because v12 keeps notesCount and hashtag rows after notes are deleted: run earlier,
	// these would change the database, browser and inventory observations above.
	console.log('Observing MFM and HTML conversion across ActivityPub');
	await richMfmScenarios(o, users);
	await mastodonHtmlScenarios(f, o, users);
	console.log('Observing web pages, static routes and Accept negotiation');
	await webPages(f, o, users, { started });
	console.log('Observing NodeInfo, WebFinger and ActivityPub discovery');
	await apDiscovery(f, o, users, { started });
	const runtime = await f.runtimeErrors();
	o.record('unhandled runtime errors (known defects included)', runtime.errors);
	await writeFile(resolve(f.output, 'runtime-errors.json'), JSON.stringify(runtime.errors, null, 2) + '\n');
	if (runtime.errors.length) console.warn(`Observed ${runtime.errors.length} unhandled runtime errors; these remain explicit baseline defects, see runtime-errors.json`);
	const summary = { ...counts, observations: Object.keys(o.values).length, backendBuildDigest: await buildFingerprint() };
	await writeFile(resolve(f.output, 'summary.json'), JSON.stringify({ ...summary, revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), node: process.version }, null, 2) + '\n');
	await verifyBaseline(o.values, f.output, resolve(root, 'scripts/regression/baseline.json'));
	completed = true;
	console.log(JSON.stringify(summary));
} finally {
	await writeFile(resolve(f.output, 'observations.json'), JSON.stringify(o.values, null, 2) + '\n');
	await f.stop();
	await coverage(f.output, f.directory, completed);
}
