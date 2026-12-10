#!/usr/bin/env node
/**
 * Builds the root production Dockerfile and boots the resulting image with its
 * default entrypoint/command (tini -> npm run migrateandstart) against
 * PostgreSQL 18 and the digest-pinned Redis image declared in docker-compose.yml.
 *
 * Verifies migrations, multi-worker cluster startup, native modules (sharp,
 * re2, msgpackr-extract), runtime packages (ca-certificates, ffmpeg/ffprobe),
 * HTTP responses (including live sharp rendering on /twemoji-badge), Redis
 * default-prefix layout, and clean SIGTERM shutdown.
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const appVersion = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8')).version;
assert.ok(typeof appVersion === 'string' && appVersion.length > 0, 'package.json version');

const composeText = await readFile(resolve(root, 'docker-compose.yml'), 'utf8');
const redisImageMatch = composeText.match(/^\s*redis:\s*(?:\n\s+.*)*?\n\s+image:\s*(\S+)/m);
assert.ok(redisImageMatch, 'Could not find redis image in docker-compose.yml');
const redisImage = redisImageMatch[1];
assert.match(redisImage, /@sha256:[0-9a-f]{64}$/, `docker-compose.yml redis image must be pinned by sha256 digest (got ${redisImage})`);

const postgresImage = 'postgres:18-alpine';
const suffix = `${process.pid}-${Date.now().toString(36)}`;
const imageTag = `misskey-docker-smoke:${suffix}`;
const networkName = `misskey-docker-smoke-${suffix}`;
const pgName = `misskey-docker-smoke-pg-${suffix}`;
const redisName = `misskey-docker-smoke-redis-${suffix}`;
const webName = `misskey-docker-smoke-web-${suffix}`;

async function docker(args, { cwd = root, maxBuffer = 64 * 1024 * 1024 } = {}) {
	const { stdout, stderr } = await execFileAsync('docker', args, { cwd, maxBuffer });
	return { stdout, stderr };
}

function dockerStream(args, { cwd = root } = {}) {
	return new Promise((resolvePromise, reject) => {
		const child = spawn('docker', args, { cwd, stdio: 'inherit' });
		child.on('error', reject);
		child.on('exit', (code, signal) => {
			if (code === 0) resolvePromise();
			else reject(new Error(`docker ${args[0]} failed (code=${code}, signal=${signal})`));
		});
	});
}

async function waitFor(fn, label, timeoutMs = 90_000, intervalMs = 1000) {
	const deadline = Date.now() + timeoutMs;
	let lastError;
	while (Date.now() < deadline) {
		try {
			const value = await fn();
			if (value) return value;
		} catch (error) {
			lastError = error;
		}
		await delay(intervalMs);
	}
	throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

const configDir = await mkdtemp(resolve(tmpdir(), 'misskey-docker-smoke-'));
let imageBuilt = false;

try {
	console.log(`Building production Dockerfile (${imageTag})...`);
	await dockerStream(['build', '--progress=plain', '-t', imageTag, '.']);
	imageBuilt = true;

	await writeFile(resolve(configDir, 'default.yml'), [
		'url: http://127.0.0.1:3000/',
		'port: 3000',
		'id: aid',
		'clusterLimit: 2',
		'db:',
		'  host: pg',
		'  port: 5432',
		'  db: misskey',
		'  user: postgres',
		'  pass: postgres',
		'redis:',
		'  host: redis',
		'  port: 6379',
		'',
	].join('\n'));

	await docker(['network', 'create', networkName]);
	await docker([
		'run', '-d', '--name', pgName, '--network', networkName, '--network-alias', 'pg',
		'-e', 'POSTGRES_PASSWORD=postgres', '-e', 'POSTGRES_DB=misskey',
		postgresImage,
	]);
	await docker([
		'run', '-d', '--name', redisName, '--network', networkName, '--network-alias', 'redis',
		redisImage,
	]);

	await waitFor(async () => {
		await docker(['exec', pgName, 'pg_isready', '-U', 'postgres', '-d', 'misskey']);
		const { stdout } = await docker(['exec', redisName, 'redis-cli', 'ping']);
		return stdout.trim() === 'PONG';
	}, 'PostgreSQL and Redis', 45_000);

	await docker([
		'run', '-d', '--name', webName, '--network', networkName,
		'-v', `${configDir}:/misskey/.config:ro`,
		imageTag,
	]);

	console.log('Waiting for migrations and cluster startup...');
	await waitFor(async () => {
		const { stdout: status } = await docker(['inspect', '-f', '{{.State.Status}}', webName]);
		const { stdout, stderr } = await docker(['logs', webName]);
		const logs = stdout + stderr;
		if (status.trim() !== 'running') {
			throw new Error(`web container exited early (${status.trim()}):\n${logs.slice(-4000)}`);
		}
		return logs.includes('All workers started') && logs.includes('Now listening on port 3000');
	}, 'All workers started', 120_000);

	const { stdout: migrationCountRaw } = await docker([
		'exec', pgName, 'psql', '-U', 'postgres', '-d', 'misskey', '-tAc', 'SELECT count(*) FROM migrations;',
	]);
	const migrationCount = Number(migrationCountRaw.trim());
	assert.ok(Number.isInteger(migrationCount) && migrationCount >= 154, `Expected >= 154 migrations, got ${migrationCountRaw}`);

	const { stdout: procsRaw } = await docker([
		'exec', webName, 'sh', '-c',
		'for p in /proc/[0-9]*; do [ -r "$p/cmdline" ] && tr "\\0" " " < "$p/cmdline" && echo; done',
	]);
	const procs = procsRaw.split('\n').map(line => line.trim()).filter(Boolean);
	assert.equal(procs.filter(line => line === 'Misskey (master)').length, 1, `Expected 1 master process, got:\n${procsRaw}`);
	assert.equal(procs.filter(line => line === 'Misskey (worker)').length, 2, `Expected 2 worker processes, got:\n${procsRaw}`);

	const { stdout: runtimeRaw } = await docker([
		'exec', webName, 'node', '-e',
		`
		const fs = require('node:fs');
		const sharp = require('/misskey/packages/backend/node_modules/sharp');
		const RE2 = require('/misskey/packages/backend/node_modules/re2');
		const msgpackr = require('/misskey/packages/backend/node_modules/msgpackr-extract');
		console.log(JSON.stringify({
			node: process.version,
			nodeEnv: process.env.NODE_ENV,
			sharp: sharp.versions.sharp,
			re2: new RE2('^ok$').test('ok'),
			msgpackr: typeof msgpackr,
			caCerts: fs.existsSync('/etc/ssl/certs/ca-certificates.crt'),
		}));
		`,
	]);
	const runtime = JSON.parse(runtimeRaw.trim());
	assert.equal(runtime.nodeEnv, 'production');
	assert.ok(runtime.sharp, 'sharp version missing');
	assert.equal(runtime.re2, true);
	assert.equal(runtime.msgpackr, 'object');
	assert.equal(runtime.caCerts, true, 'ca-certificates bundle missing');

	await docker(['exec', webName, 'sh', '-c', 'ffmpeg -version >/dev/null && ffprobe -version >/dev/null']);

	const { stdout: httpRaw } = await docker([
		'exec', webName, 'node', '-e',
		`
		(async () => {
			const metaRes = await fetch('http://127.0.0.1:3000/api/meta', {
				method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
			});
			const meta = await metaRes.json();
			const htmlRes = await fetch('http://127.0.0.1:3000/');
			const html = await htmlRes.text();
			const manifestRes = await fetch('http://127.0.0.1:3000/manifest.json');
			const badgeRes = await fetch('http://127.0.0.1:3000/twemoji-badge/2764.png');
			const badge = Buffer.from(await badgeRes.arrayBuffer());
			console.log(JSON.stringify({
				metaStatus: metaRes.status,
				metaVersion: meta.version,
				htmlStatus: htmlRes.status,
				htmlHasRoot: html.includes('misskey_app'),
				manifestStatus: manifestRes.status,
				badgeStatus: badgeRes.status,
				badgeType: badgeRes.headers.get('content-type'),
				badgePng: badge.subarray(0, 4).toString('hex') === '89504e47',
				badgeBytes: badge.length,
			}));
		})().catch(error => { console.error(error); process.exit(1); });
		`,
	]);
	const http = JSON.parse(httpRaw.trim());
	assert.equal(http.metaStatus, 200);
	assert.equal(http.metaVersion, appVersion, 'POST /api/meta version must match package.json');
	assert.equal(http.htmlStatus, 200);
	assert.equal(http.htmlHasRoot, true);
	assert.equal(http.manifestStatus, 200);
	assert.equal(http.badgeStatus, 200);
	assert.match(http.badgeType ?? '', /^image\/png\b/);
	assert.equal(http.badgePng, true);
	assert.ok(http.badgeBytes > 100, `Unexpected tiny badge PNG (${http.badgeBytes} bytes)`);

	const { stdout: repeatCountRaw } = await docker([
		'exec', redisName, 'redis-cli', 'ZCARD', '127.0.0.1:3000:queue:system:repeat',
	]);
	assert.equal(Number(repeatCountRaw.trim()), 5, `Expected 5 repeatable system jobs, got ${repeatCountRaw}`);

	const stopStart = Date.now();
	await docker(['stop', '-t', '15', webName]);
	const stopMs = Date.now() - stopStart;
	const { stdout: exitCodeRaw } = await docker(['inspect', '-f', '{{.State.ExitCode}}', webName]);
	const exitCode = Number(exitCodeRaw.trim());
	assert.ok([0, 143].includes(exitCode), `Expected clean SIGTERM exit (0 or 143), got ${exitCode} after ${stopMs}ms`);
	assert.ok(stopMs < 14_000, `Container took ${stopMs}ms to stop (near SIGKILL timeout)`);

	console.log(`docker-smoke OK: ${migrationCount} migrations, sharp ${runtime.sharp}, version ${appVersion}, stop ${stopMs}ms (exit ${exitCode})`);
} finally {
	await docker(['rm', '-f', webName, redisName, pgName]).catch(() => {});
	await docker(['network', 'rm', networkName]).catch(() => {});
	if (imageBuilt) await docker(['rmi', '-f', imageTag]).catch(() => {});
	await rm(configDir, { recursive: true, force: true }).catch(() => {});
}
