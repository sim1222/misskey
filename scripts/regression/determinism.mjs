import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { differences } from './observations.mjs';

/**
 * Compares repeated observation runs of the same build. Run-to-run differences
 * (`unstablePaths`) mean the harness or the application is nondeterministic;
 * baseline differences shared by every run (`baselineDrift`) are behavior drift.
 */
export function determinismReport(baseline, runs) {
	assert.ok(runs.length >= 2, 'Determinism needs at least two runs');
	const report = runs.map(run => ({ vsFirst: differences(runs[0], run), vsBaseline: differences(baseline, run) }));
	const driftedPaths = report.map(run => new Set(run.vsBaseline.map(d => d.path)));
	return {
		stable: report.every(run => run.vsFirst.length === 0),
		matchesBaseline: report.every(run => run.vsBaseline.length === 0),
		unstablePaths: [...new Set(report.flatMap(run => run.vsFirst.map(d => d.path)))].sort(),
		baselineDrift: [...driftedPaths[0]].filter(path => driftedPaths.every(paths => paths.has(path))).sort(),
		runs: report,
	};
}

// Each suite records observations without its baseline gate so every run is
// collected; the report compares the runs with each other and the baseline.
const suites = [
	{ name: 'regression', args: ['scripts/regression/run.mjs', '--record'], observations: '.maintenance-regression/latest/observations.json', baseline: 'scripts/regression/baseline.json' },
	{ name: 'read-matrix', args: ['scripts/regression/read-matrix.mjs', '--variant', 'normal', '--record'], observations: '.maintenance-regression/read-matrix-normal/observations.json', baseline: 'scripts/regression/read-matrix-baseline.json' },
	{ name: 'stream-matrix', args: ['scripts/regression/stream-matrix.mjs', '--record'], observations: '.maintenance-regression/stream-matrix/observations.json', baseline: 'scripts/regression/stream-matrix-baseline.json' },
	{ name: 'screen-matrix', args: ['scripts/regression/screen-matrix.mjs', '--record'], observations: '.maintenance-regression/screen-matrix/observations.json', baseline: 'scripts/regression/screen-matrix-baseline.json' },
	{ name: 'write-matrix', args: ['scripts/regression/write-matrix.mjs', '--record'], observations: '.maintenance-regression/write-matrix/observations.json', baseline: 'scripts/regression/write-matrix-baseline.json' },
	{ name: 'config-variants', args: ['scripts/regression/config-variants.mjs', '--variant', 'media-proxy', '--record'], observations: '.maintenance-regression/config-variant-media-proxy/observations.json', baseline: 'scripts/regression/config-variants-baseline.json', baselinePrefix: 'media-proxy ' },
	{ name: 'config-object-storage', args: ['scripts/regression/config-variants.mjs', '--variant', 'object-storage', '--record'], observations: '.maintenance-regression/config-variant-object-storage/observations.json', baseline: 'scripts/regression/config-variants-baseline.json', baselinePrefix: 'object-storage ' },
	{ name: 'config-redis-default-prefix', args: ['scripts/regression/config-variants.mjs', '--variant', 'redis-default-prefix', '--record'], observations: '.maintenance-regression/config-variant-redis-default-prefix/observations.json', baseline: 'scripts/regression/config-variants-baseline.json', baselinePrefix: 'redis-default-prefix ' },
];

/** The named suites, or every suite when none is named. CI runs each suite as its own job. */
export function selectSuites(names) {
	for (const name of names) assert.ok(suites.some(suite => suite.name === name), `Unknown determinism suite ${name}`);
	return names.length ? suites.filter(suite => names.includes(suite.name)) : suites;
}

/** Recorded run files of a suite (`<suite>-run-<n>.json`), in run order. */
export function runFiles(names, suite) {
	const index = name => Number(new RegExp(`^${suite}-run-(\\d+)\\.json$`).exec(name)?.[1]);
	return names.filter(name => Number.isInteger(index(name))).sort((a, b) => index(a) - index(b));
}

const root = fileURLToPath(new URL('../../', import.meta.url));
const output = resolve(root, '.maintenance-regression/determinism');
const node = (...args) => spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' }).status;

async function record(suite, index) {
	console.log(`Determinism ${suite.name} run ${index}`);
	assert.equal(node(...suite.args), 0, `${suite.name} run ${index} failed`);
	await copyFile(resolve(root, suite.observations), resolve(output, `${suite.name}-run-${index}.json`));
}

/** Compares every recorded run of a suite; returns the failure, or null. */
async function compare(suite) {
	const files = runFiles(await readdir(output), suite.name);
	const runs = await Promise.all(files.map(async name => JSON.parse(await readFile(resolve(output, name), 'utf8'))));
	const rawBaseline = JSON.parse(await readFile(resolve(root, suite.baseline), 'utf8'));
	const baseline = suite.baselinePrefix
		? Object.fromEntries(Object.entries(rawBaseline).filter(([key]) => key.startsWith(suite.baselinePrefix)))
		: rawBaseline;
	const report = determinismReport(baseline, runs);
	await writeFile(resolve(output, `${suite.name}-report.json`), JSON.stringify(report, null, 2) + '\n');
	console.log(JSON.stringify({ suite: suite.name, runs: runs.length, stable: report.stable, matchesBaseline: report.matchesBaseline, unstablePaths: report.unstablePaths.slice(0, 20), baselineDrift: report.baselineDrift.slice(0, 20), baselineDifferences: report.runs.map(run => run.vsBaseline.length) }));
	if (!report.stable) return `${suite.name} runs differ at ${report.unstablePaths.slice(0, 12).join(', ')}`;
	if (!report.matchesBaseline) return `${suite.name} runs differ from the baseline`;
	return null;
}

// Usage:
//   determinism.mjs <runs> [suite...]    record and compare locally, one run after another
//   determinism.mjs record <suite> <n>   record run n (CI runs each in its own job)
//   determinism.mjs compare <suite>      compare the runs collected in the output directory
async function main() {
	const [command, ...rest] = process.argv.slice(2);
	if (command === 'record' || command === 'compare') {
		const [suite] = selectSuites([rest[0]]);
		await mkdir(output, { recursive: true });
		if (command === 'record') {
			const index = Number(rest[1]);
			assert.ok(Number.isInteger(index) && index >= 1, 'Usage: determinism.mjs record <suite> <run>');
			assert.equal(node('scripts/regression/build.mjs'), 0, 'Regression build failed');
			return record(suite, index);
		}
		const failure = await compare(suite);
		assert.equal(failure, null, `${failure}; see ${output}/${suite.name}-report.json`);
		return;
	}
	const count = Number(command ?? 5);
	assert.ok(Number.isInteger(count) && count >= 2, `Usage: determinism.mjs [runs>=2] [${suites.map(suite => suite.name).join('|')}...]`);
	const selected = selectSuites(rest);
	await rm(output, { recursive: true, force: true });
	await mkdir(output, { recursive: true });
	assert.equal(node('scripts/regression/build.mjs'), 0, 'Regression build failed');
	const failures = [];
	for (const suite of selected) {
		for (let index = 1; index <= count; index++) await record(suite, index);
		const failure = await compare(suite);
		if (failure) failures.push(failure);
	}
	assert.deepEqual(failures, [], `${failures.join('; ')}; see ${output}/<suite>-report.json`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
