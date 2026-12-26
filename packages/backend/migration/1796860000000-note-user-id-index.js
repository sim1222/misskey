export class noteUserIdIndex1796860000000 {
    name = 'noteUserIdIndex1796860000000'

    async up(queryRunner) {
        // The index may have been built by hand beforehand. IF NOT EXISTS only compares names, so check first that it
        // is valid: an INVALID leftover would be kept while the index it replaces is dropped.
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_note_userId_id" ON "note" ("userId", "id")`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_5b87d9d19127bd5d92026017a7"`);
    }

    async down(queryRunner) {
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_5b87d9d19127bd5d92026017a7" ON "note" ("userId")`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_note_userId_id"`);
    }
}
