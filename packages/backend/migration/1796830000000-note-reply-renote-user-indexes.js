export class noteReplyRenoteUserIndexes1796830000000 {
    name = 'noteReplyRenoteUserIndexes1796830000000'

    async up(queryRunner) {
        await queryRunner.query(`CREATE INDEX "IDX_note_replyUserId" ON "note" ("replyUserId") WHERE "replyUserId" IS NOT NULL`);
        await queryRunner.query(`CREATE INDEX "IDX_note_renoteUserId" ON "note" ("renoteUserId") WHERE "renoteUserId" IS NOT NULL`);
    }

    async down(queryRunner) {
        await queryRunner.query(`DROP INDEX "public"."IDX_note_renoteUserId"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_note_replyUserId"`);
    }
}
