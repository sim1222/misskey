export class unreadNotificationAndSuspendedUserIndexes1796780000000 {
    name = 'unreadNotificationAndSuspendedUserIndexes1796780000000'

    async up(queryRunner) {
        await queryRunner.query(`CREATE INDEX "IDX_user_suspended_id" ON "user" ("id") WHERE "isSuspended" = true`);
        await queryRunner.query(`CREATE INDEX "IDX_notification_notifieeId_id_unread" ON "notification" ("notifieeId", "id") WHERE "isRead" = false`);
    }

    async down(queryRunner) {
        await queryRunner.query(`DROP INDEX "public"."IDX_notification_notifieeId_id_unread"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_user_suspended_id"`);
    }
}
