import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { root } from '../regression/harness.mjs';
import { migrationViolations, newMigrations, schemaDrift } from '../regression/schema-guard.mjs';

const migration = (up, down = '', extra = '') => `export class example1700000000000 {
	name = 'example1700000000000'
	${extra}
	async up(queryRunner) {
		${up}
	}
	async down(queryRunner) {
		${down}
	}
}`;

test('index-only migrations are accepted, including concurrent builds outside a transaction', () => {
	assert.deepEqual(migrationViolations(migration(
		'await queryRunner.query(`CREATE INDEX "IDX_a" ON "note" ("userId", "id")`);',
		'await queryRunner.query(`DROP INDEX "public"."IDX_a"`);',
	)), []);
	assert.deepEqual(migrationViolations(migration(
		"await queryRunner.query(`CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS \"IDX_b\" ON \"note\" (\"uri\") WHERE \"uri\" IS NOT NULL`);",
		"await queryRunner.query('DROP INDEX CONCURRENTLY IF EXISTS \"IDX_b\"');",
		'transaction = false;',
	)), []);
});

test('schema, data and opaque migration operations are rejected', () => {
	for (const statement of [
		'await queryRunner.query(`ALTER TABLE "note" ADD "x" integer`);',
		'await queryRunner.query(`UPDATE "note" SET "text" = NULL`);',
		'await queryRunner.query(`CREATE INDEX "IDX_c" ON "note" ("id"); DROP TABLE "note"`);',
		'await queryRunner.query(sql);',
		'await queryRunner.createIndex("note", index);',
		'await queryRunner.manager.query(`CREATE INDEX "IDX_d" ON "note" ("id")`);',
	]) assert.ok(migrationViolations(migration(statement)).length > 0, statement);
	assert.match(migrationViolations(migration('await queryRunner.query(`CREATE INDEX CONCURRENTLY "IDX_e" ON "note" ("id")`);')).join('\n'), /transaction = false/);
	assert.match(migrationViolations(migration('')).join('\n'), /no index statements/);
});

test('migrations added after the frozen v12 schema are identified by file name', () => {
	assert.deepEqual(newMigrations(['1-a.js', '2-b.js', '3-c.js', 'README.md'], ['1-a.js', '2-b.js']), ['3-c.js']);
	assert.throws(() => newMigrations(['1-a.js'], ['1-a.js', '2-b.js']), /removed or renamed/);
});

test('every migration after the frozen schema only adds or drops indexes', async () => {
	const frozen = JSON.parse(await readFile(resolve(root, 'scripts/regression/frozen-schema.json'), 'utf8'));
	const directory = resolve(root, 'packages/backend/migration');
	for (const file of newMigrations(await readdir(directory), frozen.migrations)) {
		assert.deepEqual(migrationViolations(await readFile(resolve(directory, file), 'utf8')), [], file);
	}
});

test('schema drift ignores indexes but reports columns and constraints', () => {
	const frozen = { columns: [{ table_name: 'note', column_name: 'id' }], constraints: [{ table_name: 'note', name: 'PK', definition: 'PRIMARY KEY (id)' }] };
	assert.deepEqual(schemaDrift(structuredClone(frozen), frozen), []);
	assert.ok(schemaDrift({ ...frozen, columns: [...frozen.columns, { table_name: 'note', column_name: 'extra' }] }, frozen).length > 0);
	assert.ok(schemaDrift({ ...frozen, constraints: [] }, frozen).length > 0);
});
