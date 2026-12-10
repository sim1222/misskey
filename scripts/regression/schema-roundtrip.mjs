import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { localHost, requireBackend, root } from './harness.mjs';
import { differences, Observations } from './observations.mjs';
import { newMigrations, preciseSchema, uniqueIndexes, verifySchemaGuard } from './schema-guard.mjs';

/**
 * Migration roundtrip without a baseline. On a new database it applies every
 * migration, reverts the migrations added after the frozen v12 schema one at a
 * time, applies them again, and requires the schema to be identical before and
 * after: columns, constraints, exact types, enum labels, unique-index
 * semantics, every index definition and the executed migrations. The result
 * must still pass the frozen schema guard. Needs the backend build.
 * Results: .maintenance-regression/schema-roundtrip/.
 */
const { Client } = requireBackend('pg');
const adminOptions = {
	host: localHost(process.env.REGRESSION_PG_HOST ?? '127.0.0.1'),
	port: Number(process.env.REGRESSION_PG_PORT ?? 54318),
	user: process.env.REGRESSION_PG_USER ?? 'postgres',
	password: process.env.REGRESSION_PG_PASSWORD ?? '',
	database: 'postgres',
};
const redisOptions = {
	host: localHost(process.env.REGRESSION_REDIS_HOST ?? '127.0.0.1'),
	port: Number(process.env.REGRESSION_REDIS_PORT ?? 56318),
};
const frozen = JSON.parse(await readFile(resolve(root, 'scripts/regression/frozen-schema.json'), 'utf8'));
const frozenCount = Object.keys(frozen.migrations).length;
const added = newMigrations(await readdir(resolve(root, 'packages/backend/migration')), frozen.migrations);
const output = resolve(root, '.maintenance-regression/schema-roundtrip');

/**
 * A copy of the backend build whose configuration points at `database`. The
 * build reads .config/default.yml relative to its own real path, so it is
 * copied, as the regression harness does; dependencies and migrations are linked.
 * @returns {Promise<string>} the backend directory to run the TypeORM CLI in
 */
async function backendFor(directory, database) {
	const backend = resolve(directory, 'packages/backend');
	await mkdir(backend, { recursive: true });
	await mkdir(resolve(directory, '.config'));
	await cp(resolve(root, 'packages/backend/built'), resolve(backend, 'built'), { recursive: true });
	for (const file of ['package.json', 'ormconfig.js']) await cp(resolve(root, 'packages/backend', file), resolve(backend, file));
	for (const linked of ['node_modules', 'migration']) await symlink(resolve(root, 'packages/backend', linked), resolve(backend, linked), 'dir');
	await symlink(resolve(root, 'built'), resolve(directory, 'built'), 'dir');
	// No application starts: url, port and redis only satisfy loadConfig().
	const config = {
		url: 'http://127.0.0.1:1', port: 1, id: 'aid',
		db: { host: adminOptions.host, port: adminOptions.port, user: adminOptions.user, pass: adminOptions.password, db: database },
		redis: { ...redisOptions, prefix: database },
	};
	await writeFile(resolve(directory, '.config/default.yml'), JSON.stringify(config));
	return backend;
}

let step = 0;

/** Runs one TypeORM CLI command (`migration:run` or `migration:revert`) and keeps its output. */
async function migrate(backend, command) {
	const child = spawn(process.execPath, ['--require', resolve(root, 'scripts/regression/network-guard.cjs'), 'node_modules/typeorm/cli.js', command, '-d', 'ormconfig.js'], {
		cwd: backend,
		// NODE_ENV=test would make loadConfig() read test.yml instead of the fixture's default.yml.
		env: { ...process.env, NODE_ENV: 'production' },
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	let log = '';
	child.stdout.on('data', data => { log += data; });
	child.stderr.on('data', data => { log += data; });
	const [code] = await once(child, 'close');
	const file = resolve(output, `${String(++step).padStart(2, '0')}-${command.replace(':', '-')}.log`);
	await writeFile(file, log);
	assert.equal(code, 0, `${command} failed; see ${file}`);
}

const executedMigrations = async db => (await db.query('SELECT "timestamp"::text AS "timestamp", name FROM migrations ORDER BY id')).rows;
const indexDefinitions = async db => (await db.query("SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY tablename,indexname")).rows;

/** The schema facts a migration roundtrip must leave unchanged, each in a stable order. */
async function schema(db) {
	// The catalog queries of database() in scenarios.mjs, which recorded the frozen columns and constraints.
	const columns = await db.query("SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default FROM information_schema.columns WHERE table_schema='public' ORDER BY table_name, ordinal_position");
	const constraints = await db.query("SELECT c.relname AS table_name, con.conname AS name, pg_get_constraintdef(con.oid) AS definition FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' ORDER BY c.relname, con.conname");
	// uniqueIndexes() has no ORDER BY; duplicates are kept so that a duplicated unique index is a difference too.
	const uniques = (await uniqueIndexes(db)).map(row => JSON.stringify(row)).sort().map(row => JSON.parse(row));
	return { columns: columns.rows, constraints: constraints.rows, ...await preciseSchema(db), uniques, indexes: await indexDefinitions(db), migrations: await executedMigrations(db) };
}

await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
const name = `regression_${process.pid}_${randomBytes(6).toString('hex')}`;
assert.match(name, /^regression_[0-9]+_[a-f0-9]+$/);
const directory = await mkdtemp(resolve(root, '.maintenance-regression/roundtrip-'));
const admin = new Client(adminOptions);
let db;
let created = false;
try {
	await admin.connect();
	const { rows: [version] } = await admin.query("SELECT current_setting('server_version_num')::integer AS number");
	assert.ok(version.number >= 180000 && version.number < 190000, 'The frozen schema was recorded on PostgreSQL 18');
	await admin.query(`CREATE DATABASE "${name}"`);
	created = true;
	db = new Client({ ...adminOptions, database: name });
	await db.connect();
	const backend = await backendFor(directory, name);

	await migrate(backend, 'migration:run');
	const before = await schema(db);
	await writeFile(resolve(output, 'schema-before.json'), JSON.stringify(before, null, 2) + '\n');
	assert.equal(before.migrations.length, frozenCount + added.length, `Expected ${frozenCount} frozen and ${added.length} added migrations to run`);

	// Every added migration creates or drops an index, so a revert that leaves the indexes as they were did nothing;
	// reapplying an IF NOT EXISTS statement afterwards would hide that.
	let indexes = before.indexes;
	for (let index = 0; index < added.length; index++) {
		await migrate(backend, 'migration:revert');
		const reverted = await indexDefinitions(db);
		assert.notDeepEqual(reverted, indexes, `Revert ${index + 1} of ${added.length} left every index unchanged`);
		indexes = reverted;
	}
	const remaining = await executedMigrations(db);
	assert.deepEqual(remaining, before.migrations.slice(0, frozenCount), `${added.length} reverts must leave exactly the frozen migrations executed`);
	assert.deepEqual(
		before.migrations.slice(frozenCount).map(row => row.timestamp).sort(),
		added.map(file => file.split('-')[0]).sort(),
		'The reverted migrations must be the ones added after the frozen schema',
	);

	await migrate(backend, 'migration:run');
	const after = await schema(db);
	await writeFile(resolve(output, 'schema-after.json'), JSON.stringify(after, null, 2) + '\n');
	const diff = differences(before, after);
	await writeFile(resolve(output, 'schema-diff.json'), JSON.stringify(diff, null, 2) + '\n');
	assert.equal(diff.length, 0, `Reverting and reapplying the added migrations changed the schema at ${diff.slice(0, 12).map(d => d.path).join(', ')}; see ${output}/schema-diff.json`);

	// Recorded like run.mjs records them, so they are normalized as the frozen schema was.
	const o = new Observations('http://roundtrip.invalid');
	o.record('database schema columns', after.columns);
	o.record('database schema constraints', after.constraints);
	await verifySchemaGuard(db, o.values, frozen, after.uniques);

	const summary = { frozen: frozenCount, reverted: added, indexes: after.indexes.length, uniques: after.uniques.length };
	await writeFile(resolve(output, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
	console.log(JSON.stringify(summary));
} finally {
	await db?.end();
	if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
	await admin.end();
	await rm(directory, { recursive: true, force: true });
}
