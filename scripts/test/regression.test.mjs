import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { localHost, root } from '../regression/harness.mjs';
import { Observations, differences, verifyBaseline } from '../regression/observations.mjs';
import { changedLines, uncoveredChanges } from '../regression/changed-coverage.mjs';
import { requireBackend } from '../regression/harness.mjs';
import { createHash } from 'node:crypto';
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
	assert.deepEqual(selectSuites([]).map(suite => suite.name), ['regression', 'read-matrix', 'stream-matrix', 'screen-matrix', 'write-matrix']);
	assert.deepEqual(selectSuites(['read-matrix']).map(suite => suite.name), ['read-matrix']);
	assert.throws(() => selectSuites(['regresion']), /Unknown determinism suite regresion/);
});

test('determinism compares the recorded runs of one suite in run order', async () => {
	const { runFiles } = await import('../regression/determinism.mjs');
	assert.deepEqual(runFiles(['read-matrix-run-10.json', 'read-matrix-run-2.json', 'regression-run-1.json', 'read-matrix-report.json', 'read-matrix-run-1.json'], 'read-matrix'),
		['read-matrix-run-1.json', 'read-matrix-run-2.json', 'read-matrix-run-10.json']);
});
