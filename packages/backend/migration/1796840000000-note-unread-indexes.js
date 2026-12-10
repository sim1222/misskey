export class noteUnreadIndexes1796840000000 {
    name = 'noteUnreadIndexes1796840000000'

    async up(queryRunner) {
        await queryRunner.query(`CREATE INDEX "IDX_note_unread_userId_id_specified" ON "note_unread" ("userId", "id") WHERE "isSpecified" = true`);
        await queryRunner.query(`CREATE INDEX "IDX_note_unread_userId_id_mentioned" ON "note_unread" ("userId", "id") WHERE "isMentioned" = true`);
        await queryRunner.query(`CREATE INDEX "IDX_note_unread_userId_channelId_id" ON "note_unread" ("userId", "noteChannelId", "id") WHERE "noteChannelId" IS NOT NULL`);
    }

    async down(queryRunner) {
        await queryRunner.query(`DROP INDEX "public"."IDX_note_unread_userId_channelId_id"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_note_unread_userId_id_mentioned"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_note_unread_userId_id_specified"`);
    }
}
