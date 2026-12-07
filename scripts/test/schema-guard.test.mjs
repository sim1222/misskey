import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { root } from '../regression/harness.mjs';
import { changedFrozenMigrations, migrationViolations, newMigrations, schemaDrift } from '../regression/schema-guard.mjs';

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

test('index-only migrations are accepted', () => {
	assert.deepEqual(migrationViolations(migration(
		'await queryRunner.query(`CREATE INDEX "IDX_a" ON "note" ("userId", "id")`);',
		'await queryRunner.query(`DROP INDEX "public"."IDX_a"`);',
	)), []);
	assert.deepEqual(migrationViolations(migration(
		"await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS \"IDX_b\" ON \"note\" (\"uri\") WHERE \"uri\" IS NOT NULL`);",
		"await queryRunner.query('DROP INDEX IF EXISTS \"IDX_b\"');",
	)), []);
});

test('concurrent index builds are rejected while migrations run in one transaction', () => {
	assert.match(migrationViolations(migration(
		'await queryRunner.query(`CREATE INDEX CONCURRENTLY "IDX_e" ON "note" ("id")`);',
		'await queryRunner.query(`DROP INDEX "IDX_e"`);',
		'transaction = false;',
	)).join('\n'), /CONCURRENTLY/);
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
	assert.match(migrationViolations(migration('')).join('\n'), /no index statements/);
});

test('migrations added after the frozen v12 schema are identified by file name', () => {
	assert.deepEqual(newMigrations(['1-a.js', '2-b.js', '3-c.js', 'README.md'], { '1-a.js': 'x', '2-b.js': 'y' }), ['3-c.js']);
	assert.throws(() => newMigrations(['1-a.js'], { '1-a.js': 'x', '2-b.js': 'y' }), /removed or renamed/);
});

test('edits to frozen migration bodies are detected by content hash', () => {
	const frozen = { '1-a.js': createHash('sha256').update('up').digest('hex') };
	assert.deepEqual(changedFrozenMigrations(frozen, { '1-a.js': 'up' }), []);
	assert.deepEqual(changedFrozenMigrations(frozen, { '1-a.js': 'up changed' }), ['1-a.js']);
});

test('frozen v12 migration files are unchanged', async () => {
	const frozen = JSON.parse(await readFile(resolve(root, 'scripts/regression/frozen-schema.json'), 'utf8'));
	const directory = resolve(root, 'packages/backend/migration');
	const contents = Object.fromEntries(await Promise.all(Object.keys(frozen.migrations).map(async file => [file, await readFile(resolve(directory, file), 'utf8')])));
	assert.deepEqual(changedFrozenMigrations(frozen.migrations, contents), []);
});

test('every migration after the frozen schema only adds or drops indexes', async () => {
	const frozen = JSON.parse(await readFile(resolve(root, 'scripts/regression/frozen-schema.json'), 'utf8'));
	const directory = resolve(root, 'packages/backend/migration');
	for (const file of newMigrations(await readdir(directory), frozen.migrations)) {
		assert.deepEqual(migrationViolations(await readFile(resolve(directory, file), 'utf8')), [], file);
	}
});

test('schema drift ignores indexes but reports columns, constraints, exact types and enum labels', () => {
	const frozen = {
		columns: [{ table_name: 'note', column_name: 'id' }],
		constraints: [{ table_name: 'note', name: 'PK', definition: 'PRIMARY KEY (id)' }],
		types: [{ table_name: 'note_reaction', column_name: 'reaction', type: 'character varying(130)' }],
		enums: [{ type: 'note_visibility_enum', label: 'public' }],
	};
	assert.deepEqual(schemaDrift(structuredClone(frozen), frozen), []);
	assert.ok(schemaDrift({ ...frozen, columns: [...frozen.columns, { table_name: 'note', column_name: 'extra' }] }, frozen).length > 0);
	assert.ok(schemaDrift({ ...frozen, constraints: [] }, frozen).length > 0);
	assert.ok(schemaDrift({ ...frozen, types: [{ ...frozen.types[0], type: 'character varying(64)' }] }, frozen).length > 0);
	assert.ok(schemaDrift({ ...frozen, enums: [...frozen.enums, { type: 'note_visibility_enum', label: 'world' }] }, frozen).length > 0);
});
