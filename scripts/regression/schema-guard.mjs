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

const parts = ['columns', 'constraints', 'types', 'enums'];

/** Differences from the frozen v12 schema; indexes are excluded on purpose. */
export function schemaDrift(current, frozen) {
	return differences(Object.fromEntries(parts.map(part => [part, frozen[part]])), Object.fromEntries(parts.map(part => [part, current[part]])));
}

/** Exact column types (with length/precision) and enum labels, which the column observation omits. */
export async function preciseSchema(db) {
	const types = await db.query("SELECT c.relname AS table_name, a.attname AS column_name, format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped ORDER BY 1, 2");
	const enums = await db.query("SELECT t.typname AS type, e.enumlabel AS label FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public' ORDER BY t.typname, e.enumsortorder");
	return { types: types.rows, enums: enums.rows };
}

/** Fails when the migrated fixture schema leaves the frozen schema or has an invalid index. */
export async function verifySchemaGuard(db, observed, frozen) {
	const drift = schemaDrift({ columns: observed['database schema columns'], constraints: observed['database schema constraints'], ...await preciseSchema(db) }, frozen);
	assert.equal(drift.length, 0, `Schema changes other than indexes are prohibited: ${drift.slice(0, 12).map(d => d.path).join(', ')}`);
	const { rows } = await db.query('SELECT indexrelid::regclass::text AS name FROM pg_index WHERE NOT indisvalid OR NOT indisready');
	assert.deepEqual(rows, [], `Invalid or unfinished indexes: ${rows.map(row => row.name).join(', ')}`);
}
