import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { root } from '../regression/harness.mjs';
import { canonicalUniques, changedFrozenMigrations, migrationViolations, newMigrations, schemaDrift, uniqueChanges } from '../regression/schema-guard.mjs';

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
		uniques: [],
	};
	assert.deepEqual(schemaDrift(structuredClone(frozen), frozen), []);
	assert.ok(schemaDrift({ ...frozen, columns: [...frozen.columns, { table_name: 'note', column_name: 'extra' }] }, frozen).length > 0);
	assert.ok(schemaDrift({ ...frozen, constraints: [] }, frozen).length > 0);
	assert.ok(schemaDrift({ ...frozen, types: [{ ...frozen.types[0], type: 'character varying(64)' }] }, frozen).length > 0);
	assert.ok(schemaDrift({ ...frozen, enums: [...frozen.enums, { type: 'note_visibility_enum', label: 'world' }] }, frozen).length > 0);
});

const unique = fields => ({ table_name: 'note', method: 'btree', primary: false, keys: ['"userId"', '"noteId"'], include: [], collations: ['', ''], opclasses: ['', ''], predicate: null, nulls_not_distinct: false, ...fields });
const schemaWith = uniques => ({ columns: [], constraints: [], types: [], enums: [], uniques });
const frozenUniques = [unique({ primary: true, keys: ['id'], collations: [''], opclasses: [''] }), unique({}), unique({ table_name: 'user', keys: ['"usernameLower"', 'host'] })];

test('unique index renames do not drift: the tuple has no index name', () => {
	const renamed = frozenUniques.map((row, index) => ({ ...row, name: `IDX_renamed_${index}` }));
	assert.deepEqual(schemaDrift(schemaWith(renamed), schemaWith(frozenUniques)), []);
	assert.deepEqual(schemaDrift(schemaWith([...frozenUniques].reverse()), schemaWith(frozenUniques)), []);
});

test('non-unique indexes are not part of the unique-index input, so adding one does not drift', () => {
	// uniqueIndexes() selects only indisunique rows; a plain CREATE INDEX leaves its result unchanged.
	assert.deepEqual(schemaDrift(schemaWith(structuredClone(frozenUniques)), schemaWith(frozenUniques)), []);
});

test('redundant duplicate unique indexes are a set: adding or dropping one does not drift', () => {
	const duplicated = [...frozenUniques, unique({})];
	assert.deepEqual(schemaDrift(schemaWith(duplicated), schemaWith(frozenUniques)), []);
	assert.deepEqual(schemaDrift(schemaWith(frozenUniques), schemaWith(duplicated)), []);
	assert.equal(canonicalUniques(duplicated).length, 3);
});

test('a unique index on new keys drifts', () => {
	const current = [...frozenUniques, unique({ keys: ['uri'], collations: [''], opclasses: [''], predicate: 'uri IS NOT NULL' })];
	assert.ok(schemaDrift(schemaWith(current), schemaWith(frozenUniques)).length > 0);
	assert.equal(uniqueChanges(current, frozenUniques).added.length, 1);
});

test('dropping the last unique index on some keys drifts', () => {
	const current = frozenUniques.filter(row => row.table_name !== 'user');
	assert.ok(schemaDrift(schemaWith(current), schemaWith(frozenUniques)).length > 0);
	assert.deepEqual(uniqueChanges(current, frozenUniques), { added: [], removed: [JSON.stringify(frozenUniques[2])] });
});

test('adding or changing a partial-index predicate drifts', () => {
	const partial = [frozenUniques[0], unique({ predicate: '"userId" IS NOT NULL' }), frozenUniques[2]];
	assert.ok(schemaDrift(schemaWith(partial), schemaWith(frozenUniques)).length > 0);
	const changed = [frozenUniques[0], unique({ predicate: '"noteId" IS NOT NULL' }), frozenUniques[2]];
	assert.ok(schemaDrift(schemaWith(changed), schemaWith(partial)).length > 0);
});

test('switching NULLS NOT DISTINCT drifts', () => {
	const current = [frozenUniques[0], unique({ nulls_not_distinct: true }), frozenUniques[2]];
	assert.ok(schemaDrift(schemaWith(current), schemaWith(frozenUniques)).length > 0);
});

test('reordering unique keys drifts, conservatively, although (a, b) and (b, a) enforce the same set', () => {
	const current = [frozenUniques[0], unique({ keys: ['"noteId"', '"userId"'] }), frozenUniques[2]];
	assert.ok(schemaDrift(schemaWith(current), schemaWith(frozenUniques)).length > 0);
});

test('include columns, collations, opclasses, method and primary are part of the unique-index tuple', () => {
	for (const fields of [{ include: ['"createdAt"'] }, { collations: ['C', ''] }, { opclasses: ['', 'varchar_pattern_ops'] }, { method: 'hash' }, { primary: true }, { table_name: 'note_reaction' }]) {
		const current = [frozenUniques[0], unique(fields), frozenUniques[2]];
		assert.ok(schemaDrift(schemaWith(current), schemaWith(frozenUniques)).length > 0, JSON.stringify(fields));
	}
});

test('a non-default operator class on the same keys drifts, since pg_get_indexdef(index, column) omits it', () => {
	const current = [frozenUniques[0], unique({ opclasses: ['', 'text_pattern_ops'] }), frozenUniques[2]];
	assert.ok(schemaDrift(schemaWith(current), schemaWith(frozenUniques)).length > 0);
	assert.equal(canonicalUniques([...frozenUniques, current[1]]).length, 4);
});

test('a frozen schema without "uniques" fails instead of passing', () => {
	const { uniques, ...frozen } = schemaWith(frozenUniques);
	assert.throws(() => schemaDrift(schemaWith(frozenUniques), frozen), /no "uniques"/);
	assert.throws(() => canonicalUniques([{ table_name: 'note' }]), /lacks/);
});

test('frozen-schema.json records the unique-index semantics', async () => {
	const frozen = JSON.parse(await readFile(resolve(root, 'scripts/regression/frozen-schema.json'), 'utf8'));
	assert.ok(Array.isArray(frozen.uniques) && frozen.uniques.length > 0, 'copy .maintenance-regression/latest/unique-indexes.json into frozen-schema.json "uniques"');
	assert.deepEqual(frozen.uniques, canonicalUniques(frozen.uniques), 'frozen "uniques" must be the canonical (deduplicated, sorted) form');
});
