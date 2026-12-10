export class userPrefixAndEmailIndexes1796850000000 {
    name = 'userPrefixAndEmailIndexes1796850000000'

    async up(queryRunner) {
        await queryRunner.query(`CREATE INDEX "IDX_user_usernameLower_pattern" ON "user" ("usernameLower" varchar_pattern_ops)`);
        await queryRunner.query(`CREATE INDEX "IDX_user_host_pattern" ON "user" ("host" varchar_pattern_ops) WHERE "host" IS NOT NULL`);
        await queryRunner.query(`CREATE INDEX "IDX_user_profile_email_verified" ON "user_profile" ("email") WHERE "emailVerified" = true`);
    }

    async down(queryRunner) {
        await queryRunner.query(`DROP INDEX "public"."IDX_user_profile_email_verified"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_user_host_pattern"`);
        await queryRunner.query(`DROP INDEX "public"."IDX_user_usernameLower_pattern"`);
    }
}
