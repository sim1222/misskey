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

async function main() {
	const root = fileURLToPath(new URL('../../', import.meta.url));
	const count = Number(process.argv[2] ?? 5);
	assert.ok(Number.isInteger(count) && count >= 2, 'Usage: determinism.mjs [runs>=2]');
	const output = resolve(root, '.maintenance-regression/determinism');
	await rm(output, { recursive: true, force: true });
	await mkdir(output, { recursive: true });
	const node = (...args) => spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' }).status;
	assert.equal(node('scripts/regression/build.mjs'), 0, 'Regression build failed');
	const runs = [];
	for (let index = 1; index <= count; index++) {
		console.log(`Determinism run ${index}/${count}`);
		// Recording skips the baseline gate so every run is collected; the report compares them below.
		assert.equal(node('scripts/regression/run.mjs', '--record'), 0, `Regression run ${index} failed`);
		const path = resolve(output, `run-${index}.json`);
		await copyFile(resolve(root, '.maintenance-regression/latest/observations.json'), path);
		runs.push(JSON.parse(await readFile(path, 'utf8')));
	}
	const baseline = JSON.parse(await readFile(resolve(root, 'scripts/regression/baseline.json'), 'utf8'));
	const report = determinismReport(baseline, runs);
	await writeFile(resolve(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
	console.log(JSON.stringify({ runs: count, stable: report.stable, matchesBaseline: report.matchesBaseline, unstablePaths: report.unstablePaths.slice(0, 20), baselineDrift: report.baselineDrift.slice(0, 20), baselineDifferences: report.runs.map(run => run.vsBaseline.length) }));
	assert.ok(report.stable, `Runs differ at ${report.unstablePaths.slice(0, 12).join(', ')}; see ${output}/report.json`);
	assert.ok(report.matchesBaseline, `Runs differ from the baseline; see ${output}/report.json`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
