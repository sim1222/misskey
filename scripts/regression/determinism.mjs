import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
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
];

/** The named suites, or every suite when none is named. CI runs each suite as its own job. */
export function selectSuites(names) {
	for (const name of names) assert.ok(suites.some(suite => suite.name === name), `Unknown determinism suite ${name}`);
	return names.length ? suites.filter(suite => names.includes(suite.name)) : suites;
}

async function main() {
	const root = fileURLToPath(new URL('../../', import.meta.url));
	const count = Number(process.argv[2] ?? 5);
	assert.ok(Number.isInteger(count) && count >= 2, `Usage: determinism.mjs [runs>=2] [${suites.map(suite => suite.name).join('|')}...]`);
	const selected = selectSuites(process.argv.slice(3));
	const output = resolve(root, '.maintenance-regression/determinism');
	await rm(output, { recursive: true, force: true });
	await mkdir(output, { recursive: true });
	const node = (...args) => spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' }).status;
	assert.equal(node('scripts/regression/build.mjs'), 0, 'Regression build failed');
	const failures = [];
	for (const suite of selected) {
		const runs = [];
		for (let index = 1; index <= count; index++) {
			console.log(`Determinism ${suite.name} run ${index}/${count}`);
			assert.equal(node(...suite.args), 0, `${suite.name} run ${index} failed`);
			const path = resolve(output, `${suite.name}-run-${index}.json`);
			await copyFile(resolve(root, suite.observations), path);
			runs.push(JSON.parse(await readFile(path, 'utf8')));
		}
		const report = determinismReport(JSON.parse(await readFile(resolve(root, suite.baseline), 'utf8')), runs);
		await writeFile(resolve(output, `${suite.name}-report.json`), JSON.stringify(report, null, 2) + '\n');
		console.log(JSON.stringify({ suite: suite.name, runs: count, stable: report.stable, matchesBaseline: report.matchesBaseline, unstablePaths: report.unstablePaths.slice(0, 20), baselineDrift: report.baselineDrift.slice(0, 20), baselineDifferences: report.runs.map(run => run.vsBaseline.length) }));
		if (!report.stable) failures.push(`${suite.name} runs differ at ${report.unstablePaths.slice(0, 12).join(', ')}`);
		else if (!report.matchesBaseline) failures.push(`${suite.name} runs differ from the baseline`);
	}
	assert.deepEqual(failures, [], `${failures.join('; ')}; see ${output}/<suite>-report.json`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
