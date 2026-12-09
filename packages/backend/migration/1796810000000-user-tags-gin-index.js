export class userTagsGinIndex1796810000000 {
    name = 'userTagsGinIndex1796810000000'

    async up(queryRunner) {
        await queryRunner.query(`CREATE INDEX "IDX_user_tags_gin" ON "user" USING gin ("tags")`);
    }

    async down(queryRunner) {
        await queryRunner.query(`DROP INDEX "public"."IDX_user_tags_gin"`);
    }
}
