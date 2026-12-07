import assert from 'node:assert/strict';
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
	if (statements.some(statement => /\bCONCURRENTLY\b/i.test(statement)) && !/\btransaction\s*=\s*false\b/.test(source)) {
		violations.push('CONCURRENTLY requires transaction = false on the migration class');
	}
	return violations;
}

/** Returns migration files added after the frozen v12 migration list. */
export function newMigrations(files, frozen) {
	const present = new Set(files);
	const missing = frozen.filter(file => !present.has(file));
	assert.equal(missing.length, 0, `Frozen migrations were removed or renamed: ${missing.join(', ')}`);
	const known = new Set(frozen);
	return files.filter(file => file.endsWith('.js') && !known.has(file)).sort();
}

/** Column and constraint differences from the frozen v12 schema; indexes are excluded on purpose. */
export function schemaDrift(current, frozen) {
	return differences({ columns: frozen.columns, constraints: frozen.constraints }, { columns: current.columns, constraints: current.constraints });
}

/** Fails when the migrated fixture schema leaves the frozen columns/constraints or has an invalid index. */
export async function verifySchemaGuard(db, observed, frozen) {
	const drift = schemaDrift({ columns: observed['database schema columns'], constraints: observed['database schema constraints'] }, frozen);
	assert.equal(drift.length, 0, `Schema changes other than indexes are prohibited: ${drift.slice(0, 12).map(d => d.path).join(', ')}`);
	const { rows } = await db.query('SELECT indexrelid::regclass::text AS name FROM pg_index WHERE NOT indisvalid OR NOT indisready');
	assert.deepEqual(rows, [], `Invalid or unfinished indexes: ${rows.map(row => row.name).join(', ')}`);
}
