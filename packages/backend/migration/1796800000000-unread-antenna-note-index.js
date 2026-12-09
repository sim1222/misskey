export class unreadAntennaNoteIndex1796800000000 {
    name = 'unreadAntennaNoteIndex1796800000000'

    async up(queryRunner) {
        await queryRunner.query(`CREATE INDEX "IDX_antenna_note_antennaId_id_unread" ON "antenna_note" ("antennaId", "id") WHERE "read" = false`);
    }

    async down(queryRunner) {
        await queryRunner.query(`DROP INDEX "public"."IDX_antenna_note_antennaId_id_unread"`);
    }
}
