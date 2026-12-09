export class unreadMessagingMessageIndex1796790000000 {
    name = 'unreadMessagingMessageIndex1796790000000'

    async up(queryRunner) {
        await queryRunner.query(`CREATE INDEX "IDX_messaging_message_recipientId_unread" ON "messaging_message" ("recipientId") WHERE "isRead" = false AND "recipientId" IS NOT NULL`);
    }

    async down(queryRunner) {
        await queryRunner.query(`DROP INDEX "public"."IDX_messaging_message_recipientId_unread"`);
    }
}
