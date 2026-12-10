import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { differences } from './observations.mjs';

const allowed = [
	/^CREATE\s+(UNIQUE\s+)?INDEX\s+(CONCURRENTLY\s+)?(IF\s+NOT\s+EXISTS\s+)?"[^"]+"\s+ON\s+/i,
	/^DROP\s+INDEX\s+(CONCURRENTLY\s+)?(IF\s+EXISTS\s+)?("[^"]+"\.)?"[^"]+"$/i,
];

function literalArgument(source, start) {
	let index = start;
	while (/\s/.test(source[index])) index++;
	const quote = source[index];
	if (!['`', "'", '"'].includes(quote)) return null;
	let value = '';
	for (index++; index < source.length; index++) {
		if (source[index] === '\\') { value += source[++index]; continue; }
		if (source[index] === quote) break;
		if (quote === '`' && source.startsWith('${', index)) return null;
		value += source[index];
	}
	index++;
	while (/\s/.test(source[index])) index++;
	return source[index] === ')' ? value : null;
}

/**
 * Lists why a migration is not index-only. Maintenance migrations may create or
 * drop indexes; any other schema or data change keeps the v12 schema frozen.
 */
export function migrationViolations(source) {
	const violations = [];
	const statements = [];
	for (const match of source.matchAll(/queryRunner\s*\.\s*(\w+)/g)) {
		if (match[1] !== 'query') { violations.push(`queryRunner.${match[1]} is not allowed; use a literal index statement`); continue; }
		const open = source.indexOf('(', match.index + match[0].length);
		const value = open === -1 ? null : literalArgument(source, open + 1);
		if (value === null) { violations.push('queryRunner.query must receive one literal SQL string without parameters'); continue; }
		statements.push(value.trim().replace(/;$/, '').trim());
	}
	for (const statement of statements) {
		if (statement.includes(';')) violations.push(`Multiple statements: ${statement}`);
		else if (!allowed.some(pattern => pattern.test(statement))) violations.push(`Not an index statement: ${statement}`);
	}
	if (!statements.length && !violations.length) violations.push('Migration contains no index statements');
	// migration:run applies every pending migration in one transaction, where
	// CONCURRENTLY is not allowed. Changing that runner mode is a production decision.
	if (statements.some(statement => /\bCONCURRENTLY\b/i.test(statement))) {
		violations.push('CONCURRENTLY cannot run inside the single transaction used by migration:run');
	}
	return violations;
}

/** Returns migration files added after the frozen v12 migrations (a map of file name to SHA-256). */
export function newMigrations(files, frozen) {
	const present = new Set(files);
	const missing = Object.keys(frozen).filter(file => !present.has(file));
	assert.equal(missing.length, 0, `Frozen migrations were removed or renamed: ${missing.join(', ')}`);
	return files.filter(file => file.endsWith('.js') && !Object.hasOwn(frozen, file)).sort();
}

/** Frozen migrations whose content no longer matches the recorded SHA-256. */
export function changedFrozenMigrations(frozen, contents) {
	return Object.entries(frozen).filter(([file, hash]) => createHash('sha256').update(contents[file]).digest('hex') !== hash).map(([file]) => file);
}

const parts = ['columns', 'constraints', 'types', 'enums', 'uniques'];
const uniqueFields = ['table_name', 'method', 'primary', 'keys', 'include', 'collations', 'opclasses', 'predicate', 'nulls_not_distinct'];

/**
 * Canonical set of unique-index semantics: index names and redundant duplicates
 * do not matter, every field that changes which rows may coexist does.
 */
export function canonicalUniques(rows) {
	assert.ok(Array.isArray(rows), 'Unique index semantics must be an array');
	const tuples = rows.map(row => {
		const missing = uniqueFields.filter(field => !Object.hasOwn(row, field));
		assert.equal(missing.length, 0, `Unique index tuple lacks ${missing.join(', ')}: ${JSON.stringify(row)}`);
		return JSON.stringify(Object.fromEntries(uniqueFields.map(field => [field, row[field]])));
	});
	return [...new Set(tuples)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map(tuple => JSON.parse(tuple));
}

/** Differences from the frozen v12 schema; indexes are excluded on purpose, except for what unique indexes enforce. */
export function schemaDrift(current, frozen) {
	assert.ok(Array.isArray(frozen.uniques), 'frozen-schema.json has no "uniques"; record them from the regression output unique-indexes.json');
	const pick = schema => Object.fromEntries(parts.map(part => [part, part === 'uniques' ? canonicalUniques(schema[part]) : schema[part]]));
	return differences(pick(frozen), pick(current));
}

/** Unique-index tuples present only on one side, for a readable failure message. */
export function uniqueChanges(current, frozen) {
	const keys = rows => new Set(canonicalUniques(rows).map(row => JSON.stringify(row)));
	const before = keys(frozen);
	const after = keys(current);
	return {
		added: [...after].filter(tuple => !before.has(tuple)),
		removed: [...before].filter(tuple => !after.has(tuple)),
	};
}

/** Exact column types (with length/precision) and enum labels, which the column observation omits. */
export async function preciseSchema(db) {
	const types = await db.query("SELECT c.relname AS table_name, a.attname AS column_name, format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped ORDER BY 1, 2");
	const enums = await db.query("SELECT t.typname AS type, e.enumlabel AS label FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public' ORDER BY t.typname, e.enumsortorder");
	return { types: types.rows, enums: enums.rows };
}

/**
 * What every unique index in the public schema enforces, without index names.
 * Collations are '' for the default collation and for non-collatable key types (oid 0);
 * opclasses are '' for the default operator class of the key type.
 */
export async function uniqueIndexes(db) {
	const { rows } = await db.query(`SELECT t.relname::text AS table_name,
		am.amname::text AS method,
		i.indisprimary AS "primary",
		ARRAY(SELECT pg_get_indexdef(i.indexrelid, k, true) FROM generate_series(1, i.indnkeyatts) AS k ORDER BY k) AS keys,
		ARRAY(SELECT pg_get_indexdef(i.indexrelid, k, true) FROM generate_series(i.indnkeyatts + 1, i.indnatts) AS k ORDER BY k) AS include,
		ARRAY(SELECT coalesce(c.collname::text, '') FROM unnest(i.indcollation) WITH ORDINALITY AS u(coll, n) LEFT JOIN pg_collation c ON c.oid = u.coll AND u.coll <> 0 AND c.collname <> 'default' ORDER BY u.n) AS collations,
		ARRAY(SELECT CASE WHEN oc.opcdefault THEN '' ELSE oc.opcname::text END FROM unnest(i.indclass) WITH ORDINALITY AS u(cls, n) LEFT JOIN pg_opclass oc ON oc.oid = u.cls ORDER BY u.n)::text[] AS opclasses,
		pg_get_expr(i.indpred, i.indrelid, true) AS predicate,
		i.indnullsnotdistinct AS nulls_not_distinct
	FROM pg_index i
	JOIN pg_class t ON t.oid = i.indrelid
	JOIN pg_namespace n ON n.oid = t.relnamespace
	JOIN pg_class ic ON ic.oid = i.indexrelid
	JOIN pg_am am ON am.oid = ic.relam
	WHERE n.nspname = 'public' AND i.indisunique`);
	return rows;
}

/**
 * Fails when the migrated fixture schema leaves the frozen schema, changes unique-index semantics or has an invalid index.
 * `uniques` may pass an already queried uniqueIndexes(db) result.
 */
export async function verifySchemaGuard(db, observed, frozen, uniques) {
	const current = { columns: observed['database schema columns'], constraints: observed['database schema constraints'], ...await preciseSchema(db), uniques: uniques ?? await uniqueIndexes(db) };
	const drift = schemaDrift(current, frozen);
	const other = drift.filter(d => !d.path.startsWith('$.uniques'));
	assert.equal(other.length, 0, `Schema changes other than indexes are prohibited: ${other.slice(0, 12).map(d => d.path).join(', ')}`);
	const { added, removed } = uniqueChanges(current.uniques, frozen.uniques);
	assert.ok(added.length + removed.length === 0, `Unique index semantics changed: ${[...added.map(t => `added ${t}`), ...removed.map(t => `removed ${t}`)].slice(0, 12).join('; ')}; an approved change updates frozen-schema.json "uniques" in the same commit`);
	const { rows } = await db.query('SELECT indexrelid::regclass::text AS name FROM pg_index WHERE NOT indisvalid OR NOT indisready');
	assert.deepEqual(rows, [], `Invalid or unfinished indexes: ${rows.map(row => row.name).join(', ')}`);
}
