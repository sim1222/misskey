import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { localHost, root } from '../regression/harness.mjs';
import { Observations, appVersion, differences, normalizeHashedAssets, verifyBaseline } from '../regression/observations.mjs';
import { computeNextVersion } from '../bump-version.mjs';
import { changedLines, uncoveredChanges } from '../regression/changed-coverage.mjs';
import { requireBackend } from '../regression/harness.mjs';
import { unitSourceFingerprint, verifiedUnitCoverage } from '../regression/unit-coverage.mjs';

test('fixture refuses non-local service hosts before database creation', () => {
	for (const host of ['production.example.com', '192.168.1.1', '127.0.0.1.example.org', '/var/run/postgresql', 'localhost:5432', '']) assert.throws(() => localHost(host));
	assert.equal(localHost('127.0.0.1'), '127.0.0.1');
});

test('application process cannot connect to external hosts or Unix sockets', () => {
	for (const expression of ["require('node:net').connect(443, 'example.com')", "require('node:net').connect({port:443,host:'169.254.169.254'})", "require('node:net').connect('/tmp/socket')"]) {
		assert.throws(() => execFileSync(process.execPath, ['--require', resolve(root, 'scripts/regression/network-guard.cjs'), '-e', expression], { stdio: 'pipe' }), /blocked non-loopback/);
	}
});

test('fixture blocks external DNS including resolver instances and custom promisifiers', () => {
	for (const expression of [
		"require('node:dns').lookup('example.com', () => {})",
		"require('node:dns').resolve4('example.com', () => {})",
		"new (require('node:dns').Resolver)().resolve4('example.com', () => {})",
		"require('node:dns').promises.resolve4('example.com')",
		"new (require('node:dns').promises.Resolver)().resolve6('example.com')",
		"require('node:util').promisify(require('node:dns').lookup)('example.com')",
	]) assert.throws(() => execFileSync(process.execPath, ['--require', resolve(root, 'scripts/regression/network-guard.cjs'), '-e', expression], { stdio: 'pipe' }), /blocked external DNS/);
	const local = execFileSync(process.execPath, ['--require', resolve(root, 'scripts/regression/network-guard.cjs'), '-e', "require('node:util').promisify(require('node:dns').lookup)('localhost').then(result => { if (!['127.0.0.1', '::1'].includes(result.address)) throw Error('Unexpected address'); console.log(result.family); })"], { encoding: 'utf8' });
	assert.match(local.trim(), /^[46]$/);
});

test('normalization preserves privacy fields, nullability, array order and status', () => {
	const o = new Observations('http://127.0.0.1:12345');
	o.alias('abcdefghijkl', 'alice');
	const normalized = o.normalize({ status: 403, body: { userId: 'abcdefghijkl', uri: 'http://127.0.0.1:12345/users/abcdefghijkl', text: null, isHidden: true, permission: ['read:notes', 'write:notes'], createdAt: '2024-01-02T03:04:05.000Z' } });
	assert.equal(normalized.body.uri, '<instance>/users/<alice>');
	assert.equal(normalized.body.createdAt, '<timestamp>');
	assert.equal(normalized.body.text, null);
	assert.equal(normalized.body.isHidden, true);
	assert.equal(normalized.status, 403);
	assert.deepEqual(normalized.body.permission, ['read:notes', 'write:notes']);
});

test('credentials are redacted without losing their presence or null state', () => {
	const o = new Observations('http://127.0.0.1:12345');
	assert.deepEqual(o.normalize({ token: 'random', password: null }), { password: null, token: '<generated-secret>' });
	assert.equal(o.normalize('http://127.0.0.1:12345/auth/random'), '<instance>/auth/<generated-secret>');
});

test('application version is normalized so version bumps do not drift baselines', () => {
	const o = new Observations('http://127.0.0.1:12345');
	assert.deepEqual(
		o.normalize({ version: appVersion, locale: `/assets/locales/en-US.${appVersion}.json` }),
		{ locale: '/assets/locales/en-US.<app-version>.json', version: '<app-version>' },
	);
	assert.equal(computeNextVersion('12.120.0-simkey-2023-12-03', ['--date', '2026-12-11']), '12.120.0-simkey-2026-12-11');
	assert.equal(computeNextVersion('12.120.0-simkey-2026-12-11', ['--date', '2026-12-11']), '12.120.0-simkey-2026-12-11.1');
	assert.equal(computeNextVersion('12.120.0-simkey-2026-12-11.1', ['--date', '2026-12-11']), '12.120.0-simkey-2026-12-11.2');
	assert.equal(computeNextVersion('12.120.0-simkey-2023-12-03', ['12.120.1']), '12.120.1');
	assert.throws(() => computeNextVersion('12.120.0-simkey-2023-12-03', ['not a version']));
	assert.throws(() => computeNextVersion('12.120.0-simkey-2023-12-03', ['12.120.0-simkey-2023-12-03']));
});

test('diff detects leaked text, changed authentication, missing fields and ordering', () => {
	const expected = { status: 401, body: { text: null, isHidden: true, permission: ['read:notes'], items: ['a', 'b'] } };
	for (const changed of [
		{ ...expected, status: 200 },
		{ ...expected, body: { ...expected.body, text: 'secret' } },
		{ ...expected, body: { ...expected.body, isHidden: undefined } },
		{ ...expected, body: { ...expected.body, permission: ['read:notes', 'write:notes'] } },
		{ ...expected, body: { ...expected.body, items: ['b', 'a'] } },
	]) assert.ok(differences(expected, changed).length > 0);
});

test('comparison gate fails on behavior changes and leaves the baseline untouched', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'misskey-regression-gate-'));
	try {
		const path = join(directory, 'baseline.json');
		const text = JSON.stringify({ privateNote: { text: null } });
		await writeFile(path, text);
		await verifyBaseline({ privateNote: { text: null } }, directory, path);
		await assert.rejects(verifyBaseline({ privateNote: { text: 'leaked' } }, directory, path), /Behavior changed/);
		assert.equal(await readFile(path, 'utf8'), text);
		assert.equal(JSON.parse(await readFile(join(directory, 'behavior-diff.json'), 'utf8'))[0].path, '$.privateNote.text');
	} finally { await rm(directory, { recursive: true, force: true }); }
});

test('patch gate detects newly untested executable lines and branch outcomes', () => {
	assert.equal(changedLines('+++ b/packages/backend/src/@types/contract.d.ts\n@@ -0,0 +1 @@\n+declare module "jsonld" {}').size, 0);
	for (const browserSide of ['server/web/boot.js', 'server/web/bios.js', 'server/web/style.css', 'server/web/views/base.pug']) {
		assert.equal(changedLines(`+++ b/packages/backend/src/${browserSide}\n@@ -1 +1 @@\n+x`).size, 0, browserSide);
	}
	assert.equal(changedLines('+++ b/packages/backend/src/server/web/ClientServerService.ts\n@@ -1 +1 @@\n+x').size, 1);
	const path = 'packages/backend/src/example.ts';
	const lines = changedLines(`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -3,0 +4,2 @@\n+if (user) return 1;\n+return 0;`);
	assert.deepEqual([...lines.get(path)], [4, 5]);
	const { createCoverageMap } = requireBackend('istanbul-lib-coverage');
	const location = line => ({ start: { line, column: 0 }, end: { line, column: 20 } });
	const map = createCoverageMap({ [resolve(root, path)]: { path: resolve(root, path), statementMap: { 0: location(4), 1: location(5) }, fnMap: {}, branchMap: { 0: { type: 'if', loc: location(4), locations: [location(4), location(5)] } }, s: { 0: 1, 1: 0 }, f: {}, b: { 0: [1, 0] } } });
	assert.equal(uncoveredChanges(lines, map).length, 2);
	map.data[resolve(root, path)].s[1] = 1;
	map.data[resolve(root, path)].b[0][1] = 1;
	assert.deepEqual(uncoveredChanges(lines, map), []);
});

test('patch coverage rejects stale, altered and mismatched-runtime unit reports', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'misskey-unit-coverage-'));
	try {
		const report = JSON.stringify({});
		await writeFile(join(directory, 'coverage-final.json'), report);
		const metadata = { node: process.version, sourceFingerprint: await unitSourceFingerprint(), reportHash: createHash('sha256').update(report).digest('hex') };
		const save = value => writeFile(join(directory, 'coverage-metadata.json'), JSON.stringify(value));
		await save(metadata); assert.deepEqual(await verifiedUnitCoverage(directory), {});
		await save({ ...metadata, node: 'v0.0.0' }); await assert.rejects(verifiedUnitCoverage(directory), /different Node/);
		await save({ ...metadata, sourceFingerprint: 'old' }); await assert.rejects(verifiedUnitCoverage(directory), /stale/);
		await save(metadata); await writeFile(join(directory, 'coverage-final.json'), '{}\n'); await assert.rejects(verifiedUnitCoverage(directory), /differs/);
	} finally { await rm(directory, { recursive: true, force: true }); }
});

test('determinism report separates run-to-run instability from baseline drift', async () => {
	const { determinismReport } = await import('../regression/determinism.mjs');
	const baseline = { notifications: ['reply', 'renote'], meta: { ok: true } };
	const stable = determinismReport(baseline, [baseline, structuredClone(baseline), structuredClone(baseline)]);
	assert.equal(stable.stable, true);
	assert.equal(stable.matchesBaseline, true);
	assert.deepEqual(stable.runs.map(r => [r.vsFirst.length, r.vsBaseline.length]), [[0, 0], [0, 0], [0, 0]]);

	const swapped = { ...baseline, notifications: ['renote', 'reply'] };
	const flaky = determinismReport(baseline, [baseline, swapped, baseline]);
	assert.equal(flaky.stable, false);
	assert.equal(flaky.matchesBaseline, false);
	assert.deepEqual(flaky.runs[1].vsFirst.map(d => d.path), ['$.notifications.0', '$.notifications.1']);
	assert.deepEqual(flaky.unstablePaths, ['$.notifications.0', '$.notifications.1']);
	assert.deepEqual(flaky.baselineDrift, [], 'a path that differs in only some runs is instability, not drift');

	const drifted = { ...baseline, meta: { ok: false } };
	const consistent = determinismReport(baseline, [drifted, structuredClone(drifted)]);
	assert.equal(consistent.stable, true, 'identical runs are stable even when they differ from the baseline');
	assert.equal(consistent.matchesBaseline, false);
	assert.deepEqual(consistent.runs[0].vsBaseline.map(d => d.path), ['$.meta.ok']);
	assert.deepEqual(consistent.baselineDrift, ['$.meta.ok']);
	const both = determinismReport(baseline, [drifted, { ...drifted, notifications: ['renote', 'reply'] }]);
	assert.deepEqual(both.baselineDrift, ['$.meta.ok']);
	assert.deepEqual(both.unstablePaths, ['$.notifications.0', '$.notifications.1']);
	assert.throws(() => determinismReport(baseline, [baseline]), /at least two runs/);
});

test('fixture planner settings are validated before they reach SQL', async () => {
	const { databaseSettingStatements } = await import('../regression/harness.mjs');
	assert.deepEqual(databaseSettingStatements('regression_1_ab', { enable_seqscan: 'off', random_page_cost: '1.1' }), [
		'ALTER DATABASE "regression_1_ab" SET enable_seqscan = off',
		'ALTER DATABASE "regression_1_ab" SET random_page_cost = 1.1',
	]);
	assert.deepEqual(databaseSettingStatements('regression_1_ab', {}), []);
	for (const settings of [{ 'enable_seqscan; DROP DATABASE x': 'off' }, { enable_seqscan: "off'; --" }, { search_path: 'public' }]) {
		assert.throws(() => databaseSettingStatements('regression_1_ab', settings), /planner setting/);
	}
	assert.throws(() => databaseSettingStatements('production', { enable_seqscan: 'off' }), /fixture database/);
	assert.deepEqual(databaseSettingStatements('regression_1_ab', { timezone: 'Pacific/Kiritimati' }), ["ALTER DATABASE \"regression_1_ab\" SET timezone = 'Pacific/Kiritimati'"]);
	for (const timezone of ["UTC'; DROP DATABASE x; --", 'Asia/Tokyo extra', '']) assert.throws(() => databaseSettingStatements('regression_1_ab', { timezone }), /planner setting/);
});

test('fixture configuration overrides are limited to allowlisted keys and value types', async () => {
	const { validateConfigOverrides } = await import('../regression/harness.mjs');
	const allowed = { mediaProxy: 'https://media-proxy.example.invalid/proxy', proxyRemoteFiles: true, maxFileSize: 1024 };
	assert.equal(validateConfigOverrides(allowed), allowed);
	assert.deepEqual(validateConfigOverrides({}), {});
	assert.deepEqual(validateConfigOverrides({ proxyRemoteFiles: false }), { proxyRemoteFiles: false });
	for (const key of ['url', 'port', 'db', 'redis', 'allowedPrivateNetworks', 'id', 'unknownKey', 'constructor', '__proto__', 'toString']) {
		assert.throws(() => validateConfigOverrides(JSON.parse(`{${JSON.stringify(key)}: "x"}`)), /Unsupported configuration override/, key);
	}
	for (const overrides of [{ mediaProxy: 1 }, { mediaProxy: null }, { proxyRemoteFiles: 'true' }, { maxFileSize: 0 }, { maxFileSize: 1.5 }, { maxFileSize: '1024' }]) {
		assert.throws(() => validateConfigOverrides(overrides), /Unsupported configuration override/);
	}
	for (const overrides of [null, [], 'mediaProxy', Object.create({ mediaProxy: 'x' })]) {
		assert.throws(() => validateConfigOverrides(overrides), /plain object/);
	}
});

test('fixture cluster option is null or one to eight workers, refused before any side effect', async () => {
	const { fixture, validateCluster } = await import('../regression/harness.mjs');
	assert.equal(validateCluster(null), null);
	for (const workers of [1, 2, 8]) assert.deepEqual(validateCluster({ workers }), { workers });
	for (const cluster of [undefined, 2, 'workers', [], {}, { workers: 2, limit: 4 }, Object.create({ workers: 2 }), { workers: 0 }, { workers: 9 }, { workers: -1 }, { workers: 1.5 }, { workers: '2' }, { workers: NaN }, { workers: Infinity }]) {
		assert.throws(() => validateCluster(cluster), /Cluster/, String(JSON.stringify(cluster)));
	}
	// fixture() refuses before it clears its output directory or connects to a service.
	const output = resolve(root, '.maintenance-regression/harness-fixture-options');
	await mkdir(output, { recursive: true });
	await writeFile(join(output, 'kept'), 'kept');
	try {
		await assert.rejects(fixture({ output: 'harness-fixture-options', cluster: { workers: 9 } }), /Cluster workers/);
		await assert.rejects(fixture({ output: 'harness-fixture-options', beforeStart: 'INSERT INTO "user"' }), /beforeStart must be a function/);
		assert.equal(await readFile(join(output, 'kept'), 'utf8'), 'kept');
	} finally { await rm(output, { recursive: true, force: true }); }
});

test('fixture process options (time zone, Redis prefix, temporary directory) are refused before any side effect', async () => {
	const { fixture, validateTimeZone, validateTmpDir } = await import('../regression/harness.mjs');
	assert.equal(validateTimeZone(null), null);
	for (const tz of ['America/St_Johns', 'Pacific/Kiritimati', 'UTC', 'Etc/GMT+3', 'America/Argentina/Buenos_Aires', 'America/Port-au-Prince', 'Asia/Tokyo', 'US/Eastern']) assert.equal(validateTimeZone(tz), tz);
	for (const tz of [undefined, '', 'utc', ':America/St_Johns', '+05:30', 'America/St_Johns extra', "UTC'; --", 'America//St_Johns', 'America/', 'Asia/tokyo', 1, true, {}, []]) {
		assert.throws(() => validateTimeZone(tz), /Unsupported time zone/, String(JSON.stringify(tz)));
	}
	// Node would silently run an unknown zone as UTC.
	assert.throws(() => validateTimeZone('Mars/Olympus_Mons'), /Unknown time zone Mars\/Olympus_Mons/);
	// Intl accepts these spellings, but a process started with them as TZ runs as UTC.
	for (const tz of ['America/ST_JOHNS', 'Utc', 'Asia/TOKYO', 'US/EASTERN']) {
		assert.throws(() => validateTimeZone(tz), new RegExp(`Time zone ${tz} is not the exact name TZ needs`), tz);
	}
	for (const tmpDir of [null, true, '/tmp/misskey-upload', resolve(tmpdir(), 'misskey-upload')]) assert.equal(validateTmpDir(tmpDir), tmpDir);
	for (const tmpDir of [undefined, false, '', 'tmp', './tmp', '../tmp', 1, {}, []]) {
		assert.throws(() => validateTmpDir(tmpDir), /tmpDir must be null, true or an absolute path/, String(JSON.stringify(tmpDir)));
	}
	const output = resolve(root, '.maintenance-regression/harness-fixture-process-options');
	await mkdir(output, { recursive: true });
	await writeFile(join(output, 'kept'), 'kept');
	try {
		await assert.rejects(fixture({ output: 'harness-fixture-process-options', tz: 'Mars/Olympus_Mons' }), /Unknown time zone/);
		await assert.rejects(fixture({ output: 'harness-fixture-process-options', tz: '' }), /Unsupported time zone/);
		await assert.rejects(fixture({ output: 'harness-fixture-process-options', tz: 'America/ST_JOHNS' }), /not the exact name TZ needs/);
		for (const omitRedisPrefix of ['true', 1, null]) {
			await assert.rejects(fixture({ output: 'harness-fixture-process-options', omitRedisPrefix }), /omitRedisPrefix must be a boolean/);
		}
		const fixedPort = process.env.REGRESSION_APP_PORT;
		process.env.REGRESSION_APP_PORT = '41234';
		try {
			await assert.rejects(fixture({ output: 'harness-fixture-process-options', omitRedisPrefix: true }), /omitRedisPrefix cannot be used with REGRESSION_APP_PORT=41234/);
		} finally {
			if (fixedPort === undefined) delete process.env.REGRESSION_APP_PORT;
			else process.env.REGRESSION_APP_PORT = fixedPort;
		}
		await assert.rejects(fixture({ output: 'harness-fixture-process-options', tmpDir: 'relative/tmp' }), /tmpDir must be/);
		assert.equal(await readFile(join(output, 'kept'), 'utf8'), 'kept');
	} finally { await rm(output, { recursive: true, force: true }); }
});

test('an omitted Redis prefix is refused with a fixed application port', async () => {
	const { validateOmitRedisPrefix } = await import('../regression/harness.mjs');
	for (const fixedPort of [undefined, '', '41234']) assert.equal(validateOmitRedisPrefix(false, fixedPort), false, String(fixedPort));
	for (const fixedPort of [undefined, '']) assert.equal(validateOmitRedisPrefix(true, fixedPort), true, String(fixedPort));
	for (const fixedPort of ['41234', '0']) {
		assert.throws(() => validateOmitRedisPrefix(true, fixedPort), new RegExp(`cannot be used with REGRESSION_APP_PORT=${fixedPort}`), fixedPort);
	}
	for (const omitRedisPrefix of ['true', 1, null, undefined]) assert.throws(() => validateOmitRedisPrefix(omitRedisPrefix, undefined), /omitRedisPrefix must be a boolean/);
});

test('a derived Redis prefix is claimed only when a full SCAN finds no key, and keys found are never deleted', async () => {
	const { claimUnusedRedisPrefix } = await import('../regression/harness.mjs');
	const fakeRedis = pages => {
		const calls = [];
		return {
			calls,
			scan: async (cursor, ...args) => { calls.push(['scan', cursor, ...args]); return pages[cursor]; },
			del: async (...keys) => { calls.push(['del', ...keys]); return keys.length; },
		};
	};
	// An empty page with a cursor other than 0 does not end the scan.
	const empty = fakeRedis({ 0: ['7', []], 7: ['3', []], 3: ['0', []] });
	assert.equal(await claimUnusedRedisPrefix(empty, '127.0.0.1:41234'), '127.0.0.1:41234');
	assert.deepEqual(empty.calls, [
		['scan', '0', 'MATCH', '127.0.0.1:41234:*', 'COUNT', 100],
		['scan', '7', 'MATCH', '127.0.0.1:41234:*', 'COUNT', 100],
		['scan', '3', 'MATCH', '127.0.0.1:41234:*', 'COUNT', 100],
	]);
	const leftover = fakeRedis({ 0: ['7', []], 7: ['3', ['127.0.0.1:41234:queue:system:repeat', '127.0.0.1:41234:query:meta_emojis']], 3: ['0', []] });
	await assert.rejects(claimUnusedRedisPrefix(leftover, '127.0.0.1:41234'), error => {
		assert.match(error.message, /Redis already holds keys under 127\.0\.0\.1:41234: \(127\.0\.0\.1:41234:queue:system:repeat, 127\.0\.0\.1:41234:query:meta_emojis\)/);
		assert.match(error.message, /they are kept/);
		return true;
	});
	assert.deepEqual(leftover.calls.map(call => call[0]), ['scan', 'scan'], 'the scan stops at the first keys found and deletes nothing');
	const many = fakeRedis({ 0: ['0', Array.from({ length: 7 }, (_, index) => `127.0.0.1:41234:limit:k${index}`)] });
	await assert.rejects(claimUnusedRedisPrefix(many, '127.0.0.1:41234'), /limit:k4, \.\.\.\)/);
	const missing = fakeRedis({});
	for (const prefix of ['', null, undefined]) await assert.rejects(claimUnusedRedisPrefix(missing, prefix), /prefix is required/);
	assert.deepEqual(missing.calls, [], 'a missing prefix never scans the whole server');
	// fixture() arms stop()'s cleanup with the claimed prefix only, before the application starts.
	const harnessSource = await readFile(resolve(root, 'scripts/regression/harness.mjs'), 'utf8');
	assert.match(harnessSource, /redisPrefix = omitRedisPrefix \? await claimUnusedRedisPrefix\(redis, applicationRedisPrefix\(config\)\) : applicationRedisPrefix\(config\);/);
	assert.ok(harnessSource.indexOf('await claimUnusedRedisPrefix(') < harnessSource.indexOf('await startAfterPrepare('), 'the claim comes before the application starts');
});

test('the application gets TZ and TMPDIR only when they are given, without changing this process', async () => {
	const { applicationEnvironment } = await import('../regression/harness.mjs');
	const before = { ...process.env };
	assert.deepEqual(applicationEnvironment(), {});
	assert.deepEqual(applicationEnvironment({ tz: null, tmpDir: null }), {}, 'the application otherwise inherits TZ and TMPDIR');
	assert.deepEqual(applicationEnvironment({ tz: 'America/St_Johns' }), { TZ: 'America/St_Johns' });
	assert.deepEqual(applicationEnvironment({ tmpDir: '/tmp/regression_1_ab-tmp-x' }), { TMPDIR: '/tmp/regression_1_ab-tmp-x' });
	assert.deepEqual(applicationEnvironment({ tz: 'Pacific/Kiritimati', tmpDir: '/tmp/x' }), { TZ: 'Pacific/Kiritimati', TMPDIR: '/tmp/x' });
	assert.deepEqual({ ...process.env }, before);
});

test('fixture configuration names the Redis prefix unless omitted, and the application derives it from the URL host', async () => {
	const { applicationRedisPrefix, fixtureConfig } = await import('../regression/harness.mjs');
	const database = { host: '127.0.0.1', port: 54318, user: 'postgres', password: '', database: 'postgres' };
	const redis = { host: '127.0.0.1', port: 56318 };
	const options = { name: 'regression_1_ab', base: 'http://127.0.0.1:41234', port: 41234, database, redis };
	const named = fixtureConfig(options);
	assert.deepEqual(named, {
		url: 'http://127.0.0.1:41234', port: 41234, id: 'aid', clusterLimit: 1,
		allowedPrivateNetworks: ['127.0.0.0/8', '::1/128'],
		db: { host: '127.0.0.1', port: 54318, user: 'postgres', pass: '', db: 'regression_1_ab' },
		redis: { host: '127.0.0.1', port: 56318, prefix: 'regression_1_ab' },
	});
	assert.deepEqual(Object.keys(named), ['url', 'port', 'id', 'clusterLimit', 'allowedPrivateNetworks', 'db', 'redis'], 'the written configuration keeps its key order');
	assert.equal(applicationRedisPrefix(named), 'regression_1_ab');
	const omitted = fixtureConfig({ ...options, omitRedisPrefix: true });
	assert.deepEqual(omitted, { ...named, redis: { host: '127.0.0.1', port: 56318 } });
	assert.doesNotMatch(JSON.stringify(omitted), /prefix/, 'the key is left out, not written empty');
	assert.equal(applicationRedisPrefix(omitted), '127.0.0.1:41234', 'the host keeps its port');
	assert.equal(applicationRedisPrefix({ url: 'http://127.0.0.1:41234', redis: { prefix: '' } }), '127.0.0.1:41234', 'an empty prefix counts as unset');
	assert.deepEqual(redis, { host: '127.0.0.1', port: 56318 }, 'the Redis options are copied');
	const clustered = fixtureConfig({ ...options, cluster: { workers: 3 }, overrides: { maxFileSize: 1024 } });
	assert.equal(clustered.clusterLimit, 3);
	assert.equal(clustered.maxFileSize, 1024);
	assert.equal(Object.keys(clustered).at(-1), 'maxFileSize', 'overrides come last');
	// The derivation mirrors the application's own: loadConfig() falls back to the URL
	// host, and the queues append :queue.
	const configSource = await readFile(resolve(root, 'packages/backend/src/config.ts'), 'utf8');
	assert.match(configSource, /mixin\.host = url\.host;/);
	assert.match(configSource, /if \(!config\.redis\.prefix\) config\.redis\.prefix = mixin\.host;/);
	const queueSource = await readFile(resolve(root, 'packages/backend/src/core/queue/QueueModule.ts'), 'utf8');
	assert.match(queueSource, /prefix: config\.redis\.prefix \? `\$\{config\.redis\.prefix\}:queue`/);
});

test('fixture Redis cleanup deletes every key under its prefix with SCAN, page by page', async () => {
	const { deleteKeysWithPrefix } = await import('../regression/harness.mjs');
	const pages = {
		0: ['7', ['127.0.0.1:41234:queue:inbox:id', '127.0.0.1:41234:query:abc']],
		7: ['3', []],
		3: ['0', ['127.0.0.1:41234:limit:x']],
	};
	const calls = [];
	const redis = {
		scan: async (cursor, ...args) => { calls.push(['scan', cursor, ...args]); return pages[cursor]; },
		del: async (...keys) => { calls.push(['del', ...keys]); return keys.length; },
	};
	await deleteKeysWithPrefix(redis, '127.0.0.1:41234');
	assert.deepEqual(calls, [
		['scan', '0', 'MATCH', '127.0.0.1:41234:*', 'COUNT', 100],
		['del', '127.0.0.1:41234:queue:inbox:id', '127.0.0.1:41234:query:abc'],
		['scan', '7', 'MATCH', '127.0.0.1:41234:*', 'COUNT', 100],
		['scan', '3', 'MATCH', '127.0.0.1:41234:*', 'COUNT', 100],
		['del', '127.0.0.1:41234:limit:x'],
	]);
	calls.length = 0;
	await deleteKeysWithPrefix(redis, 'regression_1_ab');
	assert.equal(calls[0][3], 'regression_1_ab:*');
	calls.length = 0;
	for (const prefix of ['', null, undefined]) await assert.rejects(deleteKeysWithPrefix(redis, prefix), /prefix is required/);
	assert.deepEqual(calls, [], 'a missing prefix never scans the whole server');
});

test('fixture queues use the application Redis prefix unless another prefix is given', async () => {
	const { fixtureQueuePrefix } = await import('../regression/remote-actor.mjs');
	assert.equal(fixtureQueuePrefix({ name: 'regression_1_ab', redisPrefix: 'regression_1_ab' }), 'regression_1_ab:queue');
	assert.equal(fixtureQueuePrefix({ name: 'regression_1_ab', redisPrefix: '127.0.0.1:41234' }), '127.0.0.1:41234:queue');
	assert.equal(fixtureQueuePrefix({ name: 'regression_1_ab' }), 'regression_1_ab:queue', 'a fixture without redisPrefix keeps its name');
	assert.equal(fixtureQueuePrefix({ name: 'regression_1_ab', redisPrefix: 'regression_1_ab' }, {}), 'regression_1_ab:queue');
	assert.equal(fixtureQueuePrefix({ name: 'regression_1_ab', redisPrefix: 'regression_1_ab' }, { prefix: '127.0.0.1:41234:queue' }), '127.0.0.1:41234:queue');
	for (const prefix of ['', null, 1]) assert.throws(() => fixtureQueuePrefix({ name: 'regression_1_ab' }, { prefix }), /queue prefix/);
});

test('fixture hooks run after the migrations and before the start, and after the exit and before the drop', async () => {
	const { startAfterPrepare, teardown } = await import('../regression/harness.mjs');
	const db = { fake: 'db' };
	let events = [];
	const step = (name, value) => async (...args) => { events.push(args.length ? [name, ...args] : name); return value; };
	const fail = message => async () => { throw new Error(message); };
	await startAfterPrepare({ db, prepare: step('prepare'), beforeStart: step('beforeStart'), launch: step('launch') });
	assert.deepEqual(events, ['prepare', ['beforeStart', db], 'launch']);
	events = [];
	await startAfterPrepare({ db, prepare: step('prepare'), beforeStart: null, launch: step('launch') });
	assert.deepEqual(events, ['prepare', 'launch']);
	events = [];
	await assert.rejects(startAfterPrepare({ db, prepare: step('prepare'), beforeStart: fail('seed failed'), launch: step('launch') }), /seed failed/);
	assert.deepEqual(events, ['prepare'], 'the application does not start after a failed beforeStart');

	const exit = { code: null, signal: 'SIGTERM' };
	events = [];
	assert.equal(await teardown({ db, stopApplication: step('stop', exit), beforeDrop: step('beforeDrop'), release: step('release') }), exit);
	assert.deepEqual(events, ['stop', ['beforeDrop', db], 'release']);
	events = [];
	assert.equal(await teardown({ db, stopApplication: step('stop', exit), beforeDrop: null, release: step('release') }), exit);
	assert.deepEqual(events, ['stop', 'release']);
	events = [];
	await assert.rejects(teardown({ db, stopApplication: step('stop', exit), beforeDrop: fail('read failed'), release: step('release') }), /read failed/);
	assert.deepEqual(events, ['stop', 'release'], 'the database is released when beforeDrop throws');
	events = [];
	await assert.rejects(teardown({ db, stopApplication: fail('kill failed'), beforeDrop: step('beforeDrop'), release: step('release') }), /kill failed/);
	assert.deepEqual(events, ['release'], 'beforeDrop does not run while the application may still be writing');
});

test('stopping the application reports how it exited and waits a bounded time for its output', async () => {
	const { eventually, stopProcess } = await import('../regression/harness.mjs');
	const start = async source => {
		const child = spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'pipe', 'pipe'] });
		child.output = '';
		child.stdout.on('data', data => { child.output += data; });
		await eventually(() => assert.match(child.output, /ready/), 'child ready');
		return child;
	};
	const ready = "console.log('ready'); setInterval(() => {}, 1000);";
	assert.deepEqual(await stopProcess(await start(ready)), { code: null, signal: 'SIGTERM' });
	const handled = await start(`process.on('SIGTERM', () => { console.log('closing'); process.exit(0); }); ${ready}`);
	assert.deepEqual(await stopProcess(handled), { code: 0, signal: null });
	assert.match(handled.output, /closing/, 'output written while exiting is read');
	assert.deepEqual(await stopProcess(await start(`process.on('SIGTERM', () => {}); ${ready}`), { graceMs: 200 }), { code: null, signal: 'SIGKILL' });
	const exited = spawn(process.execPath, ['-e', 'process.exit(3)'], { stdio: ['ignore', 'pipe', 'pipe'] });
	await once(exited, 'exit');
	assert.deepEqual(await stopProcess(exited), { code: 3, signal: null }, 'an exited process is not signalled');
	assert.deepEqual(await stopProcess(undefined), { code: null, signal: null });
	// Like a cluster worker, a forked child keeps the inherited pipes open after its parent exits.
	const parent = await start(`const c = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 'inherit', 'inherit'] }); console.log('child ' + c.pid); ${ready}`);
	const orphan = Number(/child (\d+)/.exec(parent.output)[1]);
	try {
		const started = Date.now();
		assert.deepEqual(await stopProcess(parent, { drainMs: 300 }), { code: null, signal: 'SIGTERM' });
		assert.ok(Date.now() - started < 3000, 'an inherited pipe does not hold the stop');
	} finally {
		try { process.kill(orphan, 'SIGKILL'); } catch {}
	}
});

test('patch coverage merges every listed runtime coverage report', async () => {
	const { mergedCoverage } = await import('../regression/changed-coverage.mjs');
	const directory = await mkdtemp(join(tmpdir(), 'misskey-merge-coverage-'));
	try {
		const path = resolve(root, 'packages/backend/src/example.ts');
		const location = { start: { line: 1, column: 0 }, end: { line: 1, column: 10 } };
		const file = hits => ({ [path]: { path, statementMap: { 0: location }, fnMap: {}, branchMap: {}, s: { 0: hits }, f: {}, b: {} } });
		await writeFile(join(directory, 'a.json'), JSON.stringify(file(0)));
		await writeFile(join(directory, 'b.json'), JSON.stringify(file(2)));
		const map = await mergedCoverage([join(directory, 'a.json'), join(directory, 'b.json')]);
		assert.equal(map.fileCoverageFor(path).s[0], 2);
		await assert.rejects(mergedCoverage([join(directory, 'missing.json')]), /ENOENT/);
	} finally { await rm(directory, { recursive: true, force: true }); }
});

test('unknown identities are reported instead of being numbered by appearance', () => {
	const o = new Observations('http://127.0.0.1:12345');
	o.alias('abcdefghij01', 'n:seeded');
	assert.deepEqual(o.unknownIdentities([{ id: 'abcdefghij01', userId: 'abcdefghij02', fileIds: ['abcdefghij03'], replyId: null, text: 'abcdefghij04' }]), ['abcdefghij02', 'abcdefghij03']);
	assert.deepEqual(o.unknownIdentities({ id: 'abcdefghij01' }), []);
	assert.equal(o.aliases.size, 1, 'reporting does not create aliases');
});

test('every API and HTTP call settles the application before it returns', async () => {
	const { createServer } = await import('node:http');
	let pendingWrite = false;
	const server = createServer((request, response) => {
		// Like v12 endpoints that respond before an un-awaited write finishes.
		if (request.url === '/api/write') pendingWrite = true;
		response.setHeader('content-type', 'application/json');
		response.end(JSON.stringify({ pendingWrite }));
	});
	await new Promise(listening => server.listen(0, '127.0.0.1', listening));
	try {
		const base = `http://127.0.0.1:${server.address().port}`;
		const events = [];
		const o = new Observations(base, { settle: async () => { events.push('settle'); pendingWrite = false; } });
		await o.api('write', 'write');
		events.push('returned');
		assert.deepEqual(await o.api('read after write', 'read'), { pendingWrite: false });
		await o.http('page after write', '/page');
		assert.deepEqual(events, ['settle', 'returned', 'settle', 'settle']);
		await assert.rejects(o.api('unexpected status still settles', 'write', {}, null, 204));
		assert.equal(events.length, 4 + 1);
		assert.deepEqual(new Observations(base).values, {}, 'settling is optional');
		const stuck = new Observations(base, { settle: async () => { throw new Error('not idle'); } });
		await assert.rejects(stuck.api('wrong status', 'read', {}, null, 204), /wrong status: read/, 'the response is reported before the idle failure');
		assert.equal(stuck.values['wrong status'].status, 200, 'the response is recorded before the idle failure');
		await assert.rejects(stuck.api('right status', 'read'), /not idle/);
		assert.ok(Object.hasOwn(stuck.values, 'right status'));
		await assert.rejects(stuck.http('page', '/page'), /not idle/);
		assert.ok(Object.hasOwn(stuck.values, 'page'));
	} finally { server.close(); }
});

test('racy response fields keep their presence but not their value', () => {
	const o = new Observations('http://127.0.0.1:12345');
	o.racy('unpin', ['pinnedNoteIds', 'pinnedNotes']);
	o.record('unpin', { status: 200, body: { id: 'abcdefghij01', pinnedNoteIds: ['abcdefghij02'], pinnedNotes: [{ id: 'abcdefghij02' }], name: 'a' } });
	o.record('other', { status: 200, body: { pinnedNoteIds: [] } });
	assert.deepEqual(o.values.unpin.body, { id: '<id-0>', name: 'a', pinnedNoteIds: '<racy-in-v12>', pinnedNotes: '<racy-in-v12>' });
	assert.deepEqual(o.values.other.body, { pinnedNoteIds: [] }, 'only the named observation is masked');
	o.record('unpin missing field', { status: 400, body: { error: {} } });
	o.racy('absent', ['pinnedNoteIds']);
	o.record('absent', { status: 400, body: { error: {} } });
	assert.deepEqual(o.values.absent.body, { error: {} }, 'a missing field stays missing');
	assert.equal(o.aliases.has('abcdefghij02'), false, 'masked ids do not shift later aliases');
});

test('determinism runs every suite by default or only the named ones', async () => {
	const { selectSuites } = await import('../regression/determinism.mjs');
	assert.deepEqual(selectSuites([]).map(suite => suite.name), ['regression', 'read-matrix', 'stream-matrix', 'screen-matrix', 'write-matrix', 'config-variants', 'config-object-storage', 'config-redis-default-prefix']);
	assert.deepEqual(selectSuites(['read-matrix']).map(suite => suite.name), ['read-matrix']);
	assert.throws(() => selectSuites(['regresion']), /Unknown determinism suite regresion/);
});

test('determinism compares the recorded runs of one suite in run order', async () => {
	const { runFiles } = await import('../regression/determinism.mjs');
	assert.deepEqual(runFiles(['read-matrix-run-10.json', 'read-matrix-run-2.json', 'regression-run-1.json', 'read-matrix-report.json', 'read-matrix-run-1.json'], 'read-matrix'),
		['read-matrix-run-1.json', 'read-matrix-run-2.json', 'read-matrix-run-10.json']);
});

test('http records the same fields as before unless more of the response is observed', async () => {
	const { createServer } = await import('node:http');
	const server = createServer((request, response) => {
		response.setHeader('content-type', 'application/json');
		response.setHeader('cache-control', 'max-age=180');
		response.end(JSON.stringify({ path: request.url }));
	});
	await new Promise(listening => server.listen(0, '127.0.0.1', listening));
	try {
		const o = new Observations(`http://127.0.0.1:${server.address().port}`);
		assert.deepEqual(await o.http('plain', '/plain', 200, { headers: { accept: 'application/json' } }), { path: '/plain' });
		assert.deepEqual(o.values.plain, { body: { path: '/plain' }, contentType: 'application/json', status: 200 });
	} finally { server.close(); }
});

test('http observes allowlisted headers, header presence and header names with normalized values', async () => {
	const { createServer } = await import('node:http');
	let base;
	let generated;
	const server = createServer((request, response) => {
		if (request.url === '/chunked') {
			response.setHeader('content-type', 'text/plain');
			response.write('chunk');
			response.end();
			return;
		}
		response.setHeader('content-type', 'application/activity+json; charset=utf-8');
		response.setHeader('cache-control', 'public, max-age=180');
		response.setHeader('content-disposition', 'inline; filename="a.png"');
		response.setHeader('content-security-policy', "default-src 'none'");
		response.setHeader('x-frame-options', 'DENY');
		response.setHeader('x-content-type-options', 'nosniff');
		response.setHeader('vary', 'Accept, Accept-Encoding');
		response.setHeader('location', `${base}/notes/abcdefghij01?from=${generated}`);
		response.setHeader('access-control-allow-origin', base);
		response.setHeader('access-control-expose-headers', 'Link');
		response.setHeader('etag', `W/"${Date.now()}"`);
		response.setHeader('last-modified', new Date().toUTCString());
		response.setHeader('x-request-id', String(Math.random()));
		response.setHeader('set-cookie', 'session=random');
		response.end('{}');
	});
	await new Promise(listening => server.listen(0, '127.0.0.1', listening));
	try {
		base = `http://127.0.0.1:${server.address().port}`;
		const o = new Observations(base);
		o.alias('abcdefghij01', 'note');
		generated = (Date.now() - Date.UTC(2000, 0, 1)).toString(36).padStart(8, '0') + 'x1';
		const aliases = o.aliases.size;
		await o.http('headers', '/headers', 200, { observe: { headers: true, headerNames: true } });
		assert.deepEqual(o.values.headers.headers, {
			'access-control-allow-origin': '<instance>',
			'access-control-expose-headers': 'Link',
			'cache-control': 'public, max-age=180',
			'content-disposition': 'inline; filename="a.png"',
			'content-length': '<present>',
			'content-security-policy': "default-src 'none'",
			'content-type': 'application/activity+json; charset=utf-8',
			etag: '<present>',
			'last-modified': '<present>',
			location: '<instance>/notes/<note>?from=<generated-id>',
			vary: 'Accept, Accept-Encoding',
			'x-content-type-options': 'nosniff',
			'x-frame-options': 'DENY',
		});
		assert.equal(o.aliases.size, aliases, 'header values create no aliases');
		assert.deepEqual(o.values.headers.headerNames, ['access-control-allow-origin', 'access-control-expose-headers', 'cache-control', 'content-disposition', 'content-length', 'content-security-policy', 'content-type', 'etag', 'last-modified', 'location', 'set-cookie', 'vary', 'x-content-type-options', 'x-frame-options', 'x-request-id']);
		const raw = await fetch(`${base}/chunked`);
		await raw.text();
		for (const header of ['date', 'connection', 'keep-alive', 'transfer-encoding']) assert.ok(raw.headers.has(header), `the server sends ${header}`);
		await o.http('chunked', '/chunked', 200, { observe: { headers: true, headerNames: true } });
		assert.deepEqual(o.values.chunked.headers, { 'content-type': 'text/plain' }, 'absent headers stay absent');
		assert.deepEqual(o.values.chunked.headerNames, ['content-type'], 'transport headers are left out');
		assert.deepEqual(o.values.chunked.body, 'chunk');
	} finally { server.close(); }
});

test('http keeps a redirect response when asked to', async () => {
	const { createServer } = await import('node:http');
	let base;
	const server = createServer((request, response) => {
		if (request.url === '/target') return response.end('target');
		response.statusCode = 302;
		response.setHeader('location', `${base}/target`);
		response.end();
	});
	await new Promise(listening => server.listen(0, '127.0.0.1', listening));
	try {
		base = `http://127.0.0.1:${server.address().port}`;
		const o = new Observations(base);
		await o.http('manual', '/redirect', 302, { redirect: 'manual', observe: { headers: true, body: 'none' } });
		assert.deepEqual(o.values.manual, { contentType: null, headers: { 'content-length': '<present>', location: '<instance>/target' }, status: 302 });
		assert.equal(await o.http('followed', '/redirect'), 'target');
		assert.equal(o.values.followed.status, 200);
	} finally { server.close(); }
});

test('http records the body as parsed, as a digest, not at all or through a function', async () => {
	const { createServer } = await import('node:http');
	const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00, 0x7b]);
	const server = createServer((request, response) => response.end(request.url === '/binary' ? bytes : `{"url":"http://127.0.0.1:${server.address().port}/x"}`));
	await new Promise(listening => server.listen(0, '127.0.0.1', listening));
	try {
		const base = `http://127.0.0.1:${server.address().port}`;
		const o = new Observations(base);
		await o.http('digest', '/binary', 200, { observe: { body: 'sha256' } });
		assert.deepEqual(o.values.digest.body, { sha256: createHash('sha256').update(bytes).digest('hex') });
		assert.deepEqual(await o.http('none', '/json', 200, { observe: { body: 'none' } }), { url: `${base}/x` }, 'the parsed body is still returned');
		assert.ok(!Object.hasOwn(o.values.none, 'body'));
		await o.http('function', '/json', 200, { observe: { body: (raw, response) => ({ length: raw.length, url: JSON.parse(raw).url, status: response.status }) } });
		assert.deepEqual(o.values.function.body, { length: Buffer.byteLength(`{"url":"${base}/x"}`), status: 200, url: '<instance>/x' });
		await assert.rejects(o.http('unknown mode', '/json', 200, { observe: { body: 'md5' } }), /unknown body mode md5/);
		await assert.rejects(o.http('wrong status', '/binary', 404, { observe: { body: 'none' } }), /wrong status: /, 'a wrong status is reported in every body mode');
		assert.ok(!Object.hasOwn(o.values, 'wrong status'));
	} finally { server.close(); }
});

test('hashed client asset names are normalized to their name and extension', () => {
	assert.equal(normalizeHashedAssets('http://127.0.0.1:12345/assets/app-CHywW0Bd.js'), 'http://127.0.0.1:12345/assets/<asset:app.js>');
	assert.equal(normalizeHashedAssets('/assets/KaTeX_Caligraphic-Regular-CTRA-rTL.woff'), '/assets/<asset:KaTeX_Caligraphic-Regular.woff>');
	assert.equal(normalizeHashedAssets('/assets/KaTeX_Caligraphic-Bold-Dq_IR9rO.woff2'), '/assets/<asset:KaTeX_Caligraphic-Bold.woff2>');
	assert.equal(normalizeHashedAssets('<link href="/assets/app-CHywW0Bd.css"><script src="/assets/vue-Ab_d-123.js.map">'), '<link href="/assets/<asset:app.css>"><script src="/assets/<asset:vue.js.map>">');
	assert.equal(normalizeHashedAssets('See /assets/app-CHywW0Bd.js.'), 'See /assets/<asset:app.js>.', 'a trailing period is not part of the extension');
	for (const unchanged of ['/assets/ai.png', '/assets/emoji-picker.png', '/static-assets/app-CHywW0Bd.js', 'app-CHywW0Bd.js']) assert.equal(normalizeHashedAssets(unchanged), unchanged);
	const date = new Date(0);
	assert.deepEqual(normalizeHashedAssets({ list: ['/assets/app-CHywW0Bd.js', 1, null], nested: { src: '/assets/misskey-AbCdEf12.svg' }, date }), { list: ['/assets/<asset:app.js>', 1, null], nested: { src: '/assets/<asset:misskey.svg>' }, date });
});

test('only observations that opt in normalize hashed client asset names', async () => {
	const o = new Observations('http://127.0.0.1:12345');
	assert.equal(o.normalize('/assets/misskey-AbCdEf12.svg'), '/assets/misskey-AbCdEf12.svg', 'other suites record asset paths as they are');
	o.record('direct', { src: '/assets/misskey-AbCdEf12.svg' });
	assert.equal(o.values.direct.src, '/assets/misskey-AbCdEf12.svg');
	const { createServer } = await import('node:http');
	const server = createServer((request, response) => {
		response.setHeader('content-type', 'text/html');
		response.setHeader('location', '/assets/app-CHywW0Bd.js');
		response.end('<script src="/assets/app-CHywW0Bd.js"></script>');
	});
	await new Promise(listening => server.listen(0, '127.0.0.1', listening));
	try {
		const http = new Observations(`http://127.0.0.1:${server.address().port}`);
		const html = await http.http('plain', '/');
		assert.equal(http.values.plain.body, '<script src="/assets/app-CHywW0Bd.js"></script>', 'without observe the record is unchanged');
		assert.equal(html, '<script src="/assets/app-CHywW0Bd.js"></script>', 'the returned body is never normalized');
		await http.http('observed', '/', 200, { observe: {} });
		assert.equal(http.values.observed.body, '<script src="/assets/<asset:app.js>"></script>');
		await http.http('observed headers', '/', 200, { observe: { headers: true, body: (raw) => ({ text: raw.toString() }) } });
		assert.equal(http.values['observed headers'].headers.location, '/assets/<asset:app.js>');
		assert.equal(http.values['observed headers'].body.text, '<script src="/assets/<asset:app.js>"></script>');
	} finally { server.close(); }
});
