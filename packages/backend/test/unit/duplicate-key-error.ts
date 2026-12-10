process.env.NODE_ENV = 'test';

// `pg` assigns DatabaseError on its exported instance, so it is not visible as a
// named ESM export; use the default import as src/postgre.ts does.
import pg from 'pg';
import { Test } from '@nestjs/testing';
import { QueryFailedError } from 'typeorm';
import { GlobalModule } from '@/GlobalModule.js';
import { DI } from '@/di-symbols.js';
import { isDuplicateKeyValueError } from '@/misc/is-duplicate-key-value-error.js';
import type { DatabaseError } from 'pg';
import type { NoteReactionsRepository, UsedUsernamesRepository, UsersRepository } from '@/models/index.js';
import type { TestingModule } from '@nestjs/testing';

function serverError(message: string, code: string): DatabaseError {
	const error = new pg.DatabaseError(message, 0, 'error');
	error.code = code;
	return error;
}

function queryFailed(driverError: DatabaseError): QueryFailedError<DatabaseError> {
	return new QueryFailedError('INSERT INTO "x" VALUES ($1)', [], driverError);
}

async function queryFailureOf(operation: Promise<unknown>): Promise<QueryFailedError<DatabaseError>> {
	const error = await operation.then(() => null, (reason: unknown) => reason);
	expect(error).toBeInstanceOf(QueryFailedError);
	return error as QueryFailedError<DatabaseError>;
}

describe('isDuplicateKeyValueError', () => {
	describe('with synthetic driver errors', () => {
		it('accepts a wrapped unique violation', () => {
			const error = queryFailed(serverError('duplicate key value violates unique constraint "IDX_x"', '23505'));
			expect(isDuplicateKeyValueError(error)).toBeTruthy();
		});

		it('rejects a wrapped foreign key violation', () => {
			const error = queryFailed(serverError('insert or update on table "note_reaction" violates foreign key constraint "FK_x"', '23503'));
			expect(isDuplicateKeyValueError(error)).toBeFalsy();
		});

		it('matches the English server message, not the SQLSTATE', () => {
			const error = queryFailed(serverError('重複したキー値は一意性制約"IDX_x"違反となります', '23505'));
			expect(isDuplicateKeyValueError(error)).toBeFalsy();
		});

		it('accepts any error whose message has the duplicate-key prefix', () => {
			expect(isDuplicateKeyValueError(serverError('duplicate key value violates unique constraint "IDX_x"', '23505'))).toBeTruthy();
			expect(isDuplicateKeyValueError(new Error('duplicate key value violates unique constraint "IDX_x"'))).toBeTruthy();
		});
	});

	describe('with errors raised by the database', () => {
		const username = 'dupkeytest';
		let app: TestingModule;
		let usedUsernamesRepository: UsedUsernamesRepository;
		let noteReactionsRepository: NoteReactionsRepository;
		let usersRepository: UsersRepository;

		beforeAll(async () => {
			app = await Test.createTestingModule({
				imports: [GlobalModule],
			}).compile();
			usedUsernamesRepository = app.get(DI.usedUsernamesRepository);
			noteReactionsRepository = app.get(DI.noteReactionsRepository);
			usersRepository = app.get(DI.usersRepository);
		});

		afterAll(async () => {
			try {
				await usedUsernamesRepository?.delete({ username });
			} finally {
				await app?.close();
			}
		});

		it('accepts a unique violation', async () => {
			await usedUsernamesRepository.insert({ username, createdAt: new Date() });
			const error = await queryFailureOf(usedUsernamesRepository.insert({ username, createdAt: new Date() }));
			expect(error.driverError.code).toBe('23505');
			expect(isDuplicateKeyValueError(error)).toBeTruthy();
		});

		it('rejects a foreign key violation', async () => {
			const error = await queryFailureOf(noteReactionsRepository.insert({
				id: 'dupkeyreaction',
				createdAt: new Date(),
				userId: 'dupkeynouser',
				noteId: 'dupkeynonote',
				reaction: '👍',
			}));
			expect(error.driverError.code).toBe('23503');
			expect(isDuplicateKeyValueError(error)).toBeFalsy();
		});

		it('rejects a not-null violation', async () => {
			const error = await queryFailureOf(usersRepository.insert({ id: 'dupkeynotnull' }));
			expect(error.driverError.code).toBe('23502');
			expect(isDuplicateKeyValueError(error)).toBeFalsy();
		});

		it('rejects a value too long for its column', async () => {
			const error = await queryFailureOf(usedUsernamesRepository.insert({ username: 'x'.repeat(129), createdAt: new Date() }));
			expect(error.driverError.code).toBe('22001');
			expect(isDuplicateKeyValueError(error)).toBeFalsy();
		});
	});
});
