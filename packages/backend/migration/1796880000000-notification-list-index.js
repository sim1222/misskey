export class notificationListIndex1796880000000 {
    name = 'notificationListIndex1796880000000'

    async up(queryRunner) {
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_notification_notifieeId_id" ON "notification" ("notifieeId", "id")`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_3c601b70a1066d2c8b517094cb"`);
    }

    async down(queryRunner) {
        await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_3c601b70a1066d2c8b517094cb" ON "notification" ("notifieeId")`);
        await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_notification_notifieeId_id"`);
    }
}
