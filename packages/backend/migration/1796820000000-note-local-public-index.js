export class noteLocalPublicIndex1796820000000 {
    name = 'noteLocalPublicIndex1796820000000'

    async up(queryRunner) {
        await queryRunner.query(`CREATE INDEX "IDX_note_local_public_id" ON "note" ("id") WHERE "userHost" IS NULL AND "visibility" = 'public'`);
    }

    async down(queryRunner) {
        await queryRunner.query(`DROP INDEX "public"."IDX_note_local_public_id"`);
    }
}
